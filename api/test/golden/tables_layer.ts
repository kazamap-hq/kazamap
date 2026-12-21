// Golden test for the map-related endpoints.
//   GET  /tables/:uid/rows/:pk        one row (popup)
//   GET  /tables/:uid/rows/:pk/rank   row number under the current sort and filter (jump from map to grid)
//   POST /tables/:uid/layer           layer registration to the tile-server
//
// Creates schema golden_l in the test DB (kazamap_golden) and scans it. A stub tile-server that only records received bodies is started
// and TILE_SERVER_INTERNAL_URL points at it (the real tile-server looks at another DB). The recorded SQL is run as-is
// as superuser, which also checks that the key can be turned back into /rows/:pk. Results are compared with tables_layer.golden.json.
//
//   cd api && npm run test:golden

import "ansuko/plugins/prototype"
import _ from "ansuko"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tables_layer.golden.json")

setupConfig({
    tile_server_endpoint: "/tiles",
    // Use a short rank timeout to check it.
    transaction: { rows: { statement_timeout: "2s", count_statement_timeout: "200ms" } },
})

// ---- tile-server stub: records the body of POST /layers and returns 409 (with the existing row in detail) when the same SQL comes twice ----
// For low-zoom layers: a layer of an overview_me table returns an estimated row count above the threshold. For cache / async (mode: async) registration it
// returns an in-progress response (layer_id and status: building in rows[0]), and GET /layers?ids returns the finished row (status: active).
// POST /layers/:id/refresh records the body. direct returns a row with cache_buster bumped; cache (low-zoom layers) returns an in-rebuild response.
type StubRequest = { sql: string, values: unknown[], geom_column: string, cache_mode: string, mode?: string, tags: string[], pg_role?: string }
const received: StubRequest[] = []
const refreshed: { layer_id: string, body: unknown }[] = []
/** Tags sent to POST /layers/bump. */
const bumpedTags: string[] = []
const layers = new Map<string, Record<string, unknown>>()
const stub = http.createServer((req, res) => {
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
        const send = (status: number, data: unknown) => {
            res.writeHead(status, { "Content-Type": "application/json" })
            res.end(JSON.stringify(data))
        }
        if (req.headers.authorization !== "Bearer golden-tile-key") { return send(401, { result: false, reason: "unauthorized" }) }
        const url = new URL(req.url ?? "/", "http://stub")
        if (req.method === "GET" && url.pathname === "/layers") {
            const ids = (url.searchParams.get("ids") ?? "").split(",")
            return send(200, { result: true, rows: [...layers.values()].filter(r => ids.includes(r.layer_id as string)) })
        }
        // A bump by tag (rebuilding the stages of a saved layer) records only the tags that were sent.
        if (req.method === "POST" && url.pathname === "/layers/bump") {
            bumpedTags.push(JSON.parse(body || "{}").tag)
            return send(200, { result: true, rows: [{ bumped: 0, failed: 0 }] })
        }
        const refresh = url.pathname.match(/^\/layers\/([^/]+)\/refresh$/)
        if (req.method === "POST" && refresh) {
            const id = decodeURIComponent(refresh[1])
            refreshed.push({ layer_id: id, body: JSON.parse(body || "{}") })
            const target = [...layers.values()].find(r => r.layer_id === id)
            if (!target) { return send(404, { result: false, reason: "not_found" }) }
            if (target.status) { return send(200, { result: true, rows: [{ layer_id: id, status: "building" }] }) }
            target.cache_buster = String(Number(target.cache_buster) + 1)
            return send(200, { result: true, rows: [target] })
        }
        if (req.method !== "POST" || url.pathname !== "/layers") { return send(404, {}) }
        const data = JSON.parse(body) as StubRequest
        received.push(data)
        const existing = layers.get(data.sql)
        if (existing) { return send(409, { result: false, rows: [], reason: "layer_id_already_exists", detail: existing }) }
        if (data.sql.includes('"reject_me"')) { return send(422, { result: false, rows: [], reason: "sql_permission_error" }) }
        const id = `layer${layers.size + 1}`
        if (data.cache_mode === "cache") {
            layers.set(data.sql, { layer_id: id, cache_buster: "0", tile_url_template: `/tiles/${id}/{z}/{x}/{y}.pbf`, status: "active", building: false })
            return send(201, { result: true, rows: [{ layer_id: id, status: "building" }] })
        }
        const row = {
            layer_id: id, cache_buster: "3", tile_url_template: `/tiles/${id}/{z}/{x}/{y}.pbf`,
            ...(data.sql.includes("overview_me") ? { row_count_estimate: 100_000 } : {}),
        }
        layers.set(data.sql, row)
        send(201, { result: true, rows: [row] })
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")

const ROLES = ["golden_reader", "golden_writer", "golden_colreader", "golden_blind", "golden_owner"]
const MEMBERSHIP = ["golden_reader", "golden_writer"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_l CASCADE;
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

const SETUP_SQL = `
CREATE SCHEMA golden_l AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_l TO kazamap_app, golden_reader, golden_writer;
SET ROLE golden_owner;

-- Columns for sorting, including PK, Point and NULL
CREATE TABLE golden_l.places (id int PRIMARY KEY, name text, score int, geom geometry(Point, 4326));
INSERT INTO golden_l.places
SELECT g, 'p' || g, CASE WHEN g % 6 = 0 THEN NULL ELSE (g * 13) % 9 END, ST_SetSRID(ST_MakePoint(130 + g * 0.05, 30 + g * 0.03), 4326)
FROM generate_series(1, 240) g;
-- Composite PK and two geometry columns (4326 and 3857)
CREATE TABLE golden_l.comp (a int, b text, v int, geom geometry(LineString, 4326), geom_m geometry(Point, 3857), PRIMARY KEY (a, b));
INSERT INTO golden_l.comp SELECT g % 3, 'k' || lpad(g::text, 3, '0'), g,
    ST_SetSRID(ST_MakeLine(ST_MakePoint(139, 35), ST_MakePoint(139 + g * 0.01, 35.5)), 4326),
    ST_Transform(ST_SetSRID(ST_MakePoint(135 + g * 0.01, 34), 4326), 3857)
FROM generate_series(1, 60) g;
-- No PK -> ctid
CREATE TABLE golden_l.nopk (v int, geom geometry(Polygon, 4326));
INSERT INTO golden_l.nopk SELECT g % 4, ST_SetSRID(ST_MakeEnvelope(140 + g, 36, 140.5 + g, 36.5), 4326) FROM generate_series(1, 30) g;
-- Partitioned table without a PK -> (tableoid, ctid)
CREATE TABLE golden_l.part (d date, v int, geom geometry(Point, 4326)) PARTITION BY RANGE (d);
CREATE TABLE golden_l.part_a PARTITION OF golden_l.part FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE golden_l.part_b PARTITION OF golden_l.part FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
INSERT INTO golden_l.part SELECT '2025-06-01'::date + (g * 3 % 400), g, ST_SetSRID(ST_MakePoint(g, g * 0.5), 4326) FROM generate_series(1, 120) g;
-- VIEW: key_columns is set after the scan / no key
CREATE VIEW golden_l.v_places AS SELECT id, name, geom FROM golden_l.places;
CREATE VIEW golden_l.v_nokey AS SELECT id, geom FROM golden_l.places;
-- SRID is unknown (not in the type, and there are no rows to sample)
CREATE TABLE golden_l.nosrid (id int PRIMARY KEY, geom geometry);
-- Names containing $ and a digit (they pass because values are bound)
CREATE TABLE golden_l."cost$1" (id int PRIMARY KEY, geom geometry(Point, 4326));
INSERT INTO golden_l."cost$1" VALUES (1, 'SRID=4326;POINT(1 1)');
CREATE TABLE golden_l.dollar_col (id int PRIMARY KEY, "g$2" geometry(Point, 4326));
INSERT INTO golden_l.dollar_col VALUES (1, 'SRID=4326;POINT(2 2)');
-- Names containing the same sequences as kazamap's templates (handled as they are). The geometry has no SRID type modifier, so the scan's SRID sampling also runs
CREATE TABLE golden_l."tpl$T{x}" (id int PRIMARY KEY, "k\${prefix}" text, "g\${schema}" geometry(Point));
INSERT INTO golden_l."tpl$T{x}" VALUES (1, 'a', 'SRID=4326;POINT(3 3)'), (2, 'b', 'SRID=4326;POINT(4 4)');
-- Low-zoom layer (the stub returns an estimated row count above the threshold): two clusters of points that fall in the same grid cell, a polygon, NULL and an empty geometry
CREATE TABLE golden_l.overview_me (id int PRIMARY KEY, v int, geom geometry(Geometry, 4326));
INSERT INTO golden_l.overview_me
SELECT g, g % 2, ST_SetSRID(ST_MakePoint(139.7 + g * 0.0001, 35.68 + g * 0.0001), 4326) FROM generate_series(1, 10) g
UNION ALL SELECT g, g % 2, ST_SetSRID(ST_MakePoint(135.5 + (g - 10) * 0.0001, 34.7), 4326) FROM generate_series(11, 16) g
UNION ALL SELECT 17, 1, ST_SetSRID(ST_MakeEnvelope(141, 43, 141.02, 43.02), 4326)
UNION ALL SELECT 18, 0, NULL
UNION ALL SELECT 19, 0, 'SRID=4326;POINT EMPTY';
-- The tile-server returns a permission error (the stub returns 422 sql_permission_error)
CREATE TABLE golden_l.reject_me (id int PRIMARY KEY, geom geometry(Point, 4326));
-- RLS: own rows only
CREATE TABLE golden_l.rls (id int PRIMARY KEY, owner_role text, geom geometry(Point, 4326));
INSERT INTO golden_l.rls VALUES (1, 'golden_reader', 'SRID=4326;POINT(1 1)'), (2, 'golden_writer', 'SRID=4326;POINT(2 2)');
ALTER TABLE golden_l.rls ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON golden_l.rls USING (owner_role = current_user);
-- Column-level GRANT (geom cannot be read)
CREATE TABLE golden_l.colgrant (id int PRIMARY KEY, pub text, geom geometry(Point, 4326));
INSERT INTO golden_l.colgrant VALUES (1, 'p', 'SRID=4326;POINT(1 1)');
-- Columns for reference labels: text, numbers, NULL, a column named like the key property, a second geometry column, and columns named like the ones the tile-server adds in the tile SQL. The column-level GRANT is done at the start of section 09
-- (after the rescan of section 05; read_roles stays as of the scan -> visible, but secret cannot be read)
CREATE TABLE golden_l.labels (id int PRIMARY KEY, pref text, city text, pop int, secret text, "__kazamap_key" text,
    geom geometry(Point, 4326), geom2 geometry(Point, 4326), mvtgeom text, "__kazamap_geom" text);
INSERT INTO golden_l.labels VALUES
    (1, '神奈川県', '横浜市', 3770000, 's1', 'k1', 'SRID=4326;POINT(139.6 35.4)', 'SRID=4326;POINT(139.6 35.4)', 'm1', 'g1'),
    (2, '東京都', NULL, NULL, 's2', 'k2', 'SRID=4326;POINT(139.7 35.7)', NULL, 'm2', 'g2');
-- The count for rank is not in time (the RLS policy is slow)
CREATE TABLE golden_l.slow (id int PRIMARY KEY, geom geometry(Point, 4326));
INSERT INTO golden_l.slow SELECT g, ST_SetSRID(ST_MakePoint(g, 0), 4326) FROM generate_series(1, 300) g;
ALTER TABLE golden_l.slow ENABLE ROW LEVEL SECURITY;
CREATE POLICY slow ON golden_l.slow USING (pg_sleep(0.002) IS NOT NULL);
-- Dropped / renamed after the scan
CREATE TABLE golden_l.dropped (id int PRIMARY KEY, geom geometry(Point, 4326));
CREATE TABLE golden_l.renamed (id int PRIMARY KEY, geom geometry(Point, 4326));

GRANT SELECT ON ALL TABLES IN SCHEMA golden_l TO kazamap_app;
-- Refresh after saving an edit (only for those who can write)
GRANT UPDATE ON golden_l.overview_me TO kazamap_app;
GRANT SELECT ON golden_l.places, golden_l.rls, golden_l.slow, golden_l.colgrant, golden_l.labels TO golden_reader;
GRANT SELECT ON golden_l.rls TO golden_writer;
RESET ROLE;
GRANT ${MEMBERSHIP.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
ANALYZE golden_l.places, golden_l.comp, golden_l.nopk;
`

const AFTER_SCAN_SQL = `
CREATE TEMP TABLE golden_props AS
SELECT * FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_l' AND table_name = 'v_places';
UPDATE golden_props SET properties = '{"key_columns": ["id"]}'::json, created_at = clock_timestamp();
INSERT INTO ${SYSTEM_SCHEMA}.tables_info (uid, structure_hash, created_at, properties, tags, type, table_type, table_schema,
    table_name, table_oid, columns, primary_columns, geom_columns, is_writable, has_live, is_hidden, read_roles, write_roles, status)
SELECT uid, structure_hash, created_at, properties, tags, type, table_type, table_schema,
    table_name, table_oid, columns, primary_columns, geom_columns, is_writable, has_live, is_hidden, read_roles, write_roles, status
FROM golden_props;
DROP TABLE golden_props;
ALTER TABLE golden_l.renamed RENAME TO renamed2;
-- Change to a column-level GRANT after the scan (read_roles stays as of the scan -> visible, but geom cannot be read)
REVOKE SELECT ON golden_l.colgrant FROM golden_reader;
GRANT SELECT (id, pub) ON golden_l.colgrant TO golden_reader;
`

type Query = Record<string, string>
const user = (pgRole: string | null) => ({ userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })

const call = async (method: string, pgRole: string | null, routePath: string[], queryString: Query = {}, data?: unknown) => {
    const def = Services.tables[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, queryString, data }, user(pgRole))
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null }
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
// The router does not decode the path, so pass the value through encodeURIComponent like the web UI.
const enc = (key: unknown) => encodeURIComponent(typeof key === "string" ? key : JSON.stringify(key))
const row = (pgRole: string | null, table: string, key: unknown) => call("get_index", pgRole, [uidOf(table), "rows", enc(key)])
const rank = (pgRole: string | null, table: string, key: unknown, q: Query = {}) => call("get_index", pgRole, [uidOf(table), "rows", enc(key), "rank"], q)
const layer = (pgRole: string | null, table: string, data: unknown) => call("post_index", pgRole, [uidOf(table), "layer"], {}, data)

/** Matches the 0-based row number in superuser's ordering against the result of the rank API. */
const rankMatches = async (table: string, keyOf: string, orderSql: string, where: string, q: Query, targets: unknown[][]) => {
    const out: Record<string, unknown> = {}
    for (const t of targets) {
        const expected = await admin.query({
            text: `SELECT rn - 1 AS rank FROM (SELECT ${keyOf} AS k, row_number() OVER (ORDER BY ${orderSql}) rn FROM ${table} WHERE ${where}) x WHERE k = $1::jsonb`,
            values: [JSON.stringify(t)],
        })
        const r = await rank(null, table, t, q)
        out[JSON.stringify(t)] = r.status === 200 ? { rank: r.rank, matches_direct_sql: r.rank === Number(expected.rows[0]?.rank) } : r
    }
    return out
}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    const scan = await call("post_scan", null, [])
    if (scan.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan)}`) }
    await admin.query(AFTER_SCAN_SQL)
    uids = new Map((await admin.query(`
        SELECT table_schema || '.' || table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_l'`))
        .rows.map(r => [r.name, r.uid]))

    // ---- /rows/:pk ----
    const ctidOf = async (table: string, where: string) =>
        (await admin.query(`SELECT ctid::text AS c, tableoid::text AS t FROM ${table} WHERE ${where}`)).rows[0]
    const nopk = await ctidOf("golden_l.nopk", "v = 2 ORDER BY ctid LIMIT 1")
    const part = await ctidOf("golden_l.part", "v = 7")
    result["01 /rows/:pk"] = {
        "PK": await row(null, "golden_l.places", ["5"]),
        "composite PK": await row(null, "golden_l.comp", ["1", "k001"]),
        "ctid": await row(null, "golden_l.nopk", [nopk.c]),
        "tableoid, ctid (partition)": (await row(null, "golden_l.part", [part.t, part.c])).row ?? "fail",
        "VIEW key_columns": await row(null, "golden_l.v_places", ["7"]),
        "no such row -> 404": await row(null, "golden_l.places", ["9999"]),
        "SQL in a value -> treated as a value (cannot be read as int, 400)": await row(null, "golden_l.places", ["1); DROP TABLE golden_l.places; --"]),
        "wrong number of key values -> 400": await row(null, "golden_l.comp", ["1"]),
        "not JSON -> 400": await row(null, "golden_l.places", "5"),
        "non-string element -> 400": await row(null, "golden_l.places", [5]),
        "value too long -> 400": await row(null, "golden_l.places", ["1".repeat(1001)]),
        "VIEW without a key -> 400": await row(null, "golden_l.v_nokey", ["1"]),
        "malformed URL encoding -> 400": await call("get_index", null, [uidOf("golden_l.places"), "rows", "%E0%A4%A"]),
        "RLS: golden_reader sees only its own rows": { own: (await row("golden_reader", "golden_l.rls", ["1"])).status, others: (await row("golden_reader", "golden_l.rls", ["2"])).status },
        "column-level GRANT: readable columns only": await row("golden_reader", "golden_l.colgrant", ["1"]),
        "role not in read_roles -> 404": await row("golden_blind", "golden_l.places", ["1"]),
        "rename -> 409": await row(null, "golden_l.renamed", ["1"]),
        "places still exists": Number((await admin.query("SELECT count(*) FROM golden_l.places")).rows[0].count) === 240,
    }

    // ---- /rows/:pk/rank: compared with superuser's row_number ----
    const scoreGe3 = JSON.stringify([{ column: "score", op: "ge", value: "3" }])
    result["02 rank"] = {
        "places unsorted": await rankMatches("golden_l.places", "json_build_array(id::text)::jsonb", "id", "true", {}, [["1"], ["120"], ["240"]]),
        "places score asc (NULL last)": await rankMatches("golden_l.places", "json_build_array(id::text)::jsonb", "score ASC, id ASC", "true",
            { sort: "score", dir: "asc" }, [["6"], ["7"], ["239"]]),
        "places score desc (NULL first)": await rankMatches("golden_l.places", "json_build_array(id::text)::jsonb", "score DESC, id DESC", "true",
            { sort: "score", dir: "desc" }, [["6"], ["7"], ["239"]]),
        "places name desc, filter score >= 3": await rankMatches("golden_l.places", "json_build_array(id::text)::jsonb", "name DESC, id DESC", "score >= 3",
            { sort: "name", dir: "desc", filter: scoreGe3 }, [["2"], ["100"]]),
        "comp (composite PK) v desc": await rankMatches("golden_l.comp", "json_build_array(a::text, b)::jsonb", "v DESC, a DESC, b DESC", "true",
            { sort: "v", dir: "desc" }, [["1", "k001"], ["0", "k030"]]),
        "nopk (ctid)": await rankMatches("golden_l.nopk", "json_build_array(ctid::text)::jsonb", "ctid", "true", {}, [[nopk.c]]),
        "does not match the filter -> filtered_out": await rank(null, "golden_l.places", ["6"], { filter: scoreGe3 }),
        "count not in time -> timeout": await rank("golden_reader", "golden_l.slow", ["250"]),
        "no such row -> 404": await rank(null, "golden_l.places", ["9999"]),
        "VIEW without a key -> 400": await rank(null, "golden_l.v_nokey", ["1"]),
        "invalid sort -> 400": await rank(null, "golden_l.places", ["1"], { sort: "nope" }),
    }

    // ---- POST /tables/:uid/layer ----
    const registered = async (pgRole: string | null, table: string, data: unknown) => {
        const before = received.length
        const res = await layer(pgRole, table, data)
        const req = received[before]
        return { res, req }
    }
    /** Runs the recorded SQL as superuser and returns the row count and the first keys (same SQL as the tile-server's VIEW). */
    const runRecorded = async (req: StubRequest) => {
        const r = await admin.query({ text: `SELECT * FROM (${req.sql}) s`, values: req.values })
        return { rows: r.rowCount, columns: r.fields.map(f => f.name), first_key: r.rows[0]?.__kazamap_key ?? null }
    }
    // Hide the HMAC mark (32 hex digits).
    const maskSql = (sql: string) => sql.replace(/\/\* kazamap:[0-9a-f]{32} \*\//, "/* kazamap:<hmac> */")
    const describe = async (pgRole: string | null, table: string, data: unknown) => {
        const { res, req } = await registered(pgRole, table, data)
        if (res.status !== 200) { return { response: res, sent: req ? "sent" : "not sent" } }
        const ran = req ? await runRecorded(req) : null
        // Hide uid and tableoid (they change every run).
        const tags = req?.tags.map(t => t === `kazamap:table:${uidOf(table)}` ? "kazamap:table:<uid>" : t)
        const firstKey = typeof ran?.first_key === "string" && res.key_kind === "ctid" && JSON.parse(ran.first_key).length === 2
            ? JSON.stringify(["<tableoid>", JSON.parse(ran.first_key)[1]]) : ran?.first_key
        return {
            response: res,
            sent: req && { ...req, sql: maskSql(req.sql), tags },
            ran: ran && { ...ran, first_key: firstKey },
            "/rows/:pk can look up the first key": ran?.first_key ? (await row(pgRole, table, ran.first_key)).status : null,
            // The grid row keys (keys of GET /rows) match the tile properties as strings (used to match on hover).
            "the keys of GET /rows contain the same string": ran?.first_key
                ? ((await call("get_index", pgRole, [uidOf(table), "rows"], { block: "0" })).keys ?? []).includes(ran.first_key)
                : null,
        }
    }
    const places = await describe(null, "golden_l.places", { geom_column: "geom" })
    const again = await registered(null, "golden_l.places", { geom_column: "geom" })
    const asReader = await registered("golden_reader", "golden_l.places", { geom_column: "geom" })
    const salt = (r?: StubRequest) => r?.sql.match(/kazamap:([0-9a-f]{32})/)?.[1]
    result["03 layer"] = {
        "places (PK, Point)": places,
        "the same content again -> uses the existing layer from 409": { layer_id: again.res.layer_id, same_sql: again.req?.sql === received[0]?.sql },
        "a different pg_role changes the HMAC mark (a different layer)": {
            differs: salt(asReader.req) !== salt(again.req),
            pg_role_sent: asReader.req?.pg_role ?? null,
            layer_id: asReader.res.layer_id,
        },
        "filter (score >= 3; the value is passed in values)": await describe(null, "golden_l.places", { geom_column: "geom", filter: [{ column: "score", op: "ge", value: "3" }] }),
        "composite PK, LineString": await describe(null, "golden_l.comp", { geom_column: "geom" }),
        "second geometry column (3857 -> extent converted to 4326)": await describe(null, "golden_l.comp", { geom_column: "geom_m" }),
        "ctid, Polygon": await describe(null, "golden_l.nopk", { geom_column: "geom" }),
        "tableoid, ctid (partition)": await describe(null, "golden_l.part", { geom_column: "geom" }),
        "VIEW key_columns (extent is ST_Extent)": await describe(null, "golden_l.v_places", { geom_column: "geom" }),
        "VIEW without a key (key_property = null)": await describe(null, "golden_l.v_nokey", { geom_column: "geom" }),
        "$1 in the table name (with a filter)": await describe(null, "golden_l.cost$1", { geom_column: "geom", filter: [{ column: "id", op: "eq", value: "1" }] }),
        "$2 in the geometry column name": await describe(null, "golden_l.dollar_col", { geom_column: "g$2" }),
        "names containing $T{ etc. (SRID is sampled, with a filter)": await describe(null, "golden_l.tpl$T{x}", { geom_column: "g${schema}", filter: [{ column: "k${prefix}", op: "eq", value: "a" }] }),
    }

    result["04 layer rejection"] = {
        "not a geometry column": await describe(null, "golden_l.places", { geom_column: "name" }),
        "no geom_column": await describe(null, "golden_l.places", {}),
        "unknown SRID": await describe(null, "golden_l.nosrid", { geom_column: "geom" }),
        "filter column does not exist": await describe(null, "golden_l.places", { geom_column: "geom", filter: [{ column: "nope", op: "eq", value: "1" }] }),
        "filter value does not fit the type (400 at the LIMIT 0 check)": await describe(null, "golden_l.places", { geom_column: "geom", filter: [{ column: "id", op: "eq", value: "abc" }] }),
        "geom cannot be read with a column-level GRANT": await describe("golden_reader", "golden_l.colgrant", { geom_column: "geom" }),
        "role not in read_roles -> 404": await describe("golden_blind", "golden_l.places", { geom_column: "geom" }),
        "tile-server permission error -> 403": await describe(null, "golden_l.reject_me", { geom_column: "geom" }),
        "rename -> 409 (cannot be tracked)": await describe(null, "golden_l.renamed", { geom_column: "geom" }),
        "unknown subpath -> 404": await call("post_index", null, [uidOf("golden_l.places"), "nope"]),
    }

    // ---- A scan that records a table as vanished gives 410; a role that could not see it gets 404 ----
    const droppedUid = uidOf("golden_l.dropped")
    await admin.query("DROP TABLE golden_l.dropped")
    const rescan = await call("post_scan", null, [])
    result["05 vanished table"] = {
        "rescan": rescan.status,
        "kazamap_app (could read) -> 410": await call("post_index", null, [droppedUid, "layer"], {}, { geom_column: "geom" }),
        "golden_blind (could not read) -> 404": await call("post_index", "golden_blind", [droppedUid, "layer"], {}, { geom_column: "geom" }),
    }

    // ---- Low-zoom layers ----
    /**
     * Runs the recorded low-zoom layer SQL as superuser: number of aggregated points, total of counts (rows excluding NULL and empty),
     * geometry type and SRID, and the column type modifier (so the tile-server's probe can get the SRID without reading rows: geometry(Point, 3857)).
     */
    const runOverview = async (req: StubRequest) => {
        const r = await admin.query({
            text: `SELECT count(*)::int AS points, sum(__kazamap_count)::int AS total,
                          array_agg(DISTINCT GeometryType(geom)) AS types, array_agg(DISTINCT ST_SRID(geom)) AS srids
                   FROM (${req.sql}) s`,
            values: req.values,
        })
        const shape = await admin.query({ text: `SELECT * FROM (${req.sql}) s LIMIT 0`, values: req.values })
        const typmod = shape.fields.find(f => f.name === "geom")?.dataTypeModifier
        const typed = await admin.query({ text: "SELECT format_type(oid, $1::int) AS t FROM pg_type WHERE typname = 'geometry'", values: [typmod] })
        return { ...r.rows[0], columns: shape.fields.map(f => f.name), column_type: typed.rows[0]?.t }
    }
    const overviewOf = async (data: Record<string, unknown>) => {
        const before = received.length
        const res = await layer(null, "golden_l.overview_me", data)
        const sent = received.slice(before).filter(r => r.cache_mode === "cache")
        return {
            overview: res.overview,
            sent: await Promise.all(sent.map(async r => ({
                ..._.omit(r, ["tags"]), sql: maskSql(r.sql),
                tags: r.tags.map(t => t === `kazamap:table:${uidOf("golden_l.overview_me")}` ? "kazamap:table:<uid>" : t),
                ran: await runOverview(r),
            }))),
        }
    }
    const first = await overviewOf({ geom_column: "geom" })
    const reusedBefore = refreshed.length
    const reused = await overviewOf({ geom_column: "geom" })
    const reusedRefreshed = refreshed.length - reusedBefore
    const refreshBefore = refreshed.length
    const bumpBefore = bumpedTags.length
    const afterSave = await layer(null, "golden_l.overview_me", { geom_column: "geom", refresh: true })
    // Rebuilding the stages of a saved layer is sent without waiting, so wait a little for it to arrive.
    for (let i = 0; i < 50 && bumpedTags.length === bumpBefore; i++) { await new Promise(resolve => setTimeout(resolve, 20)) }
    const afterSaveBumped = bumpedTags.slice(bumpBefore).map(t => t.replace(uidOf("golden_l.overview_me"), "<uid>"))
    result["07 low-zoom layer"] = {
        "large estimated row count (two point clusters, a polygon, NULL, empty)": first,
        "again -> uses the existing layer from 409 (not rebuilt)": {
            same_layer_ids: _.isEqual(reused.overview?.map((l: { layer_id: string }) => l.layer_id), first.overview?.map((l: { layer_id: string }) => l.layer_id)),
            refreshed: reusedRefreshed,
        },
        "after saving an edit (refresh: true) -> the table's layer bumps cache_buster and the low-zoom layer queues a rebuild (async; bumped on completion)": {
            tile_url: afterSave.tile_url,
            overview: afterSave.overview,
            refreshed: refreshed.slice(refreshBefore),
            "rebuild of the stages of the saved layer (bump by tag)": afterSaveBumped,
        },
        "refresh: true by a read-only user (golden_reader) -> not rebuilt": await (async () => {
            const before = refreshed.length
            const bumpFrom = bumpedTags.length
            const res = await layer("golden_reader", "golden_l.places", { geom_column: "geom", refresh: true })
            await new Promise(resolve => setTimeout(resolve, 100))
            return { tile_url: res.tile_url, refreshed: refreshed.slice(before), bumped: bumpedTags.slice(bumpFrom) }
        })(),
        "with a filter -> no low-zoom layer is made": await overviewOf({ geom_column: "geom", filter: [{ column: "v", op: "eq", value: "1" }] }),
        "small estimated row count -> null": (await layer(null, "golden_l.places", { geom_column: "geom" })).overview,
    }

    // ---- Switch for zoom simplification (properties.overview of tables_info; PUT /tables/:uid) ----
    // Whoever can edit the metadata (write_roles or admin) can change it. Here it is changed as admin. The service is called directly, so updated_at stays a Date.
    const setOverview = async (table: string, overview: unknown) => {
        const detail = await call("get_index", null, [uidOf(table)])
        const def = Services.tables.put_index as [Function, unknown]
        const res = await def[0]({ path: [uidOf(table)], queryString: {}, data: { base_updated_at: new Date(detail.updated_at).toISOString(), overview } },
            { userInfo: { user: { uid: TEST_USER_UID, role: "admin", pgRole: null } } })
        const body = res.body as any
        return res.statusCode && res.statusCode !== 200
            ? { status: res.statusCode, reason: body?.reason ?? null }
            : { status: 200, overview: body.rows[0]?.properties?.overview ?? null }
    }
    const summary = (r: Awaited<ReturnType<typeof overviewOf>>) => ({
        levels: r.overview ? r.overview.length : null,
        sent: r.sent.map((x: any) => ({ cache_mode: x.cache_mode, mode: x.mode })),
    })
    const offSet = await setOverview("golden_l.overview_me", "off")
    const off = await overviewOf({ geom_column: "geom" })
    const offEstimate = (await layer(null, "golden_l.overview_me", { geom_column: "geom" })).row_count_estimate
    const onSet = await setOverview("golden_l.places", "on")
    const placesBefore = received.length
    const placesOn = await layer(null, "golden_l.places", { geom_column: "geom" })
    const placesOnSent = received.slice(placesBefore).filter(r => r.cache_mode === "cache").length
    const autoSet = await setOverview("golden_l.overview_me", null)
    const auto = await overviewOf({ geom_column: "geom" })
    result["08 switch for zoom-simplified display (table)"] = {
        "turn off (not made even with 100,000 estimated rows)": { put: offSet, ...summary(off), row_count_estimate: offEstimate },
        "turn on (made even with a small estimated row count)": {
            put: onSet, levels: placesOn.overview?.length ?? null, ready: placesOn.overview?.map((l: { ready: boolean }) => l.ready) ?? null, sent: placesOnSent,
        },
        "back to auto (made because of 100,000 estimated rows; uses the existing layer from 409)": { put: autoSet, ...summary(auto) },
        "not made while filtering, even if on": (await layer(null, "golden_l.places", { geom_column: "geom", filter: [{ column: "id", op: "eq", value: "1" }] })).overview,
        "unknown value -> 400": await setOverview("golden_l.places", "auto"),
    }
    await setOverview("golden_l.places", null)

    // ---- Reference label column (columns) ----
    /** Runs the recorded SQL as superuser and returns the columns and values excluding keys and geometry, in key order (original column names and types are kept). */
    const labelRows = async (req?: StubRequest) => {
        if (!req) { return null }
        const r = await admin.query({ text: `SELECT * FROM (${req.sql}) s ORDER BY __kazamap_key`, values: req.values })
        const shown = r.fields.map(f => f.name).filter(n => !["__kazamap_key", "geom"].includes(n))
        return { columns: shown, rows: r.rows.map(x => _.pick(x, shown)) }
    }
    const labeled = async (pgRole: string | null, data: Record<string, unknown>) => {
        const { res, req } = await registered(pgRole, "golden_l.labels", { geom_column: "geom", ...data })
        if (res.status !== 200) { return { response: res, sent: req ? "sent" : "not sent" } }
        return { layer_id: res.layer_id, sql: req ? maskSql(req.sql) : "existing layer from 409 (the SQL sent is the same)", ran: await labelRows(req) }
    }
    // golden_reader cannot read secret (it can read the geometry, pref and city).
    await admin.query(`REVOKE SELECT ON golden_l.labels FROM golden_reader;
        GRANT SELECT (id, pref, city, geom) ON golden_l.labels TO golden_reader`)
    const plain = await registered(null, "golden_l.labels", { geom_column: "geom" })
    const picked = await labeled(null, { columns: ["pop", "city", "pref", "city"] })
    const pickedReq = received.at(-1)
    const reordered = await registered(null, "golden_l.labels", { geom_column: "geom", columns: ["pref", "pop", "city"] })
    const overviewPlain = await overviewOf({ geom_column: "geom" })
    const overviewLabeled = await overviewOf({ geom_column: "geom", columns: ["v"] })
    result["09 reference label columns"] = {
        "no columns (key and shape only)": { layer_id: plain.res.layer_id, ran: await labelRows(plain.req) },
        "sent out of order with duplicates -> columns in attnum order without duplicates, with the original types": picked,
        "same combination in a different order -> the same layer (uses the existing layer from 409)": {
            same_layer_id: reordered.res.layer_id === (picked as { layer_id?: string }).layer_id,
            same_sql: reordered.req?.sql === pickedReq?.sql,
        },
        "a different layer from the one without columns": (picked as { layer_id?: string }).layer_id !== plain.res.layer_id,
        "empty array -> the same layer as without columns": (await layer(null, "golden_l.labels", { geom_column: "geom", columns: [] })).layer_id === plain.res.layer_id,
        "together with a filter": await labeled(null, { columns: ["city"], filter: [{ column: "pref", op: "eq", value: "東京都" }] }),
        "column-level GRANT: readable columns can be chosen (golden_reader)": await labeled("golden_reader", { columns: ["city", "pref"] }),
        "the low-zoom layer is unaffected by columns (the same stages are reused)": {
            same_overview: _.isEqual(overviewLabeled.overview?.map((l: { layer_id: string }) => l.layer_id), overviewPlain.overview?.map((l: { layer_id: string }) => l.layer_id)),
            levels: overviewLabeled.overview?.length ?? null,
        },
        "rejection (400 invalid_columns; not sent to the tile-server)": {
            "unknown column": await labeled(null, { columns: ["pref", "nope"] }),
            "geometry column (the second)": await labeled(null, { columns: ["geom2"] }),
            "the geometry column being shown": await labeled(null, { columns: ["geom"] }),
            "column named like the key property": await labeled(null, { columns: ["__kazamap_key"] }),
            "column named like one the tile-server adds in the tile SQL (mvtgeom)": await labeled(null, { columns: ["mvtgeom"] }),
            "column named like one the tile-server adds in the tile SQL (__kazamap_geom)": await labeled(null, { columns: ["__kazamap_geom"] }),
            "column that cannot be read with a column-level GRANT (secret for golden_reader)": await labeled("golden_reader", { columns: ["pref", "secret"] }),
            "non-string value": await labeled(null, { columns: ["pref", 1] }),
            "not an array": await labeled(null, { columns: "pref" }),
            "different letter case": await labeled(null, { columns: ["PREF"] }),
        },
    }

    // ---- Without a tile-server ----
    const url = process.env.TILE_SERVER_INTERNAL_URL
    delete process.env.TILE_SERVER_INTERNAL_URL
    result["06 no tile-server configuration -> 503"] = await layer(null, "golden_l.places", { geom_column: "geom" })
    process.env.TILE_SERVER_INTERNAL_URL = url
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
