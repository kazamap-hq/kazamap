// Golden test for data export.
//
// - Permissions: the four data_export.access values (none, admin, user, granted + grants); invisible tables are 404; naming a nonexistent column is 400
//   (column permissions are the same readable_columns as for the table; a table with only column-level GRANTs is not visible as a table either)
// - Read with the user's own role: simple mode uses SET LOCAL ROLE on the kazamap_app connection (a function inside a VIEW can return to kazamap_app),
//   strict mode uses the login connection (it can return only to the login role); a role with no connection info is 403; a user without a role is 403 role_required
// - READ ONLY: a function in a VIEW that does an INSERT fails (25006)
// - Records and files are owner-only (others and admin get 404); 410 after expiry; cancelling a running COPY (pg_cancel_backend; both simple and strict)
// - Formats (CSV, xlsx, GeoJSON, GeoPackage, Shapefile): read the written file back with DuckDB and check columns, values and coordinates. xlsx date formats (ja, en),
//   and how a Shapefile splits points, lines and polygons
// - Audit log ([EXPORTS_AUDIT])
// - Query results, layers and ranges (15): query results (wrapping, SQL that becomes multiple statements after wrapping, per-row SRID, mixed SRIDs, sql_access), layers (read with the owner's role;
//   admin can export other users' layers too; layers with no owner), ranges (map box, two boxes that cross the antimeridian, region masters, boundaries and fill-in of reference data)
// - The remaining formats (14): TSV, ODS, Parquet, JSON, GeoJSONSeq, FlatGeobuf, GeoParquet, KML, GML, GPX, DXF, MapInfo, FileGDB, SpatiaLite, PGDUMP;
//   coordinate columns (latlon, wkt, wkb, geojson), coordinate systems (options.srid, a custom SRID in spatial_ref_sys), headings (display names, overlaps), CP932 (CSV, Shapefile, MapInfo),
//   xlsx numbers over 15 digits, the cell limit, splitting sheets at the row limit, and counts of values that do not fit the type. Read back with DuckDB (GDAL)
//
//   cd api && npx tsx test/golden/data_export.ts
//
// This file holds setup and helpers (used by data_export.ts and by the goldens for region-master ranges in the pack repositories).
// WithDataExport prepares the DB, queue and worker, runs the body, and cleans up at the end
//
// Redis is db 15 of redis-app (localhost:6380), same as the import golden (so it does not compete with a development api's worker and queue).
// Creates and drops the schema golden_x. uids and times are checked only by shape.

import "ansuko/plugins/prototype"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { strFromU8, unzipSync } from "fflate"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, captureAuditLogs, resetSql, RunService, setupConfig } from "./common"

// Timestamps with a time zone are written and read back in the zone of the process, so fix the one the golden was made in
process.env.TZ = "Asia/Tokyo"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGIN_PASSWORD = "golden_x_login_pw"

// Reference data (administrative boundaries) is fixed in golden_x.n03 (so it does not pick up the N03 in the dev DB's public)
setupConfig({ data_export: { access: "user" }, default_locale: "ja_JP", import: { reference: { "jp.municipality": { schema: "golden_x", table: "n03" } } } }, {
    roles: { golden_x_user: { user: "golden_x_login", password: LOGIN_PASSWORD } },
})
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-export-"))

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { StartDataExport, CleanupDataExports } = await import("@src/worker/data_export")
const { CloseDataExportQueue, GetDataExportQueue } = await import("@src/manager/data_export/queue")
const { ExportResultPath, ExportTempDir, GetExportRow } = await import("@src/manager/data_export/store")
const { RewriteXlsxStylesXml } = await import("@src/manager/data_export/zip")
const { ExportCastExpr, SanitizeExportName } = await import("@src/manager/data_export/convert")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { ParseDataExportRequest } = await import("kazamap-shared/types/data_export")
const { ReadExportToCsv } = await import("@src/manager/data_export/pg_read")
const { CountExportRegions } = await import("@src/manager/data_export/region_counts")

const ROLES = ["golden_x_user", "golden_x_blind"]
const OTHER_USER_UID = "GOLD-TEST-USER-0002"
const ADMIN_USER_UID = "GOLD-TEST-ADMN-0001"

/** A custom SRID added to spatial_ref_sys (not an EPSG number; same definition as Japan Plane Rectangular Coordinate System zone IX) */
const CUSTOM_SRID = 990001
const CUSTOM_SRTEXT = 'PROJCS["golden custom IX",GEOGCS["JGD2011",DATUM["Japanese_Geodetic_Datum_2011",SPHEROID["GRS 1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],'
    + 'PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",36],PARAMETER["central_meridian",139.833333333333],PARAMETER["scale_factor",0.9999],'
    + 'PARAMETER["false_easting",0],PARAMETER["false_northing",0],UNIT["metre",1]]'
const CUSTOM_PROJ4 = "+proj=tmerc +lat_0=36 +lon_0=139.833333333333 +k=0.9999 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs"
/** Two rows over the xlsx row limit (1,048,575 rows excluding the heading) */
const MANY_ROWS = 1048577

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_x CASCADE;
DO $$
DECLARE r text;
BEGIN
    FOREACH r IN ARRAY ARRAY[${ROLES.map(r => `'${r}'`).join(",")}] LOOP
        IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                   WHERE g.rolname = r AND u.rolname = 'kazamap_app') THEN
            EXECUTE format('REVOKE %I FROM kazamap_app', r);
        END IF;
    END LOOP;
END $$;
DROP ROLE IF EXISTS golden_x_login;
DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid IN ('${TEST_USER_UID}', '${OTHER_USER_UID}', '${ADMIN_USER_UID}');
DELETE FROM ${SYSTEM_SCHEMA}.map_layers WHERE uid LIKE 'GOLD-XLYR-%';
TRUNCATE ${SYSTEM_SCHEMA}.exports;
DO $$
DECLARE s text;
BEGIN
    SELECT extnamespace::regnamespace::text INTO s FROM pg_extension WHERE extname = 'postgis';
    EXECUTE format('DELETE FROM %s.spatial_ref_sys WHERE srid = ${CUSTOM_SRID}', s);
END $$;
`

const SETUP_SQL = `
CREATE ROLE golden_x_login LOGIN PASSWORD '${LOGIN_PASSWORD}' IN ROLE golden_x_user;
CREATE SCHEMA golden_x;
GRANT USAGE ON SCHEMA golden_x TO kazamap_app, golden_x_user, golden_x_blind;
-- one column of each value type
CREATE TABLE golden_x.pts (
    id int PRIMARY KEY, name text, code text, d date, ts timestamp, tz timestamptz, flag boolean, num numeric(10,2), big bigint, hidden text,
    geom geometry(Point, 4326), geom2 geometry(Point, 6677)
);
INSERT INTO golden_x.pts VALUES
    (1, '髙橋 ①～', '01101', '2026-10-30', '2026-10-30 12:34:56', '2026-10-30 12:34:56+09', true, 12345.67, 1234567890123456789, 's1',
     'SRID=4326;POINT(139.7 35.6)', ST_Transform('SRID=4326;POINT(139.7 35.6)'::geometry, 6677)),
    (2, '', '00012', NULL, NULL, NULL, false, NULL, NULL, 's2', 'SRID=4326;POINT(140.1 36.2)', NULL),
    (3, NULL, E'a,"b"\\nc', NULL, NULL, NULL, NULL, -1.5, -1, 's3', NULL, NULL);
GRANT SELECT ON golden_x.pts TO kazamap_app, golden_x_user;
-- point, multipoint, line, polygon, GeometryCollection and a row without geometry (how a Shapefile is split)
CREATE TABLE golden_x.mixed (id int PRIMARY KEY, geom geometry(Geometry, 4326));
INSERT INTO golden_x.mixed VALUES
    (1, 'SRID=4326;POINT(139 35)'), (2, 'SRID=4326;MULTIPOINT((139 35),(140 36))'), (3, 'SRID=4326;LINESTRING(139 35,140 36)'),
    (4, 'SRID=4326;POLYGON((139 35,140 35,140 36,139 35))'), (5, 'SRID=4326;GEOMETRYCOLLECTION(POINT(1 1))'), (6, NULL);
-- points only (the Shapefile is not split)
CREATE TABLE golden_x.only_points (id int PRIMARY KEY, label text, geom geometry(Point, 4326));
INSERT INTO golden_x.only_points VALUES (1, 'a', 'SRID=4326;POINT(139 35)'), (2, 'b', NULL);
-- golden_x_user cannot read it (kazamap_app and golden_x_blind are granted so that it shows up in the scan)
CREATE TABLE golden_x.secret_t (id int PRIMARY KEY);
GRANT SELECT ON golden_x.secret_t TO kazamap_app, golden_x_blind;
-- only kazamap_app can read it (readable if a function inside a VIEW can return to it)
CREATE TABLE golden_x.secret (v text);
INSERT INTO golden_x.secret VALUES ('top-secret');
GRANT SELECT ON golden_x.secret TO kazamap_app;
CREATE FUNCTION golden_x.escape() RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
    PERFORM pg_catalog.set_config('role', 'none', true);
    BEGIN
        RETURN current_user || ':' || (SELECT v FROM golden_x.secret LIMIT 1);
    EXCEPTION WHEN insufficient_privilege THEN
        RETURN current_user || ':denied';
    END;
END
$f$;
CREATE VIEW golden_x.v AS SELECT 1 AS id, golden_x.escape() AS who;
-- READ ONLY: a function inside a VIEW tries to write
CREATE TABLE golden_x.log (n int);
CREATE FUNCTION golden_x.write_attempt() RETURNS int LANGUAGE sql VOLATILE AS $f$ INSERT INTO golden_x.log VALUES (1) RETURNING n $f$;
CREATE VIEW golden_x.v_write AS SELECT 1 AS id, golden_x.write_attempt() AS n;
-- cancel: takes a long time
CREATE VIEW golden_x.slow AS SELECT 1 AS id, pg_catalog.pg_sleep(60)::text AS s;
-- headings (overlapping display names, names differing only in case, Shapefile's 10 bytes) and characters CP932 cannot represent
CREATE TABLE golden_x.names (id int PRIMARY KEY, "Name" text, name text, very_long_column_name text, "都道府県名" text, geom geometry(Point, 6677));
COMMENT ON COLUMN golden_x.names.name IS 'kz[Name]';
COMMENT ON COLUMN golden_x.names.very_long_column_name IS 'kz[Long column name] description';
INSERT INTO golden_x.names VALUES (1, 'A', '𠮷野家 한 ①', 'x', '東京都', ST_Transform('SRID=4326;POINT(139.7 35.6)'::geometry, 6677));
-- text and a geometry over the cell limit (32,767 characters)
CREATE TABLE golden_x.long_values (id int PRIMARY KEY, t text, geom geometry(Polygon, 4326));
INSERT INTO golden_x.long_values VALUES (1, repeat('あ', 40000), ST_Buffer('SRID=4326;POINT(139.7 35.6)'::geometry, 0.01, 1000)), (2, 'short', 'SRID=4326;POLYGON((139 35,140 35,140 36,139 35))');
-- values that do not fit the type (BC date, NaN; read_xlsx decides the type from the first row, so ordinary values come first)
CREATE TABLE golden_x.odd (id int PRIMARY KEY, d date, n numeric);
INSERT INTO golden_x.odd VALUES (1, '2026-10-31', 1.5), (2, '0044-03-15 BC', 'NaN');
-- over the row limit (xlsx sheets are split)
CREATE TABLE golden_x.many AS SELECT g AS n FROM pg_catalog.generate_series(1, ${MANY_ROWS}) g;
-- column names unusable in XML (GPX, KML, GML; GDAL puts them into element and attribute names as they are)
CREATE TABLE golden_x.xml_names (id int PRIMARY KEY, "a b<c>&" int, "x""y" text, "1st" int, geom geometry(Point, 4326));
INSERT INTO golden_x.xml_names VALUES (1, 1, '</ogr:x><evil/>', 2, 'SRID=4326;POINT(139.7 35.6)');
-- custom SRID (the srtext of spatial_ref_sys is passed to DuckDB)
DO $$
DECLARE s text;
BEGIN
    SELECT extnamespace::regnamespace::text INTO s FROM pg_extension WHERE extname = 'postgis';
    EXECUTE format('INSERT INTO %s.spatial_ref_sys (srid, auth_name, auth_srid, srtext, proj4text) VALUES (${CUSTOM_SRID}, %L, ${CUSTOM_SRID}, %L, %L)',
        s, 'GOLDEN', '${CUSTOM_SRTEXT}', '${CUSTOM_PROJ4}');
END $$;
CREATE TABLE golden_x.custom_crs (id int PRIMARY KEY, geom geometry(Point, ${CUSTOM_SRID}));
INSERT INTO golden_x.custom_crs VALUES (1, ST_Transform('SRID=4326;POINT(139.7 35.6)'::geometry, ${CUSTOM_SRID}));
-- areas (Chiyoda, Shinjuku, Osaka, both sides of the antimeridian, on the equator)
CREATE TABLE golden_x.places (id int PRIMARY KEY, name text, geom geometry(Point, 4326), geom6677 geometry(Point, 6677));
INSERT INTO golden_x.places VALUES
    (1, '千代田区', 'SRID=4326;POINT(139.7536 35.6940)', NULL), (2, '新宿区', 'SRID=4326;POINT(139.7036 35.6938)', NULL),
    (3, '大阪市', 'SRID=4326;POINT(135.5023 34.6937)', NULL), (4, 'East edge', 'SRID=4326;POINT(179.5 -16.5)', NULL),
    (5, 'West edge', 'SRID=4326;POINT(-179.5 -16.5)', NULL), (6, 'Equator', 'SRID=4326;POINT(0 0)', NULL), (7, 'No geometry', NULL, NULL);
UPDATE golden_x.places SET geom6677 = ST_Transform(geom, 6677) WHERE id <= 2;
-- reference data boundaries (N03-shaped columns); Chiyoda (13101) gets a large rectangle that also contains the Shinjuku point (to tell it apart from the master's shape)
CREATE TABLE golden_x.n03 (municipality_code text, prefecture_name text, municipality_name text, ward_name text, geom geometry(MultiPolygon, 6668));
INSERT INTO golden_x.n03 VALUES ('13101', '東京都', '千代田区', NULL, 'SRID=6668;MULTIPOLYGON(((139.69 35.68,139.77 35.68,139.77 35.70,139.69 35.70,139.69 35.68)))');
GRANT SELECT ON golden_x.n03 TO kazamap_app, golden_x_user;
GRANT SELECT ON golden_x.mixed, golden_x.only_points, golden_x.places, golden_x.v, golden_x.v_write, golden_x.slow, golden_x.names, golden_x.long_values, golden_x.odd, golden_x.many, golden_x.custom_crs, golden_x.xml_names
    TO kazamap_app, golden_x_user, golden_x_blind;
GRANT INSERT ON golden_x.log TO kazamap_app, golden_x_user, golden_x_blind;
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
INSERT INTO ${SYSTEM_SCHEMA}.users (uid, role, pg_role, email, display_name) VALUES
    ('${TEST_USER_UID}', 'user', 'golden_x_user', 'export@example.jp', 'export user'),
    ('${OTHER_USER_UID}', 'user', 'golden_x_user', 'other@example.jp', 'other user'),
    ('${ADMIN_USER_UID}', 'admin', NULL, 'admin@example.jp', 'admin');
`

type Actor = { uid: string, role: string, pgRole: string | null, isApi?: boolean }
const USER: Actor = { uid: TEST_USER_UID, role: "user", pgRole: "golden_x_user" }
const OTHER: Actor = { uid: OTHER_USER_UID, role: "user", pgRole: "golden_x_user" }
const ADMIN: Actor = { uid: ADMIN_USER_UID, role: "admin", pgRole: null }
const event = (actor: Actor) => ({ headers: {}, userInfo: { user: actor } })

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const dbConfig = GetConfig("db") as Record<string, any>
const appConfig = GetConfig("app") as Record<string, any>
const sql = async (text: string, values: unknown[] = []) => (await admin.query(text, values)).rows
const result: Record<string, unknown> = {}

let uids = new Map<string, string>()
const uidOf = (name: string) => {
    const uid = uids.get(name)
    if (!uid) { throw new Error(`not scanned: ${name}`) }
    return uid
}

/** Numbers export_id in order of appearance */
const ids = new Map<string, string>()
const idOf = (uid: string) => {
    if (!ids.has(uid)) { ids.set(uid, `<EXPORT ${ids.size + 1}>`) }
    return ids.get(uid)!
}

const run = async (method: string, actor: Actor, routePath: string[] = [], data?: unknown) => {
    const res = await RunService(Services.exports[method], { path: routePath, queryString: {}, data }, event(actor))
    return { status: res.statusCode ?? 200, body: res.body as any, headers: res.headers, text: res.text }
}
const failure = (r: { status: number, body: any }) => ({ status: r.status, reason: r.body?.reason ?? null, ...(r.body?.message ? { message: r.body.message } : {}) })

/** POST /exports (the export_id if 202) */
const post = async (actor: Actor, data: unknown) => {
    const r = await run("post_index", actor, [], data)
    return r.status === 202 ? { status: 202, uid: r.body.rows[0].export_id as string } : failure(r)
}

/** Waits until it finishes (the record's state) */
const waitFinished = async (uid: string, timeoutMs = 60_000) => {
    const end = Date.now() + timeoutMs
    for (;;) {
        const row = await GetExportRow(uid)
        if (row && ["succeeded", "failed", "canceled"].includes(row.status)) { return row }
        if (Date.now() > end) { throw new Error(`export did not finish: ${uid} ${row?.status}`) }
        await new Promise(res => setTimeout(res, 200))
    }
}

/** Turns a record into the golden's shape (uids and times only by shape) */
const recordOf = (body: any) => body && ({
    uid: idOf(body.uid), status: body.status, format: body.format, source_name: body.source_name, file_name: body.file_name,
    file_size: typeof body.file_size === "number" ? "<number>" : body.file_size, row_count: body.row_count,
    warnings: body.warnings, error: body.error,
    // Table uids change on every scan, so use names
    request: {
        ...body.request,
        source: body.request.source.kind === "table"
            ? { ...body.request.source, table_uid: [...uids].find(([, u]) => u === body.request.source.table_uid)?.[0] ?? "<unknown>" }
            : body.request.source,
    },
    times: ["created_at", "updated_at", "started_at", "finished_at", "expires_at"].filter(k => body[k]),
})

/** Writes and waits (the reason on failure; the record on success) */
const exportAndWait = async (actor: Actor, data: Record<string, unknown>) => {
    const posted = await post(actor, data)
    if (posted.status !== 202) { return { posted } }
    await waitFinished((posted as { uid: string }).uid)
    const got = await run("get_index", actor, [(posted as { uid: string }).uid])
    return { uid: (posted as { uid: string }).uid, record: recordOf(got.body.rows[0]) }
}

const table = (name: string, extra: Record<string, unknown> = {}) => ({ kind: "table", table_uid: uidOf(name), ...extra })

/** Reads the finished file back with DuckDB */
const readBack = async (uid: string, format: string) => {
    const file = ExportResultPath(uid, format as any)
    const { instance, connection } = await OpenIngestDuckDB()
    const q = async (s: string) => (await connection.runAndReadAll(s)).getRowObjectsJson()
    const lit = (s: string) => `'${s.replaceAll("'", "''")}'`
    try {
        if (format === "csv") {
            const buf = readFileSync(file)
            return { bom: buf.subarray(0, 3).toString("hex"), text: buf.subarray(3).toString("utf8") }
        }
        if (format === "xlsx") {
            const styles = strFromU8(unzipSync(readFileSync(file))["xl/styles.xml"])
            return {
                formats: [...styles.matchAll(/formatCode="([^"]*)" numFmtId="(\d+)"/g)].map(m => `${m[2]}:${m[1]}`),
                rows: await q(`SELECT * FROM read_xlsx(${lit(file)}, header = true)`),
                types: (await q(`DESCRIBE SELECT * FROM read_xlsx(${lit(file)}, header = true)`)).map((d: any) => `${d.column_name}:${d.column_type}`),
            }
        }
        if (format === "shp") {
            const entries = unzipSync(readFileSync(file))
            const names = Object.keys(entries).sort()
            const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-shp-"))
            for (const n of names) { writeFileSync(path.join(dir, n), entries[n]) }
            const layers: Record<string, unknown> = {}
            for (const n of names.filter(n => n.endsWith(".shp"))) {
                layers[n] = await q(`SELECT * EXCLUDE geom, ST_AsText(geom) AS wkt FROM ST_Read(${lit(path.join(dir, n))})`)
            }
            return { files: names, cpg: names.filter(n => n.endsWith(".cpg")).map(n => strFromU8(entries[n])), layers }
        }
        const meta = await q(`SELECT layers[1].name AS layer, layers[1].geometry_fields[1].crs.auth_code AS crs FROM ST_Read_Meta(${lit(file)})`)
        return {
            meta,
            rows: await q(`SELECT * EXCLUDE geom, ST_AsText(geom) AS wkt FROM ST_Read(${lit(file)})`),
            ...(format === "geojson" ? { head: readFileSync(file, "utf8").slice(0, 120) } : {}),
        }
    } finally {
        connection.closeSync()
        instance.closeSync()
    }
}

/** Reads back the formats of the remaining set (geometry as WKT; a zip is extracted and each file inside is read) */
const readBack2 = async (uid: string, format: string, encoding = "utf-8") => {
    const file = ExportResultPath(uid, format as any)
    const { instance, connection } = await OpenIngestDuckDB()
    const q = async (s: string) => (await connection.runAndReadAll(s)).getRowObjectsJson()
    const lit = (s: string) => `'${s.replaceAll("'", "''")}'`
    const id = (s: string) => `"${s.replaceAll('"', '""')}"`
    const rowsOf = async (from: string) => {
        const cols = await q(`DESCRIBE SELECT * FROM ${from}`) as any[]
        const exprs = cols.map(c => String(c.column_type).startsWith("GEOMETRY") ? `ST_AsText(${id(c.column_name)}) AS ${id(c.column_name)}` : id(c.column_name))
        // Long values (for the cell limit check) are reduced to their length
        return (await q(`SELECT ${exprs.join(", ")} FROM ${from}`) as any[]).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && v.length > 200 ? `<${[...v].length} chars>` : v])))
    }
    const crsOf = async (f: string, layer?: string) => (await q(`SELECT unnest(layers).name AS layer, unnest(layers).geometry_fields[1].crs.auth_code AS crs FROM ST_Read_Meta(${lit(f)})`) as any[])
        .filter(r => !layer || r.layer === layer)
    try {
        if (["csv", "tsv", "pgdump"].includes(format)) {
            const buf = readFileSync(file)
            const bom = buf.subarray(0, 3).toString("hex") === "efbbbf"
            return { bom, text: new TextDecoder(encoding).decode(bom ? buf.subarray(3) : buf) }
        }
        if (format === "json") { return JSON.parse(readFileSync(file, "utf8")) }
        if (["parquet", "geoparquet"].includes(format)) {
            const geo = (await q(`SELECT value FROM parquet_kv_metadata(${lit(file)}) WHERE key = 'geo'`) as any[])[0]?.value
            // BLOB values come back in hex such as \x22
            const crs = geo ? (JSON.parse(String(geo).replace(/\\x([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))) as any).columns : null
            return {
                types: (await q(`DESCRIBE SELECT * FROM read_parquet(${lit(file)})`) as any[]).map(d => `${d.column_name}:${d.column_type}`),
                rows: await rowsOf(`read_parquet(${lit(file)})`),
                ...(crs ? { geo_crs: Object.fromEntries(Object.entries(crs).map(([k, v]: [string, any]) => [k, v.crs?.id ?? null])) } : {}),
            }
        }
        if (format === "xlsx") {
            const sheets = [...strFromU8(unzipSync(readFileSync(file))["xl/workbook.xml"]).matchAll(/<sheet name="([^"]+)"/g)].map(m => m[1])
            const out: Record<string, unknown> = { sheets }
            const zipped = unzipSync(readFileSync(file))
            for (const [index, sheet] of sheets.entries()) {
                const from = `read_xlsx(${lit(file)}, header = true, sheet = ${lit(sheet)})`
                // DuckDB's read_xlsx cannot read a large cell (32,767 characters of a Japanese character is about 98 KB), so look at the length of the string cell in the sheet XML
                if (!await q(`SELECT 1 FROM ${from} LIMIT 1`).then(() => true, () => false)) {
                    const xml = strFromU8(zipped[`xl/worksheets/sheet${index + 1}.xml`])
                    out[sheet] = { inline_lengths: [...xml.matchAll(/<is><t[^>]*>([^<]*)<\/t><\/is>/g)].map(m => [...m[1]].length) }
                    continue
                }
                const count = (await q(`SELECT count(*)::INT AS n FROM ${from}`) as any[])[0].n
                out[sheet] = count > 5 ? { rows: count, first: await q(`SELECT * FROM ${from} LIMIT 1`) } : {
                    types: (await q(`DESCRIBE SELECT * FROM ${from}`) as any[]).map(d => `${d.column_name}:${d.column_type}`),
                    rows: (await q(`SELECT * FROM ${from}`) as any[]).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && v.length > 40 ? `<${v.length} chars>` : v]))),
                }
            }
            return out
        }
        if (["shp", "tab", "filegdb"].includes(format)) {
            const entries = unzipSync(readFileSync(file))
            const names = Object.keys(entries).sort()
            const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-zip-"))
            for (const n of names) {
                mkdirSync(path.dirname(path.join(dir, n)), { recursive: true })
                writeFileSync(path.join(dir, n), entries[n])
            }
            const datasets = format === "filegdb" ? [...new Set(names.map(n => n.split("/")[0]))] : names.filter(n => /\.(shp|tab)$/.test(n))
            const layers: Record<string, unknown> = {}
            for (const n of datasets) {
                // A CP932 Shapefile or MapInfo cannot be read by the bundled GDAL (no iconv), so convert it to GeoJSON with the local ogr2ogr and read that
                if (encoding === "shift_jis") {
                    const json = JSON.parse(execFileSync("ogr2ogr", ["-f", "GeoJSON", "/vsistdout/", path.join(dir, n)], { encoding: "utf8" }))
                    layers[n] = { rows: json.features.map((f: any) => ({ ...f.properties, geometry: f.geometry?.type ?? null })) }
                    continue
                }
                if (format === "filegdb") {
                    // One .gdb can hold several feature classes. ST_Read_Meta does not open a directory, so list them with the local ogrinfo
                    const names = [...execFileSync("ogrinfo", ["-q", path.join(dir, n)], { encoding: "utf8" }).matchAll(/^(?:\d+|Layer): (\S+)/gm)].map(m => m[1])
                    for (const layer of names) {
                        layers[`${n}/${layer}`] = await rowsOf(`ST_Read(${lit(path.join(dir, n))}, layer = ${lit(layer)})`)
                    }
                    continue
                }
                layers[n] = { crs: (await crsOf(path.join(dir, n)))[0]?.crs ?? null, rows: await rowsOf(`ST_Read(${lit(path.join(dir, n))})`) }
            }
            return {
                files: format === "filegdb" ? datasets : names,
                ...(format === "shp" ? { cpg: names.filter(n => n.endsWith(".cpg")).map(n => strFromU8(entries[n])) } : {}),
                ...(format === "tab" ? { charset: names.filter(n => n.endsWith(".tab")).map(n => /!charset (\S+)/.exec(strFromU8(entries[n]))?.[1]) } : {}),
                layers,
            }
        }
        if (format === "gpx") {
            const out: Record<string, unknown> = {}
            for (const layer of ["waypoints", "tracks"]) {
                out[layer] = await q(`SELECT ST_AsText(geom) AS wkt FROM ST_Read(${lit(file)}, layer = ${lit(layer)})`)
            }
            out.extensions = [...readFileSync(file, "utf8").matchAll(/<ogr:(\w+)>([^<]*)</g)].map(m => `${m[1]}=${m[2]}`)
            return out
        }
        const first = (await crsOf(file))[0]
        return {
            crs: first?.crs ?? null,
            rows: await rowsOf(`ST_Read(${lit(file)})`),
            ...(format === "kml" ? { coordinates: [...readFileSync(file, "utf8").matchAll(/<coordinates>([^<]*)</g)].map(m => m[1]) } : {}),
        }
    } finally {
        connection.closeSync()
        instance.closeSync()
    }
}

/** Waits until it starts running, then cancels (DELETE once it is running) */
const cancelRunning = async (actor: Actor, uid: string) => {
    const end = Date.now() + 30_000
    while ((await GetExportRow(uid))?.status !== "running") {
        if (Date.now() > end) { throw new Error("export did not start") }
        await new Promise(res => setTimeout(res, 100))
    }
    // Waits a little until COPY starts flowing (stops inside pg_sleep)
    await new Promise(res => setTimeout(res, 1500))
    const started = Date.now()
    const del = await run("delete_index", actor, [uid])
    const row = await waitFinished(uid, 20_000)
    const stopped = Date.now() - started
    // The row is marked first and the worker removes the folder afterwards, so give it a moment
    const removeBy = Date.now() + 10_000
    while (existsSync(ExportTempDir(uid)) && Date.now() < removeBy) { await new Promise(res => setTimeout(res, 100)) }
    return { delete: del.status, status: row.status, error: row.error, stopped_within_10s: stopped < 10_000, temp_dir_removed: !existsSync(ExportTempDir(uid)) }
}

/** Writes and waits, and reads the file back on success (the shape used for query results, layers and ranges) */
const p3 = async (actor: Actor, data: Record<string, unknown>) => {
    const r = await exportAndWait(actor, data)
    if (!r.uid) { return r.posted }
    const record = r.record as any
    return { ...record, ...(record.status === "succeeded" ? { file: await readBack2(r.uid, record.format) } : {}) }
}
const query = (text: string, extra: Record<string, unknown> = {}) => ({ kind: "query", sql: text, ...extra })
const layer = (uid: string) => ({ kind: "layer", layer_uid: uid })
const logCount = async () => Number((await sql("SELECT count(*) AS n FROM golden_x.log"))[0].n)
const addLayer = (uid: string, owner: string, name: string, kind: "table" | "query", values: { table?: string, query?: string, search_path?: string[], filter?: unknown }) =>
    sql(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, table_uid, query, search_path, pg_role, geom_column, properties)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'golden_x_user', '{"geom_column": "geom"}', $8::json)`,
    [uid, owner, name, kind, values.table ? uidOf(values.table) : null, values.query ?? null, values.search_path ?? null, JSON.stringify(values.filter ? { filter: values.filter } : {})])

/** Setup (schema, roles, scan, worker) -> body -> cleanup. The body receives the audit-log collector */
export const WithDataExport = async (body: (ctx: { audits: ReturnType<typeof captureAuditLogs> }) => Promise<void>) => {
    try {
        await admin.query(CLEANUP_SQL)
        await admin.query(resetSql(ROLES))
        await admin.query(SETUP_SQL)
        await GetDataExportQueue().obliterate({ force: true })
        const scan = await RunService(Services.tables.post_scan, { path: [], queryString: {} }, event(ADMIN)) as any
        if ((scan.statusCode ?? 200) !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan.body)}`) }
        uids = new Map((await sql(`SELECT table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_x'`)).map(r => [r.name, r.uid]))
        if (!await StartDataExport()) { throw new Error("worker did not start") }
        const audits = captureAuditLogs()
        await body({ audits })
    } finally {
        await CloseDataExportQueue().catch(e => console.error("[GOLDEN] queue close failed", e))
        await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
        await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
        await admin.end()
        // Leaving the shared Redis connection open keeps the process alive after the test ends
        await (await import("kazamap-shared/helpers/redis")).Close().catch(() => undefined)
        await Close()
    }
}

export type { Actor }
export {
    HERE,
    LOGIN_PASSWORD,
    Services,
    Close,
    GetConfig,
    StartDataExport,
    CleanupDataExports,
    CloseDataExportQueue,
    GetDataExportQueue,
    ExportResultPath,
    ExportTempDir,
    GetExportRow,
    RewriteXlsxStylesXml,
    ExportCastExpr,
    SanitizeExportName,
    OpenIngestDuckDB,
    ParseDataExportRequest,
    ReadExportToCsv,
    CountExportRegions,
    ROLES,
    OTHER_USER_UID,
    ADMIN_USER_UID,
    CUSTOM_SRID,
    CUSTOM_SRTEXT,
    CUSTOM_PROJ4,
    MANY_ROWS,
    CLEANUP_SQL,
    SETUP_SQL,
    USER,
    OTHER,
    ADMIN,
    event,
    admin,
    dbConfig,
    appConfig,
    sql,
    result,
    uidOf,
    idOf,
    run,
    failure,
    post,
    waitFinished,
    recordOf,
    exportAndWait,
    table,
    readBack,
    readBack2,
    cancelRunning,
    p3,
    query,
    layer,
    logCount,
    addLayer,
}
