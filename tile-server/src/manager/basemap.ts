import path from "node:path"
import { promises as fsp } from "node:fs"
import type { Readable } from "node:stream"
import pg from "pg"
import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import { Client, First, Query, Rows, RollbackAndRelease, TryDedicatedClient, pgClient } from "kazamap-shared/helpers/db"
import { type LonLatBoxes, NarrowerBoxes } from "kazamap-shared/helpers/lonlat_box"
import { LayerError, PgErrorCode, PostgisSchema, toLayerError } from "./layer_sql"
import { MVT_BUFFER, MVT_EXTENT, SimplifyToleranceForZoom, TileBounds3857, TileBoundsSelect, TileEnvelopeSql } from "./tile"
import { CountTiles, EnumerateTiles, type TileCoord } from "./tile_enum"
import { type BasemapPmtilesExpected, CheckBasemapPmtiles, DescribeBasemapPmtiles } from "./basemap_check"
import { BasemapPmtilesWriter } from "./basemap_pmtiles"
import { type Destination, DestinationKey, DestinationUrl, OpenDestinationWriter, ResolveDestination } from "./destination"
import { SeedStatementTimeoutMs } from "./seed"
import { TenantUrlPrefix } from "./servers"
import { TenantPathSegments } from "./tenant_scope"
import { EnqueueBasemapBuild, QueuedBasemapBuildIds } from "./queue"
import { IsJobRunningHere, RunningJobIds, StartHeartbeat } from "./held_table"

/**
 * Builds generated basemaps (PMTiles) from the region master data.
 * Reads region_masters (low zooms, representative points) and region_master_details (original boundaries, high zooms),
 * builds each tile as one MVT by concatenating one st_asmvt per layer, and writes a single PMTiles (basemap_pmtiles.ts; identical tiles are shared).
 * - Endpoint: POST /basemaps/:id/build. An API key is required even with TILE_SERVER_AUTH=none (requireApiKey): the caller chooses the schema
 *   and prefix to read, so without a key the metadata connection could be made to read other tables and serve them as unauthenticated PMTiles.
 * - Reads through the tile-server metadata connection, not the render user or pg_role (this is system data). The api sends the schema and prefix
 *   (tile-server does not know the kazamap system schema name). If the source is unreadable nothing is built: basemap_source_unreadable (no privilege, or another DB).
 * - SECURITY (SQL): the SQL has a fixed shape. The only identifiers are the received schema and prefix (escapeIdentifier) and the PostGIS schema.
 *   Master, levels, day, boundary scenario, layer name and locale are passed as values (pack strings never go into SQL).
 *   PostGIS functions are called with the argument types they declare (same as tile.ts). When changing: keep identifiers limited to those three.
 * - Each tile is built by its own SQL, run over BASEMAP_BUILD_THREADS connections of a dedicated pool (basemap-build). The extent is the layer geometry
 *   extent (two boxes, so it may cross the antimeridian); areas with no data are skipped for all deeper zooms (tile_enum.ts).
 * - Output location: .basemaps/<id>/<row id>.pmtiles under PMTILES_DIR (layer export levels are sanitized and contain no '.', so they never collide).
 *   GET /basemaps/:id/latest.pmtiles serves the latest finished one. A configured destination (s3, dir) is overwritten at _basemaps/<id>/latest.pmtiles.
 *   When a build finishes, the previous rows and files are deleted.
 * - PUT /basemaps/:id/file puts a ready-made PMTiles in the same place instead of building one (ImportBasemapFile).
 * - Feature properties: code, level, name (the name for name_locale; else en_US; else the first locale's name) and name_<locale> (all of them).
 *   Same as the comment of GeneratedBasemapDef in plugin-api.
 */

/** Basemap id (same as GENERATED_BASEMAP_ID_RE in plugin-api) */
const BASEMAP_ID_RE = /^[a-z][a-z0-9_]{0,62}$/
/** Layer id (the MVT layer name; same as MASTER_NAME_RE in plugin-api) */
const LAYER_ID_RE = /^[a-z][a-z0-9_]{0,31}$/
/** Master id (e.g. us.area), level and boundary scenario id. Passed as values, so only length and characters are checked. */
const VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SCHEMA_RE = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/
const PREFIX_RE = /^[A-Za-z0-9_]{0,30}$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const LOCALE_RE = /^[a-z]{2,3}(_[A-Z]{2})?$/
/** Maximum zoom to build (GENERATED_MAX_ZOOM in plugin-api) */
const MAX_ZOOM = 14
/** Zooms in the original-boundary table (region_master_details.zoom; 11-13 are simplified shapes, 14 is the original shape) */
const DETAIL_ZOOM_MIN = 11
const DETAIL_ZOOM_MAX = 14
const LAYERS_MAX = 16
const LEVELS_MAX = 16
/** Interval between progress writes (ms) */
const PROGRESS_INTERVAL_MS = 5_000
/**
 * A building row whose updated_at has not advanced for longer than this is treated as stopped (the process died). updated_at advances with progress
 * and also with the liveness heartbeat (StartHeartbeat in held_table.ts, every 2 minutes), so one heavy tile does not count as stopped.
 * Rows being built by this process are not checked (markLost): after host sleep the clock jumps and they would look stale.
 * Rows waiting in the queue behind another build (builds run one at a time) are not checked either.
 */
const BUILD_LOST_MS = 10 * 60_000
/** The same for a ready-made file being received. Nothing resumes it after a restart, so it is given up after two missed heartbeats. */
const RECEIVE_LOST_MS = 5 * 60_000
/**
 * Interval at which the parallel workers yield to macrotasks (timers, I/O). A subtree that is interior-only waits only on already-resolved Promises
 * (enumeration with the check skipped, contents already built, writer for identical contents), so it would loop on microtasks alone and starve
 * the heartbeat, the BullMQ lock renewal and status queries (GET .../jobs).
 */
const YIELD_INTERVAL_MS = 100
const LATEST_FILE = "latest.pmtiles"
/** Default storage level under PMTILES_DIR (a name that cannot collide with the layer export level or the tenant level (@)) */
const LOCAL_SEGMENT = ".basemaps"
/** Destination key level */
const DESTINATION_SEGMENT = "_basemaps"

const buildThreads = (): number => Math.max(1, _.toNumber(process.env.BASEMAP_BUILD_THREADS) || 4)
const pmtilesDir = (): string => process.env.PMTILES_DIR || path.join(process.cwd(), "pmtiles")
const localDir = (basemapId: string): string => path.join(pmtilesDir(), ...TenantPathSegments(), LOCAL_SEGMENT, basemapId)
const latestUrl = (basemapId: string): string => `${TenantUrlPrefix()}/basemaps/${basemapId}/${LATEST_FILE}`
const jobStatusUrl = (basemapId: string, jobUid: string): string => `${TenantUrlPrefix()}/basemaps/${basemapId}/jobs/${jobUid}`

export interface BasemapLayer {
    /** MVT layer name */
    id: string
    /** polygon = areas; point = representative points; boundary = outlines of areas merged into one line per tile (a shared edge is drawn once, so dashes work) */
    kind: "polygon" | "point" | "boundary"
    master: string
    levels: string[]
    /** Day used to pick master rows by validity period (the api sends the layer's asOf, or today for the master) */
    day: string
    minzoom: number
    maxzoom: number
    /** Original boundaries (polygon and boundary layers only). source is region_master_details.source (a scenario id); used from minzoom upward. */
    detail: { source: string, minzoom: number } | null
}

export interface BasemapRequest {
    /** kazamap system schema and prefix (region_masters and region_master_details are read from here) */
    schema: string
    prefix: string
    /** Locale of the name put in the feature name (the pack's default language) */
    name_locale: string
    layers: BasemapLayer[]
    /** Destination name (s3, dir). When omitted, served from PMTILES_DIR via GET /basemaps/:id/latest.pmtiles. */
    destination: string | null
}

const invalid = (message: string): LayerError => new LayerError("invalid_parameter", 422, message)
const isZoom = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_ZOOM
const pickString = (v: unknown, re: RegExp, name: string): string => {
    if (typeof v !== "string" || !re.test(v)) { throw invalid(`${name} is invalid`) }
    return v
}
const onlyKeys = (o: AnyObject, keys: string[], name: string): void => {
    const extra = Object.keys(o).filter(k => !keys.includes(k))
    if (extra.length) { throw invalid(`${name}: unknown keys ${extra.join(", ")}`) }
}

/** Validates one layer (shape and zoom combinations; same rules as CheckGeneratedLayerZooms in plugin-api) */
const parseLayer = (v: unknown, i: number): BasemapLayer => {
    const at = `layers[${i}]`
    if (!_.isPlainObject(v)) { throw invalid(`${at} must be an object`) }
    const o = v as AnyObject
    onlyKeys(o, ["id", "kind", "master", "levels", "day", "minzoom", "maxzoom", "detail"], at)
    if (!["polygon", "point", "boundary"].includes(o.kind)) { throw invalid(`${at}.kind must be polygon, point or boundary`) }
    if (!Array.isArray(o.levels) || o.levels.length === 0 || o.levels.length > LEVELS_MAX) { throw invalid(`${at}.levels must be 1-${LEVELS_MAX} strings`) }
    if (!isZoom(o.minzoom) || !isZoom(o.maxzoom) || o.minzoom > o.maxzoom) { throw invalid(`${at}: minzoom and maxzoom must be integers 0-${MAX_ZOOM} (minzoom <= maxzoom)`) }
    let detail: BasemapLayer["detail"] = null
    if (!_.isNil(o.detail)) {
        if (o.kind === "point" || !_.isPlainObject(o.detail)) { throw invalid(`${at}.detail is only for polygon and boundary layers ({ source, minzoom })`) }
        onlyKeys(o.detail, ["source", "minzoom"], `${at}.detail`)
        if (!isZoom(o.detail.minzoom) || o.detail.minzoom < o.minzoom || o.detail.minzoom > o.maxzoom) { throw invalid(`${at}.detail.minzoom must be between minzoom and maxzoom`) }
        detail = { source: pickString(o.detail.source, VALUE_RE, `${at}.detail.source`), minzoom: o.detail.minzoom }
    }
    return {
        id: pickString(o.id, LAYER_ID_RE, `${at}.id`),
        kind: o.kind,
        master: pickString(o.master, VALUE_RE, `${at}.master`),
        levels: _.uniq((o.levels as unknown[]).map((l, j) => pickString(l, VALUE_RE, `${at}.levels[${j}]`))),
        day: pickString(o.day, DATE_RE, `${at}.day`),
        minzoom: o.minzoom,
        maxzoom: o.maxzoom,
        detail,
    }
}

/** Validates the body of POST /basemaps/:id/build (without mode). Invalid -> 422; unregistered destination -> 400; download -> 422. */
export const ParseBasemapRequest = (v: unknown): BasemapRequest => {
    if (!_.isPlainObject(v)) { throw invalid("the body must be an object") }
    const o = v as AnyObject
    onlyKeys(o, ["schema", "prefix", "name_locale", "layers", "destination", "mode"], "body")
    if (!Array.isArray(o.layers) || o.layers.length === 0 || o.layers.length > LAYERS_MAX) { throw invalid(`layers must be 1-${LAYERS_MAX} layers`) }
    const layers = o.layers.map(parseLayer)
    if (_.uniq(layers.map(l => l.id)).length !== layers.length) { throw invalid("layers: ids must be unique") }
    const destination = ResolveDestination(o.destination, "pmtiles")
    checkDestination(destination)
    return {
        schema: pickString(o.schema, SCHEMA_RE, "schema"),
        prefix: _.isNil(o.prefix) ? "" : pickString(o.prefix, PREFIX_RE, "prefix"),
        name_locale: pickString(o.name_locale, LOCALE_RE, "name_locale"),
        layers,
        destination: destination?.name ?? null,
    }
}

/** download is for the requester to fetch; nobody downloads a basemap (same as automatic exports) */
const checkDestination = (destination: Destination | null): void => {
    if (destination?.type === "download") {
        throw new LayerError("destination_not_applicable", 422, `destination "${destination.name}" (type download) cannot be used for basemaps`)
    }
}

// ------------------------------------------------------------------ SQL

/** Tables to read and PostGIS functions (identifiers are built only here) */
interface Names {
    postgis: string
    masters: string
    details: string
    fn: (name: string) => string
}

const namesOf = (req: Pick<BasemapRequest, "schema" | "prefix">, postgis: string): Names => ({
    postgis,
    masters: `${pg.escapeIdentifier(req.schema)}.${pg.escapeIdentifier(`${req.prefix}region_masters`)}`,
    details: `${pg.escapeIdentifier(req.schema)}.${pg.escapeIdentifier(`${req.prefix}region_master_details`)}`,
    fn: (name: string) => `${postgis}.${name}`,
})

/** Numbers a value and returns $n */
class Params {
    readonly values: unknown[] = []
    add(v: unknown): string {
        this.values.push(v)
        return `$${this.values.length}`
    }
}

/** Conditions on master rows (master, levels, day). m is the alias of the master table. */
const masterRowFilter = (m: string, layer: BasemapLayer, p: Params): string =>
    `${m}.master_id = ${p.add(layer.master)}::text AND ${m}.level = ANY(${p.add(layer.levels)}::text[])
     AND ${m}.valid_from <= ${p.add(layer.day)}::date AND ${p.add(layer.day)}::date < ${m}.valid_to`

/**
 * Feature properties (jsonb; st_asmvt expands its keys into attributes): code, level, name and name_<locale>.
 * name is the first available of: the locale, en_US, the first locale's name.
 */
const propsExpr = (code: string, level: string, name: string, locale: string): string =>
    `pg_catalog.jsonb_build_object('code', ${code}, 'level', ${level}, 'name', COALESCE(
        ${name} OPERATOR(pg_catalog.->>) ${locale}::text, ${name} OPERATOR(pg_catalog.->>) 'en_US'::text,
        (SELECT e.v FROM pg_catalog.jsonb_each_text(${name}) AS e(k, v) ORDER BY e.k LIMIT 1)))
     OPERATOR(pg_catalog.||) COALESCE((SELECT pg_catalog.jsonb_object_agg('name_' OPERATOR(pg_catalog.||) e.k, e.v)
        FROM pg_catalog.jsonb_each_text(${name}) AS e(k, v)), '{}'::jsonb)`

/** Lon/lat rectangle of the tile extent with margin (the table's geom is 4326; compared the same way as the lon/lat CRS in tile.ts) */
const envelope4326 = (n: Names): string => `${n.fn("st_transform")}(bounds.envelope, 4326::int4)`
/**
 * The same rectangle as envelope4326, written with values (parameters) only. Per-tile SQL filters with this one: going through bounds turns it into
 * a join condition, and the plan reads all rows via the B-tree (master_id, level, ...) and filters with && (us cousub: 36k rows, 1.3 s per tile -> 50 ms).
 */
const envelope4326Of = (n: Names, xmin: string, ymin: string, xmax: string, ymax: string): string =>
    `${n.fn("st_transform")}(${TileEnvelopeSql(n.postgis, xmin, ymin, xmax, ymax)}, 4326::int4)`

/**
 * SELECT of rows (props, mvtgeom) of one layer at zoom z. A polygon uses the original boundary when z is at or above the layer's detail minzoom
 * (the zoom in 11-14 closest to z; simplified when used below 11), otherwise the master shape (simplified to 1 px of the tile; shapes smaller than 1 px are kept, same as tile.ts).
 * Points use the master representative point (rows without one are not emitted). A boundary is the outline of the same rows as the polygon, merged per level (boundaryRowsSql).
 */
const layerRowsSql = (layer: BasemapLayer, z: number, n: Names, p: Params, locale: () => string, tolerance: () => string, env: string): string => {
    const mvtGeom = (g: string) => `${n.fn("st_asmvtgeom")}(${g}, bounds.tile::${n.fn("box2d")}, ${MVT_EXTENT}::int4, ${MVT_BUFFER}::int4, true)`
    const simplified = simplifiedOf(n, tolerance)
    const to3857 = (g: string) => `${n.fn("st_transform")}(${g}, 3857::int4)`
    if (layer.kind === "point") {
        return `SELECT ${propsExpr("m.code", "m.level", "m.name", locale())} AS props, ${mvtGeom(to3857("m.point"))} AS mvtgeom
            FROM ${n.masters} AS m CROSS JOIN bounds
            WHERE ${masterRowFilter("m", layer, p)} AND m.point OPERATOR(${n.fn("&&")}) ${env}`
    }
    if (layer.kind === "boundary") { return boundaryRowsSql(layer, z, n, p, simplified, env) }
    const shapes = shapeRowsSql(layer, z, n, p, env)
    // The original boundary is simplified only when used below zoom 11; the master shape always is. If the simplified shape vanishes on the grid (1/8 px), it is rebuilt from the unsimplified shape (same as mvtGeomKeep in tile.ts).
    const geom = shapes.detail && z >= DETAIL_ZOOM_MIN ? mvtGeom("s.g") : `COALESCE(${mvtGeom(simplified("s.g"))}, ${mvtGeom("s.g")})`
    return `SELECT ${propsExpr("s.code", "s.level", "s.name", locale())} AS props, ${geom} AS mvtgeom FROM (${shapes.sql}) AS s CROSS JOIN bounds`
}

/** Expression that simplifies a shape (shapes smaller than 1 px of the tile are kept; same as tile.ts). g must be a column evaluated only once. */
const simplifiedOf = (n: Names, tolerance: () => string) => (g: string): string =>
    `CASE WHEN ${n.fn("st_xmax")}(${n.fn("box3d")}(${g})) - ${n.fn("st_xmin")}(${n.fn("box3d")}(${g})) < ${tolerance()}::float8
                     AND ${n.fn("st_ymax")}(${n.fn("box3d")}(${g})) - ${n.fn("st_ymin")}(${n.fn("box3d")}(${g})) < ${tolerance()}::float8
                THEN ${g} ELSE ${n.fn("st_simplify")}(${g}, ${tolerance()}::float8, true) END`

/**
 * Shape rows of a polygon or boundary layer at zoom z (code, level, name, g = shape clipped to the tile extent and transformed to 3857; not simplified).
 * detail tells whether the original boundary is used. Polygons are clipped to the tile extent (with margin, lon/lat) first and transformed after
 * (st_clipbybox2d(geometry, box2d)): a state's original shape has over 20k points, so transforming then clipping takes 30 ms per tile, clipping first 10 ms (state, z14).
 */
const shapeRowsSql = (layer: BasemapLayer, z: number, n: Names, p: Params, env: string): { sql: string, detail: boolean } => {
    const clipped = (g: string) => `${n.fn("st_transform")}(${n.fn("st_clipbybox2d")}(${g}, ${env}::${n.fn("box2d")}), 3857::int4)`
    if (layer.detail && z >= layer.detail.minzoom) {
        const zoom = _.clamp(z, DETAIL_ZOOM_MIN, DETAIL_ZOOM_MAX)
        // Names come from the master row (original boundary rows have only code and shape). Only one row per code is valid on the day (the master check forbids overlaps).
        // Codes with no row valid on the layer's day are not drawn (same condition as low zooms). Original boundaries are taken as the union of days of layers using the same pair, so codes of other layers' days may appear.
        return {
            detail: true,
            sql: `SELECT d.code, d.level, m.name, ${clipped("d.geom")} AS g
            FROM ${n.details} AS d
            JOIN ${n.masters} AS m ON m.master_id = d.master_id AND m.level = d.level AND m.code = d.code
                AND m.valid_from <= ${p.add(layer.day)}::date AND ${p.add(layer.day)}::date < m.valid_to
            WHERE d.master_id = ${p.add(layer.master)}::text AND d.level = ANY(${p.add(layer.levels)}::text[]) AND d.source = ${p.add(layer.detail.source)}::text
                AND d.zoom = ${p.add(zoom)}::int2 AND d.geom OPERATOR(${n.fn("&&")}) ${env}`,
        }
    }
    return {
        detail: false,
        sql: `SELECT m.code, m.level, m.name, ${clipped("m.geom")} AS g
        FROM ${n.masters} AS m
        WHERE ${masterRowFilter("m", layer, p)} AND m.geom OPERATOR(${n.fn("&&")}) ${env}`,
    }
}

/**
 * Rows of a boundary layer. The outline of the same shapes as the polygon, merged into one per level (st_union makes an edge shared with a neighbor one line;
 * master shapes and original boundaries both share edge points with neighbors, as ST_CoverageSimplify shapes do), then simplified after joining
 * (simplifying per polygon would put the shared edge in two different places). The only attribute is level.
 * The outline also contains edges made by clipping to the tile extent (the outer edge of the margin), so the MVT margin is halved to drop them
 * (clip edges lie on the edge of the margin, so they never appear in the drawn area, which is the inside of the tile).
 */
const boundaryRowsSql = (layer: BasemapLayer, z: number, n: Names, p: Params, simplified: (g: string) => string, env: string): string => {
    const shapes = shapeRowsSql(layer, z, n, p, env)
    const geom = shapes.detail && z >= DETAIL_ZOOM_MIN ? "u.g" : simplified("u.g")
    return `SELECT pg_catalog.jsonb_build_object('level', u.level) AS props,
            ${n.fn("st_asmvtgeom")}(${geom}, bounds.tile::${n.fn("box2d")}, ${MVT_EXTENT}::int4, ${MVT_BUFFER / 2}::int4, true) AS mvtgeom
        FROM (SELECT s.level, ${n.fn("st_linemerge")}(${n.fn("st_union")}(${n.fn("st_boundary")}(s.g))) AS g FROM (${shapes.sql}) AS s GROUP BY s.level) AS u
        CROSS JOIN bounds`
}

/**
 * SQL of one tile (only the layers at z). Builds st_asmvt(rows, layer name) per layer and concatenates them (concatenated layer bytes form one MVT tile).
 * The layer name is passed as a value too. A layer with no rows yields empty bytes.
 */
const tileSql = (layers: BasemapLayer[], z: number, x: number, y: number, n: Names, locale: string): { text: string, values: unknown[] } => {
    const p = new Params()
    const [xmin, ymin, xmax, ymax] = TileBounds3857(z, x, y).map(v => `${p.add(v)}::float8`)
    // The tolerance is a value only when some layer is simplified (an unused value has no inferable type and fails).
    let toleranceParam: string | null = null
    const tolerance = () => toleranceParam ??= p.add(SimplifyToleranceForZoom(z))
    // The name locale is a value only when some layer emits names (not needed for boundary-only layers).
    let locParam: string | null = null
    const loc = () => locParam ??= p.add(locale)
    const env = envelope4326Of(n, xmin, ymin, xmax, ymax)
    const parts = layers.map((layer, i) => {
        const rows = layerRowsSql(layer, z, n, p, loc, tolerance, env)
        return `COALESCE((SELECT ${n.fn("st_asmvt")}(l, ${p.add(layer.id)}::text, ${MVT_EXTENT}::int4, 'mvtgeom'::text)
            FROM (SELECT r.props, r.mvtgeom FROM (${rows}) AS r WHERE r.mvtgeom IS NOT NULL) AS l), ''::bytea) AS l${i}`
    })
    const text = `WITH bounds AS (SELECT ${TileBoundsSelect(n.postgis, xmin, ymin, xmax, ymax)})
        SELECT ${layers.map((_l, i) => `t.l${i}`).join(" OPERATOR(pg_catalog.||) ")} AS mvt
        FROM (SELECT ${parts.join(",\n")} FROM bounds) AS t`
    return { text, values: p.values }
}

/** Whether a layer can have rows at z or deeper (layers whose maxzoom is below z are not checked; data presence and extent matter). */
const layersFrom = (layers: BasemapLayer[], z: number): BasemapLayer[] => layers.filter(l => l.maxzoom >= z)
/** Layers drawn at z */
const layersAt = (layers: BasemapLayer[], z: number): BasemapLayer[] => layers.filter(l => l.minzoom <= z && z <= l.maxzoom)

/**
 * Condition that a layer's shape touches the tile extent (with margin), used to check data presence. Besides master shapes and points,
 * a layer with an original boundary also checks the z14 original boundary (master shapes are simplified, so the original may stick out a little;
 * the z14 shape contains the ST_CoverageSimplify shape).
 */
const layerHitSql = (layer: BasemapLayer, n: Names, p: Params): string => {
    const col = layer.kind === "point" ? "m.point" : "m.geom"
    const master = `EXISTS (SELECT 1 FROM ${n.masters} AS m WHERE ${masterRowFilter("m", layer, p)} AND ${col} OPERATOR(${n.fn("&&")}) ${envelope4326(n)})`
    if (!layer.detail) { return master }
    return `(${master} OR EXISTS (SELECT 1 FROM ${n.details} AS d WHERE d.master_id = ${p.add(layer.master)}::text AND d.level = ANY(${p.add(layer.levels)}::text[])
        AND d.source = ${p.add(layer.detail.source)}::text AND d.zoom = ${DETAIL_ZOOM_MAX}::int2 AND d.geom OPERATOR(${n.fn("&&")}) ${envelope4326(n)}))`
}

// ------------------------------------------------------------------ Interior-only subtrees
//
// If, for every polygon layer drawn, the tile extent (with margin) is either covered by one polygon or touches no polygon, and there are no points,
// the tile contents are only the covering polygon squares (up to the margin), independent of position and zoom (polygons are clipped to the tile extent first,
// so the clipped shape is the tile extent itself). Descendant extents lie inside the parent extent, so descendants are the same. So the data check also
// detects interior-only tiles; descendants of an interior-only tile are neither checked nor sent to SQL, and the contents are built by SQL only once per
// combination of covering polygons. Shapes change with zoom (master shape at low zooms; original boundary zoom 11-14 are different shapes),
// so this is checked per shape variant used in the subtree. Columns at the east and west edges of the world have their extent clamped to +-180
// (TileBoundsSelect), so their contents differ and are not checked.

/** Shape variant a layer uses at zoom z: point, master (master shape), or d11-d14 (original boundary zoom) */
const variantAt = (layer: BasemapLayer, z: number): string =>
    layer.kind === "point" ? "point" : layer.detail && z >= layer.detail.minzoom ? `d${_.clamp(z, DETAIL_ZOOM_MIN, DETAIL_ZOOM_MAX)}` : "master"

/** Shape variants a layer uses from z downward (the subtree) */
const variantsFrom = (layer: BasemapLayer, z: number): string[] =>
    _.uniq(_.range(Math.max(z, layer.minzoom), layer.maxzoom + 1).map(zz => variantAt(layer, zz)))

/** Mark of an interior-only subtree. codes maps "layer id, variant" to the covering polygon (JSON of [level, code]) or '' (touches none). */
interface InteriorMark {
    codes: Map<string, string>
}
const variantKey = (layer: BasemapLayer, variant: string): string => `${layer.id}\u0000${variant}`

/**
 * Shapes of one layer variant clipped to the extent of a chunk (the tiles in one check) (a MATERIALIZED CTE). Same row conditions as drawing (master, levels, day,
 * boundary scenario and zoom, master rows valid on the day). Re-reading large shapes (a state's original shape has over 20k points) per tile and variant
 * takes 5-7 ms each, so they are read and clipped once per chunk (the result of the check equals that with unclipped shapes: the tile extent lies inside the chunk extent).
 * Not built for point layers.
 */
const variantShapesCte = (name: string, layer: BasemapLayer, variant: string, n: Names, p: Params, area: string): string => {
    const clip = (g: string) => `${n.fn("st_clipbybox2d")}(${g}, ${area})`
    const body = variant === "master"
        ? `SELECT ${clip("m.geom")} AS g, pg_catalog.jsonb_build_array(m.level, m.code)::text AS k FROM ${n.masters} AS m
           WHERE ${masterRowFilter("m", layer, p)} AND m.geom OPERATOR(${n.fn("&&")}) ${area}`
        : `SELECT ${clip("d.geom")} AS g, pg_catalog.jsonb_build_array(d.level, d.code)::text AS k FROM ${n.details} AS d
           JOIN ${n.masters} AS m ON m.master_id = d.master_id AND m.level = d.level AND m.code = d.code
               AND m.valid_from <= ${p.add(layer.day)}::date AND ${p.add(layer.day)}::date < m.valid_to
           WHERE d.master_id = ${p.add(layer.master)}::text AND d.level = ANY(${p.add(layer.levels)}::text[]) AND d.source = ${p.add(layer.detail!.source)}::text
               AND d.zoom = ${p.add(Number(variant.slice(1)))}::int2 AND d.geom OPERATOR(${n.fn("&&")}) ${area}`
    return `${name} AS MATERIALIZED (${body})`
}

/**
 * For one layer variant: '' if the tile extent touches nothing; the covering polygon's [level, code] if one polygon covers it (ST_Covers) and no other polygon touches it;
 * NULL otherwise. Polygons are read from the CTE of variantShapesCte (name).
 */
const variantCoverSql = (layer: BasemapLayer, variant: string, name: string, n: Names, p: Params): string => {
    const env = envelope4326(n)
    if (variant === "point") {
        return `CASE WHEN EXISTS (SELECT 1 FROM ${n.masters} AS m WHERE ${masterRowFilter("m", layer, p)} AND m.point OPERATOR(${n.fn("&&")}) ${env})
            THEN NULL ELSE ''::text END`
    }
    return `(SELECT CASE WHEN pg_catalog.count(*) = 0 THEN ''::text
                WHEN pg_catalog.count(*) = 1 AND pg_catalog.bool_and(${n.fn("st_covers")}(c.g, ${env})) THEN pg_catalog.max(c.k) END
            FROM ${name} AS c WHERE c.g OPERATOR(${n.fn("&&")}) ${env} AND ${n.fn("st_intersects")}(c.g, ${env}))`
}

/** Evaluates the per-variant expressions in order: NULL as soon as one is NULL (the rest are not evaluated); a jsonb array if all have values (OFFSET 0 keeps it from being inlined, so it is evaluated once). */
const coverChain = (exprs: string[]): string => exprs.length === 0 ? "'[]'::jsonb"
    : `(SELECT CASE WHEN x.v IS NULL THEN NULL ELSE pg_catalog.jsonb_build_array(x.v) OPERATOR(pg_catalog.||) ${coverChain(exprs.slice(1))} END
        FROM (SELECT ${exprs[0]} AS v OFFSET 0) AS x)`

/**
 * Copies a long-lived Buffer from Node's shared pool into its own allocation. pg's bytea is Buffer.from(hex), and one under 4 KiB is sliced from an 8 KiB shared pool,
 * so keeping it retains the whole pool chunk (interior contents are kept until the write finishes; a few hundred bytes of contents retained several KiB).
 */
const unpooled = (b: Buffer | null): Buffer | null => {
    if (!b) { return null }
    const copy = Buffer.allocUnsafeSlow(b.length)
    b.copy(copy)
    return copy
}

/** Key of interior-only subtree contents (the covering polygon per layer drawn at z). null if no layer covers anything (an empty tile). */
const interiorKey = (layers: BasemapLayer[], mark: InteriorMark, z: number): string | null => {
    const parts = layersAt(layers, z).map(l => [l.id, mark.codes.get(variantKey(l, variantAt(l, z))) ?? ""])
    return parts.some(([, code]) => code !== "") ? JSON.stringify(parts) : null
}

/** Number of tiles in one TilesWithData query */
const HAS_DATA_CHUNK = 256
/** Number of parents whose children are checked together (expandBatch in tile_enum.ts; children come 4 per parent, so one check is about HAS_DATA_CHUNK tiles) */
const EXPAND_BATCH = 64

/**
 * For each tile, whether the shapes of the layers drawn from that zoom downward touch its extent (tiles that are false and their children are skipped; tile_enum.ts).
 * If they touch and the subtree is interior-only, returns its mark (InteriorMark) and descendants are not checked. If interior-only but no layer covers anything,
 * nothing is drawn in the subtree, so returns false.
 */
const tilesWithData = async (client: pgClient, layers: BasemapLayer[], tiles: TileCoord[], n: Names, postgis: string): Promise<(boolean | InteriorMark)[]> => {
    const out = new Array<boolean | InteriorMark>(tiles.length).fill(true)
    for (const [zText, group] of Object.entries(_.groupBy(tiles.map((t, i) => ({ t, i })), e => e.t.z))) {
        const z = Number(zText)
        const active = layersFrom(layers, z)
        // Interior-only is checked only at zooms that have descendants (the maximum zoom has nothing to reuse it for). Point layers first (cheap).
        const variants = z < Math.max(-1, ...active.map(l => l.maxzoom))
            ? _.sortBy(active.flatMap(l => variantsFrom(l, z).map(v => ({ layer: l, variant: v }))), e => e.variant === "point" ? 0 : 1)
            : []
        for (let start = 0; start < group.length; start += HAS_DATA_CHUNK) {
            const chunk = group.slice(start, start + HAS_DATA_CHUNK)
            if (active.length === 0) {
                for (const e of chunk) { out[e.i] = false }
                continue
            }
            const p = new Params()
            // Columns at the east and west edges of the world are not checked for interior-only (see the comment above).
            const rows = chunk.map((e, k) => `(${TileBounds3857(e.t.z, e.t.x, e.t.y).map(v => `${p.add(v)}::float8`).join(", ")}, ${p.add(k)}::int4,
                ${p.add(variants.length > 0 && e.t.x > 0 && e.t.x < 2 ** e.t.z - 1)}::bool)`)
            const hit = active.map(l => layerHitSql(l, n, p)).join(" OR ")
            // Chunk extent (the union of tile extents plus margin, widened by 1/16 tile so that edges of clipped shapes never touch the tile extent). A lon/lat rectangle.
            const bounds3857 = chunk.map(e => TileBounds3857(e.t.z, e.t.x, e.t.y))
            const margin = (bounds3857[0][2] - bounds3857[0][0]) * (2 * MVT_BUFFER / MVT_EXTENT)
            const world = TileBounds3857(0, 0, 0)
            const area = [
                Math.max(world[0], Math.min(...bounds3857.map(b => b[0])) - margin), Math.min(...bounds3857.map(b => b[1])) - margin,
                Math.min(world[2], Math.max(...bounds3857.map(b => b[2])) + margin), Math.max(...bounds3857.map(b => b[3])) + margin,
            ]
            // The chunk extent is written with values only (going through a CTE column makes the plan read all rows via the B-tree; see the comment of envelope4326Of).
            // Values are added only when there is a polygon variant (an unused value has no inferable type and fails).
            let areaBox: string | null = null
            const areaOf = () => areaBox ??= `${n.fn("st_transform")}(${n.fn("st_makeenvelope")}(${area.map(v => `${p.add(v)}::float8`).join(", ")}, 3857::int4), 4326::int4)::${n.fn("box2d")}`
            const ctes = variants.map((e, k) => e.variant === "point" ? null : variantShapesCte(`s${k}`, e.layer, e.variant, n, p, areaOf()))
            const interior = variants.length > 0
                ? `CASE WHEN v.chk THEN ${coverChain(variants.map((e, k) => variantCoverSql(e.layer, e.variant, `s${k}`, n, p)))} END` : "NULL::jsonb"
            const res = await Query({
                text: `${_.compact(ctes).length > 0 ? `WITH ${_.compact(ctes).join(",\n")}` : ""}
                    SELECT v.ord, (${hit}) AS has_data, ${interior} AS interior
                    FROM (VALUES ${rows.join(", ")}) AS v(xmin, ymin, xmax, ymax, ord, chk)
                    CROSS JOIN LATERAL (SELECT ${TileBoundsSelect(postgis, "v.xmin", "v.ymin", "v.xmax", "v.ymax")}) AS bounds`,
                values: p.values,
                expandSchema: false,
            }, client, true) as pg.QueryResult<{ ord: number, has_data: boolean, interior: string[] | null }>
            // Tiles not returned stay as "has data" (err on the side of not skipping).
            for (const r of res.rows ?? []) {
                if (r.has_data === false) { out[chunk[r.ord].i] = false; continue }
                if (!Array.isArray(r.interior) || r.interior.length !== variants.length) { continue }
                if (r.interior.every(code => code === "")) { out[chunk[r.ord].i] = false; continue }
                out[chunk[r.ord].i] = { codes: new Map(variants.map((e, k) => [variantKey(e.layer, e.variant), r.interior![k]])) }
            }
        }
    }
    return out
}

/** Extent of a layer's shape (EPSG:4326; one or two boxes of the narrower longitude arc; null if none). Taken the same way as DataBbox in tile.ts. */
const layersBbox = async (client: pgClient, layers: BasemapLayer[], n: Names, postgis: string): Promise<LonLatBoxes | null> => {
    const p = new Params()
    const shapes = layers.flatMap(l => {
        const col = l.kind === "point" ? "m.point" : "m.geom"
        const master = `SELECT ${col} AS g FROM ${n.masters} AS m WHERE ${masterRowFilter("m", l, p)} AND ${col} IS NOT NULL`
        return l.detail ? [master, `SELECT d.geom AS g FROM ${n.details} AS d WHERE d.master_id = ${p.add(l.master)}::text
            AND d.level = ANY(${p.add(l.levels)}::text[]) AND d.source = ${p.add(l.detail.source)}::text AND d.zoom = ${DETAIL_ZOOM_MAX}::int2`] : [master]
    })
    const box = (col: string) => {
        const b = `s.${col}::${postgis}.box3d`
        return `pg_catalog.json_build_array(${postgis}.st_xmin(${b}), ${postgis}.st_ymin(${b}), ${postgis}.st_xmax(${b}), ${postgis}.st_ymax(${b}))`
    }
    const row = (await Query({
        text: `SELECT ${box("ext")} AS extent, ${box("sext")} AS shifted
               FROM (SELECT ${postgis}.st_extent(u.g) AS ext, ${postgis}.st_extent(${postgis}.st_shiftlongitude(u.g)) AS sext FROM (${shapes.join("\nUNION ALL\n")}) AS u) AS s
               WHERE s.ext IS NOT NULL`,
        values: p.values,
        expandSchema: false,
    }, client, true) as pg.QueryResult<{ extent: number[], shifted: number[] | null }>).rows?.[0]
    return row ? NarrowerBoxes(row.extent, row.shifted) : null
}

/**
 * Checks the source is readable (once, before building or when requested). Missing tables or columns, or no privilege: basemap_source_unreadable (409).
 * The tile-server metadata connection cannot read the kazamap system schema (different connection user, or another DB, e.g. an external tenant).
 */
const assertReadable = async (client: pgClient, req: Pick<BasemapRequest, "schema" | "prefix" | "layers">, postgis: string): Promise<void> => {
    const n = namesOf(req, postgis)
    const sqls = [`SELECT master_id, level, code, name, valid_from, valid_to, point, geom FROM ${n.masters} WHERE false`]
    if (req.layers.some(l => l.detail)) { sqls.push(`SELECT master_id, level, source, code, zoom, geom FROM ${n.details} WHERE false`) }
    for (const text of sqls) {
        try {
            await Query({ text, expandSchema: false }, client)
        } catch (e) {
            const code = PgErrorCode(e)
            if (code && ["42501", "42P01", "3F000", "42703"].includes(code)) {
                throw new LayerError("basemap_source_unreadable", 409,
                    `the region masters of kazamap are not readable from this tile-server (SQLSTATE ${code}: no privilege, or another database)`)
            }
            throw e
        }
    }
}

// ------------------------------------------------------------------ Jobs

const BUILD_COLUMNS = "basemap_id, job_uid, status, destination, location, tile_url, min_zoom, max_zoom, tiles_total, tiles_done, tile_count, tile_contents, bytes, error_message, built_at, created_at, updated_at"

export type BasemapBuildResult =
    | { mode: "sync"; row: AnyObject }
    | { mode: "async"; basemap_id: string; job_uid: string; status: "building"; job_status_url: string }

/** Connection of a dedicated pool (does not use up delivery or seed connections). statement_timeout is the same as seed (no limit by default). */
const BUILD_POOL = "basemap-build"
const borrow = async (max: number): Promise<pg.PoolClient> => {
    const client = await TryDedicatedClient(BUILD_POOL, max)
    if (!client) { throw new LayerError("basemap_build_busy", 429, "no connection is free for building basemaps (another build is running)") }
    await Query({ text: "SELECT pg_catalog.set_config('statement_timeout', $1, false)", values: [String(SeedStatementTimeoutMs())] }, client)
    // JIT is turned off: the check SQL has a large cost estimate, and JIT compilation (optimization) alone took 14 s per run (execution took 1 s).
    // Short per-tile statements run tens of thousands of times, so JIT never pays off. This applies only to connections of this dedicated pool.
    await Query({ text: "SELECT pg_catalog.set_config('jit', 'off', false)" }, client)
    return client
}

/**
 * Marks building rows that stopped (updated_at older than BUILD_LOST_MS) as error. Runs on request or when status is read; not part of the periodic GC.
 * Rows being built by this process are excluded, and their updated_at is advanced: after host sleep the clock jumps by the stopped time,
 * so a status read before the heartbeat would see them as stale; this keeps other tile-servers from treating them as stopped.
 */
const markLost = async (basemapId: string): Promise<void> => {
    const mine = RunningJobIds("basemap_builds")
    if (mine.length > 0) {
        await Query({
            text: "UPDATE $T{basemap_builds} SET updated_at = clock_timestamp() WHERE basemap_id = $1 AND status = 'building' AND id = ANY($2::bigint[])",
            values: [basemapId, mine],
        })
    }
    const old = (await Rows<{ id: string }>(
        `SELECT id::text FROM $T{basemap_builds}
         WHERE basemap_id = $1 AND status = 'building' AND NOT (id = ANY($3::bigint[]))
           AND updated_at < clock_timestamp() - make_interval(secs => CASE WHEN request ? 'ready_made' THEN $4::float8 ELSE $2::float8 END)`,
        [basemapId, BUILD_LOST_MS / 1000, mine, RECEIVE_LOST_MS / 1000])) ?? []
    if (!old.length) { return }
    // If the queue state is unreadable (Redis is down), proceed as before (waiting rows do not advance either).
    const queued = await QueuedBasemapBuildIds(old.map(r => r.id)).catch(e => {
        console.warn("[BASEMAP]", "could not read the basemap-build queue", (e as Error)?.message)
        return [] as string[]
    })
    const lost = old.map(r => r.id).filter(id => !queued.includes(id))
    if (!lost.length) { return }
    await Query({
        text: `UPDATE $T{basemap_builds} SET status = 'error', error_message = 'lost: the build stopped without finishing', updated_at = clock_timestamp()
               WHERE basemap_id = $1 AND status = 'building' AND id = ANY($2::bigint[])`,
        values: [basemapId, lost],
    })
}

/**
 * Adds to building rows whether they wait in the queue (queued) and which basemap is being built before them (queued_after: the oldest building row
 * of the same tenant). Used for "waiting" on the screen.
 */
const withQueue = async (row: AnyObject | null, buildId: string): Promise<AnyObject | null> => {
    if (row?.status !== "building") { return row }
    const queued = (await QueuedBasemapBuildIds([buildId]).catch(() => [])).length > 0
    if (!queued) { return { ...row, queued: false, queued_after: null } }
    const ahead = await First<{ basemap_id: string }>(
        `SELECT basemap_id FROM $T{basemap_builds} WHERE status = 'building' AND id <> $1 ORDER BY id LIMIT 1`, [buildId])
    return { ...row, queued: true, queued_after: ahead?.basemap_id ?? null }
}

/**
 * Creates the building row, only when the same basemap has none being built (one statement, so of two simultaneous requests only one wins).
 * Otherwise 409.
 */
const insertBuilding = async (basemapId: string, request: object, destination: string | null, minZoom: number, maxZoom: number): Promise<{ id: string, job_uid: string }> => {
    const row = await First<{ id: string, job_uid: string }>(
        `INSERT INTO $T{basemap_builds} (basemap_id, status, request, destination, min_zoom, max_zoom)
         SELECT $1, 'building', $2::jsonb, $3, $4, $5
         WHERE NOT EXISTS (SELECT 1 FROM $T{basemap_builds} WHERE basemap_id = $1 AND status = 'building')
         RETURNING id, job_uid`,
        [basemapId, JSON.stringify(request), destination, minZoom, maxZoom],
    )
    if (row) { return row }
    // Attach the job_uid of the building job (so the api can keep watching a job it lost track of by re-requesting; same shape as the 409 detail of POST /layers).
    // Not for a file being received: the api would record it as built there.
    const running = await First<{ job_uid: string }>(
        `SELECT job_uid FROM $T{basemap_builds} WHERE basemap_id = $1 AND status = 'building' AND NOT request ? 'ready_made' ORDER BY id DESC LIMIT 1`, [basemapId])
    throw new LayerError("basemap_build_running", 409, `basemap "${basemapId}" is being built`, running ? { job_uid: running.job_uid } : undefined)
}

/**
 * `POST /basemaps/:id/build`. Building rows that stopped (updated_at older than BUILD_LOST_MS) become error; if a row is still being built, 409.
 * Readability is checked at request time (if unreadable, 409 and no row is created).
 */
export const CreateBasemapBuild = async (basemapId: string, body: unknown): Promise<BasemapBuildResult> => {
    if (!BASEMAP_ID_RE.test(basemapId)) { throw new LayerError("not_found", 404) }
    const req = ParseBasemapRequest(body)
    const mode = (body as AnyObject).mode ?? "sync"
    if (!["sync", "async"].includes(mode)) { throw invalid("mode must be sync or async") }
    const client = await Client()
    try {
        await assertReadable(client, req, await PostgisSchema(client))
    } finally {
        await RollbackAndRelease(client)
    }
    await markLost(basemapId)
    const minZoom = Math.min(...req.layers.map(l => l.minzoom))
    const maxZoom = Math.max(...req.layers.map(l => l.maxzoom))
    const row = await insertBuilding(basemapId, req, req.destination, minZoom, maxZoom)
    if (mode === "async") {
        await EnqueueBasemapBuild({ build_id: row.id, basemap_id: basemapId })
        return { mode: "async", basemap_id: basemapId, job_uid: row.job_uid, status: "building", job_status_url: jobStatusUrl(basemapId, row.job_uid) }
    }
    await runBasemapBuild(row.id, basemapId)
    return { mode: "sync", row: (await fetchBuild(row.id))! }
}

const fetchBuild = (id: string): Promise<AnyObject | null> => First<AnyObject>(`SELECT ${BUILD_COLUMNS} FROM $T{basemap_builds} WHERE id = $1`, id)

/** `GET /basemaps/:id/jobs/:job_uid`. null if none. A stopped building row is turned into error before returning. */
export const GetBasemapBuild = async (basemapId: string, jobUid: string): Promise<AnyObject | null> => {
    if (!BASEMAP_ID_RE.test(basemapId)) { return null }
    await markLost(basemapId)
    const row = await First<AnyObject>(`SELECT id::text AS __id, ${BUILD_COLUMNS} FROM $T{basemap_builds} WHERE basemap_id = $1 AND job_uid = $2`, [basemapId, jobUid])
    if (!row) { return null }
    const { __id, ...rest } = row
    return withQueue(rest, String(__id))
}

/** Called from the queue (shares the pmtiles-export queue) */
export const ProcessBasemapBuildJob = async (data: { build_id: string, basemap_id: string }): Promise<void> => {
    await runBasemapBuild(data.build_id, data.basemap_id)
}

/**
 * SECURITY (file access): returns the real path of a row's file_path only if it points inside .basemaps/<id>/ of the current tenant's storage
 * (same idea as ownedPmtilesPath in pmtiles.ts: rows live in the tenant's DB, so a rewritten DB could otherwise make us serve or delete arbitrary files).
 */
const ownedPath = async (filePath: string | null | undefined, basemapId: string): Promise<string | null> => {
    if (!filePath) { return null }
    let real: string
    let base: string
    try {
        real = await fsp.realpath(filePath)
        base = await fsp.realpath(pmtilesDir())
    } catch {
        return null
    }
    const segments = path.relative(base, real).split(path.sep)
    const expected = [...TenantPathSegments(), LOCAL_SEGMENT, basemapId]
    if (segments.length === expected.length + 1 && expected.every((seg, i) => segments[i] === seg)) { return real }
    console.warn("[SECURITY]", _.jsonStringify({
        position: "BASEMAP", reason: "file_path_outside_pmtiles_dir", basemap_id: basemapId,
        message: "basemap_builds.file_path points outside this tenant's PMTILES_DIR; not served or deleted (was the tile-server table edited?)",
    }))
    return null
}

/** `GET /basemaps/:id/latest.pmtiles` (no authentication): the latest finished file in the default storage. null if none. */
export const GetLatestBasemapFilePath = async (basemapId: string): Promise<string | null> => {
    if (!BASEMAP_ID_RE.test(basemapId)) { return null }
    const row = await First<{ file_path: string | null }>(
        `SELECT file_path FROM $T{basemap_builds} WHERE basemap_id = $1 AND status = 'active' AND destination IS NULL AND file_path IS NOT NULL ORDER BY id DESC LIMIT 1`,
        [basemapId])
    return ownedPath(row?.file_path, basemapId)
}

/**
 * When a build finishes, deletes the previous rows of the same basemap (those not being built) and the files in the default storage. Failures are only logged.
 * A stopped building row (process died) has no file_path written, so the in-progress file name is built from the row id and deleted.
 */
const prunePrevious = async (basemapId: string, buildId: string): Promise<void> => {
    try {
        const rows = await Rows<{ id: string, file_path: string | null }>(
            `DELETE FROM $T{basemap_builds} WHERE basemap_id = $1 AND id < $2 AND status <> 'building' RETURNING id, file_path`, [basemapId, buildId]) ?? []
        for (const r of rows) {
            const partial = /^\d+$/.test(String(r.id)) ? path.join(localDir(basemapId), `${r.id}.pmtiles`) : null
            for (const p of _.uniq(_.compact([r.file_path, partial]))) {
                const owned = await ownedPath(p, basemapId)
                if (owned) { await _.swallow(() => fsp.unlink(owned)) }
            }
        }
    } catch (e) {
        console.warn("[BASEMAP]", "failed to prune previous builds", basemapId, (e as Error)?.message)
    }
}

/** The finished record is written only to this process's own row that is still building (same as activate in pmtiles.ts; a row already marked error as stopped is not revived). */
const activate = async (buildId: string, set: AnyObject): Promise<void> => {
    const keys = Object.keys(set)
    const done = await Rows<{ id: string }>(
        `UPDATE $T{basemap_builds} SET status = 'active', ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")}, built_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE id = $1 AND status = 'building' RETURNING id`,
        [buildId, ...keys.map(k => set[k])])
    if (_.isEmpty(done)) { throw new LayerError("basemap_build_superseded", 409, "the build was stopped while it was being written") }
}

const recordFailure = (buildId: string, err: LayerError): Promise<unknown> => _.swallow(() => Query({
    text: "UPDATE $T{basemap_builds} SET status = 'error', error_message = $1, updated_at = clock_timestamp() WHERE id = $2 AND status = 'building'",
    values: [err.message, buildId],
}))

const runBasemapBuild = async (buildId: string, basemapId: string): Promise<void> => {
    // When the BullMQ lock expires (host sleep, event loop stall), the same job runs again as stalled. If this process is still building it,
    // do not build again (two writers would write the same file).
    if (IsJobRunningHere("basemap_builds", buildId)) {
        console.warn("[BASEMAP]", `the build ${buildId} of ${basemapId} is already running in this process (the job was retried as stalled); not starting it again`)
        return
    }
    let cleanup: string | null = null
    let writer: BasemapPmtilesWriter | null = null
    const clients: pg.PoolClient[] = []
    const heartbeat = StartHeartbeat("basemap_builds", buildId)
    try {
        const self = await First<{ request: BasemapRequest }>(
            `SELECT request FROM $T{basemap_builds} WHERE id = $1 AND basemap_id = $2 AND status = 'building'`, [buildId, basemapId])
        if (!self) {
            // A stalled re-run that arrives right after the first run completed (active): write nothing and finish normally (not recorded as a failure in the history).
            const done = await First<{ status: string }>(`SELECT status FROM $T{basemap_builds} WHERE id = $1 AND basemap_id = $2`, [buildId, basemapId])
            if (done && done.status !== "building") {
                console.warn("[BASEMAP]", `the build ${buildId} of ${basemapId} is already ${done.status} (the job was retried as stalled); nothing to do`)
                return
            }
            throw new LayerError("not_found", 404, `the build of basemap "${basemapId}" is not found`)
        }
        // The row contents live in the tenant's DB too, so validate what was read again.
        const req = ParseBasemapRequest(self.request)
        const destination = ResolveDestination(req.destination, "pmtiles")
        checkDestination(destination)
        const threads = buildThreads()
        for (let i = 0; i < threads + 1; i++) { clients.push(await borrow(threads + 1)) }
        const [enumClient, ...tileClients] = clients
        const postgis = await PostgisSchema(enumClient)
        await assertReadable(enumClient, req, postgis)
        const n = namesOf(req, postgis)
        const boxes = await layersBbox(enumClient, req.layers, n, postgis)
        if (!boxes) { throw new LayerError("basemap_empty", 422, `basemap "${basemapId}" has no shapes (are the region masters loaded?)`) }
        const minZoom = Math.min(...req.layers.map(l => l.minzoom))
        const maxZoom = Math.max(...req.layers.map(l => l.maxzoom))
        const total = CountTiles(boxes, minZoom, maxZoom)
        await Query({ text: "UPDATE $T{basemap_builds} SET tiles_total = $1, updated_at = clock_timestamp() WHERE id = $2", values: [total, buildId] })

        const dir = localDir(basemapId)
        await fsp.mkdir(dir, { recursive: true })
        const filePath = path.join(dir, `${buildId}.pmtiles`)
        await _.swallow(() => fsp.unlink(filePath))
        writer = new BasemapPmtilesWriter(filePath)
        cleanup = filePath

        // Progress: finished cells (built, plus skipped because there is no data)
        let done = 0
        let reportedAt = Date.now()
        const report = async () => {
            if (Date.now() - reportedAt < PROGRESS_INTERVAL_MS) { return }
            reportedAt = Date.now()
            await Query({ text: "UPDATE $T{basemap_builds} SET tiles_done = $1, updated_at = clock_timestamp() WHERE id = $2 AND status = 'building'", values: [done, buildId] })
        }
        const tiles = EnumerateTiles<InteriorMark>(boxes, minZoom, maxZoom, ts => tilesWithData(enumClient, req.layers, ts, n, postgis), skipped => { done += skipped },
            { expandBatch: EXPAND_BATCH })
        // Contents of interior-only subtrees (built by SQL only once per combination of covering polygons)
        const interiorTiles = new Map<string, Promise<Buffer | null>>()
        const w = writer
        // Build in parallel: next of the enumeration (an async generator) resolves in order, so each worker just fetches the next tile.
        // When one worker fails, the others stop taking tiles (the first failure is thrown after all have finished; connections are not returned before that).
        let failure: unknown = null
        let yieldedAt = Date.now()
        await Promise.all(tileClients.map(async client => {
            while (failure === null) {
                if (Date.now() - yieldedAt >= YIELD_INTERVAL_MS) {
                    await new Promise(resolve => setImmediate(resolve))
                    yieldedAt = Date.now()
                }
                const next = await tiles.next().catch(e => { failure ??= e; return { done: true as const, value: undefined } })
                if (next.done) { return }
                const t = next.value
                const layers = layersAt(req.layers, t.z)
                if (layers.length > 0) {
                    const generate = async (): Promise<Buffer | null> => {
                        const { text, values } = tileSql(layers, t.z, t.x, t.y, n, req.name_locale)
                        const res = await Query({ text, values, expandSchema: false }, client, true) as pg.QueryResult<{ mvt: Buffer }>
                        return res.rows?.[0]?.mvt ?? null
                    }
                    let mvt: Buffer | null
                    if (t.mark) {
                        const key = interiorKey(req.layers, t.mark, t.z)
                        let made = key === null ? undefined : interiorTiles.get(key)
                        if (key !== null && !made) {
                            made = generate().then(unpooled)
                            interiorTiles.set(key, made)
                        }
                        mvt = made ? await made : null
                    } else {
                        mvt = await generate()
                    }
                    if (mvt && mvt.length > 0) { await w.add(t.z, t.x, t.y, mvt) }
                }
                done++
                await report()
            }
        }).map(p => p.catch(e => { failure ??= e })))
        if (failure !== null) { throw failure }
        // The row exists but no tile was produced (every shape is smaller than the tile grid).
        if (writer.tiles === 0) { throw new LayerError("basemap_empty", 422, `basemap "${basemapId}" has no tiles at zoom ${minZoom}-${maxZoom}`) }
        const metadata = {
            name: basemapId,
            format: "pbf",
            vector_layers: req.layers.map(l => ({ id: l.id, minzoom: l.minzoom, maxzoom: l.maxzoom, fields: { code: "String", level: "String", name: "String" } })),
        }
        const stats = await writer.finish(metadata, boxes)
        const counts = { tiles_done: total, tile_count: stats.tiles, tile_contents: stats.contents, bytes: stats.bytes }
        if (destination) {
            const key = DestinationKey(destination, DESTINATION_SEGMENT, basemapId, LATEST_FILE)
            await OpenDestinationWriter(destination).putFile(key, filePath, { contentType: "application/vnd.pmtiles" })
            await activate(buildId, { ...counts, location: key, tile_url: DestinationUrl(destination, key) })
        } else {
            await activate(buildId, { ...counts, file_path: filePath, tile_url: latestUrl(basemapId) })
            cleanup = null
        }
        await prunePrevious(basemapId, buildId)
        console.log("[BASEMAP]", `built ${basemapId}: ${stats.tiles} tiles (${stats.contents} contents, ${stats.bytes} bytes)`)
    } catch (e) {
        const err = await toLayerError(e)
        await recordFailure(buildId, err)
        throw err
    } finally {
        heartbeat.stop()
        writer?.close()
        for (const c of clients) { await RollbackAndRelease(c) }
        if (cleanup) { await _.swallow(() => fsp.unlink(cleanup!)) }
    }
}

// ------------------------------------------------------------------ Ready-made files
//
// SECURITY (basemap packages): the bytes come from outside (a download, or a file an administrator handed over) and are served without authentication on
// the web UI's origin.
// - The endpoint needs the key even with TILE_SERVER_AUTH=none (requireApiKey in service/basemaps.ts).
// - Nothing the caller sends goes into a path: the file is .basemaps/<id>/<row id>.pmtiles, as for a build.
// - The row becomes active only after CheckBasemapPmtiles passes on the written file. Until then, and after any failure, the previous file is served.
// When changing: keep the check after the last write and before activate.

const SHA256_RE = /^[0-9a-f]{64}$/
/** Maximum size of a ready-made file (PREBUILT_BASEMAP_MAX_BYTES in plugin-api) */
const IMPORT_MAX_BYTES = 2 * 1024 ** 3

/** Validates what the caller says the file is (the X-Basemap-File header: JSON in base64url). */
export const ParseBasemapFileHeader = (basemapId: string, header: unknown): BasemapPmtilesExpected => {
    const v = typeof header === "string" ? _.swallow(() => JSON.parse(Buffer.from(header, "base64url").toString("utf8"))) as unknown : null
    if (!_.isPlainObject(v)) { throw invalid("X-Basemap-File must be a JSON object in base64url") }
    const o = v as AnyObject
    onlyKeys(o, ["sha256", "bytes", "tile_count", "min_zoom", "max_zoom", "layers"], "X-Basemap-File")
    if (!Number.isInteger(o.bytes) || o.bytes < 1 || o.bytes > IMPORT_MAX_BYTES) { throw invalid(`bytes must be 1-${IMPORT_MAX_BYTES}`) }
    if (!Number.isSafeInteger(o.tile_count) || o.tile_count < 1) { throw invalid("tile_count must be a positive integer") }
    if (!isZoom(o.min_zoom) || !isZoom(o.max_zoom) || o.min_zoom > o.max_zoom) { throw invalid(`min_zoom and max_zoom must be integers 0-${MAX_ZOOM}`) }
    if (!Array.isArray(o.layers) || o.layers.length === 0 || o.layers.length > LAYERS_MAX) { throw invalid(`layers must be 1-${LAYERS_MAX} ids`) }
    const layers = (o.layers as unknown[]).map((l, i) => pickString(l, LAYER_ID_RE, `layers[${i}]`))
    if (_.uniq(layers).length !== layers.length) { throw invalid("layers: ids must be unique") }
    return {
        basemap_id: basemapId, sha256: pickString(o.sha256, SHA256_RE, "sha256"), bytes: o.bytes, tile_count: o.tile_count,
        min_zoom: o.min_zoom, max_zoom: o.max_zoom, layers,
    }
}

/**
 * Writes the body to a new file, at most `bytes`. The stream is not destroyed on failure (destroying a request closes its socket, and the caller could
 * not be told the reason).
 */
const receiveFile = async (body: Readable, filePath: string, bytes: number): Promise<void> => {
    const file = await fsp.open(filePath, "wx")
    try {
        let received = 0
        const chunks = body.iterator({ destroyOnReturn: false })
        for (;;) {
            const next = await chunks.next().catch((e: Error) => { throw new LayerError("basemap_upload_aborted", 400, `the upload stopped: ${e.message}`) })
            if (next.done) { break }
            const chunk = next.value as Buffer
            received += chunk.length
            if (received > bytes) {
                await chunks.return?.()
                throw new LayerError("basemap_file_invalid", 422, `size: more than the expected ${bytes} bytes`)
            }
            await file.appendFile(chunk)
        }
    } finally {
        await file.close()
    }
}

/** `PUT /basemaps/:id/file`. Returns the finished row. 409 while the same basemap is being built or received; 422 when the file is not what the header says. */
export const ImportBasemapFile = async (basemapId: string, header: unknown, body: Readable): Promise<AnyObject> => {
    if (!BASEMAP_ID_RE.test(basemapId)) { throw new LayerError("not_found", 404) }
    const expected = ParseBasemapFileHeader(basemapId, header)
    await markLost(basemapId)
    // request.layers has the same shape (objects with id) as a build's, so GetBasemapFileInfo reads both.
    const row = await insertBuilding(basemapId, { ready_made: true, layers: expected.layers.map(id => ({ id })) }, null, expected.min_zoom, expected.max_zoom)
    const heartbeat = StartHeartbeat("basemap_builds", row.id)
    let cleanup: string | null = null
    try {
        const dir = localDir(basemapId)
        await fsp.mkdir(dir, { recursive: true })
        const filePath = path.join(dir, `${row.id}.pmtiles`)
        await _.swallow(() => fsp.unlink(filePath))
        cleanup = filePath
        await receiveFile(body, filePath, expected.bytes)
        const reason = await CheckBasemapPmtiles(filePath, expected)
        if (reason) { throw new LayerError("basemap_file_invalid", 422, reason) }
        await activate(row.id, {
            tiles_total: expected.tile_count, tiles_done: expected.tile_count, tile_count: expected.tile_count, bytes: expected.bytes,
            file_path: filePath, tile_url: latestUrl(basemapId),
        })
        cleanup = null
        await prunePrevious(basemapId, row.id)
        console.log("[BASEMAP]", `received ${basemapId}: ${expected.tile_count} tiles (${expected.bytes} bytes)`)
        return (await fetchBuild(row.id))!
    } catch (e) {
        const err = await toLayerError(e)
        await recordFailure(row.id, err)
        throw err
    } finally {
        heartbeat.stop()
        if (cleanup) { await _.swallow(() => fsp.unlink(cleanup!)) }
    }
}

/** `GET /basemaps/:id/info`: what the served file is (its sha256 is computed on each call), to describe it when it is copied elsewhere. null if none. */
export const GetBasemapFileInfo = async (basemapId: string): Promise<Omit<BasemapPmtilesExpected, "basemap_id"> | null> => {
    const filePath = await GetLatestBasemapFilePath(basemapId)
    if (!filePath) { return null }
    const row = await First<{ request: { layers?: { id: string }[] } }>(
        `SELECT request FROM $T{basemap_builds} WHERE basemap_id = $1 AND id = $2 AND status = 'active'`, [basemapId, path.basename(filePath, ".pmtiles")])
    if (!row) { return null }
    return { ...await DescribeBasemapPmtiles(filePath), layers: (row.request.layers ?? []).map(l => l.id) }
}
