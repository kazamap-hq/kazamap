import pg from "pg"
import { Client, Query, RollbackAndRelease, pgClient } from "kazamap-shared/helpers/db"
import type { DataExportRegionCountPhase } from "kazamap-shared/types/data_export"
import type { RequestEvent } from "@src/app"
import { ResponseJson } from "@src/manager/api_gateway"
import { MasterRegionValues } from "@src/manager/ingest/reference"
import { ParseGeometryType } from "@src/manager/ingest/code_join"
import { AliasList, ColumnRef, DescribeUserQuery } from "@src/manager/query_run"
import { BeginUserSqlTransaction } from "@src/manager/query_tx"
import { MasterAreaRows } from "@src/manager/region_masters"
import { BuildRowsPlan, FromSql, RowsMeta, RowsRequestError, col } from "@src/manager/table_rows"
import { WithUserTable } from "@src/service/tables"
import { ExportAreaPredicate, PreparedArea } from "./area"
import { DataExportFailure } from "./error"
import { CancelExportBackend, LiteralParams, ToDataExportFailure, UserExportStatement } from "./pg_read"
import type { ResolvedExportSource, ResolvedQuerySource, ResolvedTableSource } from "./source"

// Region selection for the export area: using the same conditions as the export source, counts for each region of a region master level
// whether intersecting rows exist (exists) or how many there are (count). The screen calls this only when the user chooses "only regions
// with data, with counts".
//
// SECURITY (whose privileges read the data, SQL construction):
// - The reading role and connection are the same as for the export (ResolveExportSource in source.ts; tables go through WithUserTable with
//   operation "export", queries through BeginUserSqlTransaction with "export"). There is no timeout; a statement is only stopped when the
//   request is dropped (screen cancel) with pg_cancel_backend (CancelExportBackend).
// - Region shapes are the master's simplified shapes (public data read over the api connection). Reference-data boundaries are not used,
//   so rows near a boundary can differ slightly from the export. Shapes and codes are passed as bind parameters (bytea[], text[]) and are
//   never put into the SQL string.
// - The SQL is a single statement on the extended protocol (PG rejects multiple statements with 42601). Table filters use the same
//   BuildRowsPlan as the table view (values as literals, because $1 and $2 are used for the regions). Columns are referenced as t."col"
//   (alias t from FromSql) and the region side as kz_m.
// - User SQL is wrapped as `FROM (\n<SQL>\n) AS q(c1, ...)`, like the query tab and the export, and read once (a MATERIALIZED CTE).
//   Every region is compared against the CTE rows by brute force (no index), so a large source is slow; the screen has a cancel button.

/** Alias of the region rows (tables use t; query results use q / kz_src). */
const REGION_ALIAS = "kz_m"

/** Counted regions (code -> count; only regions with at least one row). */
export type RegionCounts = Record<string, number>

interface RegionShapes {
    codes: string[]
    shapes: Buffer[]
}

/** Regions of a master level that are valid today and have a shape (api connection). Throws invalid_area if the master or level is missing, MasterNotLoadedError if it is not copied yet. */
const regionShapes = async (master: string, level: string): Promise<RegionShapes> => {
    const values = await MasterRegionValues(master, level)
    if (!values) { throw new DataExportFailure("invalid_area", "area.regions") }
    const client = await Client(true)
    try {
        await Query({ text: "SET TRANSACTION READ ONLY" }, client)
        const rows = await MasterAreaRows(master, values.map(v => ({ level, code: v.code })), null, client)
        const withShape = rows.filter(r => r.g)
        return { codes: withShape.map(r => r.code), shapes: withShape.map(r => Buffer.from(r.g!, "hex")) }
    } finally {
        await RollbackAndRelease(client)
    }
}

/** Region rows ($1 = codes, $2 = EWKB). postgis is the schema name. */
const regionsFrom = (postgis: string) =>
    `(SELECT r.code, ${pg.escapeIdentifier(postgis)}.ST_GeomFromEWKB(r.w) AS g FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::bytea[])) AS r(code, w)) AS ${REGION_ALIAS}`

const REGION_AREA: PreparedArea = { sql: `${REGION_ALIAS}.g`, srid: 4326, source: "master" }

/** Per-region expression (exists is 0 or 1). */
const perRegion = (phase: DataExportRegionCountPhase, from: string, where: string[]) =>
    phase === "exists"
        ? `CASE WHEN EXISTS (SELECT 1 FROM ${from} WHERE ${where.join(" AND ")}) THEN 1 ELSE 0 END`
        : `(SELECT pg_catalog.count(*) FROM ${from} WHERE ${where.join(" AND ")})`

/** Runs the statement (stopped by signal; a stop becomes canceled). */
const run = async (client: pgClient, sql: string, regions: RegionShapes, pgRole: string | null, signal: AbortSignal): Promise<RegionCounts> => {
    signal.throwIfAborted()
    const pid = (client as unknown as { processID?: number }).processID
    // Finish the cancel before returning the connection: if it arrived afterwards it would stop the next statement on the same connection.
    let canceling: Promise<void> | null = null
    const onAbort = () => { if (pid) { canceling = CancelExportBackend(pgRole)(pid).catch(e => console.warn("[DataExport]", "cancel failed", e)) } }
    signal.addEventListener("abort", onAbort, { once: true })
    try {
        const res = await client.query<{ code: string, n: string | number }>({ text: sql, values: [regions.codes, regions.shapes] })
        signal.throwIfAborted()
        return Object.fromEntries(res.rows.flatMap(r => Number(r.n) > 0 ? [[r.code, Number(r.n)]] : []))
    } finally {
        signal.removeEventListener("abort", onAbort)
        await canceling
    }
}

const countTable = async (
    source: ResolvedTableSource & ResolvedExportSource, geometryColumn: string | undefined, phase: DataExportRegionCountPhase,
    regions: RegionShapes, userUid: string | null, signal: AbortSignal,
): Promise<RegionCounts> => {
    let result: RegionCounts | null = null
    let failure: unknown = null
    const actor = { userInfo: { user: { uid: userUid ?? undefined, pgRole: source.pgRole } } } as unknown as RequestEvent
    const res = await WithUserTable(source.tableUid, actor, "EXPORTS", async (client, meta: RowsMeta) => {
        try {
            if (!meta.postgis_schema) { throw new DataExportFailure("no_geometry") }
            const plan = BuildRowsPlan(meta, { filter: source.filter ? JSON.stringify(source.filter) : undefined }, new LiteralParams())
            const geomColumns = new Map((meta.geom_columns ?? []).map(g => [g.name, g]))
            const readable = new Set(plan.columns.map(c => c.name))
            // Same column as the export: the layer's column, the requested one, the first in the current view, or the first readable geometry column.
            const wanted = source.geometryColumn ?? geometryColumn
            if (wanted && (!geomColumns.has(wanted) || !readable.has(wanted))) { throw new RowsRequestError("invalid_column") }
            const column = wanted
                ?? (source.columns ?? []).find(n => geomColumns.has(n) && readable.has(n))
                ?? plan.columns.find(c => geomColumns.has(c.name))?.name
            if (!column) { throw new DataExportFailure("no_geometry") }
            const where = [...plan.filterSql, ExportAreaPredicate(REGION_AREA, meta.postgis_schema, col(column), geomColumns.get(column)!.srid)]
            const sql = `SELECT ${REGION_ALIAS}.code, ${perRegion(phase, FromSql(meta), where)} AS n\nFROM ${regionsFrom(meta.postgis_schema)}`
            result = await run(client, sql, regions, source.pgRole, signal)
        } catch (e) {
            failure = e
        }
        return ResponseJson({})
    }, { operation: "export" })
    if (failure) { throw ToDataExportFailure(failure, signal) }
    if (result) { return result }
    throw new DataExportFailure(res.statusCode === 404 ? "table_not_found" : res.statusCode === 403 ? "role_required" : "internal_error")
}

const countQuery = async (
    source: ResolvedQuerySource & ResolvedExportSource, geometryColumn: string | undefined, phase: DataExportRegionCountPhase,
    regions: RegionShapes, userUid: string | null, signal: AbortSignal,
): Promise<RegionCounts> => {
    const stmt = await UserExportStatement(source.sql)
    const begun = await BeginUserSqlTransaction(source.pgRole, userUid ?? undefined, "export", source.searchPath)
    if ("reason" in begun) { throw new DataExportFailure(begun.reason === "role_required" ? "role_required" : "role_not_configured") }
    const { client, postgis } = begun
    try {
        if (!postgis) { throw new DataExportFailure("no_geometry") }
        const described = await DescribeUserQuery(client, stmt, postgis)
        const geometryAt = described.columns.flatMap((_c, i) => described.geo[i] === "geometry" ? [i] : [])
        const wanted = source.geometryColumn ?? geometryColumn
        const chosen = wanted ? geometryAt.find(i => described.columns[i].name === wanted) : geometryAt[0]
        if (wanted && chosen === undefined) { throw new RowsRequestError("invalid_column") }
        if (chosen === undefined) { throw new DataExportFailure("no_geometry") }
        const typedSrid = ParseGeometryType(described.columns[chosen].type)?.srid ?? 0
        const predicate = ExportAreaPredicate(REGION_AREA, postgis, "kz_src.g", typedSrid > 0 ? typedSrid : null)
        const sql = [
            `WITH kz_src AS MATERIALIZED (SELECT ${ColumnRef(chosen)} AS g FROM (\n${stmt.text}\n) AS q${AliasList(described.columns.length)})`,
            `SELECT ${REGION_ALIAS}.code, ${perRegion(phase, "kz_src", [predicate])} AS n`,
            `FROM ${regionsFrom(postgis)}`,
        ].join("\n")
        return await run(client, sql, regions, source.pgRole, signal)
    } catch (e) {
        throw ToDataExportFailure(e, signal, true)
    } finally {
        await RollbackAndRelease(client)
    }
}

/**
 * Counts, per region of a master level, the rows of the export source that intersect it (read with the role in source.pgRole).
 * Failures are DataExportFailure (canceled when stopped). Throws invalid_area if the master or level is missing, MasterNotLoadedError if the master is not copied yet.
 */
export const CountExportRegions = async (
    source: ResolvedExportSource, options: { master: string, level: string, geometryColumn?: string, phase: DataExportRegionCountPhase, userUid: string | null, signal: AbortSignal },
): Promise<RegionCounts> => {
    const regions = await regionShapes(options.master, options.level)
    if (!regions.codes.length) { return {} }
    return source.kind === "table"
        ? countTable(source, options.geometryColumn, options.phase, regions, options.userUid, options.signal)
        : countQuery(source, options.geometryColumn, options.phase, regions, options.userUid, options.signal)
}
