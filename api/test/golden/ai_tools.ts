// Golden test for the AI read tools (shared/ai/tools).
//
// - Tool definition rules: name (snake_case, unique), description (English, ASCII), and the input JSON Schema stays within the subset allowed for tool definitions
// - Input validation: unknown fields, wrong types, missing required fields, null for an optional field (treated as absent)
// - Runs the tools over real HTTP from node (express on 127.0.0.1 with AuthGateway -> router), using both a cookie session and the user's own API key (kz_)
//   (the same FetchApiCaller as MCP; the in-screen conversation uses the same part with a cookie)
// - Invisible tables are not_found; in strict mode without a role it is role_required (same as the API); with an API key get_current_role returns only the key's role and api_key: true
// - Row filtering (30 rows x 40 columns, 200 characters, geometry summary, offset and next_offset); run_query rejects write statements even for users who can write (read_only)
// - open_url shape (ViewUrl with the origin prepended); tile_url and cog_url are not given to the AI
//
//   cd api && npx tsx test/golden/ai_tools.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; keys get the golden_aitools: prefix and are removed at the end). tile-server is a stub

import "ansuko/plugins/prototype"
import { readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import bodyParser from "body-parser"
import cookieParser from "cookie-parser"
import express from "express"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "ai_tools.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
const ORIGIN = "https://kazamap.example.jp"

const USER_UID = "GOLD-AITL-USER-0001"
const ADMIN_UID = "GOLD-AITL-ADMN-0001"
const NOROLE_UID = "GOLD-AITL-NORL-0001"
const UIDS = [USER_UID, ADMIN_UID, NOROLE_UID]
const ROLE = "golden_ai_r"

setupConfig({ tile_server_endpoint: "/tiles", sql_access: "user", role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_aitools:"

// ---- tile-server stub (enough to create one query layer; same as queries.ts) ----
const registered = new Map<string, Record<string, unknown>>()
const stub = http.createServer((req, res) => {
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
        const send = (status: number, data: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)) }
        const url = new URL(req.url ?? "/", "http://stub")
        if (req.method === "GET" && url.pathname === "/layers") {
            const ids = (url.searchParams.get("ids") ?? "").split(",")
            return send(200, { result: true, rows: ids.flatMap(id => registered.get(id) ?? []) })
        }
        if (req.method !== "POST" || url.pathname !== "/layers") { return send(404, {}) }
        const id = String((JSON.parse(body) as Record<string, unknown>).layer_id)
        const row = { layer_id: id, cache_buster: "1", srid: 4326, tile_url_template: `/tiles/${id}/{z}/{x}/{y}.pbf` }
        registered.set(id, row)
        send(201, { result: true, rows: [row] })
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { default: AppRouter } = await import("@src/router")
const { default: AuthGateway } = await import("@src/gateway/auth")
const { default: CsrfGateway } = await import("@src/gateway/csrf")
const { createSession, COOKIE_NAME } = await import("@src/manager/session")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const Tools = await import("kazamap-shared/ai/tools")
const { ViewUrl, AbsoluteViewUrl } = await import("kazamap-shared/helpers/view_url")
const { AI_TOOLS, AiToolByName, CheckToolSchema, FetchApiCaller, RunAiTool, ValidateToolInput } = Tools

// ---- api (real HTTP; only authentication, CSRF and the router from the app.ts middleware order) ----
const app = express()
app.use(bodyParser.json())
app.use(cookieParser())
app.use(CsrfGateway)
app.use(AuthGateway)
app.use(AppRouter)
const server = http.createServer(app)
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
const API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

const sessionCaller = (sid: string) => FetchApiCaller(API_BASE, { headers: () => ({ cookie: `${COOKIE_NAME}=${sid}` }) })
const keyCaller = (key: string) => FetchApiCaller(API_BASE, { apiKey: key })
const guideOf = async (id: string) => readFileSync(path.join(HERE, "../../../docs/guide", `${id}.md`), "utf-8")

/** Runs a tool by name */
const run = (caller: ReturnType<typeof FetchApiCaller>, name: string, input: unknown = {}, role?: string | null) =>
    RunAiTool(AiToolByName(name)!, { api: caller, origin: ORIGIN, role, loadGuide: guideOf as any }, input)

/** Only the failure, briefly (status, reason) */
const brief = (o: Awaited<ReturnType<typeof run>>) => o.ok ? "ok" : `${o.error.status} ${o.error.reason}`

const userOf = (uid: string, role: string) => ({ isApi: false, role, uid, provider: "password", subject: `${uid.toLowerCase()}@example.jp` })

const FIXTURE_SQL = `
DROP SCHEMA IF EXISTS golden_ai CASCADE;
CREATE SCHEMA golden_ai;
GRANT USAGE ON SCHEMA golden_ai TO ${ROLE};
CREATE TABLE golden_ai.places (id int PRIMARY KEY, name text NOT NULL, note text, geom geometry(Point, 4326));
COMMENT ON COLUMN golden_ai.places.name IS 'display name';
INSERT INTO golden_ai.places
    SELECT i, 'p' || lpad(i::text, 3, '0'), CASE WHEN i = 1 THEN repeat('x', 500) END, ST_SetSRID(ST_MakePoint(139 + i / 100.0, 35), 4326)
    FROM generate_series(1, 105) i;
CREATE TABLE golden_ai.wide (id int PRIMARY KEY, ${Array.from({ length: 44 }, (_, i) => `c${String(i + 1).padStart(2, "0")} int`).join(", ")});
INSERT INTO golden_ai.wide VALUES (1, ${Array.from({ length: 44 }, (_, i) => i + 1).join(", ")});
-- Readable by kazamap_app but not by the user's role (it enters the ledger via the no-role scan and stays invisible to a role holder)
CREATE TABLE golden_ai.secret (id int);
GRANT SELECT ON golden_ai.secret TO kazamap_app;
GRANT SELECT ON golden_ai.places, golden_ai.wide TO ${ROLE};
ANALYZE golden_ai.places;
`

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const cleanup = async () => {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.map_layers WHERE created_user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.user_api_keys WHERE user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
    await admin.query("DROP SCHEMA IF EXISTS golden_ai CASCADE")
}

try {
    // ---------------------------------------------------------------- Tool definition rules (no DB)
    result["00 tool definitions"] = AI_TOOLS.map(t => ({
        name: t.name,
        confirm: t.confirm,
        sends: t.sends,
        "name is snake_case": /^[a-z][a-z0-9_]*$/.test(t.name),
        "description is English (ASCII)": /^[\x20-\x7E]+$/.test(t.description),
        "schema rule violations": CheckToolSchema(t.inputSchema),
    }))
    result["01 tool names are unique"] = new Set(AI_TOOLS.map(t => t.name)).size === AI_TOOLS.length
    result["02 what the rule check catches"] = CheckToolSchema({
        type: "object",
        properties: {
            a: { type: ["string", "null"] },
            b: { type: "integer", minimum: 1 },
            c: { type: "string", format: "uri" },
            d: { type: "object", properties: {}, additionalProperties: false },
            e: { anyOf: [{ type: "string" }] },
        },
        required: ["z"],
    } as any)
    const rowsSchema = AiToolByName("get_rows")!.inputSchema
    result["03 input validation"] = {
        "passes": ValidateToolInput(rowsSchema, { uid: "x", offset: 0, filters: [{ column: "a", op: "eq", value: "1" }] }),
        "null on an optional field counts as absent": ValidateToolInput(rowsSchema, { uid: "x", sort: null }),
        "missing required": ValidateToolInput(rowsSchema, {}),
        "null on a required field": ValidateToolInput(rowsSchema, { uid: null }),
        "unknown field": ValidateToolInput(rowsSchema, { uid: "x", limit: 10 }),
        "names inherited by objects are unknown fields too": [ValidateToolInput(rowsSchema, { uid: "x", constructor: 1 }), ValidateToolInput(rowsSchema, JSON.parse('{"uid":"x","__proto__":1}'))],
        "not an integer": ValidateToolInput(rowsSchema, { uid: "x", offset: 1.5 }),
        "outside the enum": ValidateToolInput(rowsSchema, { uid: "x", filters: [{ column: "a", op: "like" }] }),
        "missing nested required": ValidateToolInput(rowsSchema, { uid: "x", filters: [{ op: "eq" }] }),
        "not an object": ValidateToolInput(rowsSchema, "x"),
    }
    result["04 ViewUrl"] = {
        table: ViewUrl("table", "AB/CD"),
        import: ViewUrl("import"),
        import_job: ViewUrl("import_job", "X1"),
        layer: ViewUrl("layer", "L1"),
        sql_with_layer: ViewUrl("sql", null, { layer: "L1" }),
        map: ViewUrl("map"),
        saved_map: ViewUrl("saved_map", "M1"),
        draft: ViewUrl("draft", "D1"),
        absolute: AbsoluteViewUrl(`${ORIGIN}/`, ViewUrl("tables")),
    }

    // ---------------------------------------------------------------- Setup
    await cleanup()
    await admin.query(resetSql([ROLE]))
    await admin.query(`GRANT ${ROLE} TO kazamap_app`)
    await admin.query(FIXTURE_SQL)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles) VALUES
            ($1, 'password', 'gold-aitl-user-0001@example.jp', 'u@example.jp', 'x', 'u', 'user', $4, ARRAY[$4]),
            ($2, 'password', 'gold-aitl-admn-0001@example.jp', 'a@example.jp', 'x', 'a', 'admin', $4, ARRAY[$4]),
            ($3, 'password', 'gold-aitl-norl-0001@example.jp', 'n@example.jp', 'x', 'n', 'user', NULL, NULL)`,
        [...UIDS, ROLE],
    )
    await Redis.Clear()
    const userSid = await createSession({ user: userOf(USER_UID, "user") as any })
    const adminSid = await createSession({ user: userOf(ADMIN_UID, "admin") as any })
    const noRoleSid = await createSession({ user: userOf(NOROLE_UID, "user") as any })
    const user = sessionCaller(userSid)
    const adminCaller = sessionCaller(adminSid)
    const noRole = sessionCaller(noRoleSid)

    const scan = await user.request("POST", "/tables/scan")
    const scanNoRole = await noRole.request("POST", "/tables/scan")
    const issued = await user.request("POST", "/auth/api_key", { body: { label: "golden ai tools" } })
    const key = keyCaller((issued.body as any)?.rows?.[0]?.key)
    result["05 setup"] = { "scan": scan.status, "scan by a user without a role": scanNoRole.status, "API key issue": issued.status }

    // ---------------------------------------------------------------- Tables
    const listed = await run(user, "list_tables", { search: "golden_ai." }, ROLE)
    const places = listed.ok ? (listed.value as any).tables.find((t: any) => t.name === "places") : null
    const wide = listed.ok ? (listed.value as any).tables.find((t: any) => t.name === "wide") : null
    /** The uid is random, so use the name */
    const named = (o: unknown) => JSON.parse(JSON.stringify(o).replaceAll(places?.uid ?? "\0", "<places>").replaceAll(wide?.uid ?? "\0", "<wide>"))
    result["10 list_tables (session)"] = named(listed)
    result["11 list_tables filters"] = {
        "case-insensitive": (await run(user, "list_tables", { search: "GOLDEN_AI.PLA" }) as any).value?.tables?.map((t: any) => t.name),
        "unknown tag": (await run(user, "list_tables", { search: "golden_ai.", tag: "nope" }) as any).value,
    }
    result["12 list_tables (API key) gives the same"] = JSON.stringify((await run(key, "list_tables", { search: "golden_ai." }) as any).value) === JSON.stringify((listed as any).value)

    result["13 describe_table"] = named(await run(user, "describe_table", { uid: places?.uid }, ROLE))
    const secretUid = (await admin.query(`SELECT uid::text FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_ai' AND table_name = 'secret'`)).rows[0]?.uid
    result["14 invisible table"] = {
        "present in the scan ledger": !!secretUid,
        "absent from list_tables": !(listed as any).value?.tables?.some((t: any) => t.name === "secret"),
        "describe_table": brief(await run(user, "describe_table", { uid: secretUid })),
        "get_rows": brief(await run(user, "get_rows", { uid: secretUid })),
        "unknown uid": brief(await run(user, "describe_table", { uid: "XXXX-XXXX-XXXX-XXXX" })),
        "a uid containing a path separator does not reach another endpoint": brief(await run(user, "describe_table", { uid: `${places?.uid}/rows` })),
    }

    // ---------------------------------------------------------------- Rows
    const first = await run(user, "get_rows", { uid: places?.uid }, ROLE)
    result["20 get_rows (head)"] = named({ ...first, value: first.ok ? { ...(first.value as any), rows: (first.value as any).rows.slice(0, 3) } : undefined, "row count": (first as any).value?.rows?.length })
    const page = async (input: Record<string, unknown>) => {
        const o = await run(user, "get_rows", { uid: places?.uid, ...input })
        const v = o.ok ? o.value as any : null
        return v ? { ids: [v.rows[0]?.[0], v.rows.at(-1)?.[0]], n: v.rows.length, next_offset: v.next_offset ?? null, rows_sent: (o as any).rows_sent } : brief(o)
    }
    result["21 get_rows paging"] = {
        "offset 30": await page({ offset: 30 }),
        "end of a block (offset 90 reaches row 100)": await page({ offset: 90 }),
        "next block (offset 100)": await page({ offset: 100 }),
        "last (offset 104)": await page({ offset: 104 }),
        "beyond the rows (offset 200)": await page({ offset: 200 }),
        "sort (name descending)": await page({ sort: "name", desc: true }),
        "filter (id le 3)": await page({ filters: [{ column: "id", op: "le", value: "3" }] }),
        "negative offset": await page({ offset: -1 }),
        "sort by an unknown column": await page({ sort: "nope" }),
    }
    const wideRows = await run(user, "get_rows", { uid: wide?.uid })
    result["22 get_rows (up to 40 columns)"] = wideRows.ok
        ? { columns: (wideRows.value as any).columns.length, omitted_columns: (wideRows.value as any).omitted_columns, "value of the last column": (wideRows.value as any).rows[0].at(-1) }
        : brief(wideRows)

    // ---------------------------------------------------------------- Queries
    result["30 run_query"] = await run(user, "run_query", { sql: "SELECT id, name, geom, note FROM golden_ai.places WHERE id <= 2 ORDER BY id", max_rows: 5 }, ROLE)
        .then(o => o.ok ? { ...o, value: { ...(o.value as any), elapsed_ms: typeof (o.value as any).elapsed_ms } } : o)
    const many = await run(user, "run_query", { sql: "SELECT id FROM golden_ai.places ORDER BY id" })
    result["31 run_query row limit"] = many.ok ? { n: (many.value as any).rows.length, more_rows: (many.value as any).more_rows ?? false, rows_sent: (many as any).rows_sent } : brief(many)
    result["32 run_query errors"] = {
        "max_rows out of range": brief(await run(user, "run_query", { sql: "SELECT 1", max_rows: 31 })),
        "SQL error": await run(user, "run_query", { sql: "SELECT nope FROM golden_ai.places" }).then(o => o.ok ? "ok" : { status: o.error.status, reason: o.error.reason }),
        "unreadable table": brief(await run(user, "run_query", { sql: "SELECT * FROM golden_ai.secret" })),
    }
    const writeSql = "CREATE TABLE golden_ai.created_by_ai (id int)"
    result["33 even a writer (admin) cannot run a write statement"] = {
        "run_query": brief(await run(adminCaller, "run_query", { sql: writeSql })),
        "table was not created": (await admin.query("SELECT to_regclass('golden_ai.created_by_ai') IS NULL AS absent")).rows[0].absent,
        "INSERT too": brief(await run(adminCaller, "run_query", { sql: "INSERT INTO golden_ai.places (id, name) VALUES (999, 'x')" })),
        "no rows were added": (await admin.query("SELECT count(1)::int AS n FROM golden_ai.places")).rows[0].n,
    }

    // ---------------------------------------------------------------- Layers, rasters, imports
    const made = await user.request("POST", "/queries/layer", { body: { sql: "SELECT id, geom FROM golden_ai.places", name: "golden ai layer", geom_column: 1 } })
    const layers = await run(user, "list_layers")
    const mine = layers.ok ? (layers.value as any).layers.filter((l: any) => l.name === "golden ai layer") : []
    result["40 list_layers"] = {
        "create": made.status,
        layers: mine.map((l: any) => ({ ...l, uid: typeof l.uid, updated_at: typeof l.updated_at })),
        open_url: (layers as any).open_url,
        "tile_url and style are not returned": !JSON.stringify((layers as any).value).includes("tile_url") && !JSON.stringify((layers as any).value).includes("\"style\""),
    }
    // Shared layers are returned too. Share with admin as edit -> it appears in admin's list_layers with access and the owner's name; the SQL is not shown
    const madeUid = String(mine[0]?.uid ?? "")
    const shared = await user.request("PUT", `/layers/${madeUid}/share`, { body: { users: [{ user_uid: ADMIN_UID, access: "edit" }] } })
    const adminLayers = await run(adminCaller, "list_layers")
    result["40b shared layers also appear in list_layers"] = {
        "share": shared.status,
        layers: adminLayers.ok
            ? (adminLayers.value as any).layers.filter((l: any) => l.name === "golden ai layer").map((l: any) => ({ ...l, uid: typeof l.uid, updated_at: typeof l.updated_at }))
            : brief(adminLayers),
        "SQL is not returned": !JSON.stringify((adminLayers as any).value).includes("SELECT id, geom"),
    }
    const rasters = await run(user, "list_rasters")
    result["41 list_rasters"] = rasters.ok
        ? { "list": Array.isArray((rasters.value as any).rasters), "cog_url is not returned": !JSON.stringify(rasters.value).includes("cog_url") }
        : brief(rasters)
    const targets = await run(user, "list_import_targets")
    result["42 list_import_targets"] = targets.ok ? { keys: Object.keys(targets.value as object).sort(), "cannot create in golden_ai": !(targets.value as any).schemas.includes("golden_ai") } : brief(targets)
    const imports = await run(user, "list_imports")
    result["43 list_imports and get_import"] = {
        "list (no own imports)": imports.ok ? (imports.value as any).imports : brief(imports),
        open_url: (imports as any).open_url,
        "unknown id": brief(await run(user, "get_import", { id: "XXXX-XXXX-XXXX-XXXX" })),
    }

    // ---------------------------------------------------------------- Guides, roles
    const guide = await run(user, "get_guide", { code: "DB_USER_PASSWORD_INVALID: something" })
    result["50 get_guide"] = {
        guide: (guide as any).value?.guide,
        "section heading": (guide as any).value?.text?.split("\n")[0],
        "does not include the next section": !(guide as any).value?.text?.includes("### 3.3"),
        "does not cut at # inside a code block (in the middle of 3.2)": await RunAiTool(AiToolByName("get_guide")!, { api: user, origin: ORIGIN, loadGuide: async () => "## 3. A\n### 3.2 B\n```\n# comment\n```\nafter\n### 3.3 C\n" }, { code: "DB_USER_PASSWORD_INVALID" })
            .then(o => (o as any).value?.text),
        "only the location when it cannot be loaded": await RunAiTool(AiToolByName("get_guide")!, { api: user, origin: ORIGIN }, { code: "DB_CONNECT_ERROR" }).then(o => (o as any).value),
        "unknown code": brief(await run(user, "get_guide", { code: "NOPE" })),
        "names inherited by Object": brief(await run(user, "get_guide", { code: "constructor" })),
    }
    result["51 get_current_role"] = {
        "session": await run(user, "get_current_role"),
        "API key (the key's role only)": await run(key, "get_current_role"),
        "user without a role": await run(noRole, "get_current_role"),
    }

    // ---------------------------------------------------------------- Strict mode
    const dbConfig = GetConfig("db") as Record<string, any>
    dbConfig.sql_mode = "strict"
    try {
        // Regular users do not even see tables visible to the connection role (list_tables returns 0, describe_table returns 404)
        result["60 no role in strict mode"] = {
            "list_tables": await run(noRole, "list_tables", { search: "golden_ai." }, null).then(o => o.ok ? (o.value as any).total : brief(o)),
            "describe_table": await run(noRole, "describe_table", { uid: places?.uid }, null).then(o => o.ok ? "ok" : { ...o.error, role: (o as any).role }),
            "get_rows": brief(await run(noRole, "get_rows", { uid: places?.uid })),
            "run_query": brief(await run(noRole, "run_query", { sql: "SELECT 1" })),
            "get_current_role": await run(noRole, "get_current_role"),
        }
    } finally {
        dbConfig.sql_mode = "simple"
    }

    // ---------------------------------------------------------------- Bad input, unreachable
    result["70 input errors return without calling the API"] = await run(user, "describe_table", { uid: 1 }, ROLE)
    // A port that was just closed (unreachable)
    const closed = http.createServer()
    await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve))
    const closedPort = (closed.address() as AddressInfo).port
    await new Promise<void>(resolve => closed.close(() => resolve()))
    result["71 cannot connect (no message is passed)"] = await RunAiTool(AiToolByName("list_tables")!, { api: FetchApiCaller(`http://127.0.0.1:${closedPort}`), origin: ORIGIN }, {})
} finally {
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`REVOKE ${ROLE} FROM kazamap_app`).catch(() => undefined)
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
    server.close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
process.exit(0)
