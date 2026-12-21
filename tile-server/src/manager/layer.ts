import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import { AdvisoryLockArgs, Client, GetClient, GetSqlMode, Query, First, Rows, NormalizeSearchPath, RollbackAndRelease, IsDbSwitchedError, DbSwitchedSinceStart, pgClient } from "kazamap-shared/helpers/db"
import { ContentHash } from "./content_hash"
import { ParamsSchema } from "./params_schema"
import {
    CacheMode, CoverageSimplifyAvailable, EffectiveStrategy, LayerError, PgErrorCode, SimplifyMode, toLayerError,
    probeQuery, resolveEffectiveStrategy, swapCacheTable, dropLegacyTileView, CheckSridUniform, ProbeResult, UserSqlContext,
    DropCacheTables, countCacheTableRows, NewCacheTableName, ScheduleCacheTableDrops,
    withLayerSql, RequireRoleLogin, UsesRoleLogin, RoleRequired, RoleNotConfigured, IgnoresPgRole, CacheSchemaName, CacheTableRef, LockLayerBuild, PENDING_BUILD_DROP_SECONDS, ForgetPendingCacheTable, LAYER_ID_PATTERN
} from "./layer_sql"

export { LockLayerBuild }
import { IsCacheTableHeld, ReleaseHeldTable } from "./held_table"
import { PutLayerMeta, DeleteLayerMeta, BuildLayerMeta, LayerMeta, LayerMetaRevision, UniformSridOf } from "./layer_meta"
import { PurgeCachedLayer } from "./local_cache"
import { AUTO_SEED_OFF, CheckAutoSeedRaster, FindTileSeedJob, ResolveAutoSeedMaxZoom, ScheduleAutoRasterSeed, ScheduleAutoSeed } from "./seed"
import type { RasterVariant } from "./raster"
import { LAYER_VISIBILITIES, type LayerVisibility } from "kazamap-shared/types"
import { RebuildLayerMetaFromPg } from "./tile"
import { RunAfterLayerBuild } from "./after_build"
import { AutoPmtilesSetting, CheckAutoPmtiles, ScheduleAutoPmtilesExport, ScheduleAutoRasterPmtilesExport, ToAutoPmtiles } from "./pmtiles"
import { EnqueueLayerBuild, GetLayerBuildQueue, LayerBuildJobData, LayerBuildJobId } from "./queue"
import { TenantUrlPrefix } from "./servers"
import { PrefetchStyleAssets } from "./render_assets"

// Layer lifecycle in tile-server: create, rebuild (sync/async), settings-only PATCH, refresh, bump, delete, and the strict-mode startup rebuild.
// Tile delivery itself is in tile.ts; the SQL sandbox helpers are in layer_sql.ts.
export interface MapConfigInput {
    sql: string
    /** Tags (labels). Not included in the content-hash. */
    tags?: string[]
    values?: unknown[]
    geom_column?: string
    cache_mode?: CacheMode
    cache_ttl_seconds?: number | null
    params_schema?: ParamsSchema
    style?: unknown
    /**
     * search_path used to run the user's SQL (a list of schema names). null or omitted is the connection default.
     * The SQL runs with this list on every delivery and rebuild. Names starting with pg_ and more than 16 entries are 422 (NormalizeSearchPath).
     */
    search_path?: string[] | null
    /**
     * Automatic seed of cache mode: each time the generation changes, bakes z0 to this value into LocalFS by the data extent. null or omitted uses the env
     * TILE_AUTO_SEED_MAX_ZOOM (off if unset); false means off for this layer. Has no effect on direct layers.
     */
    auto_seed_max_zoom?: number | false | null
    /**
     * Form of the automatic seed raster (`{ format: png|webp, ratio?, colors? }`). Baked into LocalFS with the same zoom as automatic seed, when the generation changes
     * and when the style changes. null or omitted is MVT only. It is a drawing setting, so a PATCH with only this does not rebuild.
     */
    auto_seed_raster?: unknown
    /**
     * Automatic PMTiles re-export: each time the generation changes, writes z0 to max_zoom to destination (null is PMTILES_DIR).
     * If raster is set, a raster PMTiles too (when only the style changes, the raster only).
     * null or omitted is off (there is no env default). Has no effect on direct layers (CheckAutoPmtiles and ScheduleAutoPmtilesExport in pmtiles.ts).
     */
    auto_pmtiles?: AutoPmtilesSetting | null
    /**
     * How to simplify. "coverage" is for layers of tiled polygons: polygons touching the tile extent are simplified together with st_coveragesimplify,
     * which prevents gaps and overlaps on edges shared with neighbors (non-polygon rows use the default simplification; heavy at zoomed-out levels).
     * If the connected GEOS is older than 3.12 it falls back to the default and tells through simplify_effective of the row. null or omitted is the default (st_simplify with preserveCollapsed).
     * It is a drawing setting and does not change the contents (cache table), so a PATCH with only this (plus settings such as automatic seed) does not rebuild;
     * cache_buster is raised only when it changes (settings-only PATCH, updateLayerSettings). It enters the content-hash only when specified.
     */
    simplify?: SimplifyMode | null
    /**
     * Label points for polygons: with a column name, adds a point MVT layer `<layer_id>:label` to the tile (one ST_PointOnSurface of the simplified shape per polygon row,
     * only in the one tile that contains the point, and the only column it carries is this one). null or omitted does not build it. It is a drawing setting, so a PATCH
     * with only this does not rebuild; cache_buster is raised only when it changes (same as simplify). It enters the content-hash only when specified.
     */
    label_columns?: string[] | null
    /**
     * Columns put on tiles (an allow-list of column names): limits the attributes of tiles (vector, raster, PMTiles, seed) to these columns. null or omitted is all columns,
     * an empty array is no attributes (shapes only). The geometry column is included even if not listed. A name missing from the SQL result is 422 (checked against the result
     * columns on create, rebuild and settings-only PATCH). label_columns must be within this (422 otherwise). The filter columns of params_schema may be outside (values are not emitted).
     * It is a drawing setting, so a PATCH with only this does not rebuild; cache_buster is raised only when it changes (same as label_columns). It enters the content-hash only when specified.
     */
    columns?: string[] | null
}

export interface CreateLayerInput extends MapConfigInput {
    layer_id?: string
    mode?: "sync" | "async"
    pg_role?: string
    /**
     * Public or private delivery in strict mode. Omitted is private (the column default). Not part of the content-hash (the same content is reused;
     * when reused, the 409 keeps the current value). Changed only through PATCH visibility (SetLayerVisibility).
     */
    visibility?: LayerVisibility
    /**
     * If true, when pg_role cannot be run over a login connection, 403 role_not_configured (the api sends it in strict mode). Stops user code from getting back
     * to the tile-server's connection role in a setup where only tile-server is in simple mode.
     */
    role_login?: boolean
}

export interface UpdateLayerInput extends Partial<MapConfigInput> {
    mode?: "sync" | "async"
    pg_role?: string
    /** Same as CreateLayerInput.role_login */
    role_login?: boolean
    /**
     * If true, also raises cache_buster in the same update (to make old `?v=` URLs stale).
     * Calling refresh (bump_cache_buster) after a PATCH would make a cache layer rebuild twice.
     */
    bump_cache_buster?: boolean
}

export interface LayerRow {
    layer_id: string
    cache_mode: CacheMode
    effective_strategy: EffectiveStrategy | null
    cache_ttl_seconds: number | null
    cache_buster: string
    status: string | null
    /** A generation is being built or rebuilt (cache's async create or refresh; if status is active, the previous generation is served until done) */
    building: boolean
    row_count_estimate: number | null
    geom_column: string | null
    srid: number | null
    tile_url_template: string
    tags: string[]
    /** MapConfigInput.auto_seed_max_zoom (null is the env default) */
    auto_seed_max_zoom: number | false | null
    /** auto_seed_max_zoom resolved down to the env default (null = off). direct generations are not baked (see effective_strategy). */
    auto_seed_effective_max_zoom: number | null
    /** MapConfigInput.simplify (null is the default) */
    simplify: SimplifyMode | null
    /** The simplification actually used. Even if "coverage" is requested, "default" when the connected GEOS is older than 3.12 (it falls back; logged once). */
    simplify_effective: SimplifyMode | "default"
    /** MapConfigInput.label_columns (null builds no point layer) */
    label_columns: string[] | null
    /** MapConfigInput.columns (null is all columns) */
    columns: string[] | null
    /** The last automatic seed enqueued (MVT; null if none). When it was not baked because of the limit, status: error and error_message */
    auto_seed: { job_uid: string; status: string; max_zoom: number; error_message: string | null; built_at: string | null; created_at: string } | null
    /** MapConfigInput.auto_seed_raster (null is MVT only) */
    auto_seed_raster: RasterVariant | null
    /** The last automatic seed raster enqueued (null if none; the form is raster) */
    auto_raster_seed: { job_uid: string; status: string; max_zoom: number; raster: RasterVariant; error_message: string | null; built_at: string | null; created_at: string } | null
    /** MapConfigInput.auto_pmtiles (null is off) */
    auto_pmtiles: AutoPmtilesSetting | null
    /** The last automatic export enqueued (null if none). When it was not written because of the limit, status: error and error_message */
    auto_pmtiles_last: AutoPmtilesRun | null
    /** The last automatic export finished (null if none). tile_url is /pmtiles/:layer_id/latest.pmtiles by default; for s3 and dir, the URL of latest.pmtiles if there is a base_url. */
    auto_pmtiles_latest: AutoPmtilesRun | null
    /** The last raster automatic export enqueued (null if none; separate from auto_pmtiles_last of MVT) */
    auto_raster_pmtiles_last: AutoPmtilesRun | null
    /** The last raster automatic export finished (null if none). tile_url is /pmtiles/:layer_id/latest{@2x}{-c64}.{format}.pmtiles by default. */
    auto_raster_pmtiles_latest: AutoPmtilesRun | null
    /**
     * Time of the last failure of an async rebuild (null once it succeeds). If status is active, the previous generation is still being served
     * (a layer that cannot be rebuilt after its privilege was removed or after switching to strict mode is shown instead of being stopped).
     */
    last_build_failed_at: string | null
    /** Whether pg_role is set (the name is not returned; the api uses it to resend the role to layers of an older version) */
    pg_role_set: boolean
    /**
     * Only when asked with GET /layers?ids=...&pg_role=<name>: whether the recorded pg_role equals that name (the name is not returned; the api uses it to grant
     * permission for automatic layers to a user whose own role is the layer's role). The field is absent if not asked.
     */
    pg_role_matches?: boolean
    /** Public or private delivery in strict mode */
    visibility: LayerVisibility
    /**
     * pg_role is recorded but not used (role_mode: ignore in db.yaml). The received pg_role is only recorded and not used when running, so this is returned so that
     * the silent discard is visible. It is still recorded because with null the api (simple mode) would resend it on every startup and trigger a rebuild (tile_role_resend.ts).
     */
    pg_role_ignored: boolean
    /**
     * In strict mode there is no role, so it cannot be served (tiles and rebuilds are 403 role_required; a self layer made earlier by someone without pg_role).
     * The api shows "choose the role again and save" in the layer list.
     */
    role_required: boolean
    /** In strict mode there is no login connection for pg_role, so it cannot be served (403 role_not_configured). The api uses it as a flag for layers whose role was not recorded. */
    role_not_configured: boolean
    created_at: string
    updated_at: string
}

export interface AutoPmtilesRun {
    job_uid: string
    status: string
    generation: number
    max_zoom: number
    destination: string | null
    location: string | null
    tile_url: string | null
    tile_count: number | null
    /** Raster form (null for MVT) */
    raster: RasterVariant | null
    error_message: string | null
    built_at: string | null
    created_at: string
}

export type LayerResult =
    | { mode: "sync"; row: LayerRow }
    | { mode: "async"; layer_id: string; job_uid: string; status: "building"; job_status_url: string }

// For tenant (servers.yaml) requests, prefix `/v1/<tenant>` (the default tenant keeps the v0 URL as is)
const tileUrlTemplate = (layerId: string): string => `${TenantUrlPrefix()}/tiles/${layerId}/{z}/{x}/{y}.pbf`
const jobStatusUrl = (layerId: string, jobUid: string): string => `${TenantUrlPrefix()}/layers/${layerId}/jobs/${jobUid}`

// Limit on tags (so a huge input does not bloat map_configs)
const TAGS_MAX = 16
const TAG_MAX_LENGTH = 64

/** Validates tags: an array of strings (empty, too long or too many are 422). Duplicates are removed. */
const normalizeTags = (tags: unknown): string[] => {
    if (_.isNil(tags)) { return [] }
    if (!Array.isArray(tags) || tags.length > TAGS_MAX
        || !tags.every(t => typeof t === "string" && t.length > 0 && t.length <= TAG_MAX_LENGTH)) {
        throw new LayerError("invalid_parameter", 422, `tags must be an array of 1-${TAG_MAX_LENGTH} character strings (max ${TAGS_MAX})`)
    }
    return _.uniq(tags as string[])
}

// Defined in layer_sql.ts (also read by map_style.ts, so that it need not import layer.ts; avoids a circular import)
export { LAYER_ID_PATTERN }

/** Validates an explicitly given layer_id (invalid -> 422) */
const checkLayerId = (layerId: unknown): void => {
    if (typeof layerId !== "string" || !LAYER_ID_PATTERN.test(layerId)) {
        throw new LayerError("invalid_parameter", 422, "layer_id must be 1-40 characters of A-Z, a-z, 0-9, _ and -")
    }
}

// Names tile-server uses for something else in the tile URL query (v: switches the cache headers).
// If used as a params_schema key, `?v=` would act as a filter value.
const RESERVED_QUERY_KEYS = ["v"]

/** Validates params_schema keys (reserved names are 422) */
const checkParamsSchemaKeys = (paramsSchema: ParamsSchema | undefined): void => {
    const reserved = Object.keys(paramsSchema ?? {}).filter(key => RESERVED_QUERY_KEYS.includes(key))
    if (!_.isEmpty(reserved)) {
        throw new LayerError("invalid_parameter", 422, `params_schema keys must not be reserved names: ${reserved.join(", ")}`)
    }
}

/** Validates auto_seed_max_zoom (invalid -> 422). Returns the value to store (null = env default; AUTO_SEED_OFF = off). */
const checkAutoSeedMaxZoom = (v: unknown): number | null => {
    if (_.isNil(v)) { return null }
    if (v === false) { return AUTO_SEED_OFF }
    if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 24) {
        throw new LayerError("invalid_parameter", 422, "auto_seed_max_zoom must be an integer 0-24, false (off) or null (TILE_AUTO_SEED_MAX_ZOOM)")
    }
    return v as number
}

/** Converts the stored auto_seed_max_zoom to the API form (AUTO_SEED_OFF becomes false) */
const toAutoSeedMaxZoom = (v: number | null | undefined): number | false | null => v === AUTO_SEED_OFF ? false : v ?? null

/** Validates search_path (invalid -> 422). null or omitted is null (the connection default). */
const checkSearchPath = (v: unknown): string[] | null => {
    const searchPath = NormalizeSearchPath(v)
    if (searchPath === undefined) {
        throw new LayerError("invalid_parameter", 422, "search_path must be an array of up to 16 schema names (1-63 bytes, not starting with pg_)")
    }
    return searchPath
}

const SIMPLIFY_MODES: SimplifyMode[] = ["coverage"]
/** Validates simplify (invalid -> 422). null or omitted is null (the default). */
const checkSimplify = (v: unknown): SimplifyMode | null => {
    if (_.isNil(v)) { return null }
    if (!SIMPLIFY_MODES.includes(v as SimplifyMode)) {
        throw new LayerError("invalid_parameter", 422, `simplify must be ${SIMPLIFY_MODES.map(m => `"${m}"`).join(" or ")} or null`)
    }
    return v as SimplifyMode
}

/** Limit on the number of label point columns (columns used by the text of one style; more than that is a mistake) */
const LABEL_COLUMNS_MAX = 64

/** Validates label_columns (invalid -> 422). null, omitted or empty is null (not built). Sorted and deduplicated (the same set of columns gives the same value). */
const checkLabelColumns = (v: unknown): string[] | null => {
    if (_.isNil(v)) { return null }
    if (!Array.isArray(v) || v.length > LABEL_COLUMNS_MAX || !v.every(c => typeof c === "string" && c.length > 0 && c.length <= 63)) {
        throw new LayerError("invalid_parameter", 422, `label_columns must be an array of up to ${LABEL_COLUMNS_MAX} column names or null`)
    }
    return v.length === 0 ? null : [...new Set(v as string[])].sort()
}

/** Limit on the number of columns on tiles (the column limit of one PostgreSQL table) */
const COLUMNS_MAX = 1600

/** Validates columns (invalid -> 422). null or omitted is null (all columns). An empty array stays empty (no attributes). Sorted and deduplicated (the same set of columns gives the same value). */
const checkColumns = (v: unknown): string[] | null => {
    if (_.isNil(v)) { return null }
    if (!Array.isArray(v) || v.length > COLUMNS_MAX || !v.every(c => typeof c === "string" && c.length > 0 && c.length <= 63)) {
        throw new LayerError("invalid_parameter", 422, `columns must be an array of up to ${COLUMNS_MAX} column names or null`)
    }
    return [...new Set(v as string[])].sort()
}

/**
 * Checks columns and label_columns against the columns of the SQL result (columns of probe). A name in columns that is not in the result is 422 (it is not silently dropped).
 * label_columns must be within columns (label points emit column values; if columns is null it means all columns, so no check).
 */
const assertTileColumns = (columns: string[] | null, labelColumns: string[] | null, resultColumns: string[] | null): void => {
    if (!columns) { return }
    if (resultColumns) {
        const unknown = columns.filter(c => !resultColumns.includes(c))
        if (!_.isEmpty(unknown)) {
            throw new LayerError("invalid_parameter", 422, `columns not found in query result: ${unknown.join(", ")}`)
        }
    }
    const outside = (labelColumns ?? []).filter(c => !columns.includes(c))
    if (!_.isEmpty(outside)) {
        throw new LayerError("invalid_parameter", 422, `label_columns must be in columns: ${outside.join(", ")}`)
    }
}

/** Validates style (the MapLibre style that draws rasters). null or omitted is null. Only the shape is checked; the contents are left to the worker (MapLibre Native) (invalid -> 422). */
const checkStyle = (v: unknown): AnyObject | null => {
    if (_.isNil(v)) { return null }
    if (!_.isPlainObject(v) || !_.isPlainObject((v as AnyObject).sources) || !Array.isArray((v as AnyObject).layers)) {
        throw new LayerError("invalid_parameter", 422, "style must be a MapLibre style object (with sources and layers) or null")
    }
    return v as AnyObject
}

// search_path, auto_seed_max_zoom, auto_pmtiles and simplify are added only when specified (so the same input as before gives the same layer_id)
const contentHashLayerId = (input: MapConfigInput, searchPath: string[] | null): string =>
    ContentHash({
        sql: input.sql,
        values: input.values ?? [],
        geom_column: input.geom_column ?? null,
        cache_mode: input.cache_mode ?? "auto",
        cache_ttl_seconds: input.cache_ttl_seconds ?? null,
        params_schema: input.params_schema ?? {},
        ...(searchPath ? { search_path: searchPath } : {}),
        ...(_.isNil(input.auto_seed_max_zoom) ? {} : { auto_seed_max_zoom: input.auto_seed_max_zoom }),
        ...(_.isNil(input.auto_seed_raster) ? {} : { auto_seed_raster: CheckAutoSeedRaster(input.auto_seed_raster) }),
        ...(_.isNil(input.auto_pmtiles) ? {} : { auto_pmtiles: input.auto_pmtiles }),
        ...(_.isNil(input.simplify) ? {} : { simplify: input.simplify }),
        ...(_.isNil(input.label_columns) ? {} : { label_columns: checkLabelColumns(input.label_columns) }),
        ...(_.isNil(input.columns) ? {} : { columns: checkColumns(input.columns) }),
    })

const AUTO_PMTILES_RUN = `jsonb_build_object('job_uid', e.job_uid, 'status', e.status, 'generation', e.generation, 'max_zoom', e.max_zoom,
    'destination', e.destination, 'location', e.location, 'tile_url', e.tile_url, 'tile_count', e.tile_count, 'raster', e.raster, 'error_message', e.error_message,
    'built_at', e.built_at, 'created_at', e.created_at)`


const LAYER_ROWS_SQL = `
    SELECT mc.layer_id, mc.cache_mode, mc.cache_ttl_seconds, mc.cache_buster, mc.geom_column, mc.srid, mc.tags, mc.simplify, mc.label_columns, mc.columns,
           mc.created_at, mc.updated_at, mc.auto_seed_max_zoom, mc.auto_seed_raster, mc.auto_pmtiles_max_zoom, mc.auto_pmtiles_destination,
           mc.auto_pmtiles_raster, mc.last_build_failed_at, mc.pg_role IS NOT NULL AS pg_role_set, mc.pg_role, mc.visibility,
           (SELECT jsonb_build_object('job_uid', s.job_uid, 'status', s.status, 'max_zoom', s.max_zoom, 'error_message', s.error_message,
                                      'built_at', s.built_at, 'created_at', s.created_at)
            FROM $T{tile_seeds} s WHERE s.layer_id = mc.layer_id AND s.auto AND s.raster IS NULL ORDER BY s.id DESC LIMIT 1) AS auto_seed,
           (SELECT jsonb_build_object('job_uid', s.job_uid, 'status', s.status, 'max_zoom', s.max_zoom, 'raster', s.raster, 'error_message', s.error_message,
                                      'built_at', s.built_at, 'created_at', s.created_at)
            FROM $T{tile_seeds} s WHERE s.layer_id = mc.layer_id AND s.auto AND s.raster IS NOT NULL ORDER BY s.id DESC LIMIT 1) AS auto_raster_seed,
           (SELECT ${AUTO_PMTILES_RUN} FROM $T{pmtiles_exports} e WHERE e.layer_id = mc.layer_id AND e.auto AND e.raster IS NULL ORDER BY e.id DESC LIMIT 1) AS auto_pmtiles_last,
           (SELECT ${AUTO_PMTILES_RUN} FROM $T{pmtiles_exports} e WHERE e.layer_id = mc.layer_id AND e.auto AND e.raster IS NULL AND e.status = 'active'
            ORDER BY e.id DESC LIMIT 1) AS auto_pmtiles_latest,
           (SELECT ${AUTO_PMTILES_RUN} FROM $T{pmtiles_exports} e WHERE e.layer_id = mc.layer_id AND e.auto AND e.raster IS NOT NULL ORDER BY e.id DESC LIMIT 1) AS auto_raster_pmtiles_last,
           (SELECT ${AUTO_PMTILES_RUN} FROM $T{pmtiles_exports} e WHERE e.layer_id = mc.layer_id AND e.auto AND e.raster IS NOT NULL AND e.status = 'active'
            ORDER BY e.id DESC LIMIT 1) AS auto_raster_pmtiles_latest,
           mq.effective_strategy, mq.status, mq.row_count_estimate,
           EXISTS (SELECT 1 FROM $T{materialized_queries} b WHERE b.layer_id = mc.layer_id AND b.status = 'building') AS building
    FROM $T{map_configs} mc
    LEFT JOIN $T{materialized_queries} mq ON mq.layer_id = mc.layer_id AND mq.status = 'active'
    WHERE mc.layer_id = ANY($1::text[]) AND mc.deleted_at IS NULL
`

/**
 * coverageAvailable: whether simplify: "coverage" works on the connected GEOS (CoverageSimplifyAvailable; read once per list).
 * pgRole: the role name that was asked about (adds pg_role_matches; not added if undefined)
 */
const toLayerRow = (row: AnyObject, coverageAvailable: boolean, pgRole?: string): LayerRow => ({
    layer_id: row.layer_id,
    cache_mode: row.cache_mode,
    effective_strategy: row.effective_strategy,
    cache_ttl_seconds: row.cache_ttl_seconds,
    cache_buster: row.cache_buster,
    status: row.status,
    building: row.building === true,
    row_count_estimate: _.isNil(row.row_count_estimate) ? null : Number(row.row_count_estimate),
    geom_column: row.geom_column,
    srid: row.srid,
    tile_url_template: tileUrlTemplate(row.layer_id),
    tags: row.tags ?? [],
    auto_seed_max_zoom: toAutoSeedMaxZoom(row.auto_seed_max_zoom),
    auto_seed_effective_max_zoom: ResolveAutoSeedMaxZoom(row.auto_seed_max_zoom ?? null),
    simplify: row.simplify ?? null,
    simplify_effective: row.simplify === "coverage" && coverageAvailable ? "coverage" : "default",
    label_columns: row.label_columns ?? null,
    columns: row.columns ?? null,
    auto_seed: row.auto_seed ?? null,
    auto_seed_raster: row.auto_seed_raster ?? null,
    auto_raster_seed: row.auto_raster_seed ?? null,
    auto_pmtiles: ToAutoPmtiles(row.auto_pmtiles_max_zoom, row.auto_pmtiles_destination, row.auto_pmtiles_raster),
    auto_pmtiles_last: row.auto_pmtiles_last ?? null,
    auto_pmtiles_latest: row.auto_pmtiles_latest ?? null,
    auto_raster_pmtiles_last: row.auto_raster_pmtiles_last ?? null,
    auto_raster_pmtiles_latest: row.auto_raster_pmtiles_latest ?? null,
    last_build_failed_at: row.last_build_failed_at ? new Date(row.last_build_failed_at).toISOString() : null,
    pg_role_set: row.pg_role_set === true,
    ...(_.isUndefined(pgRole) ? {} : { pg_role_matches: !!row.pg_role && row.pg_role === pgRole }),
    visibility: row.visibility,
    pg_role_ignored: row.pg_role_set === true && IgnoresPgRole(),
    role_required: RoleRequired(row.pg_role),
    role_not_configured: RoleNotConfigured(row.pg_role),
    created_at: row.created_at,
    updated_at: row.updated_at,
})

const fetchLayerRow = async (layerId: string): Promise<LayerRow | null> => {
    const row = await First<AnyObject>(LAYER_ROWS_SQL, [[layerId]])
    return row ? toLayerRow(row, await CoverageSimplifyAvailable()) : null
}

/** Number of layers that `GET /layers?ids=` can read at once */
const GET_LAYERS_MAX = 200

/**
 * `GET /layers?ids=a,b,...`: reads layer rows (the same shape as the response of POST /layers) in bulk. Missing or logically deleted ids are not returned (order is not guaranteed).
 * The api needs it to know the cache_buster of tile URLs (`?v=`); POST /layers/bump after an import does not go through the api, so the api does not remember it.
 */
export const GetLayers = async (ids: unknown, pgRole?: unknown): Promise<LayerRow[]> => {
    const list = _.uniq(String(ids ?? "").split(",").map(s => s.trim()).filter(Boolean))
    if (_.isEmpty(list) || list.length > GET_LAYERS_MAX) {
        throw new LayerError("invalid_parameter", 422, `ids must be 1-${GET_LAYERS_MAX} comma separated layer ids`)
    }
    if (!_.isUndefined(pgRole) && (typeof pgRole !== "string" || !pgRole)) { throw new LayerError("invalid_parameter", 422, "pg_role must be a role name") }
    const coverageAvailable = await CoverageSimplifyAvailable()
    return ((await Rows<AnyObject>(LAYER_ROWS_SQL, [list])) ?? []).map(r => toLayerRow(r, coverageAvailable, pgRole as string | undefined))
}

/**
 * SECURITY (visibility): changes public or private delivery in strict mode (visibility of PATCH /layers/:id). Does not rebuild or raise cache_buster
 * (the tile contents are the same; after public -> private, what was served without `?t=` stays in CDNs and browsers for max-age). Deletes the Redis meta
 * when it changes (the gate looks at visibility in the meta, so without deleting it the old value keeps being served). The visibility of map images (MapVisibility in raster.ts) is re-read every 10 seconds.
 */
export const SetLayerVisibility = async (layerId: string, visibility: unknown): Promise<void> => {
    if (!LAYER_VISIBILITIES.includes(visibility as LayerVisibility)) {
        throw new LayerError("invalid_parameter", 422, `visibility must be one of ${LAYER_VISIBILITIES.join(", ")}`)
    }
    const r = await First<{ changed: boolean }>(
        `UPDATE $T{map_configs} mc SET visibility = $2, updated_at = clock_timestamp()
         FROM (SELECT layer_id, visibility AS prev FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL FOR UPDATE) p
         WHERE mc.layer_id = p.layer_id
         RETURNING p.prev IS DISTINCT FROM $2 AS changed`,
        [layerId, visibility],
    )
    if (!r) { throw new LayerError("not_found", 404) }
    if (r.changed) { await _.swallow(() => DeleteLayerMeta(layerId)) }
}

/** The row after SetLayerVisibility (the response of PATCH) */
export const FetchLayerRow = async (layerId: string): Promise<LayerRow> => {
    const row = await fetchLayerRow(layerId)
    if (!row) { throw new LayerError("not_found", 404) }
    return row
}

interface FinalizeLayerBuildParams {
    layerId: string
    materializedQueryId: string
    generation: number
    sql: string
    values: unknown[]
    effectiveStrategy: EffectiveStrategy
    geomColumn: string
    /** `direct` does not build a cache table and cannot COUNT, so the EXPLAIN estimate at probe time is used */
    rowEstimateHint: number | null
    /** Role that builds the cache table (withLayerRole). The same value as map_configs.pg_role. The connection role if none. */
    pgRole?: string | null
    /** search_path used to run the user's SQL (the same value as map_configs.search_path). The connection default if none. */
    searchPath?: string[] | null
    /** Names of the result columns (when probeQuery was run in the same transaction; so that creating the cache table does not run it again) */
    columns?: string[]
    /**
     * Raises cache_buster in the same transaction in which the rebuild finished (bump_cache_buster of refresh). If raised when the async rebuild job is enqueued,
     * until it finishes the old generation's tiles would be returned as immutable under the new ?v= URL and stay in browsers.
     */
    bumpCacheBuster?: boolean
}


/** Result of finalizeLayerBuild. metaRevision is the delete marker of the meta read right after the build lock (commitLayerBuild passes it to PutLayerMeta). */
interface BuiltLayer {
    rowCountEstimate: number | null
    meta: LayerMeta
    metaRevision: string | null
}

/**
 * Shared body of "probe -> create the cache table -> atomic swap -> update materialized_queries -> update Redis" as one function.
 * The sync path awaits it in place, and the async path calls it from the BullMQ Worker (`ProcessLayerBuildJob`), which avoids a duplicate implementation.
 * The caller writes the returned meta with PutLayerMeta after COMMIT (writing before COMMIT would make tiles read the name of a cache table that
 * is not visible yet; cache table names are random per generation).
 */
const finalizeLayerBuild = async (client: pgClient, params: FinalizeLayerBuildParams): Promise<BuiltLayer> => {
    let rowCountEstimate: number | null = null
    let cacheTableName: string | null = null

    // Rebuilds of the same layer run one at a time (waits until done; released at the end of the transaction). For an async rebuild the refresh lock is released when the job is enqueued,
    // so refresh, /layers/bump and PATCH during a rebuild enqueue one more job (not if a job is already waiting; findWaitingBuild in RefreshLayer).
    // Running side by side would make DROPs of the previous generation's table collide. It is not rejected with 409 so that a rebuild after an import is not lost
    // (data that changed during the rebuild is read by the later job, which reads it when it runs the SQL of map_configs).
    await LockLayerBuild(client, params.layerId)
    // Read the meta's delete marker right after the lock. If the meta was deleted after this by a delete or bump, it is not written after COMMIT (commitLayerBuild).
    const metaRevision = await LayerMetaRevision(params.layerId)
    // After the lock, check that the row of the generation to build is still building. Do not build if the layer was deleted while waiting (PurgeLayerObjects removed the row),
    // GC marked it error as a lost job, or a job of the previous DB arrived after a DB switch (the id points to a different layer's row in the new DB).
    const target = await First<{ found: number }>(
        `SELECT 1 AS found FROM $T{materialized_queries} WHERE id = $1 AND layer_id = $2 AND generation = $3 AND status = 'building' FOR UPDATE`,
        [params.materializedQueryId, params.layerId, params.generation], client,
    )
    if (!target) { throw new LayerError("build_superseded", 409, `layer "${params.layerId}" generation ${params.generation} is no longer being built`) }

    // The previous generation's cache table (read after the lock, so a new table of a rebuild that finished earlier is picked up)
    const previous = await First<{ cache_table_name: string | null; cache_table_schema: string | null }>(
        `SELECT cache_table_name, cache_table_schema FROM $T{materialized_queries} WHERE layer_id = $1 AND status = 'active' AND id <> $2`,
        [params.layerId, params.materializedQueryId], client,
    )

    // Drop an older version's VIEW if it remains (no-op if none; existence is checked with the connection role and dropped with the owner role)
    await dropLegacyTileView(client, params.layerId)
    // In strict mode the cache table is built over the login connection; in simple mode with a render user, over that connection, and COMMITted. It is recorded in this transaction (withLayerSql).
    // direct builds nothing (the SQL runs as a subquery when building tiles), so it does not borrow a connection
    // (it used to borrow a login connection for an empty BEGIN and COMMIT, and also removed the caller's idle limit).
    // Whether it was built over another connection and COMMITted, and whether that was the login connection (withLayerSql passes them to fn; they are not looked up again from settings).
    let builtSeparately = false
    // direct builds nothing, so the settings stay as at recording time (tiles read them over the connection at the time they are built)
    let builtWithLogin = UsesRoleLogin(params.pgRole)
    if (params.effectiveStrategy !== "cache") {
        rowCountEstimate = params.rowEstimateHint
    } else {
        await withLayerSql(client, { pgRole: params.pgRole ?? null, searchPath: params.searchPath ?? null }, async (c, via, materialize) => {
            // It is built over another connection (login or render connection) and COMMITted before recording, so a crash in between would leave a table nobody can delete. So its name is
            // first recorded as scheduled for deletion (in a separate transaction), and recordLayerBuild clears it once recorded.
            // The grace is 1 day (if a rebuild takes longer, GC during the build sees it as an invisible table and only clears the record).
            builtSeparately = via !== "meta"
            builtWithLogin = via === "login"
            const name = builtSeparately ? NewCacheTableName() : undefined
            if (name) { await ScheduleCacheTableDrops(undefined, [{ schema: CacheSchemaName(), name }], PENDING_BUILD_DROP_SECONDS) }
            cacheTableName = await swapCacheTable(c, params.layerId, params.sql, params.values, params.geomColumn, params.columns, name, materialize)
            rowCountEstimate = await countCacheTableRows(c, { schema: CacheSchemaName(), name: cacheTableName })
        }, { persist: true })
    }
    // A cache table COMMITted over another connection stays unrecorded if a later step fails (the name is random, so nobody can delete it), so delete it
    const orphan = builtSeparately ? cacheTableName : null
    try {
        return { ...await recordLayerBuild(client, params, previous, cacheTableName, rowCountEstimate, builtWithLogin), metaRevision }
    } catch (e) {
        if (orphan) { await dropOrphanCacheTable({ schema: CacheSchemaName(), name: orphan }) }
        throw e
    }
}

/** Deletes a cache table COMMITted over another connection (strict-mode login connection, or render connection) when it could not be recorded (separate transaction; failure is only a warning) */
const dropOrphanCacheTable = async (table: CacheTableRef): Promise<void> => {
    // Borrowing the connection is inside try too (if it could not be borrowed, throwing from inside catch replaced the rebuild's original error)
    let client: Awaited<ReturnType<typeof GetClient>> | undefined
    try {
        client = await GetClient(undefined, true)
        await DropCacheTables(client, [table])
        await client.query("COMMIT")
    } catch (e) {
        console.warn("[LAYER]", "failed to drop an unrecorded cache table", table.name, (e as Error)?.message)
    } finally {
        await _.swallow(async () => { await client?.end() })
    }
}

/** Continuation of finalizeLayerBuild: deletes the previous generation, updates materialized_queries and map_configs, and builds the meta (in the caller's transaction) */
const recordLayerBuild = async (
    client: pgClient, params: FinalizeLayerBuildParams, previous: { cache_table_name: string | null; cache_table_schema: string | null } | null,
    cacheTableName: string | null, rowCountEstimate: number | null, builtWithLogin: boolean,
): Promise<{ rowCountEstimate: number | null; meta: LayerMeta }> => {
    // Drop the previous generation's table (also when changing from cache to direct) with the owner role (even if pg_role changes by PATCH, it is the previous role's property).
    // While a seed to an external destination or a PMTiles export is reading it (held_table; held_table.ts records it inside the lock of the same build), keep it.
    // A kept table is deleted when that job finishes (ReleaseHeldTable), by GC, or when the layer is deleted.
    const held = previous?.cache_table_name
        ? await IsCacheTableHeld(client, params.layerId, { schema: previous.cache_table_schema, name: previous.cache_table_name })
        : false
    // SECURITY (deferred drop): the previous generation is not dropped on the spot; GC drops it after a grace. If another pg_role that can CREATE in the dedicated schema
    // re-took the dropped name, a tile still reading with an old LayerMeta (another process's LAYER_META_LOCAL_TTL_SECONDS, or one that could not be written back to Redis) would not get 42P01
    // and would read the re-taken table. The grace (CacheDropGraceSeconds) is longer than the meta expiry. When changing: do not drop in place.
    if (!held) {
        await ScheduleCacheTableDrops(client, [previous?.cache_table_name ? { schema: previous.cache_table_schema, name: previous.cache_table_name } : null])
    }
    // Clear the name recorded before building over another connection (finalizeLayerBuild). It is in the same transaction as the recording, so if recording fails, what remains is deleted by GC
    if (cacheTableName) { await ForgetPendingCacheTable(client, { schema: CacheSchemaName(), name: cacheTableName }) }

    await Query({
        text: `UPDATE $T{materialized_queries} SET status = 'stale', updated_at = clock_timestamp()
               WHERE layer_id = $1 AND status = 'active' AND id <> $2`,
        values: [params.layerId, params.materializedQueryId],
    }, client)

    if (params.bumpCacheBuster) {
        await Query({
            text: `UPDATE $T{map_configs} SET cache_buster = (cache_buster::int + 1)::text, updated_at = clock_timestamp() WHERE layer_id = $1`,
            values: [params.layerId],
        }, client)
    }
    // The rebuild succeeded, so clear the "still the previous generation" display
    await Query({
        text: `UPDATE $T{map_configs} SET last_build_failed_at = NULL WHERE layer_id = $1 AND last_build_failed_at IS NOT NULL`,
        values: [params.layerId],
    }, client)

    const mapConfig = await First<{
        epoch: string; cache_buster: string; params_schema: unknown; style: unknown; cache_ttl_seconds: number | null; simplify: SimplifyMode | null; label_columns: string[] | null
        columns: string[] | null; visibility: LayerVisibility; srid: number | null; srid_uniform: boolean | null
    }>(
        `SELECT epoch, cache_buster, params_schema, style, cache_ttl_seconds, simplify, label_columns, columns, visibility, srid, srid_uniform
         FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`,
        params.layerId, client,
    )
    if (!mapConfig) { throw new LayerError("not_found", 404, `layer "${params.layerId}" not found`) }

    // `direct` has no concept of refresh itself (the Refresh policy), so next_refresh_at is not set.
    // ttl-refresh-scan picks up only the cache strategy with cache_ttl_seconds set.
    const nextRefreshAt = params.effectiveStrategy === "cache" && !_.isNil(mapConfig.cache_ttl_seconds)
        ? new Date(Date.now() + mapConfig.cache_ttl_seconds * 1000)
        : null

    // Throw unless exactly one row (committing with no row would leave a cache table recorded nowhere, with only the meta being served)
    const activated = await Query<{ id: string }>({
        text: `UPDATE $T{materialized_queries}
               SET status = 'active', cache_table_name = $1, row_count_estimate = $2, built_at = clock_timestamp(), error_message = NULL,
                   next_refresh_at = $3, updated_at = clock_timestamp(), cache_table_schema = $5, built_with_login = $6
               WHERE id = $4 AND layer_id = $7 AND status = 'building' RETURNING id`,
        values: [
            cacheTableName, rowCountEstimate, nextRefreshAt, params.materializedQueryId, cacheTableName ? CacheSchemaName() : null,
            // Whether it was built over the login connection (a startup after switching to strict mode rebuilds generations that were not). For cache this is decided by the connection actually used
            // (finalizeLayerBuild; if db.yaml's sql_mode changed and was re-read while building, a generation built in simple mode got the flag).
            builtWithLogin,
            params.layerId,
        ],
    }, client)
    if (_.isEmpty(activated)) { throw new LayerError("build_superseded", 409, `layer "${params.layerId}" generation ${params.generation} is no longer being built`) }

    const meta = BuildLayerMeta({
        epoch: mapConfig.epoch,
        cache_buster: mapConfig.cache_buster,
        generation: params.generation,
        effective_strategy: params.effectiveStrategy,
        cache_table: cacheTableName,
        cache_schema: cacheTableName ? CacheSchemaName() : null,
        pg_role: params.pgRole ?? null,
        search_path: params.searchPath ?? null,
        visibility: mapConfig.visibility,
        mapconfig: {
            sql: params.sql, values: params.values, geom_column: params.geomColumn,
            params_schema: mapConfig.params_schema ?? {}, style: mapConfig.style ?? null, simplify: mapConfig.simplify ?? null,
            label_columns: mapConfig.label_columns ?? null,
            columns: mapConfig.columns ?? null,
            uniform_srid: UniformSridOf(mapConfig),
        },
        last_refreshed_at: new Date().toISOString(),
    })
    return { rowCountEstimate, meta }
}

/**
 * After finalizeLayerBuild: COMMIT, then write the Redis meta (if it cannot be written, the next tile rebuilds it from PG). COMMIT releases the build lock,
 * so it is written only when "not deleted since right after the lock, and no newer meta exists" (PutLayerMeta).
 */
const commitLayerBuild = async (client: pgClient, layerId: string, built: BuiltLayer): Promise<void> => {
    await client.query("COMMIT")
    // If the DB connection target was switched while building, the meta is not written (this connection still points to the previous DB, so COMMIT goes to the right DB, but Redis was emptied by the switch,
    // and if a layer with the same layer_id exists in the new DB, it would be read with the previous DB's pg_role, SQL and cache table name).
    if (DbSwitchedSinceStart()) { return }
    await _.swallow(() => PutLayerMeta(layerId, built.meta, built.metaRevision))
    await RunAfterLayerBuild(layerId, built.meta)
}

/**
 * Checks, with pg_role, the probe and whether the SRIDs of the geometry columns agree (map_configs.srid_uniform) (create, and PATCH that changes the SQL).
 * true if there is a type modifier (not checked). Only direct without a type modifier checks all rows with CheckSridUniform.
 * cache keeps its cache table with a 3857 type modifier, so it is not checked (null). null if the SRID cannot be obtained.
 */
const probeWithSrid = (
    client: pgClient, ctx: UserSqlContext, sql: string, values: unknown[], geomColumnHint: string | null | undefined, cacheMode: CacheMode,
): Promise<{ probe: ProbeResult; effectiveStrategy: EffectiveStrategy; sridUniform: boolean | null }> =>
    withLayerSql(client, ctx, async c => {
        const probe = await probeQuery(c, sql, values, geomColumnHint)
        const effectiveStrategy = resolveEffectiveStrategy(cacheMode, probe.rowEstimate)
        const sridUniform = _.isNil(probe.srid) ? null
            : probe.sridFromTypmod ? true
                : effectiveStrategy === "direct" ? await CheckSridUniform(c, sql, values, probe.geomColumn, probe.srid)
                    : null
        return { probe, effectiveStrategy, sridUniform }
    })

/** `POST /layers` */
export const CreateLayer = async (input: CreateLayerInput): Promise<LayerResult> => {
    if (!input.sql) { throw new LayerError("invalid_parameter", 422, "sql is required") }

    if (!_.isNil(input.layer_id) && input.layer_id !== "") { checkLayerId(input.layer_id) }
    const searchPath = checkSearchPath(input.search_path)
    const autoSeedMaxZoom = checkAutoSeedMaxZoom(input.auto_seed_max_zoom)
    const autoSeedRaster = CheckAutoSeedRaster(input.auto_seed_raster)
    const autoPmtiles = CheckAutoPmtiles(input.auto_pmtiles)
    const simplify = checkSimplify(input.simplify)
    const style = checkStyle(input.style)
    const labelColumns = checkLabelColumns(input.label_columns)
    const tileColumns = checkColumns(input.columns)
    assertTileColumns(tileColumns, labelColumns, null)
    if (!_.isUndefined(input.visibility) && !LAYER_VISIBILITIES.includes(input.visibility)) {
        throw new LayerError("invalid_parameter", 422, `visibility must be one of ${LAYER_VISIBILITIES.join(", ")}`)
    }
    const layerId = input.layer_id || contentHashLayerId(input, searchPath)
    const cacheMode: CacheMode = input.cache_mode ?? "auto"
    const values = input.values ?? []
    const paramsSchema = input.params_schema ?? {}
    const mode = input.mode ?? "sync"

    checkParamsSchemaKeys(paramsSchema)
    const tags = normalizeTags(input.tags)
    // Also check when reusing (409) (if the api is in strict mode, a configuration mismatch is noticed every time a layer is opened)
    if (input.role_login) { RequireRoleLogin(input.pg_role) }

    const client = await GetClient(undefined, true)
    try {
        // If it exists, also raise the read time (it is reused, so GC of automatic layers must not delete it). The row is locked, so if GC is deleting it,
        // this waits and then finds none, and rebuilds (RunGcIdleAutoLayers in gc.ts).
        const existing = await First<{ layer_id: string }>(
            `UPDATE $T{map_configs} SET last_accessed_at = clock_timestamp() WHERE layer_id = $1 AND deleted_at IS NULL RETURNING layer_id`,
            layerId, client,
        )
        if (existing) {
            await client.query("COMMIT")
            // For a content-hash, "a layer with the same content already exists", so the existing row is put in detail for the caller to reuse
            throw new LayerError("layer_id_already_exists", 409, `layer_id "${layerId}" already exists`, await fetchLayerRow(layerId))
        }

        const { probe, effectiveStrategy, sridUniform } = await probeWithSrid(
            client, { pgRole: input.pg_role ?? null, searchPath }, input.sql, values, input.geom_column, cacheMode)
        assertTileColumns(tileColumns, labelColumns, probe.columns)

        await Query({
            text: `INSERT INTO $T{map_configs}
                   (layer_id, sql_text, sql_values, params_schema, geom_column, srid, cache_mode, cache_ttl_seconds, style, tags, pg_role, search_path,
                    auto_seed_max_zoom, auto_pmtiles_max_zoom, auto_pmtiles_destination, simplify, label_columns, auto_seed_raster, auto_pmtiles_raster, visibility, columns,
                    srid_uniform)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
            values: [
                layerId, input.sql, _.jsonStringify(values), _.jsonStringify(paramsSchema),
                probe.geomColumn, probe.srid, cacheMode, input.cache_ttl_seconds ?? null,
                style ? _.jsonStringify(style) : null, tags, input.pg_role ?? null, searchPath, autoSeedMaxZoom,
                autoPmtiles?.max_zoom ?? null, autoPmtiles?.destination ?? null, simplify, labelColumns,
                autoSeedRaster ? _.jsonStringify(autoSeedRaster) : null, autoPmtiles?.raster ? _.jsonStringify(autoPmtiles.raster) : null,
                input.visibility ?? "private", tileColumns, sridUniform,
            ],
        }, client)
        if (style) { PrefetchStyleAssets(style) }

        const mq = await First<{ id: string; job_uid: string }>(
            `INSERT INTO $T{materialized_queries} (layer_id, generation, effective_strategy, status)
             VALUES ($1, 1, $2, 'building') RETURNING id, job_uid`,
            [layerId, effectiveStrategy], client,
        )
        if (!mq) { throw new LayerError("system_error", 500, "failed to create materialized_queries row") }

        // effective_strategy="direct" has no build step itself, so mode is ignored and it is always sync
        if (effectiveStrategy === "cache" && mode === "async") {
            await client.query("COMMIT")
            await EnqueueLayerBuild({ layer_id: layerId, generation: 1, materialized_query_id: mq.id })
            return { mode: "async", layer_id: layerId, job_uid: mq.job_uid, status: "building", job_status_url: jobStatusUrl(layerId, mq.job_uid) }
        }

        const built = await finalizeLayerBuild(client, {
            layerId, materializedQueryId: mq.id, generation: 1, sql: input.sql, values,
            effectiveStrategy, geomColumn: probe.geomColumn, rowEstimateHint: probe.rowEstimate, pgRole: input.pg_role, searchPath,
            columns: probe.columns,
        })
        await commitLayerBuild(client, layerId, built)
        const row = await fetchLayerRow(layerId)
        return { mode: "sync", row: row! }
    } catch (e) {
        await _.swallow(() => client.query("ROLLBACK"))
        // When POST /layers with the same content arrive at the same time, both see "none" in the UPDATE above and go to INSERT, and the later one gets a primary key duplicate (23505).
        // The later one waits at INSERT until the earlier one COMMITs, so here the row the earlier one made is readable. If it exists, return the same 409 as above and let it be reused.
        if (PgErrorCode(e) === "23505") {
            const row = await fetchLayerRow(layerId)
            if (row) { throw new LayerError("layer_id_already_exists", 409, `layer_id "${layerId}" already exists`, row) }
        }
        throw await toLayerError(e, input.sql, values)
    } finally {
        await _.swallow(() => client.end())
    }
}

/**
 * If the body has only these, just rewrite map_configs without rebuilding (settings-only PATCH).
 * style only draws rasters and does not change the MVT, so it is also a setting (the raster cache key changes with the style hash).
 */
const SETTINGS_ONLY_KEYS: Array<keyof UpdateLayerInput> = ["auto_seed_max_zoom", "auto_seed_raster", "auto_pmtiles", "simplify", "style", "label_columns", "columns"]
/** What may accompany a settings-only PATCH (specifications that do not change contents) */
const PATCH_OPTION_KEYS: Array<keyof UpdateLayerInput> = ["mode", "bump_cache_buster", "role_login"]

const isSettingsOnlyPatch = (input: UpdateLayerInput): boolean => {
    if (input.bump_cache_buster === true) { return false }
    const keys = (Object.keys(input) as Array<keyof UpdateLayerInput>)
        .filter(k => !_.isUndefined(input[k]) && !PATCH_OPTION_KEYS.includes(k))
    return !_.isEmpty(keys) && keys.every(k => SETTINGS_ONLY_KEYS.includes(k))
}

/**
 * Settings-only PATCH (auto_seed_max_zoom, auto_seed_raster, auto_pmtiles, simplify, style, label_columns, columns): does not rebuild (the generation stays) and rewrites only the sent columns.
 * When style comes, deletes the Redis meta (the next raster draws with the new style) and prefetches the style's fonts and sprites.
 * If automatic seed's zoom changed and is not null (off), and if the automatic export's settings changed and are not null, enqueues the current generation's job right away
 * (baked or exported immediately when the zoom is raised; not enqueued for direct generations). Not enqueued during a rebuild (the post-processing after it reads the new values).
 * When simplify, label_columns or columns change, the tile contents change, so cache_buster is raised (+1 like the bump of refresh; the tile cache key and `?v=` change),
 * the Redis meta is deleted (the next tile rebuilds it from PG), and baked tiles and exported PMTiles are rebuilt (enqueued if automatic seed or automatic export is set).
 * For the automatic seed raster, when its form or the style changes, only the current generation's raster is enqueued (a style change changes the cache key).
 * The automatic export raster is the same: when only its form or the style changes, only the raster is enqueued.
 * Failing to enqueue does not fail the update (only logged; same as after_build.ts).
 */
const updateLayerSettings = async (layerId: string, input: UpdateLayerInput): Promise<LayerResult> => {
    const seedGiven = !_.isUndefined(input.auto_seed_max_zoom)
    const pmtilesGiven = !_.isUndefined(input.auto_pmtiles)
    const autoSeedMaxZoom = seedGiven ? checkAutoSeedMaxZoom(input.auto_seed_max_zoom) : null
    const rasterGiven = !_.isUndefined(input.auto_seed_raster)
    const autoSeedRaster = rasterGiven ? CheckAutoSeedRaster(input.auto_seed_raster) : null
    const autoPmtiles = pmtilesGiven ? CheckAutoPmtiles(input.auto_pmtiles) : null
    const simplifyGiven = !_.isUndefined(input.simplify)
    const simplify = simplifyGiven ? checkSimplify(input.simplify) : null
    const styleGiven = !_.isUndefined(input.style)
    const style = styleGiven ? checkStyle(input.style) : null
    const labelsGiven = !_.isUndefined(input.label_columns)
    const labelColumns = labelsGiven ? checkLabelColumns(input.label_columns) : null
    const columnsGiven = !_.isUndefined(input.columns)
    const tileColumns = columnsGiven ? checkColumns(input.columns) : null
    // Take the patch lock first, as the sync PATCH does (without it, a concurrent sync PATCH would write back the old value it read and erase this one)
    const client = await GetClient(undefined, true)
    const updated = await (async () => {
        try {
            const patchLock = AdvisoryLockArgs(`patch:${layerId}`)
            await First(`SELECT pg_catalog.pg_advisory_xact_lock(${patchLock.sql})`, patchLock.values, client)
            // When columns or label_columns come, check the pair as written. When columns is narrowed, also check against the SQL result columns
            // (run the same probe as create and rebuild with pg_role; no rows are read: LIMIT 0 and EXPLAIN).
            if (columnsGiven || labelsGiven) {
                const current = await First<AnyObject>(
                    `SELECT sql_text, sql_values, geom_column, pg_role, search_path, label_columns, columns
                     FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`,
                    layerId, client,
                )
                if (current) {
                    const nextColumns: string[] | null = columnsGiven ? tileColumns : current.columns ?? null
                    const nextLabels: string[] | null = labelsGiven ? labelColumns : current.label_columns ?? null
                    assertTileColumns(nextColumns, nextLabels, null)
                    if (columnsGiven && nextColumns) {
                        if (input.role_login) { RequireRoleLogin(current.pg_role ?? null) }
                        const probe = await withLayerSql(client, { pgRole: current.pg_role ?? null, searchPath: current.search_path ?? null },
                            c => probeQuery(c, current.sql_text, current.sql_values ?? [], current.geom_column ?? undefined))
                        assertTileColumns(nextColumns, nextLabels, probe.columns)
                    }
                }
            }
            // Raise cache_buster only when simplify, label_columns or columns change ($7 was sent and $8 differs from before / $11 was sent and $12 differs /
            // $16 was sent and $17 differs)
            const r = await First<{
                prev_seed: number | null; prev_raster: RasterVariant | null; prev_pm_zoom: number | null; prev_pm_dest: string | null; prev_pm_raster: RasterVariant | null
                simplify_changed: boolean
                style_changed: boolean; building: boolean
            }>(
                `UPDATE $T{map_configs} mc
                 SET auto_seed_max_zoom = CASE WHEN $2::boolean THEN $3::smallint ELSE mc.auto_seed_max_zoom END,
                     auto_pmtiles_max_zoom = CASE WHEN $4::boolean THEN $5::smallint ELSE mc.auto_pmtiles_max_zoom END,
                     auto_pmtiles_destination = CASE WHEN $4::boolean THEN $6::text ELSE mc.auto_pmtiles_destination END,
                     auto_pmtiles_raster = CASE WHEN $4::boolean THEN $15::jsonb ELSE mc.auto_pmtiles_raster END,
                     simplify = CASE WHEN $7::boolean THEN $8::text ELSE mc.simplify END,
                     style = CASE WHEN $9::boolean THEN $10::jsonb ELSE mc.style END,
                     label_columns = CASE WHEN $11::boolean THEN $12::text[] ELSE mc.label_columns END,
                     columns = CASE WHEN $16::boolean THEN $17::text[] ELSE mc.columns END,
                     auto_seed_raster = CASE WHEN $13::boolean THEN $14::jsonb ELSE mc.auto_seed_raster END,
                     cache_buster = CASE WHEN ($7::boolean AND $8::text IS DISTINCT FROM p.prev_simplify)
                                           OR ($11::boolean AND $12::text[] IS DISTINCT FROM p.prev_labels)
                                           OR ($16::boolean AND $17::text[] IS DISTINCT FROM p.prev_columns)
                                         THEN (mc.cache_buster::int + 1)::text ELSE mc.cache_buster END,
                     updated_at = clock_timestamp()
                 FROM (SELECT layer_id, auto_seed_max_zoom AS prev_seed, auto_seed_raster AS prev_raster, auto_pmtiles_max_zoom AS prev_pm_zoom,
                              auto_pmtiles_destination AS prev_pm_dest, auto_pmtiles_raster AS prev_pm_raster, simplify AS prev_simplify, label_columns AS prev_labels, columns AS prev_columns,
                              style AS prev_style
                       FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL FOR UPDATE) p
                 WHERE mc.layer_id = p.layer_id
                 RETURNING p.prev_seed, p.prev_raster, p.prev_pm_zoom, p.prev_pm_dest, p.prev_pm_raster,
                           ($7::boolean AND $8::text IS DISTINCT FROM p.prev_simplify) OR ($11::boolean AND $12::text[] IS DISTINCT FROM p.prev_labels)
                           OR ($16::boolean AND $17::text[] IS DISTINCT FROM p.prev_columns) AS simplify_changed,
                           $9::boolean AND $10::jsonb IS DISTINCT FROM p.prev_style AS style_changed,
                           EXISTS (SELECT 1 FROM $T{materialized_queries} b WHERE b.layer_id = $1 AND b.status = 'building') AS building`,
                [layerId, seedGiven, autoSeedMaxZoom, pmtilesGiven, autoPmtiles?.max_zoom ?? null, autoPmtiles?.destination ?? null, simplifyGiven, simplify,
                 styleGiven, style ? _.jsonStringify(style) : null, labelsGiven, labelColumns, rasterGiven, autoSeedRaster ? _.jsonStringify(autoSeedRaster) : null,
                 autoPmtiles?.raster ? _.jsonStringify(autoPmtiles.raster) : null, columnsGiven, tileColumns], client,
            )
            await client.query("COMMIT")
            return r
        } catch (e) {
            await _.swallow(() => client.query("ROLLBACK"))
            throw await toLayerError(e)
        } finally {
            await _.swallow(() => client.end())
        }
    })()
    if (!updated) { throw new LayerError("not_found", 404) }
    // simplify, label_columns or columns changed (simplify_changed): delete the meta (cache_buster and mapconfig changed) and rebuild baked tiles and exported PMTiles
    // (ScheduleAutoSeed and ScheduleAutoPmtilesExport do nothing if there is no setting or the generation is direct).
    if (updated.simplify_changed || styleGiven) { await _.swallow(() => DeleteLayerMeta(layerId)) }
    if (style) { PrefetchStyleAssets(style) }
    const next = ResolveAutoSeedMaxZoom(autoSeedMaxZoom)
    const schedules: Array<[string, typeof ScheduleAutoSeed]> = []
    if ((seedGiven && next !== null && next !== ResolveAutoSeedMaxZoom(updated.prev_seed)) || updated.simplify_changed) { schedules.push(["auto seed", ScheduleAutoSeed]) }
    // Automatic export: if zoom or destination changed, MVT and raster; if only the raster form or the style changed, only the raster (the MVT contents are the same)
    const prevPmtiles = ToAutoPmtiles(updated.prev_pm_zoom, updated.prev_pm_dest, updated.prev_pm_raster)
    const pmtilesChanged = pmtilesGiven && !!autoPmtiles && !_.isEqual(autoPmtiles, prevPmtiles)
    if ((pmtilesChanged && !_.isEqual(_.omit(autoPmtiles!, "raster"), _.omit(prevPmtiles ?? {}, "raster"))) || updated.simplify_changed) {
        schedules.push(["auto pmtiles export", ScheduleAutoPmtilesExport])
    } else if ((pmtilesChanged && !!autoPmtiles!.raster) || updated.style_changed) {
        schedules.push(["auto raster pmtiles export", ScheduleAutoRasterPmtilesExport])
    }
    // Automatic seed raster: its form or the style changed (if the automatic seed of the MVT is enqueued, the raster is enqueued there too)
    const rasterChanged = (rasterGiven && !!autoSeedRaster && !_.isEqual(autoSeedRaster, updated.prev_raster)) || updated.style_changed
    if (rasterChanged && !schedules.some(([, schedule]) => schedule === ScheduleAutoSeed)) { schedules.push(["auto raster seed", ScheduleAutoRasterSeed]) }
    if (!updated.building && !_.isEmpty(schedules)) {
        let meta: LayerMeta | null = null
        for (const [name, schedule] of schedules) {
            try {
                meta ??= await RebuildLayerMetaFromPg(layerId)
                await schedule(layerId, meta)
            } catch (e) {
                console.warn("[LAYER]", `${name} after settings update failed`, layerId, (e as Error)?.message)
            }
        }
    }
    const row = await fetchLayerRow(layerId)
    return { mode: "sync", row: row! }
}

/**
 * `PATCH /layers/:id` (`layer_id` itself is immutable; `cache_buster` is raised only with bump_cache_buster: true).
 * If the body has only settings (SETTINGS_ONLY_KEYS), it does not rebuild (updateLayerSettings).
 */
export const UpdateLayer = async (layerId: string, input: UpdateLayerInput): Promise<LayerResult> => {
    if (isSettingsOnlyPatch(input)) { return updateLayerSettings(layerId, input) }
    const mode = input.mode ?? "sync"

    const client = await GetClient(undefined, true)
    try {
        // PATCHes run one at a time. A PATCH reads the current row and writes every column, so concurrent ones let the later PATCH revert the earlier one's changes (pg_role etc.)
        // to the old values it read. Order: patch lock -> build lock -> map_configs row (rebuilds do not take the patch lock, so there is no cycle).
        const patchLock = AdvisoryLockArgs(`patch:${layerId}`)
        await First(`SELECT pg_catalog.pg_advisory_xact_lock(${patchLock.sql})`, patchLock.values, client)
        const current = await First<AnyObject>(
            `SELECT sql_text, sql_values, geom_column, cache_mode, cache_ttl_seconds, params_schema, style, tags, pg_role, search_path, auto_seed_max_zoom,
                    auto_pmtiles_max_zoom, auto_pmtiles_destination, auto_pmtiles_raster, simplify, label_columns, auto_seed_raster, columns
             FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`,
            layerId, client,
        )
        if (!current) { throw new LayerError("not_found", 404) }
        // If omitted, the recorded role stays (so omitting does not widen to the connection role)
        const pgRole: string | null = input.pg_role ?? current.pg_role ?? null
        if (input.role_login) { RequireRoleLogin(pgRole) }
        // If omitted, the recorded list stays. Sending null returns to the connection default.
        const searchPath: string[] | null = _.isUndefined(input.search_path) ? current.search_path ?? null : checkSearchPath(input.search_path)

        const sql = input.sql ?? current.sql_text
        const values = input.values ?? current.sql_values ?? []
        const geomColumnHint = input.geom_column ?? current.geom_column ?? undefined
        const cacheMode: CacheMode = input.cache_mode ?? current.cache_mode
        const cacheTtlSeconds = _.isUndefined(input.cache_ttl_seconds) ? current.cache_ttl_seconds : input.cache_ttl_seconds
        const paramsSchema = input.params_schema ?? current.params_schema ?? {}
        const style = _.isUndefined(input.style) ? current.style : checkStyle(input.style)
        const tags = _.isUndefined(input.tags) ? current.tags : normalizeTags(input.tags)
        // If omitted, the recorded value stays. Sending null returns to the env default.
        const autoSeedMaxZoom = _.isUndefined(input.auto_seed_max_zoom) ? current.auto_seed_max_zoom ?? null : checkAutoSeedMaxZoom(input.auto_seed_max_zoom)
        // If omitted, the recorded value stays. Sending null means MVT only.
        const autoSeedRaster = _.isUndefined(input.auto_seed_raster) ? current.auto_seed_raster ?? null : CheckAutoSeedRaster(input.auto_seed_raster)
        // If omitted, the recorded value stays. Sending null means off (even if the recorded destination was removed from the registry, the rebuild is not stopped; it becomes an error row of the export).
        const autoPmtiles = _.isUndefined(input.auto_pmtiles)
            ? ToAutoPmtiles(current.auto_pmtiles_max_zoom, current.auto_pmtiles_destination, current.auto_pmtiles_raster) : CheckAutoPmtiles(input.auto_pmtiles)
        // If omitted, the recorded value stays. Sending null returns to the default.
        const simplify: SimplifyMode | null = _.isUndefined(input.simplify) ? current.simplify ?? null : checkSimplify(input.simplify)
        // If omitted, the recorded value stays. Sending null builds no point layer.
        const labelColumns: string[] | null = _.isUndefined(input.label_columns) ? current.label_columns ?? null : checkLabelColumns(input.label_columns)
        // If omitted, the recorded value stays. Sending null means all columns.
        const tileColumns: string[] | null = _.isUndefined(input.columns) ? current.columns ?? null : checkColumns(input.columns)
        assertTileColumns(tileColumns, labelColumns, null)
        // Checked only when sent (a PATCH that does not touch params_schema is not stopped by the recorded one)
        checkParamsSchemaKeys(input.params_schema)

        const { probe, effectiveStrategy, sridUniform } = await probeWithSrid(client, { pgRole, searchPath }, sql, values, geomColumnHint, cacheMode)
        // The recorded columns are also checked against the new SQL result (if changing the SQL removes a column, 422; not silently dropped)
        assertTileColumns(tileColumns, labelColumns, probe.columns)
        // cache raises it when the rebuild finishes (bumpCacheBuster in finalizeLayerBuild). direct has no rebuild, so it is raised here.
        const bumpOnBuild = input.bump_cache_buster === true && effectiveStrategy === "cache"
        // For a rebuild in place (sync, direct), take the build lock before rewriting the row (async only enqueues a job and does not wait for the lock)
        if (!(effectiveStrategy === "cache" && mode === "async")) { await LockLayerBuild(client, layerId) }

        // If deleted, do not write (if the DELETE finished after the read, this would rewrite the deleted row and rebuild it)
        const patched = await Query<{ layer_id: string }>({
            text: `UPDATE $T{map_configs}
                   SET sql_text = $2, sql_values = $3, params_schema = $4, geom_column = $5, srid = $6,
                       cache_mode = $7, cache_ttl_seconds = $8, style = $9, tags = $10, pg_role = $11, search_path = $13, auto_seed_max_zoom = $14,
                       auto_pmtiles_max_zoom = $15, auto_pmtiles_destination = $16, simplify = $17, label_columns = $18, auto_seed_raster = $19,
                       auto_pmtiles_raster = $20, columns = $21, srid_uniform = $22,
                       updated_at = clock_timestamp(),
                       cache_buster = CASE WHEN $12::boolean THEN (cache_buster::int + 1)::text ELSE cache_buster END
                   WHERE layer_id = $1 AND deleted_at IS NULL RETURNING layer_id`,
            values: [
                layerId, sql, _.jsonStringify(values), _.jsonStringify(paramsSchema),
                probe.geomColumn, probe.srid, cacheMode, cacheTtlSeconds,
                style ? _.jsonStringify(style) : null, tags, pgRole, input.bump_cache_buster === true && effectiveStrategy === "direct",
                searchPath, autoSeedMaxZoom, autoPmtiles?.max_zoom ?? null, autoPmtiles?.destination ?? null, simplify, labelColumns,
                autoSeedRaster ? _.jsonStringify(autoSeedRaster) : null, autoPmtiles?.raster ? _.jsonStringify(autoPmtiles.raster) : null, tileColumns,
                sridUniform,
            ],
        }, client)
        if (_.isEmpty(patched)) { throw new LayerError("not_found", 404) }
        if (style && !_.isUndefined(input.style)) { PrefetchStyleAssets(style) }

        const genRow = await First<{ next_gen: number }>(
            `SELECT COALESCE(MAX(generation), 0) + 1 AS next_gen FROM $T{materialized_queries} WHERE layer_id = $1`,
            layerId, client,
        )
        const generation = genRow!.next_gen

        const mq = await First<{ id: string; job_uid: string }>(
            `INSERT INTO $T{materialized_queries} (layer_id, generation, effective_strategy, status)
             VALUES ($1, $2, $3, 'building') RETURNING id, job_uid`,
            [layerId, generation, effectiveStrategy], client,
        )
        if (!mq) { throw new LayerError("system_error", 500, "failed to create materialized_queries row") }

        if (effectiveStrategy === "cache" && mode === "async") {
            await client.query("COMMIT")
            await EnqueueLayerBuild({
                layer_id: layerId, generation, materialized_query_id: mq.id, bump_cache_buster: bumpOnBuild,
            })
            return { mode: "async", layer_id: layerId, job_uid: mq.job_uid, status: "building", job_status_url: jobStatusUrl(layerId, mq.job_uid) }
        }

        const built = await finalizeLayerBuild(client, {
            layerId, materializedQueryId: mq.id, generation, sql, values,
            effectiveStrategy, geomColumn: probe.geomColumn, rowEstimateHint: probe.rowEstimate, pgRole, searchPath, bumpCacheBuster: bumpOnBuild,
            columns: probe.columns,
        })
        await commitLayerBuild(client, layerId, built)
        const row = await fetchLayerRow(layerId)
        return { mode: "sync", row: row! }
    } catch (e) {
        await _.swallow(() => client.query("ROLLBACK"))
        throw await toLayerError(e)
    } finally {
        await _.swallow(() => client.end())
    }
}

/** A rebuild job that has not started yet (the waiting state of BullMQ) */
const WAITING_JOB_STATES = ["waiting", "delayed", "prioritized", "waiting-children"]

/** Whether it is a generation after the one being served now (q is the alias of materialized_queries). A building row earlier than the served generation finishes without building even if its job runs (ProcessLayerBuildJob). */
const NEWER_THAN_ACTIVE_SQL = `q.generation > COALESCE((SELECT pg_catalog.max(a.generation) FROM $T{materialized_queries} a WHERE a.layer_id = q.layer_id AND a.status = 'active'), 0)`

/**
 * Among the generations being built, the one whose job is still waiting (null if none; if the queue cannot be read, lean toward enqueueing).
 * Generations earlier than the one being served are not counted: that job would finish without building even if it runs (ProcessLayerBuildJob),
 * so piggybacking on it left no rebuild that reads data changed after the later generation finished.
 */
const findWaitingBuild = async (layerId: string, client: pgClient) => {
    const rows = await Rows<{ id: string; generation: number; job_uid: string }>(
        `SELECT q.id, q.generation, q.job_uid FROM $T{materialized_queries} q
         WHERE q.layer_id = $1 AND q.status = 'building' AND ${NEWER_THAN_ACTIVE_SQL} ORDER BY q.generation DESC`,
        layerId, client) ?? []
    for (const row of rows) {
        const job = await _.swallow(() => GetLayerBuildQueue().getJob(LayerBuildJobId(layerId, row.generation, row.id)))
        if (job && WAITING_JOB_STATES.includes(await job.getState())) { return { job, job_uid: row.job_uid } }
    }
    return null
}

/** Raises the cache_buster of a direct layer by 1 (the direct branch of RefreshLayer). false if there is no row. */
const bumpDirectCacheBuster = async (layerId: string, client: pgClient) => !!await First<{ cache_buster: string }>(
    `UPDATE $T{map_configs} SET cache_buster = (cache_buster::int + 1)::text, updated_at = clock_timestamp()
     WHERE layer_id = $1 AND deleted_at IS NULL RETURNING cache_buster`, layerId, client,
)

/** `POST /layers/:id/refresh` */
export const RefreshLayer = async (
    layerId: string,
    opts: { bump_cache_buster?: boolean; mode?: "sync" | "async" },
): Promise<LayerResult> => {
    const client = await GetClient(undefined, true)
    try {
        // Transaction-scoped advisory lock (released automatically at COMMIT/ROLLBACK).
        // A concurrent refresh loses to the first one with 409 refresh_in_progress (the Refresh policy).
        // It only works during a sync rebuild and until the async job is enqueued. After enqueueing, rebuilds line up through the lock of finalizeLayerBuild.
        // Two arguments: the first is this kazamap's namespace so it does not collide with a user app's advisory locks.
        const lock = AdvisoryLockArgs(`refresh:${layerId}`)
        const lockRow = await First<{ locked: boolean }>(`SELECT pg_catalog.pg_try_advisory_xact_lock(${lock.sql}) AS locked`, lock.values, client)
        if (!lockRow?.locked) {
            // A direct bump passes regardless of the lock (the direct bump path does not take the advisory lock at all). It used to be 409 here, so when POST /layers with the same SQL arrived at the same time
            // and both got 409 and went to bump, the later one became refresh_in_progress. The raise is serialized by the row lock. Even where the lock holder is enqueueing a cache rebuild,
            // that job reads the data when it starts, so nothing more is enqueued.
            if (opts.bump_cache_buster === true) {
                const active = await First<{ effective_strategy: EffectiveStrategy }>(
                    `SELECT effective_strategy FROM $T{materialized_queries} WHERE layer_id = $1 AND status = 'active'`, layerId, client)
                if (active?.effective_strategy === "direct") {
                    if (!await bumpDirectCacheBuster(layerId, client)) { throw new LayerError("not_found", 404) }
                    await client.query("COMMIT")
                    await _.swallow(() => DeleteLayerMeta(layerId))
                    const row = await fetchLayerRow(layerId)
                    return { mode: "sync", row: row! }
                }
            }
            throw new LayerError("refresh_in_progress", 409)
        }

        // cache_buster is raised when the rebuild finishes (bumpCacheBuster in finalizeLayerBuild)
        const bumpCacheBuster = opts.bump_cache_buster === true
        const mode = opts.mode ?? "sync"
        // Whether cache_buster was raised in the direct branch (even when it then goes on to the async path, the meta is deleted after COMMIT)
        let directBumped = false
        // Sync takes the order "refresh lock -> build lock -> read map_configs -> number the generation". It used to read map_configs and INSERT the generation
        // and then wait for the build lock, so after a delete or PATCH during the wait it still built with the old settings, and could deadlock with another rebuild that took the same generation number.
        if (mode === "sync") { await LockLayerBuild(client, layerId) }

        const current = await First<AnyObject>(
            `SELECT sql_text, sql_values, geom_column, params_schema, style, pg_role, search_path, epoch
             FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`,
            layerId, client,
        )
        if (!current) { throw new LayerError("not_found", 404) }
        // refresh does not change the role (it rebuilds with the recorded role; delivery also reads with it)
        const pgRole: string | null = current.pg_role ?? null
        const searchPath: string[] | null = current.search_path ?? null

        const active = await First<{ effective_strategy: EffectiveStrategy; generation: number }>(
            `SELECT effective_strategy, generation FROM $T{materialized_queries} WHERE layer_id = $1 AND status = 'active'`,
            layerId, client,
        )
        if (!active) {
            throw new LayerError("refresh_not_applicable", 409, `layer "${layerId}" has no cache to refresh`)
        }

        // `direct` has no cache table and no concept of rebuild, but bumping cache_buster has meaning
        // (in the lifecycle table, a direct row's cache_buster bump changes only param_hash and keeps the cache table).
        // Without the bump option, 409 as before.
        if (active.effective_strategy === "direct") {
            if (!opts.bump_cache_buster) {
                throw new LayerError("refresh_not_applicable", 409, `layer "${layerId}" has no cache to refresh`)
            }
            if (!await bumpDirectCacheBuster(layerId, client)) { throw new LayerError("not_found", 404) }
            // Async reads active without taking the build lock, so a PATCH may be in the middle of changing direct to cache. A sync PATCH waits at the UPDATE above on the row lock, so reading again now gives cache after it finishes;
            // an async PATCH shows a building cache row. In either case that rebuild may have read data from before the import's COMMIT,
            // so go on to the async path below (join a waiting job, or enqueue one more).
            directBumped = true
            // Building cache rows count only if they are after the generation being served (earlier ones finish without building even if they run). Counting them would enqueue a new cache generation below
            // and turn a layer changed to direct back into cache (same as findWaitingBuild).
            const turningCache = mode === "async" && await First(
                `SELECT 1 AS found FROM $T{materialized_queries} q
                 WHERE q.layer_id = $1 AND q.effective_strategy = 'cache' AND (q.status = 'active' OR (q.status = 'building' AND ${NEWER_THAN_ACTIVE_SQL})) LIMIT 1`,
                layerId, client)
            if (!turningCache) {
                await client.query("COMMIT")
                // Only delete the meta (the next tile rebuilds it from PG; RebuildLayerMetaFromPg. It used to build the same shape here too = duplicate implementation)
                await _.swallow(() => DeleteLayerMeta(layerId))
                const row = await fetchLayerRow(layerId)
                return { mode: "sync", row: row! }
            }
        }

        // Async: if a rebuild job that has not started exists, do not enqueue (it reads current data when it runs).
        // If only a running job exists, enqueue one more to read data that changed after it (at most one running and one waiting).
        // The refresh lock only stops other refreshes from enqueueing at the same time; workers take jobs regardless of the lock. If a worker takes it right after the check,
        // adding a bump would not be read (the worker reads data when it starts), and if it finishes and disappears updateData throws, so re-check the state after adding
        // and if it is still not waiting, lean toward enqueueing a new one.
        if (mode === "async") {
            const waiting = await findWaitingBuild(layerId, client)
            // Also add the piggyback marker (merged): if it piggybacks while a sync rebuild is running (that row is invisible until COMMIT), the waiting job finishes without building because
            // "a later generation is already active", but that generation's CTAS may have read data from before this refresh. With the marker, the job does not just finish;
            // it enqueues a new generation again.
            const merged = waiting && await (async () => {
                if (waiting.job.data.merged && (!bumpCacheBuster || waiting.job.data.bump_cache_buster)) { return true }
                const updated = await _.swallow(async () => {
                    await waiting.job.updateData({ ...waiting.job.data, merged: true, ...(bumpCacheBuster ? { bump_cache_buster: true } : {}) })
                    return WAITING_JOB_STATES.includes(await waiting.job.getState())
                })
                return updated === true
            })()
            if (waiting && merged) {
                await client.query("COMMIT")
                if (directBumped) { await _.swallow(() => DeleteLayerMeta(layerId)) }
                return { mode: "async", layer_id: layerId, job_uid: waiting.job_uid, status: "building", job_status_url: jobStatusUrl(layerId, waiting.job_uid) }
            }
        }

        const values = current.sql_values ?? []
        const genRow = await First<{ next_gen: number }>(
            `SELECT COALESCE(MAX(generation), 0) + 1 AS next_gen FROM $T{materialized_queries} WHERE layer_id = $1`,
            layerId, client,
        )
        const generation = genRow!.next_gen

        const mq = await First<{ id: string; job_uid: string }>(
            `INSERT INTO $T{materialized_queries} (layer_id, generation, effective_strategy, status)
             VALUES ($1, $2, 'cache', 'building') RETURNING id, job_uid`,
            [layerId, generation], client,
        )
        if (!mq) { throw new LayerError("system_error", 500, "failed to create materialized_queries row") }

        if (mode === "async") {
            await client.query("COMMIT")
            if (directBumped) { await _.swallow(() => DeleteLayerMeta(layerId)) }
            await EnqueueLayerBuild({
                layer_id: layerId, generation, materialized_query_id: mq.id, bump_cache_buster: bumpCacheBuster,
            })
            return { mode: "async", layer_id: layerId, job_uid: mq.job_uid, status: "building", job_status_url: jobStatusUrl(layerId, mq.job_uid) }
        }

        const built = await finalizeLayerBuild(client, {
            layerId, materializedQueryId: mq.id, generation, sql: current.sql_text, values,
            effectiveStrategy: "cache", geomColumn: current.geom_column, rowEstimateHint: null, pgRole, searchPath, bumpCacheBuster,
        })
        await commitLayerBuild(client, layerId, built)
        const row = await fetchLayerRow(layerId)
        return { mode: "sync", row: row! }
    } catch (e) {
        await _.swallow(() => client.query("ROLLBACK"))
        throw await toLayerError(e)
    } finally {
        await _.swallow(() => client.end())
    }
}

/** Maximum number of layers raised at once (per tag; a kazamap table has as many layers as (role x filter) combinations) */
const BUMP_BY_TAG_MAX = 200

/**
 * `POST /layers/bump`: raises the cache_buster of layers that have the tag (after replacing an import or adding a version).
 * direct is raised in place. cache is rebuilt asynchronously and raised when done (the table's low-zoom layers are cache;
 * it used to skip cache, so contents stayed old after an import). If a rebuild is running, one more job is enqueued (they line up through the lock of finalizeLayerBuild).
 * One failure does not stop it; returns the number raised and the number that failed.
 */
export const BumpLayersByTag = async (tag: unknown): Promise<{ bumped: number; failed: number }> => {
    if (typeof tag !== "string" || !tag.length || tag.length > TAG_MAX_LENGTH) {
        throw new LayerError("invalid_parameter", 422, `tag must be a 1-${TAG_MAX_LENGTH} character string`)
    }
    const rows = await Rows<{ layer_id: string }>(
        `SELECT mc.layer_id FROM $T{map_configs} mc
         JOIN $T{materialized_queries} mq ON mq.layer_id = mc.layer_id AND mq.status = 'active'
         WHERE mc.deleted_at IS NULL AND $1 = ANY(mc.tags)
         ORDER BY mc.layer_id LIMIT ${BUMP_BY_TAG_MAX + 1}`, [tag]) ?? []
    // Beyond the limit nothing is raised. A log is written so it is not silently dropped (saved-layer levels were added to a table's tags, so layers of the same table grew;
    // normal use does not reach it).
    if (rows.length > BUMP_BY_TAG_MAX) {
        console.warn("[LAYERS]", `bump by tag: more than ${BUMP_BY_TAG_MAX} layers have the tag; the rest were not bumped`, tag)
        rows.length = BUMP_BY_TAG_MAX
    }
    let bumped = 0
    let failed = 0
    for (const { layer_id } of rows) {
        try {
            // direct is also called async. Sync waits for the build lock, so for a layer being rebuilt it waits for the job, and if it changed to cache meanwhile
            // it would run a sync rebuild inside the request. A direct bump is raised in place even when async.
            await RefreshLayer(layer_id, { bump_cache_buster: true, mode: "async" })
            bumped++
        } catch (e) {
            failed++
            console.warn("[LAYERS]", "failed to bump", layer_id, (e as Error)?.message)
        }
    }
    return { bumped, failed }
}

/**
 * Deletes what a layer owns (cache tables, old VIEWs, rows of materialized_queries / pmtiles_exports / tile_seeds). The map_configs row stays
 * (DELETE /layers/:id is a logical delete and GC of automatic layers a physical delete; the caller decides). client is inside a transaction.
 * The caller deletes the tile LocalFS cache with PurgeCachedLayer after COMMIT.
 */
export const PurgeLayerObjects = async (client: pgClient, layerId: string): Promise<void> => {
    // Wait for a running rebuild to finish (deleting before that would leave the rebuild's new cache table). The caller must take it before holding the row.
    await LockLayerBuild(client, layerId)
    // An older version's VIEW is dropped with the recorded role (the owner; the user's SQL is not run, so search_path stays default)
    await dropLegacyTileView(client, layerId)
    // A cache table uses the recorded name with the owner role (the name differs per generation)
    const tables = await Rows<{ cache_table_name: string; cache_table_schema: string | null }>(
        `SELECT DISTINCT cache_table_name, cache_table_schema FROM $T{materialized_queries} WHERE layer_id = $1 AND cache_table_name IS NOT NULL`,
        layerId, client) ?? []
    // Also the snapshot of a running seed (or one left by a crash) (deleting the tile_seeds row would lose the name). A seed being built holds its row
    // FOR UPDATE, so read the name after waiting for its COMMIT (filtering with WHERE would miss a row whose name was entered after the wait).
    // Also the previous generation's table that a seed to an external destination held and a rebuild left (held_table) (the materialized_queries row may be deleted earlier by GC).
    const seedRows = await Rows<{ snapshot_table: string | null; snapshot_schema: string | null; held_table: string | null; held_schema: string | null }>(
        `SELECT snapshot_table, snapshot_schema, held_table, held_schema FROM $T{tile_seeds} WHERE layer_id = $1 FOR UPDATE`, layerId, client) ?? []
    // What a PMTiles export held (a row whose hold is being recorded is waited for with FOR UPDATE)
    const exportRows = await Rows<{ held_table: string | null; held_schema: string | null }>(
        `SELECT held_table, held_schema FROM $T{pmtiles_exports} WHERE layer_id = $1 FOR UPDATE`, layerId, client) ?? []
    // Generation tables (current, previous, held) may still be read through an old LayerMeta, so GC drops them after a grace.
    await ScheduleCacheTableDrops(client, [
        ...tables.map(t => ({ schema: t.cache_table_schema, name: t.cache_table_name })),
        ...[...seedRows, ...exportRows].map(t => t.held_table ? { schema: t.held_schema, name: t.held_table } : null),
    ])
    // A seed snapshot is on no meta (the seed alone reads it), so no grace is needed, but it is not dropped here; only recorded, and the next GC does it
    // (if another pg_role with USAGE on the dedicated schema creates a VIEW that references the snapshot, DROP fails with 2BP01,
    // and the layer deletion in the same transaction kept failing).
    await ScheduleCacheTableDrops(client, seedRows.map(t => t.snapshot_table ? { schema: t.snapshot_schema, name: t.snapshot_table } : null), 0)
    await Query({ text: `DELETE FROM $T{materialized_queries} WHERE layer_id = $1`, values: [layerId] }, client)
    // If the pmtiles_exports rows remained, even after map_configs is logically deleted the old PMTiles file would stay downloadable through GetPmtilesFilePath
    // (while the row lives, GetPmtilesFilePath does not look at deleted_at). The file itself may stay as an orphan like other tile caches,
    // but this row is deleted actively.
    await Query({ text: `DELETE FROM $T{pmtiles_exports} WHERE layer_id = $1`, values: [layerId] }, client)
    // Also delete the seed records (so GET /layers/:id/jobs does not show jobs of a deleted layer; baked tiles are removed from LocalFS by ForgetLayer).
    // A running seed gets not_found at its next progress write, or stops with 42P01 because the snapshot is gone.
    await Query({ text: `DELETE FROM $T{tile_seeds} WHERE layer_id = $1`, values: [layerId] }, client)
}

/** Cleanup after deleting a layer (after COMMIT): the Redis meta and this process's LocalFS tiles */
export const ForgetLayer = async (layerId: string): Promise<void> => {
    await _.swallow(() => DeleteLayerMeta(layerId))
    await _.swallow(() => PurgeCachedLayer(layerId))
}

/** `DELETE /layers/:id` (sync and immediate; mode is not accepted) */
export const DeleteLayer = async (layerId: string): Promise<{ layer_id: string; deleted_at: string }> => {
    const client = await GetClient(undefined, true)
    try {
        const current = await First<{ layer_id: string }>(
            `SELECT layer_id FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`, layerId, client,
        )
        if (!current) { throw new LayerError("not_found", 404) }
        // Wait for a running rebuild to finish before holding the row (PurgeLayerObjects takes the same lock; same transaction, so it can be taken again)
        await LockLayerBuild(client, layerId)

        const deletedRow = await First<{ deleted_at: string }>(
            `UPDATE $T{map_configs} SET deleted_at = clock_timestamp() WHERE layer_id = $1 RETURNING deleted_at`, layerId, client,
        )
        await PurgeLayerObjects(client, layerId)

        await client.query("COMMIT")
        await ForgetLayer(layerId)
        return { layer_id: layerId, deleted_at: deletedRow!.deleted_at }
    } catch (e) {
        await _.swallow(() => client.query("ROLLBACK"))
        throw await toLayerError(e)
    } finally {
        await _.swallow(() => client.end())
    }
}

/**
 * `GET /layers/:id/jobs/:job_uid`. `materialized_queries` (layer build), `pmtiles_exports` (PMTiles export) and `tile_seeds` (seed) are different kinds of jobs
 * in different tables, so they are looked up in turn. job_uid is generated by `gen_uid()` in every table, so they can be told apart without collisions.
 */
export const GetJob = async (layerId: string, jobUid: string): Promise<AnyObject> => {
    const buildRow = await First<AnyObject>(
        `SELECT layer_id, job_uid, status, row_count_estimate, built_at, error_message
         FROM $T{materialized_queries} WHERE layer_id = $1 AND job_uid = $2`,
        [layerId, jobUid],
    )
    if (buildRow) { return buildRow }

    const exportRow = await First<AnyObject>(
        `SELECT layer_id, job_uid, status, min_zoom, max_zoom, raster, destination, location, tile_url, tile_count, built_at, error_message
         FROM $T{pmtiles_exports} WHERE layer_id = $1 AND job_uid = $2`,
        [layerId, jobUid],
    )
    if (exportRow) { return exportRow }

    const seedRow = await FindTileSeedJob(layerId, jobUid)
    if (seedRow) { return seedRow }

    throw new LayerError("not_found", 404)
}

/**
 * Body of the async build called from the BullMQ Worker. Shares `finalizeLayerBuild`, so it does not duplicate the sync path.
 */
export const ProcessLayerBuildJob = async (data: LayerBuildJobData): Promise<void> => {
    const { layer_id, generation, materialized_query_id } = data
    const client = await GetClient(undefined, true)
    try {
        // map_configs is read after the build lock (it used to be read before waiting for the lock, so a layer deleted or whose pg_role was changed by PATCH during the wait was built with the old settings).
        // Reading inside the lock gives the value after a delete or sync PATCH (both write after taking the lock).
        await LockLayerBuild(client, layer_id)
        const mc = await First<AnyObject>(
            `SELECT sql_text, sql_values, geom_column, pg_role, search_path FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`,
            layer_id, client,
        )
        if (!mc) { throw new LayerError("not_found", 404, `layer "${layer_id}" not found or deleted`) }
        // If a later generation already finished while waiting (sync PATCH, refresh), finish without building. The later generation read data after this job was enqueued, so its contents suffice.
        // It used to build and make it active: the same CTAS ran once more, the generation went backwards, a layer changed to direct or auto went back to cache,
        // and the later generation's meta stayed in Redis until it expired (PutLayerMeta keeps the newer generation).
        // Only the bump option is handed over (whoever enqueued is waiting for ?v= to change). If its own row is no longer building, do nothing (same as build_superseded below).
        const newer = await First<{ generation: number; effective_strategy: EffectiveStrategy }>(
            `SELECT generation, effective_strategy FROM $T{materialized_queries} WHERE layer_id = $1 AND status = 'active' AND generation > $2`,
            [layer_id, generation], client)
        if (newer) {
            const skipped = await Query<{ id: string }>({
                text: `UPDATE $T{materialized_queries} SET status = 'stale', updated_at = clock_timestamp()
                       WHERE id = $1 AND layer_id = $2 AND generation = $3 AND status = 'building' RETURNING id`,
                values: [materialized_query_id, layer_id, generation],
            }, client)
            // If a refresh piggybacked while waiting (data.merged), the later generation's CTAS may have read data from before that refresh, so enqueue a new generation again
            // (a piggyback earlier than the later generation costs one extra CTAS). The generation does not go backwards (it does not build with its own generation).
            // If the later generation is direct, do not enqueue (direct reads the source table; enqueueing would turn it back into cache). The bump option is handed to the re-enqueued job.
            const requeue = !_.isEmpty(skipped) && data.merged === true && newer.effective_strategy === "cache"
            const next = requeue ? await First<{ id: string; generation: number }>(
                `INSERT INTO $T{materialized_queries} (layer_id, generation, effective_strategy, status)
                 SELECT $1, COALESCE(pg_catalog.max(generation), 0) + 1, 'cache', 'building' FROM $T{materialized_queries} WHERE layer_id = $1
                 RETURNING id, generation`, layer_id, client) : null
            if (next) {
                await client.query("COMMIT")
                // If the connection target was switched, do not enqueue (the queue was emptied by the switch; GC marks the row error as a lost job)
                if (!DbSwitchedSinceStart()) {
                    await EnqueueLayerBuild({
                        layer_id, generation: next.generation, materialized_query_id: next.id, bump_cache_buster: data.bump_cache_buster === true,
                    })
                }
                console.info("[ProcessLayerBuildJob]", "requeued a build as a new generation because a refresh was merged while waiting", layer_id, generation, next.generation)
                return
            }
            const bump = !_.isEmpty(skipped) && data.bump_cache_buster === true
            if (bump) {
                await Query({
                    text: `UPDATE $T{map_configs} SET cache_buster = (cache_buster::int + 1)::text, updated_at = clock_timestamp() WHERE layer_id = $1`,
                    values: [layer_id],
                }, client)
            }
            await client.query("COMMIT")
            // Delete the meta of the previous cache_buster (the next tile rebuilds it from PG; if the connection target was switched, Redis is not touched; same as commitLayerBuild)
            if (bump && !DbSwitchedSinceStart()) { await _.swallow(() => DeleteLayerMeta(layer_id)) }
            console.info("[ProcessLayerBuildJob]", "skipped a build because a newer generation is already active", layer_id, generation, newer.generation)
            return
        }

        const built = await finalizeLayerBuild(client, {
            layerId: layer_id, materializedQueryId: materialized_query_id, generation,
            sql: mc.sql_text, values: mc.sql_values ?? [], effectiveStrategy: "cache", geomColumn: mc.geom_column,
            rowEstimateHint: null, pgRole: mc.pg_role, searchPath: mc.search_path ?? null, bumpCacheBuster: data.bump_cache_buster === true,
        })
        await commitLayerBuild(client, layer_id, built)
    } catch (e) {
        await _.swallow(() => client.query("ROLLBACK"))
        const err = await toLayerError(e)
        // The row of the generation to build is no longer building (deleted, GC marked it error, or a row of another DB): nothing to record and nothing to redo
        if (err.reason === "build_superseded" || IsDbSwitchedError(e)) {
            console.info("[ProcessLayerBuildJob]", "skipped a build that is no longer pending", layer_id, generation)
            return
        }
        try {
            // Only to my own building row (writing by id alone would rewrite a different layer's row in the new DB after a DB switch)
            const failed = await Query<{ id: string }>({
                text: `UPDATE $T{materialized_queries} SET status = 'error', error_message = $1, updated_at = clock_timestamp()
                       WHERE id = $2 AND layer_id = $3 AND generation = $4 AND status = 'building' RETURNING id`,
                values: [err.message, materialized_query_id, layer_id, generation],
            })
            // Keep serving the previous generation and show "could not rebuild; still the previous generation".
            // Only when there is a served previous generation older than this one (not set for a failure of the first build, or a failure after a later generation finished first).
            if (!_.isEmpty(failed)) {
                await Query({
                    text: `UPDATE $T{map_configs} SET last_build_failed_at = clock_timestamp()
                           WHERE layer_id = $1 AND deleted_at IS NULL
                             AND EXISTS (SELECT 1 FROM $T{materialized_queries} a WHERE a.layer_id = $1 AND a.status = 'active' AND a.generation < $2)`,
                    values: [layer_id, generation],
                })
            }
        } catch (updateErr) {
            console.error("[ProcessLayerBuildJob]", "failed to record error status", updateErr)
        }
        throw err
    } finally {
        await _.swallow(() => client.end())
    }
}

/**
 * Deletes the layer's PMTiles export records (GET /pmtiles looks at the pmtiles_exports rows; files remain as orphans; same as PurgeLayerObjects).
 * A row being exported (building) is made error and then its hold is released (ReleaseHeldTable releases inside the `build:` lock and deletes the table if it was a generation left by a rebuild).
 * It used to delete rows holding a hold outside the lock too, leaving the held table as an orphan nobody releases.
 * If client is passed, it runs inside that transaction (the marking of the GC cycle; the caller holds the build lock): it COMMITs or ROLLBACKs with the marking,
 * and does not borrow another connection from the pool (it used to borrow while holding the marking's connection, so with max_connection 1 it stopped waiting for its own connection).
 */
const forgetPmtilesExports = async (layerId: string, client?: pgClient): Promise<void> => {
    // Release the hold without waiting for the build lock (at startup the worker is started after this; if it cannot be taken, the hold stays on the error row and GC's dropLostHolds releases it)
    const building = await Rows<{ id: string }>(
        `UPDATE $T{pmtiles_exports} SET status = 'error', error_message = 'superseded: the layer is rebuilt with the login connection (strict mode)', updated_at = clock_timestamp()
         WHERE layer_id = $1 AND status = 'building' RETURNING id`, layerId, client) ?? []
    // When client is given, the caller holds the build lock, so it cannot be released here (GC's dropLostHolds releases it)
    if (!client) {
        for (const b of building) { await ReleaseHeldTable("pmtiles_exports", b.id, undefined, { try: true }) }
    }
    await Query({ text: `DELETE FROM $T{pmtiles_exports} WHERE layer_id = $1 AND held_table IS NULL`, values: [layerId] }, client)
}

/** Whether the layer can be run over a login connection in strict mode (served). false if it throws (not in roles, or no role). */
export const ServableInStrict = (pgRole: string | null): boolean => {
    try {
        return UsesRoleLogin(pgRole)
    } catch {
        return false
    }
}

/**
 * Once at startup in strict mode: among layers that run pg_role over the login connection, rebuilds those whose current generation was not built over the login connection
 * (built in simple mode, or before builds recorded it). Simple-mode contents may have been read by user code that got back to the tile-server's connection role.
 * - cache: enqueues an async rebuild (cache_buster is raised when it finishes; RefreshLayer; the previous contents are served until then).
 *   Records of PMTiles exported with the previous contents are deleted (GET /pmtiles can no longer fetch them).
 * - direct: contents are read every time tiles are built, so cache_buster is raised so the previous contents in tile caches (LocalFS, browsers, CDN) are no longer fetched.
 * Layers that cannot be run over the login connection in strict mode (no pg_role, the connection user itself, or a pg_role not in roles; tiles are 403) are not rebuilt;
 * only their PMTiles records are deleted and cache_buster is raised (once per generation: unservable_bumped). However many tile-servers there are, only one raises direct
 * (built_with_login is checked in the same statement), and cache is merged into a waiting job (findWaitingBuild in RefreshLayer).
 */
export const RebuildLayersForRoleLogin = async (opts: { marksOnly?: boolean } = {}): Promise<void> => {
    if (GetSqlMode() !== "strict") {
        // When started in simple mode, clear the "built over the login connection" flag of the current generation. Tiles baked during simple mode (LocalFS) and contents read
        // may have been with the connection role's privileges, so when going back to strict mode both direct and cache are picked up for rebuild
        // (it used to do nothing during simple mode, so with strict -> simple -> strict the direct flag stayed true).
        const unmarked = await First<{ n: number }>(
            `WITH u AS (UPDATE $T{materialized_queries} SET built_with_login = false, unservable_bumped = false, updated_at = clock_timestamp()
                        WHERE status = 'active' AND (built_with_login IS TRUE OR unservable_bumped IS TRUE) RETURNING 1)
             SELECT pg_catalog.count(*)::int AS n FROM u`)
        if (unmarked?.n) { console.info("[LAYERS]", `simple mode: ${unmarked.n} layer(s) will be rebuilt when switching back to strict mode`) }
        return
    }
    const rows = await Rows<{ layer_id: string; pg_role: string | null; effective_strategy: EffectiveStrategy; unservable_bumped: boolean | null }>(
        `SELECT mq.layer_id, mc.pg_role, mq.effective_strategy, mq.unservable_bumped
         FROM $T{materialized_queries} mq JOIN $T{map_configs} mc ON mc.layer_id = mq.layer_id
         WHERE mq.status = 'active' AND mc.deleted_at IS NULL AND mq.built_with_login IS NOT TRUE`) ?? []
    let rebuilt = 0
    let bumped = 0
    let deferred = 0
    for (const row of rows) {
        // Layers that cannot be served (no role, or a pg_role not in roles; tiles are 403) are not rebuilt, but PMTiles exported with the previous contents are made unfetchable,
        // and cache_buster is raised so the webui does not fetch the previous contents left under `?v=` immutable (it used to only skip them,
        // so PMTiles exported in simple mode could be fetched without authentication). built_with_login is not set (rebuild when a role is added). Once raised, unservable_bumped is set
        // and it is not raised again at the next startup or switch (it used to be raised at every startup, advancing updated_at too).
        const servable = ServableInStrict(row.pg_role)
        if (!servable && row.unservable_bumped) { continue }
        // From the GC cycle only the marking (cache rebuilds were enqueued at startup or switch; a layer that keeps failing is not re-enqueued every cycle)
        if (opts.marksOnly && servable && row.effective_strategy === "cache") { continue }
        try {
            // Also make PMTiles exported with the previous contents unfetchable (both cache and direct; direct layers' exports are also simple-mode contents, and it used to delete only cache).
            // A row being exported releases its hold before deletion. From the cycle, call it only on the pass that was able to set the marking (below):
            // while the lock cannot be taken, do not touch exports started after strict mode began.
            if (!opts.marksOnly) { await forgetPmtilesExports(row.layer_id) }
            if (servable && row.effective_strategy === "cache") {
                await RefreshLayer(row.layer_id, { mode: "async", bump_cache_buster: true })
                rebuilt++
                continue
            }
            // direct (and layers that cannot be served): raise cache_buster. The marking is inside the build lock (the same "build lock -> row" order as a rebuild).
            // The lock is taken without waiting, and if not taken it is left to the next startup or switch (at startup the worker is started after this,
            // so waiting for another machine's rebuild or a sync PATCH just after startup kept the worker from starting). No marking is set, so it is picked up next time.
            const client = await Client(true)
            try {
                if (!await LockLayerBuild(client, row.layer_id, { try: true })) {
                    deferred++
                    continue
                }
                // Both flags are checked in the same statement (however many tile-servers there are, only one raises)
                const marked = await First<{ layer_id: string }>(
                    servable
                        ? `UPDATE $T{materialized_queries} SET built_with_login = true, updated_at = clock_timestamp()
                           WHERE layer_id = $1 AND status = 'active' AND built_with_login IS NOT TRUE RETURNING layer_id`
                        : `UPDATE $T{materialized_queries} SET unservable_bumped = true, updated_at = clock_timestamp()
                           WHERE layer_id = $1 AND status = 'active' AND built_with_login IS NOT TRUE AND unservable_bumped IS NOT TRUE RETURNING layer_id`,
                    row.layer_id, client)
                if (marked) {
                    await Query({
                        text: `UPDATE $T{map_configs} SET cache_buster = (cache_buster::int + 1)::text, updated_at = clock_timestamp() WHERE layer_id = $1`,
                        values: [row.layer_id],
                    }, client)
                    // From the cycle, on the pass that set the marking, run it here inside the same transaction as the marking. If it fails, ROLLBACK with the marking and pick it up again next cycle
                    // (calling after COMMIT would leave only the marking on failure and the previous contents' PMTiles fetchable and never picked up again). The build lock is held,
                    // so the holds of exports in progress are not released and stay on the error row; GC's dropLostHolds releases them.
                    if (opts.marksOnly) { await forgetPmtilesExports(row.layer_id, client) }
                }
                await client.query("COMMIT")
                if (marked) {
                    await _.swallow(() => DeleteLayerMeta(row.layer_id))
                    bumped++
                }
            } finally {
                await RollbackAndRelease(client)
            }
        } catch (e) {
            // If the connection target was switched, the remaining layers stop for the same reason, so leave without recording per row
            if (IsDbSwitchedError(e)) { throw e }
            console.error("[LAYERS]", "failed to rebuild a layer for the login connection", row.layer_id, (e as Error)?.message)
        }
    }
    if (rebuilt || bumped) {
        console.info("[LAYERS]", `strict mode: queued ${rebuilt} cache layer rebuild(s) and bumped ${bumped} direct layer(s) built without the login connection`)
    }
    if (deferred) { console.info("[LAYERS]", `strict mode: ${deferred} layer(s) are being rebuilt; their marks are left for the next start or switch`) }
}

/**
 * Rebuilds the generation of cache tables with an older name (cache_{layer_id}) (once at startup). pg_class is readable by anyone, so keeping the older name
 * exposes layer_id and lets the contents be read through unauthenticated /tiles. Rebuilding makes a new generation with a random name, and GC drops the previous name after a grace.
 * It used to RENAME in place, but then the predictable name cache_{layer_id} became free at once, and another role that can CREATE in the dedicated schema
 * took it, and a tile still reading with an old LayerMeta (another process) read that table (same shape as the deferred drop). A table with a different owner is also moved to rebuilding.
 */
export const RenameLegacyCacheTables = async (): Promise<void> => {
    const rows = await Rows<{ layer_id: string; pg_role: string | null }>(
        `SELECT mq.layer_id, mc.pg_role FROM $T{materialized_queries} mq JOIN $T{map_configs} mc ON mc.layer_id = mq.layer_id
         WHERE mq.status = 'active' AND mc.deleted_at IS NULL AND mq.cache_table_name = 'cache_' || mq.layer_id`) ?? []
    let queued = 0
    for (const { layer_id, pg_role } of rows) {
        // Layers that cannot be served in strict mode are not enqueued (the rebuild fails with 403, and enqueueing it at every startup or switch set last_build_failed_at.
        // Tiles are 403 too, so even if the old name remains it is not read.)
        if (GetSqlMode() === "strict" && !ServableInStrict(pg_role)) { continue }
        try {
            await RefreshLayer(layer_id, { mode: "async" })
            queued++
        } catch (e) {
            if (IsDbSwitchedError(e)) { throw e }
            console.error("[LAYERS]", "failed to queue a rebuild of a legacy cache table", layer_id, (e as Error)?.message)
        }
    }
    if (queued) { console.info("[LAYERS]", `queued ${queued} rebuild(s) of legacy cache table(s)`) }
}
