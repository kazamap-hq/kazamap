// Golden test for tile-server admin endpoints with no auth (TILE_SERVER_AUTH=none) and for the mode that ignores roles (role_mode: ignore in db.yaml).
// Starts the real tile-server (tile-server/src/app.ts) as a child process and calls its HTTP API directly (same shape as tile_render_user.ts; Redis is not used).
// Restarts it with different env and db.yaml, and checks whether admin endpoints pass, which user the user's SQL runs as, and the startup warnings.
//
// Fixtures (names start with golden_tar_; removed before and after)
// - Owner role golden_tar_owner, connection user (meta) golden_tar_app (a member of it), schema golden_tar_tile (created by the migration CLI).
// - Render user golden_tar_render (LOGIN, has SELECT on the data) and golden_tar_reader, the role used as pg_role (the connection user and the render user are members).
// - Data schema golden_tar_data (a table of points).
//
// What it checks
// - Default (TILE_SERVER_AUTH unset): admin endpoints without a key return 401, as before.
// - TILE_SERVER_AUTH=none: layers can be created without a key and /connection can be read. /setup still needs a key (401). A [SECURITY] line is logged at startup.
// - An unknown TILE_SERVER_AUTH value: the server does not start ([CONFIG]).
// - role_mode: switch (default): the user's SQL runs as pg_role.
// - role_mode: ignore: pg_role is not used even if set (pg_role_ignored). The SQL runs as the connection user when there is no render user, and as the render user when there is one.
// The cache table owner is the render user. role_login: true returns 403. Startup warnings: no render user is [SECURITY]; a missing GRANT for the render user is [CONFIG].
// - role_mode: ignore with strict mode, or an unknown role_mode: the code that runs the user's SQL returns 503 invalid_config, and [CONFIG] is logged at startup.
//
//   cd api && npx tsx test/golden/tile_auth_role_mode.ts

import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_auth_role_mode.golden.json")

const P = "golden_tar_"
const OWNER = `${P}owner`
const APP = `${P}app`
const RENDER = `${P}render`
const READER = `${P}reader`
const SCHEMA = `${P}tile`
const CACHE_SCHEMA = `${SCHEMA}_cache`
const DATA = `${P}data`
const KEY = "golden-tile-key-tar"
const PASSWORDS = { app: "golden-tar-pass-app-1", render: "golden-tar-pass-render-2" }

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tar-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()

const cleanup = async () => {
    for (const schema of [SCHEMA, CACHE_SCHEMA, DATA]) {
        await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
    }
    for (const role of [RENDER, READER, APP, OWNER]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as tile_render_user.ts. */
const createTileSchema = async () => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await admin.query("BEGIN")
    const prepared = await PrepareOwnerRole(admin, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: PASSWORDS.app })
    await admin.query(prepared.ok ? "COMMIT" : "ROLLBACK")
    if (!prepared.ok) { throw new Error(`PrepareOwnerRole: ${prepared.reason}`) }
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, conn.database, SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    // REDIS_URL is empty so the server does not take jobs from the dev redis-tile queue (same as tile_render_user.ts).
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, PGPASSFILE: pgpass, REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate exited ${r}`) }
}

/** Membership that allows only SET ROLE (same as tile_render_user.ts). */
const grantSetOnly = async (role: string, to: string) => {
    const version = Number((await admin.query("SELECT pg_catalog.current_setting('server_version_num') AS v")).rows[0].v)
    await admin.query(version >= 160000 ? `GRANT ${role} TO ${to} WITH INHERIT FALSE, SET TRUE` : `ALTER ROLE ${to} NOINHERIT; GRANT ${role} TO ${to}`)
}

const SETUP_SQL = `
CREATE ROLE ${RENDER} LOGIN PASSWORD '${PASSWORDS.render}';
CREATE ROLE ${READER} NOLOGIN;
GRANT ${READER} TO ${APP};
CREATE SCHEMA ${DATA};
CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
GRANT USAGE ON SCHEMA ${DATA} TO ${APP}, ${READER}, ${RENDER};
GRANT SELECT ON ${DATA}.pts TO ${APP}, ${READER}, ${RENDER};
GRANT USAGE, CREATE ON SCHEMA ${CACHE_SCHEMA} TO ${READER};
`
// Puts the user the query ran as (current_user) into the tile as an attribute string.
const WHO_SQL = `SELECT id, 'tar[' || current_user || ']' AS who, geom FROM ${DATA}.pts`

// The tile that contains the points (lon 139.01 to 139.05, lat 35).
const Z = 10
const TILE_X = Math.floor((139.03 + 180) / 360 * 2 ** Z)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** Z)

const baseDb = { ...conn, user: APP, password: PASSWORDS.app, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }
const render = { user: RENDER, password: PASSWORDS.render }
let allOutput = ""
let serial = 0

interface Call { status: number, reason?: string, pg_role_set?: boolean, pg_role_ignored?: boolean }
interface Server {
    /** key: false sends no key. */
    call: (method: string, urlPath: string, body?: unknown, key?: boolean) => Promise<Call>
    create: (id: string, extra?: Record<string, unknown>, key?: boolean) => Promise<Call>
    tile: (id: string) => Promise<Record<string, unknown>>
    /** Startup [SECURITY] and [CONFIG] lines that match re. With expected, waits until the line appears. */
    logs: (re: RegExp, expected: boolean) => Promise<string[]>
}

const startChild = async (env: Record<string, string>) => {
    const cacheDir = path.join(tmp, `cache${++serial}`)
    mkdirSync(cacheDir)
    const port = await freePort()
    // Goes through tsx directly: with npx, SIGTERM may not reach tile-server (same as tile_render_user.ts).
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, TILE_SERVER_AUTH: "",
            DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1", ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    const state = { output: "" }
    child.stdout.on("data", c => { state.output += c; allOutput += c })
    child.stderr.on("data", c => { state.output += c; allOutput += c })
    return { child, port, state }
}

const markedLines = (output: string, re: RegExp) => output.replace(/\x1b\[[0-9;]*m/g, "").split("\n")
    .filter(l => /\[(SECURITY|CONFIG)\]/.test(l) && re.test(l))
    .map(l => l.slice(l.search(/\[(SECURITY|CONFIG)\]/)).trim())

/** Starts tile-server with the given db.yaml and env, runs fn, then stops it. */
const withServer = async <T>(db: Record<string, unknown>, env: Record<string, string>, fn: (s: Server) => Promise<T>): Promise<T> => {
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({ ...baseDb, ...db }))
    const { child, port, state } = await startChild(env)
    const base = `http://127.0.0.1:${port}`
    const call: Server["call"] = async (method, urlPath, body, key = true) => {
        const res = await fetch(`${base}${urlPath}`, {
            method,
            headers: { ...(key ? { Authorization: `Bearer ${KEY}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const json = await res.json().catch(() => null) as any
        if (process.env.GOLDEN_TAR_LOG && !res.ok) { console.log(method, urlPath, JSON.stringify(json)) }
        const row = json?.rows?.[0]
        return {
            status: res.status,
            ...(json?.reason ? { reason: json.reason } : {}),
            ...(row && "pg_role_ignored" in row ? { pg_role_set: row.pg_role_set, pg_role_ignored: row.pg_role_ignored } : {}),
        }
    }
    const server: Server = {
        call,
        create: (id, extra = {}, key = true) => call("POST", "/layers", { layer_id: id, sql: WHO_SQL, geom_column: "geom", cache_mode: "direct", mode: "sync", ...extra }, key),
        tile: async id => {
            const res = await fetch(`${base}/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}.pbf`)
            if (!res.ok) {
                const json = await res.json().catch(() => null) as any
                return { status: res.status, reason: json?.reason ?? null }
            }
            const raw = Buffer.from(await res.arrayBuffer())
            const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
            const who = [...new Set(body.toString("latin1").match(/tar\[[^\]]*\]/g) ?? [])]
            return { status: res.status, ...(who.length ? { who } : {}) }
        },
        logs: async (re, expected) => {
            // The startup check (WarnDbSetup) does not wait. For a setup that should warn, wait for the line, then wait briefly for following lines.
            for (let i = 0; expected && i < 40 && markedLines(state.output, re).length === 0; i++) { await sleep(500) }
            await sleep(2500)
            return markedLines(state.output, re)
        },
    }
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${KEY}` } }).then(r => r.ok, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${state.output}`) }
            await sleep(500)
        }
        return await fn(server)
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }
}

/** A setup that should start but stop: the final state and the [CONFIG] lines. */
const startFails = async (env: Record<string, string>) => {
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    const { child, state } = await startChild(env)
    const code = await Promise.race([
        new Promise<number | null>(resolve => child.once("exit", resolve)),
        sleep(30_000).then(() => "still running" as const),
    ])
    if (code === "still running") {
        const exited = new Promise(resolve => child.once("exit", resolve))
        child.kill("SIGTERM")
        await exited
    }
    return { exit: code, logs: markedLines(state.output, /TILE_SERVER_AUTH/) }
}

/** Number of tables in the cache table schema, per owner. */
const cacheOwners = async () => (await admin.query(
    `SELECT tableowner::text AS owner, count(*)::int AS tables FROM pg_catalog.pg_tables WHERE schemaname = $1 GROUP BY 1 ORDER BY 1`, [CACHE_SCHEMA])).rows

const AUTH_LOG = /TILE_SERVER_AUTH|role_mode|render user/

const run = async () => {
    await cleanup()
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    await createTileSchema()
    await admin.query(SETUP_SQL)
    await grantSetOnly(READER, RENDER)

    const out: Record<string, unknown> = {}

    out["01 default (TILE_SERVER_AUTH not set)"] = await withServer({}, {}, async s => ({
        "create without a key (401)": await s.create("golden-tar-nokey-a", {}, false),
        "GET /connection without a key (401)": await s.call("GET", "/connection", undefined, false),
        "create with a key": await s.create("golden-tar-key-a"),
        "startup warning (none)": await s.logs(AUTH_LOG, false),
    }))

    out["02 TILE_SERVER_AUTH=none (no render user)"] = await withServer({}, { TILE_SERVER_AUTH: "none" }, async s => ({
        "create without a key": await s.create("golden-tar-nokey-b", { pg_role: READER }, false),
        "GET /connection without a key": await s.call("GET", "/connection", undefined, false),
        "GET /layers?ids= without a key": await s.call("GET", "/layers?ids=golden-tar-nokey-b", undefined, false),
        "PUT /setup without a key (key required)": await s.call("PUT", "/setup", { db: {} }, false),
        "POST /setup without a key (key required)": await s.call("POST", "/setup", { db: {} }, false),
        "POST /setup/revert without a key (key required)": await s.call("POST", "/setup/revert", {}, false),
        "tile (switch mode, so it runs as pg_role)": await s.tile("golden-tar-nokey-b"),
        "startup warning ([SECURITY]: open, no render user)": await s.logs(AUTH_LOG, true),
    }))

    out["03 TILE_SERVER_AUTH=none (with render user)"] = await withServer({ render }, { TILE_SERVER_AUTH: "none" }, async s => ({
        "create without a key": await s.create("golden-tar-nokey-c", { pg_role: READER }, false),
        "tile (switches from the render user to pg_role)": await s.tile("golden-tar-nokey-c"),
        "startup warning ([SECURITY]: open, layer created without pg_role in 01)": await s.logs(AUTH_LOG, true),
    }))

    out["04 unknown value for TILE_SERVER_AUTH (does not start)"] = await startFails({ TILE_SERVER_AUTH: "open" })

    out["05 role_mode: ignore (no render user)"] = await withServer({ role_mode: "ignore" }, {}, async s => ({
        "create with pg_role (recorded but not used)": await s.create("golden-tar-ignore-a", { pg_role: READER }),
        "create without pg_role": await s.create("golden-tar-ignore-noroleset", {}),
        "role_login: true (403)": await s.create("golden-tar-ignore-login", { pg_role: READER, role_login: true }),
        "tile (runs as the connection user)": await s.tile("golden-tar-ignore-a"),
        "tile of the layer created in 02 (connection user even though pg_role is recorded)": await s.tile("golden-tar-nokey-b"),
        "startup warning ([SECURITY]: no render user)": await s.logs(AUTH_LOG, true),
    }))

    out["06 role_mode: ignore (with render user, missing GRANT)"] = await withServer({ role_mode: "ignore", render }, {}, async s => ({
        "tile (runs as the render user)": await s.tile("golden-tar-ignore-a"),
        "layer without pg_role also runs as the render user": await s.tile("golden-tar-ignore-noroleset"),
        "create cache (render user lacks CREATE on the dedicated schema)": await s.create("golden-tar-ignore-cache-x", { pg_role: READER, cache_mode: "cache" }),
        "startup warning ([CONFIG]: cannot SET ROLE, no CREATE)": await s.logs(AUTH_LOG, true),
    }))

    await admin.query(`GRANT USAGE, CREATE ON SCHEMA ${CACHE_SCHEMA} TO ${RENDER}`)
    await grantSetOnly(RENDER, APP)
    out["07 role_mode: ignore (with render user, GRANT done)"] = await withServer({ role_mode: "ignore", render }, {}, async s => ({
        "create cache": await s.create("golden-tar-ignore-cache", { pg_role: READER, cache_mode: "cache" }),
        "tile (cache)": await s.tile("golden-tar-ignore-cache"),
        "cache tables (owned by the render user)": await cacheOwners(),
        "rebuild (the render user can rebuild)": await s.call("POST", "/layers/golden-tar-ignore-cache/refresh", { mode: "sync" }),
        "tile after rebuild": await s.tile("golden-tar-ignore-cache"),
        "cache tables after rebuild (the previous generation is dropped after a grace period)": await cacheOwners(),
        "startup warning (none)": await s.logs(AUTH_LOG, false),
    }))

    out["08 back to role_mode: switch (runs as the recorded pg_role)"] = await withServer({}, {}, async s => ({
        "tile": await s.tile("golden-tar-ignore-a"),
        "layer row (pg_role_ignored goes back to false)": await s.call("GET", "/layers?ids=golden-tar-ignore-a"),
    }))

    out["09 role_mode: ignore with strict mode (503)"] = await withServer({ role_mode: "ignore", sql_mode: "strict" }, {}, async s => ({
        "create": await s.create("golden-tar-strict-x", { pg_role: READER }),
        "tile": await s.tile("golden-tar-ignore-a"),
        "startup warning ([CONFIG])": await s.logs(AUTH_LOG, true),
    }))

    out["10 unknown role_mode (503)"] = await withServer({ role_mode: "none" }, {}, async s => ({
        "create": await s.create("golden-tar-unknown-x", { pg_role: READER }),
        "startup warning ([CONFIG])": await s.logs(AUTH_LOG, true),
    }))

    out["11 passwords do not appear"] = Object.entries(PASSWORDS)
        .filter(([, p]) => allOutput.includes(p) || JSON.stringify(out).includes(p)).map(([n]) => n)
    if (process.env.GOLDEN_TAR_LOG) { console.log(allOutput) }
    return out
}

let result: unknown
try {
    result = await run()
} finally {
    try { await cleanup() } catch (e) { console.error("[GOLDEN] cleanup", e) }
    await admin.end()
}
compareGolden(GOLDEN_PATH, result)
process.exit(0)
