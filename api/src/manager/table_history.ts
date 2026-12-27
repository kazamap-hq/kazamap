import _ from "ansuko"
import { Query, pgClient } from "kazamap-shared/helpers/db"
import { IMPORT_COLUMNS, IsReservedImportColumn } from "kazamap-shared/types/import"
import {
    EDIT_GEOM_MAX_VERTICES,
    ROW_VERSIONS_LIMIT_DEFAULT,
    RowRevertInvalidCode,
    RowRevertResult,
    ROW_VERSIONS_LIMIT_MAX,
    TABLE_CHANGES_DAYS_DEFAULT,
    TABLE_CHANGES_DAYS_MAX,
    TableChange,
    TableChangeKind,
    TableChanges,
    TableColumn,
    TableRowVersion,
    TableRowVersions,
    TableVersionDetail,
    TableVersionHead,
} from "kazamap-shared/types/tables"
import { AppendCopiedColumns, AppendLatestSql, LockAppendBase, RefreshAppendLive, RowChangesError, ToRowChangeFailure } from "./table_edit"
import { Params, RowsMeta, RowsRequestError, SelectExpr, TABLE_ALIAS, col, ident } from "./table_rows"

// Row version history and revert for append tables' _live views.
//
// Reads are split into three roles:
// - Display: _live (grid, map; not read here).
// - Body: the base table paired with _live (tables_info live_uid, RowsMeta.append_base). Writes and latest-version checks use only this.
// - History: the list from HistorySources, initially [body]. So that another complete history (an MVIEW etc., which may hold
//   versions already gone from the body) can be put first later, versions are referenced by kz_id, and with two or more tables
//   later tables only add versions whose kz_id is not in an earlier table (NOT EXISTS), without duplicates.
//   The body is never inferred from a history table, history is never written, and the latest version is never judged from
//   history (an MVIEW history is stale until REFRESH and cannot be written).
//
// SECURITY (identifiers, privileges): same rules as table_rows.ts.
// - Schema and table names are tables_info values (append_base, only when the name matches pg_class). Column names are _live's
//   columns (tables_info) not starting with kz_ that the effective role can SELECT in every history table. All go through ident().
// - Values (keys, kz_id, periods, boundary keys, counts) are bind parameters; PostgreSQL infers their types from the columns.
// - client comes from the service's WithUserTable (READ ONLY, GuardTransaction, already switched to the effective role).
//   PostgreSQL makes the final decision on privileges and RLS.
// - Writer names (users_live) are not read in this transaction (a strict mode login connection may not see kazamap's schema,
//   and simple mode would need two connections). The service reads them with kazamap_app afterwards.
// When changing: never embed a name that is not from tables_info or the readable column check.

const C = IMPORT_COLUMNS

/**
 * Columns common to every version, required in every history table; if they cannot be read, no history is shown.
 * append_history.select in the service's GET /tables/:uid checks the same columns.
 */
export const HISTORY_HEAD_COLUMNS = [C.id, C.uid, C.created_at, C.deleted_at, C.created_user_uid]

/** Maximum length of kz_id, boundary keys and user uids. */
const MAX_VALUE_LENGTH = 1000

/** A table history is read from. */
export interface HistorySource {
    table_schema: string
    table_name: string
    table_oid?: string | null
}

/**
 * Tables history is read from, in priority order: later tables only add versions whose kz_id is not in an earlier one.
 * Currently only the body (the base paired with _live). Another history added later goes first, named explicitly by
 * properties.history_uid in tables_info. Checking that table's column names and types, and the commitments of the external
 * mechanism (copy rows as is, keep kz_id, index kz_id), belong to that addition.
 */
export const HistorySources = (meta: RowsMeta): HistorySource[] => {
    const base = meta.append_base
    if (!base || meta.table_type !== "mview") { throw new RowsRequestError("not_append", 404) }
    if (!base.name_matches) { throw new RowsRequestError("rescan_required", 409) }
    return [base]
}

/** The body (for writes and latest-version checks), with the same checks as HistorySources. */
const bodyOf = (meta: RowsMeta): HistorySource => {
    HistorySources(meta)
    return meta.append_base!
}

const relation = (s: HistorySource) => `${ident(s.table_schema)}.${ident(s.table_name)}`

// Row key in the same shape as keys in GET rows (KeyJsonExpr with one kz_uid). History keys are always kz_uid, so this is built
// without _live's BuildRowsPlan (which also builds sort and filters, and picks keys from the effective role's _live columns).
const keyJsonSql = (a: string) => `pg_catalog.json_build_array((${a}.${ident(C.uid)})::text)::text`

/** :key (a JSON array with one kz_uid, same shape as ParseKey) -> kz_uid */
const parseEntityKey = (raw: unknown): string => {
    let v: unknown
    try {
        v = typeof raw === "string" ? JSON.parse(raw) : undefined
    } catch {
        throw new RowsRequestError("invalid_key")
    }
    if (!Array.isArray(v) || v.length !== 1 || typeof v[0] !== "string" || !v[0] || v[0].length > MAX_VALUE_LENGTH) {
        throw new RowsRequestError("invalid_key")
    }
    return v[0]
}

// Columns the effective role (current_user, switched by WithUserTable) can SELECT. The oid is the tables_info value, its name already matched.
const READABLE_SQL = `
SELECT a.attname::text AS name FROM pg_catalog.pg_attribute a
WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
  AND pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT')`

interface HistoryPlan {
    sources: HistorySource[]
    /** Data columns compared and shown per version (in _live's column order). */
    columns: TableColumn[]
}

/**
 * Decides the tables and columns to read.
 * SECURITY (privileges): 403 permission_denied if any table's common version columns cannot be read, so _live privileges alone
 * never reveal old values or deleted rows. 403 (not 404) lets the screen say why when privileges are revoked while history is open.
 */
const planHistory = async (client: pgClient, meta: RowsMeta): Promise<HistoryPlan> => {
    const sources = HistorySources(meta)
    let readable: Set<string> | null = null
    for (const s of sources) {
        if (!s.table_oid) { throw new RowsRequestError("rescan_required", 409) }
        const rows = await Query<{ name: string }>({ text: READABLE_SQL, values: [s.table_oid], expandSchema: false }, client) ?? []
        const names = new Set(rows.map(r => r.name))
        if (!HISTORY_HEAD_COLUMNS.every(c => names.has(c))) { throw new RowsRequestError("permission_denied", 403) }
        readable = readable ? new Set([...readable].filter(n => names.has(n))) : names
    }
    const columns = (meta.columns ?? []).filter(c => !IsReservedImportColumn(c.name) && readable!.has(c.name))
    return { sources, columns }
}

/**
 * The set of history versions (a subquery for FROM). where takes each table's alias and returns its condition (filtered inside
 * each table so indexes apply). The second and later tables drop versions whose kz_id is in an earlier table (NOT EXISTS,
 * measured faster than row_number).
 */
const versionsSql = (plan: { sources: HistorySource[], columns: Pick<TableColumn, "name">[] }, where: (alias: string) => string[]): string => {
    const names = [...HISTORY_HEAD_COLUMNS, ...plan.columns.map(c => c.name)]
    const branches = plan.sources.map((s, i) => {
        const a = `h${i}`
        const notEarlier = plan.sources.slice(0, i).map((e, j) =>
            `NOT EXISTS (SELECT 1 FROM ${relation(e)} AS x${j} WHERE x${j}.${ident(C.id)} = ${a}.${ident(C.id)})`)
        const conditions = [...where(a), ...notEarlier]
        return `SELECT ${names.map(n => `${a}.${ident(n)}`).join(", ")} FROM ${relation(s)} AS ${a}${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""}`
    })
    return `(${branches.join("\nUNION ALL\n")})`
}

/** Common version columns from the aliased table. The order matches headOf. */
const headSql = (a: string) => [
    `${a}.${ident(C.id)}::text`, `${a}.${ident(C.uid)}::text`, `${a}.${ident(C.created_at)}::text`, `${a}.${ident(C.deleted_at)}::text`,
    `${a}.${ident(C.created_user_uid)}::text`,
]
const headOf = (r: unknown[]): TableVersionHead => ({
    kz_id: r[0] as string,
    kz_uid: r[1] as string,
    kz_created_at: r[2] as string,
    kz_deleted_at: r[3] as string | null,
    created_user_uid: r[4] as string | null,
    created_user_name: null,
    reverted_from_kz_id: null,
})

/**
 * GeoJSON decimal digits for version details and changed-column checks (about 1 cm in EPSG:4326). Both must use the same digits,
 * or "changed columns" and the differences in the confirmation dialog disagree.
 */
const HISTORY_GEOJSON_PRECISION = 7

/**
 * Whether the value can become EPSG:4326 GeoJSON: vertices within the limit, SRID in spatial_ref_sys, and a type st_asgeojson
 * handles (curves, TIN etc. raise errors). g is a non-NULL geometry expression.
 */
const geojsonOkSql = (g: string, postgis: string, maxParam: string): string => {
    const fn = (name: string) => `${ident(postgis)}.${name}`
    return `(${fn("st_npoints")}(${g}) <= ${maxParam}
        AND ${fn("geometrytype")}(${g}) !~ 'CURVE|SURFACE|CIRCULAR|COMPOUND|TIN|TRIANGLE' AND NOT ${fn("st_hasarc")}(${g})
        AND EXISTS (SELECT 1 FROM ${fn("spatial_ref_sys")} r WHERE r.srid = ${fn("st_srid")}(${g})))`
}
/**
 * EPSG:4326 GeoJSON (text), or NULL when coordinates are not finite. st_transform turns coordinates outside the projection into
 * Infinity and st_asgeojson writes them as is, which is not valid JSON (the cast to json fails) and makes different geometries
 * equal strings. The aliases (gj, gt) must not clash with aliases on the column reference side (TABLE_ALIAS t, p, etc.).
 */
const geojsonSql = (g: string, postgis: string): string =>
    `(SELECT CASE WHEN gj.j !~ 'Infinity|NaN' THEN gj.j END
      FROM (SELECT ${ident(postgis)}.st_asgeojson(${ident(postgis)}.st_transform(${g}, 4326), ${HISTORY_GEOJSON_PRECISION}) AS j) AS gj)`

/**
 * Returns a function building the comparison expression (text) for a column. ref is the column reference expression.
 * - Geometry columns: compared as the same EPSG:4326 GeoJSON with the same digits as version details (geomDetailSql), plus type and
 *   SRID. Comparing EWKB would show differences lost in rounding (1 ulp etc.) as "changed" while the confirmation dialog shows none.
 *   Values that cannot become GeoJSON are compared as EWKB.
 * - Other columns: text form (so types without =, such as json, can be compared).
 */
const compareTextOf = (meta: RowsMeta, params: Params): (c: TableColumn, ref: string) => string => {
    const postgis = meta.postgis_schema
    const geomNames = new Set((meta.geom_columns ?? []).map(g => g.name))
    if (!postgis || !geomNames.size) { return (_c, ref) => `(${ref})::text` }
    const max = params.add(EDIT_GEOM_MAX_VERTICES)
    const fn = (name: string) => `${ident(postgis)}.${name}`
    return (c, ref) => !geomNames.has(c.name) ? `(${ref})::text`
        : `(CASE WHEN ${ref} IS NULL THEN NULL
                 WHEN ${geojsonOkSql(ref, postgis, max)}
                 THEN COALESCE(
                     (SELECT pg_catalog.concat(${fn("geometrytype")}(${ref}), ' ', ${fn("st_srid")}(${ref}), ' ', gt.j) FROM (SELECT ${geojsonSql(ref, postgis)} AS j) AS gt WHERE gt.j IS NOT NULL),
                     (${ref})::text)
                 ELSE (${ref})::text END)`
}

/** Per column, whether it changed from the previous version. cur / prev take a column and return the comparison expressions (from compareTextOf). */
const changedSql = (plan: HistoryPlan, cur: (c: TableColumn) => string, prev: (c: TableColumn) => string) =>
    plan.columns.length
        ? `ARRAY[${plan.columns.map(c => `${cur(c)} IS DISTINCT FROM ${prev(c)}`).join(", ")}]::boolean[]`
        : "ARRAY[]::boolean[]"
const changedNames = (plan: HistoryPlan, flags: unknown): string[] =>
    plan.columns.filter((_c, i) => (flags as boolean[] | null)?.[i] === true).map(c => c.name)

/** limit (default and maximum). */
const parseLimit = (raw: unknown): number => {
    if (_.isNil(raw) || raw === "") { return ROW_VERSIONS_LIMIT_DEFAULT }
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 1 || n > ROW_VERSIONS_LIMIT_MAX) { throw new RowsRequestError("invalid_limit") }
    return n
}

/** Boundary key ([kz_created_at as text, kz_id]). The next page is on the older side. */
const parseBefore = (raw: unknown): [string, string] | undefined => {
    if (_.isNil(raw) || raw === "") { return undefined }
    let v: unknown
    try {
        v = typeof raw === "string" ? JSON.parse(raw) : undefined
    } catch {
        throw new RowsRequestError("invalid_cursor")
    }
    if (!Array.isArray(v) || v.length !== 2 || !v.every(x => typeof x === "string" && x.length > 0 && x.length <= MAX_VALUE_LENGTH)) {
        throw new RowsRequestError("invalid_cursor")
    }
    return v as [string, string]
}

const beforeSql = (a: string, before: [string, string], params: Params) =>
    `(${a}.${ident(C.created_at)}, ${a}.${ident(C.id)}) < (${params.add(before[0])}, ${params.add(before[1])})`

const ORDER_DESC = (a: string) => `${a}.${ident(C.created_at)} DESC, ${a}.${ident(C.id)} DESC`

/** PostgreSQL errors where a value cannot be read as its type (class 22) are input errors. */
const run = async (client: pgClient, text: string, values: unknown[], invalid: "invalid_cursor" | "invalid_key" | "invalid_period"): Promise<unknown[][]> => {
    try {
        return (await Query<unknown[]>({ text, values, rowMode: "array", expandSchema: false }, client) ?? []) as unknown[][]
    } catch (e) {
        const code = (_.parseJSON((e as Error)?.message ?? "") as { code?: string } | null)?.code
        if (code?.startsWith("22")) { throw new RowsRequestError(invalid) }
        throw e
    }
}

/**
 * GET /tables/:uid/rows/:key/versions - versions of one entity, newest first. Entities gone from _live are returned too if they
 * have versions. null if there are none. Changed columns are compared with the next older version (one extra row is read and not returned).
 */
export const FetchRowVersions = async (client: pgClient, meta: RowsMeta, rawKey: unknown, query: Record<string, unknown>): Promise<TableRowVersions | null> => {
    const limit = parseLimit(query.limit)
    const before = parseBefore(query.before)
    const kzUid = parseEntityKey(rawKey)
    const plan = await planHistory(client, meta)
    const body = bodyOf(meta)

    const params = new Params()
    const k = params.add(kzUid)
    const versions = versionsSql(plan, a => [`${a}.${ident(C.uid)} = ${k}`, ...(before ? [beforeSql(a, before, params)] : [])])
    const n = params.add(limit + 1)
    const text = compareTextOf(meta, params)
    const T = TABLE_ALIAS
    const sql = `
SELECT ${[...headSql(T), ...plan.columns.map(c => SelectExpr(c, meta, { truncate: true }))].join(", ")},
       CASE WHEN pg_catalog.lead(${T}.${ident(C.id)}) OVER w IS NULL THEN NULL
            ELSE ${changedSql(plan, c => text(c, col(c.name)), c => `pg_catalog.lead(${text(c, col(c.name))}) OVER w`)} END
FROM (SELECT * FROM ${versions} AS v ORDER BY ${ORDER_DESC("v")} LIMIT ${n}) AS ${T}
WINDOW w AS (ORDER BY ${ORDER_DESC(T)})
ORDER BY ${ORDER_DESC(T)}`
    const rows = await run(client, sql, params.values, "invalid_cursor")

    // Latest version in the body (the base for revert; never judged from history).
    // Reads only the common version columns (roles without column grants on data columns also get here).
    const latest = await run(client, AppendLatestSql(relation(body), "$1", `b.${ident(C.id)}::text`), [kzUid], "invalid_key")
    if (_.isEmpty(rows) && _.isEmpty(latest) && !before) { return null }

    const width = HISTORY_HEAD_COLUMNS.length + plan.columns.length
    const page = rows.slice(0, limit)
    const last = _.last(page)
    return {
        columns: plan.columns.map(c => c.name),
        versions: page.map((r): TableRowVersion => ({
            ...headOf(r),
            values: r.slice(HISTORY_HEAD_COLUMNS.length, width),
            changed: r[width] === null ? null : changedNames(plan, r[width]),
        })),
        latest_kz_id: (_.first(latest)?.[0] as string | undefined) ?? null,
        next: rows.length > limit && last ? JSON.stringify([last[2], last[0]]) : null,
    }
}

/**
 * Geometry column of one version: adds EPSG:4326 GeoJSON to the summary. geojson is null for too many vertices, no SRID, an SRID
 * not in spatial_ref_sys, a type GeoJSON cannot express, or non-finite coordinates.
 */
const geomDetailSql = (c: TableColumn, postgis: string, maxParam: string): string => {
    const g = col(c.name)
    const fn = (name: string) => `${ident(postgis)}.${name}`
    return `CASE WHEN ${g} IS NULL THEN NULL ELSE pg_catalog.json_build_object(
        'type', ${fn("geometrytype")}(${g}), 'points', ${fn("st_npoints")}(${g}), 'srid', ${fn("st_srid")}(${g}),
        'geojson', CASE WHEN ${geojsonOkSql(g, postgis, maxParam)} THEN ${geojsonSql(g, postgis)}::json END) END`
}

/** GET /tables/:uid/versions/:kz_id - all values of one version (not truncated). null if missing. */
export const FetchVersion = async (client: pgClient, meta: RowsMeta, rawId: string): Promise<TableVersionDetail | null> => {
    if (!rawId || rawId.length > MAX_VALUE_LENGTH) { throw new RowsRequestError("invalid_key") }
    const plan = await planHistory(client, meta)
    const params = new Params()
    const id = params.add(rawId)
    const geomNames = new Set((meta.geom_columns ?? []).map(g => g.name))
    const max = params.add(EDIT_GEOM_MAX_VERTICES)
    const values = plan.columns.map(c => meta.postgis_schema && geomNames.has(c.name)
        ? geomDetailSql(c, meta.postgis_schema, max)
        : SelectExpr(c, meta))
    const sql = `
SELECT ${[...headSql(TABLE_ALIAS), keyJsonSql(TABLE_ALIAS), ...values].join(", ")}
FROM ${versionsSql(plan, a => [`${a}.${ident(C.id)} = ${id}`])} AS ${TABLE_ALIAS}
LIMIT 1`
    const row = _.first(await run(client, sql, params.values, "invalid_key"))
    if (!row) { return null }
    const at = HISTORY_HEAD_COLUMNS.length
    return { ...headOf(row), key: row[at] as string, columns: plan.columns.map(c => c.name), values: row.slice(at + 1) }
}

/**
 * Period of the change list. until defaults to now, since to TABLE_CHANGES_DAYS_DEFAULT days before until.
 * A reversed or too long period is an error.
 */
const parsePeriod = (rawSince: unknown, rawUntil: unknown): { since: Date, until: Date } => {
    const parse = (raw: unknown): Date | undefined => {
        if (_.isNil(raw) || raw === "") { return undefined }
        if (typeof raw !== "string" || raw.length > 64) { throw new RowsRequestError("invalid_period") }
        const d = new Date(raw)
        if (Number.isNaN(d.getTime())) { throw new RowsRequestError("invalid_period") }
        return d
    }
    const day = 24 * 60 * 60 * 1000
    const until = parse(rawUntil) ?? new Date()
    const since = parse(rawSince) ?? new Date(until.getTime() - TABLE_CHANGES_DAYS_DEFAULT * day)
    if (since.getTime() >= until.getTime() || until.getTime() - since.getTime() > TABLE_CHANGES_DAYS_MAX * day) {
        throw new RowsRequestError("invalid_period")
    }
    return { since, until }
}

const kindOf = (first: boolean, deleted: boolean, prevDeleted: boolean): TableChangeKind =>
    first ? "insert" : deleted ? "delete" : prevDeleted ? "restore" : "update"

/**
 * GET /tables/:uid/changes - changes across the whole table, newest version first. A period is always applied (default 7 days,
 * max 31). The previous version is looked up per entity in the same history set (for changed columns and change kind).
 * Without an index on (kz_created_at) in the base, every row is read.
 */
export const FetchChanges = async (client: pgClient, meta: RowsMeta, query: Record<string, unknown>): Promise<TableChanges> => {
    const limit = parseLimit(query.limit)
    const before = parseBefore(query.before)
    const { since, until } = parsePeriod(query.since, query.until)
    const user = query.user
    if (!_.isNil(user) && user !== "" && (typeof user !== "string" || user.length > MAX_VALUE_LENGTH)) { throw new RowsRequestError("invalid_filter") }
    const deletedOnly = ["1", "true"].includes(String(query.deleted_only ?? ""))
    const plan = await planHistory(client, meta)

    const params = new Params()
    const s = params.add(since.toISOString())
    const u = params.add(until.toISOString())
    const usr = typeof user === "string" && user !== "" ? params.add(user) : null
    const versions = versionsSql(plan, a => [
        `${a}.${ident(C.created_at)} >= ${s}`, `${a}.${ident(C.created_at)} < ${u}`,
        ...(usr ? [`${a}.${ident(C.created_user_uid)} = ${usr}`] : []),
        ...(deletedOnly ? [`${a}.${ident(C.deleted_at)} IS NOT NULL`] : []),
        ...(before ? [beforeSql(a, before, params)] : []),
    ])
    // Previous version (the newest older version of the same entity). References the outer t.
    const T = TABLE_ALIAS
    const prev = versionsSql(plan, a => [
        `${a}.${ident(C.uid)} = ${T}.${ident(C.uid)}`,
        `(${a}.${ident(C.created_at)}, ${a}.${ident(C.id)}) < (${T}.${ident(C.created_at)}, ${T}.${ident(C.id)})`,
    ])
    const n = params.add(limit + 1)
    const text = compareTextOf(meta, params)
    const sql = `
SELECT ${[...headSql(T), keyJsonSql(T)].join(", ")},
       p.${ident(C.id)} IS NULL, ${T}.${ident(C.deleted_at)} IS NOT NULL, p.${ident(C.deleted_at)} IS NOT NULL,
       ${changedSql(plan, c => text(c, col(c.name)), c => text(c, `p.${ident(c.name)}`))}
FROM (SELECT * FROM ${versions} AS v ORDER BY ${ORDER_DESC("v")} LIMIT ${n}) AS ${T}
LEFT JOIN LATERAL (SELECT * FROM ${prev} AS q ORDER BY ${ORDER_DESC("q")} LIMIT 1) AS p ON true
ORDER BY ${ORDER_DESC(T)}`
    const rows = await run(client, sql, params.values, "invalid_cursor")
    const at = HISTORY_HEAD_COLUMNS.length
    const page = rows.slice(0, limit)
    const last = _.last(page)
    return {
        since: since.toISOString(),
        until: until.toISOString(),
        changes: page.map((r): TableChange => {
            const kind = kindOf(r[at + 1] === true, r[at + 2] === true, r[at + 3] === true)
            return { ...headOf(r), key: r[at] as string, kind, changed: kind === "insert" ? null : changedNames(plan, r[at + 4]) }
        }),
        next: rows.length > limit && last ? JSON.stringify([last[2], last[0]]) : null,
    }
}

/** Revert body ({ to, base }, both kz_id strings). */
const parseRevertBody = (body: unknown): { to: string, base: string } => {
    const ok = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_VALUE_LENGTH
    const b = body as Record<string, unknown> | null
    if (!_.isObject(b) || Array.isArray(b) || Object.keys(b).some(k => !["to", "base"].includes(k)) || !ok(b.to) || !ok(b.base)) {
        throw new RowChangesError("invalid_body")
    }
    return { to: b.to, base: b.base }
}

const invalidRevert = (code: RowRevertInvalidCode) => new RowChangesError("invalid_revert", 400, { code })

/**
 * POST /tables/:uid/rows/:key/revert - reverts to an earlier version: appends to the body a new version copying the target
 * version's data columns, then REFRESHes _live. client comes from the service's WithUserTable (operation "edit": not READ ONLY,
 * already switched to the effective role). The caller commits.
 *
 * SECURITY (authorization): the app adds no restrictions; as with edits, only database privileges apply. Required: SELECT on the
 * common version columns of history (planHistory; 403 without it), SELECT on the copied data columns and INSERT on the body
 * (PostgreSQL 42501 -> 403 without them), and REFRESH of _live (owner / MAINTAIN; 403 without it, rolling back the INSERT too).
 * The copied columns are the same as for edits (AppendCopiedColumns). If any cannot be read it is a 403;
 * copying only the readable columns is never done.
 *
 * SECURITY (concurrency): takes the same advisory lock as edits (LockAppendBase), then writes with a single INSERT ... SELECT whose
 * conditions are: the target is in history, belongs to this entity and is not a delete version; the body's latest version
 * (AppendLatestSql, chosen the same way as edits and latest_kz_id) is base; and the target is not the latest version itself.
 * On 0 rows, it rereads in the same transaction to tell why: missing target, another entity, a delete version or the latest
 * itself -> 400 invalid_revert (detail.code); latest is not base -> 409 conflict (detail.latest_kz_id). The lock only orders
 * kazamap's own writes, so a concurrent external write gives 0 rows (conflict) or compares base with the newer latest version.
 */
export const ApplyRowRevert = async (client: pgClient, meta: RowsMeta, rawKey: unknown, rawBody: unknown, userUid: string | null): Promise<RowRevertResult> => {
    const kzUid = parseEntityKey(rawKey)
    const { to, base } = parseRevertBody(rawBody)
    const plan = await planHistory(client, meta)
    const target = relation(bodyOf(meta))
    await LockAppendBase(client, meta)
    const data = await AppendCopiedColumns(client, meta)
    const dataColumns = data.map(ident)

    const params = new Params()
    const t = params.add(to)
    const k = params.add(kzUid)
    const b = params.add(base)
    const u = params.add(userUid)
    // The target is looked up in history by kz_id (intermediate versions may be missing from the body). Every data column is
    // copied regardless of readability (PostgreSQL stops it if not readable).
    const source = versionsSql({ ...plan, columns: data.map(name => ({ name })) }, a => [`${a}.${ident(C.id)} = ${t}`])
    const sql = `
INSERT INTO ${target} (${[C.uid, C.created_at, C.created_user_uid].map(ident).join(", ")}${dataColumns.map(n => `, ${n}`).join("")})
SELECT h.${ident(C.uid)}, GREATEST(pg_catalog.clock_timestamp(), cur.${ident(C.created_at)} + interval '1 microsecond'), ${u}${dataColumns.map(n => `, h.${n}`).join("")}
FROM (SELECT * FROM ${source} AS s LIMIT 1) AS h,
     (${AppendLatestSql(target, k, `b.${ident(C.id)}, b.${ident(C.created_at)}`)}) AS cur
WHERE h.${ident(C.uid)} = ${k} AND h.${ident(C.deleted_at)} IS NULL
  AND cur.${ident(C.id)} = ${b} AND cur.${ident(C.id)} <> h.${ident(C.id)}
RETURNING ${ident(C.id)}::text, ${ident(C.created_at)}::text`
    let inserted: unknown[][]
    try {
        inserted = ((await Query<unknown[]>({ text: sql, values: params.values, rowMode: "array", expandSchema: false }, client, true))?.rows ?? []) as unknown[][]
    } catch (e) {
        throw ToRowChangeFailure(e, { op: "insert", index: 0 })
    }
    const row = _.first(inserted)
    if (row) {
        await RefreshAppendLive(client, meta)
        return { kz_id: row[0] as string, kz_created_at: row[1] as string, kz_uid: kzUid, reverted_from_kz_id: to }
    }

    // 0 rows: reread to find out why (compared in PostgreSQL, not in JS, so CHAR trailing spaces etc. behave the same).
    const found = versionsSql({ ...plan, columns: [] }, a => [`${a}.${ident(C.id)} = $1`])
    const [diag] = await run(client, `
SELECT (SELECT pg_catalog.json_build_array(s.${ident(C.uid)} = $2, s.${ident(C.deleted_at)} IS NOT NULL) FROM ${found} AS s LIMIT 1),
       l.${ident(C.id)}::text, l.${ident(C.id)} = $3, l.${ident(C.id)} = $1
FROM (SELECT 1) AS one
LEFT JOIN (${AppendLatestSql(target, "$2", `b.${ident(C.id)}`)}) AS l ON true`, [to, kzUid, base], "invalid_key")
    const [sameEntity, deleted] = (diag?.[0] ?? []) as [boolean?, boolean?]
    if (!diag?.[0]) { throw invalidRevert("not_found") }
    if (!sameEntity) { throw invalidRevert("other_entity") }
    if (deleted) { throw invalidRevert("deleted_version") }
    if (diag[2] !== true) { throw new RowChangesError("conflict", 409, { latest_kz_id: (diag[1] as string | null) ?? null }) }
    if (diag[3] === true) { throw invalidRevert("latest") }
    // Every condition holds but 0 rows (should not happen; overlapped with an external write). Returned as a conflict.
    throw new RowChangesError("conflict", 409, { latest_kz_id: (diag[1] as string | null) ?? null })
}
