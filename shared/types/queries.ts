// Types of the queries service (query tab): running SQL, settings, saving a result as a layer, and the result map tiles.

import type { UserRole } from "./auth"
import type { GeometryCellSummary } from "./tables"

/** Range and default of the row limit */
export const QUERY_LIMIT_MIN = 100
export const QUERY_LIMIT_MAX = 10_000
export const QUERY_LIMIT_DEFAULT = 1_000
/** Accepted length of SQL (characters) */
export const QUERY_SQL_MAX_LENGTH = 100_000
/** Default maximum size of the result JSON (bytes). Can be changed with query.max_result_bytes in app.yaml. */
export const QUERY_RESULT_MAX_BYTES_DEFAULT = 32 * 1024 * 1024
/** Length of the name of the layer to save */
export const QUERY_LAYER_NAME_MAX_LENGTH = 100

/**
 * API role that can use the SQL features (query tab, saving a query as a layer).
 * none hides the query tab itself (it doubles as the feature flag of the query tab).
 */
export type SqlAccess = "none" | "admin" | "user"
/** Settings of this shape (sql_access, ai.access, import.url.access) map to the API roles that can use the feature */
export const ACCESS_ROLES: Record<SqlAccess, UserRole[]> = {
    none: [],
    admin: ["admin"],
    user: ["user", "admin"],
}
/**
 * API roles that can run writes in the query tab (statements other than SELECT, and WITH that changes data).
 * Simple mode only (strict mode is always read-only). none means nobody can write. admin means admins only (users an admin allows may be added later).
 */
export type SqlWriteAccess = "none" | "admin"
export const SQL_WRITE_ROLES: Record<SqlWriteAccess, UserRole[]> = {
    none: [],
    admin: ["admin"],
}
/** Operation mode. strict runs the user's SQL on a login connection of pg_role. */
export type SqlMode = "simple" | "strict"

/** GET /queries/settings */
export interface QuerySettings {
    /** Whether this user can use the query tab (decided by sql_access and the API role) */
    enabled: boolean
    sql_access: SqlAccess
    sql_mode: SqlMode
    /** Whether the connection role that runs the user's SQL is a superuser (a warning is shown) */
    connection_superuser: boolean
    /** The connection role that runs the user's SQL (kazamap_app in simple mode, the login role of pg_role in strict mode). null if undecided. */
    connection_role: string | null
    /** In strict mode, whether db.yaml has the connection info for this user's pg_role (always true in simple mode) */
    role_configured: boolean
    limit: { min: number, max: number, default: number }
    /** Writes in the query tab. allowed: whether this user can write (decided by simple mode, sql_write_access and the API role) */
    sql_write: { access: SqlWriteAccess, allowed: boolean }
}

/** Body of POST /queries/run */
export interface QueryRunRequest {
    sql: string
    /** QUERY_LIMIT_MIN to QUERY_LIMIT_MAX. QUERY_LIMIT_DEFAULT when omitted. */
    limit?: number
    /**
     * For lazy load: how many rows to skip from the start. 0 to QUERY_LIMIT_MAX - 1; 0 when omitted.
     * The result is not materialized, so each fetch re-runs the query with OFFSET.
     */
    offset?: number
    /**
     * Sort for lazy load, done on the server: an ORDER BY on the result's column-th column (0-based) is added outside the wrapped user SQL.
     * The user's SQL is not rewritten. geometry and bytea columns cannot be sorted (400 invalid_sort).
     */
    sort?: QuerySort | null
    /**
     * search_path for the user's SQL (a list of schema names). null or omitted is the connection default (SET LOCAL search_path TO DEFAULT).
     * pg_catalog is implicitly first (it cannot be written in the list). A name starting with pg_ gives 400 invalid_search_path.
     */
    search_path?: string[] | null
    /**
     * When true, the write path is not used: even for someone allowed to write, anything but SELECT gives 400 not_a_query (the AI's read tool run_query).
     * When omitted or false, behaves as before.
     */
    read_only?: boolean
}

/** Maximum number of schemas in search_path */
export const QUERY_SEARCH_PATH_MAX = 16

/** One row of GET /queries/schemas (schemas with USAGE for the effective role; kazamap system schemas, pg_ schemas and information_schema are excluded) */
export interface QuerySchema {
    name: string
    /**
     * Someone other than the effective role can CREATE there (the owner or a grantee; superusers and the DB owner are not counted).
     * If it is put in search_path, a function placed there may run with the effective role's privileges (the same kind as CVE-2018-1058; a warning is shown).
     */
    others_can_create: boolean
    /** PUBLIC (everyone) can CREATE (the PG 14 and earlier default of public; a strong warning) */
    public_create: boolean
}

/** Response of GET /queries/schemas */
export interface QuerySchemas {
    schemas: QuerySchema[]
    /** The connection's default search_path resolved with the effective role (current_schemas(false); "$user" is expanded and missing schemas are dropped) */
    default_search_path: string[]
}

/** Sort for lazy load. NULL goes last when ascending and first when descending (the PG default; same as sorting on the client). */
export interface QuerySort {
    column: number
    desc: boolean
}

/** Number of rows fetched per lazy load */
export const QUERY_PAGE_SIZE = 100

/**
 * Kind of a column's values (used for grid display and client-side sorting)
 * - geometry: geometry / geography. The value is a QueryGeometryCell.
 * - binary: bytea. The value is { bytes }.
 * - integer: smallint / integer (a JSON number)
 * - decimal: bigint / numeric (a string; NaN / Infinity are possible; sorted by BigInt or decimal comparison)
 * - float: real / double precision (a string, so NaN / Infinity survive JSON; compared with Number())
 * - boolean / json
 * - timestamptz: the PG text form (with offset). Shown in the browser's time zone.
 * - datetime: the text form of date / timestamp / time / interval
 * - other: anything else (a string, or an array interpreted by node-pg)
 */
export type QueryColumnKind = "geometry" | "binary" | "integer" | "decimal" | "float" | "boolean" | "json" | "timestamptz" | "datetime" | "other"

export interface QueryColumn {
    /** Column name in the result (may repeat) */
    name: string
    /** Type name from format_type() */
    type: string
    type_oid: number
    kind: QueryColumnKind
}

/** A geometry / geography cell: the grid summary (same shape as table mode) plus GeoJSON for the map (EPSG:4326) */
export interface QueryGeometryCell extends GeometryCellSummary {
    /** null if the SRID is 0 or not in spatial_ref_sys (it cannot be put on a map) */
    geojson: GeoJSONGeometry | null
}

/** GeoJSON geometry (shared does not depend on a GeoJSON type package) */
export interface GeoJSONGeometry {
    type: string
    coordinates?: unknown
    geometries?: GeoJSONGeometry[]
}

/** Response of POST /queries/run */
export interface QueryRunResult {
    columns: QueryColumn[]
    /** Arrays in the order of columns */
    rows: unknown[][]
    /** Cut at a limit. limit: there was a (limit + 1)-th row. size: the result size limit (max_result_bytes) was reached. */
    truncated: boolean
    truncated_by: "limit" | "size" | null
    limit: number
    /** Number of skipped rows (QueryRunRequest.offset) */
    offset: number
    /**
     * Whether the user's SQL has a top-level ORDER BY (judged with libpg-query). null if it could not be parsed.
     * With lazy load and no ORDER BY, rows may be duplicated or missing at page boundaries (used for the "order is not guaranteed" warning).
     */
    ordered: boolean | null
    elapsed_ms: number
}

/**
 * Response of POST /queries/run for a write statement. It is run once without wrapping and COMMITted (no lazy load, sorting or map).
 * All values stay in the PG text form (the column kind is other). Rows from RETURNING, EXPLAIN, etc. are limited by limit and max_result_bytes.
 */
export interface QueryWriteResult {
    kind: "write"
    /** Head of the PG command tag (INSERT, UPDATE, CREATE, ...). null if unknown. */
    command: string | null
    /** Number of affected rows (the number in the command tag; null for statements without one, such as CREATE TABLE) */
    row_count: number | null
    columns: QueryColumn[]
    rows: (string | null)[][]
    truncated: boolean
    truncated_by: "limit" | "size" | null
    limit: number
    /**
     * What remained (so the screen can word it differently): commit means a statement that may change data or definitions was COMMITted. session means a statement that
     * changes only the session, such as SET or PREPARE; the connection is discarded after COMMIT, so it does not carry over to the next run. none means a statement that changes nothing, such as SHOW or EXPLAIN (without ANALYZE).
     */
    effect: QueryWriteEffect
    /**
     * true if a scan after a statement that may change table shapes (DDL, GRANT, SELECT ... INTO, ...) succeeded (the rescan is the one GET /tables does); false if the scan failed.
     * null for statements that need no scan (DML, EXPLAIN, SHOW, SET, ...).
     */
    rescanned: boolean | null
    elapsed_ms: number
}

/**
 * Response of POST /queries/parse (checks syntax only). An error is 400 query_error (the same shape as POST /queries/run).
 * checked: false means the DB is newer than the api's parser and the check was left to PG.
 */
export interface QueryParseResult {
    ok: true
    checked: boolean
    /** Number of statements (null when it could not be read, e.g. checked: false) */
    statements: number | null
}

/** QueryWriteResult.effect */
export type QueryWriteEffect = "commit" | "session" | "none"

/** Body of POST /queries/layer (saves the query under a name as a layer) */
export interface QueryLayerRequest {
    sql: string
    name: string
    /** Which result column (0-based) holds the geometry to use. Column names can repeat, so it is given by position. */
    geom_column: number
    /** The open table (recorded in map_layers.table_uid). Optional. */
    table_uid?: string | null
    /** Same as QueryRunRequest.search_path. When omitted, the default at creation time is resolved and saved. */
    search_path?: string[] | null
}

/** Response of POST /queries/layer */
export interface QueryLayer {
    /** uid in map_layers (= layer_id of the tile-server) */
    uid: string
    name: string
    layer_id: string
    tile_url: string
    source_layer: string
    geom_column: string
    srid: number | null
}

/**
 * Response of POST /queries/tiles: an unsaved, on-the-spot query layer to draw the result map with all rows.
 * The grid is limited to the row limit, but the map draws all rows of the SQL with the tile-server's direct mode. It is not put in map_layers; it is registered in the tile-server with kazamap:auto
 * (like the table map display, the GC removes it after 7 days without reads). layer_id is decided by the content and the effective role (the same SQL and role reuse it).
 */
export interface QueryTiles {
    layer_id: string
    tile_url: string
    source_layer: string
    /** Name of the geometry column of the tile */
    geom_column: string
    /**
     * Position of a result column -> name of the tile attribute (duplicates are renamed with _2 etc.). null for columns that do not go into tiles (geometry, geography, and jsonb, which ST_AsMVT expands into inner keys).
     * Used by the screen to highlight the same feature as a value in a grid cell.
     */
    properties: (string | null)[]
}

export type QueryErrorReason =
    | "forbidden"
    | "sql_role_not_configured"
    /** In strict mode, the tile-server cannot run the user's own pg_role over a login connection (sql_mode and roles in the tile-server's db.yaml) */
    | "role_not_configured"
    | "role_required"
    | "invalid_body"
    | "invalid_limit"
    | "invalid_offset"
    | "invalid_sort"
    /** The search_path has a wrong shape (not an array, too many, an empty name, or a name starting with pg_) */
    | "invalid_search_path"
    | "empty_sql"
    | "sql_too_long"
    | "multiple_statements"
    /** Parameters ($1 etc.) are used (there is no way to pass values; detail.position has the position) */
    | "parameters_not_supported"
    | "not_a_query"
    /** A statement that cannot be run even on the write path (transaction control such as BEGIN and COMMIT) */
    | "unsupported_statement"
    | "query_error"
    | "read_only"
    | "permission_denied"
    | "statement_timeout"
    /** The running statement was stopped (a change of the DB connection, an admin's pg_cancel_backend, etc.; 57014 user request) */
    | "canceled"
    | "invalid_name"
    | "invalid_geom_column"
    | "tile_server_unavailable"
    | "tile_server_error"
    /** The tile-server's DB version does not match */
    | "tile_server_db_version"
    /** The api is in strict mode but the tile-server is lax, so creating and updating new layers was stopped */
    | "tile_server_not_strict"

/** detail of an error response (for PG errors such as query_error) */
export interface QueryErrorDetail {
    /** SQLSTATE */
    code: string | null
    /** Position in the user's SQL (1-based, in characters). null if it does not correspond, e.g. the error is in the wrapping part. */
    position: number | null
    hint: string | null
}
