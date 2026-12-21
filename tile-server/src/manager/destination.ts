import path from "node:path"
import { createHash, randomBytes } from "node:crypto"
import { createReadStream, promises as fsp } from "node:fs"
import _ from "ansuko"
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { Upload } from "@aws-sdk/lib-storage"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { LayerError } from "./layer_sql"
import { TenantPathSegments } from "./tenant_scope"

/**
 * Named output destinations for seeds and PMTiles exports.
 * SECURITY (arbitrary writes, credentials): an admin registers destinations by name in CONFIG_DIR/destinations.yaml, and request bodies
 * carry only the name (`destination`), never a path, bucket or credential. A body-supplied path would let anyone write anywhere with
 * tile-server's privileges, and credentials would end up in API logs and job rows. When changing: keep paths, buckets and credentials
 * out of request bodies. The registry is read once per process (restart tile-server to apply changes).
 *
 * ```yaml
 * archive:                 # name (alphanumerics, _ and -; up to 64 chars)
 *   type: s3               # s3 | dir | download
 *   bucket: my-tiles
 *   prefix: kazamap        # optional. Key prefix inside the destination (segments of alphanumerics . _ - joined by /; no ..)
 *   region: ap-northeast-1 # optional (default AWS resolution)
 *   endpoint: http://minio:9000  # optional (S3-compatible storage)
 *   force_path_style: true # optional (MinIO etc.)
 *   base_url: https://tiles.example.com  # optional. Public URL of the destination root (makes TileJSON tile URLs absolute)
 *   url_prefix: tiles      # optional. Prefix on the URL side (defaults to prefix; for public endpoints rooted partway into the prefix;
 *                          # "" leaves the prefix out of the URL)
 *   access: admin          # optional. Who the api allows (none | admin | user | granted; default admin)
 *   keyless: false         # optional. true also allows keyless requests (auth: none), which bypass the api, so access does not apply
 * nas:
 *   type: dir
 *   root: /exports/nas     # absolute path as seen from tile-server (admin bind-mounts it). Writes stay under this root
 * mine:
 *   type: download         # PMTiles only. The requester downloads via GET /layers/:id/jobs/:job_uid/file (relayed by the api)
 * ```
 *
 * - s3: no credentials are stored; the default AWS credential chain is used (IAM role, SSO profile, environment variables).
 * - Output that leaves tile-server is not part of its cache: no LRU, capacity checks or GC apply and tile-server never deletes it (cleanup is the admin's).
 */
export type DestinationType = "s3" | "dir" | "download"
export type DestinationUsage = "seed" | "pmtiles"

const DESTINATION_TYPES: DestinationType[] = ["s3", "dir", "download"]

export interface Destination {
    name: string
    type: DestinationType
    /** Key prefix inside the destination (segments joined by /; "" if none) */
    prefix: string
    /** Only passed to the api's check (tile-server knows no users). Defaults to admin */
    access: string
    /** Also usable from keyless endpoints (TILE_SERVER_AUTH=none, tenant auth: none). Defaults to false */
    keyless: boolean
    baseUrl: string | null
    /** Prefix on the URL side (defaults to prefix; for public endpoints such as a CDN origin path rooted partway into the destination prefix) */
    urlPrefix: string
    bucket?: string
    region?: string
    endpoint?: string
    forcePathStyle?: boolean
    root?: string
}

/** One row of `GET /destinations` (lets the api know name, usage and access; bucket and root paths are never returned) */
export interface DestinationSummary {
    name: string
    type: DestinationType
    access: string
    usages: DestinationUsage[]
}

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const PREFIX_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/

/** Validates and splits a prefix into segments (empty segments are dropped; `.`, `..` and disallowed characters reject the whole entry) */
const parsePrefix = (raw: unknown): string | null => {
    if (_.isNil(raw) || raw === "") { return "" }
    if (typeof raw !== "string") { return null }
    const segments = raw.split("/").filter(s => s !== "")
    if (segments.some(s => !PREFIX_SEGMENT_PATTERN.test(s) || [".", ".."].includes(s))) { return null }
    return segments.join("/")
}

const parseBaseUrl = (raw: unknown): string | null | false => {
    if (_.isNil(raw) || raw === "") { return null }
    if (typeof raw !== "string") { return false }
    try {
        const url = new URL(raw)
        if (!["http:", "https:"].includes(url.protocol)) { return false }
        return raw.replace(/\/+$/, "")
    } catch {
        return false
    }
}

/** Validates one entry. On error returns the reason and disables only that destination (other destinations and startup are unaffected) */
const parseDestination = (name: string, raw: unknown): Destination | string => {
    if (!NAME_PATTERN.test(name)) { return "name must be 1-64 characters of A-Z a-z 0-9 _ -" }
    if (!_.isPlainObject(raw)) { return "must be a mapping" }
    const v = raw as Record<string, unknown>
    const type = v.type as DestinationType
    if (!DESTINATION_TYPES.includes(type)) { return `type must be one of ${DESTINATION_TYPES.join(", ")}` }
    const prefix = parsePrefix(v.prefix)
    if (prefix === null) { return "prefix must be segments of A-Z a-z 0-9 . _ - joined by / (no . or ..)" }
    const baseUrl = parseBaseUrl(v.base_url)
    if (baseUrl === false) { return "base_url must be an http(s) URL" }
    // Absent or null url_prefix means same as prefix. An empty string (also a bare `url_prefix:`, which config loading passes as "") means no prefix in the URL.
    const urlPrefix = _.isNil(v.url_prefix) ? prefix : parsePrefix(v.url_prefix)
    if (urlPrefix === null) { return "url_prefix must be segments of A-Z a-z 0-9 . _ - joined by / (no . or ..)" }
    const access = _.isNil(v.access) ? "admin" : String(v.access)
    if (!_.isNil(v.keyless) && typeof v.keyless !== "boolean") { return "keyless must be true or false" }
    const base: Destination = { name, type, prefix, access, keyless: v.keyless === true, baseUrl, urlPrefix }

    if (type === "s3") {
        if (typeof v.bucket !== "string" || !v.bucket) { return "bucket is required for type s3" }
        if (!_.isNil(v.endpoint) && parseBaseUrl(v.endpoint) === false) { return "endpoint must be an http(s) URL" }
        return {
            ...base, bucket: v.bucket,
            region: _.isNil(v.region) ? undefined : String(v.region),
            endpoint: _.isNil(v.endpoint) ? undefined : String(v.endpoint),
            forcePathStyle: _.toBool(v.force_path_style) ?? undefined,
        }
    }
    if (type === "dir") {
        if (typeof v.root !== "string" || !path.isAbsolute(v.root)) { return "root must be an absolute path for type dir" }
        return { ...base, root: path.resolve(v.root) }
    }
    return base
}

let registry: Map<string, Destination> | undefined

/** Reads destinations.yaml (once per process; invalid entries are logged and left out) */
const loadDestinations = (): Map<string, Destination> => {
    if (registry) { return registry }
    registry = new Map()
    const raw = ConfigGet("destinations")
    if (!raw) { return registry }
    for (const [name, value] of Object.entries(raw)) {
        const parsed = parseDestination(name, value)
        if (typeof parsed === "string") {
            console.error("[DESTINATION]", `destination "${name}" in destinations.yaml is ignored: ${parsed}`)
            continue
        }
        registry.set(name, parsed)
    }
    return registry
}

const usagesOf = (d: Destination): DestinationUsage[] => d.type === "download" ? ["pmtiles"] : ["seed", "pmtiles"]

/** `GET /destinations` */
export const ListDestinations = (): DestinationSummary[] =>
    Array.from(loadDestinations().values()).map(d => ({ name: d.name, type: d.type, access: d.access, usages: usagesOf(d) }))

/**
 * Looks up the body's destination (name) in the registry. Absent (nil) returns null, meaning the default location.
 * An unregistered name is 400; a destination unusable for this purpose (seeding to a download destination) is 422.
 */
export const ResolveDestination = (name: unknown, usage: DestinationUsage): Destination | null => {
    if (_.isNil(name)) { return null }
    const d = typeof name === "string" ? loadDestinations().get(name) : undefined
    if (!d) { throw new LayerError("destination_not_found", 400, `destination ${JSON.stringify(name)} is not registered (CONFIG_DIR/destinations.yaml)`) }
    if (!usagesOf(d).includes(usage)) {
        throw new LayerError("destination_not_applicable", 422, `destination "${d.name}" (type ${d.type}) cannot be used for ${usage}`)
    }
    return d
}

/**
 * SECURITY (keyless access): a keyless request (TILE_SERVER_AUTH=none, or tenant auth: none without a key) may use only destinations with
 * `keyless: true`; others are 403 `destination_forbidden`. A destination's `access` is judged by the api per user role, and keyless requests
 * skip the api, so it cannot protect them. Otherwise a keyless caller could seed or export into a production bucket served by a CDN.
 * Absent (null, the default location) is allowed. Unregistered names are also 403 so their existence is not revealed.
 */
export const IsDestinationOpenToKeyless = (name: unknown): boolean =>
    _.isNil(name) || (typeof name === "string" && loadDestinations().get(name)?.keyless === true)

/** Throws 403 unless IsDestinationOpenToKeyless */
export const AssertDestinationOpenToKeyless = (name: unknown): void => {
    if (IsDestinationOpenToKeyless(name)) { return }
    throw new LayerError("destination_forbidden", 403, "this destination needs the API key (only destinations with keyless: true can be used without it)")
}

/**
 * A value for one path segment (layer_id). Disallowed characters become _ as in LocalFS, but external output is never cleaned up,
 * so a hash of the original value is appended to keep different layers apart (`a.b` and `a_b` must not write to the same place).
 */
export const DestinationSegment = (value: string): string => {
    const safe = value.replace(/[^A-Za-z0-9_-]/g, "_")
    return safe === value ? value : `${safe}-${createHash("sha256").update(value).digest("hex").slice(0, 8)}`
}

/**
 * Key inside the destination (after the prefix). Callers pass safe segments (DestinationSegment, digits).
 * SECURITY (tenant isolation): destinations are shared across tenants, so for a non-default tenant (servers.yaml) a `@<tenant>` segment
 * follows the prefix. Without it, tenants with the same layer_id and generation would overwrite each other's seeds and PMTiles.
 */
export const DestinationKey = (d: Destination, ...segments: string[]): string =>
    [d.prefix, ...TenantPathSegments(), ...segments].filter(s => s !== "").join("/")

/**
 * Public URL of a key (only when base_url is registered). Swaps the key's leading prefix (prefix) for the URL-side prefix
 * (url_prefix, defaults to prefix): a public endpoint such as a CDN origin path may be rooted partway into the prefix, so key and URL paths differ.
 */
export const DestinationUrl = (d: Destination, key: string): string | null => {
    if (!d.baseUrl) { return null }
    const rest = d.prefix !== "" && key.startsWith(`${d.prefix}/`) ? key.slice(d.prefix.length + 1) : key
    return [d.baseUrl, d.urlPrefix, rest].filter(s => s !== "").join("/")
}

export interface PutOptions {
    contentType: string
    /** S3 object metadata (dir cannot carry it, so pass dir the raw value) */
    contentEncoding?: "gzip"
}

export interface DestinationWriter {
    /** For s3, store gzipped with Content-Encoding (dir stores raw so a static server can read it as is) */
    readonly storesGzip: boolean
    put(key: string, body: Buffer, opts: PutOptions): Promise<void>
    putFile(key: string, localPath: string, opts: PutOptions): Promise<void>
}

/**
 * Files (PMTiles) are written with Upload from @aws-sdk/lib-storage: a single PUT below the part size, multipart above it
 * (exceeds the 5 GB single-PUT limit, up to the 5 TB S3 object limit). Parts are capped at 10,000, so the part size is derived from the
 * file size (default 16 MB, widened so large files fit in 9,000 parts). On failure Upload aborts the partial parts.
 */
const S3_PART_SIZE_MIN = 16 * 1024 ** 2
const S3_MAX_PARTS = 9_000
/** Number of parts sent in parallel (memory use is part size x this) */
const S3_UPLOAD_QUEUE_SIZE = 4
/** S3 per-object size limit */
const S3_MAX_OBJECT_BYTES = 5 * 1024 ** 4

const s3Clients = new Map<string, S3Client>()

const s3Writer = (d: Destination): DestinationWriter => {
    let client = s3Clients.get(d.name)
    if (!client) {
        // No credentials passed (default resolution: environment variables, SSO profile, IAM role)
        client = new S3Client({ region: d.region, endpoint: d.endpoint, forcePathStyle: d.forcePathStyle })
        s3Clients.set(d.name, client)
    }
    const s3 = client
    return {
        storesGzip: true,
        put: async (key, body, opts) => {
            await s3.send(new PutObjectCommand({
                Bucket: d.bucket, Key: key, Body: body, ContentType: opts.contentType, ContentEncoding: opts.contentEncoding,
            }))
        },
        putFile: async (key, localPath, opts) => {
            const { size } = await fsp.stat(localPath)
            if (size > S3_MAX_OBJECT_BYTES) {
                throw new LayerError("destination_too_large", 422, `file is ${size} bytes; an s3 object is limited to ${S3_MAX_OBJECT_BYTES} bytes`)
            }
            // Close the read stream even on failure (even after abort it holds the fd until GC, and the disk is not freed after unlink)
            const body = createReadStream(localPath)
            try {
                const upload = new Upload({
                    client: s3,
                    params: { Bucket: d.bucket, Key: key, Body: body, ContentType: opts.contentType, ContentEncoding: opts.contentEncoding },
                    partSize: Math.max(S3_PART_SIZE_MIN, Math.ceil(size / S3_MAX_PARTS)),
                    queueSize: S3_UPLOAD_QUEUE_SIZE,
                    leavePartsOnError: false,
                })
                await upload.done()
            } finally {
                body.destroy()
            }
        },
    }
}

const outsideRoot = (root: string, target: string): boolean => {
    const rel = path.relative(root, target)
    return rel === "" ? false : rel.startsWith("..") || path.isAbsolute(rel)
}

/**
 * dir: writes only under the registered root.
 * - The root is realpath'ed (the registration may be a symlink). If the root is missing nothing is written or created (so a forgotten bind mount
 *   does not scatter files inside the container).
 * - Each directory below the root is lstat'ed one level at a time and a symlink is rejected (no escaping the root via a planted symlink).
 *   Only missing levels are created.
 * - The resolved path must also stay inside the root. The file is written to a temp file in the same directory then renamed (a crash leaves no
 *   broken file; rename does not follow a symlink at the target).
 */
const dirWriter = (d: Destination): DestinationWriter => {
    let realRoot: Promise<string> | undefined
    const safeDirs = new Set<string>()
    const rootPath = (): Promise<string> => {
        realRoot ??= fsp.realpath(d.root!).catch(e => {
            realRoot = undefined
            throw new LayerError("destination_unavailable", 503, `destination "${d.name}": root directory is not available (${(e as NodeJS.ErrnoException).code ?? "error"})`)
        })
        return realRoot
    }
    const ensureDir = async (root: string, segments: string[]): Promise<string> => {
        let current = root
        for (const segment of segments) {
            const next = path.join(current, segment)
            if (outsideRoot(root, next)) { throw new LayerError("destination_invalid_path", 500, `destination "${d.name}": path escapes the root`) }
            if (!safeDirs.has(next)) {
                const stat = await fsp.lstat(next).catch((e: NodeJS.ErrnoException) => e.code === "ENOENT" ? null : Promise.reject(e))
                if (!stat) {
                    await fsp.mkdir(next).catch((e: NodeJS.ErrnoException) => e.code === "EEXIST" ? undefined : Promise.reject(e))
                    const made = await fsp.lstat(next)
                    if (!made.isDirectory() || made.isSymbolicLink()) { throw new LayerError("destination_invalid_path", 500, `destination "${d.name}": ${segment} is not a directory`) }
                } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
                    throw new LayerError("destination_invalid_path", 500, `destination "${d.name}": a symlink or non-directory is in the way under the root`)
                }
                safeDirs.add(next)
            }
            current = next
        }
        return current
    }
    const place = async (key: string, write: (tmp: string) => Promise<void>): Promise<void> => {
        const root = await rootPath()
        const segments = key.split("/")
        if (segments.some(s => s === "" || [".", ".."].includes(s))) { throw new LayerError("destination_invalid_path", 500, `destination "${d.name}": invalid key`) }
        const dir = await ensureDir(root, segments.slice(0, -1))
        const target = path.join(dir, segments[segments.length - 1])
        if (outsideRoot(root, target)) { throw new LayerError("destination_invalid_path", 500, `destination "${d.name}": path escapes the root`) }
        const tmp = path.join(dir, `.${segments[segments.length - 1]}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
        try {
            await write(tmp)
            await fsp.rename(tmp, target)
        } catch (e) {
            await _.swallow(() => fsp.unlink(tmp))
            throw e
        }
    }
    return {
        storesGzip: false,
        put: (key, body) => place(key, tmp => fsp.writeFile(tmp, body, { flag: "wx" })),
        putFile: (key, localPath) => place(key, tmp => fsp.copyFile(localPath, tmp, fsp.constants.COPYFILE_EXCL)),
    }
}

/**
 * Rewrites a write failure into a message with only the destination name and the error code. Raw errors (dir root path, s3 endpoint or bucket host,
 * temp file path) would flow through the job row's error_message to the layer owner (an ordinary user), contradicting GET /destinations hiding
 * buckets, roots and endpoints. Raw errors go to the log only. A LayerError (too large etc., our own wording) passes through unchanged.
 */
const guardWrites = (d: Destination, w: DestinationWriter): DestinationWriter => {
    const wrap = async (op: () => Promise<void>): Promise<void> => {
        try {
            await op()
        } catch (e) {
            if (e instanceof LayerError) { throw e }
            const code = (e as { code?: string, name?: string })?.code ?? (e as { name?: string })?.name ?? "Error"
            console.error("[DESTINATION]", `write to "${d.name}" failed`, e)
            throw new LayerError("destination_write_failed", 502, `destination "${d.name}": write failed (${code})`)
        }
    }
    return {
        storesGzip: w.storesGzip,
        put: (key, body, opts) => wrap(() => w.put(key, body, opts)),
        putFile: (key, localPath, opts) => wrap(() => w.putFile(key, localPath, opts)),
    }
}

/** Write entry point (download destinations store into tile-server's PMTILES_DIR, handled by the caller) */
export const OpenDestinationWriter = (d: Destination): DestinationWriter => {
    if (d.type === "s3") { return guardWrites(d, s3Writer(d)) }
    if (d.type === "dir") { return guardWrites(d, dirWriter(d)) }
    throw new LayerError("system_error", 500, `destination "${d.name}" (type ${d.type}) has no writer`)
}
