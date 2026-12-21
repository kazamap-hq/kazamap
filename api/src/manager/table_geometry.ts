import _ from "ansuko"
import pg from "pg"
import { First, Query, Rows, pgClient } from "kazamap-shared/helpers/db"
import { IMPORT_COLUMNS, IsReservedImportColumn, TableGeometryErrorReason, TableGeometryRequest, TableGeometryResult } from "kazamap-shared/types/import"
import { TABLE_SAMPLE_ROWS, TableSample } from "kazamap-shared/types/tables"
import { CodeJoinKeySql } from "kazamap-shared/ingest/code_join"
import { CODE_JOIN_TABLE, CreateCodeJoinTable, JoinedGeometry, PrepareCodeJoinMaster, ReduceSinglePart, ReferenceError, ResolveReference, ResolvedReferences } from "./ingest/code_join"
import { IngestError } from "./ingest/error"
import { GeocoderFor } from "kazamap-shared/ingest/geocode"
import { CreateGeocodeTable, GEOCODE_TABLE, GeocodeReferences, GeocodeStats, GeocodeValueSql, ParseGeocodeAddresses, PrepareGeocodeMasters, ResolveGeocodeReferences } from "./ingest/geocode"
import { RowsMeta } from "./table_rows"
import { AddTableProperties, BuildLiveDdl } from "./ingest/write"
import { ApplyRelationGrants, ReadRelationGrants, ReapplyRelationGrantsTo } from "./relation_acl"
import { TypeNameSql } from "./pg_type"

// Adds geometry to an imported table afterwards (POST /tables/:uid/geometry).
//   - xy / wkt / wkb / geojson: builds a new geometry column from table columns (ALTER TABLE ADD COLUMN -> UPDATE -> gist -> ANALYZE)
//   - native: sets the SRID of an existing geometry column (ALTER COLUMN TYPE ... USING ST_SetSRID; resolves unknown_srid)
//   - code_join: looks up reference boundaries by a code column (ALTER TABLE ADD COLUMN -> keys -> temp table of boundaries
//     -> UPDATE ... FROM; manager/ingest/code_join.ts, the same SQL as imports). Values that cannot be keys and codes without a
//     boundary get no geometry.
//   - geocode: looks up addresses in a column with ABR (ALTER TABLE ADD COLUMN for point, accuracy and address -> address parsing
//     -> temp table -> UPDATE ... FROM; manager/ingest/geocode.ts, same as imports). Unmatched addresses get no geometry (accuracy unknown).
//   - append: UPDATEs every version in the base table (treated as a schema change, so no new version) and rebuilds the _live MVIEW
//     (MVIEW columns are fixed at creation). Grants and comments from before the rebuild are reapplied. The tables_info uid carries
//     over through the scan's (schema, name) match.
// Only tables imported by kazamap are targets.
// Runs inside PostgreSQL without DuckDB (the data is already in PG, so this is faster than taking it out and back). Unlike imports
// (TRY in read.ts), broken WKT / WKB / GeoJSON fails PostGIS parsing -> everything is rolled back with invalid_value. Non-numeric
// xy values are checked with a regex before conversion, so they get no geometry instead of failing (same as imports).
//
// SECURITY (identifiers, role switching, reapplied grants):
// - The caller (service/tables.ts) passes a client that has done BEGIN -> GuardTransaction("geometry", uid) -> target check
//   (still as kazamap_app). With switchRole, this sets set_config('role', effective role, true) before DDL / UPDATE, resets it with
//   set_config('role', 'none', true), then calls afterWrite (the scan). In strict mode client is the pg_role login connection
//   (already switched to pg_role by UserRoleClient); the caller commits it and then scans on a kazamap_app connection.
// - Schema and table names are tables_info values (the service checked oid and name against pg_class). Column names from the
//   request are matched against the current pg_attribute columns and only matched ones are used (the new geometry column name
//   passed the plan's identifier validation). Every embedded identifier goes through pg.escapeIdentifier. PostGIS functions and
//   types are qualified with the PostGIS schema. SRIDs are checked to be integers before embedding.
// - Reapplying _live grants: relacl from before the rebuild is read with aclexplode and grants to non-owners are granted again
//   (relation_acl.ts, shared with table replacement on re-import). The effective role (the new owner) grants them, so the grantor
//   differs from the original.
// - SQL does not go through Query's $T{ expansion (expandSchema: false).
// When changing: keep every DDL / UPDATE after the role switch, and never embed a name not matched against the catalog.

const q = pg.escapeIdentifier

/** Target (one row of the service's GEOMETRY_TARGET_SQL). */
export interface TableGeometryTarget {
    uid: string
    type: string
    table_type: string
    table_schema: string
    table_name: string
    table_oid: string | null
    name_matches: boolean
    live_uid: string | null
    live_name: string | null
    live_oid: string | null
    live_name_matches: boolean | null
    postgis_schema: string | null
}

/** Failure with an API reason and HTTP status; pgMessage holds the underlying message, if any. */
export class TableGeometryError extends Error {
    constructor(public reason: TableGeometryErrorReason, public statusCode: number, public pgMessage?: string) {
        super(reason)
    }
}

interface Attribute {
    name: string
    /** format_type output ("geometry(Point)" / "double precision" / "text" etc.). */
    type: string
}

const ATTRIBUTES_SQL = `
SELECT a.attname AS name, ${TypeNameSql("a.atttypid", "a.atttypmod")} AS type
FROM pg_catalog.pg_attribute a
WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum`

/** ST_GeometryType -> PostGIS typmod type. */
const POSTGIS_TYPES: Record<string, string> = {
    ST_Point: "Point", ST_LineString: "LineString", ST_Polygon: "Polygon",
    ST_MultiPoint: "MultiPoint", ST_MultiLineString: "MultiLineString", ST_MultiPolygon: "MultiPolygon",
    ST_GeometryCollection: "GeometryCollection",
}

/** Strings readable as numbers (close to DuckDB's TRY_CAST(... AS DOUBLE); exponents up to 2 digits stay within float8). */
const NUMBER_RE = String.raw`^\s*[-+]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][-+]?[0-9]{1,2})?\s*$`
const HEX_RE = String.raw`^\s*(\\x)?([0-9A-Fa-f]{2})+\s*$`
const NUMERIC_TYPES = ["smallint", "integer", "bigint", "real", "double precision"]

const exec = (client: pgClient, text: string, values?: unknown[]) => Query({ text, values, expandSchema: false }, client)

/** Geometry column type ("geometry(Point,4326)" -> { type: "Point", srid: 4326 }; null if not geometry). */
const parseGeometryType = (type: string): { type: string, srid: number } | null => {
    const m = /^geometry(?:\(([A-Za-z]+)(?:,\s*(\d+))?\))?$/.exec(type)
    return m ? { type: m[1] ?? "Geometry", srid: m[2] ? Number(m[2]) : 0 } : null
}

/** PostgreSQL error -> TableGeometryError (parse failures become invalid_value). */
const toGeometryError = (e: unknown, parsing: boolean): TableGeometryError => {
    if (e instanceof TableGeometryError) { return e }
    if (e instanceof IngestError && e.reason === "scan_busy") { return new TableGeometryError("busy", 409) }
    const wrapped = _.parseJSON((e as Error)?.message ?? "") as { code?: string, message?: string } | null
    const code = (e as pg.DatabaseError)?.code ?? wrapped?.code
    const message = wrapped?.message ?? (e as Error)?.message ?? String(e)
    // The mapped failures below return the PostgreSQL message on purpose, so the user can see the cause: invalid_value carries the
    // value the user sent, and 42501 may name another role, which is what PG itself tells a connected user about missing privileges.
    if (code === "42501") { return new TableGeometryError("permission_denied", 403, message) }
    if (code === "2BP01") { return new TableGeometryError("has_dependents", 409, message) }
    if (code === "57014" || code === "55P03") { return new TableGeometryError("timeout", 503, message) }
    // PostGIS parse failures are XX000 (parse error, invalid GeoJSON representation, etc.). 22xxx (value format) is also a value problem.
    if (parsing && (code === "XX000" || /^22/.test(code ?? ""))) { return new TableGeometryError("invalid_value", 422, message) }
    // SECURITY (information leak): other failures only log the PostgreSQL message, which may contain the user's table, column
    // and role names or values; it is not returned.
    console.error("[TABLE_GEOMETRY]", "write failed", code ?? "-", message)
    return new TableGeometryError("write_failed", 500)
}

/**
 * Adds geometry. client has done BEGIN, the guard and the target check (role still kazamap_app).
 * Throws TableGeometryError on failure (the caller rolls back). On success the caller commits.
 */
export const ApplyTableGeometry = async (
    client: pgClient, target: TableGeometryTarget, request: TableGeometryRequest, pgRole: string | null,
    { switchRole, afterWrite, apiClient, userUid = null }: {
        switchRole: boolean, afterWrite: () => Promise<void>,
        /**
         * kazamap_app connection (in strict mode, when client is the login connection; in simple mode, client itself). Used to read
         * region master geometries for code_join and to write properties.code_join_master. Without it, region masters are not used.
         */
        apiClient?: pgClient, userUid?: string | null,
    },
): Promise<TableGeometryResult> => {
    const g = request.geometry
    if (g.type === "none" || !["native", "xy", "wkt", "wkb", "geojson", "code_join", "geocode"].includes(g.type)) {
        throw new TableGeometryError("invalid_request", 400)
    }
    const postgis = target.postgis_schema
    if (!postgis) { throw new TableGeometryError("write_failed", 500, "PostGIS is not installed") }
    const fn = (name: string) => `${q(postgis)}.${name}`
    const ref = `${q(target.table_schema)}.${q(target.table_name)}`
    const attrs = await Rows<Attribute>(ATTRIBUTES_SQL, [target.table_oid], client) ?? []
    const attr = (name: string) => {
        const a = attrs.find(x => x.name === name)
        if (!a || IsReservedImportColumn(a.name)) { throw new TableGeometryError("column_not_found", 400, name) }
        return a
    }
    // code_join SRID and type come from the reference data (read from the catalog before the role switch; readability is checked with the effective role).
    let refs: ResolvedReferences | null = null
    // Without boundary reference data, region master geometries are used: read in full on the kazamap_app connection before the role switch.
    const api = apiClient ?? (switchRole ? client : null)
    if (g.type === "code_join") {
        const asTableError = (e: unknown) => {
            throw e instanceof ReferenceError ? new TableGeometryError(e.reason, e.reason === "reference_not_found" ? 404 : 422, e.message) : e
        }
        const prepared = api ? await PrepareCodeJoinMaster(g.code, g.as_of ?? null, api).catch(asTableError) : null
        refs = await ResolveReference(g.code, pgRole, client, prepared).catch(asTableError)
    }
    // The geocode point SRID comes from the dictionary reference data (ABR town blocks).
    let geoRefs: GeocodeReferences | null = null
    if (g.type === "geocode") {
        const geocoder = GeocoderFor(g.geocoder)
        if (!geocoder) { throw new TableGeometryError("invalid_request", 400, `geocoder "${g.geocoder}" is not in this build`) }
        // Region masters are also read on the kazamap_app connection before the role switch.
        const masters = api ? await PrepareGeocodeMasters(geocoder, api) : undefined
        geoRefs = await ResolveGeocodeReferences(geocoder, pgRole, client, masters).catch(e => {
            throw e instanceof ReferenceError ? new TableGeometryError(e.reason, e.reason === "reference_not_found" ? 404 : 422, e.message) : e
        })
    }
    const srid = "srid" in g ? g.srid : refs?.municipality.srid ?? geoRefs?.srid ?? null
    if (!Number.isInteger(srid) || srid! < (refs || geoRefs ? 0 : 1)) { throw new TableGeometryError("invalid_request", 400) }
    // Target SRID (the plan's geometry.transform_srid; only 4326). native (setting the SRID) is rejected by validation.
    const transformSrid = "transform_srid" in g && g.transform_srid && g.transform_srid !== srid ? g.transform_srid : null
    if (transformSrid !== null && (!Number.isInteger(transformSrid) || !(srid! > 0))) { throw new TableGeometryError("invalid_request", 400) }
    const outSrid = transformSrid ?? srid!

    // Value -> geometry expression (no SRID yet).
    let expr: string | null = null
    let column: string
    let native: { type: string } | null = null
    let joinSource: Attribute | null = null
    let geocodeSources: Attribute[] = []
    /** geocode accuracy and address columns (text). */
    let geocodeColumns: { name: string, expr: string }[] = []
    if (g.type === "native") {
        const a = attr(g.column)
        const t = parseGeometryType(a.type)
        if (!t) { throw new TableGeometryError("geometry_not_found", 400, g.column) }
        if (t.srid > 0) { throw new TableGeometryError("srid_known", 409) }
        native = t
        column = a.name
    } else {
        column = g.column
        if (attrs.some(a => a.name === column)) { throw new TableGeometryError("column_exists", 409, column) }
        if (g.type === "code_join") {
            joinSource = attr(g.source)
        } else if (g.type === "geocode") {
            geocodeSources = g.sources.map(attr)
            geocodeColumns = [
                ...(g.level_column ? [{ name: g.level_column, expr: "j.level" }] : []),
                ...(g.address_column ? [{ name: g.address_column, expr: "j.address" }] : []),
            ]
            const taken = geocodeColumns.find(c => attrs.some(a => a.name === c.name))
            if (taken) { throw new TableGeometryError("column_exists", 409, taken.name) }
        } else if (g.type === "xy") {
            const num = (a: Attribute) => NUMERIC_TYPES.includes(a.type) || a.type.startsWith("numeric")
                ? `${q(a.name)}::float8`
                : `CASE WHEN ${q(a.name)}::text ~ '${NUMBER_RE}' THEN ${q(a.name)}::text::float8 END`
            const [x, y] = [attr(g.x), attr(g.y)]
            expr = `${fn("st_makepoint")}(${num(x)}, ${num(y)})`
        } else if (g.type === "wkt" || g.type === "wkb" || g.type === "geojson") {
            const a = attr(g.source)
            const text = `NULLIF(btrim(${q(a.name)}::text), '')`
            expr = g.type === "wkt" ? `${fn("st_geomfromewkt")}(${text})`
                : g.type === "geojson" ? `${fn("st_geomfromgeojson")}(${text})`
                    : a.type === "bytea" ? `${fn("st_geomfromewkb")}(${q(a.name)})`
                        // Hex strings (allowing the \x of PG's bytea text form). Anything else is NULL (not parsed).
                        : `CASE WHEN ${q(a.name)}::text ~ '${HEX_RE}' THEN ${fn("st_geomfromewkb")}(decode(regexp_replace(btrim(${q(a.name)}::text), '^\\\\x', ''), 'hex')) END`
        } else {
            throw new TableGeometryError("invalid_request", 400)
        }
    }

    if (pgRole && switchRole) { await Rows("SELECT pg_catalog.set_config('role', $1, true)", [pgRole], client) }
    let parsing = false
    try {
        let geomType: string
        let rows = 0
        let nullRows = 0
        let geocodeStats: TableGeometryResult["geocode"]
        if (g.type === "geocode" && geoRefs) {
            // Parse addresses into a temp table and UPDATE by joining on the address (same as write.ts for imports).
            geomType = "Point"
            const value = GeocodeValueSql(geocodeSources.map(a => `t.${q(a.name)}`))
            const from = `${ref} AS t`
            await exec(client, `ALTER TABLE ${ref} ADD COLUMN ${q(column)} ${fn("geometry")}(Point${outSrid > 0 ? `, ${outSrid}` : ""})${geocodeColumns.map(c => `, ADD COLUMN ${q(c.name)} text`).join("")}`)
            await ParseGeocodeAddresses(client, geoRefs, value, from)
            await CreateGeocodeTable((sql, values) => exec(client, sql, values), geoRefs, postgis, transformSrid)
            const sets = [{ name: column, expr: "j.g" }, ...geocodeColumns].map(c => `${q(c.name)} = ${c.expr}`).join(", ")
            await exec(client, `UPDATE ${ref} AS t SET ${sets} FROM ${GEOCODE_TABLE} AS j WHERE j.k = ${value}`)
            await exec(client, `CREATE INDEX ON ${ref} USING gist (${q(column)})`)
            const st = await First<{ n: string, with_geom: string }>(`SELECT count(*)::text AS n, pg_catalog.count(${q(column)})::text AS with_geom FROM ${ref}`, [], client)
            rows = Number(st?.n ?? 0)
            nullRows = rows - Number(st?.with_geom ?? 0)
            geocodeStats = await GeocodeStats(client, geoRefs.geocoder, value, from)
        } else if (g.type === "code_join" && refs && joinSource) {
            // Build a key -> boundary temp table and UPDATE by joining on the key (same SQL as write.ts for imports).
            geomType = refs.municipality.geomType
            const joined = JoinedGeometry(refs, postgis, transformSrid)!
            const typmod = `${fn("geometry")}(${geomType}${outSrid > 0 ? `, ${outSrid}` : ""})`
            const value = `t.${q(joinSource.name)}::text`
            await exec(client, `ALTER TABLE ${ref} ADD COLUMN ${q(column)} ${typmod}`)
            await CreateCodeJoinTable((sql, values) => exec(client, sql, values), g.code, refs, postgis, value, `${ref} AS t`)
            await exec(client, `UPDATE ${ref} AS t SET ${q(column)} = ${joined.expr} FROM ${CODE_JOIN_TABLE} AS j WHERE j.k = ${CodeJoinKeySql(g.code, value)}`)
            // Use the single type when every geometry has one part (same as imports).
            geomType = await ReduceSinglePart(sql => exec(client, sql), postgis, ref, column, geomType, outSrid)
            await exec(client, `CREATE INDEX ON ${ref} USING gist (${q(column)})`)
            const st = await First<{ n: string, with_geom: string }>(`SELECT count(*)::text AS n, pg_catalog.count(${q(column)})::text AS with_geom FROM ${ref}`, [], client)
            rows = Number(st?.n ?? 0)
            nullRows = rows - Number(st?.with_geom ?? 0)
        } else if (native) {
            geomType = native.type
            await exec(client, `ALTER TABLE ${ref} ALTER COLUMN ${q(column)} TYPE ${fn("geometry")}(${geomType}, ${srid}) USING ${fn("st_setsrid")}(${q(column)}, ${srid})`)
            const st = await First<{ n: string, with_geom: string }>(`SELECT count(*)::text AS n, pg_catalog.count(${q(column)})::text AS with_geom FROM ${ref}`, [], client)
            rows = Number(st?.n ?? 0)
            nullRows = rows - Number(st?.with_geom ?? 0)
        } else {
            // First pass: aggregate type and dimensions. Parse failures show up here, before the column is added, so the type is
            // known and the column can be written in one pass.
            parsing = true
            const st = await First<{ n: string, with_geom: string, types: string[] | null, z: boolean | null, m: boolean | null }>(`
                SELECT count(*)::text AS n, pg_catalog.count(g)::text AS with_geom,
                       pg_catalog.array_agg(DISTINCT ${fn("st_geometrytype")}(g)) FILTER (WHERE g IS NOT NULL) AS types,
                       bool_or(${fn("st_zmflag")}(g) IN (2, 3)) AS z, bool_or(${fn("st_zmflag")}(g) IN (1, 3)) AS m
                FROM (SELECT ${expr} AS g FROM ${ref}) s`, [], client)
            rows = Number(st?.n ?? 0)
            nullRows = rows - Number(st?.with_geom ?? 0)
            const types = st?.types ?? []
            const base = types.length === 1 ? POSTGIS_TYPES[types[0]] ?? "Geometry" : "Geometry"
            // typmod also fixes the dimensions, so if any row has Z / M, all rows are aligned (same as read.ts).
            // When transforming, the SRID is set first.
            let forced = transformSrid
                ? `${fn("st_transform")}(${fn("st_setsrid")}(${expr}, ${srid}), ${transformSrid})`
                : `${fn("st_setsrid")}(${expr}, ${srid})`
            if (st?.z && st?.m) { forced = `${fn("st_force4d")}(${forced})` }
            else if (st?.z) { forced = `${fn("st_force3dz")}(${forced})` }
            else if (st?.m) { forced = `${fn("st_force3dm")}(${forced})` }
            geomType = `${base}${st?.z ? "Z" : ""}${st?.m ? "M" : ""}`
            await exec(client, `ALTER TABLE ${ref} ADD COLUMN ${q(column)} ${fn("geometry")}(${geomType}, ${outSrid})`)
            await exec(client, `UPDATE ${ref} SET ${q(column)} = ${forced}`)
            parsing = false
            geomType = await ReduceSinglePart(sql => exec(client, sql), postgis, ref, column, geomType, outSrid)
            await exec(client, `CREATE INDEX ON ${ref} USING gist (${q(column)})`)
        }
        await exec(client, `ANALYZE ${ref}`)
        if (target.live_uid && target.live_name) {
            await rebuildLive(client, target)
        }
        if (pgRole && switchRole) { await Rows("SELECT pg_catalog.set_config('role', 'none', true)", [], client) }
        // When joined with a region master, record its version and attribution in the table's properties.
        if (refs?.master && api) { await AddTableProperties(api, target.uid, userUid, { code_join_master: refs.master.meta }) }
        await afterWrite()
        return {
            table_uid: target.uid, live_uid: target.live_uid, column, geom_type: geomType, srid: native ? srid! : outSrid, row_count: rows, null_geometry_rows: nullRows,
            ...(geocodeStats ? { geocode: geocodeStats } : {}),
            // Joined with the simplified region master geometries.
            ...(refs?.master ? { code_join_master: refs.master.meta } : {}),
        }
    } catch (e) {
        throw toGeometryError(e, parsing)
    }
}

/** Current owner of _live and whether it differs from the effective role (current_user). */
const LIVE_OWNER_SQL = `
SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relowner <> (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) AS changed
FROM pg_catalog.pg_class c WHERE c.oid = $1::oid`

/** Rebuilds _live for append with the current base columns, reapplying grants and comments. */
const rebuildLive = async (client: pgClient, target: TableGeometryTarget) => {
    const schema = target.table_schema
    const liveName = target.live_name!
    const liveRef = `${q(schema)}.${q(liveName)}`
    const grants = target.live_oid ? await ReadRelationGrants(client, target.live_oid) : null
    // SECURITY (privileges): rebuilding makes the effective role the owner (if a group role owned it, that role would lose access),
    // so ownership is given back to the previous owner.
    const owner = target.live_oid
        ? (await First<{ owner: string, changed: boolean }>(LIVE_OWNER_SQL, [target.live_oid], client)) : null
    const attrs = await Rows<Attribute>(ATTRIBUTES_SQL, [target.table_oid], client) ?? []
    const data = attrs.filter(a => !IsReservedImportColumn(a.name))
    const geoms = data.filter(a => parseGeometryType(a.type)).map(a => a.name)
    await exec(client, `DROP MATERIALIZED VIEW ${liveRef}`)
    for (const sql of BuildLiveDdl(schema, target.table_name, liveName, data.map(a => a.name), geoms)) { await exec(client, sql) }
    const columns = [...attrs.map(a => a.name), IMPORT_COLUMNS.updated_at]
    if (grants) {
        await ApplyRelationGrants((sql, values) => exec(client, sql, values), liveRef, "MATERIALIZED VIEW", columns, grants)
    }
    if (owner?.changed) {
        // The grantor of reapplied grants also moves to the previous owner. Without SET ROLE to the previous owner this fails with
        // 42501 (permission_denied); stopping is better than silently changing the owner.
        await exec(client, `ALTER MATERIALIZED VIEW ${liveRef} OWNER TO ${q(owner.owner)}`)
        // Explicit grants to the rebuilding role (the current effective role) were absorbed into the owner entry and lost, so they
        // are granted again. This runs as the owner role: a GRANT by a non-owner that is an INHERIT FALSE (SET only) member of
        // the previous owner cannot see the grant option and fails with 42501. SET ROLE to the owner already passed in OWNER TO above.
        if (grants) {
            const me = await First<{ name: string }>("SELECT current_user::text AS name", [], client)
            if (me) {
                await exec(client, "SELECT pg_catalog.set_config('role', $1, true)", [owner.owner])
                await ReapplyRelationGrantsTo((sql, values) => exec(client, sql, values), liveRef, columns, grants, me.name)
                await exec(client, "SELECT pg_catalog.set_config('role', $1, true)", [me.name])
            }
        }
    }
    await exec(client, `ANALYZE ${liveRef}`)
}

// ------------------------------------------------------------------ Sample (GET /tables/:uid/sample)

/** Maximum points of a geometry returned as WKT (larger ones return the centroid, to keep the sample small). */
const SAMPLE_MAX_POINTS = 5000

/**
 * Reads the first rows (up to TABLE_SAMPLE_ROWS) as strings. client comes from withUserTable (READ ONLY, effective role).
 * SECURITY (identifiers): only RowsMeta's readable_columns (columns the effective role can read in the current catalog) are used,
 * as in table_rows.ts.
 */
export const FetchTableSample = async (client: pgClient, meta: RowsMeta): Promise<TableSample> => {
    const readable = new Set(meta.readable_columns ?? [])
    const columns = (meta.columns ?? []).filter(c => readable.has(c.name))
    const geoms = new Map((meta.geom_columns ?? []).map(g => [g.name, g]))
    if (columns.length === 0) { return { columns: [], values: [] } }
    const postgis = meta.postgis_schema
    const exprs = columns.map(c => {
        const col = q(c.name)
        if (geoms.has(c.name) && postgis) {
            const fn = (name: string) => `${q(postgis)}.${name}`
            return `CASE WHEN ${col} IS NULL THEN NULL WHEN ${fn("st_npoints")}(${col}) <= ${SAMPLE_MAX_POINTS} THEN ${fn("st_astext")}(${col}) ELSE ${fn("st_astext")}(${fn("st_centroid")}(${col})) END`
        }
        return c.type === "bytea" ? `encode(${col}, 'hex')` : `${col}::text`
    })
    const rows = await Query<(string | null)[]>({
        text: `SELECT ${exprs.join(", ")} FROM ${q(meta.table_schema)}.${q(meta.table_name)} LIMIT ${TABLE_SAMPLE_ROWS}`,
        rowMode: "array",
        expandSchema: false,
    }, client) as (string | null)[][] | null
    return {
        columns: columns.map(c => {
            const g = geoms.get(c.name)
            return { name: c.name, type: c.type, geometry: g ? { geom_type: g.geom_type, srid: g.srid } : null }
        }),
        values: rows ?? [],
    }
}
