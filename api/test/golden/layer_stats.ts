// Golden test for layer paint statistics and the column list.
//   GET  /layers/:uid/columns
//   GET  /layers/:uid/datasource (columns, and for a query layer the SQL passed to tile-server; the CartoCSS of the style export)
//   POST /layers/:uid/stats (quantile / equal / jenks / unique, filtering, query layers, VIEW, TABLESAMPLE, per-column GRANT, timeout)
//
// Creates and scans schema golden_ls in the verification DB (kazamap_golden). tile-server is a stub
// (being able to create a layer is enough; stats do not call tile-server). Results are compared with layer_stats.golden.json.
//
//   cd api && npm run test:golden

import "ansuko/plugins/prototype"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "layer_stats.golden.json")
const OTHER_USER_UID = "GOLD-OTHER-USER-001"

// Check a short timeout (the default is 5 seconds)
setupConfig({ tile_server_endpoint: "/tiles", sql_access: "user", transaction: { stats: { statement_timeout: "1s" } } })

// ---- tile-server stub (create and read only) ----
const tiles = new Map<string, Record<string, unknown>>()
let tileCalls = 0
/** Registered SQL (layer_id -> sql) */
const tileSql = new Map<string, unknown>()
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
            return send(200, { result: true, rows: ids.flatMap(id => tiles.get(id) ?? []) })
        }
        tileCalls++
        if (req.method === "POST" && url.pathname === "/layers") {
            const data = JSON.parse(body)
            const row = { layer_id: data.layer_id, cache_buster: "0", srid: 4326, tile_url_template: `/tiles/${data.layer_id}/{z}/{x}/{y}.pbf` }
            tiles.set(data.layer_id, row)
            tileSql.set(data.layer_id, data.sql)
            return send(201, { result: true, rows: [row] })
        }
        send(404, {})
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")

const ROLES = ["golden_reader", "golden_owner"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_ls CASCADE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
               WHERE g.rolname = 'golden_reader' AND u.rolname = 'kazamap_app') THEN
        REVOKE golden_reader FROM kazamap_app;
    END IF;
END $$;
`

const SETUP_SQL = `
CREATE SCHEMA golden_ls AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_ls TO kazamap_app, golden_reader;
SET ROLE golden_owner;
-- columns of different types (integer, number, numeric, boolean, string, jsonb); includes NULL values, rows with NULL geometry and NaN
CREATE TABLE golden_ls.parks (
    id int PRIMARY KEY, name text, kind text, visitors int, score float8, area numeric(10, 2), open boolean, doc jsonb,
    "Mixed Case" int, geom geometry(Point, 4326), geom2 geometry(Point, 3857)
);
INSERT INTO golden_ls.parks
SELECT g, 'p' || g,
       (ARRAY['forest', 'forest', 'forest', 'pond', 'pond', 'plaza'])[1 + g % 6],
       -- skewed distribution (Jenks separates the clusters): 10 rows of 1-10, 5 rows of 101-105, 3 rows of 1000, 2 NULLs (row 19 also has NULL geometry)
       CASE WHEN g <= 10 THEN g WHEN g <= 15 THEN 90 + g WHEN g <= 18 THEN 1000 ELSE NULL END,
       CASE WHEN g = 20 THEN 'NaN'::float8 ELSE g * 0.5 END,
       g * 1.25, g % 2 = 0, jsonb_build_object('k', g), g % 3,
       CASE WHEN g = 19 THEN NULL ELSE ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) END,
       ST_Transform(ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326), 3857)
FROM generate_series(1, 20) g;
CREATE VIEW golden_ls.parks_v AS SELECT id, kind, visitors, geom FROM golden_ls.parks WHERE id <= 10;
-- column-level GRANT (golden_reader cannot read secret)
CREATE TABLE golden_ls.colgrant (id int PRIMARY KEY, pub int, secret int, geom geometry(Point, 4326));
INSERT INTO golden_ls.colgrant SELECT g, g, g, 'SRID=4326;POINT(1 1)' FROM generate_series(1, 5) g;
-- large table (estimated rows over 100k -> TABLESAMPLE)
CREATE TABLE golden_ls.big (id int PRIMARY KEY, v int, geom geometry(Point, 4326));
INSERT INTO golden_ls.big SELECT g, g % 100, ST_SetSRID(ST_MakePoint(139 + (g % 1000) * 0.001, 35 + (g / 1000) * 0.001), 4326) FROM generate_series(1, 150000) g;
ANALYZE golden_ls.big;
-- slow (10ms per row -> 200 rows exceed the 1 second statement_timeout)
CREATE VIEW golden_ls.slow AS SELECT g AS id, g AS v, ST_SetSRID(ST_MakePoint(139, 35), 4326)::geometry(Point, 4326) AS geom FROM generate_series(1, 200) g WHERE pg_sleep(0.01) IS NOT NULL;
GRANT SELECT ON ALL TABLES IN SCHEMA golden_ls TO kazamap_app;
GRANT SELECT ON golden_ls.colgrant TO golden_reader;
RESET ROLE;
GRANT golden_reader TO kazamap_app WITH INHERIT FALSE, SET TRUE;
TRUNCATE ${SYSTEM_SCHEMA}.map_layers;
`

type Body = Record<string, unknown>
// Like the session, also holds the usable roles and the default role (a layer reads with the recorded role; a layer without one reads with the owner's default role.
// The user themselves also uses the default role, not the current role)
const userOf = (uid: string, pgRole: string | null, role: string) =>
    ({ userInfo: { user: { uid, role, pgRole, pgRoles: pgRole ? [pgRole] : [], defaultPgRole: pgRole ?? undefined } } })
const ME = { uid: TEST_USER_UID, pgRole: null as string | null, role: "user" }
const OTHER = { uid: OTHER_USER_UID, pgRole: null as string | null, role: "user" }
type Who = typeof ME

const callAs = async (who: Who, service: string, method: string, routePath: string[], data?: Body, queryString: Record<string, string> = {}) => {
    const def = Services[service][method]
    const res = await RunService(def, { path: routePath, queryString, data }, userOf(who.uid, who.pgRole, who.role))
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null }
        : { status: 200, ...(Array.isArray(body.rows) && body.rows.length !== 1 ? { rows: body.rows } : body.rows[0]) }
}
const layers = (who: Who, method: string, routePath: string[], data?: Body, queryString?: Record<string, string>) => callAs(who, "layers", method, routePath, data, queryString)

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

let uids = new Map<string, string>()
const uidOf = (name: string) => uids.get(name)!
const scan = async () => {
    const r = await callAs(ME, "tables", "post_scan", [])
    if (r.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(r)}`) }
    uids = new Map((await admin.query(`
        SELECT table_schema || '.' || table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_ls'`))
        .rows.map(r => [r.name, r.uid]))
}
const tableLayer = async (name: string, table: string, geom = "geom", filter?: unknown) => {
    const r = await layers(ME, "post_index", [], { name, source: { kind: "table", table_uid: uidOf(table), geom_column: geom, ...(filter ? { filter } : {}) } })
    if (r.status !== 200) { throw new Error(`create failed: ${JSON.stringify(r)}`) }
    return r.uid as string
}
const stats = (uid: string, column: string, method: string, classes: number, who: Who = ME) =>
    layers(who, "post_index", [uid, "stats"], { column, method, classes })

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await scan()
    // After the scan switch to per-column GRANT (secret cannot be read)
    await admin.query(`REVOKE SELECT ON golden_ls.colgrant FROM golden_reader; GRANT SELECT (id, pub, geom) ON golden_ls.colgrant TO golden_reader`)

    const parks = await tableLayer("Parks", "golden_ls.parks")
    const calls = tileCalls

    result["01 column list"] = {
        "table (the key, geometry columns and other geometry columns are not listed)": await layers(ME, "get_index", [parks, "columns"]),
        "another user -> 404": await layers(OTHER, "get_index", [parks, "columns"]),
        "unknown subpath -> 404": await layers(ME, "get_index", [parks, "nope"]),
        "datasource (sql is null for a table; columns equal columns)": await layers(ME, "get_index", [parks, "datasource"]),
        "datasource: another user -> 404": await layers(OTHER, "get_index", [parks, "datasource"]),
        "datasource?srid=4326 (proj4)": ((await layers(ME, "get_index", [parks, "datasource"], undefined, { srid: "4326" })) as any).proj4,
        "datasource?srid=999999 (not in spatial_ref_sys -> null)": ((await layers(ME, "get_index", [parks, "datasource"], undefined, { srid: "999999" })) as any).proj4,
        "datasource?srid=abc -> 400": await layers(ME, "get_index", [parks, "datasource"], undefined, { srid: "abc" }),
    }

    result["02 classification of numbers"] = {
        "quantile 4 (visitors; NULL and rows with NULL geometry are not counted)": await stats(parks, "visitors", "quantile", 4),
        "equal interval 3": await stats(parks, "visitors", "equal", 3),
        "Jenks 3 (clusters of 1-10, 101-105 and 1000)": await stats(parks, "visitors", "jenks", 3),
        "Jenks with more classes than distinct values (capped at the number of distinct values)": await stats(parks, "Mixed Case", "jenks", 5),
        "float8 (NaN excluded)": await stats(parks, "score", "quantile", 2),
        "numeric": await stats(parks, "area", "equal", 2),
        "column with a space and capitals in its name": await stats(parks, "Mixed Case", "quantile", 3),
    }

    result["03 categories"] = {
        "string (most frequent first)": await stats(parks, "kind", "unique", 5),
        "cut at the limit (the rest goes to other_count)": await stats(parks, "kind", "unique", 1),
        "integer (kept as a number)": await stats(parks, "Mixed Case", "unique", 5),
        "boolean (as text)": await stats(parks, "open", "unique", 5),
        "numeric of a number column (as text)": await stats(parks, "area", "unique", 2),
    }

    result["04 rejected inputs"] = {
        "quantile on a non-numeric column -> 400": await stats(parks, "kind", "quantile", 3),
        "jsonb -> 400": await stats(parks, "doc", "unique", 3),
        "float as category -> 400 (cannot be compared by equality)": await stats(parks, "score", "unique", 3),
        "geometry column -> 400": await stats(parks, "geom", "unique", 3),
        "key column -> 400": await stats(parks, "__kazamap_key", "unique", 3),
        "no such column -> 400": await stats(parks, "nope", "quantile", 3),
        "string that looks like an identifier -> 400": await stats(parks, 'visitors" FROM pg_roles --', "quantile", 3),
        "unknown method -> 400": await stats(parks, "visitors", "median", 3),
        "class count out of range (1) -> 400": await stats(parks, "visitors", "quantile", 1),
        "class count out of range (11) -> 400": await stats(parks, "visitors", "equal", 11),
        "category count out of range (21) -> 400": await stats(parks, "kind", "unique", 21),
        "class count is not an integer -> 400": await stats(parks, "visitors", "equal", 2.5),
        "another user -> 404": await stats(parks, "visitors", "quantile", 3, OTHER),
        "no such layer -> 404": await stats("NOPE-NOPE-NOPE-NOPE", "visitors", "quantile", 3),
    }

    // Filtering (RowsFilter): 10 rows with kind = forest (the 19 with NULL geometry are not counted). visitors has 9 after excluding the 20 with NULL.
    const forest = await tableLayer("Forest", "golden_ls.parks", "geom", [{ column: "kind", op: "eq", value: "forest" }])
    result["05 with a filter"] = {
        "categories (forest only)": await stats(forest, "kind", "unique", 5),
        "quantile": await stats(forest, "visitors", "quantile", 2),
    }

    // A layer on another geometry column (geom2; geom does not appear in the columns)
    const parks2 = await tableLayer("Parks (3857)", "golden_ls.parks", "geom2")
    result["06 other geometry column"] = {
        "column list (geom is not listed either)": ((await layers(ME, "get_index", [parks2, "columns"])).rows as any[]).map(c => c.name),
        "rows with NULL geometry (19) are counted too": (await stats(parks2, "kind", "unique", 5) as any).count,
    }

    const view = await tableLayer("VIEW", "golden_ls.parks_v")
    result["07 VIEW (not sampled)"] = await stats(view, "visitors", "quantile", 2)

    const big = await tableLayer("Big", "golden_ls.big")
    const bigStats = await stats(big, "v", "unique", 3) as any
    result["08 large table (TABLESAMPLE)"] = {
        sampled: bigStats.sampled,
        "only a part was counted": bigStats.count > 50_000 && bigStats.count < 150_000,
        "gives the same result (REPEATABLE)": (await stats(big, "v", "unique", 3) as any).count === bigStats.count,
        "quantile is sampled too": (await stats(big, "v", "quantile", 4) as any).sampled,
    }

    const colgrant = await tableLayer("Column-level", "golden_ls.colgrant")
    result["09 column-level GRANT (golden_reader)"] = {
        "column list (secret is not listed)": ((await layers({ ...ME, pgRole: "golden_reader" }, "get_index", [colgrant, "columns"])).rows as any[]).map(c => c.name),
        "secret -> 400": await stats(colgrant, "secret", "quantile", 2, { ...ME, pgRole: "golden_reader" }),
        "pub": await stats(colgrant, "pub", "equal", 2, { ...ME, pgRole: "golden_reader" }),
        // The connection role (no pg_role) can read
        "without pg_role secret is readable too": (await stats(colgrant, "secret", "equal", 2) as any).status,
    }

    const query = await layers(ME, "post_index", [], {
        name: "Query", source: { kind: "query", sql: "SELECT id, kind, visitors * 2 AS twice, geom, geom2 FROM golden_ls.parks", geom_column: 3 },
    })
    result["10 query layer"] = {
        "column list (other geometry columns are dropped)": await layers(ME, "get_index", [query.uid, "columns"]),
        "datasource (sql is the same assembled SQL handed to tile-server)": await layers(ME, "get_index", [query.uid, "datasource"]),
        "same as the SQL registered with tile-server": ((await layers(ME, "get_index", [query.uid, "datasource"])) as any).sql === tileSql.get(query.uid),
        "quantile": await stats(query.uid, "twice", "quantile", 2),
        "categories": await stats(query.uid, "kind", "unique", 2),
    }

    const slow = await tableLayer("Slow", "golden_ls.slow")
    result["11 timeout -> 504"] = await stats(slow, "v", "quantile", 2)

    await admin.query("DROP TABLE golden_ls.colgrant")
    result["12 source table dropped -> 409"] = await stats(colgrant, "pub", "equal", 2)

    result["13 tile-server is not called"] = tileCalls === calls + 7
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info, ${SYSTEM_SCHEMA}.map_layers`).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
