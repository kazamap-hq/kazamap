// Golden test for kazamap's MCP server (the api's /mcp and the stdio bridge in mcp/).
//
// - From an MCP client (the SDK v2 client), connect to the bridge in a child process (stdio; the distributed bundle mcp/dist/kazamap-mcp.js is built first and run with node,
//   with eval disabled as for the api). The bridge has no tool definitions and only relays to /mcp of the api in this process.
// - The same scenario (00-47, 60-61) is also run by connecting directly to /mcp of the api (Streamable HTTP; Bearer API key), and must give the same result as the bridge (70).
//   What is specific to /mcp (no key, cookie session, wrong key, GET) is 71 onward.
// - The tools of /mcp use the user's own API key (kz_) and call the api in this process (express on 127.0.0.1 with AuthGateway -> router)
// - tool list (the same schema as the tool definitions; annotations decided from confirm), reads (the role in results is the key's role), two-step confirmation (preview_token of the preview -> confirm),
//   open_url and role of drafts, resources (the Resources table plus the guides), wrong key, and the key value never appearing on stderr
//
//   cd api && npx tsx test/golden/mcp.ts      (npm install must be done in mcp/)
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; keys are prefixed with golden_mcp: and removed at the end). tile-server is a stub.

import "ansuko/plugins/prototype"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import bodyParser from "body-parser"
import cookieParser from "cookie-parser"
import express from "express"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "mcp.golden.json")
const MCP_DIR = path.join(HERE, "../../../mcp")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
const ORIGIN = "https://kazamap.example.jp"

execFileSync("node", ["bin/build.mjs"], { cwd: MCP_DIR, stdio: ["ignore", "ignore", "inherit"] })

const USER_UID = "GOLD-MCPS-USER-0001"
const UIDS = [USER_UID]
const ROLE = "golden_mcp_r"
/** Another role the owner may use (must not appear in the role the key reads with) */
const ROLE2 = "golden_mcp_r2"

// public_url is the same as KAZAMAP_URL of the bridge (prepended to open_url of /mcp)
setupConfig({ tile_server_endpoint: "/tiles", sql_access: "user", role_check_cache_sec: 0, public_url: ORIGIN })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_mcp:"

// ---- tile-server stub (not used, but needed for the api to start) ----
const stub = http.createServer((_req, res) => { res.writeHead(404, { "Content-Type": "application/json" }); res.end("{}") })
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { default: AppRouter } = await import("@src/router")
const { default: AuthGateway } = await import("@src/gateway/auth")
const { default: CsrfGateway } = await import("@src/gateway/csrf")
const { createSession, COOKIE_NAME } = await import("@src/manager/session")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { AI_TOOLS, FetchApiCaller } = await import("kazamap-shared/ai/tools")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
// The client is the SDK v2 client that mcp/ has in devDependencies (not added to the api's dependencies)
const sdk = (p: string) => pathToFileURL(path.join(MCP_DIR, "node_modules/@modelcontextprotocol/client/dist", p)).href
const { Client, StreamableHTTPClientTransport } = await import(sdk("index.mjs")) as typeof import("../../../mcp/node_modules/@modelcontextprotocol/client/dist/index.mjs")
const { StdioClientTransport } = await import(sdk("stdio.mjs")) as typeof import("../../../mcp/node_modules/@modelcontextprotocol/client/dist/stdio.mjs")

// ---- api (real HTTP; of the order in app.ts, only authentication, CSRF and the router) ----
const app = express()
app.use(bodyParser.json())
app.use(cookieParser())
app.use(CsrfGateway)
app.use(AuthGateway)
/** MCP-Protocol-Version and the JSON-RPC method of a request that came to /mcp (to run through the bridge as a 2025-era client) */
const mcpSeen: { method: string | null, version: string | null }[] = []
app.use((req, _res, next) => {
    if (req.path === "/mcp" && req.method === "POST") {
        mcpSeen.push({ method: (req.body as { method?: string } | undefined)?.method ?? null, version: (req.headers["mcp-protocol-version"] as string | undefined) ?? null })
    }
    next()
})
app.use(AppRouter)
const server = http.createServer(app)
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
const API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

const FIXTURE_SQL = `
DROP SCHEMA IF EXISTS golden_mcp CASCADE;
CREATE SCHEMA golden_mcp;
GRANT USAGE ON SCHEMA golden_mcp TO ${ROLE};
CREATE TABLE golden_mcp.shops (id int PRIMARY KEY, name text NOT NULL, geom geometry(Point, 4326));
INSERT INTO golden_mcp.shops SELECT i, 's' || i, ST_SetSRID(ST_MakePoint(139 + i / 100.0, 35), 4326) FROM generate_series(1, 40) i;
GRANT SELECT, INSERT, UPDATE, DELETE ON golden_mcp.shops TO ${ROLE};
ANALYZE golden_mcp.shops;
`

/** Connects to the child bridge with an MCP client (stderr is collected to check that the key does not appear). The bridge relays to <apiBase>/mcp */
const connect = async (apiKey: string, apiBase = API_BASE, onStderr?: (all: string) => void) => {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--disallow-code-generation-from-strings", "dist/kazamap-mcp.js"],
        cwd: MCP_DIR,
        env: { PATH: process.env.PATH ?? "", KAZAMAP_URL: ORIGIN, KAZAMAP_API_URL: apiBase, KAZAMAP_API_KEY: apiKey },
        stderr: "pipe",
    })
    let stderr = ""
    transport.stderr?.on("data", (c: Buffer) => { stderr += c.toString(); onStderr?.(stderr) })
    const client = new Client({ name: "kazamap-golden", version: "0.0.0" })
    try {
        await client.connect(transport)
    } catch (e) {
        // If it cannot connect, stop the child bridge (stderr was already received by onStderr)
        await transport.close().catch(() => undefined)
        throw e
    }
    return { client, stderr: () => stderr }
}

/** Connects to /mcp of the api over HTTP (Bearer API key; the shape in which Claude Code and others connect without a local node) */
const connectHttp = async (apiKey: string) => {
    const transport = new StreamableHTTPClientTransport(new URL(`${API_BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${apiKey}` } } })
    const client = new Client({ name: "kazamap-golden", version: "0.0.0" })
    await client.connect(transport)
    return { client, stderr: () => "" }
}

type Connect = (apiKey: string) => ReturnType<typeof connect>
type McpClient = Awaited<ReturnType<typeof connect>>["client"]

/** Calls a tool and reads the JSON of the text */
const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { content: { type: string, text: string }[], isError?: boolean }
    return { isError: r.isError === true, body: JSON.parse(r.content[0].text) as Record<string, any> }
}

/** Only the failure, briefly */
const brief = (r: Awaited<ReturnType<typeof call>>) => r.isError ? `${r.body.error.status} ${r.body.error.reason}` : "ok"

const readResource = async (client: McpClient, uri: string) => {
    try {
        const r = await client.readResource({ uri }) as { contents: { uri: string, mimeType?: string, text: string }[] }
        return { mimeType: r.contents[0].mimeType, text: r.contents[0].text }
    } catch (e) {
        const err = e as { code?: number, message?: string }
        return { error: err.code, message: err.message }
    }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const cleanup = async () => {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.ai_drafts WHERE user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.user_api_keys WHERE user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
    await admin.query("DROP SCHEMA IF EXISTS golden_mcp CASCADE")
}
const clients: McpClient[] = []

try {
    // ---------------------------------------------------------------- preparation
    await cleanup()
    await admin.query(resetSql([ROLE, ROLE2]))
    await admin.query(`GRANT ${ROLE} TO kazamap_app`)
    await admin.query(FIXTURE_SQL)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles)
            VALUES ($1, 'password', 'gold-mcps-user-0001@example.jp', 'u@example.jp', 'x', 'u', 'user', $2, ARRAY[$2, $3])`,
        [USER_UID, ROLE, ROLE2],
    )
    await Redis.Clear()
    const sid = await createSession({ user: { isApi: false, role: "user", uid: USER_UID, provider: "password", subject: "gold-mcps-user-0001@example.jp" } as any })
    const session = FetchApiCaller(API_BASE, { headers: () => ({ cookie: `${COOKIE_NAME}=${sid}` }) })
    await session.request("POST", "/tables/scan")
    const issued = await session.request("POST", "/auth/api_key", { body: { label: "golden mcp" } })
    const key = String((issued.body as any)?.rows?.[0]?.key ?? "")

    /** The same scenario (00-47). Run over both stdio and HTTP. Returns the stderr of the connected client */
    const scenario = async (conn: Connect, out: Record<string, unknown>) => {
        const { client, stderr } = await conn(key)
        clients.push(client)
        clients.push(client)

        // ---------------------------------------------------------------- initialize and list
        out["00 initialize"] = {
            server: client.getServerVersion()?.name,
            capabilities: Object.keys(client.getServerCapabilities() ?? {}).sort(),
            "has instructions": (client.getInstructions() ?? "").length > 0,
        }
        const { tools } = await client.listTools()
        out["01 tool list"] = tools.map((t: any) => ({ name: t.name, annotations: t.annotations }))
        out["02 same as the tool definitions (name, description, schema)"] = tools.length === AI_TOOLS.length && tools.every((t: any, i: number) =>
            t.name === AI_TOOLS[i].name && t.description === AI_TOOLS[i].description && JSON.stringify(t.inputSchema) === JSON.stringify(AI_TOOLS[i].inputSchema))
        out["03 resource list"] = (await client.listResources()).resources.map((r: any) => `${r.uri} ${r.mimeType}`)
        out["04 resource templates"] = (await client.listResourceTemplates()).resourceTemplates.map((r: any) => `${r.uriTemplate} ${r.mimeType}`)

        // ---------------------------------------------------------------- reads
        const list = await call(client, "list_tables", { search: "golden_mcp" })
        const shops = (list.body.value?.tables ?? []).find((t: any) => t.name === "shops")
        out["10 list_tables"] = { isError: list.isError, shops: shops ? `${shops.schema}.${shops.name}` : null, open_url: list.body.open_url, "role (the key's role)": list.body.role }
        const uid = String(shops?.uid ?? "")
        const described = await call(client, "describe_table", { uid })
        out["11 describe_table"] = { isError: described.isError, columns: (described.body.value?.columns ?? []).map((c: any) => c.name), open_url: described.body.open_url?.replace(uid, "<uid>") }
        const rows = await call(client, "get_rows", { uid })
        out["12 get_rows"] = { isError: rows.isError, rows_sent: rows.body.rows_sent, next_offset: rows.body.value?.next_offset }
        const query = await call(client, "run_query", { sql: "SELECT count(*) AS n FROM golden_mcp.shops" })
        out["13 run_query"] = { isError: query.isError, rows: query.body.value?.rows, rows_sent: query.body.rows_sent }
        out["14 a write statement is rejected"] = brief(await call(client, "run_query", { sql: "DELETE FROM golden_mcp.shops" }))
        out["15 unknown tool"] = await call(client, "no_such_tool")
        out["16 invalid input"] = brief(await call(client, "get_rows", { uid, limit: 3 }))
        out["17 empty uid"] = brief(await call(client, "describe_table", { uid: "" }))
        out["18 get_current_role (only the key's role; api_key)"] = (await call(client, "get_current_role")).body
        const guide = await call(client, "get_guide", { code: "DB_CONNECT_ERROR" })
        out["19 get_guide (reads the guide body)"] = { isError: guide.isError, guide: guide.body.value?.guide, "has body text": typeof guide.body.value?.text === "string" && guide.body.value.text.length > 0 }

        // ---------------------------------------------------------------- two-step confirmation (edit_rows; tables the API key's role can write)
        const edit = { uid, updates: [{ key: ["1"], set: [{ column: "name", value: "renamed" }], old: [{ column: "name", value: "s1" }] }] }
        const dry = await call(client, "edit_rows", edit)
        const token = dry.body.value?.preview_token
        out["20 dry run"] = { isError: dry.isError, dry_run: dry.body.value?.dry_run, "has preview_token": typeof token === "string" && token.length === 28, next: dry.body.value?.next }
        const nameOf1 = async () => (await admin.query("SELECT name FROM golden_mcp.shops WHERE id = 1")).rows[0]?.name
        out["21 the dry run changes nothing"] = await nameOf1()
        out["22 confirm without a token"] = brief(await call(client, "edit_rows", { ...edit, confirm: true }))
        out["23 input different from the dry run"] = brief(await call(client, "edit_rows", { ...edit, updates: [{ ...edit.updates[0], set: [{ column: "name", value: "other" }] }], preview_token: token, confirm: true }))
        out["24 still unchanged"] = await nameOf1()
        const done = await call(client, "edit_rows", { ...edit, preview_token: token, confirm: true })
        out["25 changes on the second call"] = { isError: done.isError, name: await nameOf1() }

        // ---------------------------------------------------------------- drafts
        const draft = await call(client, "draft_sql", { sql: "UPDATE golden_mcp.shops SET name = 'x' WHERE id = 2" })
        const draftUid = String(draft.body.value?.draft_uid ?? "")
        out["30 draft_sql"] = {
            isError: draft.isError,
            open_url: draft.body.open_url?.replace(draftUid, "<uid>"),
            role: draft.body.role,
            kind: draft.body.value?.kind,
            "not executed yet": (await admin.query("SELECT name FROM golden_mcp.shops WHERE id = 2")).rows[0]?.name,
        }
        const stored = await session.request("GET", `/ai/drafts/${draftUid}`)
        out["31 the owner's session can read the draft"] = { status: stored.status, kind: (stored.body as any)?.rows?.[0]?.kind, sql: (stored.body as any)?.rows?.[0]?.body?.sql }

        // ---------------------------------------------------------------- resource
        const parse = (r: Awaited<ReturnType<typeof readResource>>) => ("text" in r ? JSON.parse(r.text!) : r)
        const tablesRes = parse(await readResource(client, "kazamap://tables"))
        out["40 kazamap://tables"] = (tablesRes.value?.tables ?? []).filter((t: any) => t.schema === "golden_mcp").map((t: any) => t.name)
        const tableRes = parse(await readResource(client, `kazamap://tables/${uid}`))
        out["41 kazamap://tables/{uid}"] = (tableRes.value?.columns ?? []).map((c: any) => c.name)
        const sampleRes = parse(await readResource(client, `kazamap://tables/${uid}/sample`))
        out["42 kazamap://tables/{uid}/sample"] = { rows_sent: sampleRes.rows_sent }
        out["43 kazamap://layers, rasters, import/targets"] = await Promise.all(["kazamap://layers", "kazamap://rasters", "kazamap://import/targets"]
            .map(async u => { const r = await readResource(client, u); return "text" in r ? `${u} ok` : `${u} ${r.error}` }))
        const planSchema = parse(await readResource(client, "kazamap://import/plan-schema"))
        out["44 kazamap://import/plan-schema"] = { "has a schema": typeof planSchema.value === "object" && planSchema.value !== null }
        const guides = parse(await readResource(client, "kazamap://guides"))
        out["45 kazamap://guides"] = { guides: guides.guides, DB_CONNECT_ERROR: guides.refs?.DB_CONNECT_ERROR }
        const existingDb = await readResource(client, "kazamap://guides/existing-db")
        out["46 kazamap://guides/existing-db"] = { mimeType: existingDb.mimeType, "starts with a heading": "text" in existingDb && existingDb.text!.startsWith("#") }
        out["47 missing items"] = {
            "guide": await readResource(client, "kazamap://guides/nope"),
            "table": await readResource(client, "kazamap://tables/GOLD-NONE-0000-0000"),
            "unknown URI": await readResource(client, "kazamap://nothing"),
        }

        return stderr
    }

    /** The scenario for strict mode (60-61). Run over both stdio and HTTP */
    const strictScenario = async (conn: Connect, out: Record<string, unknown>) => {
        const dbConfig = GetConfig("db") as Record<string, any>
        dbConfig.sql_mode = "strict"
        try {
            const issue = async (body: Record<string, unknown>) =>
                String(((await session.request("POST", "/auth/api_key", { body })).body as any)?.rows?.[0]?.key ?? "")
            const twoStepOf = async (c: McpClient) => (await c.listTools()).tools
                .filter((t: any) => AI_TOOLS.find(a => a.name === t.name)?.confirm === "two_step").map((t: any) => t.name)
            const roKey = await issue({ label: "golden mcp ro" })
            const rwKey = await issue({ label: "golden mcp rw", sql_write: true })
            const ro = await conn(roKey)
            const rw = await conn(rwKey)
            /** Calls the api's write endpoint directly with the same key (the shape an AI would imitate without going through MCP). If it stops: position and reason */
            const direct = async (k: string) => {
                const r = await FetchApiCaller(API_BASE, { headers: () => ({ authorization: `Bearer ${k}` }) }).request("PUT", `/layers/GOLD-NONE-0000-0000`, { body: {} })
                const b = r.body as any
                return b?.position === "API_KEY_GATEWAY" ? `${r.status} ${b.reason}` : "passes"
            }
            clients.push(ro.client, rw.client)
            out["60 strict-mode key that is not allowed to write"] = {
                "read_only of get_current_role": (await call(ro.client, "get_current_role")).body.value?.read_only ?? null,
                "two_step in the list": await twoStepOf(ro.client),
                "list size (all minus two_step)": (await ro.client.listTools()).tools.length === AI_TOOLS.filter(a => a.confirm !== "two_step").length,
                "calling the api directly with the same key is also blocked": await direct(roKey),
                "drafts can be saved": brief(await call(ro.client, "draft_sql", { sql: "UPDATE golden_mcp.shops SET name = name" })),
            }
            out["61 strict-mode key that is allowed to write"] = {
                "read_only of get_current_role": (await call(rw.client, "get_current_role")).body.value?.read_only ?? null,
                "two_step in the list (all of them)": (await twoStepOf(rw.client)).length === AI_TOOLS.filter(a => a.confirm === "two_step").length,
                "calling the api directly with the same key passes": await direct(rwKey),
            }
        } finally {
            dbConfig.sql_mode = "simple"
        }
    }

    const stdioOut: Record<string, unknown> = {}
    const stderr = await scenario(connect, stdioOut)
    Object.assign(result, stdioOut)

    // ---------------------------------------------------------------- wrong key and key value
    // The bridge gets a 401 when it relays the first request (initialize) to /mcp and returns it as that request's error (it does not connect)
    let badStderr = ""
    let badConnect: string
    try {
        const bad = await connect("kz_golden_invalid_key", API_BASE, s => { badStderr = s })
        clients.push(bad.client)
        badConnect = "connected"
    } catch (e) {
        badConnect = (e as Error).message.replace(/http:\/\/127\.0\.0\.1:\d+/g, "<api>")
    }
    result["50 wrong key (the bridge does not connect)"] = badConnect
    result["51 the key value does not appear on stderr"] = !stderr().includes(key) && !badStderr.includes("kz_golden_invalid_key")

    // A newline in the middle of the key: stop before starting, without including the value
    const broken = spawnSync(process.execPath, ["dist/kazamap-mcp.js"], {
        cwd: MCP_DIR, input: "", encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", KAZAMAP_URL: ORIGIN, KAZAMAP_API_KEY: "kz_golden" + String.fromCharCode(10) + "secret_tail" },
    })
    result["52 malformed key"] = { status: broken.status, leaked: broken.stderr.includes("secret_tail"), message: broken.stderr.trim().split(String.fromCharCode(10)).pop() }

    // Redirect in front of the api: do not follow the redirect and do not send the body to the destination
    const redirected: string[] = []
    const target = http.createServer((req, res) => { redirected.push(`${req.method} ${req.url}`); res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"rows":[]}') })
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve))
    const redirector = http.createServer((_req, res) => {
        res.writeHead(307, { Location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/elsewhere` })
        res.end()
    })
    await new Promise<void>(resolve => redirector.listen(0, "127.0.0.1", resolve))
    try {
        let redirStderr = ""
        let message = ""
        try {
            const r = await connect(key, `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/api`, s => { redirStderr = s })
            clients.push(r.client)
            message = "connected"
        } catch (e) {
            message = (e as Error).message
        }
        result["53 does not follow redirects"] = {
            "does not connect": message !== "connected",
            "hint about KAZAMAP_API_URL": message.includes("KAZAMAP_API_URL"),
            "reached the redirect target": redirected,
            "the key value does not appear on stderr": !redirStderr.includes(key),
        }
    } finally {
        redirector.close()
        target.close()
    }

    // ---------------------------------------------------------------- a 2025-era client (Claude Desktop, etc.; starting from initialize) goes through the bridge
    // Without the SDK client, write raw JSON lines to the bridge's stdin. The version in the result of initialize must go into MCP-Protocol-Version of later /mcp requests.
    {
        const child = spawn(process.execPath, ["--disallow-code-generation-from-strings", "dist/kazamap-mcp.js"], {
            cwd: MCP_DIR, env: { PATH: process.env.PATH ?? "", KAZAMAP_URL: ORIGIN, KAZAMAP_API_URL: API_BASE, KAZAMAP_API_KEY: key }, stdio: ["pipe", "pipe", "pipe"],
        })
        let out = ""
        let err = ""
        child.stderr.on("data", (c: Buffer) => { err += c.toString() })
        const lines = () => out.split("\n").filter(l => l.trim()).map(l => JSON.parse(l) as Record<string, any>)
        const waitFor = (id: number) => new Promise<Record<string, any>>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no answer for ${id}`)), 15000)
            const check = () => {
                const m = lines().find(l => l.id === id)
                if (m) { clearTimeout(timer); child.stdout.off("data", onData); resolve(m) }
            }
            const onData = (c: Buffer) => { out += c.toString(); check() }
            child.stdout.on("data", onData)
            check()
        })
        const send = (m: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(m)}\n`)
        // Number of tools to compare (directly to /mcp). Count first and exclude it from the record of requests that came to /mcp.
        const direct = await connectHttp(key)
        clients.push(direct.client)
        const directTools = (await direct.client.listTools()).tools.length
        mcpSeen.length = 0
        try {
            send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "golden-legacy", version: "0.0.0" } } })
            const init = await waitFor(1)
            send({ jsonrpc: "2.0", method: "notifications/initialized" })
            send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
            const list = await waitFor(2)
            send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_current_role", arguments: {} } })
            const role = await waitFor(3)
            result["54 bridge with a 2025-era initialize"] = {
                "initialize version": init.result?.protocolVersion ?? init.error ?? null,
                server: init.result?.serverInfo?.name ?? null,
                "tool count (same as directly to /mcp)": list.result?.tools?.length === directTools,
                "role of get_current_role": JSON.parse(role.result?.content?.[0]?.text ?? "{}")?.role ?? role.error ?? null,
                // Notifications and tools/list arrive concurrently, so the order is not checked
                "requests that reached /mcp (method and version header)": mcpSeen.filter(m => m.method !== null).map(m => `${m.method} ${m.version ?? "-"}`).sort(),
                "the key value does not appear on stderr": !err.includes(key),
            }
        } finally {
            child.stdin.end()
            child.kill()
        }
    }

    // ---------------------------------------------------------------- a key that is not allowed to write in strict mode
    const stdioStrict: Record<string, unknown> = {}
    await strictScenario(connect, stdioStrict)
    Object.assign(result, stdioStrict)

    // ---------------------------------------------------------------- directly to /mcp of the api (Streamable HTTP; Bearer API key)
    // Restore the row names changed by the bridge scenario and run the same scenario from the same state
    await admin.query("UPDATE golden_mcp.shops SET name = 's' || id")
    const httpOut: Record<string, unknown> = {}
    await scenario(connectHttp, httpOut)
    await strictScenario(connectHttp, httpOut)
    const stdioAll: Record<string, unknown> = { ...stdioOut, ...stdioStrict }
    result["70 directly to /mcp gives the same as the bridge (differing items and HTTP values)"] = Object.keys(stdioAll)
        .filter(k => JSON.stringify(stdioAll[k]) !== JSON.stringify(httpOut[k])).map(k => ({ [k]: httpOut[k] }))

    /** Sends one JSON-RPC to /mcp (a plain 2025-era POST, not the 2026-07-28 shape) */
    const post = (headers: Record<string, string>) => fetch(`${API_BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    const rejected = async (r: Response) => ({
        status: r.status, "WWW-Authenticate": r.headers.get("www-authenticate"), reason: ((await r.json().catch(() => null)) as any)?.reason ?? null,
    })
    result["71 no key"] = await rejected(await post({}))
    result["72 cookie session (not a key)"] = await rejected(await post({ cookie: `${COOKIE_NAME}=${sid}` }))
    result["73 wrong key"] = await rejected(await post({ authorization: "Bearer kz_golden_invalid_key" }))
    let badClient: string
    try {
        const c = await connectHttp("kz_golden_invalid_key")
        clients.push(c.client)
        badClient = "connected"
    } catch (e) {
        badClient = (e as Error).name
    }
    result["74 a client with a wrong key does not connect"] = badClient
    const get = await fetch(`${API_BASE}/mcp`, { headers: { authorization: `Bearer ${key}`, accept: "text/event-stream" } })
    result["75 GET (the 2025-era session endpoint)"] = get.status
    const legacy = await post({ authorization: `Bearer ${key}` })
    // A 2025-era stateless response can come back as SSE (event: message, data: ...)
    const legacyText = await legacy.text()
    const legacyBody = JSON.parse(legacyText.split("\n").find(l => l.startsWith("data:"))?.slice(5) ?? (legacyText || "null")) as any
    result["76 plain 2025-era POST (tools/list without initialize)"] = { status: legacy.status, "content-type": legacy.headers.get("content-type")?.split(";")[0], tools: legacyBody?.result?.tools?.length ?? null, error: legacyBody?.error?.code ?? null }
} finally {
    await Promise.all(clients.map(c => c.close().catch(() => undefined)))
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
