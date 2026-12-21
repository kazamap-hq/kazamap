import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises"
import path from "node:path"
import { IsUid } from "kazamap-shared/uid"

// Storage for imported rasters (COG). Currently a compose volume (RASTER_DIR) shared by the API and the tile server, which serves
// the files as is at GET /cogs/<uid>/<generation>.tif. For S3-compatible storage, add another implementation of this interface
// (put, remove, list); the tile server reads the same keys.
// Keys are <uid>/<generation>.tif. Both parts are UIDs, so they only contain characters safe in a path.


/** Where imported raster files are stored (put, remove, list). */
export interface RasterStorage {
    /** Stores a local file. Returns its size in bytes. */
    put(localPath: string, uid: string, generation: string): Promise<number>
    /** Removes the files of a uid (all generations when generation is omitted). */
    remove(uid: string, generation?: string): Promise<void>
    /** Stored files (for cleanup). */
    list(): Promise<{ uid: string, generations: string[], mtimeMs: number }[]>
}

/** Storage directory (a volume in compose; under cwd when RASTER_DIR is not set). */
export const RasterRoot = () => process.env.RASTER_DIR || path.join(process.cwd(), "rasters")

const checkKey = (uid: string, generation?: string) => {
    if (!IsUid(uid) || (generation !== undefined && !IsUid(generation))) {
        throw new Error(`invalid raster key: ${uid}/${generation ?? ""}`)
    }
}

/** Stores files in a local directory (volume). */
export const LocalRasterStorage = (root = RasterRoot()): RasterStorage => ({
    async put(localPath, uid, generation) {
        checkKey(uid, generation)
        const dir = path.join(root, uid)
        await mkdir(dir, { recursive: true })
        const dest = path.join(dir, `${generation}.tif`)
        // Written under another name and then renamed, so a partial file is never served (the tile server only serves .tif).
        const partial = path.join(dir, `.${generation}.partial`)
        try {
            // A rename is enough on the same volume as the temp directory; copy across volumes (the compose default).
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
    async remove(uid, generation) {
        checkKey(uid, generation)
        if (generation) {
            await rm(path.join(root, uid, `${generation}.tif`), { force: true })
        } else {
            await rm(path.join(root, uid), { recursive: true, force: true })
        }
    },
    async list() {
        let names: string[]
        try {
            names = await readdir(root)
        } catch {
            return []
        }
        const out: { uid: string, generations: string[], mtimeMs: number }[] = []
        for (const uid of names.filter(n => IsUid(n))) {
            try {
                const dir = path.join(root, uid)
                const st = await stat(dir)
                if (!st.isDirectory()) { continue }
                const generations = (await readdir(dir)).filter(f => /\.tif$/.test(f)).map(f => f.slice(0, -4)).filter(g => IsUid(g))
                out.push({ uid, generations, mtimeMs: st.mtimeMs })
            } catch {
                // Skip entries removed during the cleanup.
            }
        }
        return out
    },
})

let storage: RasterStorage | null = null

/** Current storage (tests can replace it). */
export const GetRasterStorage = (): RasterStorage => storage ??= LocalRasterStorage()
/** Replaces the storage (null resets to the default; for tests). */
export const SetRasterStorage = (s: RasterStorage | null) => { storage = s }
