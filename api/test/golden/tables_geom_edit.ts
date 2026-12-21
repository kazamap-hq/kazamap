// Golden test for editing geometry on the map.
//   GET  /tables/:uid/rows/:pk/geom/:column   the geometry of the row being edited (GeoJSON, hash, vertex count)
//   POST /tables/:uid/rows                    saves with GeoJSON on a geometry column (conflicts by hash; invalid geometry is rejected)
//
// Creates schema golden_g in the test DB and scans it. Written results are re-read as superuser to verify.
// For append's _live, the base and _live are made with the same DDL as import (BuildLiveDdl), and tables_info is rewritten to the imported shape.
//
//   cd api && npx tsx test/golden/tables_geom_edit.ts

import "ansuko/plugins/prototype"
import _ from "ansuko"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tables_geom_edit.golden.json")

setupConfig({ tile_server_endpoint: "/tiles" })
process.env.TILE_SERVER_INTERNAL_URL = "http://127.0.0.1:9"
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { BuildLiveDdl } = await import("@src/manager/ingest/write")

const ROLES = ["golden_reader", "golden_colreader", "golden_owner"]
const MEMBERSHIP = ["golden_reader", "golden_colreader"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_g CASCADE;
DO $$
DECLARE r text;
BEGIN
    FOREACH r IN ARRAY ARRAY[${MEMBERSHIP.map(r => `'${r}'`).join(",")}] LOOP
        IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                   WHERE g.rolname = r AND u.rolname = 'kazamap_app') THEN
            EXECUTE format('REVOKE %I FROM kazamap_app', r);
        END IF;
    END LOOP;
END $$;
`

// Default values for version and entity IDs (stand-ins for the import's UID functions; values are not put in the golden).
const RANDOM_ID = "substr(md5(random()::text || clock_timestamp()::text), 1, 19)"

const SETUP_SQL = `
CREATE SCHEMA golden_g AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_g TO kazamap_app, golden_reader, golden_colreader;
SET ROLE golden_owner;

-- pt: Point 4326, mp: MultiPolygon 6677 (values change on a round trip), anyg: type Geometry (checked per value), pz: PointZ (not editable), nosrid: no type modifier (SRID is sampled; not editable)
CREATE TABLE golden_g.shapes (
    id int PRIMARY KEY,
    name text,
    pt geometry(Point, 4326),
    mp geometry(MultiPolygon, 6677),
    anyg geometry(Geometry, 4326),
    pz geometry(PointZ, 4326),
    nosrid geometry
);
INSERT INTO golden_g.shapes VALUES
 (1, 'ok', 'SRID=4326;POINT(139.7 35.68)',
  ST_Transform(ST_GeomFromText('MULTIPOLYGON(((139.70 35.68, 139.71 35.68, 139.71 35.69, 139.70 35.69, 139.70 35.68)))', 4326), 6677),
  'SRID=4326;LINESTRING(139.7 35.68, 139.71 35.69)', 'SRID=4326;POINT Z (139.7 35.68 10)', 'SRID=4326;POINT(139.7 35.68)'),
 (2, 'collection', NULL, NULL, 'SRID=4326;GEOMETRYCOLLECTION(POINT(1 1), LINESTRING(0 0, 1 1))', NULL, NULL),
 (3, 'other srid', NULL, NULL, NULL, NULL, 'SRID=6677;POINT(1 1)'),
 (4, 'many vertices', NULL, NULL, ST_Buffer(ST_SetSRID(ST_Point(139, 35), 4326), 0.01, 2600), NULL, NULL),
 (6, 'null', NULL, NULL, NULL, NULL, NULL);

-- A base shaped like an append import (kz_ columns). _live is made with BuildLiveDdl
CREATE TABLE golden_g.logs (
    kz_id CHAR(19) NOT NULL DEFAULT ${RANDOM_ID},
    kz_uid CHAR(19) NOT NULL DEFAULT ${RANDOM_ID},
    kz_created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    kz_deleted_at TIMESTAMPTZ,
    kz_created_user_uid CHAR(19),
    v text,
    geom geometry(Point, 4326),
    PRIMARY KEY (kz_id)
);
INSERT INTO golden_g.logs (kz_uid, v, geom) VALUES ('LOG0-0000-0000-0001', 'first', 'SRID=4326;POINT(139 35)');
RESET ROLE;
`

type Query = Record<string, string>
const user = (pgRole: string | null) => ({ userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })

const call = async (method: string, pgRole: string | null, routePath: string[], queryString: Query = {}, data?: unknown) => {
    const def = Services.tables[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, queryString, data }, user(pgRole))
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null, ...(body?.detail ? { detail: body.detail } : {}), ...(body?.message ? { message: body.message } : {}) }
        : { status: 200, ...body.rows[0] }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

let uids = new Map<string, string>()
const uidOf = (name: string) => {
    const uid = uids.get(name)
    if (!uid) { throw new Error(`not scanned: ${name}`) }
    return uid
}
const key = (...values: string[]) => JSON.stringify(values)
const getGeom = (table: string, k: string, column: string, pgRole: string | null = null) =>
    call("get_index", pgRole, [uidOf(table), "rows", encodeURIComponent(k), "geom", encodeURIComponent(column)])
const save = (table: string, data: unknown, pgRole: string | null = null) => call("post_index", pgRole, [uidOf(table), "rows"], {}, data)
const sql = async (text: string) => (await admin.query(text)).rows
const shapes = "golden_g.shapes"

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    for (const ddl of BuildLiveDdl("golden_g", "logs", "logs_live", ["v", "geom"], ["geom"])) { await admin.query(ddl) }
    await admin.query(`
        ALTER MATERIALIZED VIEW golden_g.logs_live OWNER TO golden_owner;
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA golden_g TO kazamap_app;
        GRANT SELECT ON golden_g.shapes TO golden_reader;
        GRANT SELECT (id, name, pt) ON golden_g.shapes TO golden_colreader;
        GRANT ${MEMBERSHIP.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
        -- Only the owner can REFRESH _live. Makes kazamap_app a member of the owner (an import uses the owner's role)
        GRANT golden_owner TO kazamap_app WITH INHERIT TRUE;`)
    const scan = await call("post_scan", null, [])
    if (scan.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan)}`) }
    uids = new Map((await admin.query(`
        SELECT table_schema || '.' || table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_g'`))
        .rows.map(r => [r.name, r.uid]))
    // Makes the shape of an imported append table (type = kazamap; _live points at the base).
    await admin.query(`
        UPDATE ${SYSTEM_SCHEMA}.tables_info SET type = 'kazamap' WHERE uid IN ($1, $2);
        UPDATE ${SYSTEM_SCHEMA}.tables_info SET has_live = true, live_uid = $2 WHERE uid = $1;
        REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.tables_info_live;`.replace(/\$1/g, `'${uidOf("golden_g.logs")}'`).replace(/\$2/g, `'${uidOf("golden_g.logs_live")}'`))

    result["00 scanned geometry columns"] = (await sql(`SELECT geom_columns FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_g' AND table_name = 'shapes'`))[0].geom_columns

    // ---- 1. Fetching the geometry ----
    result["01 fetch"] = {
        "Point 4326": await getGeom(shapes, key("1"), "pt"),
        "MultiPolygon 6677 -> GeoJSON in 4326 (9 decimal places)": await getGeom(shapes, key("1"), "mp"),
        "LineString in a Geometry-typed column": await getGeom(shapes, key("1"), "anyg"),
        "NULL": await getGeom(shapes, key("6"), "pt"),
        "PointZ column -> not_editable_geom (z_m)": await getGeom(shapes, key("1"), "pz"),
        "Geometry-typed column, GeometryCollection -> unsupported_type": await getGeom(shapes, key("2"), "anyg"),
        "column without a type modifier (SRID is sampled) -> not_editable_geom (unknown_srid)": await getGeom(shapes, key("1"), "nosrid"),
        "column without a type modifier, value with a different SRID -> same": await getGeom(shapes, key("3"), "nosrid"),
        "vertex count over the limit -> 413": await getGeom(shapes, key("4"), "anyg"),
        "no such row -> 404": await getGeom(shapes, key("999"), "pt"),
        "non-geometry column -> invalid_column": await getGeom(shapes, key("1"), "name"),
        "no such column -> invalid_column": await getGeom(shapes, key("1"), "nope"),
        "malformed key -> invalid_key": await getGeom(shapes, "1", "pt"),
        "role with only column-level SELECT -> 404 (without table-level SELECT the table is not visible, same as read_roles in the list)": await getGeom(shapes, key("1"), "pt", "golden_colreader"),
    }

    // ---- 2. Save (round trip, move, wrap in Multi, NULL, add) ----
    const mp1 = await getGeom(shapes, key("1"), "mp")
    const roundTrip = await save(shapes, { updates: [{ key: key("1"), set: { mp: mp1.geojson }, old: { mp: mp1.hash } }] })
    const pt1 = await getGeom(shapes, key("1"), "pt")
    const moved = await save(shapes, { updates: [{ key: key("1"), set: { pt: { type: "Point", coordinates: [139.8, 35.7] } }, old: { pt: pt1.hash } }] })
    const wrapped = await save(shapes, {
        updates: [{ key: key("6"), set: { mp: { type: "Polygon", coordinates: [[[139.7, 35.6], [139.71, 35.6], [139.71, 35.61], [139.7, 35.6]]] } }, old: { mp: null } }],
    })
    result["02 save"] = {
        "send the fetched shape and hash as they are (6677 round trip)": roundTrip,
        "round-trip error (Hausdorff distance < 1mm; type and SRID stay as the column's)": (await sql(`SELECT ST_HausdorffDistance(mp, ST_Transform(ST_GeomFromText(
            'MULTIPOLYGON(((139.70 35.68, 139.71 35.68, 139.71 35.69, 139.70 35.69, 139.70 35.68)))', 4326), 6677)) < 0.001 AS within_1mm,
            GeometryType(mp) AS type, ST_SRID(mp) AS srid FROM golden_g.shapes WHERE id = 1`))[0],
        "move a point": moved,
        "the moved point": (await sql("SELECT ST_AsText(pt) AS pt FROM golden_g.shapes WHERE id = 1"))[0].pt,
        "Polygon for a MultiPolygon column -> wrapped with ST_Multi": wrapped,
        "the wrapped shape": (await sql("SELECT GeometryType(mp) AS type, ST_SRID(mp) AS srid, ST_NumGeometries(mp) AS parts FROM golden_g.shapes WHERE id = 6"))[0],
        "set to NULL": await save(shapes, { updates: [{ key: key("6"), set: { mp: null }, old: { mp: (await getGeom(shapes, key("6"), "mp")).hash } }] }),
        "result of setting NULL": (await sql("SELECT mp IS NULL AS is_null FROM golden_g.shapes WHERE id = 6"))[0],
        "add a row with shapes": await save(shapes, { inserts: [{ values: { id: 10, name: "new", pt: { type: "Point", coordinates: [140, 36] }, anyg: { type: "MultiPoint", coordinates: [[1, 2], [3, 4]] } } }] }),
        "the added row": (await sql("SELECT ST_AsEWKT(pt) AS pt, ST_AsEWKT(anyg) AS anyg FROM golden_g.shapes WHERE id = 10"))[0],
    }

    // ---- 3. Conflicts (compared by hash) ----
    const before = await getGeom(shapes, key("1"), "pt")
    await admin.query("UPDATE golden_g.shapes SET pt = 'SRID=4326;POINT(1 1)' WHERE id = 1")
    result["03 conflicts"] = {
        "rewritten on another connection after the fetch -> 409 (current is the present row)": await save(shapes, { updates: [{ key: key("1"), set: { pt: { type: "Point", coordinates: [2, 2] } }, old: { pt: before.hash } }] }),
        "old is null (it was NULL when read) but a value exists -> 409": await save(shapes, { updates: [{ key: key("1"), set: { pt: { type: "Point", coordinates: [2, 2] } }, old: { pt: null } }] }),
        "not rewritten": (await sql("SELECT ST_AsText(pt) AS pt FROM golden_g.shapes WHERE id = 1"))[0].pt,
    }

    // ---- 4. Rejecting invalid geometry and values ----
    const bowtie = { type: "MultiPolygon", coordinates: [[[[139.7, 35.6], [139.71, 35.61], [139.71, 35.6], [139.7, 35.61], [139.7, 35.6]]]] }
    const old1 = { mp: (await getGeom(shapes, key("1"), "mp")).hash }
    const upd = (set: Record<string, unknown>, old: Record<string, unknown> = old1) => save(shapes, { updates: [{ key: key("1"), set, old }] })
    result["04 rejection"] = {
        "self-intersection (bowtie) -> invalid_value, invalid_geometry": await upd({ mp: bowtie }),
        "not rewritten": (await sql("SELECT ST_IsValid(mp) AS valid FROM golden_g.shapes WHERE id = 1"))[0],
        "unclosed ring -> invalid_geometry (cannot build the GeoJSON)": await upd({ mp: { type: "Polygon", coordinates: [[[139.7, 35.6], [139.71, 35.6], [139.71, 35.61]]] } }),
        // A geometry moved across the 180-degree meridian has longitudes outside +-180.
        "longitude beyond 180 -> invalid_value": await upd({ mp: { type: "Polygon", coordinates: [[[499.7, 35.6], [499.71, 35.6], [499.71, 35.61], [499.7, 35.6]]] } }),
        // Geometry validation is done in one statement. If only the 2nd is invalid, its position is returned.
        "2nd of a batch is self-intersecting -> index 1": await save(shapes, { inserts: [
            { values: { mp: { type: "Polygon", coordinates: [[[139.7, 35.6], [139.71, 35.6], [139.71, 35.61], [139.7, 35.6]]] } } },
            { values: { mp: bowtie } },
        ] }),
        // If the 2nd cannot be made (the whole statement fails), rerun one by one to find which.
        "2nd of a batch is unclosed -> index 1": await save(shapes, { inserts: [
            { values: { mp: { type: "Polygon", coordinates: [[[139.7, 35.6], [139.71, 35.6], [139.71, 35.61], [139.7, 35.6]]] } } },
            { values: { mp: { type: "Polygon", coordinates: [[[139.7, 35.6], [139.71, 35.6], [139.71, 35.61]]] } } },
        ] }),
        "rejected batches were not inserted": (await sql("SELECT count(*)::int AS n FROM golden_g.shapes"))[0],
        "3D coordinates": await upd({ mp: { type: "Polygon", coordinates: [[[139.7, 35.6, 1], [139.71, 35.6, 1], [139.71, 35.61, 1], [139.7, 35.6, 1]]] } }),
        "sent a Feature": await upd({ mp: { type: "Feature", geometry: bowtie, properties: {} } }),
        "unknown key (crs)": await upd({ mp: { ...bowtie, crs: { type: "name" } } }),
        "coordinates are strings": await upd({ mp: { type: "Polygon", coordinates: [[["139.7", "35.6"]]] } }),
        "empty coordinates": await upd({ mp: { type: "MultiPolygon", coordinates: [] } }),
        "GeometryCollection": await upd({ mp: { type: "GeometryCollection", geometries: [] } }),
        "WKT string": await upd({ mp: "MULTIPOLYGON(((0 0, 1 0, 1 1, 0 0)))" }),
        "vertex count over the limit": await upd({ anyg: { type: "LineString", coordinates: _.range(0, 10_001).map(i => [139 + i * 1e-6, 35]) } }, { anyg: (await getGeom(shapes, key("1"), "anyg")).hash }),
        "old is not shaped like a hash": await upd({ mp: mp1.geojson }, { mp: "abc" }),
        "LineString for a Point column -> type mismatch (PG class 22)": await upd({ pt: { type: "LineString", coordinates: [[0, 0], [1, 1]] } }, { pt: (await getGeom(shapes, key("1"), "pt")).hash }),
        "PointZ column -> not_editable_column": await upd({ pz: { type: "Point", coordinates: [1, 1] } }, { pz: null }),
        "column without a type modifier (SRID is sampled) -> not_editable_column": await upd({ nosrid: { type: "Point", coordinates: [1, 1] } }, { nosrid: null }),
        "role with SELECT only -> 403": await save(shapes, { updates: [{ key: key("1"), set: { mp: mp1.geojson }, old: old1 }] }, "golden_reader"),
    }

    // ---- 5. append's _live (INSERT a version into the base and REFRESH) ----
    const live = "golden_g.logs_live"
    const lk = key("LOG0-0000-0000-0001")
    const g0 = await getGeom(live, lk, "geom")
    const versions = async () => (await sql(`SELECT v, ST_AsText(geom) AS geom, kz_deleted_at IS NULL AS live FROM golden_g.logs ORDER BY kz_created_at`))
    result["05 append's _live"] = {
        "fetch": g0,
        "move the shape": await save(live, { updates: [{ key: lk, set: { geom: { type: "Point", coordinates: [139.5, 35.5] } }, old: { geom: g0.hash } }] }),
        "versions (base)": await versions(),
        "_live (after REFRESH)": (await sql("SELECT v, ST_AsText(geom) AS geom FROM golden_g.logs_live"))[0],
        "with an old hash -> 409": await save(live, { updates: [{ key: lk, set: { geom: { type: "Point", coordinates: [1, 1] } }, old: { geom: g0.hash } }] }),
        "change only attributes -> the shape is copied from the latest version": await save(live, { updates: [{ key: lk, set: { v: "second" }, old: { v: "first" } }] }),
        "versions (base, after the 2nd save)": await versions(),
        // Even if the clock went back and the latest version's time is ahead, the next version gets a later time and shows up in _live.
        "change attributes after moving the latest version's time 1 hour ahead": await sql("UPDATE golden_g.logs SET kz_created_at = kz_created_at + interval '1 hour' WHERE kz_created_at = (SELECT max(kz_created_at) FROM golden_g.logs)")
            .then(() => save(live, { updates: [{ key: lk, set: { v: "third" }, old: { v: "second" } }] })),
        "shows up in _live (even if the clock went back)": (await sql("SELECT v FROM golden_g.logs_live"))[0],
        "coordinate is not a finite number (1e400 becomes null in JSON) -> invalid_value": await save(live, { updates: [{ key: lk, set: { geom: { type: "Point", coordinates: [1e400, 0] } }, old: { geom: null } }] }),
    }
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query("REVOKE golden_owner FROM kazamap_app").catch(() => undefined)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.end()
    await Close()
}

// Hide the version ID (random default) and the version time (shown in append conflicts' "current row").
compareGolden(GOLDEN_PATH, JSON.parse(JSON.stringify(result)
    .replace(/"[0-9a-f]{19}"/g, '"<id>"')
    .replace(/"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?\+00"/g, '"<time>"')))
