// Golden test for geometry guessing and adding geometry afterwards.
//
// - shared/ingest/geometry_guess.ts: column guessing (lat/lon and XY column names and value ranges, WKT / WKB / GeoJSON strings)
// - shared/ingest/srid.ts: text hints and scoring of SRID candidates (conversion by @duckdb/node-api; same SQL as the web UI's DuckDB-WASM)
// - read.ts wkb / geojson
// - POST /tables/:uid/geometry (xy / wkt / wkb / geojson, deciding the native SRID, rebuilding append's _live, what is rejected)
// - GET /tables/:uid/sample
//
//   cd api && npm run test:golden
//
// Creates and drops schema golden_g. Imported tables are made like the import (registerTables in write.ts): a row with type = 'kazamap' goes into tables_info first, then the scan.
// uids are not kept in the golden.

import "ansuko/plugins/prototype"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, packGoldenPath, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = packGoldenPath(path.join(HERE, "tables_geometry.golden.json"))

setupConfig({})

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { GuessGeometry } = await import("kazamap-shared/ingest/geometry_guess")
const {
    SridCandidates, SridCandidateKey, SridStatsSql, ToSridStats, ScoreSridCandidates, IsDegreeValues, CountSubdivisions, SridHintsFromText,
    MergeSridHints, EMPTY_SRID_HINTS, DescribeSrid,
} = await import("kazamap-shared/ingest/srid")
const { ParseImportPlan, ParseTableGeometryRequest } = await import("kazamap-shared/types/import")
const { GenerateUids } = await import("kazamap-shared/uid")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { ReadSource } = await import("@src/manager/ingest/read")
const { BuildLiveDdl } = await import("@src/manager/ingest/write")

const OWNER = "golden_gowner"
const READER = "golden_greader"
const ROLES = [OWNER, READER]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_g CASCADE;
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
`

// A Tokyo point in zone 9 (EPSG:6677): x = east (m), y = north (m).
const UID = (i: number) => `GOLD-GEOM-ROW${String(i).padStart(4, "0")}`
const SETUP_SQL = `
CREATE SCHEMA golden_g AUTHORIZATION ${OWNER};
GRANT USAGE ON SCHEMA golden_g TO ${READER}, kazamap_app;
SET ROLE ${OWNER};
CREATE TABLE golden_g.pts (
    kz_uid CHAR(19) PRIMARY KEY, name text, x text, y double precision, wkt text, gj text, wkbhex text, wkbbin bytea
);
INSERT INTO golden_g.pts VALUES
    ('${UID(1)}', 'Tokyo Station', '-5000', -35000, 'POINT(139.767 35.681)', '{"type":"Point","coordinates":[139.767,35.681]}',
     '0101000020E6100000F4FDD478E97A6140894160E5D0D64140', '\\x0101000000F4FDD478E97A6140894160E5D0D64140'),
    ('${UID(2)}', 'Imperial Palace', ' -6000 ', -34500, 'SRID=4326;POINT(139.752 35.685)', '{"type":"LineString","coordinates":[[139.75,35.68],[139.76,35.69]]}',
     NULL, NULL),
    ('${UID(3)}', 'not a number', 'abc', NULL, '', NULL, 'zz', NULL),
    ('${UID(4)}', 'empty', NULL, NULL, NULL, '', NULL, NULL);
CREATE TABLE golden_g.broken (kz_uid CHAR(19) PRIMARY KEY, wkt text);
INSERT INTO golden_g.broken VALUES ('${UID(1)}', 'POINT(1 2)'), ('${UID(2)}', 'POINT(1 2');
CREATE TABLE golden_g.nosrid (kz_uid CHAR(19) PRIMARY KEY, name text, geom geometry(Point));
INSERT INTO golden_g.nosrid VALUES ('${UID(1)}', 'a', 'POINT(-5000 -35000)'), ('${UID(2)}', 'b', NULL);
CREATE INDEX ON golden_g.nosrid USING gist (geom);
CREATE TABLE golden_g.logs (
    kz_id CHAR(19) PRIMARY KEY, kz_uid CHAR(19) NOT NULL, kz_created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    kz_deleted_at timestamptz, kz_created_user_uid CHAR(19), name text, lon text, lat text
);
INSERT INTO golden_g.logs (kz_id, kz_uid, name, lon, lat) VALUES
    ('GOLD-GEOM-VER00001', '${UID(1)}', '旧', '139.70', '35.60'),
    ('GOLD-GEOM-VER00002', '${UID(1)}', '新', '139.767', '35.681'),
    ('GOLD-GEOM-VER00003', '${UID(2)}', '別', '139.752', '35.685');
CREATE TABLE golden_g.ext (kz_uid CHAR(19) PRIMARY KEY, x text, y text);
GRANT SELECT ON ALL TABLES IN SCHEMA golden_g TO kazamap_app, ${READER};
RESET ROLE;
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
`

type Body = { reason?: string, rows?: any[], detail?: any, message?: string }
const call = async (method: "get_index" | "post_index" | "post_scan", pgRole: string | null, routePath: string[] = [], data: unknown = {}) => {
    const def = Services.tables[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data, queryString: {} }, { userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })
    return { status: res.statusCode ?? 200, body: res.body as Body }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

// ------------------------------------------------------------------ Guessing (shared)
const V = (vs: unknown[]) => vs.map(v => v === null ? null : String(v))
result.guess = {
    xy_names: GuessGeometry([
        { name: "名称", duckType: "VARCHAR", values: V(["a", "b"]) },
        { name: "X座標", duckType: "DOUBLE", values: V([-35000, -36000]) },
        { name: "Y座標", duckType: "DOUBLE", values: V([-5000, -6000]) },
    ]),
    lonlat_japanese: GuessGeometry([
        { name: "所在地_緯度", duckType: "VARCHAR", values: V(["35.6", "35.7", ""]) },
        { name: "所在地_経度", duckType: "VARCHAR", values: V(["139.7", "139.8", null]) },
    ]),
    lonlat_pairs: GuessGeometry([
        { name: "end_lat", duckType: "DOUBLE", values: V([35.7]) },
        { name: "start_lng", duckType: "DOUBLE", values: V([139.7]) },
        { name: "start_lat", duckType: "DOUBLE", values: V([35.6]) },
        { name: "end_lng", duckType: "DOUBLE", values: V([139.8]) },
    ]),
    camel: GuessGeometry([{ name: "siteLongitude", duckType: "DOUBLE", values: V([139.7]) }, { name: "siteLatitude", duckType: "DOUBLE", values: V([35.6]) }]),
    by_range: GuessGeometry([{ name: "a", duckType: "DOUBLE", values: V([35.6, 35.7]) }, { name: "b", duckType: "DOUBLE", values: V([139.7, 139.8]) }]),
    by_range_outside: GuessGeometry([{ name: "a", duckType: "DOUBLE", values: V([1, 2]) }, { name: "b", duckType: "DOUBLE", values: V([3, 4]) }]),
    not_numeric: GuessGeometry([{ name: "lat", duckType: "VARCHAR", values: V(["north", "south"]) }, { name: "lon", duckType: "VARCHAR", values: V(["east", "west"]) }]),
    ewkt: GuessGeometry([{ name: "wkt", duckType: "VARCHAR", values: V(["SRID=6677;POINT(1 2)", "POINT EMPTY"]) }]),
    ewkb: GuessGeometry([{ name: "w", duckType: "VARCHAR", values: V(["0101000020E6100000000000000000F03F0000000000000040"]) }]),
    wkb_blob: GuessGeometry([{ name: "w", duckType: "BLOB", values: V(["0101000000000000000000F03F0000000000000040"]) }]),
    geojson: GuessGeometry([{ name: "g", duckType: "VARCHAR", values: V(['{"type":"Point","coordinates":[1,2]}']) }]),
    // A string geometry takes priority over lat/lon.
    wkt_over_xy: GuessGeometry([
        { name: "lat", duckType: "DOUBLE", values: V([35.6]) }, { name: "lon", duckType: "DOUBLE", values: V([139.7]) },
        { name: "shape", duckType: "VARCHAR", values: V(["MULTIPOLYGON(((0 0,1 0,1 1,0 0)))"]) },
    ]),
    none: GuessGeometry([{ name: "name", duckType: "VARCHAR", values: V(["a"]) }]),
}
result.hints = {
    filename: SridHintsFromText("東京都_平面直角第Ⅸ系_JGD2011.csv"),
    zone_ascii: SridHintsFromText("data_zone09_tokyo.csv"),
    roman: SridHintsFromText("XIII系.csv"),
    prj: SridHintsFromText('PROJCS["JGD_2011_Japan_Zone_9",GEOGCS["GCS_JGD_2011"],AUTHORITY["EPSG","6677"]]'),
    tokyo_datum: SridHintsFromText("日本測地系_緯度経度.csv"),
    no_zone: SridHintsFromText("2025年度系統.csv"),
    romaji: SridHintsFromText("tokyo_9kei_sjis.csv"),
    romaji_not: SridHintsFromText("keiyaku_2019.csv"),
    merged: MergeSridHints(SridHintsFromText("9系.csv"), SridHintsFromText("JGD2000"), EMPTY_SRID_HINTS),
}
result.describe = [4326, 6668, 4301, 6677, 2451, 30169, 6690, 3857, 32654].map(s => ({ srid: s, ...DescribeSrid(s) }))

const { connection: duck } = await OpenIngestDuckDB()
const rank = async (points: [number, number][], ctx: { addresses?: string[], hint?: string, named?: boolean, nearby?: [number, number, number, number][], fixedAxes?: boolean }) => {
    await duck.run("DROP TABLE IF EXISTS pts")
    await duck.run(`CREATE TABLE pts AS SELECT * FROM (VALUES ${points.map(([x, y]) => `(${x}::DOUBLE, ${y}::DOUBLE)`).join(", ")}) t(x, y)`)
    const stats = new Map()
    for (const c of SridCandidates()) {
        stats.set(SridCandidateKey(c), ToSridStats((await duck.runAndReadAll(SridStatsSql("pts", c))).getRowObjectsJS()[0] as Record<string, unknown>))
    }
    const r = ScoreSridCandidates(stats, {
        degreeValues: IsDegreeValues(points.map(([x, y]) => ({ x, y }))),
        subdivisions: CountSubdivisions(ctx.addresses ?? []),
        hints: SridHintsFromText(ctx.hint),
        namedLonLat: ctx.named ?? false,
        nearby: ctx.nearby?.map(b => [b]),
        fixedAxes: ctx.fixedAxes,
    })
    return {
        ambiguous: r.ambiguous,
        estimated: r.estimated,
        top: r.ranked.slice(0, 8).map(c => ({
            key: SridCandidateKey(c), score: Math.round(c.score * 1000) / 1000, variant_of: c.variantOf,
            reasons: c.reasons.map(x => x.kind),
        })),
    }
}
const TOKYO_9KEI: [number, number][] = [[-5000, -35000], [-6000, -36000], [-4000, -34000]]
result.scoring = {
    // Tokyo in zone 9: zones 9, 14 and 19 and their axis swaps tie -> confirm on the map.
    plane_tokyo: await rank(TOKYO_9KEI, { addresses: ["東京都千代田区丸の内"] }),
    // Surveying convention (x = north): the swapped candidate also falls inside Japan.
    plane_swapped: await rank(TOKYO_9KEI.map(([x, y]) => [y, x]), { addresses: ["東京都千代田区"] }),
    // An address in Saitama Prefecture -> zone 9 only.
    plane_saitama: await rank(TOKYO_9KEI, { addresses: ["埼玉県川越市"] }),
    // Zone from the file name.
    plane_hint: await rank(TOKYO_9KEI, { hint: "tokyo_9kei_第9系.csv" }),
    plane_prj: await rank(TOKYO_9KEI, { hint: 'PROJCS["JGD_2011_Japan_Zone_9",AUTHORITY["EPSG","6677"]]' }),
    // Lat/lon (with column names) -> 4326 is clear.
    lonlat_named: await rank([[139.7, 35.6], [139.8, 35.7]], { named: true }),
    // Reversed lat/lon columns -> 4326 with swap.
    lonlat_reversed: await rank([[35.6, 139.7], [35.7, 139.8]], {}),
    // Hint for the Japanese datum.
    lonlat_tokyo: await rank([[139.7, 35.6]], { named: true, hint: "旧日本測地系.csv" }),
    // Outside the range of Japan.
    outside: await rank([[2.35, 48.85]], { named: true }),
    // If the evidence (nearness to other files, division, zone in the file name) points to only one first place, it is decided as estimated (not ambiguous).
    // Near another file (near Tokyo Station): for xy columns the swapped candidate also falls nearby (a difference of tens of km), so confirm on the map.
    plane_nearby: await rank(TOKYO_9KEI, { nearby: [[139.6, 35.5, 139.9, 35.8]] }),
    // .shp (the axis order is fixed): only zone 9 falls nearby -> decided as estimated.
    plane_nearby_fixed_axes: await rank(TOKYO_9KEI, { nearby: [[139.6, 35.5, 139.9, 35.8]], fixedAxes: true }),
    // .shp (the axis order is fixed): swapped candidates are not counted, so division or file-name zone alone decides.
    plane_saitama_fixed_axes: await rank(TOKYO_9KEI, { addresses: ["埼玉県川越市"], fixedAxes: true }),
    plane_hint_fixed_axes: await rank(TOKYO_9KEI, { hint: "tokyo_9kei_第9系.csv", fixedAxes: true }),
    // Tokyo Metropolis has zones 9, 14 and 19 (the evidence does not point to one first place) -> confirm on the map.
    plane_tokyo_fixed_axes: await rank(TOKYO_9KEI, { addresses: ["東京都千代田区丸の内"], fixedAxes: true }),
}

// ------------------------------------------------------------------ wkb / geojson of read.ts
const workDir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-geometry-"))
const csvPath = path.join(workDir, "source.csv")
writeFileSync(csvPath, [
    "name,wkbhex,gj",
    "a,0101000020E6100000F4FDD478E97A6140894160E5D0D64140,\"{\"\"type\"\":\"\"Point\"\",\"\"coordinates\"\":[139.767,35.681]}\"",
    "b,zz,\"{\"\"type\"\":\"\"Poin\"",
    "c,,",
].join("\n") + "\n")
const readWith = async (geometry: unknown) => {
    const parsed = ParseImportPlan({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "s.csv" },
        geometry, target: { schema: "golden_g", table: "t" },
        columns: [{ source: "name", name: "name" }],
    })
    if (!parsed.ok) { return { issues: parsed.issues } }
    const { connection } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })
    try {
        const r = await ReadSource(connection, parsed.plan as any, csvPath, workDir)
        return { geometry: r.geometry, rows: r.rowCount, null_geometry_rows: r.nullGeometryRows }
    } catch (e) {
        return { error: (e as any).reason ?? String(e) }
    } finally {
        connection.closeSync()
    }
}
result.read = {
    wkb_hex: await readWith({ type: "wkb", source: "wkbhex", srid: 4326 }),
    geojson: await readWith({ type: "geojson", source: "gj" }),
}

// ------------------------------------------------------------------ POST /tables/:uid/geometry

await admin.query(resetSql(ROLES))
await admin.query(CLEANUP_SQL)
await admin.query(SETUP_SQL)
// append's _live (same DDL as import). Gives it privileges and a comment to see whether they survive a rebuild.
await admin.query(`SET ROLE ${OWNER}`)
for (const sql of BuildLiveDdl("golden_g", "logs", "logs_live", ["name", "lon", "lat"], [])) { await admin.query(sql) }
await admin.query(`GRANT SELECT ON golden_g.logs_live TO ${READER}, kazamap_app`)
await admin.query(`COMMENT ON MATERIALIZED VIEW golden_g.logs_live IS '最新版'`)
await admin.query("RESET ROLE")

// Registers it as an imported table (same as registerTables in write.ts: insert the type = 'kazamap' row first, then scan).
const imported = ["pts", "broken", "nosrid", "logs", "logs_live"]
const generated = GenerateUids(imported.length)
const uidOf = new Map<string, string>(imported.map((n, i) => [n, generated[i]]))
await admin.query(`
    INSERT INTO ${SYSTEM_SCHEMA}.tables_info (uid, type, table_type, table_schema, table_name, table_oid, has_live, live_uid, is_hidden, created_user_uid)
    SELECT u.uid, 'kazamap', CASE WHEN c.relkind = 'm' THEN 'mview' ELSE 'table' END, 'golden_g', c.relname, c.oid,
           c.relname = 'logs', CASE WHEN c.relname = 'logs' THEN $2 END, false, $3
    FROM unnest($1::text[], $4::text[]) AS u(uid, name)
    JOIN pg_class c ON c.relname = u.name AND c.relnamespace = 'golden_g'::regnamespace`,
[imported.map(n => uidOf.get(n)), uidOf.get("logs_live"), TEST_USER_UID, imported])
const scan = await call("post_scan", null)
if (scan.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan.body)}`) }
const list = await call("get_index", null)
for (const t of list.body.rows ?? []) { if (t.table_schema === "golden_g" && !uidOf.has(t.table_name)) { uidOf.set(t.table_name, t.uid) } }
const uid = (name: string) => uidOf.get(name)!

const post = async (pgRole: string | null, table: string, geometry: unknown) => {
    const res = await call("post_index", pgRole, [uid(table), "geometry"], { geometry })
    if (res.status !== 200) {
        return { status: res.status, reason: res.body?.reason ?? null, ...(res.body?.detail ? { detail: res.body.detail.map((i: any) => i.reason ?? i.code) } : {}) }
    }
    const r = res.body.rows![0]
    return { status: 200, ...r, table_uid: r.table_uid === uid(table === "logs_live" ? "logs" : table), live_uid: r.live_uid ? r.live_uid === uid("logs_live") : null }
}
const columnTypes = async (table: string) => (await admin.query(`
    SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
    WHERE a.attrelid = ('golden_g.' || quote_ident($1))::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [table])).rows
    .map(r => `${r.attname} ${r.type}`)
const geoms = async (table: string, column: string) => (await admin.query(
    `SELECT kz_uid, ST_AsText(ST_SnapToGrid(${pg.escapeIdentifier(column)}, 0.0001)) AS g, ST_SRID(${pg.escapeIdentifier(column)}) AS srid FROM golden_g.${pg.escapeIdentifier(table)} ORDER BY 1`)).rows
const info = async (table: string) => {
    const res = await call("get_index", null, [uid(table)])
    const d = res.body.rows?.[0]
    return d ? { status: d.status, type: d.type, geom_columns: d.geom_columns, has_live: d.has_live } : { status: res.status }
}

const geometry: Record<string, unknown> = {}
geometry.validation = {
    none: ParseTableGeometryRequest({ geometry: { type: "none" } }),
    mesh: ParseTableGeometryRequest({ geometry: { type: "mesh", source: "m" } }),
    native_without_srid: ParseTableGeometryRequest({ geometry: { type: "native", column: "geom" } }),
    reserved: ParseTableGeometryRequest({ geometry: { type: "xy", x: "x", y: "y", srid: 4326, column: "kz_geom" } }),
}
geometry.sample = await (async () => {
    const res = await call("get_index", OWNER, [uid("nosrid"), "sample"])
    return { status: res.status, ...res.body.rows?.[0] }
})()
geometry.not_imported = await post(OWNER, "ext", { type: "xy", x: "x", y: "y", srid: 4326 })
geometry.invalid_request = await post(OWNER, "pts", { type: "mesh", source: "name" })
geometry.column_not_found = await post(OWNER, "pts", { type: "xy", x: "nope", y: "y", srid: 6677 })
geometry.reserved_source = await post(OWNER, "pts", { type: "wkt", source: "kz_uid", srid: 4326, column: "g_kz" })
geometry.permission_denied = await post(READER, "pts", { type: "xy", x: "x", y: "y", srid: 6677 })
geometry.xy = await post(OWNER, "pts", { type: "xy", x: "x", y: "y", srid: 6677 })
geometry.column_exists = await post(OWNER, "pts", { type: "xy", x: "x", y: "y", srid: 6677 })
geometry.wkt = await post(OWNER, "pts", { type: "wkt", source: "wkt", srid: 4326, column: "geom_wkt" })
geometry.geojson = await post(OWNER, "pts", { type: "geojson", source: "gj", column: "geom_gj" })
geometry.wkb_hex = await post(OWNER, "pts", { type: "wkb", source: "wkbhex", srid: 4326, column: "geom_wkbhex" })
geometry.wkb_bytea = await post(OWNER, "pts", { type: "wkb", source: "wkbbin", srid: 4326, column: "geom_wkbbin" })
geometry.pts_columns = await columnTypes("pts")
geometry.pts_values = {
    geom: await geoms("pts", "geom"),
    geom_wkt: await geoms("pts", "geom_wkt"),
    geom_gj: await geoms("pts", "geom_gj"),
    geom_wkbhex: await geoms("pts", "geom_wkbhex"),
    geom_wkbbin: await geoms("pts", "geom_wkbbin"),
}
geometry.pts_info = await info("pts")
// Geocoding is covered by the golden geocode.ts. The default is up to the city level and works without an import, so it returns 200 even without reference data.
// The name column is not an address, so the level is unknown for all 4 rows. The column is aliased and placed after pts's column and value checks so that preconditions such as building geom with xy stay intact.
geometry.geocode_without_import = await post(OWNER, "pts", { type: "geocode", sources: ["name"], column: "geom_geocode" })
geometry.broken = await post(OWNER, "broken", { type: "wkt", source: "wkt", srid: 4326 })
geometry.broken_columns = await columnTypes("broken")
geometry.native_wrong_column = await post(OWNER, "nosrid", { type: "native", column: "name", srid: 6677 })
geometry.nosrid_info_before = await info("nosrid")
geometry.native = await post(OWNER, "nosrid", { type: "native", column: "geom", srid: 6677 })
geometry.native_again = await post(OWNER, "nosrid", { type: "native", column: "geom", srid: 6677 })
geometry.nosrid_columns = await columnTypes("nosrid")
geometry.nosrid_values = await geoms("nosrid", "geom")
geometry.nosrid_info_after = await info("nosrid")
// append: even when called with _live's uid, it adds to the base. UPDATEs all versions and rebuilds _live (privileges, comment and tables_info's uid are carried over).
// The creating role's default privileges (SELECT / INSERT to PUBLIC) are not applied, so the ACL stays the same as before (dropping the schema also drops default privileges).
await admin.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} IN SCHEMA golden_g GRANT SELECT, INSERT ON TABLES TO PUBLIC`)
geometry.append = await post(OWNER, "logs_live", { type: "xy", x: "lon", y: "lat", srid: 4326 })
geometry.append_base_columns = await columnTypes("logs")
geometry.append_live_columns = await columnTypes("logs_live")
geometry.append_base_values = (await admin.query(`SELECT kz_id, name, ST_AsText(geom) AS g FROM golden_g.logs ORDER BY kz_id`)).rows
geometry.append_live_values = (await admin.query(`SELECT kz_uid, name, ST_AsText(geom) AS g FROM golden_g.logs_live ORDER BY kz_uid`)).rows
geometry.append_live_acl = (await admin.query(`
    SELECT a.privilege_type, pg_get_userbyid(a.grantee) AS grantee FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = 'golden_g.logs_live'::regclass ORDER BY 2, 1`)).rows
geometry.append_live_comment = (await admin.query(`SELECT obj_description('golden_g.logs_live'::regclass, 'pg_class') AS c`)).rows[0].c
geometry.append_live_indexes = (await admin.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'golden_g' AND tablename = 'logs_live' ORDER BY 1`)).rows
    .map(r => r.indexdef.replace(/INDEX \S+ ON/, "INDEX ON"))
geometry.append_info = { base: await info("logs"), live: await info("logs_live") }
// A VIEW depending on _live prevents the rebuild (ROLLBACK of everything).
await admin.query(`SET ROLE ${OWNER}; CREATE VIEW golden_g.logs_v AS SELECT * FROM golden_g.logs_live; RESET ROLE`)
geometry.has_dependents = await post(OWNER, "logs", { type: "xy", x: "lon", y: "lat", srid: 4326, column: "geom2" })
geometry.has_dependents_columns = await columnTypes("logs")
result.geometry = geometry

await admin.query(CLEANUP_SQL)
await admin.end()
duck.closeSync()
await Close()
compareGolden(GOLDEN_PATH, result)
process.exit(0)
