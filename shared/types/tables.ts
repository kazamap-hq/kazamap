// Response and request types of the tables service: table list and detail, metadata edits, row history, rows, map layers, direct editing and sampling.

import type { LonLatBoxes } from "../helpers/lonlat_box"

export type TableType = "table" | "partitioned" | "view" | "mview" | "foreign"

/** status is "ready" or a comma-separated list of the following flags */
export type TableStatusFlag = "no_primary_key" | "unknown_srid" | "srid_sampled"

export interface TableColumn {
    name: string
    type: string
    not_null: boolean
    default: string | null
    comment: string | null
    attnum: number
    /** Present only when column-level GRANTs (attacl) exist */
    read_roles: string[] | null
    write_roles: string[] | null
    /**
     * Display name of the column: kazamap's alias (properties.column_labels), then kz[name] in the column comment. null if neither exists (the web UI looks up import scenarios).
     * Only in columns of GET /tables/:uid (tables_info columns do not carry it).
     */
    display_name?: string | null
    display_name_source?: TableColumnDisplaySource
    /** The rest of the column comment with kz[...] removed. null if none. */
    description?: string | null
}

/** Where a display name comes from. label is kazamap's alias, comment is kz[...] in the comment, null is none. */
export type TableDisplayNameSource = "label" | "comment" | null
/** Where a group comes from. schema is kz[group] in the schema comment (the default group). */
export type TableDisplayGroupSource = "label" | "comment" | "schema" | null
export type TableColumnDisplaySource = "label" | "comment" | null

export interface TableGeomColumn {
    name: string
    /** "Point" / "PointZ" / "Geometry" (no type modifier), etc. */
    geom_type: string
    /** 0 if unknown */
    srid: number
    dims: number | null
    /** The type has no SRID, so it was decided by sampling one row */
    srid_sampled: boolean
}

/** POST /tables/scan */
export interface TablesScanResult {
    added: number
    updated: number
    removed: number
    unchanged: number
}

/** One row of GET /tables */
export interface TableListItem {
    uid: string
    type: "external" | "kazamap"
    table_type: TableType
    table_schema: string
    table_name: string
    primary_columns: string[] | null
    geom_columns: TableGeomColumn[] | null
    is_writable: boolean
    is_hidden: boolean | null
    tags: string[] | null
    properties: Record<string, unknown> | null
    status: string
    created_at: string
    updated_at: string
    /** Display name (kazamap's alias, then the name in the table comment). null if none (the UI shows the table name). */
    display_name: string | null
    display_name_source: TableDisplayNameSource
    /** Group (kazamap's alias, then the table comment, then the schema comment). null if none (no group). */
    display_group: string | null
    display_group_source: TableDisplayGroupSource
    /** The rest of the table comment with kz[...] removed. null if none. */
    description: string | null
    /** Estimated row count (pg_class.reltuples; the sum of leaves for partitioned tables). null without statistics, for views etc., or when the source table is missing. Shown in the list as "about n". */
    reltuples: number | null
}

export interface TablePrivileges {
    select: boolean
    insert: boolean
    update: boolean
    delete: boolean
}

export interface TableColumnPrivileges {
    name: string
    select: boolean
    insert: boolean
    update: boolean
}

/** GET /tables/:uid */
export interface TableDetail extends TableListItem {
    /** The base of an append import (it has a paired _live) */
    has_live: boolean
    /** For the base row, the uid of the paired _live */
    live_uid: string | null
    columns: TableColumn[] | null
    /** Original text of the table and schema comments (as of the scan). null if none. */
    comment: string | null
    schema_comment: string | null
    read_roles: string[]
    write_roles: string[]
    /** The user who wrote the first version (the scan or import that first recorded the table). null if there is no record. */
    created_user_uid: string | null
    /** The user who last wrote this row (a scan or a metadata edit). null if there is no record. */
    updated_user_uid: string | null
    /** The effective role name used for the checks. null for users without a pg_role (except admin), so that the name of kazamap's connection role is not shown. */
    effective_role: string | null
    /** null when the source table is not in pg_class (it disappeared after a scan) */
    privileges: TablePrivileges | null
    column_privileges: TableColumnPrivileges[] | null
    /**
     * Where primary_columns comes from (judged from the current pg_index): "primary_key" for a PK, "unique" when a NOT NULL UNIQUE stands in for it.
     * null when there is no primary_columns or the source table is missing.
     */
    primary_kind: "primary_key" | "unique" | null
    /**
     * Keys usable for updating by key on import (INSERT ... ON CONFLICT): the primary key and column sets of UNIQUE constraints that are not partial, expression-based or deferrable
     * (primary key first, then fewer columns first). Only for table and partitioned with a source table (null otherwise, and null if there is no key).
     */
    conflict_keys: string[][] | null
    /**
     * Columns that cannot be written (identity columns GENERATED ALWAYS, generated columns). If a file column maps to one on import, PG makes it fail (shown as a warning).
     * Unlike columns (the scan record), this is looked up in the current pg_attribute. Only for table and partitioned with a source table (null otherwise).
     */
    generated_columns: string[] | null
    /**
     * There is an enabled row-level BEFORE INSERT trigger (read from pg_trigger only). A trigger may fill NOT NULL columns that the file lacks for rows added by an import,
     * so the screen shows the red mark as yellow. Only for table and partitioned with a source table (null otherwise).
     */
    before_insert_trigger: boolean | null
    /** Whether properties / tags / is_hidden can be edited (write_roles contains the effective role, or the API role is admin) */
    can_edit_meta: boolean
    /** Whether a MVIEW can be REFRESHed. null for non-MVIEWs or when the source table is missing. */
    refresh: TableRefreshInfo | null
    /**
     * Direct editing of the _live of an append import. Editing the _live INSERTs a version into the base and REFRESHes the _live
     * (an update is a version with changed values, a delete is a version with kz_deleted_at, an add is a new entity).
     * So the needed privileges are INSERT on the base (including per column) and REFRESH of the _live (refresh.allowed).
     * null unless this is the _live of an append that kazamap imported.
     */
    append_edit: TableAppendEdit | null
    /** Version history of the rows of an append _live. null unless this is the _live of an append that kazamap imported. */
    append_history: TableAppendHistory | null
}

/** Whether the row version history can be read (the first version is read from the base) */
export interface TableAppendHistory {
    /** uid of the base in tables_info */
    base_uid: string
    /** The effective role can read versions (SELECT on kz_id, kz_uid, kz_created_at, kz_deleted_at, kz_created_user_uid of the base; same check as the API). When false, the history tab is not shown. */
    select: boolean
    /** The base has an index starting with kz_created_at. If not, the change list reads all rows (the info tab says so). */
    created_at_index: boolean
}

export interface TableAppendEdit {
    /** uid of the base in tables_info */
    base_uid: string
    /** The effective role can INSERT into the base */
    insert: boolean
    /** INSERT privilege per column of the base (needed to add a version) */
    columns: { name: string, insert: boolean }[]
}

// ---- POST / GET /tables/:uid/refresh (REFRESH of a MVIEW; asynchronous) ----

/**
 * Whether a MVIEW can be REFRESHed (for the UI; PG decides in the end)
 * - allowed: the MAINTAIN privilege on PG 17 and later; before that, being the owner (or a member of it)
 * - populated: false if it was created WITH NO DATA and has not been refreshed yet (CONCURRENTLY cannot be used)
 * - concurrently: whether CONCURRENTLY can be used (populated, and there is a valid UNIQUE index on plain columns without WHERE).
 *   If false, REFRESH holds an ACCESS EXCLUSIVE lock, which also blocks reads by other users.
 */
export interface TableRefreshInfo {
    allowed: boolean
    populated: boolean
    concurrently: boolean
}

/**
 * State of a REFRESH. running is judged by whether the advisory lock is held (pg_locks; works for a REFRESH run by any api instance).
 * succeeded / failed are the last result of a REFRESH run by this api instance (kept in process memory; idle after a restart or on another instance).
 */
export type TableRefreshState = "idle" | "running" | "succeeded" | "failed"

/** Response of POST /tables/:uid/refresh (202) and GET /tables/:uid/refresh */
export interface TableRefreshStatus {
    status: TableRefreshState
    /** Whether it ran CONCURRENTLY. null if unknown. */
    concurrently: boolean | null
    started_at: string | null
    finished_at: string | null
    /** For failed: the reason and the PG message */
    reason: TableRefreshErrorReason | null
    message: string | null
}

/** Failure reasons of REFRESH (4xx of POST, and reason of failed) */
export type TableRefreshErrorReason =
    /** A REFRESH of the same MVIEW is running (the advisory lock cannot be taken) */
    | "refresh_running"
    /** The dedicated REFRESH pool (transaction.refresh.max_concurrent) is full (counted per api process) */
    | "refresh_busy"
    /** In strict mode there is no current role */
    | "role_required"
    | "not_mview"
    | "forbidden"
    | "rescan_required"
    | "statement_timeout"
    /** lock_timeout (the user's application was holding a lock) */
    | "locked"
    | "permission_denied"
    | "refresh_failed"

// ---- PUT /tables/:uid (editing metadata) ----

/** Maximum characters of one tag and maximum number of tags per table */
export const TABLE_TAG_MAX_LENGTH = 64
export const TABLE_TAGS_MAX = 32
/** Maximum number of columns in key_columns */
export const TABLE_KEY_COLUMNS_MAX = 16
/** Maximum characters of kazamap aliases (table label, column column_labels) and of the group. Values taken from comments are not cut. */
export const TABLE_LABEL_MAX_LENGTH = 128
export const TABLE_GROUP_MAX_LENGTH = 64

/**
 * Body of PUT /tables/:uid. Only the given items change (partial update).
 * - base_updated_at: updated_at of GET /tables/:uid that the edit is based on. If it differs from the live updated_at, 409 conflict (optimistic lock).
 * - key_columns: can be given only for a VIEW. null clears it.
 */
export interface TableMetaUpdate {
    base_updated_at: string
    key_columns?: string[] | null
    is_hidden?: boolean
    tags?: string[]
    /** Zoom overview. null goes back to automatic (decided by the estimated row count). properties.overview of tables_info. */
    overview?: TableOverviewSetting | null
    /** Display name (properties.label). Empty or null removes it (falls back to the value in the comment). */
    label?: string | null
    /** Group (properties.group). Empty or null removes it. */
    group?: string | null
    /** Column aliases (column name -> alias; properties.column_labels). Merged per key; an empty or null value removes that key. */
    column_labels?: Record<string, string | null>
    /** Kind of column filter (column name -> kind; properties.column_filters). Merged per key; null removes that key (back to the default). */
    column_filters?: Record<string, TableColumnFilterKind | null>
}

/**
 * Kind of column filter (the filter row under the grid heading; properties.column_filters).
 * select picks from a list of values (GET .../rows/distinct); search is a partial text match. Text columns without a setting use search.
 * Numeric, boolean and date columns keep the input decided by their type; this setting only affects text columns (and other types).
 */
export type TableColumnFilterKind = "select" | "search"
export const TABLE_COLUMN_FILTER_KINDS: TableColumnFilterKind[] = ["select", "search"]

/** Reads properties.column_filters (values of a wrong shape are ignored) */
export const ColumnFiltersOf = (properties: Record<string, unknown> | null | undefined): Record<string, TableColumnFilterKind> => {
    const out: Record<string, TableColumnFilterKind> = Object.create(null)
    const v = properties?.column_filters
    if (!v || typeof v !== "object" || Array.isArray(v)) { return out }
    for (const [k, kind] of Object.entries(v as Record<string, unknown>)) {
        if ((TABLE_COLUMN_FILTER_KINDS as unknown[]).includes(kind)) { out[k] = kind as TableColumnFilterKind }
    }
    return out
}

/**
 * Switch of the zoom overview: whether to draw zoomed-out views with low-zoom layers (levels).
 * "on" is always, "off" is never. none (null) is automatic (on when the estimated row count exceeds TABLE_OVERVIEW_ROW_THRESHOLD).
 * The same shape for tables (properties.overview of tables_info; the table screen and overlaid tables) and saved layers (properties.overview of map_layers).
 */
export type TableOverviewSetting = "on" | "off"
export const TABLE_OVERVIEW_SETTINGS: TableOverviewSetting[] = ["on", "off"]

/** Failure reasons of PUT /tables/:uid (reason of ResponseApiError) */
export type TableMetaErrorReason =
    /** The body has a wrong shape, or there is nothing to change */
    | "invalid_body"
    /** key_columns has a column that is not in columns, or duplicates */
    | "invalid_key_columns"
    /** key_columns can be given only for a VIEW */
    | "key_columns_not_view"
    /** A tag is empty, too long, or there are too many */
    | "invalid_tags"
    /** The zoom overview is not "on", "off" or null */
    | "invalid_overview"
    /** The display name is not a string or null, or is too long */
    | "invalid_label"
    /** The group is not a string or null, or is too long */
    | "invalid_group"
    /** The column aliases are not a map, name a column that is not in the current version, or have a value that is not a string or null or is too long */
    | "invalid_column_labels"
    /** The column filter kinds are not a map, name a column that is not in the current version, or have a value other than select, search or null */
    | "invalid_column_filters"
    /** No permission to edit (403) */
    | "forbidden"
    /** A scan or another edit is running (409) */
    | "busy"
    /** Updated by another edit or scan after base_updated_at (409) */
    | "conflict"

// ---- GET /tables/:uid/history (update history) ----

/** Maximum number of history entries (newest first) */
export const TABLE_HISTORY_LIMIT = 100

/** One row of tables_info (a log). What changed is judged in the UI by comparing with the previous row. */
export interface TableHistoryEntry {
    created_at: string
    /** The user who wrote this row (who ran the scan or edited). null if there is no record. */
    created_user_uid: string | null
    /** display_name of users (null if none) */
    created_user_name: string | null
    /** A row that recorded that the table disappeared */
    deleted: boolean
    /** The first row (found by a scan) */
    first: boolean
    /** structure_hash (columns, types, PK, geometry, ACL) changed from the previous row */
    structure_changed: boolean
    /** The comments (table, schema, column) changed from the previous row */
    comment_changed: boolean
    table_type: TableType
    table_schema: string
    table_name: string
    read_roles: string[] | null
    write_roles: string[] | null
    properties: Record<string, unknown> | null
    tags: string[] | null
    is_hidden: boolean | null
    status: string | null
}

// ---- Row version history (the _live of an append) ----
//   GET /tables/:uid/rows/:key/versions   versions of one entity (newest first)
//   GET /tables/:uid/versions/:kz_id      all values of one version
//   GET /tables/:uid/changes              list of changes of the whole table (a period is required)
//   POST /tables/:uid/rows/:key/revert    go back to a previous version (adds a new version with that version's values)
// :uid is the uid of the _live, and :key is the same string as keys of GET rows (["<kz_uid>"]). A version is identified by kz_id (it does not change even when moved to another history).

/** Number of entries per request for the versions of one entity and for the change list (default and maximum) */
export const ROW_VERSIONS_LIMIT_DEFAULT = 50
export const ROW_VERSIONS_LIMIT_MAX = 200
/** Period of the change list in days: default and maximum */
export const TABLE_CHANGES_DAYS_DEFAULT = 7
export const TABLE_CHANGES_DAYS_MAX = 31

/** Columns common to versions */
export interface TableVersionHead {
    kz_id: string
    kz_uid: string
    /** Time of this version (PG text form) */
    kz_created_at: string
    /** The time, for a deletion version */
    kz_deleted_at: string | null
    /** The kazamap user who wrote the version (import, edit, revert) */
    created_user_uid: string | null
    /** display_name of users (null if none) */
    created_user_name: string | null
    /** For a version added by a revert, the kz_id it went back to (kazamap_meta.row_reverts; null if there is no record) */
    reverted_from_kz_id: string | null
}

export interface TableRowVersion extends TableVersionHead {
    /** In the order of TableRowVersions.columns. The value shape is the same as RowsBlock.data (long values are cut, geometry is summarized). */
    values: unknown[]
    /** Columns that changed from the previous (older) version (compared by the text form of values; geometry is compared as GeoJSON in 4326 with 7 digits, same as the version detail, and EWKB for values that cannot be GeoJSON). null for the first version. */
    changed: string[] | null
}

/** GET /tables/:uid/rows/:key/versions?before=&limit= */
export interface TableRowVersions {
    columns: string[]
    versions: TableRowVersion[]
    /** The entity's current newest version (sent as base of a revert). For a removed entity, the deletion version. */
    latest_kz_id: string | null
    /** The before value to read further to the older side (null if none) */
    next: string | null
}

/** GET /tables/:uid/versions/:kz_id. A geometry column value is the summary plus geojson (4326; null if the vertices exceed EDIT_GEOM_MAX_VERTICES or the SRID is 0) */
export interface TableVersionDetail extends TableVersionHead {
    /** Key of the entity's row (same shape as keys of GET rows) */
    key: string
    columns: string[]
    values: unknown[]
}

/** Kind of change (compared with the previous version). restore means an entity that had been removed came back. */
export const TABLE_CHANGE_KINDS = ["insert", "update", "delete", "restore"] as const
export type TableChangeKind = (typeof TABLE_CHANGE_KINDS)[number]

export interface TableChange extends TableVersionHead {
    /** Key of the entity's row (passed to /rows/:key/versions) */
    key: string
    kind: TableChangeKind
    /** Columns that changed from the previous version (null for insert) */
    changed: string[] | null
}

/** GET /tables/:uid/changes?since=&until=&user=&deleted_only=&before=&limit= */
export interface TableChanges {
    /** The period actually used (ISO 8601) */
    since: string
    until: string
    changes: TableChange[]
    next: string | null
}

// ---- GET /tables/:uid/rows ----

/** Number of rows per block */
export const ROWS_BLOCK_SIZE = 100

/** Maximum block number reachable by OFFSET (10 billion rows; keeps a large value from skipping all rows, and keeps block x 100 from becoming exponent notation in JS) */
export const ROWS_BLOCK_MAX = 100_000_000

/**
 * SECURITY (SQL building): filter operators are an enum allow-list. Values are always passed as bind parameters,
 * and PG infers the type from the column type. When adding an operator, add it to ROWS_FILTER_SQL and never put a value into the SQL text.
 */
export const ROWS_FILTER_OPS = ["eq", "ne", "lt", "le", "gt", "ge", "contains", "starts_with", "is_null", "not_null", "in", "not_in"] as const
export type RowsFilterOp = (typeof ROWS_FILTER_OPS)[number]
/** Operators that take no value */
export const ROWS_UNARY_OPS: RowsFilterOp[] = ["is_null", "not_null"]
/** Operators that compare the column as text */
export const ROWS_TEXT_OPS: RowsFilterOp[] = ["contains", "starts_with", "in", "not_in"]
/**
 * Operators that take values (a list) instead of value (the filter that picks from the grid's value list; the distinct of @kazamap/grid).
 * in means any of these; not_in means anything except these (exclude of the grid, used when unchecking from "all").
 */
export const ROWS_LIST_OPS: RowsFilterOp[] = ["in", "not_in"]
/** Maximum number of values of in and not_in */
export const ROWS_IN_VALUES_MAX = 1000

/**
 * Makes a value safe as a LIKE pattern (escapes \ % _). p is a text value (a bind parameter or a quoted literal).
 * A literal containing \ is written as E'...' (the same value even on a DB with standard_conforming_strings off; the .mml runs on the user's DB).
 */
const likeEscaped = (p: string) => `replace(replace(replace(${p}, E'\\\\', E'\\\\\\\\'), '%', E'\\\\%'), '_', E'\\\\_')`

/**
 * Operator -> SQL fragment (c is the quoted column, p is the value: a bind parameter $n or a quoted literal). The grid and layers of the api ($n) and
 * the CartoCSS .mml of the style export (literals) must build SQL with the same meaning, so it is defined only here.
 */
export const ROWS_FILTER_SQL: Record<RowsFilterOp, (c: string, p: string) => string> = {
    eq: (c, p) => `${c} = ${p}`,
    ne: (c, p) => `${c} <> ${p}`,
    lt: (c, p) => `${c} < ${p}`,
    le: (c, p) => `${c} <= ${p}`,
    gt: (c, p) => `${c} > ${p}`,
    ge: (c, p) => `${c} >= ${p}`,
    contains: (c, p) => `${c}::text ILIKE '%' || ${likeEscaped(`${p}::text`)} || '%'`,
    starts_with: (c, p) => `${c}::text ILIKE ${likeEscaped(`${p}::text`)} || '%'`,
    is_null: c => `${c} IS NULL`,
    not_null: c => `${c} IS NOT NULL`,
    // p is a text[] expression ($n or ARRAY[...]). Handling of blanks (null) is added by RowsListSql.
    in: (c, p) => `${c}::text = ANY(${p})`,
    not_in: (c, p) => `NOT (${c}::text = ANY(${p}))`,
}

/**
 * SQL of in and not_in (picking from a value list). p is a text[] expression of the non-blank values (null if none), blank says whether values contain a blank (null).
 * The value list (GET .../rows/distinct) is the column as text, so the comparison is also done as text. A blank is NULL or an empty string.
 * in: rows matching any (if none is chosen, no row is left). not_in: rows matching none (a blank is excluded only when blank is true; NULL is kept).
 */
export const RowsListSql = (op: RowsFilterOp, c: string, p: string | null, blank: boolean): string => {
    const blankSql = `${c} IS NULL OR ${c}::text = ''`
    if (op === "not_in") {
        const notIn = p ? ROWS_FILTER_SQL.not_in(c, p) : null
        if (blank) { return `(NOT (${blankSql})${notIn ? ` AND ${notIn}` : ""})` }
        return notIn ? `(${c} IS NULL OR ${notIn})` : "true"
    }
    const parts = [...(p ? [ROWS_FILTER_SQL.in(c, p)] : []), ...(blank ? [blankSql] : [])]
    return parts.length ? `(${parts.join(" OR ")})` : "false"
}

/**
 * Types that cannot be sorted or compared by size (judged by the start of the format_type output).
 * geometry has a btree operator class, but sorting it is meaningless and its values are large, so it is excluded.
 */
export const UNSORTABLE_TYPE_PREFIXES = ["json", "xml", "geometry", "geography", "bytea", "point", "line", "lseg", "box", "path", "polygon", "circle", "tsvector", "tsquery"]

export interface RowsFilter {
    column: string
    op: RowsFilterOp
    /** Not used with is_null / not_null, in, not_in */
    value?: string
    /** Value list of in and not_in (null is a blank: NULL or empty string). Up to ROWS_IN_VALUES_MAX. An empty in leaves no rows; an empty not_in does not filter. */
    values?: (string | null)[]
}

export type RowsSortDir = "asc" | "desc"

/** Key that identifies a row uniquely */
export type RowsKeyKind =
    /** PK (or a NOT NULL UNIQUE index; primary_columns of the scan). For a VIEW, properties.key_columns. */
    | "primary"
    /** ctid (used together with tableoid for a partitioned parent). For display only. */
    | "ctid"
    /** No key. Everything is fetched by OFFSET and the order is not guaranteed. */
    | "offset"

/**
 * Query string of GET /tables/:uid/rows
 * - With after / before, keyset pagination is used (the boundary key of the neighboring block). With neither, OFFSET (block x 100).
 * - filter is a JSON of RowsFilter[].
 */
export interface RowsQuery {
    block: number
    sort?: string
    dir?: RowsSortDir
    filter?: string
    /** last_key of the previous block (a JSON array) */
    after?: string
    /** first_key of the next block (a JSON array) */
    before?: string
    /** With "1", total is counted (specify it only for block 0) */
    total?: "1"
    /**
     * With "1", the sample table of the data section: reads only ROWS_SAMPLE_SIZE rows and is cut by sample_statement_timeout of rows (default 3s).
     * When cut, 504 statement_timeout.
     */
    sample?: "1"
}

/** Number of rows of the sample table (sample=1) */
export const ROWS_SAMPLE_SIZE = 5

/** Cell of a geometry column (the body is not sent, only a summary) */
export interface GeometryCellSummary {
    type: string
    points: number
    srid: number
}

/**
 * A cell whose long value was cut in one grid block (GET /tables/:uid/rows). When the text form of text, json, arrays, xml and so on exceeds
 * ROWS_CELL_MAX_CHARS, only the head and the total length are returned. The full text comes from GET /tables/:uid/rows/:pk (not cut).
 * Using a cut value as old in an edit would cause a conflict, so the web UI fetches the full text before starting to edit.
 */
export interface TruncatedCellSummary {
    /** The first ROWS_CELL_MAX_CHARS characters. The key name avoids being mistaken for the user's own json value (same style as __kazamap_key on the map). */
    __kazamap_truncated: string
    /** Total number of characters */
    length: number
}

/** Length at which a value is cut in a grid block (characters). 100 rows x number of columns x this is a rough upper bound of one block. */
export const ROWS_CELL_MAX_CHARS = 10_000

export const IsTruncatedCell = (v: unknown): v is TruncatedCellSummary =>
    !!v && typeof v === "object" && !Array.isArray(v) && typeof (v as TruncatedCellSummary).__kazamap_truncated === "string"

/** Cell of a bytea column */
export interface BinaryCellSummary {
    bytes: number
}

/** Response of GET /tables/:uid/rows */
export interface RowsBlock {
    block: number
    /** The order of each element of data (only columns that the effective role can SELECT) */
    columns: string[]
    /** Rows: arrays in the order of columns. geometry is a GeometryCellSummary and bytea is a BinaryCellSummary. */
    data: unknown[][]
    /** Key of each row (same order as data; the same shape as TABLE_LAYER_KEY_PROPERTY, so it can be matched with map features). null if there is no key. */
    keys: string[] | null
    key_kind: RowsKeyKind
    /** Boundary keys (the sort columns, then the key columns; values in PG text form). null if there are no rows. */
    first_key: (string | null)[] | null
    last_key: (string | null)[] | null
    /** Present only when total was requested */
    total?: number | null
    /** true if total is an estimate from reltuples (count(*) timed out) */
    total_estimated?: boolean
    /** Generation of a MVIEW (pg_class.relfilenode). When it changes, the block cache is discarded. null for non-MVIEWs. */
    generation: string | null
}

/** Failure reasons of GET /tables/:uid/rows (reason of ResponseApiError) */
export type RowsErrorReason =
    | "invalid_column"
    | "invalid_sort"
    | "invalid_filter"
    | "invalid_cursor"
    | "rescan_required"
    | "permission_denied"
    | "statement_timeout"
    | "not_populated"
    /** /rows/:pk: the key has the wrong shape, or the table has no key (a VIEW with only OFFSET) */
    | "invalid_key"
    /** In strict mode, the login connection for the user's own pg_role is not in roles of db.yaml (403) */
    | "role_not_configured"
    | "role_required"
    /** Row version history: not the _live of an append (404; if the common columns of versions cannot be read, 403 permission_denied) */
    | "not_append"
    /** The period of the change list cannot be read, is reversed, or too long (TABLE_CHANGES_DAYS_MAX) */
    | "invalid_period"
    /** limit is not an integer or out of range */
    | "invalid_limit"

// ---- Map ----

/** Row key put into MVT properties (a string of a JSON array of the text forms of the key columns). Also used for promoteId. */
export const TABLE_LAYER_KEY_PROPERTY = "__kazamap_key"

/**
 * Column names that are not put into a table layer: the key property, and the columns the tile-server adds itself inside the tile SQL
 * (mvtgeom and __kazamap_geom in buildTileSql of tile-server/src/manager/tile.ts). A column with the same name would make the columns of the tile SQL
 * ambiguous, and no tile would be produced.
 */
export const TABLE_LAYER_RESERVED_COLUMNS: readonly string[] = [TABLE_LAYER_KEY_PROPERTY, "mvtgeom", "__kazamap_geom"]

/** Body of POST /tables/:uid/layer */
export interface TableLayerRequest {
    geom_column: string
    /** Only in filter mode. The same shape as the grid (AND). */
    filter?: RowsFilter[]
    /**
     * Columns to put in besides the key and geometry (the reference label: the union of the columns used by list labels and map labels). They go into properties with the original column name and type.
     * Only readable columns that are not geometry columns and not in TABLE_LAYER_RESERVED_COLUMNS (the key property, tile-server columns) are accepted (anything else gives 400 invalid_columns).
     * The api removes duplicates and reorders by column order (attnum), so layer_id does not depend on the order sent. When omitted or empty, only the key and geometry.
     */
    columns?: string[]
}

/** Response of POST /tables/:uid/layer */
export interface TableLayer {
    layer_id: string
    /** A tile URL that can be passed as is to a MapLibre vector source (with ?v=cache_buster) */
    tile_url: string
    /** MVT layer name (name of ST_AsMVT = layer_id) */
    source_layer: string
    /** Property name of the key used when clicking a feature. null if there is no key (a VIEW with only OFFSET). */
    key_property: string | null
    key_kind: RowsKeyKind
    geom_column: string
    /** geom_type of geom_columns ("Point" / "MultiPolygon" / "Geometry", etc.) */
    geom_type: string
    srid: number
    /** Initial view extent (1 to 2 EPSG:4326 boxes; 2 if it crosses the antimeridian). null if it cannot be obtained. */
    extent: LonLatBoxes | null
    /** Low-zoom layers (levels). null if the zoom overview is off, if it is automatic and the estimated row count is small, while filtering, or if they could not be built. */
    overview: TableOverviewLevel[] | null
    /** Estimated row count of the table layer (probe of the tile-server, including the filter). A guide for "automatic" of the zoom overview. null if unknown. */
    row_count_estimate: number | null
}

/** Property holding the number of rows merged into a feature of a low-zoom layer */
export const TABLE_OVERVIEW_COUNT_PROPERTY = "__kazamap_count"

/** Tag of the tile-server for automatically generated layers (table layers, low-zoom layers). The tile-server's GC removes them if they are not read for a while. */
export const AUTO_LAYER_TAG = "kazamap:auto"

/**
 * One level of the low-zoom layer. A cache layer holding, per grid cell, a representative point (the centroid of the geometry centroids inside the cell) and a count.
 * Shown from minzoom up to (not including) maxzoom (same as minzoom / maxzoom of a MapLibre layer). The table layer is shown from the largest maxzoom.
 */
export interface TableOverviewLevel {
    layer_id: string
    /** A tile URL that can be passed as is to a MapLibre vector source (with ?v=cache_buster) */
    tile_url: string
    source_layer: string
    minzoom: number
    maxzoom: number
    /** A finished generation exists (if not, this level's range is also drawn by the table layer) */
    ready: boolean
    /** Being built or rebuilt (when done, ?v= of tile_url changes) */
    building: boolean
}

/** Failure reasons of POST /tables/:uid/layer */
export type TableLayerErrorReason =
    | RowsErrorReason
    | "invalid_geom_column"
    /** columns has an unknown column, an unreadable column, a geometry column, a column with the same name as the key property, or a non-string value */
    | "invalid_columns"
    /** A geometry column whose SRID is unknown (a tile needs a coordinate system) */
    | "unknown_srid"
    /** A scan recorded that it disappeared (shown as "the source table is gone") */
    | "table_deleted"
    | "tile_server_unavailable"
    | "tile_server_error"
    /** The tile-server's DB version does not match */
    | "tile_server_db_version"
    /** The api is in strict mode but the tile-server is lax (not strict: it accepts management calls without a key), so creating and updating layers was stopped */
    | "tile_server_not_strict"
    /** The shape of the columns put into tiles (tile_columns of a saved layer) is wrong, or it has a name that is not in the data's result */
    | "invalid_tile_columns"

/** Response of GET /tables/:uid/rows/:pk (:pk is the value of TABLE_LAYER_KEY_PROPERTY, URL-encoded) */
export interface TableRowDetail {
    columns: string[]
    /** In the order of columns. The value shape is the same as RowsBlock.data (geometry is a summary). */
    row: unknown[]
    /** Key of this row (same shape as keys of GET rows; even if :pk is "01", an integer column returns "1") */
    key: string
}

/**
 * Response of GET /tables/:uid/rows/distinct?column=&search=&filter= (the filter that picks from the grid's value list).
 * Row counts per value of the column as text (a blank, meaning NULL or an empty string, is value: null). Reflects filter (same shape as rows); search is a case-insensitive partial match.
 * Most frequent first, up to ROWS_DISTINCT_MAX. If there are more, truncated.
 */
export interface RowsDistinct {
    values: { value: string | null, count: number }[]
    truncated: boolean
}
/** Maximum number of values in the value list (@kazamap/grid also lists up to 500) */
export const ROWS_DISTINCT_MAX = 500

/** Response of GET /tables/:uid/rows/:pk/rank (sort / dir / filter of the query string are the same as rows) */
export interface TableRowRank {
    /** 0-based row number. null if it cannot be counted. */
    rank: number | null
    /** Why rank is null. filtered_out: the row does not match the current filter; timeout: the count did not finish in time. */
    reason?: "filtered_out" | "timeout"
}

// ---- Direct editing ----

/**
 * How a cell is edited. null means view only (arrays, bytea, geometry, other types).
 * The type string is the output of format_type() ("character varying(20)" / "timestamp(3) with time zone", etc.). The web UI and the api use the same check.
 */
export type CellEditKind =
    | "text"
    | "integer"
    /** bigint / numeric are exchanged as strings (a JS number would lose digits) */
    | "bigint"
    | "numeric"
    | "float"
    | "boolean"
    | "date"
    | "timestamp"
    | "timestamptz"
    | "time"
    | "json"

// Checked from the top ("timestamp" before "time")
const CELL_EDIT_KINDS: [RegExp, CellEditKind][] = [
    [/^(text|character varying|character|varchar|char|uuid|citext|name)\b/, "text"],
    [/^(smallint|integer)$/, "integer"],
    [/^bigint$/, "bigint"],
    [/^numeric\b/, "numeric"],
    [/^(real|double precision)$/, "float"],
    [/^boolean$/, "boolean"],
    [/^date$/, "date"],
    [/^timestamp(\(\d+\))? with time zone$/, "timestamptz"],
    [/^timestamp(\(\d+\))? without time zone$/, "timestamp"],
    [/^time(\(\d+\))? with(out)? time zone$/, "time"],
    [/^jsonb?$/, "json"],
]

export const cellEditKind = (type: string): CellEditKind | null =>
    type.endsWith("]") ? null : CELL_EDIT_KINDS.find(([re]) => re.test(type))?.[1] ?? null

/** Maximum number of changes in one save (insert + update + delete) */
export const ROWS_EDIT_MAX_CHANGES = 1000

// ---- Editing geometry on the map ----

/** Maximum number of vertices whose geometry can be edited on the map (terra-draw with 10,000 vertices: 145 ms to select, 17 ms to drag) */
export const EDIT_GEOM_MAX_VERTICES = 10_000

/**
 * Number of decimal places of lon/lat exchanged for editing (about 0.1 mm; the same value is used by the GeoJSON of GET .../geom/:column and by the rounding on the drawing side).
 * With 7 digits (about 1 cm), moving one vertex shifts the other vertices by up to about 5 mm, and vertices shared with neighbors drift apart.
 */
export const EDIT_GEOM_PRECISION = 9

/** Geometry types that can be edited (a column of type Geometry is checked per value; curves and GeometryCollection are not supported) */
export const EDITABLE_GEOM_TYPES = ["Geometry", "Point", "LineString", "Polygon", "MultiPoint", "MultiLineString", "MultiPolygon"]

/** Why the shape of a geometry column cannot be edited. z_m: has Z / M (drawing is 2D); unknown_srid: the type has no SRID (SRID is 0 or was decided by sampling); unsupported_type: curves etc. */
export type GeomEditBlockReason = "z_m" | "unknown_srid" | "unsupported_type"

/**
 * The reason a geometry column (one of geom_columns in tables_info) cannot be edited, or null if it can. Shared by the web UI and the api.
 * Looks only at what the column type decides. The per-value check for columns of type Geometry (such as geometry(Geometry, 4326)) is done by GET .../geom/:column.
 * Only an SRID in the type modifier is trusted (for a column decided by sampling, the SRID may differ per row; writing converts to the column's SRID,
 * which would silently change that row's SRID).
 * geography columns do not enter geom_columns in a scan, so they never get here (not edited yet).
 */
export const GeomEditBlocker = (g: TableGeomColumn): GeomEditBlockReason | null => {
    if ((g.dims ?? 2) > 2 || /[ZM]$/.test(g.geom_type)) { return "z_m" }
    if (!(g.srid > 0) || g.srid_sampled) { return "unknown_srid" }
    return EDITABLE_GEOM_TYPES.includes(g.geom_type) ? null : "unsupported_type"
}

/**
 * Response of GET /tables/:uid/rows/:pk/geom/:column. If the value is NULL, geojson and hash are null (vertices is 0).
 * old at save time is this hash (md5(ST_AsEWKB); a round trip through 4326 changes the value, so it is compared by hash, not by value).
 */
export interface TableRowGeom {
    /** GeoJSON geometry in EPSG:4326 with EDIT_GEOM_PRECISION decimal places */
    geojson: { type: string, coordinates: unknown } | null
    hash: string | null
    vertices: number
}

export type RowGeomErrorReason =
    | RowsErrorReason
    /** A column or value whose shape cannot be edited (detail.code is a GeomEditBlockReason or "transform_failed" for a value that cannot be converted to 4326) */
    | "not_editable_geom"
    /** The vertices exceed EDIT_GEOM_MAX_VERTICES (413; detail.vertices) */
    | "too_many_vertices"

/**
 * Cell value. null is SQL NULL. bigint / numeric / dates and times are strings, integer / float are a number or a string, boolean is a boolean.
 * json / jsonb is the JSON value itself (object, array, string, ...; the server does JSON.stringify).
 */
export type CellValue = unknown

/** UPDATE. old is the value of the same columns as set at load time (WHERE <key> AND <column> IS NOT DISTINCT FROM <old>) */
export interface RowUpdate {
    /** Key of the row (the string of keys of GET /tables/:uid/rows as is) */
    key: string
    set: Record<string, CellValue>
    old: Record<string, CellValue>
}

/** INSERT. Columns that are not written are omitted (default values). */
export interface RowInsert {
    values: Record<string, CellValue>
}

/** DELETE. Decided by the key alone (a conflict if the row does not exist). */
export interface RowDelete {
    key: string
}

/** Body of POST /tables/:uid/rows. Applied in one transaction in the order delete -> update -> insert. */
export interface RowChanges {
    inserts?: RowInsert[]
    updates?: RowUpdate[]
    deletes?: RowDelete[]
}

/** Response of POST /tables/:uid/rows (200) */
export interface RowChangesResult {
    inserted: number
    updated: number
    deleted: number
    /** Keys of the added rows (in the order of inserts; same shape as keys) */
    inserted_keys: string[]
}

/** Body of POST /tables/:uid/rows/:key/revert. to is the version to go back to; base is the newest version seen on the screen (TableRowVersions.latest_kz_id). */
export interface RowRevertRequest {
    to: string
    base: string
}

/** Response of POST /tables/:uid/rows/:key/revert */
export interface RowRevertResult {
    /** The version that was added */
    kz_id: string
    kz_created_at: string
    kz_uid: string
    /** The version it went back to (to of the body) */
    reverted_from_kz_id: string
}

/**
 * Targets that cannot be reverted to (detail.code of 400 invalid_revert): not in the history, a version of another entity, a deletion version, or the current newest version itself
 */
export const ROW_REVERT_INVALID_CODES = ["not_found", "other_entity", "deleted_version", "latest"] as const
export type RowRevertInvalidCode = (typeof ROW_REVERT_INVALID_CODES)[number]

/** detail of a revert failure. invalid_revert gives code; conflict (the newest version is not base) gives the current newest version. */
export type RowRevertErrorDetail = { code: RowRevertInvalidCode } | { latest_kz_id: string | null }

/** A conflicting row (detail.conflicts of 409 conflict). Those where the number of updated rows was 0. */
export interface RowConflict {
    op: "update" | "delete"
    /** Position in updates / deletes */
    index: number
    key: string
    /** The current row (the state before saving; null if the effective role cannot read it or it is gone) */
    current: TableRowDetail | null
}

/** detail when a statement fails (constraint violation etc.) */
export interface RowChangeFailure {
    op: "insert" | "update" | "delete"
    index: number
    /** SQLSTATE */
    code: string | null
    constraint: string | null
    column: string | null
}

export type RowChangesErrorReason =
    | RowsErrorReason
    /** A VIEW / MVIEW / foreign table, or a table without a PK (ctid, OFFSET) */
    | "not_writable"
    | "invalid_body"
    | "too_many_changes"
    /** A view-only type or a geometry column */
    | "not_editable_column"
    /** The value cannot be interpreted as the column type (class 22), writing to a generated column, etc. */
    | "invalid_value"
    /** A row matched 0 rows (detail.conflicts) */
    | "conflict"
    /** Constraint violation (class 23; detail has the constraint name and column) */
    | "constraint_violation"
    /** The row lock could not be taken within lock_timeout, or a deadlock */
    | "locked"
    /** The target of a revert is invalid (detail.code is RowRevertInvalidCode) */
    | "invalid_revert"

// ---- GET /tables/:uid/sample (guess, SRID candidates and map for the screen that adds geometry later) ----

/** Maximum number of sample rows */
export const TABLE_SAMPLE_ROWS = 1000

/**
 * The first rows of the table (only columns the effective role can read). All values are strings: geometry is WKT (the centroid if there are many points), bytea is hex,
 * and the rest is the PG text form. They are loaded into the browser's DuckDB and use the same guess and map as the import preview.
 */
export interface TableSample {
    columns: { name: string, type: string, geometry: { geom_type: string, srid: number } | null }[]
    /** Rows (in the order of columns). The name avoids clashing with rows of ResponseJson. */
    values: (string | null)[][]
}
