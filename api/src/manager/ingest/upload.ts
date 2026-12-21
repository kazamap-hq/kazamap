import { randomUUID } from "node:crypto"
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs"
import path from "node:path"
import _ from "ansuko"
import { FileStore } from "@tus/file-store"
import { ERRORS, EVENTS, Server, type Upload } from "@tus/server"
import type { RequestEvent } from "@src/app"
import { IMPORT_SERVER_PREVIEW_ROWS, ImportServerInspection, ImportServerPreviewRequest, ImportUploadHint, ImportUploadHintsRequest } from "kazamap-shared/types/import"
import { RunHintsInChild, RunPreviewInChild } from "./child"
import { IngestError } from "./error"
import { GenerateImportId, GetImportConfig, IngestTempRoot, SourceFileName } from "./store"
import { IsUid } from "kazamap-shared/uid"

// Resumable uploads (tus) and the server preview of uploaded files.
//
//   POST   /imports/uploads             tus create (Upload-Length is required; the id is a kazamap UID)
//   HEAD   /imports/uploads/:id         tus resume position
//   PATCH  /imports/uploads/:id         tus continue (chunk)
//   DELETE /imports/uploads/:id         tus cancel (removes the uploaded file)
//   POST   /imports/uploads/:id/inspect  server preview: the targets inside a zip and the list of layers (JSON)
//   POST   /imports/uploads/:id/preview  server preview: the first rows (GeoParquet)
//   POST   /imports/uploads/:id/hints    supplementary hints: row count, overall extent and scattered points per input (JSON)
//   POST   /imports (JSON { plan, upload_id, upload_uses? } or { plan, uploads: [{ id, uses? }] })  imports uploaded files (ClaimUploads moves them into the import's temp directory)
//
// One uploaded file can be used by several Plans (references are counted and the file is removed at the last use):
//   the first import sends upload_uses (the number of Plans that will use it), and the remaining count is kept in the tus info metadata (kz_uses).
//   While uses remain, a hard link is made into the import's temp directory (same file system; the contents are not copied);
//   the last use makes the link and then removes the file from the upload storage.
//   A file that is no longer needed midway (the Plan was rejected) is removed by the web UI with a tus DELETE (if that fails, it expires anyway).
//
// Storage is <INGEST_TEMP_DIR>/uploads (the same file system as the import temp directory; an import only makes a hard link).
//   <id>          the data (tus FileStore)
//   <id>.json     tus info (size, metadata; the owner's kz_user is put in by onUploadCreate)
//   <id>.preview/ work directory of the server preview (unpacked FileGDB, parquet)
// The expiry (import.upload.ttl_hours) counts from the last write or use, and the worker's cleanup (CleanupUploads) removes expired ones.
//
// SECURITY (upload ownership):
// - Creating needs at least the API user role (router role). The owner (uid in users_live) is put into the metadata by onUploadCreate on the server
//   (a kz_user sent by the client is overwritten).
// - HEAD / PATCH / DELETE, preview, hints and import are for the owner only (when an import uses several files, all of them must be the owner's).
//   To other users it looks the same as "not found" (404), so the existence of an id is not revealed.
// - The tus GET (file download) is not routed.
// - One user can have at most UPLOADS_PER_USER_MAX uploads at once (so the disk cannot be filled; there is no limit on the total size).
// - With several api instances, tus continuation must reach the same directory on the same instance (share INGEST_TEMP_DIR, or use sticky routing).

/** Metadata name that holds the owner (uid in users_live) */
const OWNER_KEY = "kz_user"
/** Metadata name that holds the remaining number of imports that can use the file (when one file is used by several Plans; set by the first import; 1 when absent) */
const USES_KEY = "kz_uses"
/** Metadata keys kept from the client (only the original file name, for display) */
const CLIENT_METADATA_KEYS = ["filename"]
const METADATA_VALUE_MAX = 1024
/** Number of uploads one user can have at once (in progress or not yet imported) */
export const UPLOADS_PER_USER_MAX = 10
/** Number of server previews that run at once (per api process; each uses one child process and one DuckDB) */
const PREVIEW_CONCURRENCY = 2
/** Time limit of a server preview (including unpacking a big FileGDB; kept within the nginx proxy_read_timeout of 600s) */
const PREVIEW_TIMEOUT_MS = 9 * 60 * 1000

export const UploadDir = () => path.join(IngestTempRoot(), "uploads")
const dataPath = (id: string) => path.join(UploadDir(), id)
const infoPath = (id: string) => path.join(UploadDir(), `${id}.json`)
const previewDir = (id: string) => path.join(UploadDir(), `${id}.preview`)

/** Gets the user uid that AuthGateway put on the express request, from the tus hook's Request (srvx) */
const userUidOf = (req: { runtime?: { node?: { req: unknown } } }): string | null =>
    (req.runtime?.node?.req as RequestEvent | undefined)?.userInfo?.user?.uid ?? null

let store: FileStore | null = null
let server: Server | null = null

const uploadStore = () => {
    store ??= new FileStore({ directory: UploadDir() })
    return store
}

/** Info of an uploaded file (null when missing) */
const findUpload = async (id: string): Promise<Upload | null> => {
    if (!IsUid(id)) { return null }
    try {
        return await uploadStore().getUpload(id)
    } catch {
        return null
    }
}

/** Only the owner's (another user's, or a missing one, gives null) */
const ownedUpload = async (id: string, userUid: string | null) => {
    const upload = await findUpload(id)
    return upload && userUid && upload.metadata?.[OWNER_KEY] === userUid ? upload : null
}

/** The info files of uploads (id, owner and last modified) */
const listUploads = () => {
    let names: string[]
    try {
        names = readdirSync(UploadDir())
    } catch {
        return []
    }
    return names.flatMap(name => {
        const id = name.replace(/\.json$/, "")
        if (!name.endsWith(".json") || !IsUid(id)) { return [] }
        try {
            const info = JSON.parse(readFileSync(infoPath(id), "utf8")) as { metadata?: Record<string, string | null> }
            const mtimes = [infoPath(id), dataPath(id)].filter(existsSync).map(p => statSync(p).mtimeMs)
            return [{ id, owner: info.metadata?.[OWNER_KEY] ?? null, mtimeMs: Math.max(...mtimes) }]
        } catch {
            return [{ id, owner: null, mtimeMs: 0 }]
        }
    })
}

/** The tus server (one per process). Pass express requests to handle (service/imports.ts) */
export const UploadServer = () => {
    if (server) { return server }
    server = new Server({
        path: "/imports/uploads",
        datastore: uploadStore(),
        // The id is a kazamap UID (only characters usable in a path; the same shape as an import id)
        namingFunction: () => GenerateImportId(),
        maxSize: () => GetImportConfig().upload.max_bytes,
        // Location is relative to the create URL (the web UI sends from under /api, and the api does not know that prefix)
        generateUrl: (_req, { id }) => `uploads/${id}`,
        getFileIdFromRequest: (_req, last) => last && IsUid(last) ? last : undefined,
        // CORS is left to CorsGateway (the tus default is Access-Control-Allow-Origin: *)
        allowedOrigins: () => false,
        onUploadCreate: async (req, upload) => {
            const owner = userUidOf(req)
            if (!owner) { throw { status_code: 401, body: "Unauthorized\n" } }
            // Uploads whose size is decided later (Upload-Defer-Length) are not accepted (the limit is checked first)
            if (upload.size === undefined) { throw { status_code: 400, body: "Upload-Length is required\n" } }
            if (listUploads().filter(u => u.owner === owner).length >= UPLOADS_PER_USER_MAX) {
                throw { status_code: 429, body: `Too many uploads (max ${UPLOADS_PER_USER_MAX})\n` }
            }
            const metadata = Object.fromEntries(CLIENT_METADATA_KEYS.flatMap(k => {
                const v = upload.metadata?.[k]
                return typeof v === "string" ? [[k, v.slice(0, METADATA_VALUE_MAX)]] : []
            }))
            return { metadata: { ...metadata, [OWNER_KEY]: owner } }
        },
        // Apart from create, HEAD / PATCH / DELETE are for the owner only. To other users they look the same as missing
        onIncomingRequest: async (req, id) => {
            if (req.method === "POST") { return }
            if (!await ownedUpload(id, userUidOf(req))) { throw ERRORS.FILE_NOT_FOUND }
        },
    })
    // A cancel (DELETE) also removes the preview work directory
    server.on(EVENTS.POST_TERMINATE, (_req, _res, id) => {
        rmSync(previewDir(id), { recursive: true, force: true })
    })
    return server
}

/** Removes an uploaded file (with its info and preview work directory) */
export const RemoveUpload = (id: string) => {
    if (!IsUid(id)) { return }
    rmSync(dataPath(id), { force: true })
    rmSync(infoPath(id), { force: true })
    rmSync(previewDir(id), { recursive: true, force: true })
}

/** Claims of the same uploaded file (ClaimUploads) run one at a time, so reading and writing the remaining count do not overlap. The tail of the per-id queue */
const claimChains = new Map<string, Promise<void>>()

/**
 * Runs fn after holding all the uploaded files in ids. They are held in id order (so two imports do not wait for the same set in opposite orders).
 * The hold is only within this process (with several api instances, share INGEST_TEMP_DIR or use sticky routing)
 */
const withUploadLocks = async <T>(ids: string[], fn: () => Promise<T>): Promise<T> => {
    const releases: (() => void)[] = []
    try {
        for (const id of [...new Set(ids)].sort()) {
            const previous = claimChains.get(id) ?? Promise.resolve()
            let release!: () => void
            const mine = new Promise<void>(resolve => { release = resolve })
            const tail = previous.then(() => mine)
            claimChains.set(id, tail)
            releases.push(() => {
                release()
                if (claimChains.get(id) === tail) { claimChains.delete(id) }
            })
            await previous
        }
        return await fn()
    } finally {
        releases.forEach(r => r())
    }
}

/**
 * Uses uploaded files for an import: only files that are the owner's and fully sent are placed at dest (inside the import's temp directory, per file).
 * uses is the number of Plans that will use it (only read at the first import; from the second on, the remaining count in the info is used).
 * While uses remain, the remaining count in the info is decreased; on the last use the file is removed from the upload storage
 * (the data stays at dest as a hard link). Importing with an id that is used up gives upload_not_found because it is gone from storage.
 * With several files (those cut out of a zip and those added later), it works in two steps: check that all are the owner's and fully sent,
 * and only after all links are made, decrease the remaining counts (if something fails midway, the links made are removed and no file's remaining count changes,
 * so the first file cannot be used up and removed alone).
 * check: after the owner and completeness are checked and before links are made, looks at the files (in the order of claims) (what is rejected at intake does not decrease the remaining count)
 */
export const ClaimUploads = async (
    claims: { id: string, uses: number, dest: string }[], userUid: string | null, check?: (paths: string[]) => Promise<unknown>,
): Promise<{ size: number }> => withUploadLocks(claims.map(c => c.id), async () => {
    const owned = await Promise.all(claims.map(async c => {
        const upload = await ownedUpload(c.id, userUid)
        if (!upload) { throw new IngestError("upload_not_found") }
        if (upload.size === undefined || upload.offset !== upload.size) { throw new IngestError("upload_incomplete", `${upload.offset} / ${upload.size ?? "?"} bytes`) }
        const recorded = Number(upload.metadata?.[USES_KEY])
        return { ...c, size: upload.size, left: Number.isInteger(recorded) && recorded > 0 ? recorded : c.uses }
    }))
    if (check) { await check(owned.map(c => dataPath(c.id))) }
    const linked: string[] = []
    try {
        for (const c of owned) {
            linkSync(dataPath(c.id), c.dest)
            linked.push(c.dest)
        }
    } catch (e) {
        linked.forEach(p => rmSync(p, { force: true }))
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") { throw new IngestError("upload_not_found") }
        throw e
    }
    const store = uploadStore()
    for (const c of owned) {
        if (c.left > 1) {
            // Decrease the remaining count (writing the info file also extends the expiry)
            const info = await store.configstore.get(c.id)
            if (info) {
                info.metadata = { ...info.metadata, [USES_KEY]: String(c.left - 1) }
                await store.configstore.set(c.id, info)
            }
        } else {
            RemoveUpload(c.id)
        }
    }
    return { size: _.sumBy(owned, c => c.size) }
})

/** The original name of an uploaded file (tus metadata; for display) */
export const UploadFilename = async (id: string, userUid: string | null) =>
    (await ownedUpload(id, userUid))?.metadata?.filename ?? null

let previewsRunning = 0
/** Previews and hints of the same uploaded file run one at a time (the unpacked work directory is reused) */
const previewChains = new Map<string, Promise<unknown>>()

/**
 * Runs a job that reads an uploaded file in a child process (preview, hints): only for files that are the owner's and fully sent, at most PREVIEW_CONCURRENCY at once
 * (more gives preview_busy), and one at a time per uploaded file. Using it extends the expiry
 */
const runUploadJob = async <R>(id: string, userUid: string | null, job: (workDir: string) => Promise<R>): Promise<R> => {
    const upload = await ownedUpload(id, userUid)
    if (!upload) { throw new IngestError("upload_not_found") }
    if (upload.size === undefined || upload.offset !== upload.size) { throw new IngestError("upload_incomplete") }
    if (previewsRunning >= PREVIEW_CONCURRENCY) { throw new IngestError("preview_busy") }
    previewsRunning++
    const previous = previewChains.get(id) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(async () => {
        const workDir = previewDir(id)
        mkdirSync(workDir, { recursive: true })
        // Using it extends the expiry (the expiry counts from the last write or use)
        const now = new Date()
        utimesSync(infoPath(id), now, now)
        return job(workDir)
    })
    previewChains.set(id, run)
    try {
        return await run
    } finally {
        previewsRunning--
        if (previewChains.get(id) === run) { previewChains.delete(id) }
    }
}

/**
 * Server preview. Only for files that are the owner's and fully sent. Reads in a child process (server_preview.ts).
 * For rows, returns the parquet of the first rows. Failures are IngestError (upload_not_found, upload_incomplete, preview_busy, read failures)
 */
export const PreviewUpload = async (
    id: string, userUid: string | null, request: ImportServerPreviewRequest, action: "inspect" | "rows",
): Promise<{ inspection: ImportServerInspection, parquet: Buffer | null }> =>
    runUploadJob(id, userUid, async workDir => {
        const config = GetImportConfig()
        const outFile = path.join(workDir, `rows_${randomUUID()}.parquet`)
        try {
            const res = await RunPreviewInChild({
                type: "preview",
                action,
                format: request.format,
                sourcePath: dataPath(id),
                ...(request.entry ? { entry: request.entry } : {}),
                ...(request.layer ? { layer: request.layer } : {}),
                workDir,
                outFile,
                rowLimit: IMPORT_SERVER_PREVIEW_ROWS,
                maxExtractBytes: config.upload.max_bytes,
                memoryLimit: config.memory_limit,
            }, new AbortController().signal, PREVIEW_TIMEOUT_MS)
            return { inspection: res.inspection, parquet: action === "rows" ? readFileSync(outFile) : null }
        } finally {
            rmSync(outFile, { force: true })
        }
    })

/**
 * Supplementary hints: reads the inputs of an uploaded file all the way through and returns the row count, overall extent and scattered points (hints.ts).
 * Ownership, concurrency and one-at-a-time are the same as the preview. The work directory is made per request and removed afterwards (nothing unpacked is left).
 * signal: stops when the request is cut (if it is cut while waiting, nothing is read; a child process that is reading is stopped)
 */
export const HintUpload = async (id: string, userUid: string | null, request: ImportUploadHintsRequest, signal: AbortSignal): Promise<ImportUploadHint[]> =>
    runUploadJob(id, userUid, async previewWorkDir => {
        signal.throwIfAborted()
        const config = GetImportConfig()
        const workDir = path.join(previewWorkDir, `hints_${randomUUID()}`)
        mkdirSync(workDir, { recursive: true })
        try {
            // Read under a name with the original file's extension, as an import does (for formats told by extension, such as a CSV in a zip). A hard link, so nothing is copied
            const sourcePath = path.join(workDir, SourceFileName((await ownedUpload(id, userUid))?.metadata?.filename ?? ""))
            linkSync(dataPath(id), sourcePath)
            const res = await RunHintsInChild({
                type: "hints",
                format: request.format,
                sourcePath,
                inputs: request.inputs,
                workDir,
                maxExtractBytes: config.upload.max_bytes,
                memoryLimit: config.memory_limit,
            }, signal, PREVIEW_TIMEOUT_MS)
            return res.hints
        } finally {
            rmSync(workDir, { recursive: true, force: true })
        }
    })

/**
 * Cleanup (the worker's gc, every 30 minutes): removes uploads past the expiry (import.upload.ttl_hours, from the last write or use),
 * and data without info and preview work directories that are past the expiry. Returns the removed ids
 */
export const CleanupUploads = (now = Date.now()): string[] => {
    const ttl = GetImportConfig().upload.ttl_ms
    const removed: string[] = []
    const known = new Set<string>()
    for (const u of listUploads()) {
        known.add(u.id)
        if (now - u.mtimeMs > ttl) {
            RemoveUpload(u.id)
            removed.push(u.id)
        }
    }
    let names: string[] = []
    try { names = readdirSync(UploadDir()) } catch { /* not created yet */ }
    for (const name of names) {
        const id = name.replace(/\.preview$/, "")
        if (!IsUid(id) || known.has(id) || removed.includes(id)) { continue }
        try {
            if (now - statSync(path.join(UploadDir(), name)).mtimeMs > ttl) {
                rmSync(path.join(UploadDir(), name), { recursive: true, force: true })
                removed.push(id)
            }
        } catch { /* already removed */ }
    }
    return removed
}
