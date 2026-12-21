import { IsDbSwitchedError } from "kazamap-shared/helpers/db"
import { LayerMeta } from "./layer_meta"
import { ScheduleAutoSeed } from "./seed"
import { ScheduleAutoPmtilesExport } from "./pmtiles"
// Hooks that run once a cache-mode layer has been rebuilt (auto seed, auto PMTiles export). Failures never fail the rebuild.

/**
 * Post-processing run after the cache generation changes (after a rebuild from create, PATCH, refresh, TTL or POST /layers/bump has committed
 * and LayerMeta is written; see commitLayerBuild in layer.ts): automatic seeding of cache-mode layers and automatic PMTiles re-export.
 * None of them affects whether the rebuild succeeded (failures are only logged; the rebuild is already done).
 */
type AfterLayerBuildHook = (layerId: string, meta: LayerMeta) => Promise<void>

const HOOKS: Array<[string, AfterLayerBuildHook]> = [
    ["auto-seed", ScheduleAutoSeed],
    ["auto-pmtiles", ScheduleAutoPmtilesExport],
]

export const RunAfterLayerBuild = async (layerId: string, meta: LayerMeta): Promise<void> => {
    if (meta.effective_strategy !== "cache") { return }
    for (const [name, hook] of HOOKS) {
        try {
            await hook(layerId, meta)
        } catch (e) {
            // The DB connection was switched during the rebuild. Post-processing of the old DB's generation is not queued on the new DB, which is not a failure
            if (IsDbSwitchedError(e)) { return }
            console.warn("[AFTER_BUILD]", name, "failed", layerId, (e as Error)?.message)
        }
    }
}
