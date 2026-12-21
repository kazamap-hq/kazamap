import { GetRasterStorage } from "./storage"
import { LiveRasterGenerations } from "./store"

// Cleanup of imported raster files, called from the import worker's cleanup every 30 minutes. Removes:
// - files whose uid is not in the registry (rasters_live): deleted rasters, or files stored but never recorded
// - files of a generation other than the registry's: older generations after a rebuild
// Only files older than a grace period are removed, so an import between storing and recording is not touched.

/** Grace period between storing a file and removing it. */
const GRACE_MS = 60 * 60 * 1000

/** Removes raster files not in the registry or of an old generation. Returns the removed keys. */
export const CleanupRasters = async (now = Date.now()) => {
    const storage = GetRasterStorage()
    const live = await LiveRasterGenerations()
    const removed: string[] = []
    for (const { uid, generations, mtimeMs } of await storage.list()) {
        if (now - mtimeMs < GRACE_MS) { continue }
        const current = live.get(uid)
        if (!current) {
            await storage.remove(uid)
            removed.push(uid)
            continue
        }
        for (const g of generations.filter(g => g !== current)) {
            await storage.remove(uid, g)
            removed.push(`${uid}/${g}`)
        }
    }
    return { removed }
}
