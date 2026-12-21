import pg from "pg"
import { Client, RollbackAndRelease, Query, pgClient } from "kazamap-shared/helpers/db"
import { CodeKeys, MasterOf } from "kazamap-shared/plugin/registry"
import type { DataExportArea } from "kazamap-shared/types/data_export"
import { PostgisSchema } from "@src/manager/pg_type"
import { EnsureRegionMasters, MasterAreaRows } from "@src/manager/region_masters"
import { CodeJoinGeometrySql, FetchReferenceRelation, ReferenceError, ReferenceKindRequired, ResolveBoundary } from "@src/manager/ingest/code_join"
import { DataExportFailure } from "./error"

// Area filter for data export: the map's current extent (one or two boxes in 4326) or regions of a region master.
// The area shape goes into the export SELECT's WHERE clause as ST_Intersects (PrepareExportArea builds the expression,
// ExportAreaPredicate compares it with a column).
//
// SECURITY (area SQL): the only values that enter the SQL are validated numbers (box coordinates), master geometries read over the api
// connection (EWKB hex; only [0-9a-f] is accepted), reference-data keys (strings built by the pack's keySql, then escapeLiteral), the
// PostGIS schema name (escapeIdentifier), and the reference table and column names (from the same CodeJoinGeometrySql as code_join).
// User-supplied text never enters the SQL: region levels and codes are only parameters for looking up the master.
// Reference data (such as N03 boundaries) is read inside the export transaction with the reading role (the user's role; for a layer,
// the owner's role). If it is not readable, the master geometry is used. Master geometries are read over the api connection
// (kazamap_app) because region shapes are not user data.

/** The area as a SQL expression. srid is the SRID of the shape. */
export interface PreparedArea {
    sql: string
    srid: number
    /** Where the shape came from (audit log). reference is a reference-data boundary (regions without one fall back to the master shape). */
    source: "bbox" | "master" | "reference"
}

/**
 * Segment length for box edges, as a divisor of the box's longer side. Keeps parallels from being approximated too coarsely by straight
 * lines when the shape is later transformed to a projected CRS.
 */
const BOX_SEGMENTS = 64

const HEX_RE = /^[0-9a-f]+$/i

const num = (n: number) => {
    if (!Number.isFinite(n)) { throw new DataExportFailure("invalid_area") }
    return String(n)
}

/** Shape of one or two 4326 boxes (already passed through ParseLonLatBoxes). */
const bboxSql = (boxes: number[][], postgis: string): string => {
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    const polygons = boxes.map(([w, s, e, n]) => {
        const env = `${fn("ST_MakeEnvelope")}(${num(w)}, ${num(s)}, ${num(e)}, ${num(n)}, 4326)`
        const seg = Math.max(e - w, n - s) / BOX_SEGMENTS
        return seg > 0 ? `${fn("ST_Segmentize")}(${env}, ${num(seg)})` : env
    })
    return polygons.length === 1 ? polygons[0] : `${fn("ST_Collect")}(ARRAY[${polygons.join(", ")}])`
}

const ewkbSql = (hex: string, postgis: string) => {
    if (!HEX_RE.test(hex)) { throw new DataExportFailure("invalid_area") }
    return `${pg.escapeIdentifier(postgis)}.ST_GeomFromEWKB(pg_catalog.decode('${hex}', 'hex'))`
}

/**
 * The code key that links a region to reference-data boundaries. Same order as code_join: among keys that stand in for the region master,
 * the one that covers all the requested levels. Keys that go through another table (hierarchical codes, postal codes) are not used.
 */
const areaCodeKey = (master: string, levels: string[]) =>
    CodeKeys().find(k => k.reference.master?.master === master && !k.reference.prefix && !k.reference.via
        && levels.every(l => k.reference.master!.levels.includes(l))) ?? null

/**
 * The shape of the regions. If reference data (the import.reference boundary in app.yaml) exists and is readable with the reading role,
 * its boundary is used (built like code_join; regions without one fall back to the master shape). Otherwise the master's simplified
 * shape is used. client is the api connection.
 */
const regionArea = async (area: Extract<DataExportArea, { kind: "region" }>, readingRole: string | null, client: pgClient): Promise<PreparedArea> => {
    const def = MasterOf(area.master)
    if (!def || !area.regions.every(r => def.levels.some(l => l.id === r.level))) { throw new DataExportFailure("invalid_area", "area.regions") }
    const postgis = await PostgisSchema(client)
    if (!postgis) { throw new DataExportFailure("no_geometry") }
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    const key = areaCodeKey(area.master, area.regions.map(r => r.level))
    let refs: Awaited<ReturnType<typeof ResolveBoundary>> | null = null
    if (key) {
        try {
            const rel = await FetchReferenceRelation(ReferenceKindRequired(key.reference.boundary).id, readingRole, client)
            if (rel?.readable) { refs = await ResolveBoundary(key.reference.boundary, null, readingRole, client) }
        } catch (e) {
            if (!(e instanceof ReferenceError)) { throw e }
        }
        if (refs && !(refs.municipality.srid > 0)) { refs = null }
    }
    const rows = await MasterAreaRows(area.master, area.regions, refs && key ? { def: key.reference.master!, codeKey: key.id } : null, client)
    if (rows.length !== area.regions.length) { throw new DataExportFailure("invalid_area", "area.regions") }
    if (!refs) {
        if (rows.some(r => !r.g)) { throw new DataExportFailure("invalid_area", "area.regions") }
        return { sql: `${fn("ST_Union")}(ARRAY[${rows.map(r => ewkbSql(r.g!, postgis)).join(", ")}])`, srid: 4326, source: "master" }
    }
    // Union of the reference boundaries (per key), filled in with master shapes transformed to the reference SRID. Only one subquery per statement (evaluated once as an InitPlan).
    const srid = refs.municipality.srid
    const geometry = `${fn("geometry")}`
    const values = rows.map(r => `(${r.k ? pg.escapeLiteral(r.k) : "NULL::text"}, ${r.g ? ewkbSql(r.g, postgis) : `NULL::${geometry}`})`).join(", ")
    const keys = rows.filter(r => r.k).map(r => `(${pg.escapeLiteral(r.k!)})`)
    const joined = keys.length
        ? `LEFT JOIN (${CodeJoinGeometrySql(refs, postgis, `SELECT DISTINCT v.k FROM (VALUES ${keys.join(", ")}) AS v(k)`)}) AS r ON r.k = m.k`
        : "LEFT JOIN (SELECT NULL::text AS k, NULL::" + geometry + " AS g) AS r ON false"
    return {
        sql: `(SELECT ${fn("ST_Union")}(COALESCE(r.g, ${fn("ST_Transform")}(m.g, ${srid}))) FROM (VALUES ${values}) AS m(k, g) ${joined})`,
        srid,
        source: "reference",
    }
}

/**
 * Prepares the area shape (over the api connection, before the export reads). readingRole is the role that reads the export; it decides
 * whether reference data is readable. Throws invalid_area if a region or its shape is missing.
 */
export const PrepareExportArea = async (area: DataExportArea, readingRole: string | null): Promise<PreparedArea> => {
    if (area.kind === "region") { await EnsureRegionMasters() }
    const client = await Client(true)
    try {
        await Query({ text: "SET TRANSACTION READ ONLY" }, client)
        if (area.kind === "region") { return await regionArea(area, readingRole, client) }
        const postgis = await PostgisSchema(client)
        if (!postgis) { throw new DataExportFailure("no_geometry") }
        return { sql: bboxSql(area.boxes, postgis), srid: 4326, source: "bbox" }
    } finally {
        await RollbackAndRelease(client)
    }
}

/**
 * Condition for rows that intersect the area. geom is the geometry expression; columnSrid is the column's SRID when its type fixes one
 * (the area is transformed to it so the index can be used). When the SRID is not fixed by the type (0, or a query result expression),
 * it is decided per row: rows with SRID 0 are excluded because their position is unknown, others are transformed to the area's SRID.
 */
export const ExportAreaPredicate = (area: PreparedArea, postgis: string, geom: string, columnSrid: number | null): string => {
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    if (columnSrid && columnSrid > 0) {
        return `${fn("ST_Intersects")}(${geom}, ${columnSrid === area.srid ? area.sql : `${fn("ST_Transform")}(${area.sql}, ${columnSrid})`})`
    }
    // ST_Transform does nothing for the same SRID. The area expression (a subquery on reference data) is placed only once (evaluated once as an InitPlan).
    return `CASE ${fn("ST_SRID")}(${geom}) WHEN 0 THEN false ELSE ${fn("ST_Intersects")}(${fn("ST_Transform")}(${geom}, ${area.srid}), ${area.sql}) END`
}
