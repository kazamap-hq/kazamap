import { randomBytes } from "node:crypto"
import _ from "ansuko"
import { LRUCache } from "lru-cache"
import { First } from "kazamap-shared/helpers/db"
import { AnyObject } from "kazamap-shared/types"
import { LAYER_ID_PATTERN, LayerError } from "./layer_sql"
import { PurgeCachedLayer } from "./local_cache"
import { PrefetchStyleAssets } from "./render_assets"
import { TenantCacheScopedKey } from "./tenant_scope"

/**
 * Per-map style for raster tiles (`kazamap_tile.map_styles`).
 * When saving a map, the api passes the map's style without the basemap, and the layers placed on it, with `PUT /maps/:map_uid`. cache_buster is raised only with bump_cache_buster
 * (when the map is saved; not on a resend after the levels are built. The style changes, so the cache key changes anyway). When a map is deleted: `DELETE /maps/:map_uid`.
 * Image URLs are `GET /maps/<public_id>/...`. By default public_id is an unguessable id separate from the map uid (url_id: "random").
 * If an admin chooses the map uid (url_id: "map_uid"), it equals the map uid. Switching back to random, or regenerate_public_id, gives a new id (the previous URL stops working).
 */

/** Shape of a map uid (same as a layer ID; api UIDs are 19 characters). */
export const MAP_UID_PATTERN = LAYER_ID_PATTERN
/** Upper limit of layers a map can hold (comfortably larger than the api's MAP_MAX_LAYERS). */
const MAP_LAYER_IDS_MAX = 1000

/** How the id in the image URL is chosen (map_raster_url in the api's app.yaml). */
export const MAP_URL_IDS = ["random", "map_uid"] as const
export type MapUrlId = typeof MAP_URL_IDS[number]

export interface MapStyleRow {
    map_uid: string
    /** The id in the image URL (`GET /maps/<public_id>/...`). */
    public_id: string
    style: AnyObject
    layer_ids: string[]
    cache_buster: string
    updated_at: string
}

/**
 * Cache location of map images (TileCacheKey.layerId in local_cache.ts). Layer IDs never contain `~`, so it cannot collide
 * (at the file level it becomes `_map_<uid>`; even with a layer of the same name, param_hash has the form `m<cache_buster>`, so the file differs).
 */
export const MapCacheId = (mapUid: string): string => `~map~${mapUid}`

const checkMapUid = (uid: string): string => {
    if (!MAP_UID_PATTERN.test(uid)) { throw new LayerError("invalid_parameter", 422, "map_uid must match [A-Za-z0-9_-]{1,40}") }
    return uid
}

const checkStyle = (v: unknown): AnyObject => {
    if (!_.isPlainObject(v) || !_.isPlainObject((v as AnyObject).sources) || !Array.isArray((v as AnyObject).layers)) {
        throw new LayerError("invalid_parameter", 422, "style must be a MapLibre style object (with sources and layers)")
    }
    return v as AnyObject
}

const checkLayerIds = (v: unknown): string[] => {
    if (!Array.isArray(v) || v.length > MAP_LAYER_IDS_MAX || !v.every(id => typeof id === "string" && LAYER_ID_PATTERN.test(id))) {
        throw new LayerError("invalid_parameter", 422, `layer_ids must be an array of up to ${MAP_LAYER_IDS_MAX} layer ids`)
    }
    return [...new Set(v as string[])]
}

/** An unguessable id (24-character base64url; its length differs from a map uid of 19 characters, so they cannot overlap). */
const newPublicId = (): string => randomBytes(18).toString("base64url")

// Avoids querying PG on every draw (10 seconds; a PUT from another process is drawn with the old style only during that time. The key includes the style hash and cache_buster, so results do not mix).
const memo = new LRUCache<string, { row: MapStyleRow | null }>({ max: 1000, ttl: 10 * 1000 })

const ROW_COLUMNS = "map_uid, public_id, style, layer_ids, cache_buster, updated_at"

/** Looks up a map's style by the id in the image URL (null if none). */
export const GetMapStyle = async (publicId: string): Promise<MapStyleRow | null> => {
    const key = TenantCacheScopedKey(publicId)
    const hit = memo.get(key)
    if (hit) { return hit.row }
    const row = MAP_UID_PATTERN.test(publicId)
        ? await First<MapStyleRow>(`SELECT ${ROW_COLUMNS} FROM $T{map_styles} WHERE public_id = $1`, publicId) ?? null
        : null
    memo.set(key, { row })
    return row
}

/** Looks up by map uid (for seed). Not memoized: it reads the current row when starting and on every progress write. Null if none. */
export const GetMapStyleByUid = async (mapUid: string): Promise<MapStyleRow | null> =>
    await First<MapStyleRow>(`SELECT ${ROW_COLUMNS} FROM $T{map_styles} WHERE map_uid = $1`, checkMapUid(mapUid)) ?? null

/**
 * `PUT /maps/:map_uid` (body `{ style, layer_ids, bump_cache_buster?, url_id?, regenerate_public_id? }`). Created if missing (cache_buster starts at 1).
 * With bump_cache_buster, raises cache_buster and removes this process's previous images. url_id (random when omitted) decides the id in the image URL: map_uid gives the map uid;
 * random keeps the current id (a new id when it was the map uid, or with regenerate_public_id). Fonts and sprites are prefetched on receipt (same as layer styles).
 */
export const PutMapStyle = async (mapUid: string, input: AnyObject): Promise<MapStyleRow> => {
    const uid = checkMapUid(mapUid)
    const style = checkStyle(input.style)
    const layerIds = checkLayerIds(input.layer_ids ?? [])
    const bump = input.bump_cache_buster === true
    const urlId = _.isNil(input.url_id) ? "random" : input.url_id
    if (!MAP_URL_IDS.includes(urlId)) { throw new LayerError("invalid_parameter", 422, `url_id must be one of ${MAP_URL_IDS.join(", ")}`) }
    const regenerate = input.regenerate_public_id === true
    const fresh = newPublicId()
    const row = await First<MapStyleRow>(
        `INSERT INTO $T{map_styles} (map_uid, public_id, style, layer_ids) VALUES ($1, CASE WHEN $5 = 'map_uid' THEN $1 ELSE $6 END, $2, $3)
               ON CONFLICT (map_uid) DO UPDATE SET style = EXCLUDED.style, layer_ids = EXCLUDED.layer_ids,
                   cache_buster = CASE WHEN $4 THEN ($T{map_styles}.cache_buster::int + 1)::text ELSE $T{map_styles}.cache_buster END,
                   public_id = CASE WHEN $5 = 'map_uid' THEN $T{map_styles}.map_uid
                                    WHEN $7 OR $T{map_styles}.public_id = $T{map_styles}.map_uid THEN $6
                                    ELSE $T{map_styles}.public_id END,
                   updated_at = pg_catalog.clock_timestamp()
               RETURNING ${ROW_COLUMNS}`,
        [uid, style, layerIds, bump, urlId, fresh, regenerate],
    )
    if (!row) { throw new LayerError("system_error", 500, `could not save the style of map "${uid}"`) }
    // Also drop entries remembered under the previous id (the id was regenerated or changed)
    memo.clear()
    if (bump) { await _.swallow(() => PurgeCachedLayer(MapCacheId(uid))) }
    PrefetchStyleAssets(style)
    return row
}

/** `DELETE /maps/:map_uid`. Succeeds (false) even if it does not exist. */
export const DeleteMapStyle = async (mapUid: string): Promise<boolean> => {
    const uid = checkMapUid(mapUid)
    const deleted = await First(`DELETE FROM $T{map_styles} WHERE map_uid = $1 RETURNING map_uid`, uid)
    memo.clear()
    await _.swallow(() => PurgeCachedLayer(MapCacheId(uid)))
    return !!deleted
}
