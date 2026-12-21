// Golden test for the query tab.
//   GET  /queries/settings
//   POST /queries/run     runs the user's SQL in one batch up to the row limit
//   POST /queries/layer   saves it as a layer with a name (map_layers + tile-server)
//   GET  /queries/schemas schemas that can be chosen for search_path and the default search_path
//
// Creates schema golden_q in the verification DB (kazamap_golden). To check strict mode, creates the role golden_login with LOGIN
// (a member of golden_reader) and writes golden_reader -> golden_login in roles of db.yaml.
// tile-server is a stub that only records the body (same as tables_layer.ts). Results are compared with queries.golden.json.
//
//   cd api && npm run test:golden

import "ansuko/plugins/prototype"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "queries.golden.json")
const LOGIN_PASSWORD = "golden_login_pw"

setupConfig({
    tile_server_endpoint: "/tiles",
    sql_access: "user",
    transaction: { query: { statement_timeout: "1s" } },
}, {
    roles: { golden_reader: { user: "golden_login", password: LOGIN_PASSWORD } },
})

// ---- tile-server stub: records the body of POST /layers. If the SQL has "reject_me", it gives 422 sql_permission_error.
//      GET /layers?ids= returns the rows of what was registered (?v= of the list) ----
const received: Record<string, unknown>[] = []
const registered = new Map<string, Record<string, unknown>>()
// If true, a registration with role_login: true is rejected with 403 role_not_configured (only tile-server is in the simple-mode setup)
let rejectRoleLogin = false
const stub = http.createServer((req, res) => {
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
        const send = (status: number, data: unknown) => {
            res.writeHead(status, { "Content-Type": "application/json" })
            res.end(JSON.stringify(data))
        }
        const url = new URL(req.url ?? "/", "http://stub")
        if (req.method === "GET" && url.pathname === "/layers") {
            const ids = (url.searchParams.get("ids") ?? "").split(",")
            return send(200, { result: true, rows: ids.flatMap(id => registered.get(id) ?? []) })
        }
        if (req.method !== "POST" || req.url !== "/layers") { return send(404, {}) }
        const data = JSON.parse(body) as Record<string, unknown>
        received.push(data)
        if (rejectRoleLogin && data.role_login === true) { return send(403, { result: false, rows: [], reason: "role_not_configured" }) }
        if (String(data.sql).includes("reject_me")) { return send(422, { result: false, rows: [], reason: "sql_permission_error" }) }
        const id = String(data.layer_id)
        const row = { layer_id: id, cache_buster: "1", srid: 4326, tile_url_template: `/tiles/${id}/{z}/{x}/{y}.pbf` }
        registered.set(id, row)
        send(201, { result: true, rows: [row] })
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Client, Close, Query, RollbackAndRelease } = await import("kazamap-shared/helpers/db")
const { RunUserQuery, SplitUserSql } = await import("@src/manager/query_run")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { CheckAppConfig } = await import("@src/manager/setup/app")

const ROLES = ["golden_reader", "golden_blind"]
const MEMBERSHIP = ["golden_reader", "golden_blind"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_q CASCADE;
DROP SCHEMA IF EXISTS golden_sp, golden_sp_shared, golden_sp_public, golden_sp_app, "golden sp""q" CASCADE;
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
DROP ROLE IF EXISTS golden_login;
`

const SETUP_SQL = `
CREATE ROLE golden_login LOGIN PASSWORD '${LOGIN_PASSWORD}' IN ROLE golden_reader;
CREATE SCHEMA golden_q;
GRANT USAGE ON SCHEMA golden_q TO kazamap_app, golden_reader, golden_blind;
CREATE TABLE golden_q.places (
    id int PRIMARY KEY, name text, geom geometry(Geometry, 4326), g3857 geometry(Point, 3857), g0 geometry(Point), geog geography(Point),
    big bigint, num numeric, f float8, r real, ts timestamptz, d date, iv interval, flag boolean, doc jsonb, raw bytea, tags text[]
);
INSERT INTO golden_q.places VALUES
    (1, 'Tokyo', 'SRID=4326;POINT(139.7671 35.6812)', ST_Transform('SRID=4326;POINT(139.7671 35.6812)'::geometry, 3857), 'POINT(1 2)',
     'SRID=4326;POINT(139.7671 35.6812)', 9007199254740993, 12345678901234567890.123456789, 'NaN', 1.5,
     '2026-01-02 03:04:05.123456+09', '2026-01-02', '1 day 02:03:04', true, '{"a": [1, {"b": null}]}', '\\x00ff', '{x,"y z"}'),
    (2, 'Osaka', NULL, NULL, NULL, NULL, -1, '-0.5', 'Infinity', -0.25, NULL, NULL, NULL, false, 'null', '\\x', '{}'),
    (3, NULL, 'SRID=4326;LINESTRING(135 34, 135.5 34.5)', NULL, NULL, NULL, NULL, 'NaN', '-Infinity', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
CREATE TABLE golden_q.secret (id int);
CREATE SEQUENCE golden_q.seq;
GRANT SELECT ON ALL TABLES IN SCHEMA golden_q TO kazamap_app;
GRANT USAGE ON SEQUENCE golden_q.seq TO kazamap_app, golden_reader;
GRANT SELECT ON golden_q.places TO golden_reader;
GRANT ${MEMBERSHIP.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
TRUNCATE ${SYSTEM_SCHEMA}.map_layers;

-- search_path: a schema owned by a superuser (not counted), one others (golden_blind) can CREATE in, one PUBLIC can CREATE in,
-- one owned by kazamap_app, and one whose name contains a space and a "
CREATE SCHEMA golden_sp;
CREATE TABLE golden_sp.spot (id int, geom geometry(Point, 4326));
INSERT INTO golden_sp.spot VALUES (1, 'SRID=4326;POINT(139 35)');
CREATE SCHEMA golden_sp_shared;
GRANT CREATE ON SCHEMA golden_sp_shared TO golden_blind;
CREATE SCHEMA golden_sp_public;
GRANT CREATE ON SCHEMA golden_sp_public TO PUBLIC;
CREATE SCHEMA golden_sp_app AUTHORIZATION kazamap_app;
CREATE SCHEMA "golden sp""q";
CREATE TABLE "golden sp""q".odd (n int);
INSERT INTO "golden sp""q".odd VALUES (42);
GRANT USAGE ON SCHEMA golden_sp, golden_sp_shared, golden_sp_public, "golden sp""q" TO kazamap_app, golden_reader;
GRANT SELECT ON golden_sp.spot, "golden sp""q".odd TO kazamap_app, golden_reader;
`

type Body = Record<string, unknown>
const user = (pgRole: string | null, role = "user") => ({ userInfo: { user: { uid: TEST_USER_UID, role, pgRole } } })

const call = async (method: string, pgRole: string | null, data?: Body, role = "user") => {
    const def = Services.queries[method] as [Function, unknown]
    const res = await def[0]({ path: [], queryString: {}, data }, user(pgRole, role))
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null, ...(body?.detail ? { detail: body.detail } : {}), ...(body?.message ? { message: body.message } : {}) }
        : { status: 200, ...body.rows[0] }
}
/** elapsed_ms changes every time, so drop it */
const run = async (pgRole: string | null, sql: unknown, limit?: unknown, role = "user") => {
    const r = await call("post_run", pgRole, { sql, ...(limit === undefined ? {} : { limit }) }, role)
    delete r.elapsed_ms
    return r
}
/** Summarizes results with many rows */
const summary = async (pgRole: string | null, sql: unknown, limit?: unknown) => {
    const r = await run(pgRole, sql, limit)
    return r.status === 200
        ? { status: 200, rows: r.rows.length, first: r.rows[0], last: r.rows.at(-1), truncated: r.truncated, truncated_by: r.truncated_by, limit: r.limit }
        : r
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const appConfig = GetConfig("app") as Record<string, any>
const dbConfig = GetConfig("db") as Record<string, any>

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)

    // ---- 1. settings ----
    result["01 settings"] = {
        "user (default sql_access: user)": await call("get_settings", null),
        "with pg_role": await call("get_settings", "golden_reader"),
    }

    // ---- 2. column kinds and value shapes ----
    result["02 types"] = await run("golden_reader", "SELECT * FROM golden_q.places ORDER BY id")

    // ---- 3. wrapping ----
    result["03 wrapping"] = {
        "duplicate column names": await run(null, "SELECT a.id, b.id, a.name AS id FROM golden_q.places a JOIN golden_q.places b USING (id) ORDER BY 1 LIMIT 2"),
        "trailing ; and comment": await run(null, "select 1 as a; -- c"),
        "leading and trailing comments (no newline)": await run(null, "-- head\nselect 2 as b -- tail"),
        "WITH, VALUES, TABLE": [
            await run(null, "WITH x AS (SELECT 1 AS n) SELECT * FROM x"),
            await run(null, "VALUES (1, 'a'), (2, 'b')"),
            await run(null, "TABLE golden_q.secret"),
        ],
        "no columns": await run(null, "SELECT FROM golden_q.places"),
        "$T{ is not expanded": await run(null, "SELECT '$T{users}' AS t, '${schema}' AS s"),
        "$1 gets no value": await run(null, "SELECT $1 AS p"),
        // Positions are in characters (libpg-query uses bytes, so they must not shift after Japanese text). Points to the first parameter.
        "$2 after Japanese text is rejected with a position": await run(null, "SELECT '日本' AS a, x FROM (SELECT 1 AS x) s WHERE x = $2 AND x = $1"),
        "$1 inside a string or identifier is not a parameter": await run(null, "SELECT '$1' AS \"a$1\""),
        "search_path is the connection default (the kazamap schema is not put first)": await run(null, "SELECT current_setting('search_path') AS sp"),
        "error position after Japanese text (in characters)": await run(null, "SELECT 'あいうえお' AS 名前,\n  nosuchcol FROM golden_q.places"),
        "syntax error position": await run(null, "SELECT 1 FROM FROM x"),
        "error without a position (PG returns no position)": await run(null, "SELECT 'SRID=999999;POINT(0 0)'::geometry AS g"),
    }

    // ---- 4. rejection ----
    result["04 rejection"] = {
        "empty": await run(null, "  -- only comment\n"),
        "2 statements": await run(null, "SELECT 1; SELECT 2"),
        "not SELECT": await run(null, "EXPLAIN SELECT 1"),
        "INSERT": await run(null, "INSERT INTO golden_q.secret VALUES (1)"),
        "not a string": await run(null, 1),
        "too long": await run(null, `SELECT 1 /* ${"x".repeat(100_001)} */`),
        "limit 99": await run(null, "SELECT 1", 99),
        "limit 10001": await run(null, "SELECT 1", 10001),
        "limit as a string": await run(null, "SELECT 1", "100"),
        "limit as a decimal": await run(null, "SELECT 1", 150.5),
    }

    // ---- 5. limits ----
    result["05 limits"] = {
        "150 rows with limit 100 -> truncated": await summary(null, "SELECT g FROM generate_series(1, 150) g", 100),
        "exactly 100 rows with limit 100": await summary(null, "SELECT g FROM generate_series(1, 100) g", 100),
        "limit omitted -> 1000": await summary(null, "SELECT g FROM generate_series(1, 1500) g"),
    }
    appConfig.query = { max_result_bytes: 300 }
    result["05 limits"] = { ...result["05 limits"] as object, "size limit (300 bytes) -> truncated_by size": await summary(null, "SELECT g, repeat('x', 10) AS s FROM generate_series(1, 100) g", 100) }
    // Read little by little: one row is about 10KB and the limit is 30KB -> cut at 2 rows (fewer than the row limit of 1000)
    appConfig.query = { max_result_bytes: 30_000 }
    result["05 limits"] = { ...result["05 limits"] as object, "a result with large rows is cut at the limit (fewer rows than the limit)": await summary(null, "SELECT g, length(repeat('x', 10000)) AS n, repeat('x', 10000) AS s FROM generate_series(1, 1000) g", 1000).then(r => ({ ...r, first: undefined, last: (r as { last?: unknown[] }).last?.slice(0, 2) })) }
    // Even when the first row is small and the rest are large, rows are counted one by one and stop at the limit (with pg-cursor, the second read received 1000 rows)
    appConfig.query = { max_result_bytes: 300_000 }
    result["05 limits"] = { ...result["05 limits"] as object, "a result whose first row is small and later rows are large is also cut at the limit": await summary(null, "SELECT g, CASE WHEN g = 1 THEN '' ELSE repeat('x', 100000) END AS s FROM generate_series(1, 1000) g", 1000).then(r => ({ ...r, first: undefined, last: (r as { last?: unknown[] }).last?.slice(0, 1) })) }
    delete appConfig.query
    // After cutting off, and after an error midway (the second read), the next query runs on the same connection (the portal is closed and Sync is done)
    {
        const client = await Client(true)
        const userQuery = async (sql: string, limit: number) => {
            const r = await RunUserQuery(client, await SplitUserSql(sql), limit, null)
            return { rows: r.rows.length, last: r.rows.at(-1), truncated_by: r.truncated_by }
        }
        try {
            appConfig.query = { max_result_bytes: 300 }
            const truncated = await userQuery("SELECT g, repeat('x', 10) AS s FROM generate_series(1, 100000) g", 1000)
            delete appConfig.query
            const next = await userQuery("SELECT g FROM generate_series(1, 150) g", 100)
            const failed = await userQuery("SELECT g, 1 / (g - 15) AS d FROM generate_series(1, 100) g", 100).catch((e: { reason?: string, detail?: { code?: string } }) => ({ reason: e.reason, code: e.detail?.code }))
            await Query({ text: "ROLLBACK" }, client)
            const after = await Query({ text: "SELECT 1 AS one" }, client)
            result["05b reading in small pieces (same connection)"] = {
                "cut by size": truncated,
                "next query on the same connection": next,
                "error on the second read (division by zero at row 15)": failed,
                "runs on the same connection after ROLLBACK": after,
            }
        } finally {
            delete appConfig.query
            await RollbackAndRelease(client)
        }
    }

    // ---- 6. READ ONLY and timeout (preventing runaway queries; not a privilege boundary) ----
    result["06 READ ONLY and timeout"] = {
        "nextval → read_only": await run(null, "SELECT nextval('golden_q.seq')"),
        "a data-modifying WITH cannot be wrapped": await run(null, "WITH x AS (INSERT INTO golden_q.secret VALUES (1) RETURNING *) SELECT * FROM x"),
        "transaction_read_only cannot be turned off": await run(null, "SELECT set_config('transaction_read_only', 'off', true)"),
        "pg_sleep(2) → 504": await run(null, "SELECT pg_sleep(2)"),
        // An SQL that fails to parse and takes the path of wrapping raw SQL, and becomes multiple statements after wrapping (PG rejects it because of the extended protocol).
        // If the DB is not newer than the libpg-query version, it returns a syntax error before wrapping (the real position). The extended protocol guard is for when the DB is newer.
        "cannot COMMIT and write with SQL that becomes multiple statements after wrapping": await run(null, "select 1) as x; commit; insert into golden_q.secret values (1); select * from (select 1"),
        "nothing was written": (await admin.query("SELECT count(*)::int AS n FROM golden_q.secret")).rows[0],
        // Even if statement_timeout is set to 0 on the first row, it is one Execute, so it applies from the second row too (with pg-cursor it ran to the end)
        "504 even if statement_timeout is turned off on row 1": await run(null, "SELECT n, CASE WHEN n = 1 THEN set_config('statement_timeout', '0', true) ELSE pg_sleep(1.5)::text END AS x FROM generate_series(1, 3) n"),
    }
    // The session advisory lock taken by the user's SQL is released after ROLLBACK and the connection is returned (it does not stay in the pool)
    const locked = await run(null, "SELECT pg_try_advisory_lock(424242, 7) AS got")
    result["06 READ ONLY and timeout"] = {
        ...result["06 READ ONLY and timeout"] as object,
        "takes a session advisory lock": locked,
        "not left after returning": (await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = 424242 AND objid = 7")).rows[0],
    }

    // ---- 7. roles in simple mode (SET LOCAL ROLE; not a boundary) ----
    result["07 simple mode"] = {
        "without pg_role": await run(null, "SELECT current_user AS cu, session_user AS su"),
        "with pg_role": await run("golden_reader", "SELECT current_user AS cu, session_user AS su"),
        "unreadable table -> 403": await run("golden_reader", "SELECT * FROM golden_q.secret"),
        "unreadable role -> 403": await run("golden_blind", "SELECT id FROM golden_q.places"),
        "then without pg_role: the previous role does not remain": await run(null, "SELECT current_user AS cu, current_setting('application_name') AS app"),
    }

    // ---- 8. sql_access ----
    appConfig.sql_access = "admin"
    result["08 sql_access"] = {
        "admin: user gets 403": await run(null, "SELECT 1 AS x"),
        "admin: admin can run": await run(null, "SELECT 1 AS x", undefined, "admin"),
        "admin: settings for user": await call("get_settings", null),
    }
    appConfig.sql_access = "none"
    result["08 sql_access"] = {
        ...result["08 sql_access"] as object,
        "none: admin gets 403 too": await run(null, "SELECT 1 AS x", undefined, "admin"),
        "none: saving a layer is 403 too": await call("post_layer", null, { sql: "SELECT 1", name: "x", geom_column: 0 }),
        "none: settings": await call("get_settings", null, undefined, "admin"),
    }
    appConfig.sql_access = "unknown"
    result["08 sql_access"] = { ...result["08 sql_access"] as object, "unknown value is user": await run(null, "SELECT 1 AS x") }
    appConfig.sql_access = "user"

    // ---- 9. saving as a layer (map_layers + tile-server) ----
    const scan = await Services.tables.post_scan[0]({ path: [], queryString: {}, data: {} }, user(null))
    if (scan.statusCode && scan.statusCode !== 200) { throw new Error("scan failed") }
    const placesUid = (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_q' AND table_name = 'places'`)).rows[0]?.uid
    const layerSql = "SELECT id, id, name, geom, geog, raw FROM golden_q.places WHERE geom IS NOT NULL"
    const saved = await call("post_layer", "golden_reader", { sql: layerSql, name: "  Tokyo point  ", geom_column: 4, table_uid: placesUid })
    const sent = received.at(-1) ?? {}
    // Hide the uid inside the style of a raster (tile URL, source-layer, metadata) and the id of source and layer (`kz-` + first 4 characters of the uid)
    const maskSavedUid = (v: Record<string, unknown>) => typeof saved.uid !== "string" ? v
        : JSON.parse(JSON.stringify(v).split(saved.uid).join("<uid>").split(`kz-${saved.uid.slice(0, 4)}`).join("kz-<uid>"))
    const row = (await admin.query(`
        SELECT uid, created_user_uid, name, table_uid = $1 AS table_uid_matches, table_structure_hash IS NOT NULL AS has_hash,
               query, geom_column, properties
        FROM ${SYSTEM_SCHEMA}.map_layers_live`, [placesUid])).rows
    // The recorded SQL can be run as is by superuser
    const tileRows = (await admin.query(String(sent.sql))).rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? `<${v.length} bytes>` : typeof v === "string" && v.length > 40 ? `${v.slice(0, 12)}…` : v])))
    result["09 saving a layer"] = {
        "response (uid masked)": { ...saved, uid: typeof saved.uid === "string" ? "<uid>" : saved.uid, layer_id: saved.layer_id === saved.uid ? "<= uid>" : saved.layer_id, tile_url: String(saved.tile_url).replace(String(saved.uid), "<uid>"), source_layer: saved.source_layer === saved.uid ? "<= uid>" : saved.source_layer },
        "body sent to the tile-server": { ...maskSavedUid(sent), layer_id: sent.layer_id === saved.uid ? "<= uid>" : sent.layer_id, tags: (sent.tags as string[] | undefined)?.map(t => t.replace(placesUid, "<table uid>")) },
        "map_layers": row.map(r => ({ ...r, uid: r.uid.trim() === saved.uid ? "<= uid>" : r.uid })),
        "result of the SQL that was sent": tileRows,
        "'$1' and '$T{x}' in strings are passed to the tile-server as is": await (async () => {
            const r = await call("post_layer", null, { sql: "SELECT geom, '$1' AS d, '$T{x}' AS t FROM golden_q.places WHERE geom IS NOT NULL", name: "dollar", geom_column: 0 })
            const body = received.at(-1) ?? {}
            return { status: r.status, sql: body.sql, values: body.values, ran: (await admin.query(String(body.sql))).rows.map(x => ({ d: x.d, t: x.t })) }
        })(),
        "the uid of an invisible table is not recorded": await (async () => {
            const r = await call("post_layer", "golden_reader", { sql: "SELECT geom FROM golden_q.places", name: "x", geom_column: 0, table_uid: "NO-SUCH-UID" })
            const rows = (await admin.query(`SELECT table_uid, table_structure_hash FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [r.uid])).rows
            return { status: r.status, rows }
        })(),
    }
    const before = (await admin.query(`SELECT count(*)::int AS n FROM ${SYSTEM_SCHEMA}.map_layers`)).rows[0].n
    result["10 saving a layer is rejected"] = {
        "column that is not geometry": await call("post_layer", null, { sql: layerSql, name: "x", geom_column: 2 }),
        "column out of range": await call("post_layer", null, { sql: layerSql, name: "x", geom_column: 99 }),
        "column is not a number": await call("post_layer", null, { sql: layerSql, name: "x", geom_column: "geom" }),
        "empty name": await call("post_layer", null, { sql: layerSql, name: "  ", geom_column: 3 }),
        "name too long": await call("post_layer", null, { sql: layerSql, name: "x".repeat(101), geom_column: 3 }),
        "real parameter $1 -> 400 (PG error in the LIMIT 0 check)": await call("post_layer", null, { sql: "SELECT geom FROM golden_q.places WHERE id = $1", name: "x", geom_column: 0 }),
        "unreadable role -> 403 (not sent to the tile-server)": await call("post_layer", "golden_blind", { sql: "SELECT geom FROM golden_q.places", name: "x", geom_column: 0 }),
        "SQL error (with position)": await call("post_layer", null, { sql: "SELECT geom, nosuch FROM golden_q.places", name: "x", geom_column: 0 }),
        "tile-server returns a privilege error -> 403": await call("post_layer", null, { sql: "SELECT geom, 'reject_me' AS r FROM golden_q.places", name: "x", geom_column: 0 }),
        "table_uid is not a string": await call("post_layer", null, { sql: layerSql, name: "x", geom_column: 3, table_uid: 1 }),
        "map_layers did not grow": (await admin.query(`SELECT count(*)::int AS n FROM ${SYSTEM_SCHEMA}.map_layers`)).rows[0].n - before,
    }

    // ---- 10b. list of layers one saved (GET /queries/layers; overlaying an existing layer on a map) ----
    const listLayers = async (uid: string | null) => {
        const res = await (Services.queries.get_layers as [Function, unknown])[0](
            { path: [], queryString: {}, data: {} }, { userInfo: { user: { uid, role: "user", pgRole: null } } })
        const rows = ((res.body as any)?.rows ?? []) as Record<string, unknown>[]
        return rows.map(r => ({
            ...r,
            uid: "<uid>",
            layer_id: r.layer_id === r.uid ? "<= uid>" : r.layer_id,
            source_layer: r.source_layer === r.uid ? "<= uid>" : r.source_layer,
            tile_url: String(r.tile_url).replace(String(r.uid), "<uid>").replace(/\?v=\d+$/, "?v=<cache_buster>"),
        }))
    }
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (created_user_uid, name, source_kind, query, properties) VALUES ('GOLD-OTHER-USER-001', 'Another user', 'query', 'SELECT 1', '{"source": "query_tab"}')`)
    result["10b list of own layers"] = {
        "own (newest first)": await listLayers(TEST_USER_UID),
        "seen from another user, only that user's": (await listLayers("GOLD-OTHER-USER-001")).map(r => r.name),
        "user who saved nothing": (await listLayers("GOLD-NOBODY-00001")).length,
        "no uid": (await listLayers(null)).length,
    }

    // ---- 12. lazy load (offset, server-side sorting, with or without ORDER BY) ----
    // Sorting is checked on a column with unique values (PG does not guarantee the order of rows with equal values, so the golden would be unstable)
    const page = async (sql: string, body: Body) => {
        const r = await call("post_run", null, { sql, limit: 100, ...body })
        return r.status === 200
            ? { rows: r.rows.length, first: r.rows[0], last: r.rows.at(-1), truncated_by: r.truncated_by, offset: r.offset, ordered: r.ordered }
            : r
    }
    const series = "SELECT g, g % 3 AS m, CASE WHEN g = 50 THEN NULL ELSE g END AS n, ('{\"g\": ' || g || '}')::json AS j FROM generate_series(1, 250) g ORDER BY g"
    result["12 lazy load"] = {
        "page 1 (offset 0)": await page(series, { offset: 0 }),
        "page 2 (offset 100)": await page(series, { offset: 100 }),
        "last page (offset 200)": await page(series, { offset: 200 }),
        "out of range (offset 300)": await page(series, { offset: 300 }),
        "descending (g)": await page(series, { sort: { column: 0, desc: true } }),
        "NULL is last in ascending order (n, offset 200)": await page(series, { offset: 200, sort: { column: 2, desc: false } }),
        "NULL is first in descending order (n)": await page(series, { sort: { column: 2, desc: true } }),
        "json is sorted as text": await page(series, { sort: { column: 3, desc: false } }),
        "presence of ORDER BY": {
            "with ORDER BY": (await run(null, "SELECT 1 AS a ORDER BY 1")).ordered,
            "without ORDER BY": (await run(null, "SELECT 1 AS a")).ordered,
            "only inside a subquery": (await run(null, "SELECT * FROM (SELECT 1 AS a ORDER BY 1) s")).ordered,
            "ORDER BY of the whole UNION": (await run(null, "SELECT 1 AS a UNION SELECT 2 ORDER BY 1")).ordered,
            "ORDER BY after WITH": (await run(null, "WITH x AS (SELECT 1 AS a) SELECT * FROM x ORDER BY a")).ordered,
            "cannot be parsed (left to PG)": (await run(null, "SELECT 1 FROM FROM x")).status,
        },
        "rejection": {
            "negative offset": await page(series, { offset: -1 }),
            "offset at the limit": await page(series, { offset: 10_000 }),
            "offset as a string": await page(series, { offset: "100" }),
            "sort column out of range": await page(series, { sort: { column: 9, desc: false } }),
            "sort column is geometry": await call("post_run", null, { sql: "SELECT id, geom FROM golden_q.places", sort: { column: 1, desc: false } }),
            "sort column is bytea": await call("post_run", null, { sql: "SELECT id, raw FROM golden_q.places", sort: { column: 1, desc: false } }),
            "sort has no desc": await page(series, { sort: { column: 0 } }),
            "extra key in sort": await page(series, { sort: { column: 0, desc: false, nulls: "first" } }),
            "sort is an array": await page(series, { sort: [0] }),
        },
    }

    // ---- 13. search_path ----
    const sp = async (pgRole: string | null, sql: string, searchPath: unknown) => {
        const r = await call("post_run", pgRole, { sql, search_path: searchPath })
        return r.status === 200 ? { rows: r.rows } : r
    }
    // To avoid being shaken by schemas left by other golden tests, only what was made here, plus public and kazamap (must not appear), is looked at
    const schemas = async (pgRole: string | null) => {
        const r = await call("get_schemas", pgRole)
        return r.status === 200
            ? { schemas: (r.schemas as { name: string }[]).filter(s => s.name.startsWith("golden_sp") || ["golden sp\"q", "golden_q", "public", SYSTEM_SCHEMA].includes(s.name)), default_search_path: r.default_search_path }
            : r
    }
    result["13 search_path"] = {
        "schema list (kazamap_app)": await schemas(null),
        "schema list (golden_reader; golden_sp_app has no USAGE so it is not shown)": await schemas("golden_reader"),
        "resolves unqualified names with the chosen order": await sp(null, "SELECT current_setting('search_path') AS sp, id FROM spot", ["golden_sp", "public"]),
        "empty order (pg_catalog only)": await sp(null, "SELECT pg_catalog.current_schemas(true)::text[] AS s", []),
        "nothing resolves with an empty order": await sp(null, "SELECT id FROM spot", []),
        "null is the connection default": await sp(null, "SELECT current_setting('search_path') AS sp", null),
        "a space and \" in a name are one identifier": await sp(null, "SELECT current_setting('search_path') AS sp, n FROM odd", ["golden sp\"q"]),
        "a name that would break the order is one identifier (nothing resolves because it does not exist)": await sp(null, "SELECT current_setting('search_path') AS sp, pg_catalog.current_schemas(false)::text[] AS s", ["x\", public, \"golden_sp"]),
        "duplicates are removed": await sp(null, "SELECT current_setting('search_path') AS sp", ["golden_sp", "golden_sp"]),
        "same with pg_role (kept after the role switch)": await sp("golden_reader", "SELECT current_user AS cu, current_setting('search_path') AS sp, id FROM spot", ["golden_sp"]),
        "then omitted: the previous order does not remain": await sp(null, "SELECT current_setting('search_path') AS sp", undefined),
        "rejection": {
            "not an array": await sp(null, "SELECT 1", "golden_sp"),
            "pg_catalog": await sp(null, "SELECT 1", ["golden_sp", "pg_catalog"]),
            "pg_temp": await sp(null, "SELECT 1", ["pg_temp"]),
            "empty name": await sp(null, "SELECT 1", [""]),
            "not a string": await sp(null, "SELECT 1", [1]),
            "64 bytes": await sp(null, "SELECT 1", ["x".repeat(64)]),
            "21 Japanese characters (63 bytes) pass": (await sp(null, "SELECT 1 AS ok", ["あ".repeat(21)])),
            "17 entries": await sp(null, "SELECT 1", Array.from({ length: 17 }, (_v, i) => `s${i}`)),
        },
        "saving a layer: the chosen order is saved and passed to the tile-server": await (async () => {
            const r = await call("post_layer", null, { sql: "SELECT id, geom FROM spot", name: "sp", geom_column: 1, search_path: ["golden_sp"] })
            const body = received.at(-1) ?? {}
            const row = (await admin.query(`SELECT search_path FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [r.uid])).rows[0]
            return { status: r.status, sent: body.search_path, map_layers: row?.search_path }
        })(),
        "saving a layer: when omitted, the resolved default (golden_reader has no \"$user\" schema, so public)": await (async () => {
            const r = await call("post_layer", "golden_reader", { sql: "SELECT geom FROM golden_sp.spot", name: "sp2", geom_column: 0 })
            const body = received.at(-1) ?? {}
            return { status: r.status, sent: body.search_path }
        })(),
        "saving a layer: unqualified names do not resolve with a different order (400)": await call("post_layer", null, { sql: "SELECT geom FROM spot", name: "sp3", geom_column: 0, search_path: ["public"] }),
        "saving a layer: wrong shape is 400": await call("post_layer", null, { sql: "SELECT geom FROM golden_sp.spot", name: "sp4", geom_column: 0, search_path: ["pg_catalog"] }),
    }

    // ---- 14. writes (simple mode: only the role of sql_write_access = admin by default; runs once without wrapping and COMMITs) ----
    {
        await admin.query(`
            GRANT CREATE ON SCHEMA golden_q TO kazamap_app;
            GRANT INSERT, UPDATE, DELETE ON golden_q.secret TO kazamap_app;
            CREATE TABLE golden_q.parent (id int PRIMARY KEY);
            CREATE TABLE golden_q.child (pid int REFERENCES golden_q.parent DEFERRABLE INITIALLY DEFERRED);
            GRANT INSERT, SELECT ON golden_q.parent, golden_q.child TO kazamap_app;
        `)
        const w = (sql: string, limit?: number, pgRole: string | null = null) => run(pgRole, sql, limit, "admin")
        const secretCount = async () => (await admin.query("SELECT count(*)::int AS n FROM golden_q.secret")).rows[0].n
        const lastScan = async (name: string) => (await admin.query(
            `SELECT deleted_at IS NOT NULL AS deleted FROM ${SYSTEM_SCHEMA}.tables_info WHERE table_schema = 'golden_q' AND table_name = $1 ORDER BY id DESC LIMIT 1`, [name])).rows[0] ?? null
        const before = await secretCount()
        const inserted = await w("INSERT INTO golden_q.secret VALUES (1), (2) RETURNING id, current_user AS cu")
        const afterInsert = await secretCount()
        result["14 writing"] = {
            "settings (admin)": await call("get_settings", null, undefined, "admin"),
            "settings (user)": await call("get_settings", null),
            "INSERT ... RETURNING (admin)": inserted,
            "written only once (2 rows added)": afterInsert - before,
            "UPDATE returns only the row count": await w("UPDATE golden_q.secret SET id = id + 10"),
            "a data-modifying WITH goes through the write path": await w("WITH x AS (DELETE FROM golden_q.secret WHERE id = 11 RETURNING id) SELECT count(*) AS n FROM x"),
            "RETURNING rows up to limit (the row count is the total)": await (async () => {
                const r = await w("INSERT INTO golden_q.secret SELECT g FROM generate_series(1, 150) g RETURNING id", 100)
                return { ...r, rows: r.rows?.length, first: r.rows?.[0] }
            })(),
            "EXPLAIN can run too (no scan)": await (async () => {
                const r = await w("EXPLAIN SELECT 1")
                return { status: r.status, command: r.command, rows: r.rows?.length, rescanned: r.rescanned }
            })(),
            "effect": await (async () => {
                const effectOf = async (sql: string) => { const r = await w(sql); return r.status === 200 ? r.effect : r }
                return {
                    "SHOW is none": await effectOf("SHOW search_path"),
                    "EXPLAIN is none": await effectOf("EXPLAIN SELECT 1"),
                    "EXPLAIN (ANALYZE false) is none": await effectOf("EXPLAIN (ANALYZE false) SELECT 1"),
                    "EXPLAIN ANALYZE is commit": await effectOf("EXPLAIN ANALYZE SELECT 1"),
                    "SET is session": await effectOf("SET search_path = public"),
                    "RESET is session": await effectOf("RESET search_path"),
                    "UPDATE is commit": await effectOf("UPDATE golden_q.secret SET id = id WHERE false"),
                }
            })(),
            "CREATE TABLE -> scans": await w("CREATE TABLE golden_q.made (id int)"),
            "entered by the scan": await lastScan("made"),
            "DROP TABLE -> scans": await w("DROP TABLE golden_q.made"),
            "removed by the scan": await lastScan("made"),
            "SELECT ... INTO -> scans (stmtType is SelectStmt)": await w("SELECT 1 AS id INTO golden_q.made_into"),
            "SELECT INTO entered by the scan too": await lastScan("made_into"),
            "cleaning up after SELECT INTO": (await w("DROP TABLE golden_q.made_into")).rescanned,
            "runtime error -> query_error": await w("INSERT INTO golden_q.secret SELECT 1 / (g - 3) FROM generate_series(1, 5) g"),
            "nothing is written on error (the row count does not change)": await (async () => {
                const n = await secretCount()
                await w("INSERT INTO golden_q.secret SELECT 1 / (g - 3) FROM generate_series(1, 5) g")
                return (await secretCount()) - n
            })(),
            "deferred constraint that fails at COMMIT -> query_error, nothing remains": await w("INSERT INTO golden_q.child VALUES (99)"),
            "child is empty": (await admin.query("SELECT count(*)::int AS n FROM golden_q.child")).rows[0],
            "switch to pg_role and write (same as reading; 403 without privileges)": await w("INSERT INTO golden_q.secret VALUES (5)", undefined, "golden_reader"),
            "BEGIN cannot run": await w("BEGIN"),
            "COMMIT cannot run": await w("COMMIT"),
            "syntax check only (POST /queries/parse): no error": await call("post_parse", null, { sql: "INSERT INTO golden_q.secret VALUES (1)" }, "admin"),
            "syntax check only: an error comes with a position (1-based character position)": await call("post_parse", null, { sql: "INSERT INTO golden_q.secret VALUES ('あ') ON CONFLIK DO NOTHING" }, "admin"),
            "syntax check only: not executed (no rows added)": await (async () => {
                const n = await secretCount()
                await call("post_parse", null, { sql: "INSERT INTO golden_q.secret VALUES (1)" }, "admin")
                return (await secretCount()) - n
            })(),
            "syntax check only: wrong shape": await call("post_parse", null, { sql: 1 }, "admin"),
            "COPY ... FROM STDIN cannot run": await w("COPY golden_q.secret FROM STDIN"),
            "COPY ... TO STDOUT cannot run either": await w("COPY (SELECT 1) TO STDOUT"),
            "2 statements as before": await w("INSERT INTO golden_q.secret VALUES (1); SELECT 1"),
            "SQL that cannot be parsed goes through the read path (READ ONLY)": await w("INSERT INTO golden_q.secret VALUES (1) ON CONFLIK DO NOTHING"),
            "nextval inside SELECT goes through the read path (read_only)": await w("SELECT nextval('golden_q.seq')"),
            "PREPARE is discarded together with the committed connection": await w("PREPARE golden_p AS SELECT 1"),
            "no PREPARE remains on the next connection": await run(null, "SELECT count(*)::int AS n FROM pg_prepared_statements"),
            "user gets not_a_query as before": await run(null, "INSERT INTO golden_q.secret VALUES (1)"),
        }
        // A user that admin allowed (sqlWrite of the session; re-reading is the roles golden)
        const permitted = async (sql: string) => {
            const def = Services.queries.post_run as [Function, unknown]
            const res = await def[0]({ path: [], queryString: {}, data: { sql } }, { userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole: null, sqlWrite: true } } })
            const body = res.body as any
            if (res.statusCode && res.statusCode !== 200) { return { status: res.statusCode, reason: body?.reason ?? null } }
            const { elapsed_ms: _e, ...rest } = body.rows[0]
            return { status: 200, ...rest }
        }
        result["14 writing"] = {
            ...result["14 writing"] as object,
            "a user with permission can write": await permitted("UPDATE golden_q.secret SET id = id WHERE false"),
        }
        appConfig.sql_write_access = "none"
        result["14 writing"] = {
            ...result["14 writing"] as object,
            "none: admin gets not_a_query too": await w("INSERT INTO golden_q.secret VALUES (1)"),
            "none: settings": await call("get_settings", null, undefined, "admin"),
            "none: a user with permission gets not_a_query too": await permitted("UPDATE golden_q.secret SET id = id WHERE false"),
        }
        appConfig.sql_write_access = "unknown"
        result["14 writing"] = {
            ...result["14 writing"] as object,
            "unknown value is none (fails closed)": await w("UPDATE golden_q.secret SET id = id WHERE false"),
            "unknown value: settings": await call("get_settings", null, undefined, "admin"),
            "an unknown value is rejected by the setup check": await CheckAppConfig({ cors: [], tile_server_endpoint: "http://t", sql_write_access: "unknown" }),
            "none, admin and omitted pass": [await CheckAppConfig({ cors: [], tile_server_endpoint: "http://t", sql_write_access: "none" }),
                await CheckAppConfig({ cors: [], tile_server_endpoint: "http://t", sql_write_access: "admin" }), await CheckAppConfig({ cors: [], tile_server_endpoint: "http://t" })],
        }
        delete appConfig.sql_write_access
        dbConfig.sql_mode = "strict"
        result["14 writing"] = {
            ...result["14 writing"] as object,
            "strict mode: admin gets not_a_query too": await w("INSERT INTO golden_q.secret VALUES (1)", undefined, "golden_reader"),
            "strict mode: settings": await call("get_settings", "golden_reader", undefined, "admin"),
            "strict mode: a user with permission gets not_a_query too": await permitted("UPDATE golden_q.secret SET id = id WHERE false"),
        }
        dbConfig.sql_mode = "simple"
        // Do not leave it in the next group (others_can_create of the schema list)
        await admin.query("REVOKE CREATE ON SCHEMA golden_q FROM kazamap_app")
    }

    // ---- 15. paths that were not checked ----
    {
        await admin.query(`
            CREATE DOMAIN golden_q.dj AS json;
            CREATE DOMAIN golden_q.db AS boolean;
            GRANT USAGE ON DOMAIN golden_q.dj, golden_q.db TO kazamap_app;
        `)
        /** Column shape (name, type, kind), rows and cut-off */
        const shaped = async (sql: string) => {
            const r = await run(null, sql)
            return r.status === 200
                ? { columns: r.columns.map((c: { name: string, type: string, kind: string }) => [c.name, c.type, c.kind]), rows: r.rows, truncated_by: r.truncated_by }
                : r
        }
        appConfig.query = { max_result_bytes: 1000 }
        const oversized = {
            "text: row 3 exceeds the limit -> up to 2 rows, size": await shaped("SELECT g, CASE WHEN g = 3 THEN repeat('x', 2000) ELSE 'a' END AS s FROM generate_series(1, 5) g"),
            "json: row 3 exceeds the limit": await shaped("SELECT g, CASE WHEN g = 3 THEN json_build_object('k', repeat('x', 2000)) ELSE '{}'::json END AS j FROM generate_series(1, 5) g"),
            "geometry: row 3 exceeds the limit": await shaped("SELECT g, CASE WHEN g = 3 THEN ST_Buffer('SRID=4326;POINT(0 0)'::geometry, 1, 500) ELSE 'SRID=4326;POINT(0 0)'::geometry END AS geom FROM generate_series(1, 5) g"),
            // A domain column arrives as a column of the base type (RowDescription sends the base type). It is the same even if the wrapping stage is added.
            "a domain column is treated as its base type (same as before wrapping)": await shaped(`SELECT '{"a": 1}'::golden_q.dj AS dj, true::golden_q.db AS db`),
        }
        delete appConfig.query

        // Even if the borrowed connection and the idle connection are cut on the PG side, the api does not go down and the next request passes
        const killed = await (async () => {
            const warmed = await run(null, "SELECT 1 AS one")
            const borrowed = await Client(true)
            const pid = (await Query<{ pid: number }>({ text: "SELECT pg_backend_pid() AS pid" }, borrowed))![0].pid
            const terminated = (await admin.query(
                `SELECT count(*)::int AS n FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                 WHERE usename = 'kazamap_app' AND datname = current_database() AND pid <> pg_backend_pid()) t`)).rows[0].n
            await new Promise(resolve => setTimeout(resolve, 300))
            const borrowedError = await Query({ text: "SELECT 1" }, borrowed).then(() => "no error", () => "error")
            await RollbackAndRelease(borrowed)
            return {
                "previous request": warmed.status,
                "a connection was terminated": terminated > 0 && pid > 0,
                "the next statement on the borrowed connection errors": borrowedError,
                "the next request passes": await run(null, "SELECT 2 AS two"),
                "once more": await run(null, "SELECT 3 AS three"),
            }
        })()

        // Session state left by paths that COMMIT (import, edit, creating a cache table): temp VIEW, PREPARE, WITH HOLD cursor, LISTEN is
        // not visible to the next borrower after RollbackAndRelease returns it. pg-pool hands out the last returned connection next, so the same connection is confirmed by pid.
        const leftovers = await (async () => {
            const first = await Client(true)
            const pid = (await Query<{ pid: number }>({ text: "SELECT pg_backend_pid() AS pid" }, first))![0].pid
            await Query({ text: `CREATE TEMP VIEW golden_leak AS SELECT 'leak'::text AS x; PREPARE golden_p2 AS SELECT 1;
                DECLARE golden_c CURSOR WITH HOLD FOR SELECT 1; LISTEN golden_ch; COMMIT` }, first)
            await RollbackAndRelease(first)
            const next = await Client(true)
            try {
                const probe = (await Query<Record<string, number>>({ text: `SELECT pg_backend_pid() AS pid,
                    (SELECT count(*)::int FROM pg_catalog.pg_class WHERE relname = 'golden_leak' AND relpersistence = 't') AS temp_views,
                    (SELECT count(*)::int FROM pg_catalog.pg_prepared_statements) AS prepared,
                    (SELECT count(*)::int FROM pg_catalog.pg_cursors WHERE name <> '') AS cursors,
                    (SELECT count(*)::int FROM pg_catalog.pg_listening_channels()) AS listening` }, next))![0]
                const { pid: nextPid, ...left } = probe
                return { "the next borrower gets the same connection": nextPid === pid, "what remains": left }
            } finally {
                await RollbackAndRelease(next)
            }
        })()
        result["15 paths not checked before"] = {
            "value that is too large (max_result_bytes: 1000)": oversized,
            "does not go down when connections are cut": killed,
            "session state is not left to the next borrower": leftovers,
        }
    }

    // ---- 11. strict mode (login connection of pg_role) ----
    dbConfig.sql_mode = "strict"
    result["11 strict mode"] = {
        "settings (with connection info)": await call("get_settings", "golden_reader"),
        "settings (without connection info)": await call("get_settings", "golden_blind"),
        "runs with the login role": await run("golden_reader", "SELECT current_user AS cu, session_user AS su, current_setting('transaction_read_only') AS ro"),
        "readable table": await run("golden_reader", "SELECT id, name FROM golden_q.places ORDER BY id"),
        "unreadable table -> 403": await run("golden_reader", "SELECT * FROM golden_q.secret"),
        "cannot move to kazamap_app": await run("golden_reader", "SELECT set_config('role', 'kazamap_app', true)"),
        "still itself even after RESET ROLE": await run("golden_reader", "SELECT set_config('role', 'none', true) AS r, current_user AS cu"),
        "pg_role without connection info -> 403": await run("golden_blind", "SELECT 1"),
        "no pg_role -> 403": await run(null, "SELECT 1"),
        "saving a layer: asks the tile-server for the login connection (role_login)": await (async () => {
            const r = await call("post_layer", "golden_reader", { sql: "SELECT geom FROM golden_q.places", name: "x", geom_column: 0 })
            const body = received.at(-1) ?? {}
            return { status: r.status, pg_role: body.pg_role, role_login: body.role_login ?? null }
        })(),
        "saving a layer: the tile-server cannot use the login connection -> 403": await (async () => {
            rejectRoleLogin = true
            try {
                return await call("post_layer", "golden_reader", { sql: "SELECT geom FROM golden_q.places", name: "y", geom_column: 0 })
            } finally {
                rejectRoleLogin = false
            }
        })(),
        "search_path can be chosen": await sp("golden_reader", "SELECT current_user AS cu, current_setting('search_path') AS sp, id FROM spot", ["golden_sp"]),
        "omitted stays the login connection default": await sp("golden_reader", "SELECT current_setting('search_path') AS sp", null),
        "schema list (login role)": await schemas("golden_reader"),
    }
    dbConfig.sql_mode = "simple"
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info, ${SYSTEM_SCHEMA}.map_layers`).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

// The OIDs of extension types (geometry, etc.) change every time the DB is created (CI uses a new DB each time). Only built-in types (below 16384) keep their value.
const FIRST_NORMAL_OID = 16384
const stableOids = (v: unknown): unknown => Array.isArray(v) ? v.map(stableOids)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) =>
        [k, k === "type_oid" && typeof x === "number" && x >= FIRST_NORMAL_OID ? "<extension>" : stableOids(x)]))
    : v
compareGolden(GOLDEN_PATH, stableOids(result))
