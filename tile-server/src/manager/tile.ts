import pg, { escapeIdentifier } from "pg"
import { promisify } from "node:util"
import { gzip } from "node:zlib"
import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import type { LayerVisibility } from "kazamap-shared/types"
import { First, PoolCounts, Query, TenantLocal, pgClient } from "kazamap-shared/helpers/db"
import { BuildLayerMeta, DeleteLayerMeta, GetLayerMeta, LAYER_META_VERSION, LayerParamHash, LayerMetaRevision, PutLayerMetaIfAbsent, LayerMeta, UniformSridOf } from "./layer_meta"
import { AssertServableRole, CacheTableRef, CoverageSimplifyAvailable, GeosVersion, LayerError, PgErrorCode, PostgisSchema, SridFromTypmod, TileSource, swapCacheTable, tileSourceFrom, tileSourceValues, toLayerError, withReadRole } from "./layer_sql"
import { ParamsSchema } from "./params_schema"
import { GetCachedTile, PutCachedTile, TileCacheKey, TileCachePurgeMark } from "./local_cache"
import { EnqueueTilePrefetch, TilePrefetchJobData } from "./queue"
import { TouchLayer } from "./layer_access"
import { TenantCacheMark, TenantCacheScopedKey } from "./tenant_scope"
import { ApplyTileGrantHeaders, AssertTileAccess, TileAccess } from "./tile_token"
import { type LonLatBoxes, NarrowerBoxes } from "kazamap-shared/helpers/lonlat_box"

// Builds and serves MVT tiles: the tile SQL (simplification, bbox filter, dynamic filters, label points), the in-flight sharing,
// LocalFS caching, neighbor prefetch, and the helpers PMTiles export and seed share (TilesWithData, DataBbox, BuildSeedSnapshot).
// User SQL always runs inside withReadRole (the layer's pg_role and search_path).
//
// MVT format constant (tile extent; the same for every zoom, no per-layer setting)
export const MVT_EXTENT = 4096
// ST_AsMVTGeom buffer (width kept outside the tile, 1/16 of the extent). The filter range is widened by the same amount (TileBoundsSelect)
export const MVT_BUFFER = 256
// The ST_Simplify tolerance is "one pixel": the full Web Mercator span divided by the pixels across (512 * 2^z).
// MapLibre vector sources draw a tile at 512px by default; dividing by 256 would thin to 2 screen pixels and make circles jagged.
const WEB_MERCATOR_SPAN = 40075016.685578488
const WEB_MERCATOR_HALF = WEB_MERCATOR_SPAN / 2
const TILE_PIXELS = 512

export const SimplifyToleranceForZoom = (z: number): number => WEB_MERCATOR_SPAN / (TILE_PIXELS * Math.pow(2, z))

export interface TileResult {
    /** gzipped MVT. An empty tile stays 0 bytes (not compressed) */
    buffer: Buffer | null
    headers: Record<string, string>
}

/**
 * Chooses cache headers from `?v={cache_buster}` (describes TileCacheHeaders below). immutable (1 year) only when `v` equals the
 * current cache_buster. Otherwise an old generation could stay for a year under a new `?v=` when it races a stale metadata
 * write-back, and anyone could make a CDN store tiles under an arbitrary `?v=`. A different `v` gets the same short lifetime as no `v`.
 */
/**
 * Query prefix of dynamic filters in tile URLs (`?q_pref=13` -> `pref` in params_schema).
 * Queries without `q_` (`v`, `colors` and so on) are reserved by kazamap; unknown ones are dropped at the entry.
 */
export const TILE_FILTER_QUERY_PREFIX = "q_"

/**
 * Query flag that skips cache writes (`?no_store=1`). Raster seeds to an external destination set it so the `.pbf` the worker reads
 * does not pile up in LocalFS and push out the serving cache (MVT seeds to an external destination do not write LocalFS either).
 * A cached tile is still read; otherwise it is only built, not stored, and no prefetch is queued.
 */
export const TILE_NO_STORE_QUERY = "no_store"

/** Options of RenderTile and GetTile. store: false skips the cache write (TILE_NO_STORE_QUERY) */
export interface RenderTileOptions {
    store?: boolean
}

export const TileCacheHeaders = (v: unknown, paramHash: string, cacheBuster: string): Record<string, string> => {
    if (!_.isNil(v) && String(v) === cacheBuster) {
        return { "Cache-Control": "public, max-age=31536000, immutable" }
    }
    return {
        "Cache-Control": "public, max-age=60, must-revalidate",
        "ETag": `"${paramHash}"`,
    }
}

/**
 * On a Redis miss, rebuilds LayerMeta from PG (`map_configs`, `materialized_queries`) and writes it back to Redis (cache-aside).
 * Tiles read from a source chosen by effective_strategy (direct: a subquery of the saved SQL; cache: the cache table; TileSource in layer_sql.ts).
 */
export const RebuildLayerMetaFromPg = async (layerId: string): Promise<LayerMeta> => {
    // Deletion count before reading (if it is deleted after reading, nothing is written back)
    const revision = await LayerMetaRevision(layerId)
    // Reads the layer row and the served generation in one statement, so a rebuild in between cannot mix an old cache_buster with a
    // new generation (also one round trip less)
    const mc = await First<AnyObject>(
        `SELECT mc.sql_text, mc.sql_values, mc.geom_column, mc.cache_buster, mc.params_schema, mc.style, mc.pg_role, mc.search_path, mc.epoch, mc.simplify,
                mc.label_columns, mc.columns, mc.visibility, mc.srid, mc.srid_uniform,
                mq.generation, mq.effective_strategy, mq.cache_table_name, mq.cache_table_schema
         FROM $T{map_configs} mc
         LEFT JOIN $T{materialized_queries} mq ON mq.layer_id = mc.layer_id AND mq.status = 'active'
         WHERE mc.layer_id = $1 AND mc.deleted_at IS NULL`,
        layerId,
    )
    if (!mc) { throw new LayerError("not_found", 404, `layer "${layerId}" not found`) }
    if (_.isNil(mc.generation)) { throw new LayerError("not_found", 404, `layer "${layerId}" has no active build yet`) }

    const meta = BuildLayerMeta({
        epoch: mc.epoch,
        cache_buster: mc.cache_buster,
        generation: mc.generation,
        effective_strategy: mc.effective_strategy,
        cache_table: mc.cache_table_name,
        cache_schema: mc.cache_table_schema,
        pg_role: mc.pg_role ?? null,
        search_path: mc.search_path ?? null,
        visibility: mc.visibility,
        mapconfig: {
            sql: mc.sql_text,
            values: mc.sql_values ?? [],
            geom_column: mc.geom_column,
            style: mc.style,
            params_schema: mc.params_schema,
            simplify: mc.simplify ?? null,
            label_columns: mc.label_columns ?? null,
            columns: mc.columns ?? null,
            uniform_srid: UniformSridOf(mc),
        },
        last_refreshed_at: null,
    })
    // Written back only if absent and with a short lifetime, so a rebuild, bump or delete after reading is never overwritten with old metadata
    return PutLayerMetaIfAbsent(layerId, meta, revision)
}

/**
 * SRID of the geometry column (from the type modifier `geometry(Point,6668)`; null without one) and whether it is a geographic CRS.
 * With a type modifier every row has that SRID, so the tile range can be transformed to it and filtered with `t.geom && range`
 * (the GiST index works). Without one (computed geometries and the like) SRIDs may be mixed, so the geometry is transformed to 3857 first.
 */
interface GeomShape {
    srid: number | null
    geographic: boolean
}

interface FeatureShape {
    columns: string[]
    /** Type OIDs in the same order as columns (for vector_layers fields in PMTiles metadata; FeatureFieldTypes) */
    columnTypes: number[]
    geom: GeomShape
}

// SECURITY (tenant isolation): per context (tenant and connection generation). layer_id is per tenant DB, so another tenant's
// column list for the same layer_id is never used.
const featureColumnsOf = TenantLocal(() => new Map<string, FeatureShape>())
const FEATURE_COLUMNS_CACHE_LIMIT = 200
// epoch is included (after delete or GC, a layer rebuilt with the same layer_id starts again at generation 1), and so is the source table
// (a seed snapshot has the same generation as its direct layer but holds geometry in 3857; seed.ts).
const featureColumnsKey = (source: TileSource, generation: number) => `${source.layerId}:${source.epoch}:${generation}:${source.cacheTable ?? ""}`

const forgetFeatureColumns = (source: TileSource, generation: number) => { featureColumnsOf().delete(featureColumnsKey(source, generation)) }

/**
 * uniformSrid: the SRID used without a type modifier (checked at build time that every row has it; TileSource.uniformSrid).
 * Without both, srid is null (SRIDs may be mixed, so geometry is transformed before comparing; GiST does not help).
 */
const resolveGeomShape = async (client: pgClient, field: pg.FieldDef | undefined, postgis: string, uniformSrid: number | null): Promise<GeomShape> => {
    const srid = SridFromTypmod(field?.dataTypeModifier) ?? uniformSrid
    if (_.isNil(srid) || srid === 3857) { return { srid, geographic: false } }
    // If it cannot be looked up, treat it as not geographic (geometry is then just transformed before comparing)
    const row = await _.swallow(() => First<{ geographic: boolean }>(
        `SELECT proj4text OPERATOR(pg_catalog.~~) '+proj=longlat%' AS geographic FROM ${postgis}.spatial_ref_sys WHERE srid = $1`, srid, client))
    return { srid, geographic: row?.geographic === true }
}

/**
 * Column list of the source (TileSource) without geom_column, and the geometry column's SRID (GeomShape). Columns must be listed
 * explicitly: leaving the original geometry column in the rows passed to ST_AsMVT would add it as a geometry-typed attribute.
 * Cached loosely in process memory (an atomic swap brings a new generation, so the key changes and the cache follows).
 * For direct the columns can change when the user changes the table (unlike a VIEW, `SELECT *` is expanded every time), so a failed
 * tile build drops the entry (forgetFeatureColumns) and the next request reads it again.
 * SECURITY (SQL): client is the connection inside withReadRole or withLayerSql (reads as the pg_role) and must always be given.
 * Without it Query would run user SQL on a connection it borrows itself (outside the transaction, with no cleanup).
 * Even a LIMIT 0 statement runs user functions while planning, and a caught failure reading spatial_ref_sys leaves the transaction
 * aborted, so callers wrap this in a savepoint.
 */
const getFeatureColumns = async (client: pgClient, source: TileSource, geomColumn: string, generation: number, postgis: string): Promise<FeatureShape> => {
    const cacheKey = featureColumnsKey(source, generation)
    const featureColumnsCache = featureColumnsOf()
    const cached = featureColumnsCache.get(cacheKey)
    if (cached) { return cached }

    // SECURITY (SQL): user SQL is never rewritten ($T{ and the like; expandSchema: false). direct binds sql_values to $1..$n
    const res = await Query({
        text: `SELECT * FROM ${tileSourceFrom(source)} AS t LIMIT 0`, values: tileSourceValues(source) as any[], expandSchema: false,
        // SECURITY (SQL): extended protocol even without values, so PG accepts only one statement (even if saved SQL or a direct DB edit
        // turned it into several). When changing: keep queryMode "extended" for user SQL.
        queryMode: "extended",
    }, client, true) as pg.QueryResult
    const fields = res.fields ?? []
    const shape: FeatureShape = {
        columns: fields.filter(f => f.name !== geomColumn).map(f => f.name),
        columnTypes: fields.filter(f => f.name !== geomColumn).map(f => f.dataTypeID),
        geom: await resolveGeomShape(client, fields.find(f => f.name === geomColumn), postgis, source.uniformSrid ?? null),
    }

    if (featureColumnsCache.size >= FEATURE_COLUMNS_CACHE_LIMIT) {
        const oldestKey = featureColumnsCache.keys().next().value
        if (oldestKey) { featureColumnsCache.delete(oldestKey) }
    }
    featureColumnsCache.set(cacheKey, shape)
    return shape
}

/**
 * SECURITY (column exposure): columns put in tiles: the source's columns (without the geometry column) limited to source.columns
 * (map_configs.columns); null means all. The column cache (featureColumnsOf) keeps all source columns and is narrowed on use, because
 * columns can change by a settings-only PATCH without a new generation and so is not part of the cache key. Names missing from the
 * source are dropped (checked on create and PATCH; this only happens when a table column disappears later).
 */
const tileShapeOf = (shape: FeatureShape, source: TileSource): FeatureShape => {
    if (!source.columns) { return shape }
    const keep = shape.columns.map(c => source.columns!.includes(c))
    return {
        ...shape,
        columns: shape.columns.filter((_c, i) => keep[i]),
        columnTypes: shape.columnTypes.filter((_t, i) => keep[i]),
    }
}

/** Type OIDs that ST_AsMVT stores as numbers or booleans (everything else, numeric included, becomes a string) */
const MVT_NUMBER_TYPE_OIDS = [20, 21, 23, 700, 701]
const MVT_BOOLEAN_TYPE_OIDS = [16]
/** ST_AsMVT expands jsonb columns into their keys (the column name does not appear), so they are not listed in fields. json is not expanded and goes in as a string under the column name */
const MVT_EXPANDED_TYPE_OIDS = [3802]

/**
 * Names and types of tile attributes (the TileJSON vector_layers fields shape: `String`, `Number`, `Boolean`), written to metadata by
 * PMTiles export. Returned only while the column list is cached (it is after one tile was built; no extra query). Otherwise null.
 */
export const FeatureFieldTypes = (source: TileSource, generation: number): Record<string, string> | null => {
    const cached = featureColumnsOf().get(featureColumnsKey(source, generation))
    if (!cached) { return null }
    const shape = tileShapeOf(cached, source)
    const fields: Record<string, string> = {}
    shape.columns.forEach((name, i) => {
        const oid = shape.columnTypes[i]
        if (MVT_EXPANDED_TYPE_OIDS.includes(oid)) { return }
        fields[name] = MVT_NUMBER_TYPE_OIDS.includes(oid) ? "Number" : MVT_BOOLEAN_TYPE_OIDS.includes(oid) ? "Boolean" : "String"
    })
    return fields
}

/**
 * SECURITY (SQL): dynamic filters from `params_schema` (an allow-list; describes buildDynamicFilters below). Only allowed columns and
 * operators (`eq`, `in`) are built, always with bound parameters; values are never put into the SQL text.
 * Unknown query parameters and operators that are not allowed are silently ignored (safe default).
 * Comparisons run inside the layer's search_path, so they are qualified as `OPERATOR(pg_catalog.=)`: pg_catalog has no
 * `=(varchar, varchar)`, so an operator placed in a schema on the path would be chosen. IN cannot be qualified, so it is expanded to ORs of `=`.
 * Columns of extension types (citext and the like) have no operator in pg_catalog, and filtering on them fails.
 * When changing: keep column names from params_schema only (escaped) and values bound.
 */
interface DynamicFilters {
    clause: string
    values: unknown[]
    applied: AnyObject
}

const buildDynamicFilters = (paramsSchema: ParamsSchema, query: AnyObject, startIndex: number): DynamicFilters => {
    const clauses: string[] = []
    const values: unknown[] = []
    const applied: AnyObject = {}
    let idx = startIndex

    for (const [key, entry] of Object.entries(paramsSchema ?? {})) {
        const raw = query?.[key]
        if (_.isNil(raw) || raw === "") { continue }
        const col = escapeIdentifier(entry.column)

        const asList = Array.isArray(raw) ? raw.map(String) : String(raw).includes(",") ? String(raw).split(",").map(s => s.trim()) : null
        if (entry.operators?.includes("in") && asList) {
            const list = asList.filter(s => s !== "")
            if (_.isEmpty(list)) { continue }
            const placeholders = list.map(() => `t.${col} OPERATOR(pg_catalog.=) $${idx++}`)
            clauses.push(`(${placeholders.join(" OR ")})`)
            values.push(...list)
            applied[key] = list
        } else if (entry.operators?.includes("eq")) {
            clauses.push(`t.${col} OPERATOR(pg_catalog.=) $${idx++}`)
            values.push(Array.isArray(raw) ? String(raw[0]) : String(raw))
            applied[key] = raw
        }
    }

    return { clause: clauses.map(c => `AND ${c}`).join(" "), values, applied }
}

/**
 * The tile SQL (describes buildTileSql below). `ST_Simplify` is always applied before `ST_AsMVTGeom`; geometry not in 3857 is `ST_Transform`ed.
 * Simplification uses preserveCollapsed (third argument true): polygons and lines smaller than the tolerance (1 px) are not turned into
 * NULL but kept collapsed (a 3-point ring for a polygon, the two ends for a line). Otherwise most small shapes (for example 5 m tree
 * crowns at z14) would disappear. Only what collapses on the ST_AsMVTGeom grid (1/8 px) is dropped at the end. The same for every layer and zoom.
 * Shapes whose bbox is smaller than the tolerance in both directions are not simplified (collapsed triangles vanish easily on the grid).
 * When a simplified shape vanishes on the grid, the unsimplified shape is used instead (mvtGeomKeep).
 * A layer with simplify: "coverage" instead runs `st_coveragesimplify(geom, tol, true) OVER ()`, simplifying the polygons touching the
 * tile range (with margin) together as one coverage: shared edges are simplified once, so no gaps or overlaps appear at boundaries
 * (and the seams between tiles match). The cost depends on the number of vertices in the window instead (10-20x at z8; tens of
 * seconds at z0-z2 when a whole country fits in one tile). Non-polygon rows (points, lines) use the default simplification. The SRID
 * is lost, so st_setsrid restores it. Connections with GEOS older than 3.12 fall back to the default (coverageSimplifyFor).
 * The SRID is not kept in LayerMeta (Redis) but taken from the geometry column's type modifier (getFeatureColumns, once per generation).
 * The range filter applies `&&` to the geometry column itself so the GiST index of the user table or cache table works (transforming
 * geometry before comparing defeats the index and transforms every row for every tile). The range is the tile plus the ST_AsMVTGeom
 * buffer margin (bounds.envelope; TileBoundsSelect):
 * - 3857: compared as is (cache layers build their cache tables in 3857; swapCacheTable)
 * - geographic CRS (4326, 6668 and so on): the tile range is transformed to that SRID. A Mercator rectangle is still a rectangle in
 *   lon/lat, so the four corners are enough
 * - anything else (plane rectangular coordinate systems and the like) and columns without a type modifier: geometry is transformed to 3857
 *   before comparing. Projected CRSs break outside their area of use (the z1 range in 6677 becomes Infinity), so the range cannot be
 *   transformed instead. Columns without a type modifier may mix SRIDs.
 * Parameters: direct's `$1..$n` are sql_values (user SQL is used as is, so they are not renumbered). The tile range (xmin / ymin /
 * xmax / ymax), tolerance and layer name follow (base + 1..base + TILE_PARAM_COUNT), then the dynamic filters (startIndex of buildDynamicFilters).
 * SECURITY (SQL, function overloading): PostGIS functions are called with argument types that exactly match their definitions.
 * Even when qualified, someone who can CREATE in the PostGIS schema could add a same-named function with an exact type match
 * (for example `st_asmvtgeom(geometry, geometry, int)`, where the real one needs an implicit cast to box2d), and it would be chosen.
 * The range is computed and passed to st_makeenvelope instead of using ST_TileEnvelope (which would be called with defaulted arguments).
 * st_asmvt (anyelement) cannot be protected this way, so CREATE on the PostGIS schema is checked and warned about at startup
 * (WarnPostgisSchemaAcl). When changing: keep exact argument types and schema-qualified calls.
 */
/** Suffix of the MVT layer for polygon label points (`<layer_id>:label`; the same value as LABEL_LAYER_SUFFIX in shared/style/labels.ts, which tile-server does not import) */
export const LABEL_LAYER_SUFFIX = ":label"

/** Number of parameters the tile SQL uses after sql_values (4 for the range, tolerance, layer name) */
const TILE_PARAM_COUNT = 6

/** Tile range (EPSG:3857; the same computation as ST_TileEnvelope's default bounds) */
const tileBounds = (z: number, x: number, y: number): [number, number, number, number] => {
    const size = WEB_MERCATOR_SPAN / 2 ** z
    const xmin = -WEB_MERCATOR_HALF + x * size
    const ymax = WEB_MERCATOR_HALF - y * size
    return [xmin, ymax - size, xmin + size, ymax]
}

/**
 * The two rectangles of a tile range (EPSG:3857; columns of `bounds`). `tile` is the tile itself, passed to ST_AsMVTGeom; `envelope`,
 * used for filtering (tileGeomFilter), is widened on every side by the buffer (MVT_BUFFER / MVT_EXTENT = 1/16 of the width), the same as
 * `ST_TileEnvelope(..., margin => 256/4096)`. Filtering by `tile` alone would miss features only in the margin (points at a neighbor's
 * edge, line widths, polygon rims), and they would be cut at tile edges. xmin ... ymax are SQL expressions (parameters or columns).
 * The data check (TilesWithData) and the seed snapshot (BuildSeedSnapshot) filter the same way: a check narrower than the tile would
 * skip tiles and rows that should appear (a snapshot covers min_zoom tiles, so its margin is wider than one tile's, never narrower).
 */
export const TileBoundsSelect = (postgis: string, xmin: string, ymin: string, xmax: string, ymax: string): string =>
    `${postgis}.st_makeenvelope(${xmin}, ${ymin}, ${xmax}, ${ymax}, 3857::int4) AS tile,
            ${TileEnvelopeSql(postgis, xmin, ymin, xmax, ymax)} AS envelope`

/**
 * Expression for the same rectangle as `bounds.envelope` (TileBoundsSelect), for filtering by range without going through a CTE column.
 * With `table CROSS JOIN bounds`, `geom && bounds.envelope` is a join condition, and if another column has a B-tree index the planner
 * may read every row through it and drop rows with `&&` (slow, since large shapes are detoasted row by row). An expression of values
 * (parameters) only is a constant and becomes a GiST index condition.
 */
export const TileEnvelopeSql = (postgis: string, xmin: string, ymin: string, xmax: string, ymax: string): string => {
    const margin = `(((${xmax}) - (${xmin})) * ${MVT_BUFFER / MVT_EXTENT}::float8)`
    // x is clamped to the world (+-WEB_MERCATOR_HALF): at z0 and z1 a range widened east and west would wrap past 180 degrees when
    // transformed to lon/lat, the bbox would flip (like "168.75 to -168.75") and most rows of the tile would be missed. y can exceed
    // it and still stays within latitude +-85.9.
    return `${postgis}.st_makeenvelope(GREATEST((${xmin}) - ${margin}, ${-WEB_MERCATOR_HALF}::float8), (${ymin}) - ${margin},
                                      LEAST((${xmax}) + ${margin}, ${WEB_MERCATOR_HALF}::float8), (${ymax}) + ${margin}, 3857::int4)`
}

/**
 * The geometry expression in 3857 and the filter on the tile range (`bounds.envelope`, the rectangle with margin; TileBoundsSelect),
 * in the three cases described above buildTileSql. The tile SQL, the data check (TilesWithData) and the seed snapshot all use it,
 * because a check narrower than the tile would skip tiles that should appear.
 */
const tileGeomFilter = (geomColumn: string, shape: FeatureShape, postgis: string): { geomExpr: string, bboxFilter: string } => {
    // SECURITY (SQL): PostGIS functions and operators are schema-qualified, because search_path is set for the user's SQL (PostgisSchema)
    const fn = (name: string) => `${postgis}.${name}`
    const geom = `t.${escapeIdentifier(geomColumn)}`
    const { srid, geographic } = shape.geom
    const geomExpr = srid === 3857 ? geom
        : _.isNil(srid) ? `CASE WHEN ${fn("st_srid")}(${geom}) = 3857 THEN ${geom} ELSE ${fn("st_transform")}(${geom}, 3857) END`
            : `${fn("st_transform")}(${geom}, 3857)`
    const bboxFilter = srid === 3857 ? `${geom} OPERATOR(${postgis}.&&) bounds.envelope`
        : geographic ? `${geom} OPERATOR(${postgis}.&&) ${fn("st_transform")}(bounds.envelope, ${Number(srid)})`
            : `${geomExpr} OPERATOR(${postgis}.&&) bounds.envelope`
    return { geomExpr, bboxFilter }
}

const buildTileSql = (source: TileSource, geomColumn: string, sourceShape: FeatureShape, filterClause: string, postgis: string, coverage: boolean): string => {
    // Only the columns put in tiles (label point columns come from them too). filterClause reads source columns directly
    // (params_schema columns may be outside the tile columns)
    const shape = tileShapeOf(sourceShape, source)
    const base = tileSourceValues(source).length
    const p = (i: number) => `$${base + i}`
    const fn = (name: string) => `${postgis}.${name}`
    const { geomExpr, bboxFilter } = tileGeomFilter(geomColumn, shape, postgis)
    const columns = shape.columns.map(c => `t.${escapeIdentifier(c)}`)
    // st_asmvtgeom(geometry, box2d, int4, int4, boolean). The range is the tile without margin (bounds.tile)
    const mvtGeom = (simplified: string) => `${fn("st_asmvtgeom")}(${simplified}, bounds.tile::${fn("box2d")}, ${MVT_EXTENT}::int4, ${MVT_BUFFER}::int4, true)`
    // Only when the simplified shape vanishes on the ST_AsMVTGeom grid (1/8 px) is the unsimplified shape used instead.
    // A collapsed shape (3-point ring) is smaller than the original, and some originals survive the grid where the collapsed one does not.
    // COALESCE evaluates the second argument only when the first is NULL, so rows that survive cost nothing extra. Shapes that vanish
    // even unsimplified are still dropped.
    const mvtGeomKeep = (simplified: string, original: string) => `COALESCE(${mvtGeom(simplified)}, ${mvtGeom(original)})`
    const rows = `FROM ${tileSourceFrom(source)} AS t, bounds
            WHERE ${bboxFilter}
            ${filterClause}`
    // Default: shapes whose bbox is smaller than the tolerance (1 px) in both directions are not simplified.
    // A preserveCollapsed shape (4-point triangle) is smaller than the original and vanishes further on the ST_AsMVTGeom grid (1/8 px);
    // unsimplified, the ones that land on the grid survive. Vertex counts grow (about 2x for lines at z8), but only for sub-pixel shapes.
    // The geometry expression (including the transform) is computed once in a LATERAL. box3d(geometry) and st_xmax(box3d) use their
    // defined types. The LATERAL has OFFSET 0: without it PostgreSQL inlines the subquery and recomputes st_transform for every reference
    // to g.g (five in the simplification CASE alone), several times slower with the same tile contents.
    const simplified = `CASE WHEN ${fn("st_xmax")}(${fn("box3d")}(g.g)) - ${fn("st_xmin")}(${fn("box3d")}(g.g)) < ${p(5)}::float8
                     AND ${fn("st_ymax")}(${fn("box3d")}(g.g)) - ${fn("st_ymin")}(${fn("box3d")}(g.g)) < ${p(5)}::float8
                THEN g.g ELSE ${fn("st_simplify")}(g.g, ${p(5)}::float8, true) END`
    // coverage: rows touching the range are collected first (tile_rows), then all polygons are simplified together with
    // st_coveragesimplify(geometry, float8, boolean) OVER () (see above buildTileSql); st_setsrid(geometry, int4) restores 3857.
    // Default: st_simplify(geometry, float8, boolean) with preserveCollapsed.
    // coverage simplifies only polygon rows (Polygon, MultiPolygon); points, lines and other rows use the default simplification,
    // since st_coveragesimplify returns NULL for non-polygon rows and they would vanish. Non-polygon rows go into the window as NULL
    // (only those rows become NULL).
    const coverageSimplified = `${fn("st_setsrid")}(${fn("st_coveragesimplify")}(CASE WHEN g.polygon THEN g.g END, ${p(5)}::float8, true) OVER (), 3857::int4)`
    const tileData = coverage ? `
        tile_rows AS (
            SELECT ${[...columns, `${geomExpr} AS __kazamap_geom`].join(", ")}
            ${rows}
        ),
        tile_data AS (
            SELECT ${[...columns, `CASE WHEN g.polygon THEN ${mvtGeomKeep(coverageSimplified, "g.g")} ELSE ${mvtGeomKeep(simplified, "g.g")} END AS mvtgeom`].join(", ")}
            FROM tile_rows AS t CROSS JOIN bounds
            CROSS JOIN LATERAL (SELECT t.__kazamap_geom AS g,
                                       ${fn("geometrytype")}(t.__kazamap_geom) IN ('POLYGON', 'MULTIPOLYGON') AS polygon OFFSET 0) AS g
        )` : `
        tile_data AS (
            SELECT ${[...columns, `${mvtGeomKeep(simplified, "g.g")} AS mvtgeom`].join(", ")}
            FROM ${tileSourceFrom(source)} AS t CROSS JOIN bounds
            CROSS JOIN LATERAL (SELECT ${geomExpr} AS g OFFSET 0) AS g
            WHERE ${bboxFilter}
            ${filterClause}
        )`
    const main = `${fn("st_asmvt")}(tile_data, ${p(6)}::text, ${MVT_EXTENT}::int4, 'mvtgeom'::text)`
    const withBounds = `
        WITH bounds AS (
            SELECT ${TileBoundsSelect(postgis, `${p(1)}::float8`, `${p(2)}::float8`, `${p(3)}::float8`, `${p(4)}::float8`)}
        ),`
    if (!source.labelColumns?.length) {
        return `${withBounds}${tileData}
        SELECT ${main} AS mvt
        FROM tile_data
        WHERE mvtgeom IS NOT NULL
    `
    }
    // Polygon label points: with label_columns, a point layer `<layer_id>:label` is added (columns missing from the source are dropped).
    // One ST_PointOnSurface per polygon row, from the simplified shape before clipping (the inscribed-circle center is about 6x slower and
    // looked no better). A point goes only into the one tile containing it (the range includes left and bottom, excludes right and top),
    // so neighbors never show it twice.
    // The source is read only once (otherwise direct would run user SQL twice, and either strategy would transform and simplify twice):
    // by default tile_src (MATERIALIZED) holds the simplified shape and the MVT shape (mvtGeomKeep), and tile_data and label_data read it.
    // coverage reads tile_rows (original shapes in 3857). Label points use the default simplification, because coverage simplification
    // depends on which polygons touch the range and would put points at different places in neighboring tiles.
    // Two st_asmvt results concatenated are still a valid MVT (the layers just follow each other). st_asmvt over zero rows is an empty
    // bytea (not NULL). The point LATERAL also has OFFSET 0 (so the point is not recomputed for each of the four references to c.center).
    // Non-polygon rows produce no point (the LATERAL returns no row).
    const labelColumns = (source.labelColumns ?? []).filter(c => shape.columns.includes(c))
    const labelData = (from: string, simple: string) => `
        label_data AS (
            SELECT ${[...labelColumns.map(c => `t.${escapeIdentifier(c)}`), `${mvtGeom("c.center")} AS mvtgeom`].join(", ")}
            FROM ${from}
            CROSS JOIN LATERAL (SELECT ${fn("st_pointonsurface")}(${simple}) AS center
                                WHERE ${fn("geometrytype")}(${simple}) IN ('POLYGON', 'MULTIPOLYGON') AND NOT ${fn("st_isempty")}(${simple}) OFFSET 0) AS c
            WHERE ${fn("st_x")}(c.center) >= ${p(1)}::float8 AND ${fn("st_x")}(c.center) < ${p(3)}::float8
            AND ${fn("st_y")}(c.center) >= ${p(2)}::float8 AND ${fn("st_y")}(c.center) < ${p(4)}::float8
        )`
    const withData = coverage ? `${tileData},${labelData(`tile_rows AS t CROSS JOIN bounds
            CROSS JOIN LATERAL (SELECT t.__kazamap_geom AS g OFFSET 0) AS g
            CROSS JOIN LATERAL (SELECT ${simplified} AS s OFFSET 0) AS s`, "s.s")}` : `
        tile_src AS MATERIALIZED (
            SELECT ${[...columns, "s.s AS __kazamap_simple", `${mvtGeomKeep("s.s", "g.g")} AS __kazamap_mvtgeom`].join(", ")}
            FROM ${tileSourceFrom(source)} AS t CROSS JOIN bounds
            CROSS JOIN LATERAL (SELECT ${geomExpr} AS g OFFSET 0) AS g
            CROSS JOIN LATERAL (SELECT ${simplified} AS s OFFSET 0) AS s
            WHERE ${bboxFilter}
            ${filterClause}
        ),
        tile_data AS (
            SELECT ${[...columns, "t.__kazamap_mvtgeom AS mvtgeom"].join(", ")}
            FROM tile_src AS t
        ),${labelData("tile_src AS t CROSS JOIN bounds", "t.__kazamap_simple")}`
    return `${withBounds}${withData}
        SELECT pg_catalog.byteacat(
            COALESCE((SELECT ${main} FROM tile_data WHERE mvtgeom IS NOT NULL), ''::bytea),
            COALESCE((SELECT ${fn("st_asmvt")}(label_data, pg_catalog.textcat(${p(6)}::text, '${LABEL_LAYER_SUFFIX}'::text), ${MVT_EXTENT}::int4, 'mvtgeom'::text)
                      FROM label_data WHERE mvtgeom IS NOT NULL), ''::bytea)) AS mvt
    `
}

/** Layer and filter information apart from z/x/y. Reused for neighbor tiles in the same request and by seed (seed.ts) */
export interface TileRenderContext {
    layerId: string
    source: TileSource
    geomColumn: string
    generation: number
    paramHash: string
    /** The current cache_buster (immutable only when `?v=` equals it) */
    cacheBuster: string
    filterClause: string
    filterValues: unknown[]
    /** Time limit of tile generation (TileQueryOptions). seed has none (seed.ts). When omitted, TILE_STATEMENT_TIMEOUT_MS as in serving */
    statementTimeoutMs?: number
    /** style used to render rasters (map_configs.style). null if none (`.png` is then an error) */
    style: unknown
    /** Applied dynamic filters (only keys in params_schema, names without q_). Only these go to prefetch jobs and the raster worker, so unknown queries are never passed on */
    appliedFilters: AnyObject
    /** Public or private (map_configs.visibility; checked by AssertTileAccess before serving) */
    visibility: LayerVisibility
}

/** LayerMeta from Redis, rebuilt from PG if missing. LayerMeta of an older format (different version) is rebuilt too */
const resolveLayerMeta = async (layerId: string): Promise<LayerMeta> => {
    const meta = await GetLayerMeta(layerId)
    return meta?.version === LAYER_META_VERSION ? meta : RebuildLayerMetaFromPg(layerId)
}

const toTileSource = (layerId: string, meta: LayerMeta, snapshot?: CacheTableRef | null): TileSource => snapshot ? {
    ...toTileSource(layerId, meta),
    strategy: "cache",
    cacheTable: snapshot.name,
    cacheSchema: snapshot.schema,
} : ({
    layerId,
    strategy: meta.effective_strategy ?? "cache",
    sql: meta.mapconfig.sql,
    values: meta.mapconfig.values ?? [],
    pgRole: meta.pg_role ?? null,
    searchPath: meta.search_path ?? null,
    cacheTable: meta.cache_table ?? null,
    cacheSchema: meta.cache_schema ?? null,
    epoch: meta.epoch,
    simplify: meta.mapconfig.simplify ?? null,
    labelColumns: meta.mapconfig.label_columns ?? null,
    columns: meta.mapconfig.columns ?? null,
    uniformSrid: meta.mapconfig.uniform_srid ?? null,
})


/**
 * query holds dynamic filter values (params_schema): tile serving passes the query's `q_xxx` without `q_` (service/tiles.ts), seed passes
 * params from the body, prefetch passes the applied filters (appliedFilters).
 * snapshot: read from a seed snapshot table (seed.ts). The key (param_hash) stays the layer's, so baked tiles are hit when serving.
 */
export const ResolveRenderContext = async (layerId: string, query: AnyObject, snapshot?: CacheTableRef | null): Promise<TileRenderContext> => {
    const meta = await resolveLayerMeta(layerId)

    const geomColumn = meta.mapconfig.geom_column
    if (!geomColumn) { throw new LayerError("system_error", 500, `layer "${layerId}" has no geom_column recorded`) }

    const source = toTileSource(layerId, meta, snapshot)
    const paramsSchema = (meta.mapconfig.params_schema ?? {}) as ParamsSchema
    const filters = buildDynamicFilters(paramsSchema, query, tileSourceValues(source).length + TILE_PARAM_COUNT + 1)
    const paramHash = LayerParamHash({
        epoch: meta.epoch, cache_buster: meta.cache_buster, generation: meta.matview_generation, params: filters.applied,
    })

    return {
        layerId, source, geomColumn, generation: meta.matview_generation, paramHash, cacheBuster: String(meta.cache_buster),
        filterClause: filters.clause, filterValues: filters.values, style: meta.mapconfig.style ?? null, appliedFilters: filters.applied,
        visibility: meta.visibility,
    }
}

// Concurrent builds of the same tile (cacheKey) in one process share a single PG query, so simultaneous requests do not repeat it.
// A race with prefetch jobs is accepted: a small window is covered by neither the jobId dedup nor this sharing, but the result is idempotent.
// SECURITY (tenant isolation): the key carries the tenant mark, so tiles of another tenant with the same layer_id and param_hash are never shared.
// waiters and closed count waiting requests and aborted ones. pinned means a caller without a request (seed, prefetch, PMTiles) joined;
// then the build is never abandoned.
type Flight = { promise: Promise<Buffer>, waiters: number, closed: number, pinned: boolean }
const inFlight = new Map<string, Flight>()
const joinFlight = (flight: Flight, signal?: AbortSignal): void => {
    flight.waiters++
    if (!signal) { flight.pinned = true; return }
    if (signal.aborted) { flight.closed++; return }
    signal.addEventListener("abort", () => { flight.closed++ }, { once: true })
}
const isAbandoned = (flight: Flight): boolean => !flight.pinned && flight.closed >= flight.waiters
const cacheKeyString = (key: TileCacheKey): string => TenantCacheScopedKey(`${key.layerId}:${key.paramHash}:${key.z}:${key.x}:${key.y}`)

/** Number of tiles being built for the current tenant in this process (for status). default keys do not start with `@` (tenant_scope.ts) */
export const InFlightTileCount = (): number => {
    const mark = TenantCacheMark()
    let n = 0
    for (const k of inFlight.keys()) { if (mark ? k.startsWith(`${mark}:`) : !k.startsWith("@")) { n++ } }
    return n
}

/**
 * Time limit for building one tile (TILE_STATEMENT_TIMEOUT_MS). **No limit by default**: a heavy tile still renders, given time.
 * A missing tile is worse than a slow one, and adding pools or connections makes it render eventually. Only setups that want a cutoff
 * set it (then SET LOCAL statement_timeout). Volume (concurrency, rate) is limited in front (reverse proxy, CDN, WAF).
 */
const tileStatementTimeoutMs = (): number | undefined => _.toNumber(process.env.TILE_STATEMENT_TIMEOUT_MS) || undefined

/**
 * Time limit of queries reading user data (statementTimeoutMs of withReadRole). undefined means the same as serving
 * (TILE_STATEMENT_TIMEOUT_MS, or the connection's statement_timeout_sec from db.yaml); 0 means no limit (seed; also lifts the db.yaml value).
 */
export interface TileQueryOptions {
    statementTimeoutMs?: number
    /** If true once a connection is borrowed, leaves with client_closed without running SQL (every request sharing the build was aborted) */
    abandoned?: () => boolean
}

/** A tile not built because every request was aborted (no response would arrive, so it is not logged either; QUIET_TILE_ERRORS in tiles.ts) */
export const TILE_CLIENT_CLOSED = "client_closed"
const isClientClosed = (e: unknown): boolean => e instanceof LayerError && e.reason === TILE_CLIENT_CLOSED
const resolveTileTimeout = (opts: TileQueryOptions): { statementTimeoutMs?: number } =>
    ({ statementTimeoutMs: opts.statementTimeoutMs ?? tileStatementTimeoutMs() })

// Layers with simplify: "coverage" served from a connection with GEOS older than 3.12 fall back to the default simplification.
// The fallback is logged once per process and layer (it also shows in the layer row's simplify_effective; layer.ts).
const coverageFallbackWarned = new Set<string>()
const coverageSimplifyFor = async (client: pgClient, layerId: string): Promise<boolean> => {
    if (await CoverageSimplifyAvailable(client)) { return true }
    const key = TenantCacheScopedKey(layerId)
    if (!coverageFallbackWarned.has(key)) {
        coverageFallbackWarned.add(key)
        console.warn("[LAYER]", `layer "${layerId}" asks simplify: "coverage" but the database's GEOS ${(await GeosVersion(client)).join(".")} is older than 3.12; using the default simplification`)
    }
    return false
}

/**
 * Builds one tile's MVT from PG and nothing else (no LocalFS cache write). The shared core of online serving (`generateAndCacheTile`)
 * and PMTiles bulk export (`manager/pmtiles.ts`). User SQL runs inside withReadRole.
 */
export const GenerateTileBuffer = async (
    source: TileSource, geomColumn: string, generation: number,
    filterClause: string, filterValues: unknown[],
    z: number, x: number, y: number, opts: TileQueryOptions = {},
): Promise<Buffer> => withReadRole(source, async client => {
    // Leave here if every request was aborted while waiting for the pool (a build that has started always finishes: tiles always render)
    if (opts.abandoned?.()) { throw new LayerError(TILE_CLIENT_CLOSED, 499, "all requests for the tile were closed while waiting for a connection") }
    try {
        const postgis = await PostgisSchema(client)
        // SECURITY (SQL): when the column list is not cached (first build of a generation, or after a failure dropped it), the LIMIT 0
        // statement is wrapped in a savepoint and rolled back. Otherwise set_config('statement_timeout', '0', true) inside it would
        // disable TILE_STATEMENT_TIMEOUT_MS for the main statement.
        const shape = featureColumnsOf().get(featureColumnsKey(source, generation)) ?? await (async () => {
            await Query({ text: "SAVEPOINT kazamap_tile_columns", expandSchema: false }, client)
            const found = await getFeatureColumns(client, source, geomColumn, generation, postgis)
            await Query({ text: "ROLLBACK TO SAVEPOINT kazamap_tile_columns", expandSchema: false }, client)
            return found
        })()
        const sql = buildTileSql(source, geomColumn, shape, filterClause, postgis, source.simplify === "coverage" && await coverageSimplifyFor(client, source.layerId))
        const tolerance = SimplifyToleranceForZoom(z)
        const values = [...tileSourceValues(source), ...tileBounds(z, x, y), tolerance, source.layerId, ...filterValues]

        const res = await Query({ text: sql, values, expandSchema: false }, client, true) as pg.QueryResult<{ mvt: Buffer }>
        return res.rows?.[0]?.mvt ?? Buffer.alloc(0)
    } catch (e) {
        // For direct the user may change table columns or the table itself. Drop the column list and read it again on the next request
        forgetFeatureColumns(source, generation)
        throw e
    }
}, resolveTileTimeout(opts))

/** Number of tiles per TilesWithData query (5 parameters per tile) */
const TILES_WITH_DATA_CHUNK = 256

/**
 * For each tile, whether any row falls in its range (PMTiles export and seed tile listing use it to skip empty areas with all their
 * lower zooms). The filter is the same as the tile SQL (tileGeomFilter: `&&` on the range with margin; TileBoundsSelect), so a false
 * tile and all its children are always empty (a child's margin lies inside the parent's). It does not look at whether the built MVT
 * is empty: ST_AsMVTGeom turns shapes collapsing below the grid (1/8 px) into NULL, so children of an empty parent can still have shapes.
 * Dynamic filters are not applied (that only yields more true values: a skippable tile may be kept, but a visible tile is never skipped).
 * Source, role and search_path are the same as for tile generation (withReadRole).
 */
export const TilesWithData = async (
    source: TileSource, geomColumn: string, generation: number, tiles: ReadonlyArray<{ z: number, x: number, y: number }>,
    opts: TileQueryOptions = {},
): Promise<boolean[]> => {
    if (tiles.length === 0) { return [] }
    return withReadRole(source, async client => {
        try {
            const postgis = await PostgisSchema(client)
            // SECURITY (SQL): the savepoint is set once before user SQL first runs (the LIMIT 0 of getFeatureColumns) and rolled back to after
            // every statement. IMMUTABLE functions are evaluated while planning, so even a LIMIT 0 statement can run
            // set_config('statement_timeout', '0', true) and it would stay for every chunk. Setting it per chunk would stack same-named
            // savepoints (ROLLBACK TO keeps the savepoint).
            await Query({ text: "SAVEPOINT kazamap_tiles_with_data", expandSchema: false }, client)
            const shape = await getFeatureColumns(client, source, geomColumn, generation, postgis)
            await Query({ text: "ROLLBACK TO SAVEPOINT kazamap_tiles_with_data", expandSchema: false }, client)
            const { bboxFilter } = tileGeomFilter(geomColumn, shape, postgis)
            const base = tileSourceValues(source).length
            const result: boolean[] = []
            for (let start = 0; start < tiles.length; start += TILES_WITH_DATA_CHUNK) {
                const chunk = tiles.slice(start, start + TILES_WITH_DATA_CHUNK)
                const rows = chunk.map((_t, i) => {
                    const b = base + i * 5
                    return `($${b + 1}::float8, $${b + 2}::float8, $${b + 3}::float8, $${b + 4}::float8, $${b + 5}::int4)`
                })
                const values = [...tileSourceValues(source), ...chunk.flatMap((t, i) => [...tileBounds(t.z, t.x, t.y), i])]
                // Roll back to the savepoint after every chunk: user SQL runs many times in one transaction, and set_config('statement_timeout',
                // '0', true) evaluated in one statement would lift the limit for the rest. Rolling back undoes SET LOCAL too.
                // The order is restored with ord, not ORDER BY (ORDER BY operators are also looked up in the search_path).
                const res = await Query({
                    text: `
                        SELECT v.ord, EXISTS (SELECT 1 FROM ${tileSourceFrom(source)} AS t WHERE ${bboxFilter}) AS has_data
                        FROM (VALUES ${rows.join(", ")}) AS v(xmin, ymin, xmax, ymax, ord)
                        CROSS JOIN LATERAL (
                            SELECT ${TileBoundsSelect(postgis, "v.xmin", "v.ymin", "v.xmax", "v.ymax")}
                        ) AS bounds
                    `,
                    values,
                    expandSchema: false,
                }, client, true) as pg.QueryResult<{ ord: number, has_data: boolean }>
                await Query({ text: "ROLLBACK TO SAVEPOINT kazamap_tiles_with_data", expandSchema: false }, client)
                // Tiles missing from the result count as having data (never err toward skipping)
                const found = new Array<boolean>(chunk.length).fill(true)
                for (const r of res.rows ?? []) { found[r.ord] = r.has_data !== false }
                result.push(...found)
            }
            return result
        } catch (e) {
            forgetFeatureColumns(source, generation)
            throw e
        }
    }, resolveTileTimeout(opts))
}

/**
 * Extent of the layer's data (EPSG:4326): 1 or 2 boxes along the narrower longitude arc (2 when crossing the antimeridian); null without rows.
 * Used by PMTiles export and by seed without a bbox (the whole layer). The plain box and the shifted box (st_shiftlongitude) are taken
 * in one scan and the narrower one wins (NarrowerBoxes). Source, role and search_path are the same as for tile generation (withReadRole).
 * st_extent reads every row, so large tables take time.
 */
export const DataBbox = async (source: TileSource, geomColumn: string, opts: TileQueryOptions = {}): Promise<LonLatBoxes | null> => {
    const geom = escapeIdentifier(geomColumn)
    const row = await withReadRole(source, async client => {
        // SECURITY (SQL, function overloading): PostGIS functions are schema-qualified (withReadRole sets the user's search_path, the
        // layer's or the connection default). st_xmin and friends take only box3d, so st_extent's box2d is cast to box3d explicitly;
        // relying on the implicit cast would pick an st_xmin(box2d) someone added to the same schema.
        const ps = await PostgisSchema(client)
        const box = (col: string) => {
            const b = `s.${col}::${ps}.box3d`
            return `pg_catalog.json_build_array(${ps}.st_xmin(${b}), ${ps}.st_ymin(${b}), ${ps}.st_xmax(${b}), ${ps}.st_ymax(${b}))`
        }
        const res = await Query({
            text: `SELECT ${box("ext")} AS extent, ${box("sext")} AS shifted
                   FROM (SELECT ${ps}.st_extent(g.g) AS ext, ${ps}.st_extent(${ps}.st_shiftlongitude(g.g)) AS sext
                         FROM (SELECT ${ps}.st_transform(t.${geom}, 4326) AS g FROM ${tileSourceFrom(source)} AS t) g) s
                   WHERE s.ext IS NOT NULL`,
            values: tileSourceValues(source) as any[],
            expandSchema: false,
            // Same as getFeatureColumns (extended protocol: one statement only)
            queryMode: "extended",
        }, client, true) as pg.QueryResult<{ extent: number[], shifted: number[] | null }>
        return res.rows?.[0]
    }, opts)
    return row ? NarrowerBoxes(row.extent, row.shifted) : null
}

/**
 * Seed snapshot (seed.ts): copies the result of a direct layer's SQL into a randomly named table built like a cache table
 * (swapCacheTable: 3857, GiST) and returns its name. With envelopes (1 or 2 EPSG:3857 rectangles; a range crossing the antimeridian
 * is split into the east and west ends), only rows touching one of them are copied, with the same filter as the tile SQL
 * (tileGeomFilter, with margin), so every row that appears in a tile is included, and a row touching both is copied once.
 * client is inside withLayerSql (pg_role, search_path).
 */
export const BuildSeedSnapshot = async (
    client: pgClient, source: TileSource, geomColumn: string, generation: number, envelopes: [number, number, number, number][] | null,
    /** Name of the table to create (when strict mode records it before creating). Random when omitted */
    name?: string,
    /** RW connection that fills an empty table in strict mode (passed to swapCacheTable). CTAS when omitted */
    materialize?: pgClient,
): Promise<string> => {
    if (!envelopes?.length) { return swapCacheTable(client, source.layerId, source.sql, source.values, geomColumn, undefined, name, materialize) }
    const postgis = await PostgisSchema(client)
    // Wrapped in a savepoint as in GenerateTileBuffer: for a pg_role that cannot read spatial_ref_sys, the failure caught in
    // getFeatureColumns would leave the transaction aborted and the following CTAS would fail with 25P02.
    await Query({ text: "SAVEPOINT kazamap_seed_columns", expandSchema: false }, client)
    const shape = await getFeatureColumns(client, source, geomColumn, generation, postgis)
    await Query({ text: "ROLLBACK TO SAVEPOINT kazamap_seed_columns", expandSchema: false }, client)
    const { bboxFilter } = tileGeomFilter(geomColumn, shape, postgis)
    const base = source.values.length
    const boundsOf = (i: number) => {
        const p = (k: number) => `$${base + i * 4 + k}::float8`
        return `SELECT ${TileBoundsSelect(postgis, p(1), p(2), p(3), p(4))}`
    }
    const sql = envelopes.length === 1
        ? `SELECT t.* FROM (\n${source.sql}\n) AS t,
        (${boundsOf(0)}) AS bounds
        WHERE ${bboxFilter}`
        : `SELECT t.* FROM (\n${source.sql}\n) AS t
        WHERE EXISTS (SELECT 1 FROM (${envelopes.map((_e, i) => boundsOf(i)).join(" UNION ALL ")}) AS bounds WHERE ${bboxFilter})`
    return swapCacheTable(client, source.layerId, sql, [...source.values, ...envelopes.flat()], geomColumn, undefined, name, materialize)
}

/** Tile range (EPSG:3857). seed uses it to decide what range a snapshot copies */
export const TileBounds3857 = tileBounds

const gzipAsync = promisify(gzip)

/**
 * Gzips once when built, stores the compressed tile in LocalFS and memory, and serves it as is with `Content-Encoding: gzip`.
 * Empty tiles (0 bytes) are not compressed (they are answered with 204, so no body is needed). PMTiles export uses the raw GenerateTileBuffer output.
 */
const generateAndCacheTile = async (ctx: TileRenderContext, cacheKey: TileCacheKey, abandoned?: () => boolean, store = true): Promise<Buffer> => {
    // Tiles purged while being built (layer deleted, DB switched) are not stored
    const purgeMark = TileCachePurgeMark(cacheKey.layerId)
    const raw = await GenerateTileBuffer(
        ctx.source, ctx.geomColumn, ctx.generation, ctx.filterClause, ctx.filterValues,
        cacheKey.z, cacheKey.x, cacheKey.y, { statementTimeoutMs: ctx.statementTimeoutMs, abandoned },
    )
    const buffer = raw.length === 0 ? raw : await gzipAsync(raw)
    if (store) { await _.swallow(() => PutCachedTile(cacheKey, buffer, purgeMark)) }
    return buffer
}

/**
 * Looks up LocalFS and builds from PG on a miss, for one tile. Disk I/O errors are treated as a missing cache layer and fall back to building.
 * seed (seed.ts) bakes tiles through this too (same key, same gzip, shared in-flight builds; no prefetch, since it does not go through GetTile).
 * signal is the serving request's abort (tiles.ts). If every request sharing the build was aborted by the time a connection is borrowed,
 * nothing is built (client_closed). A caller without a signal (seed, prefetch) keeps the build going. With opts.store false nothing is
 * stored, also for requests that joined a build started by such a request (it is built again when asked next time).
 */
export const RenderTile = async (
    ctx: TileRenderContext, z: number, x: number, y: number, signal?: AbortSignal, opts: RenderTileOptions = {},
): Promise<{ buffer: Buffer; fromCache: boolean }> => {
    const store = opts.store !== false
    const cacheKey: TileCacheKey = { layerId: ctx.layerId, paramHash: ctx.paramHash, z, x, y }
    // SECURITY (authorization): in strict mode, layers of a role that may not be served are not returned even from the cache
    AssertServableRole(ctx.source.pgRole)

    // Check in-flight builds first (do not read LocalFS while a build has finished but not yet been stored)
    const keyStr = cacheKeyString(cacheKey)
    let existing = inFlight.get(keyStr)
    if (!existing) {
        const cached = await _.swallow(() => GetCachedTile(cacheKey))
        if (cached) { return { buffer: cached, fromCache: true } }
        existing = inFlight.get(keyStr)
    }
    if (existing) {
        joinFlight(existing, signal)
        // If every earlier waiter was aborted and nothing was built (this request joined after that decision), build it for ourselves
        const shared = await existing.promise.then(buffer => ({ buffer }), (e: unknown) => {
            if (isClientClosed(e)) { return null }
            // If the serving build hit its limit (TILE_STATEMENT_TIMEOUT_MS), a seed with its own limit builds again (one tile must not stop the seed)
            if (_.isNil(ctx.statementTimeoutMs)) { throw e }
            return null
        })
        if (shared) { return { buffer: shared.buffer, fromCache: false } }
        if (_.isNil(ctx.statementTimeoutMs)) {
            // If this request is aborted too, leave instead of queueing for a connection again
            if (signal?.aborted) { throw new LayerError(TILE_CLIENT_CLOSED, 499, "the request was closed while waiting for a shared tile") }
            return RenderTile(ctx, z, x, y, signal, opts)
        }
        return { buffer: await generateAndCacheTile(ctx, cacheKey, undefined, store), fromCache: false }
    }

    const flight: Flight = { promise: null as unknown as Promise<Buffer>, waiters: 0, closed: 0, pinned: false }
    joinFlight(flight, signal)
    flight.promise = generateAndCacheTile(ctx, cacheKey, () => isAbandoned(flight), store)
    inFlight.set(keyStr, flight)
    try {
        return { buffer: await flight.promise, fromCache: false }
    } finally {
        if (inFlight.get(keyStr) === flight) { inFlight.delete(keyStr) }
    }
}

// Moore neighborhood (8 directions) for neighbor tile prefetch
const NEIGHBOR_OFFSETS: ReadonlyArray<[number, number]> = [
    [-1, -1], [0, -1], [1, -1],
    [-1, 0], [1, 0],
    [-1, 1], [0, 1], [1, 1],
]

const isPrefetchEnabled = (): boolean => process.env.TILE_PREFETCH_ENABLED !== "false"

/**
 * Whether the current tenant's pools (shared, render user, role logins) have no one waiting for a connection. While someone waits,
 * prefetch is neither queued nor run: the prefetch queue is shared by all tenants, so a slow tenant's prefetch would delay others'
 * and compete with that tenant's own serving for connections.
 */
const poolHasRoom = (): boolean => {
    const { main, render, roles } = PoolCounts()
    return [main, render, roles].every(p => !p || p.waiting === 0)
}

/**
 * After answering a cache miss (built from PG this time), queues the 8 neighbor tiles at low priority. The jobId is the cache key itself,
 * so BullMQ skips duplicates of the same tile. Fire-and-forget: a failure never affects the tile response.
 */
const schedulePrefetch = (ctx: TileRenderContext, z: number, x: number, y: number): void => {
    if (!isPrefetchEnabled() || !poolHasRoom()) { return }
    const max = 2 ** z
    for (const [dx, dy] of NEIGHBOR_OFFSETS) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || nx >= max || ny < 0 || ny >= max) { continue }
        // BullMQ rejects a custom jobId containing ":" unless it has exactly 3 parts (compatibility with the old repeatable job format),
        // so "|" is the separator. EnqueueTilePrefetch prepends the tenant mark.
        const jobId = `${ctx.layerId}|${ctx.generation}|${ctx.paramHash}|${z}|${nx}|${ny}`
        const data: TilePrefetchJobData = { layer_id: ctx.layerId, query: ctx.appliedFilters, z, x: nx, y: ny }
        EnqueueTilePrefetch(jobId, data).catch(e => console.error("[TilePrefetch]", "enqueue failed", jobId, e))
    }
}

/**
 * Handles `GET /tiles/:layer_id/:z/:x/:y.pbf`. filters are the dynamic filters (`q_xxx` queries without `q_`; SplitTileQuery in
 * service/tiles.ts), v is `?v=` (cache_buster).
 * SECURITY (authorization): access is the tile token the request brought; a private layer is not returned without it, even from the cache.
 * With opts.store false (`?no_store=1`) nothing is cached and no prefetch is queued.
 */
export const GetTile = async (
    layerId: string, z: number, x: number, y: number, filters: AnyObject, v: unknown, access: TileAccess, signal?: AbortSignal, opts: RenderTileOptions = {},
): Promise<TileResult> => {
    try {
        let ctx = await ResolveRenderContext(layerId, filters)
        const grant = await AssertTileAccess(layerId, ctx.visibility, access)
        // Last read time (used by GC of auto-generated layers). Only existing layers; prefetch jobs do not count
        TouchLayer(layerId)
        let rendered: { buffer: Buffer; fromCache: boolean }
        try {
            rendered = await RenderTile(ctx, z, x, y, signal, opts)
        } catch (e) {
            if (ctx.source.strategy !== "cache" || PgErrorCode(e) !== "42P01") { throw e }
            // The cache table of the generation being read is gone (renamed, or stale metadata outlived the grace period after which old
            // generations are dropped). Reload the metadata from PG and retry once.
            await _.swallow(() => DeleteLayerMeta(layerId))
            ctx = await ResolveRenderContext(layerId, filters)
            rendered = await RenderTile(ctx, z, x, y, signal, opts)
        }
        if (!rendered.fromCache && opts.store !== false) { schedulePrefetch(ctx, z, x, y) }
        return { buffer: rendered.buffer, headers: ApplyTileGrantHeaders(TileCacheHeaders(v, ctx.paramHash, ctx.cacheBuster), grant) }
    } catch (e) {
        throw await toLayerError(e)
    }
}

/** Called by the BullMQ worker of the prefetch queue. There is no HTTP response */
export const ProcessTilePrefetchJob = async (data: TilePrefetchJobData): Promise<void> => {
    // Got busy after queueing. Prefetch may be dropped (the tile is built when it is viewed next)
    if (!poolHasRoom()) { return }
    const ctx = await ResolveRenderContext(data.layer_id, data.query ?? {})
    await RenderTile(ctx, data.z, data.x, data.y)
}
