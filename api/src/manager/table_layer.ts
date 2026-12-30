import _ from "ansuko"
import { TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"
import { createHmac } from "node:crypto"
import { createReadStream } from "node:fs"
import http, { type IncomingMessage } from "node:http"
import https from "node:https"
import { pipeline } from "node:stream/promises"
import pg from "pg"
import { First, Query, pgClient } from "kazamap-shared/helpers/db"
import { type LonLatBoxes, NarrowerBoxes } from "kazamap-shared/helpers/lonlat_box"
import { StrictRoleMissing, UsesRoleLogin } from "./role_conn"
import type { MapRasterUrl } from "kazamap-shared/types/setup"
import type { LayerVisibility } from "kazamap-shared/types"
import type { BasemapPackage } from "kazamap-shared/types/basemap_package"
import { TileWriteBlocked } from "./tile_strict_guard"
import {
    AUTO_LAYER_TAG, TABLE_LAYER_KEY_PROPERTY, TABLE_LAYER_RESERVED_COLUMNS, TABLE_OVERVIEW_COUNT_PROPERTY, TABLE_OVERVIEW_SETTINGS, TableGeomColumn, TableLayerErrorReason, TableOverviewLevel,
    TableOverviewSetting,
} from "kazamap-shared/types/tables"
import type {
    LayerAutoPmtilesRun, LayerAutoPmtilesSetting, LayerAutoRasterSeedRun, LayerAutoSeedMaxZoom, LayerAutoSeedRun, LayerRasterShape, LayerSimplify,
} from "kazamap-shared/types/layers"
import { BuildRowsPlan, FromSql, KeyJsonExpr, Params, Plan, RowsMeta, TABLE_ALIAS, TryWithCountTimeout } from "./table_rows"

// Map layers for the table view, and the API's calls to the tile server.
//
// SECURITY (building SQL, registering with the tile server):
// - The SQL has only the fixed form SELECT <key (JSON array as text)>, <geometry column> FROM <schema>.<table> [WHERE filters].
//   As for rows, identifiers are tables_info values quoted with pg.escapeIdentifier (reusing BuildRowsPlan / FromSql).
//   The client only gives the geometry column name (matched against geom_columns), filters (validated by BuildRowsPlan) and
//   reference label columns (matched against tables_info columns by ResolveLayerColumns).
// - Filter values are passed as values (the tile server runs the SQL as a subquery for every tile and binds values). There is no
//   view or literal expansion of $n, so identifiers may contain $ followed by digits.
// - layer_id is the tile server's content hash (determined by the SQL). As is, it could be computed from the table name and read
//   through unauthenticated tile requests, and users with different pg_role would share one layer (read with the first creator's
//   privileges). So the SQL starts with /* kazamap:<HMAC(secret, pg_role)> */: the same role, table and conditions reuse a layer,
//   a different role gets a different layer, and layer_id cannot be computed without the secret.
// - pg_role is passed to the tile server, which records it in map_configs and does SET LOCAL ROLE pg_role for every probe,
//   cache table build and tile response (no view is created, so nothing depends on the user's table).
// - Auto-created layers are tagged (kazamap:auto and kazamap:table:<uid>); cleanup is left to the tile server's GC.
// When changing: keep the HMAC prefix on every SQL sent to the tile server, and never take layer ids from the client.

/** Tags marking auto-created layers, used by the tile server's GC. */
export const TABLE_LAYER_TAGS = (uid: string) => [AUTO_LAYER_TAG, `kazamap:table:${uid}`]

/** Error with an API reason and HTTP status. */
export class TableLayerError extends Error {
    constructor(public reason: TableLayerErrorReason, public statusCode: number) {
        super(reason)
    }
}

const tileServerUrl = () => _.trim(process.env.TILE_SERVER_INTERNAL_URL) || undefined
/** Whether the tile server can be called (URL and API key are set). Without them, calls fail with 503 tile_server_unavailable. */
export const TileServerConfigured = (): boolean => !!tileServerUrl() && !!TileServerApiKey()

let connectionRole: string | undefined
/** Number of connection switches, so a SESSION_USER result read before a switch is not remembered after it. */
let connectionRoleEpoch = 0

/**
 * Forgets the remembered connection role name (when the database connection changes, the connecting user may change).
 * Otherwise the old user's name would keep being sent to the tile server after a switch.
 */
export const ForgetTileConnectionRole = () => {
    connectionRole = undefined
    connectionRoleEpoch++
}

/**
 * SECURITY (privileges): the pg_role passed to the tile server. Users without pg_role (simple mode) pass the API's connection role
 * (kazamap_app). Otherwise the tile server would read as its own connection role, bypassing RLS that applies to kazamap_app,
 * and keep serving after a REVOKE from kazamap_app.
 * In the bundled setup the tile server connects as the same user (setup gives it the same db.yaml). With a different user, make the
 * tile server's connection role a member of this role (without SET ROLE, layers cannot be created and it is a 403).
 * The name is remembered in the process (dropped on connection change by ForgetTileConnectionRole).
 */
export const TileLayerRole = async (pgRole: string | null): Promise<string> => {
    if (pgRole) { return pgRole }
    // Strict mode never creates layers without a role (the tile server also rejects self in strict mode).
    if (StrictRoleMissing(pgRole)) { throw new TableLayerError("role_required", 403) }
    if (connectionRole) { return connectionRole }
    const epoch = connectionRoleEpoch
    const role = (await First<{ role: string }>("SELECT SESSION_USER AS role"))?.role
    if (!role) { throw new Error("failed to read the connection role") }
    if (epoch === connectionRoleEpoch) { connectionRole = role }
    return role
}

/**
 * SECURITY (role switching): in strict mode, layers of users with pg_role send `role_login: true` to the tile server. If the tile
 * server cannot run that pg_role on a login connection (only the tile server is in simple mode, or the role is not in roles), it
 * answers 403 role_not_configured, so no layer lets user code get back to the tile server's connection role. Not sent in simple
 * mode (in strict mode, users without a role already get 403 role_required from TileLayerRole).
 */
export const TileRoleLogin = (pgRole: string | null | undefined): { role_login?: true } => UsesRoleLogin(pgRole) ? { role_login: true } : {}

/** Maps the tile server's 403 role_not_configured (no login connection) and role_required (no role) to API reasons; otherwise undefined. */
const roleLoginError = (body: { reason?: string } | null): TableLayerError | undefined =>
    body?.reason === "role_not_configured" ? new TableLayerError("role_not_configured", 403)
        // A layer without a role in strict mode
        : body?.reason === "role_required" ? new TableLayerError("role_required", 403) : undefined

/** SECURITY (layer ids): prefix making layer_id unguessable and separate per pg_role (HMAC keyed with the tile server API key). */
const layerSalt = (pgRole: string | null, key: string) =>
    createHmac("sha256", key).update(`kazamap:table-layer:${pgRole ?? ""}`).digest("hex").slice(0, 32)

/** TABLESAMPLE methods (fixed strings only, since they are embedded in SQL) and percentage. */
export const TABLE_SAMPLE_METHODS = ["BERNOULLI", "SYSTEM"] as const
/** A TABLESAMPLE clause: method and percentage. */
export interface TableSample {
    method: (typeof TABLE_SAMPLE_METHODS)[number]
    percent: number
}

/** Layer SQL with its bind values, plan and geometry column. */
export interface TableLayerSql {
    sql: string
    values: unknown[]
    plan: Plan
    geom: TableGeomColumn
    /** Columns in tile properties (excluding the geometry column and key property), in SELECT order. Used to check tile_columns. */
    propertyNames: string[]
}

/**
 * SECURITY (identifiers): matches the client's geometry column name against geom_columns (only columns readable by the effective
 * role; the SQL gets the geom_columns string). 400 invalid_geom_column if missing, 422 unknown_srid if the SRID is unknown
 * (shared by layers and previews).
 */
export const ResolveGeomColumn = (meta: RowsMeta, geomColumn: unknown): TableGeomColumn => {
    const readable = new Set(meta.readable_columns ?? [])
    const geom = typeof geomColumn === "string"
        ? (meta.geom_columns ?? []).find(g => g.name === geomColumn && readable.has(g.name))
        : undefined
    if (!geom) { throw new TableLayerError("invalid_geom_column", 400) }
    if (!(geom.srid > 0)) { throw new TableLayerError("unknown_srid", 422) }
    return geom
}

/**
 * Matches the columns to put on an ad hoc layer (reference labels: the list label and map label columns combined).
 * Omitted, null or empty means none. Deduplicated and reordered by tables_info columns (attnum order), so the sending order does
 * not change the SQL (= layer_id).
 *
 * SECURITY (client column names become SQL identifiers):
 * - Returns only elements of tables_info columns (the SQL gets the columns' strings; client strings are only used for matching).
 * - Accepts only columns readable by the current effective role (readable_columns) that are not geometry columns (geom_columns)
 *   and not TABLE_LAYER_RESERVED_COLUMNS (the key property __kazamap_key, and mvtgeom / __kazamap_geom that the tile server adds
 *   in tile SQL). A non-array, a non-string value or any other column is 400 invalid_columns (nothing is silently dropped).
 * - The caller quotes them with pg.escapeIdentifier (BuildTableLayerSql). Values keep their original type (same as allColumns of saved layers).
 */
export const ResolveLayerColumns = (meta: RowsMeta, columns: unknown): string[] => {
    if (_.isNil(columns)) { return [] }
    if (!Array.isArray(columns) || !columns.every(c => typeof c === "string")) { throw new TableLayerError("invalid_columns", 400) }
    const wanted = new Set(columns as string[])
    const readable = new Set(meta.readable_columns ?? [])
    const geomNames = new Set((meta.geom_columns ?? []).map(g => g.name))
    const found = _.sortBy(meta.columns ?? [], c => c.attnum)
        .filter(c => wanted.has(c.name) && readable.has(c.name) && !geomNames.has(c.name) && !TABLE_LAYER_RESERVED_COLUMNS.includes(c.name))
    if (found.length !== wanted.size) { throw new TableLayerError("invalid_columns", 400) }
    return found.map(c => c.name)
}

/**
 * Builds the layer SQL (without the HMAC prefix; RegisterTableLayer adds it).
 * geomColumn must be in geom_columns and readable by the effective role. filter is the JSON string passed to BuildRowsPlan.
 * allColumns is for saved layers: besides the key and geometry column, every other column is included (for data-driven styling).
 * columns are an ad hoc layer's reference label columns (matched by ResolveLayerColumns); unused with allColumns.
 *
 * SECURITY (columns of saved layers):
 * - Columns are tables_info columns (as of the scan, attnum order) readable by the current effective role (readable_columns).
 *   Columns not readable under column grants are dropped (otherwise the LIMIT 0 check gives 403 and the layer cannot be created).
 * - Other geometry columns (geom_columns) are dropped (an MVT feature has one geometry, as for query layers).
 * - Columns named like the key property (__kazamap_key) or like columns the tile server adds in tile SQL (mvtgeom, __kazamap_geom)
 *   are dropped, as the names would clash (TABLE_LAYER_RESERVED_COLUMNS; a clash would stop tiles from rendering).
 * - Identifiers are tables_info values quoted with pg.escapeIdentifier (as in BuildRowsPlan / FromSql).
 *
 * sample is only used by layer statistics: TABLESAMPLE is added to the FROM table (method from the fixed strings in
 * TABLE_SAMPLE_METHODS, percentage as a bind parameter). Never in the SQL sent to the tile server.
 */
export const BuildTableLayerSql = (
    meta: RowsMeta, geomColumn: unknown, filter: unknown,
    { allColumns = false, sample, columns }: { allColumns?: boolean, sample?: TableSample | null, columns?: unknown } = {},
): TableLayerSql => {
    const geom = ResolveGeomColumn(meta, geomColumn)
    const picked = allColumns ? [] : ResolveLayerColumns(meta, columns)
    const params = new Params()
    const plan = BuildRowsPlan(meta, { filter: _.isNil(filter) ? undefined : JSON.stringify(filter) }, params)

    // Keys are each cast to text and put in a JSON array (usable as is for /rows/:pk; composite keys become one property).
    const keyExpr = KeyJsonExpr(plan)
    const readable = new Set(meta.readable_columns ?? [])
    const geomNames = new Set((meta.geom_columns ?? []).map(g => g.name))
    const propertyNames = allColumns
        ? _.sortBy(meta.columns ?? [], c => c.attnum)
            .filter(c => readable.has(c.name) && !geomNames.has(c.name) && !TABLE_LAYER_RESERVED_COLUMNS.includes(c.name))
            .map(c => c.name)
        : picked
    const others = propertyNames.map(name => `${TABLE_ALIAS}.${pg.escapeIdentifier(name)}`)
    const select = [
        ...(keyExpr ? [`${keyExpr} AS ${TABLE_LAYER_KEY_PROPERTY}`] : []),
        `${TABLE_ALIAS}.${pg.escapeIdentifier(geom.name)}`,
        ...others,
    ]
    if (sample && !TABLE_SAMPLE_METHODS.includes(sample.method)) { throw new Error(`unknown TABLESAMPLE method: ${sample.method}`) }
    const tablesample = sample ? ` TABLESAMPLE ${sample.method} (${params.add(sample.percent)}::float8) REPEATABLE (0)` : ""
    const sql = [
        `SELECT ${select.join(", ")}`,
        `FROM ${FromSql(meta)}${tablesample}`,
        plan.filterSql.length ? `WHERE ${plan.filterSql.join(" AND ")}` : "",
    ].filter(Boolean).join("\n")
    return { sql, values: params.values, plan, geom, propertyNames }
}

/**
 * Initial view extent. Tries ST_EstimatedExtent (from statistics; unavailable for views and before ANALYZE), then ST_Extent with
 * count_statement_timeout. Returns one or two EPSG:4326 boxes. client must already be switched to the effective role.
 * If wider than 180 degrees the data may cross the antimeridian, so ST_Extent(ST_ShiftLongitude(geometry in 4326)) is measured with
 * the same timeout and the narrower arc is used (world-wide data is wide either way and keeps the original box; so does a failed remeasure).
 */
export const EstimateExtent = async (client: pgClient, meta: RowsMeta, geom: TableGeomColumn): Promise<LonLatBoxes | null> => {
    if (!meta.postgis_schema) { return null }
    const fn = (name: string) => `${pg.escapeIdentifier(meta.postgis_schema!)}.${name}`
    // Transforms the box to 4326 and returns its corners. Schema, table and column names are bind parameters (ST_EstimatedExtent takes
    // names as text). SECURITY (function hijacking): st_xmin etc. only take box3d, so the box is cast to box3d first. Relying on the
    // implicit cast from box2d would let anyone who can CREATE in the PostGIS schema add st_xmin(box2d) and have it chosen.
    const toBounds = (extentExpr: string) => `
        SELECT pg_catalog.json_build_array(${fn("st_xmin")}(b), ${fn("st_ymin")}(b), ${fn("st_xmax")}(b), ${fn("st_ymax")}(b))
        FROM (SELECT ${fn("st_transform")}(${fn("st_setsrid")}((${extentExpr})::${fn("geometry")}, ${Number(geom.srid)}), 4326)::${fn("box3d")} AS b) x
        WHERE b IS NOT NULL`
    // ST_EstimatedExtent (a C function) checks that the column is geometry by looking up the type name through search_path.
    // kazamap's connection search_path has no PostGIS schema (only pg_catalog, pg_temp), so this one statement uses the PostGIS
    // schema (everything in it is qualified).
    const estimated = meta.table_type === "view" ? undefined : await TryWithCountTimeout(
        client, toBounds(`${fn("st_estimatedextent")}($1::text, $2::text, $3::text)`),
        [meta.table_schema, meta.table_name, geom.name], `estimated extent ${meta.uid}`, pg.escapeIdentifier(meta.postgis_schema))
    const bounds = estimated ?? await TryWithCountTimeout(
        client, toBounds(`SELECT ${fn("st_extent")}(t.${pg.escapeIdentifier(geom.name)}) FROM ${FromSql(meta)}`),
        [], `extent ${meta.uid}`)
    const b = bounds as number[] | null | undefined
    if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite)) { return null }
    if (b[2] - b[0] <= 180) { return NarrowerBoxes(b) }
    // Columns without a type modifier may have a different SRID per row, so only rows with the chosen SRID or 0 are read as that SRID
    // (same as the preview).
    const g = `t.${pg.escapeIdentifier(geom.name)}`
    const shifted = await TryWithCountTimeout(client, `
        SELECT pg_catalog.json_build_array(${fn("st_xmin")}(b), ${fn("st_ymin")}(b), ${fn("st_xmax")}(b), ${fn("st_ymax")}(b))
        FROM (
            SELECT ${fn("st_extent")}(${fn("st_shiftlongitude")}(${fn("st_transform")}(${fn("st_setsrid")}(${g}, $1::int), 4326)))::${fn("box3d")} AS b
            FROM ${FromSql(meta)} WHERE ${g} IS NOT NULL AND ${fn("st_srid")}(${g}) IN (0, $1::int)
        ) x
        WHERE b IS NOT NULL`, [Number(geom.srid)], `shifted extent ${meta.uid}`)
    return NarrowerBoxes(b, shifted as number[] | null | undefined)
}

/**
 * Whether the effective role can write the table (any of INSERT / UPDATE / DELETE, including column-level INSERT / UPDATE).
 * For an append _live, the base is checked (direct edits append versions to it). client must already be switched to the effective
 * role (inside WithUserTable).
 * SECURITY (authorization): restricts the rebuild after saving edits (refresh of POST /tables/:uid/layer) to users who can write.
 */
export const CanWriteTable = async (client: pgClient, meta: RowsMeta): Promise<boolean> => {
    const target = meta.append_base ?? meta
    if (!target.name_matches) { return false }
    const row = await First<{ ok: boolean }>(
        `SELECT pg_catalog.has_table_privilege($1::text, 'INSERT, UPDATE, DELETE')
             OR pg_catalog.has_any_column_privilege($1::text, 'INSERT, UPDATE') AS ok`,
        [`${pg.escapeIdentifier(target.table_schema)}.${pg.escapeIdentifier(target.table_name)}`], client)
    return row?.ok === true
}

/** A tile server layer row (fields the API reads). */
export interface TileLayerRow {
    layer_id: string
    cache_buster: string
    tile_url_template: string
    srid?: number | null
    /** Estimated rows of the active generation (for direct, the probe's EXPLAIN estimate). */
    row_count_estimate?: number | null
    /** State of the active generation (active when built; null while building or after failure). */
    status?: string | null
    /** A generation is being built or rebuilt. */
    building?: boolean
    /** Read strategy of the active generation (null while building). */
    effective_strategy?: "direct" | "cache" | null
    /** Auto seed max zoom resolved with the tile server's defaults (null = no auto seed). */
    auto_seed_effective_max_zoom?: number | null
    /** Last auto seed (MVT). */
    auto_seed?: LayerAutoSeedRun | null
    /** Image shape for auto seed (null = MVT only) and the last image auto seed. */
    auto_seed_raster?: LayerRasterShape | null
    auto_raster_seed?: LayerAutoRasterSeedRun | null
    /** Automatic PMTiles re-export settings (null = none). */
    auto_pmtiles?: LayerAutoPmtilesSetting | null
    /** Last queued and last finished automatic export. */
    auto_pmtiles_last?: LayerAutoPmtilesRun | null
    auto_pmtiles_latest?: LayerAutoPmtilesRun | null
    /** Last queued and last finished automatic image export. */
    auto_raster_pmtiles_last?: LayerAutoPmtilesRun | null
    auto_raster_pmtiles_latest?: LayerAutoPmtilesRun | null
    /** Time the last async rebuild failed (the previous generation keeps being served). */
    last_build_failed_at?: string | null
    /** Simplification mode (null = default) and the one actually used ("default" with an old GEOS). */
    simplify?: LayerSimplify | null
    simplify_effective?: LayerSimplify | "default"
    /** Columns on polygon label points (null = no point layer). */
    label_columns?: string[] | null
    /** Whether a role is recorded on the tile server. */
    pg_role_set?: boolean
    /** Cannot be served in strict mode for lack of a role (tiles and rebuilds get 403 role_required). */
    role_required?: boolean
    /** Cannot be served in strict mode for lack of a pg_role login connection (403 role_not_configured). */
    role_not_configured?: boolean
    /** Tags (auto-created layers have AUTO_LAYER_TAG). */
    tags?: string[]
    /** Only when pgRole is passed to LookupTileLayers: whether the recorded pg_role has that name (the name itself is never returned). */
    pg_role_matches?: boolean
    /** Public or private serving in strict mode (absent on older tile servers). */
    visibility?: LayerVisibility
}

// ---- Low zoom (overview) layers ----

/** Overview layers are built above this estimated row count (the table layer probe's EXPLAIN), when the overview setting is automatic. */
export const TABLE_OVERVIEW_ROW_THRESHOLD = 50_000

/** properties.overview of a table or saved layer. Unknown values are treated as automatic (null). */
export const OverviewSettingOf = (properties: Record<string, unknown> | null | undefined): TableOverviewSetting | null =>
    TABLE_OVERVIEW_SETTINGS.includes(properties?.overview as TableOverviewSetting) ? properties!.overview as TableOverviewSetting : null

/** Whether to build overview levels: "on" yes, "off" no, automatic (null) when the estimate exceeds TABLE_OVERVIEW_ROW_THRESHOLD. */
export const WantsOverview = (setting: TableOverviewSetting | null, estimate: number | null | undefined): boolean =>
    setting === "on" || (setting === null && !_.isNil(estimate) && estimate > TABLE_OVERVIEW_ROW_THRESHOLD)

/**
 * Overview levels (shown from minzoom up to, not including, maxzoom). Grid cell width is 4 px on a 512 px tile at cellZoom.
 * The table layer takes over from the largest maxzoom. With about 210,000 town block points in a development database,
 * a z5 tile went from 140,000 points / 6.1 MB to about 8,900 / 131 kB, and z7 from 38,000 / 1.6 MB to 27,000 / 402 kB.
 */
export const TABLE_OVERVIEW_LEVELS: ReadonlyArray<{ minzoom: number, maxzoom: number, cellZoom: number }> = [
    { minzoom: 0, maxzoom: 7, cellZoom: 6 },
    { minzoom: 7, maxzoom: 10, cellZoom: 9 },
]

const WEB_MERCATOR_SPAN = 40075016.685578488
const overviewCellSize = (cellZoom: number) => WEB_MERCATOR_SPAN / (512 * 2 ** cellZoom) * 4

/** SQL of one overview level. */
export interface TableOverviewSql {
    sql: string
    values: unknown[]
    minzoom: number
    maxzoom: number
}

/**
 * Overview layer SQL per level. Uses the same table and filters as the table layer (reusing built's plan and values), takes the
 * centroid of each geometry in 3857, and outputs a count and centroid per grid cell. null if the PostGIS schema is unknown (not built).
 *
 * SECURITY (building SQL):
 * - Identifiers are as in BuildTableLayerSql (FromSql, and the geom_columns-matched column name through pg.escapeIdentifier).
 *   The only values are built.values (the filters' $n).
 * - The cell width is a number computed from constants (no client values).
 * - Points go at the centroid of the features in each cell, not at the cell corner (corners would look like an even grid).
 *   Lines and polygons also become points with ST_Centroid (ST_PointOnSurface makes GEOS throw on invalid polygons, and one
 *   such row would fail the whole cache build).
 * - geometry is cast to ::geometry(Point, 3857) so the tile server's probe can read the SRID from the type modifier
 *   (reading rows would run the whole aggregation).
 */
export const BuildTableOverviewSql = (meta: RowsMeta, built: TableLayerSql): TableOverviewSql[] | null =>
    meta.postgis_schema ? overviewLevelsSql(meta.postgis_schema, FromSql(meta), pg.escapeIdentifier(built.geom.name), built.plan.filterSql, built.values) : null

/**
 * Overview level SQL for saved query layers. Wraps the layer SQL sent to the tile server (the user's SQL wrapped by
 * buildQueryLayerSql) and outputs a count and centroid per grid cell, as for tables. postgis is the PostGIS schema resolved in
 * that transaction.
 * SECURITY (building SQL): layerSql is SQL the API built (user SQL wrapped inside FROM); geomName is its column name
 * (through pg.escapeIdentifier). No values (query layers have none). The same search_path and role as the layer are sent to the tile server.
 */
export const BuildQueryOverviewSql = (postgis: string | null, layerSql: string, geomName: string): TableOverviewSql[] | null =>
    postgis ? overviewLevelsSql(postgis, `(\n${layerSql}\n) AS ${TABLE_ALIAS}`, pg.escapeIdentifier(geomName), [], []) : null

/**
 * Overview level SQL shared by tables and queries. from is a FROM aliased TABLE_ALIAS, geomColumn its geometry column (quoted),
 * filterSql the filters (values' $n).
 */
const overviewLevelsSql = (postgis: string, from: string, geomColumn: string, filterSql: string[], values: unknown[]): TableOverviewSql[] => {
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    const geom = `${TABLE_ALIAS}.${geomColumn}`
    // Rows with SRID 0 (possible in columns without a type modifier) make st_transform fail and the whole cache build with it, so they are skipped.
    const where = [`${geom} IS NOT NULL`, `${fn("st_srid")}(${geom}) <> 0`, ...filterSql].join(" AND ")
    return TABLE_OVERVIEW_LEVELS.map(level => ({
        sql: [
            `SELECT pg_catalog.count(*)::int4 AS ${TABLE_OVERVIEW_COUNT_PROPERTY}, ${fn("st_centroid")}(${fn("st_collect")}(p.g))::${fn("geometry")}(Point, 3857) AS geom`,
            `FROM (SELECT ${fn("st_transform")}(${fn("st_centroid")}(${geom}), 3857) AS g FROM ${from} WHERE ${where}) p`,
            `WHERE NOT ${fn("st_isempty")}(p.g)`,
            `GROUP BY ${fn("st_snaptogrid")}(p.g, ${overviewCellSize(level.cellZoom)}::float8)`,
        ].join("\n"),
        values,
        minzoom: level.minzoom,
        maxzoom: level.maxzoom,
    }))
}

/**
 * SECURITY (search_path hijacking): search_path for table layers on the tile server is empty (pg_catalog only). The SQL is built
 * by kazamap with the table and PostGIS qualified. With the connection default ("$user", public), filter and key expressions could
 * be replaced by `=(varchar, varchar)`, `json_build_array(text)` etc. placed in public.
 * Filters on columns of extension types (citext etc.) fail because their operators are not found (an accepted limitation).
 */
export const TABLE_LAYER_SEARCH_PATH: string[] = []

/**
 * Registers a direct mode layer on the tile server (POST /layers). Reuses an existing layer with the same content
 * (409 layer_id_already_exists).
 */
export const RegisterTableLayer = async (uid: string, built: TableLayerSql, pgRole: string | null): Promise<TileLayerRow> => {
    const key = TileServerApiKey()
    if (!key) { throw new TableLayerError("tile_server_unavailable", 503) }
    const role = await TileLayerRole(pgRole)
    return PostTileLayer({
        sql: `/* kazamap:${layerSalt(role, key)} */\n${built.sql}`,
        values: built.values,
        geom_column: built.geom.name,
        cache_mode: "direct",
        tags: TABLE_LAYER_TAGS(uid),
        search_path: TABLE_LAYER_SEARCH_PATH,
        pg_role: role,
        ...TileRoleLogin(pgRole),
    })
}

/** Tags of ad hoc query layers (POST /queries/tiles), left to GC as auto-created layers. */
export const QUERY_TILES_TAGS = [AUTO_LAYER_TAG, "kazamap:query"]

/**
 * Registers a direct layer drawing all results of an ad hoc query (POST /queries/tiles). sql is built by buildQueryLayerSql (the
 * caller checked it with LIMIT 0 as the effective role). Not added to map_layers.
 * layer_id is a content hash (made unguessable by the prefix and separate per effective role, as in RegisterTableLayer); an
 * existing layer with the same content is reused. Called on every run, so cache_buster is raised before returning (rerunning the
 * same SQL draws the current data; even direct tiles stay in LocalFS and the browser).
 * SECURITY (writes): direct, so nothing is written to the database (no cache table). In strict mode the tile server's withReadRole
 * runs it READ ONLY.
 */
export const RegisterQueryTileLayer = async (built: { sql: string, geomName: string, searchPath: string[] }, pgRole: string | null): Promise<TileLayerRow> => {
    const key = TileServerApiKey()
    if (!key) { throw new TableLayerError("tile_server_unavailable", 503) }
    const role = await TileLayerRole(pgRole)
    const registered = await PostTileLayer({
        sql: `/* kazamap:${layerSalt(role, key)} */\n${built.sql}`,
        values: [],
        geom_column: built.geomName,
        cache_mode: "direct",
        tags: QUERY_TILES_TAGS,
        search_path: built.searchPath,
        pg_role: role,
        ...TileRoleLogin(pgRole),
    })
    return RefreshTableLayer(registered.layer_id)
}

type TileServerBody = { rows?: TileLayerRow[], layer_id?: string, position?: string, reason?: string, message?: unknown, detail?: TileLayerRow } | null

/**
 * Stops with tile_server_db_version when the tile server's database version does not match (503 from its DbVersionGateway).
 * Kept apart from the usual 502 (tile_server_error), which would look like "the layer was rejected" and hide the cause.
 * The reason and both versions are only logged (users cannot act on them; only a message for the administrator is returned).
 */
const throwIfTileDbVersion = (body: TileServerBody) => {
    if (body?.position !== "DB_VERSION_GATEWAY") { return }
    console.error("[TABLE_LAYER]", "tile-server DB version mismatch", body.reason, JSON.stringify(body.message))
    // In a split setup the tile server is not upgraded at startup either; the upgrade runs in the tile server container, not the API.
    if ((body.message as { su_user_upgrade?: boolean } | undefined)?.su_user_upgrade) {
        console.error("[TABLE_LAYER]", "to upgrade tile-server, an administrator runs node migrate.js --su-user <admin user> in the tile-server container")
    }
    throw new TableLayerError("tile_server_db_version", 503)
}

/**
 * SECURITY (loose tile server): whether a call creates or replaces content on the tile server: POST / PATCH under /layers (create,
 * replace, refresh, seed, export). GET (reads) and DELETE (cleanup) are allowed even with a loose tile server: the risk is new
 * content leaking the owner role's data, and cleaning up what exists is fine.
 */
// Map POSTs (seed, export) are blocked too. The map save PUT (sending a style) is not: like a layer bump, it only builds from existing layers.
const isTileWriteOp = (method: string, path: string): boolean =>
    (method === "POST" || method === "PATCH") && (path.startsWith("/layers") || path.startsWith("/maps/"))

/**
 * Calls the tile server with the API key and returns the raw response. 503 if unreachable or not configured.
 * Write calls to a loose tile server get 503 tile_server_not_strict.
 */
const fetchTileServer = async (
    method: string, path: string, payload?: Record<string, unknown>,
    { accept, signal, range }: { accept?: string, signal?: AbortSignal, range?: string } = {},
): Promise<Response> => {
    const url = tileServerUrl()
    const key = TileServerApiKey()
    if (!url || !key) { throw new TableLayerError("tile_server_unavailable", 503) }
    // SECURITY (loose tile server): while the API is in strict mode and the tile server is loose (not strict, or accepting admin calls
    // without a key), new writes are blocked. app.yaml allow_loose lifts this.
    if (isTileWriteOp(method, path) && await TileWriteBlocked()) { throw new TableLayerError("tile_server_not_strict", 503) }
    try {
        return await fetch(`${url.replace(/\/$/, "")}${path}`, {
            method,
            headers: {
                "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...(accept ? { Accept: accept } : {}), ...(range ? { Range: range } : {}),
            },
            ...(payload ? { body: JSON.stringify(payload) } : {}),
            ...(signal ? { signal } : {}),
        })
    } catch (e) {
        console.error("[TABLE_LAYER]", "tile-server request failed", e)
        throw new TableLayerError("tile_server_unavailable", 503)
    }
}

/** Calls the tile server with the API key. 503 if unreachable or not configured; 503 tile_server_db_version on a database version mismatch. */
const callTileServer = async (method: string, path: string, payload?: Record<string, unknown>): Promise<{ status: number, ok: boolean, body: TileServerBody }> => {
    const res = await fetchTileServer(method, path, payload)
    const body = await res.json().catch(() => null) as TileServerBody
    if (!res.ok) { throwIfTileDbVersion(body) }
    return { status: res.status, ok: res.ok, body }
}

const layerPath = (layerId: string, action = "") => `/layers/${encodeURIComponent(layerId)}${action}`

/**
 * Calls the tile server's POST /layers (shared by table and query layers). If the layer_id exists (409), returns the existing row
 * (502 with reuseExisting: false, so saved layers with an explicit layer_id never reuse a leftover layer with other content).
 * Privilege errors (422 sql_permission_error) become 403, other failures 502, unreachable / unconfigured 503.
 */
export const PostTileLayer = async (payload: Record<string, unknown>, { reuseExisting = true } = {}): Promise<TileLayerRow> => {
    const { status, ok, body } = await callTileServer("POST", "/layers", payload)
    if (ok && body?.rows?.[0]) { return body.rows[0] }
    if (reuseExisting && status === 409 && body?.reason === "layer_id_already_exists" && body.detail?.layer_id) { return body.detail }
    if (body?.reason === "sql_permission_error") { throw new TableLayerError("permission_denied", 403) }
    const roleError = roleLoginError(body)
    if (roleError) { throw roleError }
    console.error("[TABLE_LAYER]", "tile-server rejected the layer", status, body?.reason, body?.message)
    throw new TableLayerError("tile_server_error", 502)
}

/**
 * SECURITY (visibility): changes visibility of a saved layer and its overview levels (SavedOverviewLayerIds) on the tile server
 * (PATCH of visibility only; no rebuild). Missing levels are skipped. false if the layer itself is not on the tile server.
 * Other failures are 502. When changing: keep the levels in step with the layer, or a private layer's levels stay public.
 * Making private changes the levels first and the layer last, so a failure part way leaves the layer public (as the user sees it)
 * rather than a private layer with public levels. Making public changes the layer first for the same reason.
 * Making private first looks the layer up (GET /layers?ids=), so a missing layer gives false without touching its levels.
 */
export const SetSavedLayerVisibility = async (uid: string, visibility: LayerVisibility): Promise<boolean> => {
    const levels = SavedOverviewLayerIds(uid)
    if (visibility === "private") {
        // Unreachable / unconfigured stays 503 (callTileServer), as for the PATCH below
        const { status, ok, body } = await callTileServer("GET", `/layers?ids=${encodeURIComponent(uid)}`)
        if (!ok) {
            console.error("[TABLE_LAYER]", "tile-server rejected the lookup before making private", uid, status, body?.reason, body?.message)
            throw new TableLayerError("tile_server_error", 502)
        }
        if (!(body?.rows ?? []).some(row => row.layer_id === uid)) { return false }
    }
    for (const id of visibility === "private" ? [...levels, uid] : [uid, ...levels]) {
        const { status, ok, body } = await callTileServer("PATCH", layerPath(id), { visibility })
        if (ok) { continue }
        if (status === 404) {
            if (id === uid) { return false }
            continue
        }
        console.error("[TABLE_LAYER]", "tile-server rejected the visibility", id, status, body?.reason, body?.message)
        throw new TableLayerError("tile_server_error", 502)
    }
    return true
}

/**
 * The tile server's PATCH /layers/:id (replaces a saved layer's data). layer_id and URL stay the same.
 * Sends bump_cache_buster: true to renew ?v= in the same update (calling refresh afterwards would rebuild a cache layer twice).
 * Failures are mapped as in PostTileLayer (502 otherwise).
 */
export const PatchTileLayer = async (layerId: string, payload: Record<string, unknown>): Promise<TileLayerRow> => {
    const { status, ok, body } = await callTileServer("PATCH", layerPath(layerId), { ...payload, bump_cache_buster: true })
    if (ok && body?.rows?.[0]) { return body.rows[0] }
    if (body?.reason === "sql_permission_error") { throw new TableLayerError("permission_denied", 403) }
    const roleError = roleLoginError(body)
    if (roleError) { throw roleError }
    console.error("[TABLE_LAYER]", "tile-server rejected the update", status, body?.reason, body?.message)
    throw new TableLayerError("tile_server_error", 502)
}

/**
 * Sends settings (auto_seed_max_zoom, auto_pmtiles, simplify, raster style; only changed ones) to the tile server's PATCH /layers/:id.
 * The tile server does not rebuild; a changed seed zoom queues an auto seed of the current generation, and changed export settings
 * queue an export of it. A changed simplify raises cache_buster and requeues auto seeds and exports.
 */
export const PatchTileLayerSettings = async (
    layerId: string,
    settings: {
        auto_seed_max_zoom?: LayerAutoSeedMaxZoom, auto_pmtiles?: LayerAutoPmtilesSetting | null, simplify?: LayerSimplify | null,
        style?: Record<string, unknown> | null, label_columns?: string[] | null, columns?: string[] | null,
    },
): Promise<TileLayerRow> => {
    const { status, ok, body } = await callTileServer("PATCH", layerPath(layerId), settings)
    if (ok && body?.rows?.[0]) { return body.rows[0] }
    // A tile column is missing from the SQL result (dropped after the API matched it). The tile server's 422 is returned as a user error.
    if (status === 422 && body?.reason === "invalid_parameter" && !_.isUndefined(settings.columns)) { throw new TableLayerError("invalid_tile_columns", 400) }
    console.error("[TABLE_LAYER]", "tile-server rejected the settings", status, body?.reason, body?.message)
    throw new TableLayerError("tile_server_error", 502)
}

/** The tile server's DELETE /layers/:id. Already gone (404) counts as success. */
export const DeleteTileLayer = async (layerId: string): Promise<void> => {
    const { status, ok, body } = await callTileServer("DELETE", layerPath(layerId))
    if (ok || status === 404) { return }
    console.error("[TABLE_LAYER]", "tile-server rejected the delete", status, body?.reason, body?.message)
    throw new TableLayerError("tile_server_error", 502)
}

/**
 * The tile server's PUT /maps/:map_uid (a map's raster style and its layers). bump_cache_buster is for map saves
 * (not raised when overview levels finish or on a CLI resend).
 */
export const PutTileMapStyle = async (
    mapUid: string,
    payload: { style: Record<string, unknown>, layer_ids: string[], bump_cache_buster: boolean, url_id: MapRasterUrl, regenerate_public_id?: boolean },
): Promise<TileMapInfo> => {
    const { status, ok, body } = await callTileServer("PUT", mapPath(mapUid), payload)
    if (ok) { return body?.rows?.[0] as unknown as TileMapInfo }
    console.error("[TABLE_LAYER]", "tile-server rejected the map style", status, body?.reason, body?.message)
    throw new TableLayerError("tile_server_error", 502)
}

/** A tile server map row (from PUT /maps/:map_uid and GET /maps/:map_uid/info; raster_enabled only from info). */
export interface TileMapInfo {
    map_uid: string
    /** Id in the image URL (`/maps/<public_id>/{z}/{x}/{y}.png`). */
    public_id: string
    cache_buster: string
    raster_enabled?: boolean
}

const mapPath = (mapUid: string, action = "") => `/maps/${encodeURIComponent(mapUid)}${action}`

/** The tile server's GET /maps/:map_uid/info. null for maps whose style it has not received yet. */
export const GetTileMapInfo = async (mapUid: string): Promise<TileMapInfo | null> => {
    const { status, ok, body } = await callTileServer("GET", mapPath(mapUid, "/info"))
    if (ok) { return body?.rows?.[0] as unknown as TileMapInfo ?? null }
    if (status === 404) { return null }
    console.warn("[TABLE_LAYER]", "tile-server rejected the map info lookup", status, body?.reason)
    throw new TableLayerError("tile_server_error", 502)
}

/** How long the tile server's GET /render/status is cached (RENDER_URL is a startup environment variable, so it only changes when the tile server is replaced). */
const RASTER_STATUS_TTL_MS = 60 * 1000
let rasterStatus: { enabled: boolean, at: number } | null = null

/**
 * Whether the tile server can draw rasters (RENDER_URL is set). false if unreachable or no answer (the screen hides raster options).
 * The answer is cached for RASTER_STATUS_TTL_MS (failures are not cached).
 */
export const TileRasterEnabled = async (): Promise<boolean> => {
    if (rasterStatus && Date.now() - rasterStatus.at < RASTER_STATUS_TTL_MS) { return rasterStatus.enabled }
    try {
        const res = await fetchTileServer("GET", "/render/status")
        if (!res.ok) { return false }
        const body = await res.json().catch(() => null) as { rows?: { enabled?: unknown }[] } | null
        rasterStatus = { enabled: body?.rows?.[0]?.enabled === true, at: Date.now() }
        return rasterStatus.enabled
    } catch {
        return false
    }
}

/** The tile server's DELETE /maps/:map_uid. Already gone (404) counts as success. */
export const DeleteTileMapStyle = async (mapUid: string): Promise<void> => {
    const { status, ok, body } = await callTileServer("DELETE", mapPath(mapUid))
    if (ok || status === 404) { return }
    console.error("[TABLE_LAYER]", "tile-server rejected the map style delete", status, body?.reason, body?.message)
    throw new TableLayerError("tile_server_error", 502)
}

/**
 * The tile server's POST /layers/:id/seed. SECURITY (authorization): permission is checked by the caller (seed in service/layers.ts).
 * The response is returned unread, to relay the text/plain or text/event-stream progress of sync seeds; accept picks the format.
 * signal stops reading when the caller disconnects (the seed itself continues on the tile server; there is no cancel).
 */
export const SeedTileLayer = (layerId: string, payload: Record<string, unknown>, accept: string, signal?: AbortSignal): Promise<Response> =>
    fetchTileServer("POST", layerPath(layerId, "/seed"), payload, { accept, signal })

/** Reads a JSON failure response and stops with 503 tile_server_db_version on a database version mismatch (for SeedTileLayer responses). */
export const ReadTileServerError = async (res: Response): Promise<TileServerBody> => {
    const body = await res.json().catch(() => null) as TileServerBody
    throwIfTileDbVersion(body)
    return body
}

/** One row of the tile server's GET /destinations (buckets and root paths are not returned). */
export interface TileDestination {
    name: string
    type: string
    access: string
    usages: string[]
}

/** Export destinations registered on the tile server (GET /destinations). tile_server_error (502) if they cannot be read. */
export const GetTileDestinations = async (): Promise<TileDestination[]> => {
    const { status, ok, body } = await callTileServer("GET", "/destinations")
    if (!ok) {
        console.warn("[TABLE_LAYER]", "tile-server rejected the destinations lookup", status, body?.reason)
        throw new TableLayerError("tile_server_error", 502)
    }
    return (body?.rows ?? []) as unknown as TileDestination[]
}

/**
 * The tile server's POST /layers/:id/export/pmtiles. Always async from the API (PMTiles has no progress stream, and sync would be
 * cut by the 60 s front-end timeout). Returns status and body as is.
 */
export const ExportTileLayerPmtiles = (layerId: string, payload: Record<string, unknown>): Promise<{ status: number, ok: boolean, body: TileServerBody }> =>
    callTileServer("POST", layerPath(layerId, "/export/pmtiles"), { ...payload, mode: "async" })

/** The parts of a tile server basemap build row (basemap_builds) that the API reads. */
export interface TileBasemapBuildRow {
    job_uid: string
    status: "building" | "active" | "error"
    tile_url: string | null
    tiles_total: number | string | null
    tiles_done: number | string | null
    tile_count: number | string | null
    bytes: number | string | null
    error_message: string | null
    /** While building: whether it is waiting in the queue (builds run one at a time) and the id of the basemap being built first. */
    queued?: boolean
    queued_after?: string | null
}

/**
 * The tile server's POST /basemaps/:id/build (always async from the API). Returns job_uid when accepted, or reason and status when not.
 * If a build is running (409 basemap_build_running) and the tile server includes its job_uid, returns running_job_uid so the caller
 * can keep watching a job the API lost track of. The caller words basemap_source_unreadable and running builds without a job_uid.
 */
export const PostTileBasemapBuild = async (basemapId: string, payload: Record<string, unknown>): Promise<{ job_uid: string } | { running_job_uid: string } | { status: number, reason: string | null }> => {
    const { status, ok, body } = await callTileServer("POST", `/basemaps/${encodeURIComponent(basemapId)}/build`, { ...payload, mode: "async" })
    const row = body?.rows?.[0] as { job_uid?: string } | undefined
    if (ok && row?.job_uid) { return { job_uid: row.job_uid } }
    const running = (body?.detail as { job_uid?: unknown } | undefined)?.job_uid
    if (status === 409 && body?.reason === "basemap_build_running" && typeof running === "string" && running) { return { running_job_uid: running } }
    console.error("[TABLE_LAYER]", "tile-server rejected the basemap build", status, body?.reason, body?.message)
    return { status, reason: body?.reason ?? null }
}

/** The tile server's GET /basemaps/:id/jobs/:job_uid. null if missing (404); other failures are tile_server_error (502). */
export const GetTileBasemapBuild = async (basemapId: string, jobUid: string): Promise<TileBasemapBuildRow | null> => {
    const { status, ok, body } = await callTileServer("GET", `/basemaps/${encodeURIComponent(basemapId)}/jobs/${encodeURIComponent(jobUid)}`)
    if (status === 404) { return null }
    if (!ok) {
        console.warn("[TABLE_LAYER]", "tile-server rejected the basemap job lookup", status, body?.reason)
        throw new TableLayerError("tile_server_error", 502)
    }
    return (body?.rows?.[0] ?? null) as unknown as TileBasemapBuildRow | null
}

/** What the tile server needs to know to check a ready-made basemap file. */
export type TileBasemapFile = Pick<BasemapPackage, "sha256" | "bytes" | "tile_count" | "min_zoom" | "max_zoom" | "layers">

/** Time limit for sending one basemap file (the tile server's own limit for one request is the same). */
const BASEMAP_SEND_TIMEOUT_MS = 30 * 60_000

/**
 * The tile server's PUT /basemaps/:id/file: sends a ready-made PMTiles, which is served once the tile server has checked it. Returns the finished row, or reason,
 * message and status when it was not accepted (the previous version keeps being served). Sent with node:http, not fetch: with fetch the memory of the api
 * grows by more than 1 GB for a 2 GB file. The answer may come before the whole file is sent.
 */
export const PutTileBasemapFile = async (
    basemapId: string, expected: TileBasemapFile, filePath: string, signal: AbortSignal,
): Promise<TileBasemapBuildRow | { status: number, reason: string | null, message: string | null }> => {
    const base = tileServerUrl()
    const key = TileServerApiKey()
    if (!base || !key) { throw new TableLayerError("tile_server_unavailable", 503) }
    const url = new URL(`${base.replace(/\/$/, "")}/basemaps/${encodeURIComponent(basemapId)}/file`)
    const req = (url.protocol === "https:" ? https : http).request(url, {
        method: "PUT",
        signal: AbortSignal.any([signal, AbortSignal.timeout(BASEMAP_SEND_TIMEOUT_MS)]),
        headers: {
            Authorization: `Bearer ${key}`, "Content-Type": "application/vnd.pmtiles", "Content-Length": expected.bytes,
            "X-Basemap-File": Buffer.from(JSON.stringify(expected)).toString("base64url"),
        },
    })
    let status: number
    let text = ""
    try {
        const answer = new Promise<IncomingMessage>((resolve, reject) => { req.on("response", resolve).on("error", reject) })
        // A failure to read the file or to send it destroys req, so it arrives through answer
        pipeline(createReadStream(filePath), req).catch(() => undefined)
        const res = await answer
        status = res.statusCode ?? 502
        for await (const chunk of res.setEncoding("utf8")) { text += chunk }
    } catch (e) {
        signal.throwIfAborted()
        console.error("[TABLE_LAYER]", "sending the basemap file to tile-server failed", e)
        throw new TableLayerError("tile_server_unavailable", 503)
    } finally {
        req.destroy()
    }
    const body = _.parseJSON(text) as TileServerBody
    if (status === 200 && body?.rows?.[0]) { return body.rows[0] as unknown as TileBasemapBuildRow }
    throwIfTileDbVersion(body)
    console.error("[TABLE_LAYER]", "tile-server rejected the basemap file", status, body?.reason, body?.message)
    return { status, reason: body?.reason ?? null, message: typeof body?.message === "string" ? body.message : null }
}

/** The tile server's GET /basemaps/:id/info (the file it serves now). null if it serves none. */
export const GetTileBasemapFile = async (basemapId: string): Promise<TileBasemapFile | null> => {
    const { status, ok, body } = await callTileServer("GET", `/basemaps/${encodeURIComponent(basemapId)}/info`)
    if (status === 404) { return null }
    if (!ok) {
        console.warn("[TABLE_LAYER]", "tile-server rejected the basemap info lookup", status, body?.reason)
        throw new TableLayerError("tile_server_error", 502)
    }
    return (body?.rows?.[0] ?? null) as unknown as TileBasemapFile | null
}

/** The tile server's GET /layers/:id/jobs/:job_uid/file (PMTiles for the download destination; Range is passed through). Returns the response as is. */
export const FetchTilePmtilesFile = (layerId: string, jobUid: string, range: string | undefined, signal?: AbortSignal): Promise<Response> =>
    fetchTileServer("GET", layerPath(layerId, `/jobs/${encodeURIComponent(jobUid)}/file`), undefined, { range, signal })

/** The tile server URL (TILE_SERVER_INTERNAL_URL). undefined unless both it and the key are set. */
export const TileServerTarget = (): string | undefined => tileServerUrl() && TileServerApiKey() ? tileServerUrl() : undefined

/**
 * The tile server's GET /errors (error records; since = next from the previous response). Returns status and body as is.
 * With a tenant URL (/v1/:tenant), only that tenant's records.
 */
export const GetTileServerErrors = async (since: string | null, limit: number): Promise<{ status: number, ok: boolean, body: { rows?: unknown[], next?: unknown, reason?: string } | null }> => {
    const res = await fetchTileServer("GET", `/errors?limit=${limit}${since ? `&since=${encodeURIComponent(since)}` : ""}`)
    return { status: res.status, ok: res.ok, body: await res.json().catch(() => null) }
}

/** The tile server's GET /layers/:id/jobs/:job_uid (seed, PMTiles and rebuild jobs). Returns status and body as is. */
export const GetTileLayerJob = (layerId: string, jobUid: string): Promise<{ status: number, ok: boolean, body: TileServerBody }> =>
    callTileServer("GET", layerPath(layerId, `/jobs/${encodeURIComponent(jobUid)}`))

/** The tile server's POST /maps/:map_uid/seed (map images). Returns the response as is, like SeedTileLayer. */
export const SeedTileMap = (mapUid: string, payload: Record<string, unknown>, accept: string, signal?: AbortSignal): Promise<Response> =>
    fetchTileServer("POST", mapPath(mapUid, "/seed"), payload, { accept, signal })

/** The tile server's POST /maps/:map_uid/export/pmtiles (PMTiles of map images). Always async, as for layers. */
export const ExportTileMapPmtiles = (mapUid: string, payload: Record<string, unknown>): Promise<{ status: number, ok: boolean, body: TileServerBody }> =>
    callTileServer("POST", mapPath(mapUid, "/export/pmtiles"), { ...payload, mode: "async" })

/** The tile server's GET /maps/:map_uid/jobs/:job_uid (map seed and PMTiles jobs). Returns status and body as is. */
export const GetTileMapJob = (mapUid: string, jobUid: string): Promise<{ status: number, ok: boolean, body: TileServerBody }> =>
    callTileServer("GET", mapPath(mapUid, `/jobs/${encodeURIComponent(jobUid)}`))

/** The tile server's GET /maps/:map_uid/jobs/:job_uid/file (map PMTiles download; Range is passed through). Returns the response as is. */
export const FetchTileMapPmtilesFile = (mapUid: string, jobUid: string, range: string | undefined, signal?: AbortSignal): Promise<Response> =>
    fetchTileServer("GET", mapPath(mapUid, `/jobs/${encodeURIComponent(jobUid)}/file`), undefined, { range, signal })

/**
 * The tile server's GET /layers?ids=, to learn the current cache_buster (POST /layers/bump after imports does not go through the
 * API, so the API does not keep it). Queries 200 ids at a time. reached tells whether the tile server answered every query
 * (false if any was unreachable or rejected); an empty Map alone cannot tell "unreachable" from "no layers on the tile server".
 * quiet: no warning when unreachable or rejected (for callers that keep retrying after they have already notified).
 */
export const LookupTileLayers = async (
    layerIds: string[], { quiet = false, pgRole }: { quiet?: boolean, pgRole?: string } = {},
): Promise<{ rows: Map<string, TileLayerRow>, reached: boolean }> => {
    const rows = new Map<string, TileLayerRow>()
    let reached = true
    for (const chunk of _.chunk(_.uniq(layerIds), 200)) {
        try {
            const role = _.isUndefined(pgRole) ? "" : `&pg_role=${encodeURIComponent(pgRole)}`
            const { status, ok, body } = await callTileServer("GET", `/layers?ids=${chunk.map(encodeURIComponent).join(",")}${role}`)
            if (!ok) {
                if (!quiet) { console.warn("[TABLE_LAYER]", "tile-server rejected the lookup", status, body?.reason) }
                reached = false
                continue
            }
            for (const row of body?.rows ?? []) { rows.set(row.layer_id, row) }
        } catch (e) {
            if (!quiet) { console.warn("[TABLE_LAYER]", "tile-server lookup failed", (e as Error)?.message) }
            reached = false
        }
    }
    return { rows, reached }
}

/** Only the rows of LookupTileLayers. An empty Map if unreadable (callers then use URLs without ?v=; tiles are served with max-age=60). */
export const GetTileLayers = async (layerIds: string[]): Promise<Map<string, TileLayerRow>> => (await LookupTileLayers(layerIds)).rows

/**
 * Checks overview level SQL by running it with LIMIT 0 in the current transaction (effective role / owner role), the same check as
 * for table layer SQL. null on failure (no overview levels; the layer itself is still created). Wrapped in a SAVEPOINT so the
 * transaction can continue.
 */
export const CheckOverviewSql = async (client: pgClient, overview: TableOverviewSql[] | null, label: string): Promise<TableOverviewSql[] | null> => {
    if (!overview) { return null }
    await Query({ text: "SAVEPOINT kazamap_overview_check" }, client)
    try {
        for (const level of overview) {
            await Query({ text: `SELECT * FROM (${level.sql}) s LIMIT 0`, values: level.values, expandSchema: false }, client)
        }
        return overview
    } catch (e) {
        console.warn("[TABLE_LAYER]", "overview sql failed", label, (e as Error)?.message)
        await Query({ text: "ROLLBACK TO SAVEPOINT kazamap_overview_check" }, client)
        return null
    } finally {
        await Query({ text: "RELEASE SAVEPOINT kazamap_overview_check" }, client)
    }
}

/** layer_ids of a saved layer's overview levels (`<layer uid>-ov<level>`; not shared with the table view's levels). */
export const SavedOverviewLayerIds = (uid: string): string[] => TABLE_OVERVIEW_LEVELS.map((_l, i) => `${uid}-ov${i}`)

/** Tag of saved layers' overview levels that are rebuilt when edits to the table are saved. */
const savedOverviewTableTag = (tableUid: string) => `kazamap:map_layer_overview:${tableUid}`

/**
 * Tags of a saved layer's overview levels. Not GC targets (no kazamap:auto); removed together with the layer. They are rebuilt by
 * the bump after imports through the table tag (kazamap:table:<uid>), and after saved table edits through the per-table overview tag
 * (savedOverviewTableTag). Query layers get them only when a table (table_uid) is recorded.
 */
const savedOverviewTags = (tableUid: string | null) =>
    ["kazamap:map_layer", "kazamap:map_layer_overview", ...(tableUid ? [`kazamap:table:${tableUid}`, savedOverviewTableTag(tableUid)] : [])]

/**
 * Syncs a saved layer's overview levels with the tile server. With levels null, existing ones are removed. Otherwise layer_ids are
 * decided and registered as cache / async. If they exist (409): with rebuild (data replaced) the SQL is replaced and rebuilt
 * (PATCH with bump_cache_buster; the previous generation is served until done), otherwise they are reused. Failures are only
 * logged: the layer save still succeeds and all zooms show the real features without overview levels.
 * SECURITY (SQL, roles): the SQL is built by the API (BuildTableOverviewSql, BuildQueryOverviewSql). The role is the same as the
 * layer itself (the owner's pg_role).
 */
export const SyncSavedLayerOverview = async (
    uid: string, levels: TableOverviewSql[] | null,
    opts: { pgRole: string | null, tileRole: string, searchPath: string[], tableUid: string | null, rebuild: boolean },
): Promise<void> => {
    const ids = SavedOverviewLayerIds(uid)
    if (!levels) {
        // Remove only existing ones (so data replacement or deletion of layers without levels does not send 404 DELETEs).
        const existing = await GetTileLayers(ids)
        for (const id of ids.filter(id => existing.has(id))) {
            await DeleteTileLayer(id).catch(e => console.warn("[TABLE_LAYER]", "failed to delete the overview of a saved layer", id, (e as Error)?.message))
        }
        return
    }
    // SECURITY (visibility): levels get the same public / private setting as the layer (the default private if the layer cannot be read).
    const visibility = (await GetTileLayers([uid])).get(uid)?.visibility
    // There are only two levels, so they are sent in order (a fixed order).
    for (const [i, level] of levels.entries()) {
        const payload = {
            sql: level.sql,
            values: level.values,
            geom_column: "geom",
            cache_mode: "cache",
            mode: "async",
            tags: savedOverviewTags(opts.tableUid),
            search_path: opts.searchPath,
            pg_role: opts.tileRole,
            ...TileRoleLogin(opts.pgRole),
        }
        try {
            const created = await callTileServer("POST", "/layers", { layer_id: ids[i], ...payload, ...(visibility ? { visibility } : {}) })
            if (created.ok) { continue }
            if (created.status === 409 && created.body?.reason === "layer_id_already_exists") {
                if (!opts.rebuild) { continue }
                const patched = await callTileServer("PATCH", layerPath(ids[i]), { ..._.omit(payload, ["tags", "cache_mode"]), bump_cache_buster: true })
                if (patched.ok) { continue }
                console.warn("[TABLE_LAYER]", "tile-server rejected the overview update of a saved layer", ids[i], patched.status, patched.body?.reason)
                continue
            }
            console.warn("[TABLE_LAYER]", "tile-server rejected the overview of a saved layer", ids[i], created.status, created.body?.reason, created.body?.message)
        } catch (e) {
            console.warn("[TABLE_LAYER]", "failed to register the overview of a saved layer", ids[i], (e as Error)?.message)
        }
    }
}

/**
 * Overview level states (TableOverviewLevel[]) from the tile server rows (GetTileLayers). null if any level is missing
 * (not built, or removed). ready and building are decided as in the table view.
 */
export const OverviewLevelsOf = (ids: string[], rows: Map<string, TileLayerRow>, endpoint: string): TableOverviewLevel[] | null => {
    if (!ids.every(id => rows.has(id))) { return null }
    return TABLE_OVERVIEW_LEVELS.map((level, i) => {
        const row = rows.get(ids[i])!
        return {
            layer_id: ids[i],
            tile_url: TileUrl(row, endpoint),
            source_layer: ids[i],
            minzoom: level.minzoom,
            maxzoom: level.maxzoom,
            ready: row.status === "active",
            building: row.building === true,
        }
    })
}

/**
 * Registers overview layers on the tile server as cache / async (mode: async) and returns the state per level.
 * Existing layers with the same content (409) are reused. With refresh (after saving edits), a rebuild of reused layers is queued
 * (async; cache_buster is raised when done, so the previous generation is served with the previous ?v= until then).
 * Levels still building or failed are ready: false (the web UI draws the table layer meanwhile). The layer_id prefix (HMAC) and tags
 * are the same as for the table layer.
 * SECURITY (layer ids): refresh only rebuilds layer_ids decided here from the SQL, never ones from the client (as in RefreshTableLayer).
 */
export const ResolveTableOverview = async (
    uid: string, levels: TableOverviewSql[], pgRole: string | null, { refresh, endpoint }: { refresh: boolean, endpoint: string },
): Promise<TableOverviewLevel[]> => {
    const key = TileServerApiKey()
    if (!key) { throw new TableLayerError("tile_server_unavailable", 503) }
    const role = await TileLayerRole(pgRole)
    const ids = await Promise.all(levels.map(async level => {
        const { status, ok, body } = await callTileServer("POST", "/layers", {
            sql: `/* kazamap:${layerSalt(role, key)} */\n${level.sql}`,
            values: level.values,
            geom_column: "geom",
            cache_mode: "cache",
            mode: "async",
            tags: TABLE_LAYER_TAGS(uid),
            search_path: TABLE_LAYER_SEARCH_PATH,
            pg_role: role,
            ...TileRoleLogin(pgRole),
        })
        const created = ok ? body?.rows?.[0]?.layer_id ?? body?.layer_id : undefined
        const existing = status === 409 && body?.reason === "layer_id_already_exists" ? body.detail?.layer_id : undefined
        if (body?.reason === "sql_permission_error") { throw new TableLayerError("permission_denied", 403) }
        const roleError = roleLoginError(body)
        if (roleError) { throw roleError }
        if (!created && !existing) {
            console.error("[TABLE_LAYER]", "tile-server rejected the overview layer", status, body?.reason, body?.message)
            throw new TableLayerError("tile_server_error", 502)
        }
        if (refresh && existing) { await rebuildOverviewLayer(existing) }
        return (created ?? existing)!
    }))
    const rows = await GetTileLayers(ids)
    return levels.map((level, i) => {
        const row = rows.get(ids[i])
        return {
            layer_id: ids[i],
            tile_url: TileUrl(row ?? { tile_url_template: `/tiles/${ids[i]}/{z}/{x}/{y}.pbf` }, endpoint),
            source_layer: ids[i],
            minzoom: level.minzoom,
            maxzoom: level.maxzoom,
            ready: row?.status === "active",
            building: row?.building === true,
        }
    })
}

/**
 * Queues a rebuild of an overview layer (POST /layers/:id/refresh, async with bump_cache_buster). A rebuild already running (409)
 * or a failure does not stop anything (the previous generation keeps being served).
 */
const rebuildOverviewLayer = async (layerId: string): Promise<void> => {
    const { status, ok, body } = await callTileServer("POST", layerPath(layerId, "/refresh"), { bump_cache_buster: true, mode: "async" })
    if (!ok && body?.reason !== "refresh_in_progress") {
        console.warn("[TABLE_LAYER]", "tile-server rejected the overview rebuild", status, body?.reason, body?.message)
    }
}

/**
 * Refetches tiles after saving edits: sends bump_cache_buster: true to POST /layers/:id/refresh and returns the row with the raised
 * cache_buster (direct layers rebuild no cache; only cache_buster changes).
 * SECURITY (layer ids): layerId never comes from the client. Callers only pass one RegisterTableLayer decided from the SQL
 * (the layer for the same role, table and conditions).
 */
export const RefreshTableLayer = async (layerId: string): Promise<TileLayerRow> => {
    const { status, ok, body } = await callTileServer("POST", layerPath(layerId, "/refresh"), { bump_cache_buster: true })
    if (ok && body?.rows?.[0]?.cache_buster) { return body.rows[0] }
    console.error("[TABLE_LAYER]", "tile-server rejected the refresh", status, body?.reason, body?.message)
    throw new TableLayerError("tile_server_error", 502)
}

/**
 * Raises cache_buster of all layers of a table at once (after an import replaces the table or adds versions).
 * Sends the table tags (TABLE_LAYER_TAGS) to the tile server's POST /layers/bump. The import is already committed, so failures only
 * log and do not throw (old tiles just stay in browser and CDN caches). Does nothing without tile server settings.
 */
export const BumpTableLayers = (uid: string): Promise<void> => bumpLayersByTag(TABLE_LAYER_TAGS(uid)[1])

/**
 * Rebuilds the overview levels of a table's saved layers after edits to the table are saved. Sends the per-table overview tag to
 * the tile server's POST /layers/bump (cache layers rebuild asynchronously and raise cache_buster when done).
 * Failures are only logged (the previous levels keep being served).
 * SECURITY (authorization): only called for a refresh by users who can write the table (POST /tables/:uid/layer with refresh: true).
 */
export const RebuildSavedOverviews = (tableUid: string): Promise<void> => bumpLayersByTag(savedOverviewTableTag(tableUid))

/**
 * The tile server's POST /layers/bump (raises cache_buster of tagged layers; cache layers are rebuilt). Failures are only logged.
 * Does nothing without tile server settings.
 */
const bumpLayersByTag = async (tag: string): Promise<void> => {
    const url = tileServerUrl()
    const key = TileServerApiKey()
    if (!url || !key) { return }
    try {
        const res = await fetch(`${url.replace(/\/$/, "")}/layers/bump`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
            body: JSON.stringify({ tag }),
        })
        if (!res.ok) { console.warn("[TABLE_LAYER]", "tile-server rejected the bump", res.status) }
    } catch (e) {
        console.warn("[TABLE_LAYER]", "tile-server bump failed", e)
    }
}

/**
 * Base of map image URLs (the tile server's /maps). tile_server_endpoint always points at the tile server's /tiles, so the trailing
 * /tiles is replaced with /maps (with the default /tiles, /maps on the web UI's origin; nginx / vite relay it to the tile server).
 */
export const MapTileEndpoint = (endpoint: string) => endpoint.replace(/\/$/, "").replace(/\/tiles$/, "") + "/maps"

/** Tile URL used by the web UI: tile_url_template (/tiles/<id>/{z}/{x}/{y}.pbf) placed under tile_server_endpoint in app.yaml. */
export const TileUrl = (row: Pick<TileLayerRow, "tile_url_template"> & { cache_buster?: string | null }, endpoint: string) =>
    `${endpoint.replace(/\/$/, "")}${row.tile_url_template.replace(/^\/tiles/, "")}${_.isNil(row.cache_buster) ? "" : `?v=${encodeURIComponent(row.cache_buster)}`}`

// Whether the scan recorded the uid as removed: the latest row is deleted and the effective role could read it per that row's read_roles.
// SECURITY (visibility): uses the same read_roles check as VISIBLE_TABLES_SQL, so removal of a table the user could not see is not
// revealed (the schema is gone, so it is not checked).
const DELETED_SQL = `
WITH params AS (SELECT COALESCE($1::name, current_user) AS role)
SELECT 1
FROM (SELECT DISTINCT ON (uid) * FROM $T{tables_info} WHERE uid = $2 ORDER BY uid, created_at DESC, id DESC) t
CROSS JOIN params p
WHERE t.deleted_at IS NOT NULL
  AND (
    COALESCE((SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = p.role), false)
    OR EXISTS (
        SELECT 1 FROM pg_catalog.unnest(t.read_roles) r(name)
        LEFT JOIN pg_catalog.pg_roles pr ON pr.rolname = r.name
        WHERE (r.name = 'PUBLIC' AND pr.oid IS NULL) OR COALESCE(pg_catalog.pg_has_role(p.role, pr.oid, 'USAGE'), false)
    )
  )
`

/** Whether a table was removed and was visible to the role (see DELETED_SQL). */
export const IsTableDeleted = async (client: pgClient, uid: string, pgRole: string | null): Promise<boolean> =>
    !!await First(DELETED_SQL, [pgRole, uid], client)
