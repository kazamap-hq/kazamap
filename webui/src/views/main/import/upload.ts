import { useCallback, useEffect, useRef } from "react"
import _ from "ansuko"
import type { AxiosError, AxiosResponse } from "axios"
import { DetailedError, Upload } from "tus-js-client"
import UseApiManager, { API_BASE_URL } from "@_manager/api"
import {
    IMPORT_UPLOAD_CHUNK_BYTES, type ImportAccepted, type ImportServerInspection, type ImportServerPreviewRequest, type ImportTableFormat,
    type ImportUploadHint, type ImportUploadHintsRequest,
} from "kazamap-shared/types/import"
import { ReadZipDirectoryAt, ZipDirectoryError, ZipSubsetLayout, type ZipEntry } from "kazamap-shared/ingest/zip"
import { PreviewError, type ServerPreviewSource } from "./preview"
import { AddImportSending, DetachImportSendings, FinishImportSending, SetImportSendingProgress } from "./sendings"

// Resumable uploads (tus; the web UI always sends with tus).
// The file is put at /imports/uploads of the API, and the import is done with a JSON POST /imports ({ plan, upload_id }).
// - Resuming: tus-js-client keeps the file's fingerprint (name, size, modified time) and the storage URL in localStorage.
//   When the same file is chosen again, it asks with HEAD for the position to continue from and sends from there (an expired one, or one already used by an import, gives 404 and is uploaded anew)
// - The storage URL is kept after sending finishes too (removeFingerprintOnSuccess: false), so what was put for the preview is reused when the file is chosen again
// - Formats the browser cannot read (FileGDB) are put as soon as they are chosen and used for the server preview (ServerPreviewSource)

/** When sending failed (status is the API's response status; null if it did not arrive) */
export class ImportUploadError extends Error {
    readonly status: number | null
    constructor(status: number | null, message: string) {
        super(message)
        this.status = status
    }
}

type Progress = (ratio: number) => void

/** Short hash of a string (the set of entries in the tus fingerprint; no cryptographic strength needed; crypto.subtle cannot be used on http over a LAN) */
const hashText = (text: string) => {
    let h1 = 0xdeadbeef
    let h2 = 0x41c6ce57
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i)
        h1 = Math.imul(h1 ^ c, 2654435761)
        h2 = Math.imul(h2 ^ c, 1597334677)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/** What was cut out of a zip: the content to send and the entries it holds (paths inside the zip) */
export interface ImportUploadSubset {
    blob: Blob
    entries: string[]
}

/**
  * Puts one file. done is the id of the storage (upload_id). Sending starts as soon as it is made.
  * With subset, that is sent instead of the file (a zip cut out of only the chosen entries). The fingerprint for resuming is made from the original file's fingerprint and
  * the set of chosen entries (the same file with the same choice resumes even if the screen is reopened)
 */
export class ImportUpload {
    readonly file: File
        /** Entries to send (what was cut out of a zip; null is the whole file) */
    readonly entries: ReadonlySet<string> | null
        /** Size to send (bytes) */
    readonly size: number
    readonly done: Promise<string>
    private readonly upload: Upload
    private readonly listeners = new Set<Progress>()
    private ratio = 0
    private state: "sending" | "done" | "failed" = "sending"

    constructor(file: File, subset?: ImportUploadSubset) {
        this.file = file
        this.entries = subset ? new Set(subset.entries) : null
        this.size = subset?.blob.size ?? file.size
        let resolve!: (id: string) => void
        let reject!: (e: Error) => void
        this.done = new Promise<string>((res, rej) => { resolve = res; reject = rej })
                // Not an unhandled rejection even if nobody is waiting
        this.done.then(() => { this.state = "done" }, () => { this.state = "failed" })
        const entriesKey = subset ? hashText([...subset.entries].sort().join("\u0000")) : null
        this.upload = new Upload(subset?.blob ?? file, {
                        // Make it an absolute URL so that Location (the API returns "uploads/<id>") can be resolved
            endpoint: new URL(`${API_BASE_URL}/imports/uploads`, window.location.origin).toString(),
            chunkSize: IMPORT_UPLOAD_CHUNK_BYTES,
            retryDelays: [0, 1000, 3000, 5000, 10000, 20000],
            metadata: { filename: file.name },
            removeFingerprintOnSuccess: false,
            ...(entriesKey ? {
                fingerprint: async (_blob: unknown, options: { endpoint?: string | null }) =>
                    ["kz-subset", file.name, file.size, file.lastModified, entriesKey, options.endpoint].join("-"),
            } : {}),
            onProgress: (sent, total) => {
                this.ratio = total ? sent / total : 0
                this.listeners.forEach(l => l(this.ratio))
            },
            onSuccess: () => {
                const id = this.upload.url?.split("/").pop()
                if (id) { resolve(id) } else { reject(new ImportUploadError(null, "no upload id")) }
                this.listeners.forEach(l => l(this.ratio))
            },
            onError: e => {
                const res = e instanceof DetailedError ? e.originalResponse : null
                reject(new ImportUploadError(res?.getStatus() ?? null, res ? `${res.getStatus()} ${res.getBody().trim()}` : e.message))
                this.listeners.forEach(l => l(this.ratio))
            },
        })
        void this.upload.findPreviousUploads().then(previous => {
            if (previous[0]) { this.upload.resumeFromPreviousUpload(previous[0]) }
            this.upload.start()
        }).catch(e => reject(e instanceof Error ? e : new Error(String(e))))
    }

        /** Current progress (0 to 1) */
    get progress() { return this.ratio }

        /** Finished sending or failed (after done is settled; sending before that) */
    get status() { return this.state }

        /** Asks for progress (0 to 1) (called only when it changes). The return value stops it */
    subscribe(listener: Progress) {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
    }

        /** Stops sending and deletes what was put (partly) from the server */
    async cancel() {
        await this.upload.abort(true).catch(() => undefined)
    }
}

/** One input (a path such as .shp or CSV inside a zip) and the entries needed to read it (InputEntries of shared/ingest/zip.ts; entries of a preread input) */
export interface ImportUploadNeed {
    input: string
    entries: string[]
}

/** Overall progress of what was put (shown at the right of the header) */
export interface ImportUploadSetProgress {
        /** Bytes sent and bytes to send (all that was put) */
    sent: number
    total: number
        /** Something is being sent / something could not be sent */
    sending: boolean
    failed: boolean
}

/**
  * What is put from one file. After step 2, a zip cut out of only the entries needed by the chosen inputs is sent in the background.
  * For an input added by choosing again, a zip of only the added part is sent additionally. If inputs were only removed, nothing is sent again. Unused ones are deleted before sending (the limit on how many one user can put).
  * needs null means the whole file (a single non-zip file, or a format whose inputs are not decided by entries). A zip that cannot be cut out (other than stored and deflate, or encrypted) is also sent whole
 */
export class ImportUploadSet {
    readonly file: File
    private parts: ImportUpload[] = []
    private chain: Promise<unknown> = Promise.resolve()
    private directory: Promise<ZipEntry[]> | null = null
    private readonly listeners = new Set<() => void>()
    private readonly offs = new Map<ImportUpload, () => void>()
        /** Being used by an import (not deleted even if the screen is closed; an import being sent continues after leaving the screen; sendings.ts) */
    private readonly held = new Set<ImportUpload>()
    private closed = false

    constructor(file: File) {
        this.file = file
    }

        /** Whether u has that input (null is the whole file) (one that sent the whole file has anything) */
    private static covers(u: ImportUpload, need: ImportUploadNeed | null) {
        if (u.entries === null) { return true }
        return need !== null && need.entries.every(e => u.entries!.has(e))
    }

    private readAt = async (position: number, length: number) => new Uint8Array(await this.file.slice(position, position + length).arrayBuffer())

    private notify() {
        this.listeners.forEach(l => l())
    }

    private add(u: ImportUpload) {
        this.parts.push(u)
        this.offs.set(u, u.subscribe(() => this.notify()))
        void u.done.catch(() => undefined).finally(() => this.notify())
        this.notify()
    }

        /** Removes (cancel: also deletes from the server. One fully used by an import is only removed, not deleted) */
    private remove(us: ImportUpload[], cancel: boolean) {
        if (us.length === 0) { return }
        for (const u of us) {
            this.offs.get(u)?.()
            this.offs.delete(u)
            if (cancel) { void u.cancel() }
        }
        this.parts = this.parts.filter(u => !us.includes(u))
        this.notify()
    }

        /** A zip of only the chosen entries (copied still compressed). null if it cannot be cut out (the whole file is sent) */
    private async subset(entries: string[]): Promise<ImportUploadSubset | null> {
        this.directory ??= ReadZipDirectoryAt(this.readAt, this.file.size)
        try {
            const wanted = new Set(entries)
            const picked = (await this.directory).filter(e => e.path !== null && wanted.has(e.path))
            const { parts } = await ZipSubsetLayout(this.readAt, picked)
            return {
                blob: new Blob(parts.map(p => p instanceof Uint8Array ? new Uint8Array(p) : this.file.slice(p.start, p.end))),
                entries: picked.flatMap(e => e.path ?? []),
            }
        } catch (e) {
            if (e instanceof ZipDirectoryError) { return null }
            throw e
        }
    }

    /**
          * Aligns what is put to hold needs (null is the whole file): removes those that failed and sends again, and sends only the inputs not held by any as one zip.
          * With prune, first deletes those that hold none of the needs (only the inputs removed by choosing again). One at a time in the order called
     */
    sync(needs: ImportUploadNeed[] | null, prune = true): Promise<void> {
        const run = this.chain.catch(() => undefined).then(async () => {
            if (this.closed) { return }
            this.remove(this.parts.filter(u => u.status === "failed"), true)
            if (prune) {
                this.remove(this.parts.filter(u => needs === null ? u.entries !== null : !needs.some(n => ImportUploadSet.covers(u, n))), true)
            }
            if (needs === null) {
                if (!this.parts.some(u => u.entries === null)) { this.add(new ImportUpload(this.file)) }
                return
            }
            const missing = needs.filter(n => !this.parts.some(u => ImportUploadSet.covers(u, n)))
            if (missing.length === 0) { return }
            const subset = await this.subset(_.uniq(missing.flatMap(n => n.entries)))
            if (this.closed) { return }
            this.add(new ImportUpload(this.file, subset ?? undefined))
        })
        this.chain = run
        return run
    }

        /** What is currently held (also those being sent or that failed; to find who to ask for the assist hint) */
    get uploads(): readonly ImportUpload[] {
        return this.parts
    }

        /** What holds needs (after sync; the same one counted once; if one sent the whole file, that one) */
    uploadsFor(needs: ImportUploadNeed[] | null): ImportUpload[] {
        if (needs === null) { return this.parts.filter(u => u.entries === null).slice(0, 1) }
        return _.uniq(needs.flatMap(n => this.parts.find(u => ImportUploadSet.covers(u, n)) ?? []))
    }

        /** Starts using it for an import (not deleted by close until release or unhold) */
    hold(us: ImportUpload[]) {
        us.forEach(u => this.held.add(u))
    }

        /** It was not used (the import was not accepted; what was put is used the next time it is sent) */
    unhold(us: ImportUpload[]) {
        us.forEach(u => this.held.delete(u))
    }

        /** Removes what was used by an import (the server deletes it when fully used). failed is what was left unused (deleted from the server, even after the screen is closed) */
    release(used: ImportUpload[], failed: ImportUpload[]) {
        this.unhold([...used, ...failed])
        this.remove(used.filter(u => !failed.includes(u)), false)
        this.remove(failed, true)
        failed.filter(u => !this.parts.includes(u)).forEach(u => { void u.cancel() })
    }

        /** Stops everything (also deletes from the server; when the file was changed, redone, or the screen closed). What is being used by an import is left to that import */
    close() {
        this.closed = true
        this.remove(this.parts.filter(u => !this.held.has(u)), true)
        this.remove(this.parts, false)
    }

    get progress(): ImportUploadSetProgress | null {
        if (this.parts.length === 0) { return null }
        return {
            sent: _.sumBy(this.parts, u => u.status === "done" ? u.size : u.progress * u.size),
            total: _.sumBy(this.parts, u => u.size),
            sending: this.parts.some(u => u.status === "sending"),
            failed: this.parts.some(u => u.status === "failed"),
        }
    }

        /** Called when what was put increases, decreases or its progress changes. The return value stops it */
    subscribe(listener: () => void) {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
    }
}

/** How many times to ask again and the unit of waiting time (ms) when the assist hint is busy (429; at most 2 per API process together with previews) */
const HINT_RETRIES = 5
const HINT_RETRY_MS = 3000

/**
  * Asks for the assist hint: waits until putting finishes, then POST /imports/uploads/:id/hints. If busy, waits a little and asks again.
  * The hint only assists the preread, so a failure just throws (the caller continues with the preread values)
 */
export const useUploadHints = () => {
    const { Post } = UseApiManager()
    return useCallback(async (upload: ImportUpload, request: ImportUploadHintsRequest): Promise<ImportUploadHint[]> => {
        const id = await upload.done
        for (let attempt = 0; ; attempt++) {
            try {
                return await Post<ImportUploadHint>(`imports/uploads/${id}/hints`, request)
            } catch (e) {
                if ((e as AxiosError)?.response?.status !== 429 || attempt >= HINT_RETRIES) { throw e }
                await new Promise(r => setTimeout(r, HINT_RETRY_MS * (attempt + 1)))
            }
        }
    }, [Post])
}

/** Body of an API failure (also read when received as an arraybuffer) */
const apiErrorOf = (e: unknown): { reason: string | null, message: string | null } => {
    const data = (e as AxiosError)?.response?.data
    const body = data instanceof ArrayBuffer ? (() => { try { return JSON.parse(new TextDecoder().decode(data)) } catch { return null } })() : data
    const b = body as { reason?: string, message?: string } | null | undefined
    return { reason: b?.reason ?? null, message: b?.message ?? (b ? null : (e as Error)?.message ?? null) }
}

/**
  * Sends an import (JSON POST /imports). If source is a File, it is put first (tus); if an ImportUpload, it waits until it is put.
  * For an array it waits until all are put and sends them as uploads (the parts cut out of a zip and those added in step 2; uses is the number of Plans using each).
  * null for a URL or scenario. Returns import_id. A failure is an ImportUploadError (could not be put) or an AxiosError (not accepted).
  * What sends a file is registered in sendings.ts (sending continues even if the screen that called it is left, and the progress and result are shown at the bottom right).
  * uses: how many Plans use the same ImportUpload in a row (including this one, the rest; the API counts the number at the first use
  * and deletes the put file once all are used). label: the name shown at the bottom right (the file name if omitted)
 */
export const useImportSubmit = () => {
    const { PostFirst } = UseApiManager()
    const own = useRef(new Set<number>())
    useEffect(() => {
        const keys = own.current
        return () => DetachImportSendings(keys)
    }, [])
    return useCallback(async (
        plan: unknown, source: File | ImportUpload | { upload: ImportUpload, uses: number }[] | null, onProgress?: Progress, options: { uses?: number, label?: string } = {},
    ): Promise<string> => {
                // What to put (several are parts cut out of a zip) and the number of Plans that use each (including this one, the rest)
        const uploads = !source ? [] : Array.isArray(source) ? source
            : [{ upload: source instanceof ImportUpload ? source : new ImportUpload(source), uses: options.uses ?? 1 }]
        const key = uploads.length ? AddImportSending(options.label ?? uploads[0].upload.file.name) : null
        if (key !== null) { own.current.add(key) }
        try {
            let ids: string[] = []
            if (uploads.length) {
                const total = _.sumBy(uploads, u => u.upload.size) || 1
                const progress = () => {
                    const ratio = _.sumBy(uploads, u => u.upload.progress * u.upload.size) / total
                    onProgress?.(ratio)
                    if (key !== null) { SetImportSendingProgress(key, ratio) }
                }
                progress()
                const offs = uploads.map(u => u.upload.subscribe(progress))
                try {
                    ids = await Promise.all(uploads.map(u => u.upload.done))
                } finally {
                    offs.forEach(off => off())
                }
            }
            const body = ids.length > 1 ? { uploads: ids.map((id, i) => ({ id, ...(uploads[i].uses > 1 ? { uses: uploads[i].uses } : {}) })) }
                : ids.length === 1 ? { upload_id: ids[0], ...(uploads[0].uses > 1 ? { upload_uses: uploads[0].uses } : {}) }
                    : {}
            const res = await PostFirst<ImportAccepted>("imports", { plan, ...body })
            if (!res?.import_id) { throw new Error("no import_id") }
            if (key !== null) { FinishImportSending(key, { kind: "started", importId: res.import_id }) }
            return res.import_id
        } catch (e) {
            if (key !== null) {
                FinishImportSending(key, { kind: "failed", upload: e instanceof ImportUploadError, message: e instanceof ImportUploadError ? e.message : apiErrorOf(e).message })
            }
            throw e
        } finally {
            if (key !== null) { own.current.delete(key) }
        }
    }, [PostFirst])
}

/**
  * Entry to the server preview. Waits until putting finishes, then calls POST /imports/uploads/:id/inspect and preview.
  * A failure is a PreviewError (server_failed; serverReason has the API's reason)
 */
export const useServerPreviewSource = () => {
    const { PostFirst, Post } = UseApiManager()
    return useCallback((upload: ImportUpload): ServerPreviewSource => {
        const fail = (e: unknown): never => {
            if (e instanceof ImportUploadError) { throw new PreviewError("upload_failed", e.message) }
            const { reason, message } = apiErrorOf(e)
            throw new PreviewError("server_failed", message ?? undefined, reason)
        }
        const body = (format: ImportTableFormat, entry?: string | null, layer?: string | null): ImportServerPreviewRequest => ({
            format, ...(entry ? { entry } : {}), ...(layer ? { layer } : {}),
        })
        return {
            inspect: async (format, entry) => {
                try {
                    const id = await upload.done
                    const res = await PostFirst<ImportServerInspection>(`imports/uploads/${id}/inspect`, body(format, entry))
                    if (!res) { throw new Error("no inspection") }
                    return res
                } catch (e) {
                    return fail(e)
                }
            },
            rows: async (format, entry, layer) => {
                try {
                    const id = await upload.done
                    const res = await Post<ArrayBuffer, true>(`imports/uploads/${id}/preview`, body(format, entry, layer), {
                        responseRaw: true, responseType: "arraybuffer",
                    }) as unknown as AxiosResponse<ArrayBuffer>
                    return new Uint8Array(res.data)
                } catch (e) {
                    return fail(e)
                }
            },
        }
    }, [PostFirst, Post])
}
