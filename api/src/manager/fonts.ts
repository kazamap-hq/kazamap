import { createHash, randomBytes } from "node:crypto"
import { accessSync, constants as fsConstants, createWriteStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Transform, type Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { inflateRawSync } from "node:zlib"
import { IsMacJunk, ReadZipDirectoryAt, ReadZipEntryAt, ZipDirectoryError, ZipTooManyEntriesError, type ZipEntry, type ZipReadAt } from "kazamap-shared/ingest/zip"
import { Packs } from "kazamap-shared/plugin/registry"
import { FONTSTACK_RE, type FontDefinition } from "kazamap-shared/plugin/types"
import {
    FONT_PACK_LIMITS, INSTALLED_FONT_ID_RE, SETUP_FONT_TOKEN_RE, SETUP_FONTS_MAX,
    type FontInstallError, type FontListItem, type FontPackInfo, type InstalledFontManifest, type SetupFontResult, type SetupFontUpload,
} from "kazamap-shared/types/fonts"
import { BUILTIN_FONTS } from "kazamap-shared/types/map"

// Fonts added at runtime: validates an admin-supplied pbf zip and places it in the volume (FONT_STORE_DIR; font_store in compose).
// The web UI nginx looks in /fonts/ first in the volume, then in the image (webui/nginx.conf.template).
//
// SECURITY (zip extraction, file writes):
// - Only an admin may add fonts (post_fonts in service/system.ts; API keys are not allowed). A zip with no fixed definition is accepted after a structural check only (admin actions are not restricted).
// - The zip is not handed to unzip. Names from the central directory are checked one by one and written to paths chosen here (same approach as webui/fonts/unzip_pbf.sh).
//   Allowed names: <fontstack>/<digits>-<digits>.pbf, a license file (at the root or inside a fontstack) and kazamap-font.json at the root. Any other name is an error, not ignored
//   (.. and absolute paths are turned into null by NormalizeZipEntry, so they are errors too; a fontstack matches FONTSTACK_RE: alphanumerics, space, - and _, no . or /).
// - Size limits (FONT_PACK_LIMITS): the zip itself, number of directory entries (checked from the EOCD count before reading the directory), number of fontstacks, number of pbf files,
//   one pbf (stopped while inflating by maxOutputLength of inflateRawSync) and the total per fontstack. Central directory sizes can be forged,
//   so an inflated length that differs from the listed value means a broken zip.
// - Placement: extract into a temp directory (.tmp) in the volume, rename per fontstack only after everything passes, and write the catalog entry (.installed/<id>.json) last.
//   An id or fontstack that already exists in the image (built-in = core and packs in the build) or in another catalog entry is rejected (never overwritten).
// - pbf contents are not inspected (nginx serves them as static files; if MapLibre cannot read one, glyphs just do not show; nginx sends nosniff and a sandbox CSP).

const INSTALLED_DIR = ".installed"
const TMP_DIR = ".tmp"
const INFO_FILE = "kazamap-font.json"
const LICENSE_RE = /^(?:LICENSE|LICENSE\.txt|LICENSE\.md|OFL\.txt|OFL-1\.1\.txt|COPYING|COPYING\.txt)$/i
const PBF_RE = /^[0-9]{1,5}-[0-9]{1,5}\.pbf$/

/** Font store (a volume in compose). Without FONT_STORE_DIR nothing can be added (only the fonts in the image). */
export const FontStoreRoot = (): string | null => process.env.FONT_STORE_DIR || null

/** Whether the store is writable. */
export const FontStoreAvailable = (): boolean => {
    const root = FontStoreRoot()
    if (!root) { return false }
    try {
        accessSync(root, fsConstants.W_OK)
        return true
    } catch {
        return false
    }
}

/** Fonts in the image (core + packs in the build; whatever is in /fonts of the image regardless of active regions). */
export const ImageFonts = (): FontDefinition[] => {
    const all = [...BUILTIN_FONTS, ...Packs().flatMap(p => p.pack.fonts ?? [])]
    return all.filter((f, i) => all.findIndex(g => g.id === f.id) === i)
}

export class FontInstallFailure extends Error {
    constructor(readonly reason: FontInstallError, message: string) {
        super(message)
    }
}
const fail = (reason: FontInstallError, message: string): never => { throw new FontInstallFailure(reason, message) }

// ------------------------------------------------------------------ catalog

const isLabel = (v: unknown): v is Record<string, string> =>
    !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 && Object.values(v).every(s => typeof s === "string" && s.length > 0 && s.length <= 200)

/** Reads one catalog entry (null if malformed; entries may be placed by hand, so only the fields in use are checked). */
const readManifest = (file: string): InstalledFontManifest | null => {
    try {
        const m = JSON.parse(readFileSync(file, "utf8")) as Partial<InstalledFontManifest>
        if (typeof m.id !== "string" || !INSTALLED_FONT_ID_RE.test(m.id) || path.basename(file) !== `${m.id}.json`) { return null }
        if (!isLabel(m.label) || !Array.isArray(m.fonts) || !m.fonts.length || !m.fonts.every(f => typeof f === "string" && FONTSTACK_RE.test(f))) { return null }
        return {
            id: m.id,
            label: m.label,
            fonts: m.fonts,
            sha256: typeof m.sha256 === "string" ? m.sha256 : "",
            bytes: typeof m.bytes === "number" ? m.bytes : 0,
            license: typeof m.license === "string" ? m.license : null,
            version: typeof m.version === "string" ? m.version : null,
            installed_at: typeof m.installed_at === "string" ? m.installed_at : "",
            installed_by: typeof m.installed_by === "string" ? m.installed_by : null,
        }
    } catch {
        return null
    }
}

let cache: { root: string, mtimeMs: number, manifests: InstalledFontManifest[] } | null = null
const warned = new Set<string>()

/**
 * Catalog of added fonts (re-read when the modification time of the .installed directory changes; hand-placed entries are picked up too).
 * Entries without 0-255.pbf in a fontstack, or whose id or fontstack overlaps a font in the image, are not used (one warning).
 * fresh reads without the cache (to detect conflicts between add and delete; on stores with coarse modification times the time may not change for an entry just added).
 */
export const InstalledFontManifests = (options: { fresh?: boolean } = {}): InstalledFontManifest[] => {
    const root = FontStoreRoot()
    if (!root) { return [] }
    const dir = path.join(root, INSTALLED_DIR)
    let mtimeMs: number
    try {
        mtimeMs = statSync(dir).mtimeMs
    } catch {
        return []
    }
    if (!options.fresh && cache?.root === root && cache.mtimeMs === mtimeMs) { return cache.manifests }
    const image = ImageFonts()
    const imageStacks = new Set(image.flatMap(f => f.fonts))
    const seenStacks = new Set<string>()
    const manifests: InstalledFontManifest[] = []
    for (const name of readdirSync(dir).filter(n => n.endsWith(".json")).sort()) {
        const m = readManifest(path.join(dir, name))
        const skip = (why: string) => {
            if (!warned.has(`${name}:${why}`)) { warned.add(`${name}:${why}`); console.warn("[FONTS]", `installed font ${name} is ignored: ${why}`) }
        }
        if (!m) { skip("invalid manifest"); continue }
        if (image.some(f => f.id === m.id) || m.fonts.some(f => imageStacks.has(f) || seenStacks.has(f))) { skip("id or fontstack conflicts with another font"); continue }
        if (!m.fonts.every(f => existsSync(path.join(root, f, "0-255.pbf")))) { skip("fontstack directory is missing"); continue }
        m.fonts.forEach(f => seenStacks.add(f))
        manifests.push(m)
    }
    cache = { root, mtimeMs, manifests }
    return manifests
}

/** Definitions of added fonts (appended to fonts of GET /system/map). */
export const InstalledFonts = (): FontDefinition[] => InstalledFontManifests().map(m => ({ id: m.id, label: m.label, fonts: m.fonts }))

/** List of fonts (in the image + added; the "Fonts" section of system settings). */
export const ListFonts = (): FontListItem[] => [
    ...ImageFonts().map(f => ({ id: f.id, label: f.label, fonts: f.fonts, origin: "image" as const, bytes: null, license: null, version: null, installed_at: null })),
    ...InstalledFontManifests().map(m => ({
        id: m.id, label: m.label, fonts: m.fonts, origin: "added" as const, bytes: m.bytes, license: m.license, version: m.version, installed_at: m.installed_at || null,
    })),
]

// ------------------------------------------------------------------ install

/** Validates kazamap-font.json (unknown keys are ignored; accepted even if the font author added version or attribution). */
const parseInfo = (raw: unknown): FontPackInfo => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { return fail("invalid_info", `${INFO_FILE} is not an object`) }
    const r = raw as Record<string, unknown>
    const info: FontPackInfo = {}
    if (r.id !== undefined) {
        if (typeof r.id !== "string" || !INSTALLED_FONT_ID_RE.test(r.id)) { fail("invalid_info", `${INFO_FILE}: id must match ${INSTALLED_FONT_ID_RE}`) }
        info.id = r.id as string
    }
    if (r.label !== undefined) {
        if (typeof r.label === "string" ? !r.label.trim() || r.label.length > 200 : !isLabel(r.label)) { fail("invalid_info", `${INFO_FILE}: label must be a string or an object of locale to string`) }
        info.label = r.label as FontPackInfo["label"]
    }
    if (r.fonts !== undefined) {
        if (!Array.isArray(r.fonts) || !r.fonts.length || !r.fonts.every(f => typeof f === "string" && FONTSTACK_RE.test(f)) || new Set(r.fonts).size !== r.fonts.length) {
            fail("invalid_info", `${INFO_FILE}: fonts must be a non-empty array of distinct fontstack names`)
        }
        info.fonts = r.fonts as string[]
    }
    for (const key of ["license", "version"] as const) {
        if (r[key] === undefined) { continue }
        if (typeof r[key] !== "string" || !(r[key] as string).trim() || (r[key] as string).length > 64) { fail("invalid_info", `${INFO_FILE}: ${key} must be a short string`) }
        info[key] = r[key] as string
    }
    return info
}

/** Names containing Regular first, the rest in name order (the default among weights comes first). */
const orderFontstacks = (names: string[]): string[] =>
    [...names].sort((a, b) => Number(/regular/i.test(b)) - Number(/regular/i.test(a)) || a.localeCompare(b))

interface PackLayout {
    info: FontPackInfo
    /** fontstack -> its pbf entries */
    stacks: Map<string, ZipEntry[]>
    /** fontstack -> its license (the root one if there is none) */
    licenses: Map<string, ZipEntry>
    rootLicense: ZipEntry | null
    order: string[]
}

const inflate = (data: Uint8Array, size: number): Uint8Array => {
    try {
        return inflateRawSync(data, { maxOutputLength: Math.max(size, 1) })
    } catch {
        // Exceeded maxOutputLength (the directory size was forged) or a broken deflate
        return fail("invalid_zip", "a zip entry is broken or larger than its listed size")
    }
}

/** Reads the listing from the directory and checks disallowed names and limits (writes nothing yet). */
const layoutOf = async (readAt: ZipReadAt, entries: ZipEntry[]): Promise<PackLayout> => {
    const stacks = new Map<string, ZipEntry[]>()
    const licenses = new Map<string, ZipEntry>()
    let rootLicense: ZipEntry | null = null
    let infoEntry: ZipEntry | null = null
    const seen = new Set<string>()
    for (const e of entries) {
        if (e.name.endsWith("/") && e.size === 0) { continue }
        if (e.path === null) { fail("unexpected_entry", `unexpected entry: ${e.name}`) }
        const p = e.path!
        if (IsMacJunk(p) || p === ".DS_Store" || p.endsWith("/.DS_Store")) { continue }
        if (e.encrypted) { fail("invalid_zip", `encrypted entry: ${e.name}`) }
        if (seen.has(p)) { fail("invalid_zip", `duplicate entry: ${e.name}`) }
        // The compressed size is read into memory as is before inflating, so entries out of line with the inflated size (checked against the limit below) are dropped unread.
        // deflate grows slightly on incompressible data (zlib deflateBound is about size + size/4096 + a few bytes)
        if (e.compressedSize > e.size + Math.ceil(e.size / 1024) + 1024) { fail("invalid_zip", `${e.name}: the compressed size is larger than its listed size`) }
        seen.add(p)
        const parts = p.split("/")
        if (parts.length === 1 && p === INFO_FILE) { infoEntry = e; continue }
        if (parts.length === 1 && LICENSE_RE.test(p)) { rootLicense ??= e; continue }
        if (parts.length === 2 && FONTSTACK_RE.test(parts[0])) {
            if (PBF_RE.test(parts[1])) {
                const list = stacks.get(parts[0]) ?? []
                list.push(e)
                stacks.set(parts[0], list)
                continue
            }
            if (LICENSE_RE.test(parts[1])) {
                if (!licenses.has(parts[0])) { licenses.set(parts[0], e) }
                continue
            }
        }
        fail("unexpected_entry", `unexpected entry: ${e.name} (only <fontstack>/<start>-<end>.pbf, a license file and ${INFO_FILE} are allowed)`)
    }
    let info: FontPackInfo = {}
    if (infoEntry) {
        const bytes = await ReadZipEntryAt(readAt, infoEntry, inflate, FONT_PACK_LIMITS.manifestBytes).catch(e => {
            if (e instanceof FontInstallFailure) { throw e }
            return fail("too_large", `${INFO_FILE} is larger than ${FONT_PACK_LIMITS.manifestBytes} bytes`)
        })
        let raw: unknown
        try {
            raw = JSON.parse(Buffer.from(bytes).toString("utf8"))
        } catch {
            fail("invalid_info", `${INFO_FILE} is not JSON`)
        }
        info = parseInfo(raw)
    }
    if (!stacks.size) { fail("no_fontstack", "no <fontstack>/<start>-<end>.pbf in the zip") }
    let order: string[]
    if (info.fonts) {
        const missing = info.fonts.filter(f => !stacks.has(f))
        if (missing.length) { fail("invalid_info", `${INFO_FILE}: fonts not in the zip: ${missing.join(", ")}`) }
        order = info.fonts
    } else {
        order = orderFontstacks([...stacks.keys()])
    }
    if (order.length > FONT_PACK_LIMITS.fontstacks) { fail("too_large", `more than ${FONT_PACK_LIMITS.fontstacks} fontstacks`) }
    for (const name of order) {
        const list = stacks.get(name)!
        if (list.length > FONT_PACK_LIMITS.pbfPerFontstack) { fail("too_large", `more than ${FONT_PACK_LIMITS.pbfPerFontstack} pbf files in ${name}`) }
        if (!list.some(e => e.path === `${name}/0-255.pbf`)) { fail("no_fontstack", `${name}/0-255.pbf is not in the zip`) }
        if (list.some(e => e.size > FONT_PACK_LIMITS.pbfBytes)) { fail("too_large", `a pbf in ${name} is larger than ${FONT_PACK_LIMITS.pbfBytes} bytes`) }
        if (list.reduce((s, e) => s + e.size, 0) > FONT_PACK_LIMITS.fontstackBytes) { fail("too_large", `${name} is larger than ${FONT_PACK_LIMITS.fontstackBytes} bytes`) }
    }
    for (const lic of [rootLicense, ...order.map(n => licenses.get(n) ?? null)]) {
        if (lic && lic.size > FONT_PACK_LIMITS.licenseBytes) { fail("too_large", `${lic.name} is larger than ${FONT_PACK_LIMITS.licenseBytes} bytes`) }
    }
    return { info, stacks, licenses, rootLicense, order }
}

const sha256Of = async (file: string): Promise<string> => {
    const hash = createHash("sha256")
    const fh = await open(file, "r")
    try {
        for await (const chunk of fh.createReadStream()) { hash.update(chunk as Buffer) }
    } finally {
        await fh.close().catch(() => undefined)
    }
    return hash.digest("hex")
}

const dirBytes = async (dir: string): Promise<number> => {
    let total = 0
    for (const name of await readdir(dir)) { total += (await stat(path.join(dir, name))).size }
    return total
}

/** One install at a time (so two never place the same fontstack concurrently). */
let installing: Promise<unknown> = Promise.resolve()
const serially = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = installing.then(fn, fn)
    installing = run.catch(() => undefined)
    return run
}

/** Working directory under the store (inside the same volume, so rename can place it). */
export const FontStoreTempPath = async (prefix: string): Promise<string> => {
    const root = FontStoreRoot()
    if (!root || !FontStoreAvailable()) { return fail("store_unavailable", "the font store (FONT_STORE_DIR) is not available") }
    await mkdir(path.join(root, TMP_DIR), { recursive: true })
    return path.join(root, TMP_DIR, `${prefix}-${randomBytes(8).toString("hex")}`)
}

/**
 * Validates a font zip (zipPath, a temp file placed by the caller, who also deletes it) and adds it to the store. The display name is label (input when passing) ->
 * label in kazamap-font.json -> the name of the first fontstack. Failure is a FontInstallFailure (reason, message).
 */
export const InstallFontPack = (zipPath: string, options: { label?: string | null, uid: string | null }): Promise<InstalledFontManifest> => serially(async () => {
    const root = FontStoreRoot()
    if (!root || !FontStoreAvailable()) { return fail("store_unavailable", "the font store (FONT_STORE_DIR) is not available") }
    const size = (await stat(zipPath)).size
    if (size > FONT_PACK_LIMITS.zipBytes) { fail("too_large", `the zip is larger than ${FONT_PACK_LIMITS.zipBytes} bytes`) }
    const fh = await open(zipPath, "r")
    const work = await FontStoreTempPath("install")
    const placed: string[] = []
    try {
        const readAt: ZipReadAt = async (position, length) => {
            const buf = Buffer.alloc(length)
            const { bytesRead } = await fh.read(buf, 0, length, position)
            return buf.subarray(0, bytesRead)
        }
        const entries = await ReadZipDirectoryAt(readAt, size, { maxEntries: FONT_PACK_LIMITS.zipEntries }).catch(e =>
            e instanceof ZipTooManyEntriesError ? fail("too_large", `the zip has ${e.message}`)
            : e instanceof ZipDirectoryError ? fail("invalid_zip", e.message) : Promise.reject(e))
        const layout = await layoutOf(readAt, entries)
        const sha256 = await sha256Of(zipPath)
        const id = layout.info.id ?? `custom_${sha256.slice(0, 8)}`

        // Check it does not overlap the image or other added fonts (never overwrite)
        const image = ImageFonts()
        const installed = InstalledFontManifests({ fresh: true })
        if (image.some(f => f.id === id) || installed.some(m => m.id === id) || existsSync(path.join(root, INSTALLED_DIR, `${id}.json`))) {
            fail("conflict", `font id "${id}" already exists`)
        }
        const taken = new Set([...image, ...installed].flatMap(f => f.fonts))
        const clash = layout.order.filter(f => taken.has(f))
        if (clash.length) { fail("conflict", `fontstack already exists: ${clash.join(", ")}`) }

        // Extract into the temp directory
        const readEntry = (e: ZipEntry, max: number) => ReadZipEntryAt(readAt, e, inflate, max).catch(err => {
            if (err instanceof FontInstallFailure) { throw err }
            return fail("invalid_zip", err instanceof Error ? err.message : String(err))
        })
        for (const name of layout.order) {
            const dest = path.join(work, name)
            await mkdir(dest, { recursive: true })
            let total = 0
            for (const e of layout.stacks.get(name)!) {
                const data = await readEntry(e, FONT_PACK_LIMITS.pbfBytes)
                if (data.length !== e.size) { fail("invalid_zip", `${e.name} does not match its listed size`) }
                total += data.length
                if (total > FONT_PACK_LIMITS.fontstackBytes) { fail("too_large", `${name} is larger than ${FONT_PACK_LIMITS.fontstackBytes} bytes`) }
                await writeFile(path.join(dest, path.basename(e.path!)), data)
            }
            const lic = layout.licenses.get(name) ?? layout.rootLicense
            if (lic) { await writeFile(path.join(dest, "LICENSE.txt"), await readEntry(lic, FONT_PACK_LIMITS.licenseBytes)) }
        }

        // Place per fontstack. A same-named directory with no catalog entry (left over from an earlier failure) is deleted first
        for (const name of layout.order) {
            const target = path.join(root, name)
            await rm(target, { recursive: true, force: true })
            await rename(path.join(work, name), target)
            placed.push(target)
        }
        let bytes = 0
        for (const target of placed) { bytes += await dirBytes(target) }
        const label = options.label?.trim()
            ? { en_US: options.label.trim() }
            : typeof layout.info.label === "string" ? { en_US: layout.info.label.trim() } : layout.info.label ?? { en_US: layout.order[0] }
        const manifest: InstalledFontManifest = {
            id, label, fonts: layout.order, sha256, bytes,
            license: layout.info.license ?? null, version: layout.info.version ?? null,
            installed_at: new Date().toISOString(), installed_by: options.uid,
        }
        await mkdir(path.join(root, INSTALLED_DIR), { recursive: true })
        const tmpManifest = path.join(work, `${id}.json`)
        await writeFile(tmpManifest, JSON.stringify(manifest, null, 2))
        await rename(tmpManifest, path.join(root, INSTALLED_DIR, `${id}.json`))
        placed.length = 0
        return manifest
    } finally {
        await fh.close().catch(() => undefined)
        // On failure midway, also put back the fontstacks already placed
        for (const target of placed) { await rm(target, { recursive: true, force: true }).catch(() => undefined) }
        await rm(work, { recursive: true, force: true }).catch(() => undefined)
    }
})

/** Deletes an added font (the catalog entry first, removing it from the served list, then the fontstack directories). False for an unknown id. Fonts in the image cannot be deleted (no catalog entry, so false). */
export const RemoveInstalledFont = (id: string): Promise<boolean> => serially(async () => {
    const root = FontStoreRoot()
    if (!root || !INSTALLED_FONT_ID_RE.test(id)) { return false }
    const file = path.join(root, INSTALLED_DIR, `${id}.json`)
    const manifest = existsSync(file) ? readManifest(file) : null
    if (!manifest) { return false }
    // Delete only fontstacks no other catalog entry holds (so a hand-placed entry with the same name does not cause another font's pbf to be deleted)
    const others = new Set(InstalledFontManifests({ fresh: true }).filter(m => m.id !== id).flatMap(m => m.fonts))
    await rm(file, { force: true })
    for (const name of manifest.fonts.filter(f => !others.has(f))) { await rm(path.join(root, name), { recursive: true, force: true }) }
    return true
})

// ------------------------------------------------------------------ receiving (POST /system/fonts, POST /setup/fonts)

/** Content-Type accepted as a font zip. */
export const FONT_ZIP_CONTENT_TYPES = ["application/zip", "application/octet-stream", "application/x-zip-compressed"]

/** Streams a font zip body to a temp file. Returns false above the limit (FONT_PACK_LIMITS.zipBytes); the caller deletes the partial file. */
export const ReceiveFontZip = async (body: Readable, dest: string): Promise<boolean> => {
    let received = 0
    let tooLarge = false
    const limit = new Transform({
        transform(chunk: Buffer, _enc, done) {
            received += chunk.length
            if (received > FONT_PACK_LIMITS.zipBytes) {
                tooLarge = true
                done(new Error("too large"))
                return
            }
            done(null, chunk)
        },
    })
    try {
        await pipeline(body, limit, createWriteStream(dest))
    } catch (e) {
        if (tooLarge) { return false }
        throw e
    }
    return true
}

// ------------------------------------------------------------------ temporary staging for first setup
// SECURITY (unauthenticated upload): POST /setup/fonts is open to guests while unconfigured (same treatment as setup itself). Staging only puts an unvalidated zip at .tmp/setup-<token>.zip
// and places nothing in the served location (the fontstack directories). Fonts are installed only after POST /setup has written the config (InstallSetupFonts; validation is InstallFontPack).
// The token is 16 random bytes in hex and is checked with SETUP_FONT_TOKEN_RE before it is used in a path.

const SETUP_STAGE_PREFIX = "setup-"
/** How long an unused staged zip is kept before deletion. */
const SETUP_STAGE_TTL_MS = 24 * 60 * 60 * 1000

const setupStagePath = (root: string, token: string): string | null =>
    SETUP_FONT_TOKEN_RE.test(token) ? path.join(root, TMP_DIR, `${SETUP_STAGE_PREFIX}${token}.zip`) : null

/** How long in-progress work (install-* and upload-* of FontStoreTempPath) is kept before it counts as leftover. */
const WORK_STALE_MS = 60 * 60 * 1000
const WORK_NAME_RE = /^(?:install|upload)-[0-9a-f]{16}$/

/**
 * Deletes leftovers in the store .tmp. Staged setup zips (setup-*) older than 24 hours, or all of them when setupDone (afterwards POST /setup/fonts returns 409,
 * so they are never used). In-progress work (install-*, upload-*) older than 1 hour (leftovers when the process died before finally ran).
 * Called at startup (setupDone is IsConfigured()), right after setup finishes, and when a staged zip is created.
 */
export const SweepFontStoreTemp = async (options: { setupDone: boolean }): Promise<void> => {
    const root = FontStoreRoot()
    if (!root) { return }
    const dir = path.join(root, TMP_DIR)
    const names = await readdir(dir).catch(() => [] as string[])
    const now = Date.now()
    for (const name of names) {
        const isSetup = name.startsWith(SETUP_STAGE_PREFIX)
        if (!isSetup && !WORK_NAME_RE.test(name)) { continue }
        const s = await stat(path.join(dir, name)).catch(() => null)
        if (!s) { continue }
        const age = now - s.mtimeMs
        if (isSetup ? options.setupDone || age > SETUP_STAGE_TTL_MS : age > WORK_STALE_MS) {
            await rm(path.join(dir, name), { recursive: true, force: true }).catch(() => undefined)
        }
    }
}

/** Creates the staging location (store_unavailable when there is no store). The caller (ReceiveFontZip) writes to it; delete with DiscardSetupFonts on failure. */
export const NewSetupFontStage = async (): Promise<{ token: string, file: string }> => {
    const root = FontStoreRoot()
    if (!root || !FontStoreAvailable()) { return fail("store_unavailable", "the font store (FONT_STORE_DIR) is not available") }
    await mkdir(path.join(root, TMP_DIR), { recursive: true })
    await SweepFontStoreTemp({ setupDone: false })
    const token = randomBytes(16).toString("hex")
    return { token, file: setupStagePath(root, token)! }
}

/** Reads fonts in the POST /setup body (malformed entries and duplicate tokens are dropped, up to SETUP_FONTS_MAX). */
export const ReadSetupFontUploads = (value: unknown): SetupFontUpload[] => {
    if (!Array.isArray(value)) { return [] }
    const out: SetupFontUpload[] = []
    for (const v of value) {
        const token = (v as SetupFontUpload | null)?.token
        if (typeof token !== "string" || !SETUP_FONT_TOKEN_RE.test(token) || out.some(o => o.token === token)) { continue }
        const label = (v as SetupFontUpload).label
        out.push({ token, ...typeof label === "string" && label.trim() ? { label: label.trim().slice(0, 200) } : {} })
        if (out.length >= SETUP_FONTS_MAX) { break }
    }
    return out
}

/** Default interval for calling keepAlive.tick while installing. */
const SETUP_KEEP_ALIVE_MS = 15 * 1000

/**
 * Installs staged zips (one at a time; each staged zip is deleted after installing). A failure does not stop the others and is written in the result.
 * While installing, keepAlive.tick is called every everyMs (default 15 s): it writes a comment line to the SSE of POST /setup so the idle timeout of the front nginx or ALB
 * (default 60 s) does not cut the connection before done.
 */
export const InstallSetupFonts = async (uploads: SetupFontUpload[], options: { keepAlive?: { tick: () => void, everyMs?: number } } = {}): Promise<SetupFontResult[]> => {
    const keepAlive = options.keepAlive
    const timer = keepAlive && uploads.length ? setInterval(keepAlive.tick, keepAlive.everyMs ?? SETUP_KEEP_ALIVE_MS) : null
    try {
        return await installSetupFonts(uploads)
    } finally {
        if (timer) { clearInterval(timer) }
    }
}

const installSetupFonts = async (uploads: SetupFontUpload[]): Promise<SetupFontResult[]> => {
    const root = FontStoreRoot()
    const results: SetupFontResult[] = []
    for (const u of uploads) {
        const file = root ? setupStagePath(root, u.token) : null
        if (!file || !existsSync(file)) {
            results.push({ token: u.token, id: null, fonts: [], reason: root ? "not_found" : "store_unavailable", message: root ? "the uploaded zip is gone (expired or already used)" : "the font store (FONT_STORE_DIR) is not available" })
            continue
        }
        try {
            const m = await InstallFontPack(file, { label: u.label ?? null, uid: null })
            results.push({ token: u.token, id: m.id, fonts: m.fonts, reason: null, message: null })
        } catch (e) {
            if (!(e instanceof FontInstallFailure)) { console.error("[FONTS]", "failed to install a font in the setup", (e as Error)?.message) }
            // The message of an unexpected exception (ENOSPC etc.) contains the absolute path of the store, so it is not returned and only logged
            results.push({ token: u.token, id: null, fonts: [], reason: e instanceof FontInstallFailure ? e.reason : "invalid_zip", message: e instanceof FontInstallFailure ? e.message : "the font could not be installed (see the api log)" })
        } finally {
            await rm(file, { force: true }).catch(() => undefined)
        }
    }
    return results
}

/** Deletes staged zips (when setup failed or was interrupted). */
export const DiscardSetupFonts = async (tokens: string[]): Promise<void> => {
    const root = FontStoreRoot()
    if (!root) { return }
    for (const token of tokens) {
        const file = setupStagePath(root, token)
        if (file) { await rm(file, { force: true }).catch(() => undefined) }
    }
}
