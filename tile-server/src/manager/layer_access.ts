import _ from "ansuko"
import { Query } from "kazamap-shared/helpers/db"
import { TenantScopedKey } from "./tenant_scope"

/**
 * Writes when a layer was last read (map_configs.last_accessed_at).
 * One screen requests dozens of tiles, so a process writes the same layer at most once per TOUCH_INTERVAL_MS.
 * That is much shorter than the unused period GC looks at (days), so thinning the writes never deletes the wrong layer.
 * The tile is returned even if the write fails (GC just comes a little early).
 */
const TOUCH_INTERVAL_MS = 10 * 60 * 1000
/** Maximum number of layers remembered. Past it, all are forgotten (the next tile just writes again) */
const TOUCHED_LIMIT = 10000

/**
 * Keyed by the tenant-scoped layer_id: with layer_id alone, the same layer_id in another tenant would be skipped
 * and its layer collected too early.
 */
const touchedAt = new Map<string, number>()

export const TouchLayer = (layerId: string): void => {
    const key = TenantScopedKey(layerId)
    const now = Date.now()
    const last = touchedAt.get(key)
    if (!_.isNil(last) && now - last < TOUCH_INTERVAL_MS) { return }
    if (touchedAt.size >= TOUCHED_LIMIT) { touchedAt.clear() }
    touchedAt.set(key, now)
    Query({
        text: `UPDATE $T{map_configs} SET last_accessed_at = clock_timestamp() WHERE layer_id = $1 AND deleted_at IS NULL`,
        values: [layerId],
    }).catch(e => {
        touchedAt.delete(key)
        console.warn("[LAYER_ACCESS]", "failed to touch", layerId, (e as Error)?.message)
    })
}
