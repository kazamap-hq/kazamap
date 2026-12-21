import _ from "ansuko"
import pg from "pg"
import { Query, Rows, pgClient } from "kazamap-shared/helpers/db"
import {
    EDIT_GEOM_MAX_VERTICES,
    EDIT_GEOM_PRECISION,
    EDITABLE_GEOM_TYPES,
    GeomEditBlocker,
    ROWS_BLOCK_MAX, ROWS_BLOCK_SIZE, ROWS_CELL_MAX_CHARS, ROWS_SAMPLE_SIZE, cellEditKind,
    RowGeomErrorReason,
    TableRowDetail,
    TableRowGeom,
    TableRowRank,
    ROWS_DISTINCT_MAX,
    ROWS_FILTER_OPS,
    ROWS_FILTER_SQL,
    ROWS_IN_VALUES_MAX,
    ROWS_LIST_OPS,
    ROWS_TEXT_OPS,
    ROWS_UNARY_OPS,
    RowsBlock,
    RowsDistinct,
    RowsListSql,
    RowsErrorReason,
    RowsFilter,
    RowsKeyKind,
    RowsQuery,
    RowsSortDir,
    TableColumn,
    TableGeomColumn,
    TableType,
    UNSORTABLE_TYPE_PREFIXES,
} from "kazamap-shared/types/tables"
import { IMPORT_COLUMNS } from "kazamap-shared/types/import"
import { GetTransactionConfig } from "./db_guard"

// Reads grid rows.
//
// SECURITY (identifiers): this SQL embeds the user's table and column names.
// - No identifiers are taken from the client. Schema and table names come from tables_info; column names only from tables_info
//   columns the effective role can SELECT (RowsMeta.readable_columns). Column names the client gives (sort / filter) are only
//   matched against that list; the SQL gets the list's strings.
// - Every embedded identifier goes through ident() / col() (pg.escapeIdentifier: the same rules as PG's quote_ident /
//   format('%I'), always double-quoted with inner " doubled). Only system columns (ctid / tableoid) and PostGIS function names
//   are fixed strings.
// - Values (filter values, boundary keys, LIMIT / OFFSET) are all bind parameters, typed by PostgreSQL from the column types
//   (no type names in SQL). Boundary keys are sent back as the text form PostgreSQL returned, so timestamp microseconds and
//   numeric digits are not lost through JS numbers or Dates.
// - Filter operators are only those listed in ROWS_FILTER_OPS; SQL fragments are chosen from the fixed strings of ROWS_FILTER_SQL (shared).
// - SQL reading user tables uses no kazamap templates ($T{ etc.), so Query runs with expandSchema: false (identifiers containing
//   $T{ etc. are not rewritten).
//
// SECURITY (whose privileges): the caller (service/tables.ts) runs this on a client that has done BEGIN -> SET TRANSACTION READ ONLY
// -> GuardTransaction -> set_config('role', effective role, true) (= SET LOCAL ROLE). PostgreSQL makes the final decision on
// privileges and RLS; the API-side column filtering only keeps the whole query from failing on a column without privileges.
// When changing: never put a client string into SQL except as a bind parameter.

/** Table info returned by the service's ROWS_META_SQL (tables_info plus the current catalog). */
export interface RowsMeta {
    uid: string
    table_type: TableType
    table_schema: string
    table_name: string
    columns: TableColumn[] | null
    primary_columns: string[] | null
    geom_columns: TableGeomColumn[] | null
    properties: Record<string, unknown> | null
    /** Structurally writable (table / partitioned with primary_columns). */
    is_writable: boolean
    /** Structure hash as of the scan (recorded by saved layers). */
    structure_hash?: string | null
    /** oid as of the scan (tables_info.table_oid). Used to check it is the same table after moving to the strict mode login connection. */
    table_oid?: string | null
    /** The table exists in pg_class and its name matches tables_info. */
    name_matches: boolean
    /** The effective role has table-level SELECT (needed to read ctid). */
    table_select: boolean
    /** Columns the effective role can SELECT (current catalog). */
    readable_columns: string[] | null
    relfilenode: string | null
    reltuples: number | null
    /** Schema where PostGIS is installed (null if none). */
    postgis_schema: string | null
    /**
     * For an append _live, its paired base. The key becomes kz_uid, and direct edits INSERT versions into the base.
     * name_matches: the base exists in pg_class and its name matches tables_info.
     */
    append_base?: { uid: string, table_schema: string, table_name: string, table_oid?: string | null, name_matches: boolean } | null
}

/** Request error (400 etc.). PostgreSQL errors are also mapped to this. */
export class RowsRequestError extends Error {
    constructor(public reason: RowsErrorReason, public statusCode = 400) {
        super(reason)
    }
}

/** Quotes an identifier (pg.escapeIdentifier). */
export const ident = (name: string) => pg.escapeIdentifier(name)

// FROM alias. Every column is referenced qualified as t."col".
// A bare name in ORDER BY matches SELECT output names first, so unqualified names could be confused with output columns
// (such as the boundary key's "id"::text).
export const TABLE_ALIAS = "t"
/** A column qualified with TABLE_ALIAS and quoted. */
export const col = (name: string) => `${TABLE_ALIAS}.${ident(name)}`

// Maximum filters per request and maximum length of values and boundary keys (huge input must not bloat the SQL).
const MAX_FILTERS = 20
const MAX_VALUE_LENGTH = 1000

// Types that cannot be compared as text (geometry text is EWKB hex; bytea can be huge).
const NO_TEXT_TYPE_PREFIXES = ["geometry", "geography", "bytea"]

const isSortableType = (type: string) => !UNSORTABLE_TYPE_PREFIXES.some(p => type.startsWith(p))

/** Collects bind parameters and returns $n. */
export class Params {
    values: unknown[] = []
    add(v: unknown) {
        this.values.push(v)
        return `$${this.values.length}`
    }
}

const parseJson = (s: unknown, reason: RowsErrorReason): unknown => {
    if (_.isNil(s) || s === "") { return undefined }
    if (typeof s !== "string") { throw new RowsRequestError(reason) }
    try {
        return JSON.parse(s)
    } catch {
        throw new RowsRequestError(reason)
    }
}

/** Boundary key: (string | null)[] with one entry per key column. */
const parseCursor = (s: unknown, length: number): (string | null)[] | undefined => {
    const v = parseJson(s, "invalid_cursor")
    if (v === undefined) { return undefined }
    if (!Array.isArray(v) || v.length !== length
        || !v.every(x => x === null || (typeof x === "string" && x.length <= MAX_VALUE_LENGTH))) {
        throw new RowsRequestError("invalid_cursor")
    }
    return v
}

/** Query plan built from the request: columns, keys, sort and filters. */
export interface Plan {
    /** Columns to SELECT (in tables_info column order, only those readable by the effective role). */
    columns: TableColumn[]
    keyKind: RowsKeyKind
    /** Key expressions (quoted, or system columns). */
    keyExprs: string[]
    /** Key column names (tables_info values; empty for system columns). */
    keyColumns: string[]
    /** Column names used in filters (tables_info values). */
    filterColumns: string[]
    /** Sort column (quoted), or null. */
    sortExpr: string | null
    dir: RowsSortDir
    /** Filter part of WHERE (empty if none). */
    filterSql: string[]
}

/**
 * Key selection: PK -> NOT NULL UNIQUE (= the scan's primary_columns) -> ctid. Views: key_columns -> OFFSET.
 * An append _live uses kz_uid (UNIQUE; ctid changes on every REFRESH, so it cannot key edits or the map).
 */
const decideKey = (meta: RowsMeta, readable: Set<string>, known: Set<string>): { kind: RowsKeyKind, exprs: string[], columns: string[] } => {
    const usable = (cols: unknown): cols is string[] =>
        Array.isArray(cols) && cols.length > 0 && cols.every(c => typeof c === "string" && known.has(c) && readable.has(c))

    if (meta.append_base && usable([IMPORT_COLUMNS.uid])) {
        return { kind: "primary", exprs: [col(IMPORT_COLUMNS.uid)], columns: [IMPORT_COLUMNS.uid] }
    }
    if (meta.table_type === "view") {
        const keyColumns = meta.properties?.key_columns
        return usable(keyColumns) ? { kind: "primary", exprs: keyColumns.map(col), columns: keyColumns } : { kind: "offset", exprs: [], columns: [] }
    }
    if (usable(meta.primary_columns)) {
        return { kind: "primary", exprs: meta.primary_columns.map(col), columns: meta.primary_columns }
    }
    // ctid cannot be read without table-level SELECT (column grants alone give permission denied).
    // A foreign table's ctid is meaningless, so it is not used.
    if (meta.table_select && ["table", "partitioned", "mview"].includes(meta.table_type)) {
        // A partitioned parent's ctid is per leaf, so it is paired with tableoid to be unique.
        return { kind: "ctid", exprs: (meta.table_type === "partitioned" ? ["tableoid", "ctid"] : ["ctid"]).map(c => `${TABLE_ALIAS}.${c}`), columns: [] }
    }
    return { kind: "offset", exprs: [], columns: [] }
}

/** Query string as received (types are not trusted). */
type RawRowsQuery = Partial<Record<keyof RowsQuery, unknown>>

/**
 * Decides sort, filters and keys.
 * SECURITY (identifiers): client column names are matched against readable columns; only the list's strings go into SQL.
 */
export const BuildRowsPlan = (meta: RowsMeta, query: RawRowsQuery, params: Params): Plan => {
    const readable = new Set(meta.readable_columns ?? [])
    const known = new Set((meta.columns ?? []).map(c => c.name))
    const columns = (meta.columns ?? []).filter(c => readable.has(c.name))
    const byName = new Map(columns.map(c => [c.name, c]))
    const key = decideKey(meta, readable, known)

    // Sort: only SELECTable columns. Types that cannot be sorted are rejected.
    let sortExpr: string | null = null
    if (!_.isNil(query.sort) && query.sort !== "") {
        const sortCol = typeof query.sort === "string" ? byName.get(query.sort) : undefined
        if (!sortCol) { throw new RowsRequestError("invalid_column") }
        if (!isSortableType(sortCol.type)) { throw new RowsRequestError("invalid_sort") }
        sortExpr = col(sortCol.name)
    }
    const rawDir: unknown = query.dir
    const dir = _.isNil(rawDir) || rawDir === "" ? "asc" : rawDir
    if (!(["asc", "desc"] as unknown[]).includes(dir)) { throw new RowsRequestError("invalid_sort") }

    // Filters: AND only.
    const rawFilters = parseJson(query.filter, "invalid_filter") ?? []
    if (!Array.isArray(rawFilters) || rawFilters.length > MAX_FILTERS) { throw new RowsRequestError("invalid_filter") }
    const filterColumns: string[] = []
    const filterSql = rawFilters.map((f: Partial<RowsFilter>) => {
        if (!_.isObject(f)) { throw new RowsRequestError("invalid_filter") }
        const target = typeof f.column === "string" ? byName.get(f.column) : undefined
        if (!target) { throw new RowsRequestError("invalid_column") }
        if (!(ROWS_FILTER_OPS as readonly unknown[]).includes(f.op)) { throw new RowsRequestError("invalid_filter") }
        const op = f.op!
        const c = col(target.name)
        filterColumns.push(target.name)
        if (ROWS_UNARY_OPS.includes(op)) {
            return ROWS_FILTER_SQL[op](c, "")
        }
        if (ROWS_TEXT_OPS.includes(op)
            ? NO_TEXT_TYPE_PREFIXES.some(p => target.type.startsWith(p))
            : !isSortableType(target.type)) {
            throw new RowsRequestError("invalid_filter")
        }
        if (ROWS_LIST_OPS.includes(op)) {
            // Pick from a value list (in, not_in). null means blank. Values are passed as one text[] bind parameter.
            const values: unknown = f.values
            if (!Array.isArray(values) || values.length > ROWS_IN_VALUES_MAX
                || !values.every(v => v === null || (typeof v === "string" && v.length <= MAX_VALUE_LENGTH))) {
                throw new RowsRequestError("invalid_filter")
            }
            const texts = (values as (string | null)[]).filter((v): v is string => v !== null)
            return RowsListSql(op, c, texts.length ? `${params.add(_.uniq(texts))}::pg_catalog.text[]` : null, values.includes(null))
        }
        if (typeof f.value !== "string" || f.value.length > MAX_VALUE_LENGTH) { throw new RowsRequestError("invalid_filter") }
        return ROWS_FILTER_SQL[op](c, params.add(f.value))
    })

    return { columns, keyKind: key.kind, keyExprs: key.exprs, keyColumns: key.columns, filterColumns, sortExpr, dir: dir as RowsSortDir, filterSql }
}

/**
 * Condition for rows "after" the boundary key. dir is the actual read direction (already reversed for before).
 * NULL placement follows PG's defaults (asc NULLS LAST, desc NULLS FIRST); reversing swaps them, so it stays consistent.
 * Key columns are NOT NULL (PK, NOT NULL UNIQUE, ctid), so row value comparison works directly.
 */
const keysetSql = (plan: Plan, dir: RowsSortDir, cursor: (string | null)[], params: Params): string => {
    const cmp = dir === "asc" ? ">" : "<"
    const keyValues = plan.sortExpr ? cursor.slice(1) : cursor
    if (keyValues.some(v => v === null)) { throw new RowsRequestError("invalid_cursor") }
    const keyCmp = `(${plan.keyExprs.join(", ")}) ${cmp} (${keyValues.map(v => params.add(v)).join(", ")})`
    if (!plan.sortExpr) { return keyCmp }

    const s = plan.sortExpr
    const v = cursor[0]
    if (v === null) {
        // After it among NULLs. With desc (NULLS FIRST), every non-NULL row is after.
        return dir === "asc" ? `(${s} IS NULL AND ${keyCmp})` : `((${s} IS NULL AND ${keyCmp}) OR ${s} IS NOT NULL)`
    }
    const p = params.add(v)
    // With asc (NULLS LAST), every NULL row is after.
    return `(${s} ${cmp} ${p} OR (${s} = ${p} AND ${keyCmp})${dir === "asc" ? ` OR ${s} IS NULL` : ""})`
}

// Date and time types are returned as PG text. node-pg turns date into a local-midnight Date (which looks shifted in JSON),
// and Date drops timestamp microseconds.
const TEXT_TYPE_PREFIXES = ["timestamp", "date", "time", "interval"]

// node-pg turns real / double precision into numbers, so NaN and +-Infinity become null in JSON and edits using the read value (old)
// would always conflict. to_json keeps finite values as numbers and turns others into "NaN" / "Infinity" / "-Infinity" strings
// (the web UI's fromDraft and the API's toParam accept strings).
const FLOAT_TYPES = ["real", "double precision"]

// Types that are short or already summarized (never truncated). Others (strings, json, arrays, xml, raster, user-defined types etc.)
// return only their head in a grid block when the text form exceeds ROWS_CELL_MAX_CHARS.
// Matched against the whole type name (format_type): a prefix match would treat arrays such as integer[] / uuid[], datemultirange,
// and user-defined types starting with the same word as short and return them in full.
const SHORT_TYPE = /^(smallint|integer|bigint|numeric(\(\d+(,\d+)?\))?|real|double precision|boolean|date|time(stamp)?(\(\d\))?( with(out)? time zone)?|interval( [a-z ]+)?(\(\d\))?|oid|money|uuid|inet|cidr|macaddr8?)$/

/**
 * Expression truncating long values. When truncated: { __kazamap_truncated: head, length: total characters }; otherwise the usual
 * value as json. (Strings become JSON strings via to_json, which node-pg reads back as the same string. char(n) stays as the column,
 * since ::text drops trailing spaces.)
 */
const truncatedExpr = (c: string, type: string): string => {
    const text = `${c}::text`
    const whole = type.endsWith("]") ? wholeArray(c, type.replace(/(\[\])+$/, ""))
        : /^jsonb?$/.test(type) || cellEditKind(type) === "text" ? c : text
    // Characters <= bytes, so values within the byte limit are not truncated (for text this check reads only the size,
    // without detoasting).
    return `CASE WHEN ${c} IS NULL THEN NULL
        WHEN pg_catalog.octet_length(${text}) <= ${ROWS_CELL_MAX_CHARS} THEN pg_catalog.to_json(${whole})
        WHEN pg_catalog.length(${text}) > ${ROWS_CELL_MAX_CHARS}
            THEN pg_catalog.json_build_object('__kazamap_truncated', pg_catalog.left(${text}, ${ROWS_CELL_MAX_CHARS}), 'length', pg_catalog.length(${text}))
        ELSE pg_catalog.to_json(${whole}) END`
}

/**
 * Gives untruncated array values the same shape as the non-truncating path (SelectExpr without truncate).
 * Date / time arrays stay strings (`{...}`), numeric arrays become string arrays (as node-pg does; to_json would give numbers
 * and lose digits), others are to_json arrays.
 */
const wholeArray = (c: string, element: string): string =>
    TEXT_TYPE_PREFIXES.some(p => element.startsWith(p)) ? `${c}::text`
        : element.startsWith("numeric") ? `${c}::text[]`
            : c

/**
 * A SELECT column. geometry / geography are summarized, bytea becomes its byte count, dates and times become text.
 * truncate is for a grid block (FetchRowsBlock): long values are truncated (FetchRowByKey for one row does not truncate).
 */
export const SelectExpr = (column: TableColumn, meta: RowsMeta, { truncate = false }: { truncate?: boolean } = {}): string => {
    const c = col(column.name)
    const isGeom = meta.postgis_schema && (meta.geom_columns ?? []).some(g => g.name === column.name)
    const isGeography = meta.postgis_schema && column.type.startsWith("geography")
    if (isGeom || isGeography) {
        // geography is not in geom_columns (the scan only covers geometry), but hex would be large, so it is summarized like geometry.
        const fn = (name: string) => `${ident(meta.postgis_schema!)}.${name}`
        const g = isGeom ? c : `${c}::${fn("geometry")}`
        return `CASE WHEN ${c} IS NULL THEN NULL ELSE pg_catalog.json_build_object(
            'type', ${fn("geometrytype")}(${g}), 'points', ${fn("st_npoints")}(${g}), 'srid', ${fn("st_srid")}(${g})) END`
    }
    if (truncate && column.type !== "bytea" && !SHORT_TYPE.test(column.type)) {
        return truncatedExpr(c, column.type)
    }
    if (column.type === "bytea") {
        return `CASE WHEN ${c} IS NULL THEN NULL ELSE pg_catalog.json_build_object('bytes', pg_catalog.octet_length(${c})) END`
    }
    if (TEXT_TYPE_PREFIXES.some(p => column.type.startsWith(p))) {
        return `${c}::text`
    }
    if (FLOAT_TYPES.includes(column.type)) {
        return `pg_catalog.to_json(${c})`
    }
    return c
}

/** FROM clause for the table: quoted schema.table with TABLE_ALIAS. */
export const FromSql = (meta: RowsMeta) => `${ident(meta.table_schema)}.${ident(meta.table_name)} AS ${TABLE_ALIAS}`

/**
 * Tries a single-value SQL with a short statement_timeout (count_statement_timeout). undefined on failure.
 * Wrapped in a SAVEPOINT and always undone with ROLLBACK TO (which also restores the SET LOCAL statement_timeout).
 * Callers treat failure as "fall back to the estimate" or "could not count" (non-timeout failures would also hit the main query).
 */
export const TryWithCountTimeout = async (client: pgClient, sql: string, values: unknown[], label: string, searchPath?: string): Promise<unknown> => {
    const timeout = String(GetTransactionConfig("rows").count_statement_timeout ?? "1s")
    await Query({ text: "SAVEPOINT kazamap_rows_count" }, client)
    try {
        await Rows("SELECT pg_catalog.set_config('statement_timeout', $1, true)", [timeout], client)
        // search_path is changed for this statement only (restored by the savepoint rollback). sql must qualify everything with schemas.
        if (searchPath) { await Rows("SELECT pg_catalog.set_config('search_path', $1, true)", [searchPath], client) }
        const rows = await Query<unknown[]>({ text: sql, values, rowMode: "array", expandSchema: false }, client) as unknown[][] | null
        return rows?.[0]?.[0]
    } catch (e) {
        console.debug("[TABLE_ROWS]", `${label} failed`, (e as Error)?.message)
        return undefined
    } finally {
        await Query({ text: "ROLLBACK TO SAVEPOINT kazamap_rows_count" }, client)
        await Query({ text: "RELEASE SAVEPOINT kazamap_rows_count" }, client)
    }
}

/** Counts total. Falls back to reltuples (an estimate) if count(*) does not finish in time. */
const countRows = async (client: pgClient, meta: RowsMeta, plan: Plan, filterValues: unknown[]): Promise<{ total: number | null, estimated: boolean }> => {
    const where = plan.filterSql.length ? `WHERE ${plan.filterSql.join(" AND ")}` : ""
    const counted = await TryWithCountTimeout(client, `SELECT count(*) FROM ${FromSql(meta)} ${where}`, filterValues, `count ${meta.uid}`)
    return counted === undefined
        ? { total: meta.reltuples, estimated: true }
        : { total: _.toNumber(counted) ?? 0, estimated: false }
}

/**
 * Reads one block (100 rows). client must be in BEGIN with the guard and the effective role switch done.
 * - With after / before: keyset pagination (before reads backwards, then reverses).
 * - With neither: OFFSET (block x 100), for jumping far with the scrollbar.
 * - sample = "1" is the sample table of the data section: only ROWS_SAMPLE_SIZE rows, cut by sample_statement_timeout (default 3 s).
 */
export const FetchRowsBlock = async (client: pgClient, meta: RowsMeta, query: RawRowsQuery): Promise<RowsBlock> => {
    const block = _.isNil(query.block) || query.block === "" ? 0 : Number(query.block)
    if (!Number.isInteger(block) || block < 0 || block > ROWS_BLOCK_MAX) { throw new RowsRequestError("invalid_cursor") }

    const params = new Params()
    const plan = BuildRowsPlan(meta, query, params)
    // Only filter values have been added so far ($1..$k). count uses only these.
    const filterValues = [...params.values]

    const keyLength = plan.keyExprs.length + (plan.sortExpr ? 1 : 0)
    const after = parseCursor(query.after, keyLength)
    const before = after ? undefined : parseCursor(query.before, keyLength)
    if ((after || before) && plan.keyKind === "offset") { throw new RowsRequestError("invalid_cursor") }

    // Actual read direction. before reads 100 rows backwards and reverses them.
    const flip = (d: RowsSortDir): RowsSortDir => d === "asc" ? "desc" : "asc"
    const readDir = before ? flip(plan.dir) : plan.dir
    const where = [...plan.filterSql]
    const cursor = after ?? before
    if (cursor) { where.push(keysetSql(plan, readDir, cursor, params)) }

    const orderExprs = [...(plan.sortExpr ? [plan.sortExpr] : []), ...plan.keyExprs]
    // Boundary keys are returned in PG text form.
    const keyOut = orderExprs.map(e => `(${e})::text`)
    // Row key (same expression as __kazamap_key in map tiles, to match grid rows with features). Omitted without a key.
    const rowKey = KeyJsonExpr(plan)
    const select = [...plan.columns.map(c => SelectExpr(c, meta, { truncate: true })), ...(rowKey ? [rowKey] : []), ...keyOut]
    const sample = query.sample === "1"
    const sql = [
        `SELECT ${select.length ? select.join(", ") : "NULL"}`,
        `FROM ${FromSql(meta)}`,
        where.length ? `WHERE ${where.join(" AND ")}` : "",
        orderExprs.length ? `ORDER BY ${orderExprs.map(e => `${e} ${readDir.toUpperCase()}`).join(", ")}` : "",
        `LIMIT ${params.add(sample ? ROWS_SAMPLE_SIZE : ROWS_BLOCK_SIZE)}`,
        cursor || block === 0 ? "" : `OFFSET ${params.add(block * ROWS_BLOCK_SIZE)}`,
    ].join("\n")

    const counted = query.total === "1"
        ? await countRows(client, meta, plan, filterValues)
        : undefined

    // Samples are cut short (like SET LOCAL; the transaction rolls back after reading, so it is not reset afterwards).
    if (sample) {
        await Rows("SELECT pg_catalog.set_config('statement_timeout', $1, true)", [String(GetTransactionConfig("rows").sample_statement_timeout ?? "3s")], client)
    }
    const rows = (await Query<unknown[]>({ text: sql, values: params.values, rowMode: "array", expandSchema: false }, client) ?? []) as unknown[][]
    if (before) { rows.reverse() }

    const n = plan.columns.length
    const keyOf = (r: unknown[] | undefined) => r ? r.slice(select.length - keyOut.length) as (string | null)[] : null
    return {
        block,
        columns: plan.columns.map(c => c.name),
        data: rows.map(r => r.slice(0, n)),
        keys: rowKey ? rows.map(r => r[n] as string) : null,
        key_kind: plan.keyKind,
        first_key: keyOut.length ? keyOf(_.first(rows)) : null,
        last_key: keyOut.length ? keyOf(_.last(rows)) : null,
        ...(counted ? { total: counted.total, total_estimated: counted.estimated } : {}),
        generation: meta.table_type === "mview" ? meta.relfilenode : null,
    }
}

/**
 * Expression turning a row key into one string: a JSON array of each key column's text form (json_build_array(...)::text,
 * TABLE_LAYER_KEY_PROPERTY). Map tile properties, keys in GET /rows and :pk in /rows/:pk use the same expression, so they match
 * as strings. null without a key.
 */
export const KeyJsonExpr = (plan: Plan): string | null =>
    plan.keyExprs.length ? `pg_catalog.json_build_array(${plan.keyExprs.map(e => `(${e})::text`).join(", ")})::text` : null

/**
 * Row key (:pk), the same shape as TABLE_LAYER_KEY_PROPERTY: a JSON array of each key column's text form (one per key column).
 * SECURITY (row keys): every value is a bind parameter, typed by PostgreSQL from the key column (tid for ctid, oid for tableoid).
 * Key columns are only those the server chose (BuildRowsPlan); the client can only give values.
 */
export const ParseKey = (raw: unknown, plan: Plan): string[] => {
    if (plan.keyKind === "offset") { throw new RowsRequestError("invalid_key") }
    let v: unknown
    try {
        v = typeof raw === "string" ? JSON.parse(raw) : undefined
    } catch {
        throw new RowsRequestError("invalid_key")
    }
    if (!Array.isArray(v) || v.length !== plan.keyExprs.length
        || !v.every(x => typeof x === "string" && x.length <= MAX_VALUE_LENGTH)) {
        throw new RowsRequestError("invalid_key")
    }
    return v
}

/** WHERE condition matching a row key (values as bind parameters). */
export const KeyEqSql = (plan: Plan, key: string[], params: Params) =>
    `(${plan.keyExprs.join(", ")}) = (${key.map(v => params.add(v)).join(", ")})`

/**
 * GET /tables/:uid/rows/:pk - one row (for the map popup). Same client requirements as FetchRowsBlock. null if missing.
 */
export const FetchRowByKey = async (client: pgClient, meta: RowsMeta, rawKey: unknown): Promise<TableRowDetail | null> => {
    const params = new Params()
    const plan = BuildRowsPlan(meta, {}, params)
    const key = ParseKey(rawKey, plan)
    const sql = [
        // The last column is the row key (same shape as the list and tiles, even if :pk was written differently from PG's text form).
        `SELECT ${[...plan.columns.map(c => SelectExpr(c, meta)), KeyJsonExpr(plan)].join(", ")}`,
        `FROM ${FromSql(meta)}`,
        `WHERE ${KeyEqSql(plan, key, params)}`,
        "LIMIT 1",
    ].join("\n")
    let rows: unknown[][]
    try {
        rows = (await Query<unknown[]>({ text: sql, values: params.values, rowMode: "array", expandSchema: false }, client) ?? []) as unknown[][]
    } catch (e) {
        // There are no filters, so class 22 (value not valid for the type) is an error in the key value.
        if (ToRowsError(e)?.reason === "invalid_filter") { throw new RowsRequestError("invalid_key") }
        throw e
    }
    const row = _.first(rows)
    return row ? { columns: plan.columns.map(c => c.name), row: row.slice(0, plan.columns.length), key: row[plan.columns.length] as string } : null
}

/** Geometry read failure. detail goes into ResponseApiError's detail. */
export class RowGeomError extends Error {
    constructor(public reason: RowGeomErrorReason, public statusCode = 400, public detail?: Record<string, unknown>) {
        super(reason)
    }
}

// geometrytype() values (upper case). M variants are "POINTM" etc., so anything not here is not editable.
const EDITABLE_GEOMETRYTYPES = EDITABLE_GEOM_TYPES.filter(t => t !== "Geometry").map(t => t.toUpperCase())

/**
 * GET /tables/:uid/rows/:pk/geom/:column - the geometry of one row for editing on the map. Same client requirements as
 * FetchRowsBlock (READ ONLY, effective role). null if missing. Non-editable columns or values throw RowGeomError
 * (400 not_editable_geom, 413 too_many_vertices).
 *
 * SECURITY (identifiers, large geometries):
 * - The client's column name is only matched against geom_columns; the SQL gets the tables_info name (ident). PostGIS functions are
 *   qualified with postgis_schema.
 * - Vertex limit, type and SRID are checked first in the same statement (once each in an inner subquery; OFFSET 0 keeps it from
 *   being flattened). If they do not fit, neither GeoJSON nor hash is built (no JSON or EWKB for huge geometries).
 * - Column SRIDs are only those in the type modifier (GeomEditBlocker), so values have the column's SRID and no Z / M. Per value,
 *   the type (for Geometry columns), vertex count and SRID presence in spatial_ref_sys are checked. A failed transform to 4326
 *   (XX000) is not_editable_geom (transform_failed).
 * - hash is pg_catalog.md5(ST_AsEWKB(original value)), the same expression as the save conflict check (table_edit.ts).
 */
export const FetchRowGeom = async (client: pgClient, meta: RowsMeta, rawKey: unknown, rawColumn: string): Promise<TableRowGeom | null> => {
    const geom = (meta.geom_columns ?? []).find(g => g.name === rawColumn)
    const postgis = meta.postgis_schema
    if (!geom || !postgis) { throw new RowGeomError("invalid_column") }
    if (meta.readable_columns && !meta.readable_columns.includes(geom.name)) { throw new RowGeomError("permission_denied", 403) }
    const blocker = GeomEditBlocker(geom)
    if (blocker) { throw new RowGeomError("not_editable_geom", 400, { code: blocker }) }

    const params = new Params()
    const plan = BuildRowsPlan(meta, {}, params)
    const key = ParseKey(rawKey, plan)
    const fn = (name: string) => `${ident(postgis)}.${name}`
    const where = KeyEqSql(plan, key, params)
    const max = params.add(EDIT_GEOM_MAX_VERTICES)
    const types = params.add(EDITABLE_GEOMETRYTYPES)
    // Whether the value is editable (vertex count, type, SRID in spatial_ref_sys). Hash and GeoJSON are built only when it is.
    const ok = `m.vertices <= ${max} AND m.type = ANY(${types}::text[]) AND m.srs_known`
    const sql = `
SELECT m.g IS NULL AS is_null, m.vertices, m.type, m.srs_known,
       CASE WHEN ${ok} THEN pg_catalog.md5(${fn("st_asewkb")}(m.g)) END AS hash,
       CASE WHEN ${ok} THEN ${fn("st_asgeojson")}(${fn("st_transform")}(m.g, 4326), ${params.add(EDIT_GEOM_PRECISION)}::integer)::json END AS geojson
FROM (
    SELECT s.g, ${fn("st_npoints")}(s.g) AS vertices, ${fn("geometrytype")}(s.g) AS type,
           EXISTS (SELECT 1 FROM ${fn("spatial_ref_sys")} r WHERE r.srid = ${fn("st_srid")}(s.g)) AS srs_known
    FROM (SELECT ${col(geom.name)} AS g FROM ${FromSql(meta)} WHERE ${where} LIMIT 1) s
    OFFSET 0
) m`
    let row: { is_null: boolean, vertices: number | null, type: string | null, srs_known: boolean, hash: string | null, geojson: TableRowGeom["geojson"] } | undefined
    try {
        row = _.first((await Query<NonNullable<typeof row>>({ text: sql, values: params.values, expandSchema: false }, client) ?? []) as NonNullable<typeof row>[])
    } catch (e) {
        if (ToRowsError(e)?.reason === "invalid_filter") { throw new RowsRequestError("invalid_key") }
        // PostGIS function failure (coordinates outside the projection's domain, etc.). This statement calls no user code,
        // so XX000 is a geometry conversion failure.
        if ((_.parseJSON((e as Error)?.message ?? "") as { code?: string } | null)?.code === "XX000") {
            throw new RowGeomError("not_editable_geom", 400, { code: "transform_failed" })
        }
        throw e
    }
    if (!row) { return null }
    if (row.is_null) { return { geojson: null, hash: null, vertices: 0 } }
    // Columns of type Geometry are checked per value.
    if (!row.type || !EDITABLE_GEOMETRYTYPES.includes(row.type)) { throw new RowGeomError("not_editable_geom", 400, { code: "unsupported_type" }) }
    if (!row.srs_known) { throw new RowGeomError("not_editable_geom", 400, { code: "unknown_srid" }) }
    if ((row.vertices ?? 0) > EDIT_GEOM_MAX_VERTICES) { throw new RowGeomError("too_many_vertices", 413, { vertices: row.vertices, max: EDIT_GEOM_MAX_VERTICES }) }
    return { geojson: row.geojson, hash: row.hash, vertices: row.vertices ?? 0 }
}

/**
 * GET /tables/:uid/rows/:pk/rank - the row's position (0-based) under the current sort / filter. null if the row is missing.
 * 1. Reads the row's boundary key (sort column -> keys, as text) and whether it matches the filters.
 * 2. count(*) with the reversed keyset condition (= rows before it). Beyond count_statement_timeout, rank is null (timeout).
 */
export const FetchRowRank = async (client: pgClient, meta: RowsMeta, query: RawRowsQuery, rawKey: unknown): Promise<TableRowRank | null> => {
    const params = new Params()
    const plan = BuildRowsPlan(meta, query, params)
    const key = ParseKey(rawKey, plan)
    const filterValues = [...params.values]

    const orderExprs = [...(plan.sortExpr ? [plan.sortExpr] : []), ...plan.keyExprs]
    const matches = plan.filterSql.length ? plan.filterSql.join(" AND ") : "true"
    const targetSql = [
        `SELECT ${[...orderExprs.map(e => `(${e})::text`), `(${matches}) IS TRUE`].join(", ")}`,
        `FROM ${FromSql(meta)}`,
        `WHERE ${KeyEqSql(plan, key, params)}`,
        "LIMIT 1",
    ].join("\n")
    const target = _.first((await Query<unknown[]>({ text: targetSql, values: params.values, rowMode: "array", expandSchema: false }, client) ?? []) as unknown[][])
    if (!target) { return null }
    if (target[orderExprs.length] !== true) { return { rank: null, reason: "filtered_out" } }

    // Before the row = "after" when reading in reverse.
    const countParams = new Params()
    countParams.values = [...filterValues]
    const cursor = target.slice(0, orderExprs.length) as (string | null)[]
    const before = keysetSql(plan, plan.dir === "asc" ? "desc" : "asc", cursor, countParams)
    const countSql = `SELECT count(*) FROM ${FromSql(meta)} WHERE ${[...plan.filterSql, before].join(" AND ")}`
    const counted = await TryWithCountTimeout(client, countSql, countParams.values, `rank ${meta.uid}`)
    return counted === undefined ? { rank: null, reason: "timeout" } : { rank: _.toNumber(counted) ?? 0 }
}

/** distinct query (rows' sort / dir / filter plus the column for the value list and the search text). */
type RawDistinctQuery = RawRowsQuery & { column?: unknown, search?: unknown }

/**
 * GET /tables/:uid/rows/distinct - a column's values and row counts (for the grid's pick-from-list filter, loadDistinctValues in
 * @kazamap/grid). Counts by the column's text value; blanks (NULL, empty string) are merged into value: null. Applies filter;
 * search is a substring match. Up to ROWS_DISTINCT_MAX values, most frequent first.
 * The column is matched against readable columns as for rows' filter; types not turned into text, such as geometry, are rejected
 * (they cannot be compared with in). Cost grows with the row count (GROUP BY); cut by the same statement_timeout as rows
 * (whoever set the column's filter to "pick" accepts that cost).
 */
export const FetchRowsDistinct = async (client: pgClient, meta: RowsMeta, query: RawDistinctQuery): Promise<RowsDistinct> => {
    const params = new Params()
    const plan = BuildRowsPlan(meta, { filter: query.filter }, params)
    const readable = new Set(meta.readable_columns ?? [])
    const target = typeof query.column === "string" && readable.has(query.column)
        ? (meta.columns ?? []).find(c => c.name === query.column)
        : undefined
    if (!target) { throw new RowsRequestError("invalid_column") }
    if (NO_TEXT_TYPE_PREFIXES.some(p => target.type.startsWith(p))) { throw new RowsRequestError("invalid_filter") }
    const c = col(target.name)
    const where = [...plan.filterSql]
    if (!_.isNil(query.search) && query.search !== "") {
        if (typeof query.search !== "string" || query.search.length > MAX_VALUE_LENGTH) { throw new RowsRequestError("invalid_filter") }
        where.push(ROWS_FILTER_SQL.contains(c, params.add(query.search)))
    }
    const sql = [
        `SELECT NULLIF(${c}::text, '') AS value, count(*) AS count`,
        `FROM ${FromSql(meta)}`,
        where.length ? `WHERE ${where.join(" AND ")}` : "",
        "GROUP BY 1",
        "ORDER BY 2 DESC, 1",
        `LIMIT ${params.add(ROWS_DISTINCT_MAX + 1)}`,
    ].join("\n")
    const rows = (await Query<unknown[]>({ text: sql, values: params.values, rowMode: "array", expandSchema: false }, client) ?? []) as unknown[][]
    return {
        values: rows.slice(0, ROWS_DISTINCT_MAX).map(([value, count]) => ({ value: value as string | null, count: _.toNumber(count) ?? 0 })),
        truncated: rows.length > ROWS_DISTINCT_MAX,
    }
}

// PostgreSQL error (SQLSTATE) -> response. The shared Query helper throws errors wrapped in a JSON message.
const PG_ERRORS: Record<string, [RowsErrorReason, number]> = {
    "57014": ["statement_timeout", 504],
    "42501": ["permission_denied", 403],
    // Columns or tables changed since the scan
    "42703": ["rescan_required", 409],
    "42P01": ["rescan_required", 409],
    // MVIEW not yet refreshed (WITH NO DATA)
    "55000": ["not_populated", 409],
}

/** Maps an error thrown by Query to RowsRequestError (undefined if it cannot be mapped). */
export const ToRowsError = (e: unknown): RowsRequestError | undefined => {
    if (e instanceof RowsRequestError) { return e }
    const code = (_.parseJSON((e as Error)?.message ?? "") as { code?: string } | null)?.code
    // Class 22 (data exception): a filter value is not valid for the column type ('abc' compared with int, etc.).
    const hit = code ? PG_ERRORS[code] ?? (code.startsWith("22") ? ["invalid_filter", 400] as const : undefined) : undefined
    return hit ? new RowsRequestError(hit[0], hit[1]) : undefined
}
