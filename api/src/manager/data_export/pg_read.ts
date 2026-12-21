import { createWriteStream } from "node:fs"
import { pipeline } from "node:stream/promises"
import { Transform } from "node:stream"
import _ from "ansuko"
import pg from "pg"
import { to as copyTo } from "pg-copy-streams"
import { Client, Query, RoleSystemClient, RollbackAndRelease, Rows, pgClient } from "kazamap-shared/helpers/db"
import { ColumnLabelsOf, ResolveColumnDisplay } from "kazamap-shared/helpers/kz_comment"
import { DATA_EXPORT_TABLE_FORMATS, DataExportErrorReason, DataExportRequest, DataExportWarnings } from "kazamap-shared/types/data_export"
import type { RequestEvent } from "@src/app"
import { ResponseJson } from "@src/manager/api_gateway"
import { ParseGeometryType } from "@src/manager/ingest/code_join"
import { AliasList, ColumnRef, DescribeUserQuery, DescribedQuery, QueryRunError, SplitUserSql, ToQueryError, UserStatement } from "@src/manager/query_run"
import { BeginUserSqlTransaction } from "@src/manager/query_tx"
import { UsesRoleLogin } from "@src/manager/role_conn"
import { BuildRowsPlan, FromSql, Params, RowsMeta, RowsRequestError, col, ident } from "@src/manager/table_rows"
import { WithUserTable } from "@src/service/tables"
import { ExportAreaPredicate, PreparedArea } from "./area"
import { DataExportFailure } from "./error"
import type { ResolvedExportSource, ResolvedQuerySource, ResolvedTableSource } from "./source"
import { NameTextsFor } from "@src/manager/mail_texts"

// First stage of a data export (in the worker's parent process): reads table rows or query results into a CSV with the reading role
// (source.ts). DuckDB runs in a child process.
//
// SECURITY (whose privileges read the data): tables go through the same WithUserTable as the table view (GET /tables/:uid/rows), with operation "export".
// - Simple mode: BEGIN on the kazamap_app connection, READ ONLY, GuardTransaction (statement_timeout 0), read the metadata, then SET LOCAL ROLE to the recorded role.
// - Strict mode: return the connection that read the metadata, then on a login connection of the recorded role (exports.pg_role) use READ ONLY and check it is the same table.
// - Not visible -> 404 equivalent (table_not_found); deleted or renamed after the scan -> rescan_required; no role in strict mode -> role_required.
// The role is the effective role at POST /exports time (exports.pg_role). A job only reads what that user's role can see.
// No temp tables or views are created (the user's DB is never modified). The only thing read is a single COPY (SELECT ...) TO STDOUT.
//
// SECURITY (embedding values): COPY does not accept bind parameters, so filter values are embedded as SQL strings with pg.escapeLiteral
// (LiteralParams). Only Params.add of BuildRowsPlan is replaced; column name matching and operator SQL fragments follow the same path as
// the table view. BuildRowsPlan limits values to strings of at most 1000 characters. escapeLiteral doubles ' and uses E'...' when there
// is a \, so it does not depend on standard_conforming_strings. An embedded value is an untyped literal (unknown), which PG interprets
// from the column type just like a bind parameter. Identifiers come from tables_info and go through ident(), as in the table view.
// Column aliases are c1, c2, ... so user-supplied text is never used as a CSV header (the parent keeps the names).
//
// SECURITY (wrapping user SQL for query results and query layers):
// - The connection and the head of the transaction are the same as the query tab (BeginUserSqlTransaction in query_tx.ts: READ ONLY,
//   guard (export = no timeout), search_path, role). SplitUserSql checks that it is one SELECT statement (same as the query tab; not a
//   line of defense). The user's SQL is never rewritten; it is wrapped as
//   `SELECT <columns> FROM (\n<SQL>\n) AS q(c1, ...) [WHERE <area>]` (no LIMIT = everything).
// - pg-copy-streams sends COPY on the simple protocol, which accepts multiple statements, so PG is first made to confirm that the wrapped
//   SQL is exactly one statement: the same SELECT is run on the extended protocol (which rejects multiple statements with 42601) as
//   `<SELECT>\nLIMIT 0`, then `COPY (\n<SELECT>\n) TO STDOUT ...` is run. A SELECT that passed as one statement on the extended
//   protocol has no statement-ending ; (a ; inside parentheses is a syntax error) and does not end inside a string or comment (that would
//   swallow the trailing LIMIT 0 and fail). Wrapping the same text in COPY ( ... ) therefore stays one statement. Settings that change
//   how text is lexed (standard_conforming_strings, backslash_quote, client_encoding) are reset to kazamap's values before the check
//   and right before COPY, so even if the user's SQL changes them with set_config during the check, COPY lexes with kazamap's values.
//   A form that becomes multiple statements after wrapping (`select 1) as x; commit; ...`) is rejected by PG at the check stage.
// - When the geometry column's SRID is not fixed by its type (such as an expression result), the per-row SRID (ST_SRID) is added as a
//   hidden column so the child can align coordinate systems.

/**
 * One CSV column (passed to the child). pgType is the output of format_type. A geometry is the hex of ST_AsBinary (\x...).
 * headers are the headers of the written file (display name or column name, made unique). The latlon coordinates produce two (latitude, longitude).
 */
export interface ExportColumn {
    name: string
    headers: string[]
    pgType: string
    geometry: boolean
}

/** What was read into the CSV, for the child and the record. */
export interface PgReadResult {
    columns: ExportColumn[]
    rowCount: number
    /** SRID of the geometry column to write (0 is unknown). null when no geometry is written or when per-row SRIDs are used (sridColumn). */
    srid: number | null
    /** Coordinate system of that SRID (passed to DuckDB's ST_Transform and GDAL's SRS): "EPSG:6677" for EPSG and ESRI, otherwise the srtext of spatial_ref_sys. null if unknown. */
    srs: string | null
    /** The CSV ends with a hidden per-row SRID column (for query results whose SRID is not fixed by the type). */
    sridColumn: boolean
    /** With per-row SRIDs: coordinate systems of SRIDs whose number differs from the EPSG or ESRI code (srtext of spatial_ref_sys, ...). Others are "EPSG:<SRID>". */
    srsBySrid: Record<string, string>
    /** Original name (schema.table for tables, the name for layers, null for queries). */
    sourceName: string | null
    /** Basis of the download file name and the name inside the file (table name, layer name, "query" for queries). */
    baseName: string
    /** The source table (tables and table layers). */
    tableUid: string | null
    warnings: Pick<DataExportWarnings, "dropped_geometry_columns" | "unknown_srid">
}

/** Embeds values as literals instead of bind parameters (parameters cannot be used inside COPY). */
export class LiteralParams extends Params {
    add(v: unknown) {
        return pg.escapeLiteral(String(v))
    }
}

/**
 * Session settings applied before COPY, so that output is in a notation the child's DuckDB can read regardless of the user's DB defaults.
 * They behave like SET LOCAL and are undone by ROLLBACK. The settings that decide how text is lexed (standard_conforming_strings,
 * backslash_quote, client_encoding) are run before the SELECT check (LIMIT 0) and right before COPY (see SECURITY above).
 */
const SESSION_SQL = `
SELECT pg_catalog.set_config('DateStyle', 'ISO, YMD', true),
       pg_catalog.set_config('IntervalStyle', 'postgres', true),
       pg_catalog.set_config('bytea_output', 'hex', true),
       pg_catalog.set_config('extra_float_digits', '1', true),
       pg_catalog.set_config('standard_conforming_strings', 'on', true),
       pg_catalog.set_config('backslash_quote', 'safe_encoding', true),
       pg_catalog.set_config('client_encoding', 'UTF8', true)`

/** Turns the column types (OID and typmod) obtained with LIMIT 0 into format_type strings. Type names are qualified too, because query results run inside the user's search_path. */
const FORMAT_TYPES_SQL = `
SELECT pg_catalog.format_type(u.o, u.m) AS t
FROM ROWS FROM (pg_catalog.unnest($1::pg_catalog.oid[]), pg_catalog.unnest($2::pg_catalog.int4[])) WITH ORDINALITY AS u(o, m, i)
ORDER BY u.i`


/**
 * Makes headers unique. DuckDB column names are case-insensitive, so they are compared in lowercase and duplicates get "_2", "_3", ...
 * (columns with the same display name, or column names that differ only in case).
 */
export const UniqueHeaders = (names: string[]): string[] => {
    const used = new Set<string>()
    return names.map(name => {
        let out = name
        for (let i = 2; used.has(out.toLowerCase()); i++) { out = `${name}_${i}` }
        used.add(out.toLowerCase())
        return out
    })
}

/**
 * The coordinate system string of an SRID (passed to DuckDB's PROJ). EPSG and ESRI codes are used as they are; others (added by the user
 * to spatial_ref_sys) use the srtext (WKT). If spatial_ref_sys is unreadable or has no row, it is treated as an EPSG code (a PostGIS SRID
 * is normally the same number as the EPSG code).
 */
interface SrsRow { srid: number, auth_name: string | null, auth_srid: number | null, srtext: string | null }

const srsOfRow = (row: SrsRow | undefined, srid: number): string => {
    if (row?.auth_name && ["EPSG", "ESRI"].includes(row.auth_name.toUpperCase()) && Number.isInteger(row.auth_srid)) { return `${row.auth_name.toUpperCase()}:${row.auth_srid}` }
    return row?.srtext?.trim() || `EPSG:${srid}`
}

/** spatial_ref_sys (qualified with the PostGIS schema) if it is readable. */
const readableSrsTable = async (client: pgClient, postgisSchema: string): Promise<string | null> => {
    const table = `${ident(postgisSchema)}.spatial_ref_sys`
    const [readable] = (await Rows<{ ok: boolean }>("SELECT pg_catalog.has_table_privilege($1, 'SELECT') AS ok", [table], client)) ?? []
    return readable?.ok ? table : null
}

const sridSrs = async (client: pgClient, postgisSchema: string, srid: number): Promise<string> => {
    const table = await readableSrsTable(client, postgisSchema)
    if (!table) { return `EPSG:${srid}` }
    const [row] = (await Rows<SrsRow>(`SELECT srid, auth_name, auth_srid, srtext FROM ${table} WHERE srid = $1`, [srid], client)) ?? []
    return srsOfRow(row, srid)
}

/** For per-row SRIDs: coordinate systems that "EPSG:<SRID>" cannot express (numbers that differ from the EPSG or ESRI code; normally none). */
const SRS_BY_SRID_MAX = 10000
const customSrs = async (client: pgClient, postgisSchema: string): Promise<Record<string, string>> => {
    const table = await readableSrsTable(client, postgisSchema)
    if (!table) { return {} }
    const rows = (await Rows<SrsRow>(`SELECT srid, auth_name, auth_srid, srtext FROM ${table}
        WHERE NOT (pg_catalog.upper(COALESCE(auth_name, '')) = 'EPSG' AND auth_srid = srid) ORDER BY srid LIMIT ${SRS_BY_SRID_MAX}`, [], client)) ?? []
    return Object.fromEntries(rows.map(r => [String(r.srid), srsOfRow(r, r.srid)]).filter(([srid, srs]) => srs !== `EPSG:${srid}`))
}

/** Failure reply of WithUserTable -> export error. */
const FAILURE_REASONS: Record<string, DataExportErrorReason> = {
    role_required: "role_required",
    role_not_configured: "role_not_configured",
    rescan_required: "rescan_required",
    table_deleted: "table_not_found",
    permission_denied: "permission_denied",
    invalid_column: "invalid_column",
    invalid_filter: "invalid_filter",
    invalid_sort: "invalid_sort",
}

/** Decides the headers (latlon coordinates take two columns). names are the sources of the headers of the written columns; geometryAt is the position that becomes the coordinate column. */
const headersOf = (names: string[], geometryAt: number | null, latlon: readonly string[] | null): string[][] => {
    const flat = UniqueHeaders(names.flatMap((n, i) => i === geometryAt && latlon ? [...latlon] : [n]))
    let at = 0
    return names.map((_n, i) => flat.slice(at, at += i === geometryAt && latlon ? 2 : 1))
}

/** Whether a geometry is written: always for geospatial formats; for tabular formats only when options.coordinates is set. */
const writesGeometry = (request: DataExportRequest) =>
    !DATA_EXPORT_TABLE_FORMATS.includes(request.format) || !!request.options?.coordinates

/** Headers of the latlon coordinate columns (English; the language pack's texts[locale].names gives translations). */
const latlonHeaders = (request: DataExportRequest) => {
    if (!DATA_EXPORT_TABLE_FORMATS.includes(request.format) || request.options?.coordinates !== "latlon") { return null }
    const t = NameTextsFor(request.options?.locale ?? "en")
    return [t.latitude, t.longitude] as const
}

/** Curves (CIRCULARSTRING and the like) cannot be held by DuckDB or many formats, so PG converts them to lines before reading. */
const geometryReadExpr = (postgis: string, c: string) => {
    const fn = (name: string) => `${ident(postgis)}.${name}`
    return `${fn("st_asbinary")}(CASE WHEN ${fn("st_hasarc")}(${c}) THEN ${fn("st_curvetoline")}(${c}) ELSE ${c} END)`
}

/**
 * Builds the SELECT with the same filter, sort and columns as the table view (shared by the POST /exports validation and the worker).
 * With area, only rows that intersect it are kept, using the geometry column that is written (for tabular formats, the specified one or the first geometry column).
 */
export const BuildExportSelect = (meta: RowsMeta, source: ResolvedTableSource, request: DataExportRequest, area: PreparedArea | null = null) => {
    const params = new LiteralParams()
    const plan = BuildRowsPlan(meta, {
        filter: source.filter ? JSON.stringify(source.filter) : undefined,
        sort: source.sort ?? undefined,
        dir: source.dir,
    }, params)
    const byName = new Map(plan.columns.map(c => [c.name, c]))
    const picked = source.columns ? source.columns.map(n => byName.get(n)) : plan.columns
    if (picked.some(c => !c)) { throw new RowsRequestError("invalid_column") }
    const geomColumns = new Map(meta.postgis_schema ? (meta.geom_columns ?? []).map(g => [g.name, g]) : [])
    const isGeography = (type: string) => !!meta.postgis_schema && type.startsWith("geography")

    // Geospatial formats write exactly one geometry column (the specified one, else the first; for a layer, the layer's column). Tabular formats drop it or use one as the coordinate column.
    const tableFormat = DATA_EXPORT_TABLE_FORMATS.includes(request.format)
    const wanted = source.geometryColumn ?? request.options?.geometry_column
    if (wanted && (writesGeometry(request) || area) && (!geomColumns.has(wanted) || !byName.has(wanted))) { throw new RowsRequestError("invalid_column") }
    const firstGeometry = picked.find(c => geomColumns.has(c!.name))?.name ?? plan.columns.find(c => geomColumns.has(c.name))?.name ?? null
    const geometryColumn = writesGeometry(request) ? wanted ?? picked.find(c => geomColumns.has(c!.name))?.name ?? null : null
    if (writesGeometry(request) && !geometryColumn) { throw new DataExportFailure("no_geometry") }
    // Column compared with the area (if no geometry is written: the specified one, or the first readable geometry column).
    const areaColumn = area ? geometryColumn ?? wanted ?? firstGeometry : null
    if (area && !areaColumn) { throw new DataExportFailure("no_geometry") }
    const columns = picked.map(c => c!)
    if (geometryColumn && !columns.some(c => c.name === geometryColumn)) { columns.push(byName.get(geometryColumn)!) }
    const dropped = columns.filter(c => (geomColumns.has(c.name) && c.name !== geometryColumn) || isGeography(c.type)).map(c => c.name)
    const written = columns.filter(c => !dropped.includes(c.name))
    if (written.length === 0) { throw new DataExportFailure("no_columns") }

    // Headers: tabular formats default to display names, geospatial formats to column names.
    const headerMode = request.options?.header ?? (tableFormat ? "display" : "name")
    const labels = ColumnLabelsOf(meta.properties)
    const comments = new Map((meta.columns ?? []).map(c => [c.name, c.comment]))
    const headerOf = (name: string) => headerMode === "display" ? ResolveColumnDisplay(name, comments.get(name) ?? null, labels).display_name ?? name : name
    const geometryAt = written.findIndex(c => c.name === geometryColumn)
    const headers = headersOf(written.map(c => headerOf(c.name)), geometryAt < 0 ? null : geometryAt, latlonHeaders(request))

    const exprs = written.map((c, i) => `${c.name === geometryColumn ? geometryReadExpr(meta.postgis_schema!, col(c.name)) : col(c.name)} AS ${ident(`c${i + 1}`)}`)
    const where = [...plan.filterSql, ...(area && areaColumn ? [ExportAreaPredicate(area, meta.postgis_schema!, col(areaColumn), geomColumns.get(areaColumn)!.srid)] : [])]
    // Same order as the table view (sort column -> key). Without a sort, key order (PK, kz_uid). ctid and OFFSET keys are not used (physical order).
    const orderExprs = [...(plan.sortExpr ? [plan.sortExpr] : []), ...(plan.keyKind === "primary" ? plan.keyExprs : [])]
    const sql = [
        `SELECT ${exprs.join(", ")}`,
        `FROM ${FromSql(meta)}`,
        where.length ? `WHERE ${where.join(" AND ")}` : "",
        orderExprs.length ? `ORDER BY ${orderExprs.map(e => `${e} ${plan.dir.toUpperCase()}`).join(", ")}` : "",
    ].filter(Boolean).join("\n")
    const srid = geometryColumn ? geomColumns.get(geometryColumn)!.srid : null
    return { sql, written, headers, geometryColumn, dropped, srid }
}

/**
 * The SELECT that wraps a query result (see SECURITY above). described holds the columns obtained with LIMIT 0 (DescribeUserQuery).
 * The geometry column is chosen by name (the layer's column or options.geometry_column; the first if names repeat; otherwise the first
 * geometry column). geography columns are dropped.
 */
export const BuildQueryExportSelect = (
    described: DescribedQuery, stmt: UserStatement, source: ResolvedQuerySource, request: DataExportRequest, area: PreparedArea | null, postgis: string | null,
) => {
    const { columns } = described
    const geometryAt = columns.flatMap((_c, i) => described.geo[i] === "geometry" ? [i] : [])
    const wanted = source.geometryColumn ?? request.options?.geometry_column
    const needed = writesGeometry(request) || !!area
    let chosen: number | null = null
    if (needed) {
        chosen = wanted ? geometryAt.find(i => columns[i].name === wanted) ?? null : geometryAt[0] ?? null
        if (wanted && chosen === null) { throw new RowsRequestError("invalid_column") }
        if (chosen === null || !postgis) { throw new DataExportFailure("no_geometry") }
    }
    const geometryIndex = writesGeometry(request) ? chosen : null
    const dropped = columns.flatMap((c, i) => (described.geo[i] === "geography" || (described.geo[i] === "geometry" && i !== geometryIndex)) ? [i] : [])
    const written = columns.flatMap((_c, i) => dropped.includes(i) ? [] : [i])
    if (written.length === 0) { throw new DataExportFailure("no_columns") }
    const at = geometryIndex === null ? -1 : written.indexOf(geometryIndex)
    const headers = headersOf(written.map(i => columns[i].name), at < 0 ? null : at, latlonHeaders(request))

    // If the SRID is fixed by the type (for example a table column selected as it is), use it; otherwise per row (a hidden column).
    const typedSrid = chosen === null ? null : ParseGeometryType(columns[chosen].type)?.srid ?? 0
    const srid = geometryIndex === null ? null : typedSrid
    const sridColumn = geometryIndex !== null && !(typedSrid && typedSrid > 0)
    const exprs = written.map((i, k) => `${i === geometryIndex ? geometryReadExpr(postgis!, ColumnRef(i)) : ColumnRef(i)} AS ${ident(`c${k + 1}`)}`)
    if (sridColumn) { exprs.push(`${ident(postgis!)}.st_srid(${ColumnRef(geometryIndex!)}) AS ${ident(`c${written.length + 1}`)}`) }
    const where = area && chosen !== null ? `\nWHERE ${ExportAreaPredicate(area, postgis!, ColumnRef(chosen), typedSrid && typedSrid > 0 ? typedSrid : null)}` : ""
    const sql = `SELECT ${exprs.join(", ")} FROM (\n${stmt.text}\n) AS q${AliasList(columns.length)}${where}`
    return {
        sql,
        written: written.map((i, k) => ({ name: columns[i].name, headers: headers[k], geometry: i === geometryIndex })),
        dropped: dropped.map(i => columns[i].name),
        srid: sridColumn ? null : srid,
        sridColumn,
    }
}

/** Streams while counting bytes read (counting newlines in the CSV would also count newlines inside values, so the COPY rowCount is used at the end; progress in between can be rough). */
const countingBytes = (onBytes: (n: number) => void) => {
    let total = 0
    return new Transform({
        transform(chunk: Buffer, _enc, cb) {
            total += chunk.length
            onBytes(total)
            cb(null, chunk)
        },
    })
}

/** Runs COPY. A cancel (signal) is stopped with pg_cancel_backend from another connection of the same role. */
const copyToFile = async (client: pgClient, sql: string, file: string, signal: AbortSignal, cancel: (pid: number) => Promise<void>, onBytes: (n: number) => void): Promise<number> => {
    signal.throwIfAborted()
    const pid = (client as unknown as { processID?: number }).processID
    const stream = client.query(copyTo(`COPY (\n${sql}\n) TO STDOUT (FORMAT csv, HEADER true, FORCE_QUOTE *)`))
    // Finish the cancel before returning the connection: if it arrived afterwards it would stop the next statement on the same connection.
    let canceling: Promise<void> | null = null
    const onAbort = () => { if (pid) { canceling = cancel(pid).catch(e => console.warn("[DataExport]", "cancel failed", e)) } }
    signal.addEventListener("abort", onAbort, { once: true })
    try {
        await pipeline(stream, countingBytes(onBytes), createWriteStream(file))
    } finally {
        signal.removeEventListener("abort", onAbort)
        await canceling
    }
    signal.throwIfAborted()
    return Number((stream as unknown as { rowCount?: number }).rowCount ?? 0)
}

/**
 * SECURITY (cancel): stops a running COPY or region count (backend pid) with pg_cancel_backend, run as the same login role as the
 * reading connection (PG only allows it for a backend of the same role or a member of pg_signal_backend). Simple mode uses the
 * kazamap_app connection. Strict mode uses a login connection of pg_role, before SET ROLE (still the login role: pg_role is not a member
 * of the login role, so after switching it could not cancel).
 */
export const CancelExportBackend = (pgRole: string | null) => async (pid: number): Promise<void> => {
    const client = UsesRoleLogin(pgRole) ? await RoleSystemClient(pgRole) : await Client(true)
    if (!client) { return }
    try {
        await Rows("SELECT pg_catalog.pg_cancel_backend($1::int) AS canceled", [pid], client)
    } finally {
        await RollbackAndRelease(client)
    }
}

/** Common arguments for reading. cancel calls pg_cancel_backend(pid) on another connection of the same login role as the reading connection (the worker prepares it for the reading role). */
interface ReadOptions {
    request: DataExportRequest
    source: ResolvedExportSource
    area: PreparedArea | null
    /** The user who started the export (application_name of the guard). */
    userUid: string | null
    csvFile: string
    signal: AbortSignal
    cancel: (pid: number) => Promise<void>
    onBytes: (n: number) => void
}

/** Column types obtained with LIMIT 0 (format_type strings). */
const fieldTypes = async (client: pgClient, fields: { dataTypeID: number, dataTypeModifier: number }[]) =>
    (await Rows<{ t: string }>(FORMAT_TYPES_SQL, [fields.map(f => f.dataTypeID), fields.map(f => f.dataTypeModifier)], client)) ?? []

/**
 * Reads a table or query result into a CSV (FORCE_QUOTE * separates NULL from the empty string; headers are c1, c2, ...).
 * Failures are DataExportFailure (with a reason).
 */
export const ReadExportToCsv = (options: ReadOptions): Promise<PgReadResult> =>
    options.source.kind === "table" ? readTable(options, options.source) : readQuery(options, options.source)

const readTable = async (options: ReadOptions, source: ResolvedTableSource & ResolvedExportSource): Promise<PgReadResult> => {
    const { request, signal } = options
    let result: PgReadResult | null = null
    let failure: unknown = null
    // WithUserTable runs with the role of the user's request (event). The worker passes the reading role and the starter in the same shape (only user uid and pgRole of userInfo are read).
    const actor = { userInfo: { user: { uid: options.userUid ?? undefined, pgRole: source.pgRole } } } as unknown as RequestEvent
    const res = await WithUserTable(source.tableUid, actor, "EXPORTS", async (client, meta) => {
        try {
            const { sql, written, headers, dropped, srid, geometryColumn } = BuildExportSelect(meta, source, request, options.area)
            const srs = srid ? await sridSrs(client, meta.postgis_schema!, srid) : null
            // Read timestamptz in the session TimeZone notation (+09 and the like); xlsx removes the offset and uses wall-clock time (convert.ts).
            await Rows(SESSION_SQL, [], client)
            const probe = await client.query({ text: `${sql}\nLIMIT 0`, rowMode: "array" })
            const types = await fieldTypes(client, probe.fields)
            await Rows(SESSION_SQL, [], client)
            const rowCount = await copyToFile(client, sql, options.csvFile, signal, options.cancel, options.onBytes)
            result = {
                columns: written.map((c, i) => ({ name: c.name, headers: headers[i], pgType: types[i]?.t ?? "text", geometry: c.name === geometryColumn })),
                rowCount,
                srid,
                srs,
                sridColumn: false,
                srsBySrid: {},
                sourceName: source.layerName ?? `${meta.table_schema}.${meta.table_name}`,
                baseName: source.layerName ?? meta.table_name,
                tableUid: source.tableUid,
                warnings: {
                    ...(dropped.length ? { dropped_geometry_columns: dropped } : {}),
                    ...(srid === 0 ? { unknown_srid: true } : {}),
                },
            }
        } catch (e) {
            failure = e
        }
        return ResponseJson({})
    }, { operation: "export" })
    if (failure) { throw ToDataExportFailure(failure, signal) }
    if (result) { return result }
    const reason = (res.body as { reason?: string } | undefined)?.reason
    throw new DataExportFailure(res.statusCode === 404 ? "table_not_found" : (reason && FAILURE_REASONS[reason]) || "internal_error")
}

/** Builds a query result export (POST /exports validation and the worker): runs the user's SQL with LIMIT 0 to get the columns, then wraps it. client is the connection from BeginUserSqlTransaction. */
const describeQuery = async (client: pgClient, postgis: string | null, stmt: UserStatement, source: ResolvedQuerySource, request: DataExportRequest, area: PreparedArea | null) => {
    await Rows(SESSION_SQL, [], client)
    const described = await DescribeUserQuery(client, stmt, postgis)
    return BuildQueryExportSelect(described, stmt, source, request, area, postgis)
}

/** Runs the wrapped SELECT as one statement on the extended protocol (LIMIT 0; makes PG confirm it is one statement before COPY, see SECURITY above). */
const probeExtended = async (client: pgClient, stmt: UserStatement, sql: string) => {
    try {
        return await Query({ text: `${sql}\nLIMIT 0`, expandSchema: false, queryMode: "extended" }, client, true) as pg.QueryResult
    } catch (e) {
        throw ToQueryError(e, stmt, 0)
    }
}

/** One statement of the user's SQL (SplitUserSql; same validation as the query tab). Throws invalid_request (the reason is the message) if it is not acceptable. */
export const UserExportStatement = async (sql: string): Promise<UserStatement> => {
    try {
        return await SplitUserSql(sql)
    } catch (e) {
        if (e instanceof QueryRunError) { throw new DataExportFailure("invalid_request", e.reason) }
        throw e
    }
}

/** Whether a query result can be exported (POST /exports intake). Goes as far as building the columns (runs the user's SQL with LIMIT 0; the operation is query, so the query tab's timeout applies). */
export const CheckQueryExport = async (source: ResolvedQuerySource & ResolvedExportSource, request: DataExportRequest, area: PreparedArea | null, userUid: string | null) => {
    const stmt = await UserExportStatement(source.sql)
    const begun = await BeginUserSqlTransaction(source.pgRole, userUid ?? undefined, "query", source.searchPath)
    if ("reason" in begun) { throw new DataExportFailure(begun.reason === "role_required" ? "role_required" : "role_not_configured") }
    try {
        const built = await describeQuery(begun.client, begun.postgis, stmt, source, request, area)
        await probeExtended(begun.client, stmt, built.sql)
    } catch (e) {
        throw ToDataExportFailure(e, undefined, true)
    } finally {
        await RollbackAndRelease(begun.client)
    }
}

const readQuery = async (options: ReadOptions, source: ResolvedQuerySource & ResolvedExportSource): Promise<PgReadResult> => {
    const { request, signal } = options
    const stmt = await UserExportStatement(source.sql)
    const begun = await BeginUserSqlTransaction(source.pgRole, options.userUid ?? undefined, "export", source.searchPath)
    if ("reason" in begun) { throw new DataExportFailure(begun.reason === "role_required" ? "role_required" : "role_not_configured") }
    const { client, postgis } = begun
    try {
        const built = await describeQuery(client, postgis, stmt, source, request, options.area)
        const srs = built.srid ? await sridSrs(client, postgis!, built.srid) : null
        const srsBySrid = built.sridColumn ? await customSrs(client, postgis!) : {}
        await Rows(SESSION_SQL, [], client)
        const probe = await probeExtended(client, stmt, built.sql)
        const types = await fieldTypes(client, probe.fields)
        await Rows(SESSION_SQL, [], client)
        const rowCount = await copyToFile(client, built.sql, options.csvFile, signal, options.cancel, options.onBytes)
        return {
            columns: built.written.map((c, i) => ({ name: c.name, headers: c.headers, pgType: types[i]?.t ?? "text", geometry: c.geometry })),
            rowCount,
            srid: built.srid,
            srs,
            sridColumn: built.sridColumn,
            srsBySrid,
            sourceName: source.layerName,
            baseName: source.layerName ?? "query",
            tableUid: null,
            warnings: built.dropped.length ? { dropped_geometry_columns: built.dropped } : {},
        }
    } catch (e) {
        throw ToDataExportFailure(e, signal, true)
    } finally {
        await RollbackAndRelease(client)
    }
}

/**
 * Read failure -> DataExportFailure (a cancel is canceled; table validation keeps the same reason; PG errors go by SQLSTATE).
 * With userSql (query results and query layers), PG errors go into the message as the user's own SQL mistakes (returned to them, like the query tab).
 */
export const ToDataExportFailure = (e: unknown, signal?: AbortSignal, userSql = false): DataExportFailure => {
    if (e instanceof DataExportFailure) { return e }
    if (signal?.aborted) { return new DataExportFailure("canceled") }
    if (e instanceof RowsRequestError) { return new DataExportFailure(FAILURE_REASONS[e.reason] ?? "invalid_request") }
    if (e instanceof QueryRunError) {
        if (e.reason === "canceled") { return new DataExportFailure("canceled") }
        if (e.reason === "permission_denied") { return new DataExportFailure("permission_denied", e.pgMessage) }
        return new DataExportFailure("query_failed", [e.detail?.code, e.pgMessage ?? e.reason].filter(Boolean).join(": "))
    }
    // COPY (pg-copy-streams) throws the PG error as it is, while the shared Query helper wraps errors in a JSON message.
    const parsed = _.parseJSON((e as Error)?.message ?? "") as { code?: string, message?: string } | null
    const code = (e as { code?: string })?.code ?? parsed?.code
    if (code === "57014") { return new DataExportFailure("canceled") }
    if (userSql && code) {
        const message = parsed?.message ?? (e as Error)?.message
        return new DataExportFailure(code === "42501" ? "permission_denied" : "query_failed", [code, message].filter(Boolean).join(": "))
    }
    if (code === "42501") { return new DataExportFailure("permission_denied") }
    if (code === "42703" || code === "42P01") { return new DataExportFailure("rescan_required") }
    // The PG message is not returned (it can contain type names and values). The details are in the worker's log.
    if (code) { return new DataExportFailure("query_failed", `SQLSTATE ${code}`) }
    return new DataExportFailure("internal_error", (e as Error)?.message ?? String(e))
}
