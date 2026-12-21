import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises"
import path from "node:path"
import { IsUid } from "kazamap-shared/uid"

// Storage for import reports. For now only the CSV of addresses that geocoding could not match (geocode_unmatched.csv);
// it is kept somewhere it can be served instead of being put in the DB. Stored per import as <root>/<import_id>/<name>.
// It starts as a compose volume (IMPORT_REPORT_DIR; separate from the import temp directory, which cleanup removes entirely).
// To use S3-compatible storage, add an implementation of this shape (put, get, list, remove) and swap it in (same style as the raster storage.ts).
// The contents are users' addresses, so only the user who imported and the API admin may see them (service/imports.ts). Cleanup removes them after import.report_ttl_days

/** Report names (a fixed list that may grow or shrink, so check with includes) */
export const IMPORT_REPORT_NAMES = ["geocode_unmatched.csv"] as const
export type ImportReportName = (typeof IMPORT_REPORT_NAMES)[number]

export interface ImportReportStorage {
    /** Stores a local file. Returns the byte count */
    put(localPath: string, importId: string, name: ImportReportName): Promise<number>
    /** Reads it (null when missing) */
    get(importId: string, name: ImportReportName): Promise<Buffer | null>
    /** The imports that have reports (for cleanup) */
    list(): Promise<{ importId: string, mtimeMs: number }[]>
    remove(importId: string): Promise<void>
}

/** The storage directory (a volume in compose; under cwd when IMPORT_REPORT_DIR is not set) */
export const ImportReportRoot = () => process.env.IMPORT_REPORT_DIR || path.join(process.cwd(), "import-reports")

const checkKey = (importId: string, name?: string) => {
    if (!IsUid(importId) || (name !== undefined && !(IMPORT_REPORT_NAMES as readonly string[]).includes(name))) {
        throw new Error(`invalid report key: ${importId}/${name ?? ""}`)
    }
}

export const LocalImportReportStorage = (root = ImportReportRoot()): ImportReportStorage => ({
    async put(localPath, importId, name) {
        checkKey(importId, name)
        const dir = path.join(root, importId)
        await mkdir(dir, { recursive: true })
        const dest = path.join(dir, name)
        const partial = path.join(dir, `.${name}.partial`)
        try {
            await rename(localPath, partial).catch(async (e: NodeJS.ErrnoException) => {
                if (e.code !== "EXDEV") { throw e }
                await copyFile(localPath, partial)
            })
            await rename(partial, dest)
        } catch (e) {
            await rm(partial, { force: true })
            throw e
        }
        return (await stat(dest)).size
    },
    async get(importId, name) {
        checkKey(importId, name)
        try {
            return await readFile(path.join(root, importId, name))
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") { return null }
            throw e
        }
    },
    async list() {
        let names: string[]
        try {
            names = await readdir(root)
        } catch {
            return []
        }
        const out: { importId: string, mtimeMs: number }[] = []
        for (const importId of names.filter(n => IsUid(n))) {
            try {
                const st = await stat(path.join(root, importId))
                if (st.isDirectory()) { out.push({ importId, mtimeMs: st.mtimeMs }) }
            } catch {
                // Skip ones removed during cleanup
            }
        }
        return out
    },
    async remove(importId) {
        checkKey(importId)
        await rm(path.join(root, importId), { recursive: true, force: true })
    },
})

let storage: ImportReportStorage | null = null

/** The current storage (can be replaced in tests) */
export const GetImportReportStorage = (): ImportReportStorage => storage ??= LocalImportReportStorage()
export const SetImportReportStorage = (s: ImportReportStorage | null) => { storage = s }

/** Removes reports past their expiry (called from the worker's cleanup) */
export const CleanupImportReports = async (ttlMs: number, now = Date.now()): Promise<string[]> => {
    const store = GetImportReportStorage()
    const removed: string[] = []
    for (const { importId, mtimeMs } of await store.list()) {
        if (now - mtimeMs > ttlMs) {
            await store.remove(importId)
            removed.push(importId)
        }
    }
    return removed
}
