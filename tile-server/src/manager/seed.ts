import { promisify } from "node:util"
import { gzip } from "node:zlib"
import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import { First, Query, GetClient } from "kazamap-shared/helpers/db"
import {
    AssertServableRole, CacheSchemaName, CacheTableRef, DropCacheTables, ForgetPendingCacheTable, LayerError, NewCacheTableName, PENDING_BUILD_DROP_SECONDS, PgErrorCode, ReadPoolStats,
    ScheduleCacheTableDrops, TileSource, toLayerError, withLayerSql,
} from "./layer_sql"
import { BuildSeedSnapshot, DataBbox, GenerateTileBuffer, LABEL_LAYER_SUFFIX, RenderTile, ResolveRenderContext, TileBounds3857, TileRenderContext, TilesWithData } from "./tile"
import { CountTiles, EnumerateTiles, HasData, TileCoord, TileRangeAt } from "./tile_enum"
import { type LonLatBoxes, ParseLonLatBoxes, UnionBoxes } from "kazamap-shared/helpers/lonlat_box"
import { SafeAttribution } from "kazamap-shared/helpers/attribution"
import {
    AssertMapServable, LayerRasterTarget, MapRasterTarget, ParseRasterVariant, RasterContentType, RasterEnabled, RasterTarget, RasterVariant,
    RasterVariantSuffix, RenderRasterTileOnce, SeedRasterTile,
} from "./raster"
import { GetMapStyleByUid } from "./map_style"
import { GetLocalCacheStats, GetLocalRasterStats, type LocalCacheStats } from "./local_cache"
import { DeleteLayerMeta, LayerMeta, LayerMetaLocalTtlSeconds } from "./layer_meta"
import { EnqueueTileSeed, TILE_SEED_LOW_PRIORITY, TileSeedJobData } from "./queue"
import { HoldLiveCacheTable, ReleaseHeldTable, StartHeartbeat } from "./held_table"
import { Destination, DestinationKey, DestinationSegment, DestinationUrl, DestinationWriter, OpenDestinationWriter, ResolveDestination } from "./destination"
import { TenantUrlPrefix } from "./servers"

// Tile seeding: bakes tiles into LocalFS or an external destination ahead of time (MVT and raster), for layers and maps. Does not decide when to seed (see queue.ts, after_build.ts).
/**
 * `POST /layers/:id/seed`. Bakes the tiles of the given extent into LocalFS through the same path as delivery (RenderTile;
 * same key, gzip and in-flight sharing). A later `GET /tiles/...` is then served straight from LocalFS.
 * - Without bbox, the whole layer (the data extent, the same DataBbox as the PMTiles export). bbox is one box or an array of 1-2 boxes; a range crossing
 *   the antimeridian is split into two internally, and one job counts and bakes each box.
 * - params are the values of the dynamic filters (params_schema). They are normalized to strings so that param_hash equals that of the delivery query string.
 * - The count (TILE_SEED_MAX_TILES) and the capacity (LOCAL_CACHE_MAX_BYTES) are checked before starting (422). It is not stopped midway.
 * - A direct layer is baked after making a snapshot of its contents at the start (a table built the same way as a cache table). Even if the source
 *   table is rewritten while baking, the tiles do not mix (seeding wants the state at the start). The snapshot is deleted when done.
 *   A cache layer does not need one because its per-generation cache table already is a snapshot.
 * - If the layer is rebuilt or bumped midway (param_hash changed, or the cache table is gone), it stops with an error
 *   (LocalFS keys by the delivery key, so what was baked has the old param_hash key and is never read).
 * - With a destination (the name of an output destination, see destination.ts), tiles go to `{prefix}/{layer_id}/{generation}-{param_hash}/{z}/{x}/{y}.pbf`
 *   of that destination instead of LocalFS, and a TileJSON (tiles.json) is put in the same place when done. Seeding to an external destination:
 *   - Does not stop on a rebuild or bump; it finishes with the data at the start. direct copies the snapshot as with LocalFS; cache does not copy and reads
 *     the generation table as is. While it reads, a rebuild must not DROP the previous generation's table (tile_seeds.held_table;
 *     recordLayerBuild in layer.ts sees it and keeps the table, and ReleaseHeldTable in held_table.ts deletes it when done).
 *   - Does not put tiles with no content (static serving returns 404 and MapLibre treats it as an empty tile). They count in skipped_count.
 *   - Does not check the LocalFS capacity (only the count limit TILE_SEED_MAX_TILES) and does not write to LocalFS.
 *   - Runs at low priority in the tile-seed queue (behind seeds to LocalFS and automatic seeds; TILE_SEED_LOW_PRIORITY in queue.ts).
 *   - If rebuilt while queued, bakes with the generation at start (the previous generation is not held while queued).
 * - With format (png, webp) it bakes a raster (ratio and colors are the same as `@2x` and `?colors=` of delivery). LocalFS uses the same key as delivery.
 *   An external destination uses `{prefix}/{layer_id}/{generation}-{param_hash}-{style hash}{@2x}{-c64}-{format}/{z}/{x}/{y}.{format}` and skips fully transparent images;
 *   when done it puts the versioned tiles.json and, without params, a fixed `{prefix}/{layer_id}/latest{@2x}{-c64}.{format}.json`.
 *   The attribution of the style's sources goes to the attribution of tiles.json and to the versioned ATTRIBUTION.txt.
 *   Workers read the delivery `.pbf` (snapshots and holds cannot be used), so for both LocalFS and external destinations it stops with an error
 *   (seed_stale) if the layer (param_hash) or style changes midway.
 * - Per-map seeding (`POST /maps/:map_uid/seed`, CreateMapSeed) is raster only. Without a range, the union of the data extents of the layers on the map.
 */
export interface CreateTileSeedInput {
    min_zoom?: number
    max_zoom?: number
    bbox?: unknown
    params?: unknown
    /** pbf (default), png, webp */
    format?: unknown
    /** Raster resolution (1-4; default 1) */
    ratio?: unknown
    /** Number of colors for PNG palette reduction (2-256; default full color) */
    colors?: unknown
    /** Number of threads baking in parallel (1 to TILE_SEED_MAX_THREADS; defaults to TILE_SEED_CONCURRENCY). The number actually used drops when the pool is busy (allowedThreads). */
    threads?: unknown
    destination?: unknown
    mode?: "sync" | "async"
}

/** Progress of a seed (how sync streams it and the CLI shows it; service/layers.ts). done is the number of grid cells seen (baked + existing + skipped) and goes up to total_estimate. */
export type TileSeedPhase = "snapshot" | "bbox" | "render"
export interface TileSeedProgress {
    phase: TileSeedPhase
    total_estimate: number | null
    done: number
    tile_count: number
    cached_count: number
    skipped_count: number
    /** Number of threads that may bake now (of the requested threads, the number allowed by how busy the pool is; allowedThreads) */
    threads_active: number
}

export interface TileSeedRunOptions {
    /** For sync, called once after the row is created and before baking starts (body validation and the 422 for count and capacity return before this; it signals the start of streaming) */
    onStart?: (jobUid: string) => void
    /** Called whenever progress changes (per tile; throttling is up to the caller) */
    onProgress?: (progress: TileSeedProgress) => void
}

export type TileSeedResult =
    | { mode: "sync"; row: AnyObject }
    | { mode: "async"; layer_id?: string; map_uid?: string; job_uid: string; status: "building"; job_status_url: string }

const jobStatusUrl = (layerId: string, jobUid: string): string => `${TenantUrlPrefix()}/layers/${layerId}/jobs/${jobUid}`

/** Default number of tiles baked at once within one seed (separate from the read-ahead budget). The requester can set it with threads in the body (the limit is seedMaxThreads). */
const seedConcurrency = (): number => Math.min(seedMaxThreads(), Math.max(1, _.toNumber(process.env.TILE_SEED_CONCURRENCY) || 2))
/** Number of tiles drawn at once when exporting raster PMTiles (same as the seed default; workers draw, so it is not decided by the PG pool) */
export const SeedConcurrency = (): number => seedConcurrency()
/** Limit of threads in the body (above it, 422) */
const seedMaxThreads = (): number => Math.max(1, _.toNumber(process.env.TILE_SEED_MAX_THREADS) || 8)
/** Number of connections seed leaves unused (for delivery and read-ahead; allowedThreads) */
const seedPoolReserve = (): number => Math.max(0, _.toNumber(process.env.TILE_SEED_POOL_RESERVE) || 2)
/** Wait before checking again for threads that stopped because the pool was busy */
const THREAD_YIELD_MS = 250

/**
 * Number of threads that may bake now (the number of threads is chosen by the requester with threads; the connections actually used depend on the situation).
 * Up to the max of the pool withReadRole borrows (ReadPoolStats), minus the connections used by other than seed, the number waiting for a connection,
 * and the number to keep (TILE_SEED_POOL_RESERVE). When delivery is busy seed drops to 1, and returns up to threads when it is free. If the pool is not created yet, threads as is.
 * Counted only within this process (other processes and api connections concern PG max_connections, which is for the front stage and configuration).
 */
const allowedThreads = (source: TileSource, threads: number, seedInUse: number): number => {
    const stats = ReadPoolStats(source)
    if (!stats) { return threads }
    const others = Math.max(0, stats.inUse - seedInUse)
    return _.clamp(stats.max - others - stats.waiting - seedPoolReserve(), 1, threads)
}
/** Limit of the count (by the number of grid cells in the bbox). A separate env from PMTiles (PMTILES_MAX_TILES) because the destination differs; the default is the same 200,000. */
const seedMaxTiles = (): number => _.toNumber(process.env.TILE_SEED_MAX_TILES) || 200_000
/**
 * Limit of queries that read user data inside seed (snapshot, data extent, check of empty areas, tile generation) (TILE_SEED_STATEMENT_TIMEOUT_MS).
 * **No limit by default** (statement_timeout_sec in db.yaml is also dropped during seed). A layer to seed is either heavy (cannot wait for it at each delivery) or
 * light (baking once is enough), and neither has a reason to be cut off. Only environments that want a cutoff set it. PMTiles export uses the same value (pmtiles.ts).
 */
export const SeedStatementTimeoutMs = (): number => Math.max(0, _.toNumber(process.env.TILE_SEED_STATEMENT_TIMEOUT_MS) || 0)
/** Interval of writing progress (not one UPDATE per tile) */
const PROGRESS_EVERY = 200
/** Average size of one tile when LocalFS does not have enough tiles yet (gzipped; conservative = estimated large) */
const DEFAULT_AVG_TILE_BYTES = 32 * 1024
/** Default size of one raster image (256px) when LocalFS has too few (the resolution multiplies it by ratio^2) */
const DEFAULT_AVG_RASTER_BYTES = 32 * 1024
/** Number of files needed to compute the one-tile average from LocalFS usage */
const MIN_FILES_FOR_AVERAGE = 100

const SEED_COLUMNS = `layer_id, map_uid, job_uid, status, phase, auto, threads, destination, location, min_zoom, max_zoom, bbox, params, raster, total_estimate, tile_count, cached_count, skipped_count, built_at, error_message`

/**
 * The row returned as the job state. bbox is an array of two boxes only when it crosses the antimeridian (8 numbers); otherwise it stays the current
 * [west, south, east, north] (the same form as when requesting).
 */
const seedJobOf = (row: AnyObject | null): AnyObject | null =>
    row?.bbox?.length === 8 ? { ...row, bbox: boxesOfRow(row.bbox) } : row

const fetchSeedRow = (id: string): Promise<AnyObject | null> =>
    First<AnyObject>(`SELECT ${SEED_COLUMNS} FROM $T{tile_seeds} WHERE id = $1`, id).then(seedJobOf)

/** Looked up from `GET /layers/:id/jobs/:job_uid` (GetJob in layer.ts) */
export const FindTileSeedJob = (layerId: string, jobUid: string): Promise<AnyObject | null> =>
    First<AnyObject>(`SELECT ${SEED_COLUMNS} FROM $T{tile_seeds} WHERE layer_id = $1 AND job_uid = $2`, [layerId, jobUid]).then(seedJobOf)

/** `GET /maps/:map_uid/jobs/:job_uid` */
export const FindMapSeedJob = (mapUid: string, jobUid: string): Promise<AnyObject | null> =>
    First<AnyObject>(`SELECT ${SEED_COLUMNS} FROM $T{tile_seeds} WHERE map_uid = $1 AND job_uid = $2`, [mapUid, jobUid]).then(seedJobOf)

/**
 * One `[west, south, east, north]` (EPSG:4326), or an array of 1-2 boxes. A single box with west > east or east > 180 (the wrapped value of the map's getBounds)
 * is taken as crossing the antimeridian and split into two internally (ParseLonLatBoxes). One job counts and bakes each box.
 */
const parseBbox = (v: unknown): LonLatBoxes | null => {
    if (_.isNil(v)) { return null }
    const boxes = ParseLonLatBoxes(v)
    if (!boxes) {
        throw new LayerError("invalid_parameter", 422,
            "bbox must be [west, south, east, north] in EPSG:4326 (-180 <= west <= 180, -90 <= south <= north <= 90; west > east or east > 180 crosses the antimeridian) or an array of 1-2 such boxes split at the antimeridian")
    }
    return boxes
}

/** tile_seeds.bbox (double precision[]): 4 or 8 numbers, boxes in the order [west, south, east, north] (same as bounds in the raster records) */
const boxesOfRow = (v: number[] | null): LonLatBoxes | null => v?.length ? _.chunk(v.map(Number), 4) as LonLatBoxes : null

/**
 * Normalizes dynamic filter values to the same form as the delivery query string (express req.query): a string or an array of strings.
 * Passing a number would put a number into LayerParamHash for eq, making a key different from the tile fetched with `?pref=13`.
 */
const normalizeParams = (v: unknown): AnyObject => {
    if (_.isNil(v)) { return {} }
    if (!_.isPlainObject(v)) { throw new LayerError("invalid_parameter", 422, "params must be an object") }
    const isScalar = (x: unknown) => ["string", "number", "boolean"].includes(typeof x)
    const out: AnyObject = {}
    for (const [key, value] of Object.entries(v as AnyObject)) {
        if (_.isNil(value)) { continue }
        if (Array.isArray(value) && value.every(isScalar)) {
            out[key] = value.map(String)
        } else if (isScalar(value)) {
            out[key] = String(value)
        } else {
            throw new LayerError("invalid_parameter", 422, `params.${key} must be a string, number, boolean or an array of them`)
        }
    }
    return out
}

/**
 * Rejects before starting (422): when the count (grid cells, before skipping areas without rows) or count x average size of one tile exceeds 90% of the LocalFS limit
 * (the amount deleted back down once the limit is exceeded; local_cache.ts). Beyond that, tiles would be pushed out by LRU as soon as they are baked.
 * An external destination does not write to LocalFS, so only the count is checked.
 */
/** Average size of one tile (fallback if fewer than MIN_FILES_FOR_AVERAGE files) */
const averageOf = (files: number | null, bytes: number | null, fallback: number): number =>
    (files ?? 0) >= MIN_FILES_FOR_AVERAGE && bytes !== null ? bytes / files! : fallback

/**
 * Estimated size of one tile of a raster seed: the average of images of the same resolution (DEFAULT_AVG_RASTER_BYTES x ratio^2 if there are too few)
 * plus the average of the MVT the worker reads (which goes into LocalFS). Using the overall average gets pulled down by MVT, estimates too small,
 * and tiles used to be pushed out as soon as they were baked.
 */
const rasterAverageBytes = (stats: LocalCacheStats, raster: RasterVariant): number => {
    const r = GetLocalRasterStats()
    const same = r?.byRatio.get(raster.ratio)
    const image = averageOf(same?.files ?? null, same?.bytes ?? null, DEFAULT_AVG_RASTER_BYTES * raster.ratio ** 2)
    const mvt = stats.files === null || stats.bytes === null || !r ? DEFAULT_AVG_TILE_BYTES
        : averageOf(stats.files - r.files, stats.bytes - r.bytes, DEFAULT_AVG_TILE_BYTES)
    return image + mvt
}

const checkSeedSize = (bbox: LonLatBoxes, minZoom: number, maxZoom: number, external = false, raster: RasterVariant | null = null): number => {
    const total = CountTiles(bbox, minZoom, maxZoom)
    const limit = seedMaxTiles()
    if (total > limit) {
        throw new LayerError("seed_too_large", 422, `seed would cover ${total} tiles (limit ${limit}); narrow the zoom range or bbox`, { total_estimate: total, limit })
    }
    if (external) { return total }
    const stats = GetLocalCacheStats()
    const average = raster ? rasterAverageBytes(stats, raster) : averageOf(stats.files, stats.bytes, DEFAULT_AVG_TILE_BYTES)
    const estimated = Math.ceil(total * average)
    if (estimated > stats.evictTargetBytes) {
        throw new LayerError("seed_exceeds_cache", 422,
            `seed would need about ${estimated} bytes (${total} tiles x ${Math.round(average)} bytes), more than the local cache keeps (${Math.floor(stats.evictTargetBytes)} bytes of LOCAL_CACHE_MAX_BYTES=${stats.maxBytes}); narrow the zoom range or bbox`,
            { total_estimate: total, average_tile_bytes: Math.round(average), estimated_bytes: estimated, cache_bytes: Math.floor(stats.evictTargetBytes) })
    }
    return total
}

/** The layer was rebuilt midway (the tiles of this job's param_hash are never read any more) */
const staleError = (layerId: string, fromGeneration: number, to?: TileRenderContext): LayerError =>
    new LayerError("seed_stale", 409, to
        ? `layer "${layerId}" changed while seeding (generation ${fromGeneration} -> ${to.generation}, or its cache_buster/params changed); run the seed again`
        : `layer "${layerId}" was rebuilt while seeding (the table of generation ${fromGeneration} it was reading is gone); run the seed again`)

/** During a raster seed, what to draw changed (the layer's param_hash or style; the map's cache_buster or style) */
const rasterStaleError = (what: string): LayerError =>
    new LayerError("seed_stale", 409, `${what} changed while seeding raster tiles (its data, style or cache_buster); run the seed again`)

/**
 * Extent to copy the snapshot for (EPSG:3857): a rectangle covering every tile that touches the bbox at min_zoom (tiles of higher zooms lie inside it,
 * so edge tiles are not missing). A range crossing the antimeridian gives two rectangles, east edge and west edge (one if they join at a low zoom).
 * null when bbox is omitted (the whole layer): copy everything.
 */
const snapshotEnvelopes = (bbox: LonLatBoxes | null, minZoom: number): [number, number, number, number][] | null => {
    if (!bbox) { return null }
    const r = TileRangeAt(bbox, minZoom)
    return r.xs.map(([x0, x1]) => {
        const nw = TileBounds3857(minZoom, x0, r.y0)
        const se = TileBounds3857(minZoom, x1, r.y1)
        return [nw[0], se[1], se[2], nw[3]] as [number, number, number, number]
    })
}

/**
 * Makes the snapshot of a direct layer and records its name in tile_seeds (inside withLayerSql, as in a rebuild. In strict mode it is made over the login connection,
 * or the render user's connection if there is one, and COMMITted, so if recording fails it is deleted). A snapshot left by a previous BullMQ attempt is deleted first.
 * Until it is made, the tile_seeds row is held FOR UPDATE (deleting the layer waits, then reads the name and deletes it; PurgeLayerObjects).
 */
const createSnapshot = async (seedId: string, ctx: TileRenderContext, envelopes: [number, number, number, number][] | null): Promise<CacheTableRef> => {
    const client = await GetClient(undefined, true)
    let name: string | null = null
    // Whether it was made over another connection and COMMITted (withLayerSql passes it to fn; it is not looked up again from settings)
    let builtSeparately = false
    try {
        const prev = await First<{ snapshot_table: string | null; snapshot_schema: string | null }>(
            `SELECT snapshot_table, snapshot_schema FROM $T{tile_seeds} WHERE id = $1 FOR UPDATE`, seedId, client)
        // The layer was deleted (PurgeLayerObjects removed the row). Holding this row prevents deletion.
        if (!prev) { throw new LayerError("not_found", 404, `layer "${ctx.layerId}" not found`) }
        if (prev.snapshot_table) { await DropCacheTables(client, [{ schema: prev.snapshot_schema, name: prev.snapshot_table }]) }
        // The table is made over another connection (login or render connection) and COMMITted before recording, so a crash in between would leave a table nobody can delete.
        // So its name is recorded first as scheduled for deletion (in a separate transaction) and cleared once recorded (same as finalizeLayerBuild in a rebuild).
        name = await withLayerSql(client, { pgRole: ctx.source.pgRole, searchPath: ctx.source.searchPath }, async (c, via, materialize) => {
            builtSeparately = via !== "meta"
            const pending = builtSeparately ? NewCacheTableName() : undefined
            if (pending) { await ScheduleCacheTableDrops(undefined, [{ schema: CacheSchemaName(), name: pending }], PENDING_BUILD_DROP_SECONDS) }
            return BuildSeedSnapshot(c, ctx.source, ctx.geomColumn, ctx.generation, envelopes, pending, materialize)
        }, { persist: true, statementTimeoutMs: ctx.statementTimeoutMs })
        await Query({
            text: `UPDATE $T{tile_seeds} SET snapshot_table = $1, snapshot_schema = $2, updated_at = clock_timestamp() WHERE id = $3`,
            values: [name, CacheSchemaName(), seedId],
        }, client)
        if (builtSeparately) { await ForgetPendingCacheTable(client, { schema: CacheSchemaName(), name }) }
        await client.query("COMMIT")
        return { schema: CacheSchemaName(), name }
    } catch (e) {
        await _.swallow(() => client.query("ROLLBACK"))
        if (name && builtSeparately) { await dropSnapshot(seedId, { schema: CacheSchemaName(), name }) }
        throw e
    } finally {
        await _.swallow(() => client.end())
    }
}

/** Deletes the snapshot and clears the record (when done or stopped; failure is only a warning, since what remains is picked up by GC) */
const dropSnapshot = async (seedId: string, table: CacheTableRef): Promise<void> => {
    // Borrowing the connection is inside try too (if it could not be borrowed, the throw from the finally of seed replaced the original error or the finished result)
    let client: Awaited<ReturnType<typeof GetClient>> | undefined
    try {
        client = await GetClient(undefined, true)
        await DropCacheTables(client, [table])
        await Query({
            text: `UPDATE $T{tile_seeds} SET snapshot_table = NULL, snapshot_schema = NULL WHERE id = $1 AND snapshot_table = $2`,
            values: [seedId, table.name],
        }, client)
        await client.query("COMMIT")
    } catch (e) {
        await _.swallow(async () => { await client?.query("ROLLBACK") })
        console.warn("[SEED]", "failed to drop a snapshot table", table.name, (e as Error)?.message)
    } finally {
        await _.swallow(async () => { await client?.end() })
    }
}

const gzipAsync = promisify(gzip)
const TILE_CONTENT_TYPE = "application/vnd.mapbox-vector-tile"

/**
 * Location of a version at an external destination: `{prefix}/{layer_id}/{generation}-{param_hash}`. Using only the generation would let a layer rebuilt
 * with the same layer_id (generation from 1), a direct bump (the generation does not change) and different params overlap in the same place, leaving
 * tiles of the previous version where an empty tile is not put. param_hash is the same as the delivery key (epoch, cache_buster, generation, params).
 */
const externalVersionKey = (d: Destination, ctx: TileRenderContext): string =>
    DestinationKey(d, DestinationSegment(ctx.layerId), `${ctx.generation}-${ctx.paramHash}`)

/**
 * When baking is done, puts the versioned TileJSON (tiles.json). Without base_url, tile URLs are relative (the reader resolves them from the location of tiles.json).
 * bounds is one box. A range crossing the antimeridian uses -180 to 180 (MapLibre cannot express west > east or east > 180 in bounds, and does not fetch tiles outside
 * the range, so one side of the crossing would not be drawn; tiles not put are treated as empty).
 */
const writeTileJson = async (d: Destination, writer: DestinationWriter, base: string, ctx: TileRenderContext, bbox: LonLatBoxes, minZoom: number, maxZoom: number): Promise<void> => {
    const south = Math.min(...bbox.map(b => b[1]))
    const north = Math.max(...bbox.map(b => b[3]))
    const tileJson = {
        tilejson: "3.0.0",
        name: ctx.layerId,
        scheme: "xyz",
        tiles: [DestinationUrl(d, `${base}/{z}/{x}/{y}.pbf`) ?? "{z}/{x}/{y}.pbf"],
        minzoom: minZoom,
        maxzoom: maxZoom,
        bounds: bbox.length === 1 ? bbox[0] : [-180, south, 180, north],
        // The MVT layer name is layer_id, the same as the tile SQL (plus `<layer_id>:label` if there are label points for polygons)
        vector_layers: [
            { id: ctx.layerId, fields: {}, minzoom: minZoom, maxzoom: maxZoom },
            ...(ctx.source.labelColumns?.length ? [{ id: `${ctx.layerId}${LABEL_LAYER_SUFFIX}`, fields: {}, minzoom: minZoom, maxzoom: maxZoom }] : []),
        ],
    }
    await writer.put(`${base}/tiles.json`, Buffer.from(JSON.stringify(tileJson)), { contentType: "application/json" })
}

/** Result of baking one tile */
export type SeedOutcome = "rendered" | "cached" | "empty"

/**
 * Bakes the enumerated tiles with threads workers (shared by MVT and raster seeds). Worker 0 always bakes; the others wait if their index is beyond allowed (the number that may bake now).
 * When enumeration ends (any worker receives done), waiting workers leave too (if enumeration ended while busy, waiting workers did not notice done
 * and Promise.all never resolved). Stops at the first failure, and throws it after mapping with mapError.
 */
export const DrainTiles = async (p: {
    tiles: AsyncGenerator<TileCoord>
    threads: number
    allowed: (seedInUse: number) => number
    render: (t: TileCoord) => Promise<SeedOutcome>
    onTile: (outcome: SeedOutcome) => Promise<void>
    mapError?: (e: unknown) => unknown
}): Promise<void> => {
    let failure: unknown = null
    let exhausted = false
    let seedInUse = 0
    const worker = async (index: number): Promise<void> => {
        try {
            while (!failure && !exhausted) {
                if (index > 0 && index >= p.allowed(seedInUse)) {
                    await new Promise(resolve => setTimeout(resolve, THREAD_YIELD_MS))
                    continue
                }
                const next: IteratorResult<TileCoord> = await p.tiles.next()
                if (next.done) {
                    exhausted = true
                    return
                }
                seedInUse++
                let outcome: SeedOutcome
                try {
                    outcome = await p.render(next.value)
                } finally {
                    seedInUse--
                }
                await p.onTile(outcome)
            }
        } catch (e) {
            failure ??= p.mapError ? p.mapError(e) : e
        }
    }
    await Promise.all(Array.from({ length: p.threads }, (_v, i) => worker(i)))
    if (failure) { throw failure }
}

/**
 * Body of the work. sync awaits it in place, and async calls the same function from the BullMQ worker (ProcessTileSeedJob) (same as PMTiles).
 * The count is reset to 0 first in case the worker dies and BullMQ retries the job (what was baked is in LocalFS, so it goes back into cached_count).
 */
/**
 * The subject of a raster seed (a layer or a map). target is what to draw, segments are the levels at an external destination (`{layer_id}`, `_maps/{public_id}`),
 * version is the head of the version location (`{generation}-{param_hash}`, `m{cache_buster}`). dataBbox and hasData give the data extent and whether rows exist (for a map, over the layers on it),
 * current is the current subject (to see whether it changed midway), and attribution is the attribution of the style's sources.
 */
export interface RasterSeedSubject {
    target: RasterTarget
    generation: number
    segments: string[]
    name: string
    version: string
    dataBbox: () => Promise<LonLatBoxes | null>
    hasData: HasData
    current: () => Promise<RasterTarget>
    what: string
    attribution: string[]
    /** Whether to put the fixed latest (not for a layer baked with dynamic filters) */
    latest: boolean
}

/** Attribution of the style's sources (not written twice) */
const attributionsOf = (style: unknown): string[] =>
    _.uniq(Object.values((style as AnyObject)?.sources ?? {}).flatMap((src: unknown) => {
        const a = (src as AnyObject)?.attribution
        return typeof a === "string" && a.trim() ? [a.trim()] : []
    }))

export type SeedTimeout = { statementTimeoutMs: number }

export const LayerRasterSubject = async (layerId: string, params: AnyObject, timeout: SeedTimeout): Promise<RasterSeedSubject> => {
    const ctx = { ...await ResolveRenderContext(layerId, params), ...timeout }
    AssertServableRole(ctx.source.pgRole)
    return {
        target: LayerRasterTarget(ctx),
        generation: ctx.generation,
        segments: [DestinationSegment(layerId)],
        name: layerId,
        version: `${ctx.generation}-${ctx.paramHash}`,
        dataBbox: () => DataBbox(ctx.source, ctx.geomColumn, timeout),
        hasData: ts => TilesWithData(ctx.source, ctx.geomColumn, ctx.generation, ts, timeout),
        current: async () => LayerRasterTarget(await ResolveRenderContext(layerId, params)),
        what: `layer "${layerId}"`,
        attribution: attributionsOf(ctx.style),
        latest: _.isEmpty(params),
    }
}

/**
 * Map: the union of the data extents of the layers on it (deleted ones are skipped) and whether any has rows. The key of a map image does not include the layers' generation
 * (delivery also serves the same version until the map is saved again), so it does not stop when a layer on it is rebuilt midway. If the generation table being read is gone,
 * only that layer is looked up again at the current generation. It stops only when the map's cache_buster or style changes.
 */
export const MapRasterSubject = async (mapUid: string, timeout: SeedTimeout): Promise<RasterSeedSubject> => {
    const map = await GetMapStyleByUid(mapUid)
    if (!map) { throw new LayerError("no_style", 404, `map "${mapUid}" has no style for raster tiles`) }
    await AssertMapServable(map.map_uid, map.layer_ids)
    const resolve = async (id: string): Promise<TileRenderContext | null> => {
        try {
            return { ...await ResolveRenderContext(id, {}), ...timeout }
        } catch (e) {
            if (e instanceof LayerError && e.reason === "not_found") { return null }
            throw e
        }
    }
    const layers: TileRenderContext[] = []
    for (const id of map.layer_ids) {
        const ctx = await resolve(id)
        if (ctx) { layers.push(ctx) }
    }
    // Reads one layer. If the generation table is gone (42P01), reload the metadata and retry once (same as GetTile in tile.ts). A deleted layer is null.
    const withLayer = async <T>(i: number, read: (c: TileRenderContext) => Promise<T>): Promise<T | null> => {
        const c = layers[i]
        try {
            return await read(c)
        } catch (e) {
            if (c.source.strategy !== "cache" || PgErrorCode(e) !== "42P01") { throw e }
            await _.swallow(() => DeleteLayerMeta(c.layerId))
            const next = await resolve(c.layerId)
            if (!next) { return null }
            layers[i] = next
            return await read(next)
        }
    }
    const target = MapRasterTarget(map)
    return {
        target,
        generation: 0,
        segments: ["_maps", DestinationSegment(map.public_id)],
        name: map.public_id,
        version: target.paramHash,
        dataBbox: async () => UnionBoxes(await Promise.all(layers.map((_c, i) => withLayer(i, c => DataBbox(c.source, c.geomColumn, timeout))))),
        hasData: async ts => {
            const flags = ts.map(() => false)
            for (let i = 0; i < layers.length; i++) {
                const pending = ts.flatMap((t, k) => flags[k] ? [] : [k])
                if (pending.length === 0) { break }
                const found = await withLayer(i, c => TilesWithData(c.source, c.geomColumn, c.generation, pending.map(k => ts[k]), timeout)) ?? []
                found.forEach((v, k) => { if (v) { flags[pending[k]] = true } })
            }
            return flags
        },
        current: async () => {
            const now = await GetMapStyleByUid(mapUid)
            if (!now) { throw new LayerError("not_found", 404, `map "${mapUid}" was deleted while seeding`) }
            return MapRasterTarget(now)
        },
        what: `map "${mapUid}"`,
        attribution: attributionsOf(map.style),
        latest: true,
    }
}

/**
 * Puts the versioned tiles.json, the attribution file and the fixed latest at an external destination. Tile URLs of latest are relative to the location of latest
 * (`{version}/{z}/{x}/{y}.png`) if there is no base_url. As with the MVT tiles.json, bounds of a range crossing the antimeridian are -180 to 180.
 */
const writeRasterTileJson = async (
    d: Destination, writer: DestinationWriter, root: string, version: string, subject: RasterSeedSubject, variant: RasterVariant,
    bbox: LonLatBoxes, minZoom: number, maxZoom: number,
): Promise<void> => {
    const base = `${root}/${version}`
    const tilePath = `{z}/{x}/{y}.${variant.format}`
    const south = Math.min(...bbox.map(b => b[1]))
    const north = Math.max(...bbox.map(b => b[3]))
    const tileJsonOf = (tiles: string) => Buffer.from(JSON.stringify({
        tilejson: "3.0.0",
        name: subject.name,
        scheme: "xyz",
        tiles: [tiles],
        minzoom: minZoom,
        maxzoom: maxZoom,
        bounds: bbox.length === 1 ? bbox[0] : [-180, south, 180, north],
        // The attribution in tiles.json is rendered as HTML by readers, so only text and links
        ...(subject.attribution.length ? { attribution: SafeAttribution(subject.attribution.join(" / ")) } : {}),
    }))
    const json = { contentType: "application/json" }
    await writer.put(`${base}/tiles.json`, tileJsonOf(DestinationUrl(d, `${base}/${tilePath}`) ?? tilePath), json)
    if (subject.attribution.length) {
        await writer.put(`${base}/ATTRIBUTION.txt`, Buffer.from(`${subject.attribution.join("\n")}\n`), { contentType: "text/plain; charset=utf-8" })
    }
    if (subject.latest) {
        await writer.put(`${root}/latest${RasterVariantSuffix(variant)}.${variant.format}.json`, tileJsonOf(DestinationUrl(d, `${base}/${tilePath}`) ?? `${version}/${tilePath}`), json)
    }
}

/**
 * Raster seed (layers and maps). Workers draw, and workers read the delivery `.pbf`. LocalFS uses the same key as delivery (SeedRasterTile);
 * an external destination is drawn without going through LocalFS and put there (fully transparent ones are not put). It stops if the subject changes midway (checked every 200 tiles and at the end).
 * The number of threads stays as requested (decided by the number of workers, not the PG pool; worker concurrency is held by the worker as resource management).
 */
const runRasterSeed = async (seedId: string, row: SeedRunRow, onProgress?: (progress: TileSeedProgress) => void): Promise<void> => {
    const variant = row.raster!
    let rendered = 0
    let cached = 0
    let skipped = 0
    let total: number | null = row.total_estimate === null ? null : Number(row.total_estimate)
    let phase: TileSeedPhase = "render"
    const threads = Math.min(row.threads ?? seedConcurrency(), seedMaxThreads())
    const report = () => onProgress?.({
        phase, total_estimate: total, done: rendered + cached + skipped, tile_count: rendered, cached_count: cached, skipped_count: skipped, threads_active: threads,
    })
    const enterPhase = async (next: TileSeedPhase) => {
        phase = next
        report()
        await Query({ text: `UPDATE $T{tile_seeds} SET phase = $1, updated_at = clock_timestamp() WHERE id = $2`, values: [next, seedId] })
    }
    const heartbeat = StartHeartbeat("tile_seeds", seedId)
    try {
        if (!RasterEnabled()) { throw new LayerError("raster_disabled", 501, "raster tiles are not enabled (RENDER_URL is not set)") }
        const destination = ResolveDestination(row.destination, "seed")
        const writer = destination ? OpenDestinationWriter(destination) : null
        const timeout = { statementTimeoutMs: SeedStatementTimeoutMs() }
        // If it changed while queued, bake with the subject at start (LocalFS uses the current key; an external destination uses the current version's location)
        const subject = row.map_uid ? await MapRasterSubject(row.map_uid, timeout) : await LayerRasterSubject(row.layer_id!, row.params ?? {}, timeout)
        const target = subject.target
        if (subject.generation !== row.generation || target.paramHash !== row.param_hash) {
            await Query({ text: `UPDATE $T{tile_seeds} SET generation = $1, param_hash = $2 WHERE id = $3`, values: [subject.generation, target.paramHash, seedId] })
        }

        let bbox = boxesOfRow(row.bbox)
        if (!bbox) {
            await enterPhase("bbox")
            const found = await subject.dataBbox()
            if (!found) { throw new LayerError("seed_empty", 422, `${subject.what} has no rows to seed`) }
            bbox = found
            total = checkSeedSize(bbox, row.min_zoom, row.max_zoom, !!destination, variant)
            await Query({ text: `UPDATE $T{tile_seeds} SET bbox = $1, total_estimate = $2 WHERE id = $3`, values: [bbox.flat(), total, seedId] })
        }

        // Version location at an external destination (the style hash and form are included too)
        const version = `${subject.version}-${target.styleHash}${RasterVariantSuffix(variant)}-${variant.format}`
        const root = destination ? DestinationKey(destination, ...subject.segments) : null
        const base = root ? `${root}/${version}` : null
        if (base) { await Query({ text: `UPDATE $T{tile_seeds} SET location = $1 WHERE id = $2`, values: [`${base}/`, seedId] }) }

        await enterPhase("render")
        let sinceFlush = 0
        const assertSame = async (): Promise<void> => {
            const now = await subject.current()
            if (now.paramHash !== target.paramHash || now.styleHash !== target.styleHash) { throw rasterStaleError(subject.what) }
        }
        const flush = async (): Promise<void> => {
            sinceFlush = 0
            await assertSame()
            await Query({
                text: `UPDATE $T{tile_seeds} SET tile_count = $1, cached_count = $2, skipped_count = $3, updated_at = clock_timestamp() WHERE id = $4`,
                values: [rendered, cached, skipped, seedId],
            })
        }
        const renderOne = async (t: TileCoord): Promise<SeedOutcome> => {
            if (!writer || !base) { return (await SeedRasterTile(target, t.z, t.x, t.y, variant)).fromCache ? "cached" : "rendered" }
            const { buffer, empty } = await RenderRasterTileOnce(target, t.z, t.x, t.y, variant)
            if (empty) { return "empty" }
            await writer.put(`${base}/${t.z}/${t.x}/${t.y}.${variant.format}`, buffer, { contentType: RasterContentType(variant.format) })
            return "rendered"
        }
        await DrainTiles({
            tiles: EnumerateTiles(bbox, row.min_zoom, row.max_zoom, subject.hasData, n => { skipped += n; report() }),
            threads,
            allowed: () => threads,
            render: renderOne,
            onTile: async r => {
                if (r === "cached") { cached++ } else if (r === "empty") { skipped++ } else { rendered++ }
                report()
                if (++sinceFlush >= PROGRESS_EVERY) { await flush() }
            },
            // The generation table of the cache being checked for rows is gone: the layer was rebuilt (for a map, MapRasterSubject looks it up again)
            mapError: e => !row.map_uid && PgErrorCode(e) === "42P01" ? rasterStaleError(subject.what) : e,
        })
        await assertSame()
        if (destination && writer && root) { await writeRasterTileJson(destination, writer, root, version, subject, variant, bbox, row.min_zoom, row.max_zoom) }

        await Query({
            text: `UPDATE $T{tile_seeds} SET status = 'active', tile_count = $1, cached_count = $2, skipped_count = $3, built_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $4`,
            values: [rendered, cached, skipped, seedId],
        })
    } catch (e) {
        const err = await toLayerError(e)
        await _.swallow(() => Query({
            text: `UPDATE $T{tile_seeds} SET status = 'error', error_message = $1, tile_count = $2, cached_count = $3, skipped_count = $4, updated_at = clock_timestamp() WHERE id = $5`,
            values: [err.message, rendered, cached, skipped, seedId],
        }))
        throw err
    } finally {
        heartbeat.stop()
    }
}

interface SeedRunRow {
    layer_id: string | null
    map_uid: string | null
    generation: number
    param_hash: string
    params: AnyObject | null
    min_zoom: number
    max_zoom: number
    bbox: number[] | null
    total_estimate: string | null
    threads: number | null
    destination: string | null
    raster: RasterVariant | null
}

/** Owner of the row (a layer or a map; if the job's data and the row do not match, it is another row: a job of the previous DB arrived after a DB switch) */
interface SeedOwner {
    layerId: string | null
    mapUid: string | null
}

const runTileSeed = async (seedId: string, owner: SeedOwner, onProgress?: (progress: TileSeedProgress) => void): Promise<void> => {
    const row = await First<SeedRunRow>(
        `UPDATE $T{tile_seeds} SET status = 'building', phase = NULL, tile_count = 0, cached_count = 0, skipped_count = NULL, error_message = NULL, built_at = NULL
         WHERE id = $1 AND layer_id IS NOT DISTINCT FROM $2 AND map_uid IS NOT DISTINCT FROM $3
         RETURNING layer_id, map_uid, generation, param_hash, params, min_zoom, max_zoom, bbox, total_estimate, threads, destination, raster`,
        [seedId, owner.layerId, owner.mapUid],
    )
    // The layer or map was deleted (PurgeLayerObjects removed the row; deleting the map's style also removes it). A different owner means another row.
    if (!row) { return }
    if (row.raster) { return runRasterSeed(seedId, row, onProgress) }
    const layerId = row.layer_id!
    // Even when stopped, the count baked so far is kept
    let rendered = 0
    let cached = 0
    let skipped = 0
    let total: number | null = row.total_estimate === null ? null : Number(row.total_estimate)
    let phase: TileSeedPhase = "render"
    // Requested threads (for an automatic seed or omitted, the default; even if the limit is lowered later, up to that limit) and the number baking now
    const threads = Math.min(row.threads ?? seedConcurrency(), seedMaxThreads())
    let allowed = threads
    const report = () => onProgress?.({
        phase, total_estimate: total, done: rendered + cached + skipped, tile_count: rendered, cached_count: cached, skipped_count: skipped,
        threads_active: allowed,
    })
    const enterPhase = async (next: TileSeedPhase) => {
        phase = next
        report()
        await Query({ text: `UPDATE $T{tile_seeds} SET phase = $1, updated_at = clock_timestamp() WHERE id = $2`, values: [next, seedId] })
    }
    let snapshot: CacheTableRef | null = null
    let destination: Destination | null = null
    // Liveness marker: raises updated_at separately from progress (phase, every 200 tiles). Not advancing for an hour is normal for heavy tiles (no timeout) or a whole-layer bbox,
    // and GC's "no progress for an hour" used to delete the snapshot and hold (sync seeds have no BullMQ job).
    const heartbeat = StartHeartbeat("tile_seeds", seedId)
    try {
        // The destination registry can change after the request (when tile-server was restarted), so it is looked up again before baking
        destination = ResolveDestination(row.destination, "seed")
        const writer = destination ? OpenDestinationWriter(destination) : null
        const timeout = { statementTimeoutMs: SeedStatementTimeoutMs() }
        let live: TileRenderContext = { ...await ResolveRenderContext(layerId, row.params ?? {}), ...timeout }
        // Rebuilt while queued (async). LocalFS stops; an external destination bakes with the generation at start (locations are per generation, so they do not overlap).
        if (live.paramHash !== row.param_hash && !destination) { throw staleError(layerId, row.generation, live) }

        // direct to an external destination copies the contents at the start and then bakes (the key stays the layer). Without bbox it copies everything, and the data extent also comes from the snapshot.
        // direct to LocalFS does not copy: it shares the delivery cache key and tiles being built, so copying cannot keep "the data at the start"
        // (it would count tiles that delivery put after a change as cached). LocalFS is a mix of whenever tiles were made anyway.
        // cache to an external destination does not copy; it holds the generation table and reads it (held_table.ts).
        const requested = boxesOfRow(row.bbox)
        if (live.source.strategy === "direct" && destination) {
            await enterPhase("snapshot")
            snapshot = await createSnapshot(seedId, live, snapshotEnvelopes(requested, row.min_zoom))
        } else if (destination) {
            live = await HoldLiveCacheTable("tile_seeds", seedId, layerId, row.params ?? {}, live, "seed_stale")
            // It became direct while trying to hold
            if (live.source.strategy !== "cache") { throw staleError(layerId, row.generation, live) }
        }
        const ctx = snapshot ? { ...await ResolveRenderContext(layerId, row.params ?? {}, snapshot), ...timeout } : live
        if (destination && ctx.paramHash !== row.param_hash) {
            await Query({ text: `UPDATE $T{tile_seeds} SET generation = $1, param_hash = $2 WHERE id = $3`, values: [ctx.generation, ctx.paramHash, seedId] })
        }

        // A seed without bbox (the whole layer) gets the data extent here, then checks count and capacity (it reads every row, so not inside the request)
        let bbox: LonLatBoxes
        if (requested) {
            bbox = requested
        } else {
            await enterPhase("bbox")
            const found = await DataBbox(ctx.source, ctx.geomColumn, timeout)
            if (!found) { throw new LayerError("seed_empty", 422, `layer "${layerId}" has no rows to seed`) }
            bbox = found
            total = checkSeedSize(bbox, row.min_zoom, row.max_zoom, !!destination)
            await Query({
                text: `UPDATE $T{tile_seeds} SET bbox = $1, total_estimate = $2 WHERE id = $3`,
                values: [bbox.flat(), total, seedId],
            })
        }

        // Version location at an external destination (shown in the row from the time of baking)
        const base = destination ? externalVersionKey(destination, ctx) : null
        if (base) { await Query({ text: `UPDATE $T{tile_seeds} SET location = $1 WHERE id = $2`, values: [`${base}/`, seedId] }) }

        await enterPhase("render")
        let sinceFlush = 0

        // Bake one tile. LocalFS goes through the same path as delivery (RenderTile). An external destination is made without LocalFS and put there (tiles with no content are not put).
        const renderOne = async (z: number, x: number, y: number): Promise<SeedOutcome> => {
            if (!writer || !base) { return (await RenderTile(ctx, z, x, y)).fromCache ? "cached" : "rendered" }
            const raw = await GenerateTileBuffer(ctx.source, ctx.geomColumn, ctx.generation, ctx.filterClause, ctx.filterValues, z, x, y,
                { statementTimeoutMs: ctx.statementTimeoutMs })
            if (raw.length === 0) { return "empty" }
            const body = writer.storesGzip ? await gzipAsync(raw) : raw
            await writer.put(`${base}/${z}/${x}/${y}.pbf`, body, { contentType: TILE_CONTENT_TYPE, contentEncoding: writer.storesGzip ? "gzip" : undefined })
            return "rendered"
        }

        // While writing progress, also check that the layer was not rebuilt (it only reads LayerMeta; this lags by LAYER_META_LOCAL_TTL_SECONDS).
        // An external destination bakes with the data at the start, so it does not check.
        const flush = async (): Promise<void> => {
            sinceFlush = 0
            if (!destination) {
                const now = await ResolveRenderContext(layerId, row.params ?? {})
                if (now.paramHash !== ctx.paramHash) { throw staleError(layerId, ctx.generation, now) }
            }
            await Query({
                text: `UPDATE $T{tile_seeds} SET tile_count = $1, cached_count = $2, skipped_count = $3, updated_at = clock_timestamp() WHERE id = $4`,
                values: [rendered, cached, skipped, seedId],
            })
        }

        // An area with no rows is skipped together with all its lower zooms (tile_enum.ts). next() of an async generator is processed in order even when called in parallel.
        const tiles = EnumerateTiles(bbox, row.min_zoom, row.max_zoom, ts => TilesWithData(ctx.source, ctx.geomColumn, ctx.generation, ts, timeout),
            n => { skipped += n; report() })
        // If the cache table is gone (42P01) in either enumeration (TilesWithData) or generation, the layer was rebuilt.
        // While the pool is busy (index beyond allowedThreads) it waits. The enumeration connection counts as other than seed (erring on the low side).
        await DrainTiles({
            tiles, threads,
            allowed: inUse => (allowed = allowedThreads(ctx.source, threads, inUse)),
            render: t => renderOne(t.z, t.x, t.y),
            onTile: async r => {
                if (r === "cached") { cached++ } else if (r === "empty") { skipped++ } else { rendered++ }
                report()
                if (++sinceFlush >= PROGRESS_EVERY) { await flush() }
            },
            // The table held for an external destination can disappear only when the layer is deleted (stop with the error as is)
            mapError: e => !destination && ctx.source.strategy === "cache" && PgErrorCode(e) === "42P01" ? staleError(layerId, ctx.generation) : e,
        })
        if (destination && writer && base) { await writeTileJson(destination, writer, base, ctx, bbox, row.min_zoom, row.max_zoom) }

        await Query({
            text: `UPDATE $T{tile_seeds} SET status = 'active', tile_count = $1, cached_count = $2, skipped_count = $3, built_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $4`,
            values: [rendered, cached, skipped, seedId],
        })
    } catch (e) {
        const err = await toLayerError(e)
        await _.swallow(() => Query({
            text: `UPDATE $T{tile_seeds} SET status = 'error', error_message = $1, tile_count = $2, cached_count = $3, skipped_count = $4, updated_at = clock_timestamp() WHERE id = $5`,
            values: [err.message, rendered, cached, skipped, seedId],
        }))
        throw err
    } finally {
        heartbeat.stop()
        if (snapshot) { await dropSnapshot(seedId, snapshot) }
        if (destination) { await ReleaseHeldTable("tile_seeds", seedId, layerId) }
    }
}

/** Creates the tile_seeds row (building). The INSERT uses GetClient() like pmtiles.ts (CreatePmtilesExport); gen_uid() does not depend on search_path. */
const insertSeedRow = async (p: {
    layerId: string | null; mapUid?: string; generation: number; paramHash: string; params: AnyObject; minZoom: number; maxZoom: number
    bbox: LonLatBoxes | null; total: number | null; auto: boolean; threads: number | null; destination: string | null; raster?: RasterVariant | null
}): Promise<{ id: string; job_uid: string }> => {
    const client = await GetClient()
    try {
        const row = await First<{ id: string; job_uid: string }>(
            `INSERT INTO $T{tile_seeds} (layer_id, generation, param_hash, params, min_zoom, max_zoom, bbox, total_estimate, status, auto, threads, destination, raster, map_uid)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'building', $9, $10, $11, $12, $13) RETURNING id, job_uid`,
            [p.layerId, p.generation, p.paramHash, _.isEmpty(p.params) ? null : p.params, p.minZoom, p.maxZoom,
                p.bbox ? p.bbox.flat() : null, p.total, p.auto, p.threads, p.destination, p.raster ?? null, p.mapUid ?? null],
            client,
        )
        if (!row) { throw new LayerError("system_error", 500, "failed to create tile_seeds row") }
        return row
    } finally {
        await _.swallow(() => client.end())
    }
}

/** Common validation of the body (zoom, mode, bbox, threads, destination, form). Invalid -> 422 (the destination name is 400). */
const parseSeedInput = (input: CreateTileSeedInput) => {
    // The destination is only a registered name (destination.ts). An unregistered name is 400, and download is 422.
    const destination = ResolveDestination(input.destination, "seed")
    const minZoom = input.min_zoom ?? 0
    const maxZoom = input.max_zoom
    if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) || minZoom < 0 || maxZoom! > 24 || minZoom > maxZoom!) {
        throw new LayerError("invalid_parameter", 422, "max_zoom is required and min_zoom/max_zoom must satisfy 0 <= min_zoom <= max_zoom <= 24")
    }
    const mode = input.mode ?? "sync"
    if (!["sync", "async"].includes(mode)) { throw new LayerError("invalid_parameter", 422, `mode must be "sync" or "async"`) }
    const bbox = parseBbox(input.bbox)
    const maxThreads = seedMaxThreads()
    if (!_.isNil(input.threads) && (!Number.isInteger(input.threads) || (input.threads as number) < 1 || (input.threads as number) > maxThreads)) {
        throw new LayerError("invalid_parameter", 422, `threads must be an integer 1-${maxThreads} (TILE_SEED_MAX_THREADS)`, { max_threads: maxThreads })
    }
    const threads = _.isNil(input.threads) ? null : input.threads as number
    const raster = ParseRasterVariant(input)
    if (raster && !RasterEnabled()) { throw new LayerError("raster_disabled", 501, "raster tiles are not enabled (RENDER_URL is not set)") }
    return { destination, minZoom, maxZoom: maxZoom!, mode, bbox, threads, raster }
}

/** Creates the row, then sync bakes in place and async enqueues */
const startSeed = async (
    owner: SeedOwner, seedRow: { id: string; job_uid: string }, mode: string, external: boolean, statusUrl: string, opts: TileSeedRunOptions,
): Promise<TileSeedResult> => {
    if (mode === "async") {
        const data: TileSeedJobData = { seed_id: seedRow.id, layer_id: owner.layerId ?? "", ...(owner.mapUid ? { map_uid: owner.mapUid } : {}) }
        await EnqueueTileSeed(data, { priority: external ? TILE_SEED_LOW_PRIORITY : undefined })
        return { mode: "async", layer_id: owner.layerId ?? undefined, map_uid: owner.mapUid ?? undefined, job_uid: seedRow.job_uid, status: "building", job_status_url: statusUrl }
    }
    opts.onStart?.(seedRow.job_uid)
    await runTileSeed(seedRow.id, owner, opts.onProgress)
    const row = await fetchSeedRow(seedRow.id)
    return { mode: "sync", row: row! }
}

/** `POST /layers/:id/seed` */
export const CreateTileSeed = async (layerId: string, input: CreateTileSeedInput, opts: TileSeedRunOptions = {}): Promise<TileSeedResult> => {
    const { destination, minZoom, maxZoom, mode, bbox, threads, raster } = parseSeedInput(input)
    const params = normalizeParams(input.params)

    // The layer must exist; get the current generation and param_hash (same as tile delivery; 404 if missing)
    const ctx = await ResolveRenderContext(layerId, params)
    // A raster needs a style (404 no_style otherwise). A role that strict mode does not allow to be served gets no result, same as delivery.
    if (raster) {
        AssertServableRole(ctx.source.pgRole)
        LayerRasterTarget(ctx)
    }
    // With bbox it is cheap, so reject here. A whole layer cannot be counted until its data extent is looked up, so runTileSeed does it.
    const total = bbox ? checkSeedSize(bbox, minZoom, maxZoom, !!destination, raster) : null

    const seedRow = await insertSeedRow({
        layerId, generation: ctx.generation, paramHash: ctx.paramHash, params, minZoom, maxZoom, bbox, total, auto: false, threads,
        destination: destination?.name ?? null, raster,
    })
    return startSeed({ layerId, mapUid: null }, seedRow, mode, !!destination, jobStatusUrl(layerId, seedRow.job_uid), opts)
}

/**
 * `POST /maps/:map_uid/seed`. Bakes a raster for a whole map (format is png or webp; defaults to png). There are no params (dynamic filters).
 * 404 if the map has no style (the api sends it when saving). If it contains layers of a role that strict mode does not allow to be served, no result, same as delivery.
 */
export const CreateMapSeed = async (mapUid: string, input: CreateTileSeedInput, opts: TileSeedRunOptions = {}): Promise<TileSeedResult> => {
    if (!_.isNil(input.params)) { throw new LayerError("invalid_parameter", 422, "params is not available for maps") }
    if (input.format === "pbf") { throw new LayerError("invalid_parameter", 422, "maps are seeded as raster tiles (format png or webp)") }
    const { destination, minZoom, maxZoom, mode, bbox, threads, raster } = parseSeedInput({ ...input, format: input.format ?? "png" })
    const map = await GetMapStyleByUid(mapUid)
    if (!map) { throw new LayerError("no_style", 404, `map "${mapUid}" has no style for raster tiles`) }
    await AssertMapServable(map.map_uid, map.layer_ids)
    const total = bbox ? checkSeedSize(bbox, minZoom, maxZoom, !!destination, raster) : null
    const seedRow = await insertSeedRow({
        layerId: null, mapUid: map.map_uid, generation: 0, paramHash: MapRasterTarget(map).paramHash, params: {}, minZoom, maxZoom, bbox, total, auto: false, threads,
        destination: destination?.name ?? null, raster,
    })
    return startSeed({ layerId: null, mapUid: map.map_uid }, seedRow, mode, !!destination, `${TenantUrlPrefix()}/maps/${map.map_uid}/jobs/${seedRow.job_uid}`, opts)
}

/** Body of the work called from the BullMQ worker (tile-seed queue) */
export const ProcessTileSeedJob = async (data: TileSeedJobData): Promise<void> => {
    await runTileSeed(data.seed_id, data.map_uid ? { layerId: null, mapUid: data.map_uid } : { layerId: data.layer_id, mapUid: null })
}

/** "Not for this layer" of map_configs.auto_seed_max_zoom (false in the API) */
export const AUTO_SEED_OFF = -1

/** Default zoom of automatic seed (TILE_AUTO_SEED_MAX_ZOOM; if missing or not an integer 0-24, off) */
const autoSeedDefaultMaxZoom = (): number | null => {
    const raw = process.env.TILE_AUTO_SEED_MAX_ZOOM
    if (_.isNil(raw) || raw.trim() === "") { return null }
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 0 || n > 24) {
        console.warn("[SEED]", `TILE_AUTO_SEED_MAX_ZOOM must be an integer 0-24 (got "${raw}"); auto seed is off`)
        return null
    }
    return n
}

/** From the layer's value (NULL = the env default; AUTO_SEED_OFF = off), decides the top zoom automatic seed bakes (null = off). Also used for auto_seed_effective_max_zoom of the layer row. */
export const ResolveAutoSeedMaxZoom = (layerValue: number | null): number | null =>
    layerValue === AUTO_SEED_OFF ? null : layerValue ?? autoSeedDefaultMaxZoom()

/**
 * Automatic seed of cache mode: right after the cache generation changes (after_build.ts; after COMMIT and PutLayerMeta), enqueues a job that bakes z0 to max_zoom of that generation
 * into LocalFS by the data extent. No params (the default param_hash).
 * - runTileSeed checks the count and capacity (TILE_SEED_MAX_TILES and 90% of LocalFS) after looking up the data extent, and if exceeded leaves an error row and bakes nothing
 *   (the rebuild still succeeds). Visible in the layer row (auto_seed of GET /layers) and in logs.
 * - Enqueued with a delay of LAYER_META_LOCAL_TTL_SECONDS (if started while another process still has the previous LayerMeta, the new generation would be mistaken for the previous one
 *   and end in seed_stale).
 * - If it is rebuilt again while waiting or baking, that seed stops with seed_stale and the new generation's automatic seed is queued behind it.
 */
export const ScheduleAutoSeed = async (layerId: string, meta: LayerMeta): Promise<void> => {
    await scheduleAutoSeeds(layerId, meta, { vector: true })
}

/**
 * Enqueues only the raster of automatic seed: when the layer's style or the form of the automatic seed raster changes (a settings-only PATCH in layer.ts).
 * A style change changes the raster cache key, so the MVT is not baked again.
 */
export const ScheduleAutoRasterSeed = async (layerId: string, meta: LayerMeta): Promise<void> => {
    await scheduleAutoSeeds(layerId, meta, { vector: false })
}

/**
 * Enqueues automatic seed (the MVT, plus a raster of that form if map_configs.auto_seed_raster is set). The raster has the same zoom and is queued behind the MVT (the worker reads the baked `.pbf`).
 * Nothing is enqueued (only logged) for a setup that cannot produce rasters (no RENDER_URL) or a layer without a style.
 */
const scheduleAutoSeeds = async (layerId: string, meta: LayerMeta, { vector }: { vector: boolean }): Promise<void> => {
    if (meta.effective_strategy !== "cache") { return }
    const config = await First<{ auto_seed_max_zoom: number | null; auto_seed_raster: RasterVariant | null; has_style: boolean }>(
        `SELECT auto_seed_max_zoom, auto_seed_raster, jsonb_typeof(style) = 'object' AS has_style FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`, layerId)
    if (!config) { return }
    const maxZoom = ResolveAutoSeedMaxZoom(config.auto_seed_max_zoom)
    if (maxZoom === null) { return }
    const raster = config.auto_seed_raster && RasterEnabled() && config.has_style ? config.auto_seed_raster : null
    if (config.auto_seed_raster && !raster) {
        console.warn("[SEED]", "auto seed of raster tiles skipped (RENDER_URL is not set or the layer has no style)", layerId)
    }
    for (const r of [...(vector ? [null] : []), ...(raster ? [raster] : [])]) {
        const seedRow = await insertSeedRow({
            layerId, generation: meta.matview_generation, paramHash: meta.param_hash, params: {}, minZoom: 0, maxZoom, bbox: null, total: null, auto: true, threads: null,
            destination: null, raster: r,
        })
        await EnqueueTileSeed({ seed_id: seedRow.id, layer_id: layerId }, { delayMs: LayerMetaLocalTtlSeconds() * 1000 })
    }
}

/** Validates map_configs.auto_seed_raster (invalid -> 422). null means no raster is baked. */
export const CheckAutoSeedRaster = (v: unknown): RasterVariant | null => {
    if (_.isNil(v)) { return null }
    if (!_.isPlainObject(v)) { throw new LayerError("invalid_parameter", 422, "auto_seed_raster must be { format, ratio?, colors? } or null") }
    const variant = ParseRasterVariant(v as AnyObject, "auto_seed_raster: ")
    if (!variant) { throw new LayerError("invalid_parameter", 422, "auto_seed_raster.format must be png or webp") }
    return variant
}
