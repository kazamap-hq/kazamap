// Golden test for the completion candidates of the SQL editor (GET /queries/catalog) and identifier quoting (shared/helpers/pg_ident.ts).
//
// Creates schemas golden_qc (readable) and golden_qc_blind (no USAGE) in the verification DB (kazamap_golden), scans with kazamap_app, then
// changes the effective role and calls catalog. Covers invisible schemas, tables not in read_roles, per-column GRANT, REVOKE after a scan, 'PUBLIC',
// is_hidden, sql_access: none, no connection info in strict mode, and guests (through the router). Functions are only those of PostGIS-type extensions
// and only names that have a page in the manual (the count changes by version, so the count is checked as a range and the contents by a few names).
// Quoting must match PG's quote_ident for all keywords (pg_get_keywords()) and boundary names. Results are compared with queries_catalog.golden.json.
//
//   cd api && npx tsx test/golden/queries_catalog.ts

import "ansuko/plugins/prototype"
import pg from "pg"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "queries_catalog.golden.json")

setupConfig({ sql_access: "user" }, { roles: {} })

const { Services } = await import("@src/service/index")
const { default: AppRouter } = await import("@src/router")
const { Close } = await import("kazamap-shared/helpers/db")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { QuoteIdent, QuoteQualified } = await import("kazamap-shared/helpers/pg_ident")
const { PostgisManualUrl } = await import("kazamap-shared/helpers/postgis_manual")

const ROLES = ["golden_reader", "golden_blind", "golden_cat_col"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_qc, golden_qc_blind CASCADE;
`

const SETUP_SQL = `
CREATE SCHEMA golden_qc;
CREATE SCHEMA golden_qc_blind;
GRANT USAGE ON SCHEMA golden_qc TO kazamap_app, golden_reader, golden_blind, golden_cat_col;
GRANT USAGE ON SCHEMA golden_qc_blind TO kazamap_app;

-- Readable: column names that need quoting (Japanese, uppercase, reserved word) and a comment
CREATE TABLE golden_qc.roads (id int PRIMARY KEY, "名前" text, "Mixed" text, "select" int, geom geometry(LineString, 4326));
COMMENT ON COLUMN golden_qc.roads."名前" IS 'road name';
CREATE VIEW golden_qc.road_names AS SELECT id, "名前" FROM golden_qc.roads;
-- Column-level GRANT only (golden_cat_col gets only id and pub)
CREATE TABLE golden_qc.colgrant (id int PRIMARY KEY, pub text, secret text);
-- GRANT to PUBLIC
CREATE TABLE golden_qc.pub (id int);
-- No GRANT to golden_reader
CREATE TABLE golden_qc.hidden_from_reader (id int, note text);
-- REVOKE after the scan (table-level -> columns only, and the whole table)
CREATE TABLE golden_qc.narrowed (id int, keep text, gone text);
CREATE TABLE golden_qc.revoked (id int);
-- Hidden from the list
CREATE TABLE golden_qc.hidden_meta (id int);
-- No USAGE on the schema
CREATE TABLE golden_qc_blind.t (id int);

GRANT SELECT ON ALL TABLES IN SCHEMA golden_qc, golden_qc_blind TO kazamap_app;
GRANT SELECT ON golden_qc.roads, golden_qc.road_names, golden_qc.colgrant, golden_qc.narrowed, golden_qc.revoked, golden_qc.hidden_meta TO golden_reader;
GRANT SELECT ON golden_qc_blind.t TO golden_reader;
GRANT SELECT (id, pub) ON golden_qc.colgrant TO golden_cat_col;
GRANT SELECT ON golden_qc.pub TO PUBLIC;
`

const user = (pgRole: string | null, role = "user") => ({ userInfo: { user: { uid: TEST_USER_UID, role, pgRole } } })

const catalog = async (pgRole: string | null, role = "user") => {
    const def = Services.queries.get_catalog as [Function, unknown]
    const res = await def[0]({ path: [], queryString: {} }, user(pgRole, role))
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null }
        : { status: 200, ...body.rows[0] }
}

/** Only the tables of golden_qc and golden_qc_blind (not affected by leftovers of other golden tests) */
const tablesOf = async (pgRole: string | null) => {
    const c = await catalog(pgRole)
    if (c.status !== 200) { return c }
    return (c.tables as any[]).filter(t => ["golden_qc", "golden_qc_blind"].includes(t.schema))
}

/** Goes through the router (401 for guests, path resolution) */
const route = (method: string, urlPath: string, userInfo: unknown) => new Promise<number>(resolve => {
    let status = 200
    const res: any = {
        status: (s: number) => { status = s; return res },
        json: () => { resolve(status); return res },
        send: () => res,
        set: () => res,
        cookie: () => res,
        redirect: () => res,
        end: () => { resolve(status); return res },
        writableEnded: false,
    }
    void AppRouter({ method, path: urlPath, url: urlPath, cookies: {}, userInfo, query: {}, headers: {}, body: {} } as any, res)
})

const scan = async () => {
    const r = await Services.tables.post_scan[0]({ path: [], queryString: {}, data: {} }, user(null))
    if (r.statusCode && r.statusCode !== 200) { throw new Error("scan failed") }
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
    await scan()

    // Hide from the list (updating meta information; admin can fix it regardless of write_roles)
    const hiddenUid = (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_qc' AND table_name = 'hidden_meta'`)).rows[0].uid
    const detail = await Services.tables.get_index[0]({ path: [hiddenUid], queryString: {} }, user(null))
    const put = await Services.tables.put_index[0](
        { path: [hiddenUid], queryString: {}, data: { base_updated_at: new Date(detail.body.rows[0].updated_at).toISOString(), is_hidden: true } },
        user(null, "admin"))
    if (put.statusCode && put.statusCode !== 200) { throw new Error(`put failed ${put.statusCode}`) }

    // ---- 1. tables and columns ----
    result["01 tables and columns"] = {
        "golden_reader (tables without schema USAGE or without GRANT are not shown; PUBLIC is shown)": await tablesOf("golden_reader"),
        "golden_blind (PUBLIC only)": await tablesOf("golden_blind"),
        "golden_cat_col (a table with only column-level GRANT is not shown, same as GET /tables; PUBLIC is shown)": await tablesOf("golden_cat_col"),
        "no pg_role (connection role kazamap_app; everything)": (await tablesOf(null) as any[]).map?.(t => `${t.schema}.${t.name}`),
    }

    // ---- 2. REVOKE after a scan (even before re-scanning, what cannot be read in the current catalog is not shown) ----
    await admin.query(`
        REVOKE SELECT ON golden_qc.narrowed FROM golden_reader;
        GRANT SELECT (id, keep) ON golden_qc.narrowed TO golden_reader;
        REVOKE SELECT ON golden_qc.revoked FROM golden_reader;
    `)
    result["02 after REVOKE (before a scan)"] = (await tablesOf("golden_reader") as any[])
        .filter(t => ["narrowed", "revoked"].includes(t.name))
    // When the table is gone (before a scan), the snapshot stays (same as VISIBLE_TABLES_SQL; opening it gives 409 rescan_required)
    await admin.query(`DROP TABLE golden_qc.narrowed`)
    result["02 after REVOKE (before a scan)"] = {
        "narrowed to columns / REVOKE on the whole table": result["02 after REVOKE (before a scan)"],
        "dropped (snapshot stays)": (await tablesOf("golden_reader") as any[]).filter(t => t.name === "narrowed"),
    }

    // ---- 3. PostGIS functions ----
    const c = await catalog("golden_reader")
    const fns = c.functions as any[]
    const by = (name: string) => fns.filter(f => f.name === name)
    result["03 functions"] = {
        "postgis_version is major.minor": /^\d+\.\d+$/.test(c.postgis_version),
        "count is 300 to 500 (only names that have a manual page)": fns.length >= 300 && fns.length <= 500,
        "only extension schemas": [...new Set(fns.map(f => f.schema))].sort(),
        "no names starting with _": fns.every(f => !f.name.startsWith("_")),
        "(schema, name) is unique": new Set(fns.map(f => `${f.schema}.${f.name}`)).size === fns.length,
        "labels keep letter case": ["ST_Buffer", "ST_AsGeoJSON", "ST_DWithin", "PostGIS_Full_Version"].map(n => by(n).length === 1),
        "internal functions (box2d_in, geometry_gist_*) and tiger are not shown": fns.filter(f => /^(box2d_in|geometry_gist_|geocode|normalize_address)/i.test(f.name)).map(f => f.name),
        "ST_Buffer (overloads are merged)": by("ST_Buffer"),
        "ST_Intersects (RT_ pages are dropped without raster)": by("ST_Intersects").map(f => f.pages),
        "ST_Simplify (TP_ pages are dropped without postgis_topology; the verification DB has none)": by("ST_Simplify").map(f => ({ schema: f.schema, pages: f.pages })),
        "non-STRICT functions exist (aggregates such as ST_Collect)": fns.some(f => f.signatures.some((s: any) => !s.strict)),
    }

    // ---- 4. not usable ----
    appConfig.sql_access = "none"
    result["04 not usable"] = { "sql_access: none -> 403": await catalog("golden_reader") }
    appConfig.sql_access = "admin"
    result["04 not usable"] = {
        ...result["04 not usable"] as object,
        "user with sql_access: admin -> 403": await catalog("golden_reader"),
        "admin with sql_access: admin -> 200": (await catalog("golden_reader", "admin")).status,
    }
    appConfig.sql_access = "user"
    dbConfig.sql_mode = "strict"
    result["04 not usable"] = {
        ...result["04 not usable"] as object,
        "strict mode without connection info -> 403": await catalog("golden_reader"),
        "strict mode without pg_role -> 403": await catalog(null),
    }
    dbConfig.sql_mode = "simple"
    result["04 not usable"] = {
        ...result["04 not usable"] as object,
        "router: guest -> 401": await route("GET", "/queries/catalog", { isApi: false, role: "guest" }),
    }

    // ---- 5. quoting (matches PG's quote_ident) ----
    const keywords = (await admin.query("SELECT word, catcode FROM pg_catalog.pg_get_keywords() ORDER BY word")).rows as { word: string, catcode: string }[]
    const names = [
        ...keywords.map(k => k.word),
        "", "a", "_a", "a1", "1a", "A", "aB", "a$b", "$a", "a b", "a\"b", "\"", "名前", "ｱ", "é", "a-b", "a.b", "_", "__", "z9_",
        "user", "users", "geom", "Geom", "select", "selects", "public",
    ]
    const pgQuoted = (await admin.query("SELECT n, pg_catalog.quote_ident(n) AS q FROM pg_catalog.unnest($1::text[]) n", [names])).rows as { n: string, q: string }[]
    result["05 quoting"] = {
        "keyword count (PG)": keywords.length,
        "count per quote/no-quote category (PG catcode)": Object.fromEntries(["U", "C", "T", "R"].map(cc => [cc, keywords.filter(k => k.catcode === cc).length])),
        "names that differ from PG quote_ident": pgQuoted.filter(r => QuoteIdent(r.n) !== r.q).map(r => ({ name: r.n, pg: r.q, ts: QuoteIdent(r.n) })),
        "examples": Object.fromEntries(["名前", "Mixed", "select", "a$b", "a\"b", "user", "geom"].map(n => [n, QuoteIdent(n)])),
        "qualified": QuoteQualified("golden qc", "名前"),
    }

    // ---- 6. manual URLs ----
    result["06 manual URLs"] = {
        "3.5 ja": PostgisManualUrl("3.5", "ja", "ST_Buffer"),
        "3.5 en": PostgisManualUrl("3.5", "en", "ST_Buffer"),
        "3.4 ja": PostgisManualUrl("3.4", "ja", "RT_ST_Intersects"),
        "3.3 ja (no translation)": PostgisManualUrl("3.3", "ja", "ST_Buffer"),
        "4.0 ja": PostgisManualUrl("4.0", "ja", "ST_Buffer"),
    }
} finally {
    dbConfig.sql_mode = "simple"
    appConfig.sql_access = "user"
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
