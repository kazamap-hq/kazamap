import _ from "ansuko"
import { randomUUID } from "crypto"
import { AnyObject } from "kazamap-shared/types"
import type { LayerVisibility } from "kazamap-shared/types"
import { Get as RedisGet, Delete as RedisDelete, Eval as RedisEval } from "kazamap-shared/helpers/redis"
import { LRUCache } from "lru-cache"
import { ContentHash } from "./content_hash"
import { TenantCacheScopedKey } from "./tenant_scope"

/**
 * Hot store of layer metadata in Redis (`layer:{layer_id}`).
 * PG (`kazamap_meta.map_configs`) is the source of truth. Redis is a cache-aside hot cache: after a TTL expiry or loss the next tile request
 * simply rebuilds it from PG, so a short TTL is fine.
 */
/**
 * Version of the LayerMeta shape. Values written by any other version are not used but rebuilt from PG (so values from older shapes are not served until TTL
 * (LAYER_META_TTL_SECONDS) expiry). Versions that bumped cache_buster for all layers do so because serving reads the Redis meta first (ResolveRenderContext in tile.ts),
 * so without a bump old-version tiles would keep being served under the previous cache_buster's param_hash until the ~600 s TTL. During a rolling update, meta written by
 * an old-version process does not overwrite a newer one (putIfCurrent keeps the newer meta).
 * 4: cache_buster bumped for all layers (simplification uses preserveCollapsed; the tile filter gets a margin). Same shape as 3.
 * 5: cache_buster bumped again (shapes smaller than 1 px are not simplified). Same reason as 4.
 * 6: added visibility. Older values lack it, so rebuild from PG (never read a missing value as "public").
 * 7: added mapconfig.columns. Older values lack it, so rebuild from PG (never read a missing value as "all columns").
 * 8: added mapconfig.uniform_srid. Older values lack it, so rebuild from PG (a missing value is only slower, but apply it at once).
 * 9: cache_buster bumped again (when a simplified shape would vanish on the grid, re-render with the original shape). Same reason as 4.
 */
export const LAYER_META_VERSION = 9

/** From map_configs srid and srid_uniform: the SRID tiles may assume for the geometry column (srid only when srid_uniform is true) */
export const UniformSridOf = (row: { srid?: number | null, srid_uniform?: boolean | null }): number | null =>
    row.srid_uniform === true && !_.isNil(row.srid) ? Number(row.srid) : null

export interface LayerMeta {
    version: number
    /** Random value per layer creation (map_configs.epoch). Part of param_hash */
    epoch: string
    cache_buster: string
    matview_generation: number
    param_hash: string
    /** Where tiles are read from (direct: SQL subquery, cache: cache table). Absent in older versions (rebuild from PG) */
    effective_strategy?: "direct" | "cache"
    /** Table that cache reads from (materialized_queries.cache_table_name). null for direct */
    cache_table: string | null
    /** Schema of the table that cache reads from (materialized_queries.cache_table_schema; null means system_schema) */
    cache_schema: string | null
    /** Role used when serving (map_configs.pg_role). null means the connection role */
    pg_role?: string | null
    /** search_path used to run the user's SQL (map_configs.search_path). null or absent (older versions) means the connection default */
    search_path?: string[] | null
    /**
     * Public or private (map_configs.visibility). In strict mode, a tile-server holding a verification key requires authorization to serve anything not public.
     * Always present from version 6 (older values are not used)
     */
    visibility: LayerVisibility
    mapconfig: {
        sql: string
        values?: any[]
        geom_column?: string | null
        style?: unknown
        params_schema?: unknown
        /** How to simplify (map_configs.simplify). null or absent (older values) means the default */
        simplify?: "coverage" | null
        /** Columns of label points for polygons (map_configs.label_columns). null or absent (older values) means no point layer is built */
        label_columns?: string[] | null
        /** Columns put in tiles (map_configs.columns). null means all columns */
        columns?: string[] | null
        /** The SRID, if every geometry column is known to have it (UniformSridOf). null means unknown (filter as before) */
        uniform_srid?: number | null
    }
    refresh_state: {
        last_refreshed_at: string | null
        in_progress: boolean
    }
}

// A non-default tenant's (servers.yaml) key is `@<tenant>:layer:{id}`; default keys are unchanged (see tenant_scope.ts).
// Deleting all of default's keys with `layer:*` does not hit tenant keys, and a tenant's `@<tenant>:layer:*` does not hit other tenants' keys.
const metaKey = (layerId: string): string => TenantCacheScopedKey(`layer:${layerId}`)

const getTtlSeconds = (): number => _.toNumber(process.env.LAYER_META_TTL_SECONDS) || 600
/** TTL of LayerMeta in Redis (the longest stale meta can remain; used as the grace period before cache tables are dropped; see CacheDropGraceSeconds in layer_sql.ts) */
export const LayerMetaTtlSeconds = getTtlSeconds

/**
 * Keeps LayerMeta in process memory for a few seconds to skip a Redis round trip per tile (LAYER_META_LOCAL_TTL_SECONDS; default 0 = disabled).
 * This process's Put and Delete apply at once. Writes and deletes by other processes (worker refresh, another replica) take effect after that delay
 * (cache_buster bumps, rebuilds, layer deletion and pg_role changes too). The limit is read when the env is first used.
 */
const LOCAL_MAX_ENTRIES = 10000
const getLocalTtlSeconds = (): number => _.toNumber(process.env.LAYER_META_LOCAL_TTL_SECONDS) || 0
/** Longest delay before another process's rewrite reaches this process's LayerMeta (automatic seeding is queued that much later; see seed.ts) */
export const LayerMetaLocalTtlSeconds = getLocalTtlSeconds
let localMeta: LRUCache<string, LayerMeta> | null | undefined
/** Key in the local LRU (carries the tenant marker like the Redis key) */
const localKey = (layerId: string): string => TenantCacheScopedKey(layerId)

const localCache = (): LRUCache<string, LayerMeta> | null => {
    if (localMeta === undefined) {
        const ttl = getLocalTtlSeconds()
        localMeta = ttl > 0 ? new LRUCache<string, LayerMeta>({ max: LOCAL_MAX_ENTRIES, ttl: ttl * 1000 }) : null
    }
    return localMeta
}

/** Upper TTL (seconds) when writing back meta rebuilt from PG. Shorter than PutLayerMeta (below; used by rebuilds and refresh) (see PutLayerMetaIfAbsent) */
const REBUILT_META_TTL_SECONDS = 60

/**
 * Deletion marker for meta (`layer-meta-rev:{layer_id}`; the marker for deleting everything is `layer-meta-rev:*all*`). Rewritten on every delete. A reader rebuilding from PG
 * remembers the marker it saw before reading and does not write if it changed by write time. The key's TTL is longer than LayerMeta's (on expiry it just reads as
 * "changed" and nothing is written). The marker is a random value per delete: with an INCR counter, after the key expired or Redis restarted the value could return to the
 * same number, look "unchanged" and let stale meta be written.
 */
const revKey = (layerId: string): string => TenantCacheScopedKey(`layer-meta-rev:${layerId}`)
/** Marker for deleting everything (per tenant) */
const allRevKey = (): string => TenantCacheScopedKey("layer-meta-rev:*all*")
const revTtlSeconds = (): number => Math.max(getTtlSeconds() * 2, 3600)

const BUMP_REV_SCRIPT = `
for i, k in ipairs(KEYS) do
  redis.call('SET', k, ARGV[2], 'EX', ARGV[1])
end
return 1`

const bumpRevision = async (keys: string[]): Promise<void> => { await RedisEval(BUMP_REV_SCRIPT, keys, [revTtlSeconds(), randomUUID()]) }

let revisionFailureWarned = false

/** Time when meta could not be read from Redis, and how long to proceed without reading the deletion marker after that */
let readFailedAt = 0
const SKIP_AFTER_READ_FAILURE_MS = 5_000

/**
 * The current deletion marker (read before rebuilding from PG; passed to PutLayerMetaIfAbsent). null if unreadable (nothing is written back). In setups where it cannot be read
 * (an ACL that forbids EVAL, Redis Cluster) meta never lands in Redis and every tile request reads PG, so this is reported only once.
 */
export const LayerMetaRevision = async (layerId: string): Promise<string | null> => {
    // Right after meta could not be read, do not read: while redis-tile is unreachable each tile waited for two reads (meta and marker). The second one cannot succeed either.
    // null only means no write-back; the tile content is the same.
    if (Date.now() - readFailedAt < SKIP_AFTER_READ_FAILURE_MS) { return null }
    const rev = await RedisEval(`return (redis.call('GET', KEYS[1]) or '') .. ':' .. (redis.call('GET', KEYS[2]) or '')`, [allRevKey(), revKey(layerId)], [])
        .catch(e => {
            if (!revisionFailureWarned) {
                revisionFailureWarned = true
                console.warn("[LAYER_META]", "failed to read the layer meta revision from Redis; layer meta is not cached until this works (every tile request reads PG)", (e as Error)?.message)
            }
            return null
        })
    return typeof rev === "string" ? rev : null
}

/**
 * Write-back decision (done in one step inside Redis): if the meta was deleted since before the read (marker changed), do not write. If the current value has an older shape
 * (smaller LAYER_META_VERSION), overwrite it (otherwise NX fails and nothing overwrites it, so every request read PG until that key's TTL). Keep a newer shape
 * (during a rolling update that bumps the version, old and new processes would otherwise keep overwriting each other's meta on every request; the older side answers with its own meta).
 * Even for the same version, overwrite if the generation or cache_buster is older for the same epoch. Otherwise (newer or equal meta written by someone else) keep it.
 * Returns 0: not written, 1: written, 2: kept the current value.
 */
const PUT_REBUILT_SCRIPT = `
local rev = (redis.call('GET', KEYS[2]) or '') .. ':' .. (redis.call('GET', KEYS[3]) or '')
if rev ~= ARGV[1] then return 0 end
local cur = redis.call('GET', KEYS[1])
if cur then
  local ok, m = pcall(cjson.decode, cur)
  if ok and type(m) == 'table' and tonumber(m.version) == tonumber(ARGV[4]) then
    local older = m.epoch == ARGV[5] and ((tonumber(m.matview_generation) or 0) < tonumber(ARGV[6])
      or ((tonumber(m.matview_generation) or 0) == tonumber(ARGV[6]) and (tonumber(m.cache_buster) or 0) < tonumber(ARGV[7])))
    if not older then return 2 end
  elseif ok and type(m) == 'table' and (tonumber(m.version) or 0) > tonumber(ARGV[4]) then
    return 2
  end
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1`

/** Runs the write-back script (0: not written, 1: written, 2: kept the current value). Only the TTL differs per call */
const putIfCurrent = (layerId: string, meta: LayerMeta, revision: string, ttlSeconds: number): Promise<unknown> =>
    RedisEval(PUT_REBUILT_SCRIPT, [metaKey(layerId), allRevKey(), revKey(layerId)], [
        revision, _.jsonStringify(meta), ttlSeconds, LAYER_META_VERSION,
        meta.epoch, meta.matview_generation, Number(meta.cache_buster) || 0,
    ])

/**
 * Meta written after COMMIT by a rebuild or refresh (commitLayerBuild in layer.ts). revision is the deletion marker read right after the build lock (LayerMetaRevision).
 * It uses the same script as write-back: it used to be an unconditional SET, and since it runs after COMMIT (the build lock is released), arriving after a later
 * rebuild or a delete (DeleteLayerMeta) left the previous generation's or a deleted layer's meta until TTL (LAYER_META_TTL_SECONDS) (while Redis reconnects, ioredis holds
 * commands, so they arrive late). If the marker changed (deleted in between) nothing is written, and meta of a newer generation or cache_buster is kept.
 * If the marker could not be read (revision is null), the meta is only deleted so no previous generation remains (the next tile rebuilds it from PG).
 */
export const PutLayerMeta = async (layerId: string, meta: LayerMeta, revision: string | null): Promise<void> => {
    if (revision === null) {
        await DeleteLayerMeta(layerId)
        return
    }
    const written = await putIfCurrent(layerId, meta, revision, getTtlSeconds())
    // When nothing was written (deleted, or newer meta exists), also drop this process's local copy of the old meta (the next read goes to Redis or PG)
    if (written === 1) { localCache()?.set(localKey(layerId), meta) } else { localCache()?.delete(localKey(layerId)) }
}

/**
 * Writes back meta rebuilt from PG (RebuildLayerMetaFromPg in tile.ts) with a short TTL, only if not deleted since before the read (revision).
 * If a rebuild, bump or delete completed between the read and the write, the old code wrote stale meta and served the previous generation or deleted layer for the short TTL (60 s)
 * plus each process's memory. If someone else already wrote newer meta, that is returned. Even if the write fails, the tile is served with the built meta (re-read on the next request).
 */
export const PutLayerMetaIfAbsent = async (layerId: string, meta: LayerMeta, revision: string | null): Promise<LayerMeta> => {
    if (revision === null) { return meta }
    // Even if the write fails (Redis readable but not writable: maxmemory, READONLY right after a failover), serve the tile with the built meta (previously this threw and returned 500)
    const written = await putIfCurrent(layerId, meta, revision, Math.min(getTtlSeconds(), REBUILT_META_TTL_SECONDS)).catch(() => 0)
    if (written === 1) {
        localCache()?.set(localKey(layerId), meta)
        return meta
    }
    if (written === 0) { return meta }
    const current = await _.swallow(async () => (await RedisGet(metaKey(layerId))) as LayerMeta | null)
    return current?.version === LAYER_META_VERSION ? current : meta
}

/** Interval between reports that Redis cannot be read (not reported on every tile request) */
const READ_FAILURE_WARN_INTERVAL_MS = 60_000
let readFailureWarnedAt = 0

/**
 * Returns null when Redis cannot be read (redis-tile unreachable) and the caller builds from PG (previously this threw, and even tiles in LocalFS returned 500).
 * ioredis holds commands until it connects and takes ten-odd seconds to give up, so tiles are slow in the meantime.
 */
export const GetLayerMeta = async (layerId: string): Promise<LayerMeta | null> => {
    const local = localCache()?.get(localKey(layerId))
    if (local) { return local }
    const meta = await (RedisGet(metaKey(layerId)) as Promise<LayerMeta | null>).catch(e => {
        const now = Date.now()
        readFailedAt = now
        if (now - readFailureWarnedAt >= READ_FAILURE_WARN_INTERVAL_MS) {
            readFailureWarnedAt = now
            console.warn("[LAYER_META]", "failed to read layer meta from Redis; building it from PG (tiles are slow until Redis is reachable)", (e as Error)?.message)
        }
        return null
    })
    if (meta) { localCache()?.set(localKey(layerId), meta) }
    return meta
}

export const DeleteLayerMeta = async (layerId: string): Promise<void> => {
    localCache()?.delete(localKey(layerId))
    // Rewrite the marker first (if a rebuilder read and wrote between the delete and the rewrite, stale meta would remain)
    await bumpRevision([revKey(layerId)])
    await RedisDelete(metaKey(layerId))
    // If this process's write-back (PutLayerMetaIfAbsent) passed just before the marker rewrite and its response arrives after the delete above, stale meta returns to memory
    localCache()?.delete(localKey(layerId))
}

/** Drops from the local LRU only the current tenant's entries (default has keys without a marker; tenants have keys starting with `@<tenant>:`) */
const forgetLocalOfTenant = (): void => {
    const cache = localCache()
    if (!cache) { return }
    const mark = TenantCacheScopedKey("")
    for (const k of [...cache.keys()]) {
        if (mark ? k.startsWith(mark) : !k.startsWith("@")) { cache.delete(k) }
    }
}

/**
 * Drops all of the current tenant's entries (when the database connection target changes). They are simply rebuilt from PG. Entries in other processes' memory expire by LAYER_META_LOCAL_TTL_SECONDS.
 * Other tenants' meta stays (their keys carry a different marker, so `layer:*` does not hit them).
 */
export const PurgeAllLayerMeta = async (): Promise<void> => {
    forgetLocalOfTenant()
    await bumpRevision([allRevKey()])
    await RedisDelete(metaKey("*"))
    forgetLocalOfTenant()
}

/**
 * Key of the tile cache (LocalFS directory, ETag). It includes the epoch, so recreating a layer with the same layer_id after deletion or GC
 * never serves the previous layer's tiles. params are the dynamic filters that took effect.
 */
export const LayerParamHash = (p: { epoch: string, cache_buster: string, generation: number, params?: AnyObject }): string =>
    ContentHash({ epoch: p.epoch, cache_buster: p.cache_buster, matview_generation: p.generation, params: p.params ?? {} })

/** Inputs to LayerMeta (a map_configs row and the effective generation) */
export interface LayerMetaSource {
    epoch: string
    cache_buster: string
    generation: number
    effective_strategy: "direct" | "cache"
    cache_table: string | null
    cache_schema: string | null
    pg_role: string | null
    search_path: string[] | null
    visibility: LayerVisibility
    mapconfig: LayerMeta["mapconfig"]
    last_refreshed_at: string | null
}

/** Builds a LayerMeta (shared by rebuild, refresh and rebuild from PG) */
export const BuildLayerMeta = (s: LayerMetaSource): LayerMeta => ({
    version: LAYER_META_VERSION,
    epoch: s.epoch,
    cache_buster: s.cache_buster,
    matview_generation: s.generation,
    param_hash: LayerParamHash({ epoch: s.epoch, cache_buster: s.cache_buster, generation: s.generation }),
    effective_strategy: s.effective_strategy,
    cache_table: s.cache_table,
    cache_schema: s.cache_schema,
    pg_role: s.pg_role,
    search_path: s.search_path,
    visibility: s.visibility,
    mapconfig: s.mapconfig,
    refresh_state: { last_refreshed_at: s.last_refreshed_at, in_progress: false },
})
