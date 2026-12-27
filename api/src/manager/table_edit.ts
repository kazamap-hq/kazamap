import _ from "ansuko"
import { AdvisoryLockArgs, Query, pgClient } from "kazamap-shared/helpers/db"
import { IMPORT_COLUMNS, IsReservedImportColumn } from "kazamap-shared/types/import"
import {
    EDIT_GEOM_MAX_VERTICES,
    GeomEditBlocker,
    ROWS_EDIT_MAX_CHANGES,
    RowChangeFailure,
    RowChangesErrorReason,
    RowChangesResult,
    RowConflict,
    RowRevertErrorDetail,
    TableColumn,
    TableGeomColumn,
    cellEditKind,
} from "kazamap-shared/types/tables"
import {
    BuildRowsPlan, FetchRowByKey, FromSql, KeyEqSql, KeyJsonExpr, Params, ParseKey, Plan, RowsMeta, RowsRequestError,
    TABLE_ALIAS, ToRowsError, ident,
} from "./table_rows"

// Saves direct edits from the grid (POST /tables/:uid/rows).
//
// SECURITY (building write SQL):
// - No identifiers are taken from the client. Schema and table names come from tables_info, and column names only from tables_info
//   columns (client column names are only matched against that list; the SQL gets the list's strings). All go through pg.escapeIdentifier.
// - Values (new values, values as read, keys) are all bind parameters, typed by PostgreSQL from the columns (no type names in SQL).
//   The only exception is json / jsonb comparison: json has no =, so both sides are cast with the fixed string ::jsonb.
// - Key columns are only those the server chose (BuildRowsPlan: PK or NOT NULL UNIQUE). ctid / OFFSET / views / MVIEWs / foreign
//   tables are never written.
// - Writable types are those where cellEditKind is not null. Geometry columns only where GeomEditBlocker is null (see geometry writes below).
// - Query runs with expandSchema: false (identifiers containing $T{ etc. are not rewritten).
//
// SECURITY (conflict detection):
// - UPDATE: WHERE <key> AND <each set column> IS NOT DISTINCT FROM <value as read>. 0 rows means a conflict.
// - DELETE: WHERE <key> only. 0 rows (already gone) means a conflict.
// - Even with conflicts, every statement runs to collect them all; then it rolls back to the SAVEPOINT (the state before the save),
//   reads the current rows with the effective role and returns them. The caller rolls back the whole transaction.
// - PostgreSQL makes the final decision on privileges, RLS and constraints (the failing statement's position, SQLSTATE,
//   constraint name and column are returned).
//
// SECURITY (editing an append table's _live):
// - _live (an MVIEW) cannot be written, so versions are INSERTed into its paired base table (looked up by the service's
//   ROWS_META_SQL through tables_info live_uid, name matched against pg_class). No UPDATE / DELETE (immutable log).
//   The key is kz_uid (BuildRowsPlan, UNIQUE (kz_uid)).
//   - Update: reads the entity's latest version in the base (the newest kz_created_at per kz_uid, indexed on (kz_uid, kz_created_at))
//     and INSERT ... SELECTs a version with only the set columns changed. 0 rows -> conflict if the latest is deleted or differs
//     from the values as read.
//   - Delete: INSERT ... SELECTs the latest version's values with kz_deleted_at set. 0 rows -> conflict if already deleted.
//   - Insert: a new entity (kz_uid / kz_id come from the table's default expressions).
//   - The version's writer (kz_created_user_uid) is the kazamap user, passed as a bind parameter.
// - After writing, _live is refreshed in the same transaction with REFRESH MATERIALIZED VIEW CONCURRENTLY (effective role; needs
//   owner / MAINTAIN). The "current row" of a conflict is read from _live before the save (stale if the base was written externally).
// - Written columns are _live columns (tables_info) not starting with kz_. Everything else is copied from the latest version, including
//   columns the base has gained since the scan (AppendCopiedColumns), so that a new version never loses a value silently.
//
// SECURITY (geometry writes):
// - Values are GeoJSON geometry objects (EPSG:4326). The server checks the shape (type, nesting, 2-D numbers within lon +-180 /
//   lat +-90, vertices <= EDIT_GEOM_MAX_VERTICES), then passes it as a JSON string bind parameter. The SQL is
//   <postgis>.st_transform(<postgis>.st_setsrid(<postgis>.st_geomfromgeojson($n::text), 4326), $m::integer), wrapped in st_multi
//   for Multi* column types. The SRID and Multi* come from tables_info geom_columns, never from the client.
// - Conflicts are detected with pg_catalog.md5(<postgis>.st_asewkb(t.col)) IS NOT DISTINCT FROM $p::text (old is the hash from
//   GET .../geom/:column; values change in the EPSG:4326 round trip, so they are not compared directly).
// - Before writing, the geometries are checked with st_isvalid in one statement (a VALUES list) as the effective role. Invalid ->
//   400 invalid_value with detail.code = "invalid_geometry" and message from st_isvalidreason. The same applies when
//   st_geomfromgeojson / st_transform fails (XX000, class 22); then it rolls back to a savepoint and runs them one by one to find
//   which geometry. Other failures (privileges, statement_timeout, etc.) are not blamed on the geometry and are mapped as for rows.
//   Geometries are never silently fixed with st_makevalid.
// When changing: never embed an identifier or type name from the request; keep every value a bind parameter.

/** Save failure (400 / 403 / 409 etc.). detail goes into ResponseApiError's detail. */
export class RowChangesError extends Error {
    constructor(
        public reason: RowChangesErrorReason,
        public statusCode = 400,
        public detail?: { conflicts: RowConflict[] } | RowChangeFailure | RowRevertErrorDetail,
        public pgMessage?: string,
    ) {
        super(reason)
    }
}

/** Writable table_type values (views / MVIEWs / foreign tables are read-only). */
const WRITABLE_TABLE_TYPES = ["table", "partitioned"]

// Maximum length of one value. Larger than the row read limit, since long text and json are also edited in a dialog.
const MAX_EDIT_VALUE_LENGTH = 1_000_000

const isRecord = (v: unknown): v is Record<string, unknown> => _.isObject(v) && !Array.isArray(v)

/** Geometry info of a column (undefined if not a geometry column). */
const geomOf = (meta: RowsMeta, column: TableColumn): TableGeomColumn | undefined => (meta.geom_columns ?? []).find(g => g.name === column.name)

/** Writable columns (from tables_info columns, excluding read-only types and geometry columns that cannot be edited). */
const writableColumns = (meta: RowsMeta): Map<string, TableColumn> => {
    // kz_ columns of an append _live (version, entity IDs, times) are written by kazamap.
    const reserved = (name: string) => !!meta.append_base && IsReservedImportColumn(name)
    const editable = (c: TableColumn) => {
        const geom = geomOf(meta, c)
        return geom ? !!meta.postgis_schema && GeomEditBlocker(geom) === null : cellEditKind(c.type) !== null
    }
    return new Map((meta.columns ?? []).filter(c => !reserved(c.name) && editable(c)).map(c => [c.name, c]))
}

// GeoJSON geometry type -> coordinate nesting depth (Point is [x, y], LineString is [[x, y], ...]).
const GEOJSON_DEPTH: Record<string, number> = { Point: 0, LineString: 1, MultiPoint: 1, Polygon: 2, MultiLineString: 2, MultiPolygon: 3 }

/**
 * Counts coordinates (null if the shape does not fit). Positions must be 2-D finite numbers within EPSG:4326 (lon +-180, lat +-90).
 * Z / M columns are not edited, and longitudes beyond the 180 degree meridian are rejected (the web UI rejects them first too).
 */
const countPositions = (c: unknown, depth: number): number | null => {
    if (!Array.isArray(c)) { return null }
    if (depth === 0) {
        const [x, y] = c as unknown[]
        return c.length === 2 && typeof x === "number" && typeof y === "number" && Math.abs(x) <= 180 && Math.abs(y) <= 90 ? 1 : null
    }
    let n = 0
    for (const x of c) {
        const k = countPositions(x, depth - 1)
        if (k === null) { return null }
        n += k
    }
    return n
}

// Checked geometry -> JSON string. The same geometry passes body validation, the shape check and the write statement,
// so counting and JSON encoding happen once.
const geomParams = new WeakMap<object, string>()

/** Geometry value (GeoJSON geometry) -> bind parameter (JSON string). null is SQL NULL. */
const toGeomParam = (v: unknown): string | null => {
    if (v === null) { return null }
    const cached = _.isObject(v) ? geomParams.get(v) : undefined
    if (cached !== undefined) { return cached }
    if (!isRecord(v) || typeof v.type !== "string" || !(v.type in GEOJSON_DEPTH) || Object.keys(v).some(k => !["type", "coordinates"].includes(k))) {
        throw new RowChangesError("invalid_value")
    }
    const count = countPositions(v.coordinates, GEOJSON_DEPTH[v.type])
    if (count === null || count === 0 || count > EDIT_GEOM_MAX_VERTICES) { throw new RowChangesError("invalid_value") }
    const s = JSON.stringify({ type: v.type, coordinates: v.coordinates })
    if (s.length > MAX_EDIT_VALUE_LENGTH) { throw new RowChangesError("invalid_value") }
    geomParams.set(v, s)
    return s
}

/** Value SQL: for geometry columns, GeoJSON converted to the column's SRID and type; otherwise the bind parameter itself. */
const valueSql = (meta: RowsMeta, column: TableColumn, param: string, params: Params): string => {
    const geom = geomOf(meta, column)
    if (!geom) { return param }
    const fn = (name: string) => `${ident(meta.postgis_schema!)}.${name}`
    const g = `${fn("st_transform")}(${fn("st_setsrid")}(${fn("st_geomfromgeojson")}(${param}::text), 4326), ${params.add(geom.srid)}::integer)`
    return geom.geom_type.startsWith("Multi") ? `${fn("st_multi")}(${g})` : g
}

/** SECURITY (identifiers): matches a client column name against tables_info columns. Only the returned value goes into SQL. */
const resolveColumn = (name: string, meta: RowsMeta, writable: Map<string, TableColumn>): TableColumn => {
    const column = writable.get(name)
    if (column) { return column }
    throw new RowChangesError((meta.columns ?? []).some(c => c.name === name) ? "not_editable_column" : "invalid_column")
}

/** Cell value -> bind parameter. json / jsonb values are stringified. null is SQL NULL. Geometry columns use toGeomParam. */
const toParam = (column: TableColumn, v: unknown, meta?: RowsMeta): string | boolean | null => {
    if (meta && geomOf(meta, column)) { return toGeomParam(v) }
    if (v === null) { return null }
    const kind = cellEditKind(column.type)
    if (kind === "json") {
        const s = JSON.stringify(v)
        if (s === undefined || s.length > MAX_EDIT_VALUE_LENGTH) { throw new RowChangesError("invalid_value") }
        return s
    }
    if (typeof v === "boolean" && kind === "boolean") { return v }
    if (typeof v === "number" && Number.isFinite(v) && ["integer", "bigint", "numeric", "float"].includes(kind ?? "")) { return String(v) }
    if (typeof v === "string" && v.length <= MAX_EDIT_VALUE_LENGTH) { return v }
    throw new RowChangesError("invalid_value")
}

/** Value as read (old) -> bind parameter. For geometry columns, the hash from GET .../geom/:column (md5 hex) or null. */
const toOldParam = (meta: RowsMeta, column: TableColumn, v: unknown): string | boolean | null => {
    if (!geomOf(meta, column)) { return toParam(column, v) }
    if (v === null || (typeof v === "string" && /^[0-9a-f]{32}$/.test(v))) { return v }
    throw new RowChangesError("invalid_value")
}

/** Comparison with the value as read. json has no =, so it is compared as jsonb. Geometry is compared by the EWKB hash. */
const sameAsOldSql = (meta: RowsMeta, column: TableColumn, param: string) =>
    geomOf(meta, column)
        ? `pg_catalog.md5(${ident(meta.postgis_schema!)}.st_asewkb(${TABLE_ALIAS}.${ident(column.name)})) IS NOT DISTINCT FROM ${param}::text`
        : cellEditKind(column.type) === "json"
            ? `${TABLE_ALIAS}.${ident(column.name)}::jsonb IS NOT DISTINCT FROM ${param}::jsonb`
            : `${TABLE_ALIAS}.${ident(column.name)} IS NOT DISTINCT FROM ${param}`

interface Statement { op: RowChangeFailure["op"], index: number, sql: string, values: unknown[], key?: string }

/**
 * Time a save transaction may spend running statements. Other limits are per statement (statement 10 s, lock 1 s), so 1000
 * changes each waiting on row locks or slow triggers could hold a connection for over ten minutes. When exceeded, no further
 * statement runs and it stops with statement_timeout (504). Checked here because PG17's transaction_timeout does not exist on
 * 16 and earlier; it can be exceeded by at most the last statement.
 */
const EDIT_TRANSACTION_MAX_MS = 60_000

// SQLSTATE -> response (statement failures). Classes 22 and 23 are mapped below.
const PG_ERRORS: Record<string, [RowChangesErrorReason, number]> = {
    // lock_timeout (the user's application holds a row lock), deadlock, serialization failure
    "55P03": ["locked", 409],
    "40P01": ["locked", 409],
    "40001": ["locked", 409],
    // Write to a generated column (GENERATED ALWAYS)
    "428C9": ["invalid_value", 400],
}

/** Maps a statement failure (SQLSTATE -> reason). Also used for the version INSERT of a revert (table_history.ts). */
export const ToRowChangeFailure = (e: unknown, stmt: Pick<Statement, "op" | "index">): RowChangesError => {
    const parsed = _.parseJSON((e as Error)?.message ?? "") as { code?: string, constraint?: string, column?: string, message?: string } | null
    const code = parsed?.code ?? null
    const hit: readonly [RowChangesErrorReason, number] | undefined = code
        ? PG_ERRORS[code]
            ?? (code.startsWith("23") ? ["constraint_violation", 409] as const
                : code.startsWith("22") ? ["invalid_value", 400] as const : undefined)
        : undefined
    const failure: RowChangeFailure = { op: stmt.op, index: stmt.index, code, constraint: parsed?.constraint ?? null, column: parsed?.column ?? null }
    if (hit) { return new RowChangesError(hit[0], hit[1], failure, parsed?.message) }
    // 42501 (privileges), 57014 (statement_timeout), 42703 / 42P01 (changed since the scan) are mapped as for rows.
    const rows = ToRowsError(e)
    if (rows) { return new RowChangesError(rows.reason, rows.statusCode, failure, parsed?.message) }
    throw e
}

/** Validates the body and builds statements (delete -> update -> insert). */
const buildStatements = (meta: RowsMeta, plan: Plan, body: unknown): Statement[] => {
    if (!isRecord(body) || Object.keys(body).some(k => !["inserts", "updates", "deletes"].includes(k))) {
        throw new RowChangesError("invalid_body")
    }
    const list = (k: string) => {
        const v = body[k]
        if (_.isNil(v)) { return [] }
        if (!Array.isArray(v) || !v.every(isRecord)) { throw new RowChangesError("invalid_body") }
        return v as Record<string, unknown>[]
    }
    const inserts = list("inserts"), updates = list("updates"), deletes = list("deletes")
    const count = inserts.length + updates.length + deletes.length
    if (count === 0) { throw new RowChangesError("invalid_body") }
    if (count > ROWS_EDIT_MAX_CHANGES) { throw new RowChangesError("too_many_changes") }

    const writable = writableColumns(meta)
    const table = FromSql(meta)
    // Updates / deletes of the same row are merged before sending (folded in the web UI buffer). Overlaps are a body error.
    const seen = new Set<string>()
    const keyOf = (raw: unknown, params: Params) => {
        if (typeof raw !== "string") { throw new RowsRequestError("invalid_key") }
        const key = ParseKey(raw, plan)
        const norm = JSON.stringify(key)
        if (seen.has(norm)) { throw new RowChangesError("invalid_body") }
        seen.add(norm)
        return { sql: KeyEqSql(plan, key, params), raw }
    }

    const statements: Statement[] = []
    deletes.forEach((d, index) => {
        if (Object.keys(d).some(k => k !== "key")) { throw new RowChangesError("invalid_body") }
        const params = new Params()
        const key = keyOf(d.key, params)
        statements.push({ op: "delete", index, key: key.raw, sql: `DELETE FROM ${table} WHERE ${key.sql}`, values: params.values })
    })
    updates.forEach((u, index) => {
        if (Object.keys(u).some(k => !["key", "set", "old"].includes(k)) || !isRecord(u.set) || !isRecord(u.old)) {
            throw new RowChangesError("invalid_body")
        }
        const names = Object.keys(u.set)
        // old must have every column of set (needed for the comparison).
        if (!names.length || !_.isEqual([...names].sort(), Object.keys(u.old).sort())) { throw new RowChangesError("invalid_body") }
        const params = new Params()
        const columns = names.map(n => resolveColumn(n, meta, writable))
        // The left side of SET cannot be qualified with an alias, so only ident.
        const set = columns.map(c => `${ident(c.name)} = ${valueSql(meta, c, params.add(toParam(c, u.set![c.name], meta)), params)}`)
        const key = keyOf(u.key, params)
        const same = columns.map(c => sameAsOldSql(meta, c, params.add(toOldParam(meta, c, u.old![c.name]))))
        statements.push({
            op: "update", index, key: key.raw,
            sql: `UPDATE ${table} SET ${set.join(", ")} WHERE ${[key.sql, ...same].join(" AND ")}`,
            values: params.values,
        })
    })
    const returning = KeyJsonExpr(plan)!
    inserts.forEach((i, index) => {
        if (Object.keys(i).some(k => k !== "values") || !isRecord(i.values)) { throw new RowChangesError("invalid_body") }
        const params = new Params()
        // Unwritten columns are omitted and left to their defaults. With none, DEFAULT VALUES.
        const columns = Object.keys(i.values).map(n => resolveColumn(n, meta, writable))
        const values = columns.map(c => valueSql(meta, c, params.add(toParam(c, i.values![c.name], meta)), params))
        const body = columns.length
            ? `(${columns.map(c => ident(c.name)).join(", ")}) VALUES (${values.join(", ")})`
            : "DEFAULT VALUES"
        statements.push({ op: "insert", index, sql: `INSERT INTO ${table} ${body} RETURNING ${returning}`, values: params.values })
    })
    return statements
}

/**
 * The entity's latest version in the append base (already quoted), chosen as _live does: the newest kz_created_at. key is $n;
 * select lists columns of alias b (all by default). The same expression serves conflict checks for edits and reverts and the
 * history's latest_kz_id; if they chose differently, the screen's base would never match and every revert would get 409.
 */
export const AppendLatestSql = (base: string, key: string, select = "b.*") =>
    `SELECT ${select} FROM ${base} AS b WHERE b.${ident(IMPORT_COLUMNS.uid)} = ${key} ORDER BY b.${ident(IMPORT_COLUMNS.created_at)} DESC LIMIT 1`

/**
 * Turns edits of an append _live into version INSERTs on the base. Same order as buildStatements; the caller has validated the body
 * with it (body shape, columns, values). dataColumns are the columns copied into versions (AppendCopiedColumns).
 */
const buildAppendStatements = (meta: RowsMeta, plan: Plan, body: unknown, userUid: string | null, dataColumns: string[]): Statement[] => {
    const b = body as Record<string, Record<string, unknown>[] | undefined>
    const base = `${ident(meta.append_base!.table_schema)}.${ident(meta.append_base!.table_name)}`
    const writable = writableColumns(meta)
    const C = IMPORT_COLUMNS
    // The entity's latest version (0 rows if deleted).
    const latest = (key: string) => `(${AppendLatestSql(base, key)}) AS ${TABLE_ALIAS}`
    // A version's time is always later than the previous one (_live and latest pick the newest by kz_created_at descending, so a
    // clock step back would make the new version lose). Same GREATEST as the tables_info writes in ingest/write.ts.
    const nextVersionAt = `GREATEST(pg_catalog.clock_timestamp(), ${TABLE_ALIAS}.${ident(C.created_at)} + interval '1 microsecond')`
    const keyParam = (raw: unknown, params: Params) => {
        const key = ParseKey(raw, plan)
        return params.add(key[0])
    }
    const statements: Statement[] = []
    ;(b.deletes ?? []).forEach((d, index) => {
        const params = new Params()
        const key = keyParam(d.key, params)
        const user = params.add(userUid)
        statements.push({
            op: "delete", index, key: d.key as string,
            sql: `INSERT INTO ${base} (${[C.uid, C.created_at, C.deleted_at, C.created_user_uid].map(ident).join(", ")}${dataColumns.map(c => `, ${ident(c)}`).join("")})
SELECT ${TABLE_ALIAS}.${ident(C.uid)}, ${nextVersionAt}, pg_catalog.clock_timestamp(), ${user}${dataColumns.map(c => `, ${TABLE_ALIAS}.${ident(c)}`).join("")}
FROM ${latest(key)}
WHERE ${TABLE_ALIAS}.${ident(C.deleted_at)} IS NULL`,
            values: params.values,
        })
    })
    ;(b.updates ?? []).forEach((u, index) => {
        const params = new Params()
        const set = u.set as Record<string, unknown>
        const old = u.old as Record<string, unknown>
        const columns = Object.keys(set).map(n => resolveColumn(n, meta, writable))
        const values = new Map(columns.map(c => [c.name, valueSql(meta, c, params.add(toParam(c, set[c.name], meta)), params)]))
        const key = keyParam(u.key, params)
        const user = params.add(userUid)
        const same = columns.map(c => sameAsOldSql(meta, c, params.add(toOldParam(meta, c, old[c.name]))))
        statements.push({
            op: "update", index, key: u.key as string,
            sql: `INSERT INTO ${base} (${[C.uid, C.created_at, C.created_user_uid].map(ident).join(", ")}${dataColumns.map(c => `, ${ident(c)}`).join("")})
SELECT ${TABLE_ALIAS}.${ident(C.uid)}, ${nextVersionAt}, ${user}${dataColumns.map(c => `, ${values.get(c) ?? `${TABLE_ALIAS}.${ident(c)}`}`).join("")}
FROM ${latest(key)}
WHERE ${[`${TABLE_ALIAS}.${ident(C.deleted_at)} IS NULL`, ...same].join(" AND ")}`,
            values: params.values,
        })
    })
    ;(b.inserts ?? []).forEach((i, index) => {
        const params = new Params()
        const vals = i.values as Record<string, unknown>
        const columns = Object.keys(vals).map(n => resolveColumn(n, meta, writable))
        const names = [ident(C.created_user_uid), ...columns.map(c => ident(c.name))]
        const values = [params.add(userUid), ...columns.map(c => valueSql(meta, c, params.add(toParam(c, vals[c.name], meta)), params))]
        statements.push({
            op: "insert", index,
            sql: `INSERT INTO ${base} (${names.join(", ")}) VALUES (${values.join(", ")}) RETURNING pg_catalog.json_build_array((${ident(C.uid)})::text)::text`,
            values: params.values,
        })
    })
    // Same order as buildStatements (delete -> update -> insert).
    return statements
}

interface GeomCheck { op: "insert" | "update", index: number, column: TableColumn, value: unknown }

/** Geometries to write (geometry columns in insert values and update set, NULLs excluded). The body is already validated by buildStatements. */
const collectGeomChecks = (meta: RowsMeta, body: unknown): GeomCheck[] => {
    const writable = writableColumns(meta)
    const b = body as Record<string, Record<string, Record<string, unknown>>[] | undefined>
    const checks: GeomCheck[] = []
    const add = (op: GeomCheck["op"], index: number, values: Record<string, unknown>) => {
        for (const [name, value] of Object.entries(values)) {
            const column = writable.get(name)
            if (column && geomOf(meta, column) && value !== null) { checks.push({ op, index, column, value }) }
        }
    }
    ;(b.updates ?? []).forEach((u, index) => add("update", index, u.set))
    ;(b.inserts ?? []).forEach((i, index) => add("insert", index, i.values))
    return checks
}

/** SQLSTATEs for invalid or unbuildable geometry (bad GeoJSON, SRID transform failure). PostGIS function failures are XX000; type / value errors are class 22. */
const isGeomError = (code: string | undefined) => !!code && (code === "XX000" || code.startsWith("22"))

/**
 * Checks geometries (never fixing them with st_makevalid). Normally one statement (a VALUES list returning only the first invalid one).
 * If a geometry cannot be built and the statement fails, it rolls back to a savepoint and runs them one by one to find which.
 * Invalid or unbuildable -> 400 invalid_value (detail.code = "invalid_geometry"). Other failures (privileges, statement_timeout etc.)
 * are mapped as for rows.
 */
const runGeomChecks = async (client: pgClient, meta: RowsMeta, checks: GeomCheck[]) => {
    if (!checks.length) { return }
    const fn = (name: string) => `${ident(meta.postgis_schema!)}.${name}`
    const failure = (check: GeomCheck, message: string | undefined) => new RowChangesError("invalid_value", 400,
        { op: check.op, index: check.index, code: "invalid_geometry", constraint: null, column: check.column.name }, message)
    const run = async (list: GeomCheck[]) => {
        const params = new Params()
        const rows = list.map((c, i) => `(${i}, ${valueSql(meta, c.column, params.add(toGeomParam(c.value)), params)})`)
        const sql = `SELECT v.i, ${fn("st_isvalidreason")}(v.g) AS reason FROM (VALUES ${rows.join(", ")}) AS v(i, g)
WHERE NOT ${fn("st_isvalid")}(v.g) ORDER BY v.i LIMIT 1`
        const row = _.first(await Query<{ i: number, reason: string }>({ text: sql, values: params.values, expandSchema: false }, client) ?? [])
        if (row) { throw failure(list[row.i], row.reason) }
    }
    const parse = (e: unknown) => _.parseJSON((e as Error)?.message ?? "") as { code?: string, message?: string } | null
    // A failure not caused by a geometry. The combined statement cannot tell which one, so no location (detail) is given.
    const other = (e: unknown, check?: GeomCheck) => {
        const rows = ToRowsError(e)
        if (!rows) { return e }
        const parsed = parse(e)
        return new RowChangesError(rows.reason, rows.statusCode, check
            ? { op: check.op, index: check.index, code: parsed?.code ?? null, constraint: null, column: check.column.name }
            : undefined, parsed?.message)
    }
    await Query({ text: "SAVEPOINT kazamap_geom_check" }, client)
    try {
        await run(checks)
    } catch (e) {
        if (e instanceof RowChangesError) { throw e }
        if (!isGeomError(parse(e)?.code)) { throw other(e, checks.length === 1 ? checks[0] : undefined) }
        await Query({ text: "ROLLBACK TO SAVEPOINT kazamap_geom_check" }, client)
        for (const check of checks) {
            try {
                await run([check])
            } catch (e2) {
                if (e2 instanceof RowChangesError) { throw e2 }
                const parsed = parse(e2)
                throw isGeomError(parsed?.code) ? failure(check, parsed?.message) : other(e2, check)
            }
        }
    }
    await Query({ text: "RELEASE SAVEPOINT kazamap_geom_check" }, client)
}

/**
 * Applies the changes together. client must be in BEGIN (not READ ONLY), with the guard and the effective role switch done.
 * Returns the result on success (the caller commits). Conflicts and failures throw RowChangesError (the caller rolls back).
 * For an append _live, versions are INSERTed into the base and _live is refreshed.
 */
export const ApplyRowChanges = async (client: pgClient, meta: RowsMeta, body: unknown, userUid: string | null = null): Promise<RowChangesResult> => {
    const plan = BuildRowsPlan(meta, {}, new Params())
    const append = !!meta.append_base && meta.table_type === "mview"
    if (plan.keyKind !== "primary" || (!append && (!meta.is_writable || !WRITABLE_TABLE_TYPES.includes(meta.table_type)))) {
        throw new RowChangesError("not_writable")
    }
    // For an append _live this only validates the body (same checks as for plain tables).
    let statements = buildStatements(meta, plan, body)
    // The per-save limit counts from the start (including the geometry check, lock waits and rereading conflicting rows).
    const deadline = Date.now() + EDIT_TRANSACTION_MAX_MS
    const timedOut = (failure: RowChangeFailure | undefined = undefined) => new RowChangesError("statement_timeout", 504, failure)
    // Geometries are checked before writing (an invalid geometry fails the save).
    await runGeomChecks(client, meta, collectGeomChecks(meta, body))

    if (append) {
        await LockAppendBase(client, meta)
        statements = buildAppendStatements(meta, plan, body, userUid, await AppendCopiedColumns(client, meta))
    }
    await Query({ text: "SAVEPOINT kazamap_edit" }, client)
    const conflicts: Omit<RowConflict, "current">[] = []
    const result: RowChangesResult = { inserted: 0, updated: 0, deleted: 0, inserted_keys: [] }
    for (const stmt of statements) {
        if (Date.now() > deadline) {
            throw timedOut({ op: stmt.op, index: stmt.index, code: "57014", constraint: null, column: null })
        }
        let res: Awaited<ReturnType<typeof runStatement>>
        try {
            res = await runStatement(client, stmt)
        } catch (e) {
            throw ToRowChangeFailure(e, stmt)
        }
        if (stmt.op === "insert") {
            result.inserted += 1
            result.inserted_keys.push(res.rows[0]?.[0] as string)
        } else if (res.rowCount === 0) {
            conflicts.push({ op: stmt.op, index: stmt.index, key: stmt.key! })
        } else {
            result[stmt.op === "update" ? "updated" : "deleted"] += res.rowCount ?? 0
        }
    }
    if (conflicts.length) {
        // Roll back to the state before the save, then read the current rows (so other changes in the batch are not mixed in).
        await Query({ text: "ROLLBACK TO SAVEPOINT kazamap_edit" }, client)
        const withCurrent: RowConflict[] = []
        for (const c of conflicts) {
            if (Date.now() > deadline) { throw timedOut() }
            withCurrent.push({ ...c, current: await FetchRowByKey(client, meta, c.key) })
        }
        throw new RowChangesError("conflict", 409, { conflicts: withCurrent })
    }
    await Query({ text: "RELEASE SAVEPOINT kazamap_edit" }, client)
    if (append) { await RefreshAppendLive(client, meta) }
    return result
}

/**
 * SECURITY (concurrency): serializes writes to an append base (the same lock for edits and reverts). A version INSERT ... SELECT
 * takes no row lock, so two requests could both read the same version as matching old and both append, losing one change (with a
 * delete and an update, the deleted row comes back). READ COMMITTED takes a snapshot per statement, so statements after the lock
 * see versions committed first and detect the conflict. Waits up to lock_timeout (1 s for edit).
 * When changing: keep every append write behind this lock.
 */
export const LockAppendBase = async (client: pgClient, meta: RowsMeta) => {
    const lock = AdvisoryLockArgs(`append_edit:${meta.append_base!.table_schema}.${meta.append_base!.table_name}`)
    try {
        await Query({ text: `SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, values: lock.values }, client)
    } catch (e) {
        // Waiting past lock_timeout -> 409 locked (this is not a statement failure, so it does not go through ToRowChangeFailure).
        const code = (_.parseJSON((e as Error)?.message ?? "") as { code?: string } | null)?.code
        if (code && PG_ERRORS[code]) { throw new RowChangesError(PG_ERRORS[code][0], PG_ERRORS[code][1]) }
        throw e
    }
}

// Columns of the base that an INSERT can set (generated columns and GENERATED ALWAYS identity columns are left to PostgreSQL).
const INSERTABLE_COLUMNS_SQL = `
SELECT a.attname::text AS name FROM pg_catalog.pg_attribute a
WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' AND a.attidentity <> 'a'
ORDER BY a.attnum`

/**
 * SECURITY (identifiers): data columns copied from an existing version into a new one (edits, deletes, reverts), not starting with kz_:
 * the _live columns of tables_info, then columns the base has but tables_info does not (added after the scan, or missing from _live).
 * Without the latter a new version would silently get their default instead of the value. Both lists come from the server (the base
 * by its checked oid), never from the request. Read it after LockAppendBase.
 * A known column that is gone still fails with 42703 (409 rescan_required), and one that cannot be read or written with 42501 (403).
 */
export const AppendCopiedColumns = async (client: pgClient, meta: RowsMeta): Promise<string[]> => {
    const rows = await Query<{ name: string }>({ text: INSERTABLE_COLUMNS_SQL, values: [meta.append_base!.table_oid], expandSchema: false }, client) ?? []
    return _.uniq([...(meta.columns ?? []).map(c => c.name), ...rows.map(r => r.name)]).filter(n => !IsReservedImportColumn(n))
}

/**
 * REFRESH CONCURRENTLY of _live after appending versions (same transaction, effective role; needs owner / MAINTAIN).
 * _live is an MVIEW in the user's schema, so no trigger can be used (kazamap never adds triggers to user databases);
 * it is refreshed after writing.
 */
export const RefreshAppendLive = async (client: pgClient, meta: RowsMeta) => {
    try {
        await Query({ text: `REFRESH MATERIALIZED VIEW CONCURRENTLY ${ident(meta.table_schema)}.${ident(meta.table_name)}`, expandSchema: false }, client, true)
    } catch (e) {
        const rows = ToRowsError(e)
        if (rows) { throw new RowChangesError(rows.reason, rows.statusCode) }
        throw e
    }
}

const runStatement = async (client: pgClient, stmt: Statement) => {
    const res = await Query<unknown[]>({ text: stmt.sql, values: stmt.values, rowMode: "array", expandSchema: false }, client, true)
    return { rowCount: res?.rowCount ?? 0, rows: (res?.rows ?? []) as unknown[][] }
}
