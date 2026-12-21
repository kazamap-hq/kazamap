// Golden test for the tenant registry of tile-server's multi-DB setup (servers.yaml) and routing (/v1/:tenant/...).
// Starts the real tile-server (tile-server/src/app.ts) as a child process and calls its HTTP API directly (same shape as tile_auth_role_mode.ts; Redis is not used).
//
// Fixtures (names start with golden_tt_; removed before and after)
// - default (db.yaml): schema golden_tt_tile in the golden DB (owner golden_tt_owner, connection user golden_tt_app).
// - Tenant DBs golden_tt_a and golden_tt_b (other DBs of the same PG), each with a schema of the same name golden_tt_tile (owner and connection user per DB).
// - A table of points golden_tt_data.pts in each DB. The tile attributes carry current_database() and current_user, to see which DB and user the query ran as.
//
// What it checks
// - GET /versions returns v0 and v1 without authentication.
// - v0 (no prefix) is the default DB as before.
// - city-a (auth: none, role_mode: ignore): layers can be created without a key, and tiles run on city-a's DB and connection user. tile_url_template has /v1/city-a.
// - city-b (auth: key): no key, or city-a's key, returns 401; city-b's key and the admin key pass. Tiles use city-b's DB. Other tenants' layers are not visible.
// - An unknown tenant, a name that does not match the format, default, and /v1 alone return 404. There is no /v1/:tenant/setup (404).
// - A bad setting (the same destination as db.yaml, a missing environment variable, an unknown key, the name default, a name that does not match the format) gives 503 invalid_config for that tenant only, and a startup log.
// - A tenant that points to a schema whose version is not done (city-d) stops alone (default and other tenants are served).
//
//   cd api && npx tsx test/golden/tile_tenants.ts

import { createHash } from "node:crypto"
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
const GOLDEN_PATH = path.join(HERE, "tile_tenants.golden.json")

const P = "golden_tt_"
const SCHEMA = `${P}tile`
const DATA = `${P}data`
const KEY = "golden-tile-key-tt-admin"
const KEY_A = "golden-tile-key-tt-a"
const KEY_B = "golden-tile-key-tt-b"
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432) }
const DEFAULT_DB = decodeURIComponent(su.pathname.slice(1))

/** The DB and role of default and of each tenant. */
const SITES = {
    default: { database: DEFAULT_DB, owner: `${P}owner`, app: `${P}app`, password: "golden-tt-pass-default-1" },
    a: { database: `${P}a`, owner: `${P}a_owner`, app: `${P}a_app`, password: "golden-tt-pass-a-2" },
    b: { database: `${P}b`, owner: `${P}b_owner`, app: `${P}b_app`, password: "golden-tt-pass-b-3" },
} as const
type Site = typeof SITES[keyof typeof SITES]
const dbOf = (s: Site, extra: Record<string, unknown> = {}) =>
    ({ ...conn, database: s.database, user: s.app, password: s.password, system_schema: SCHEMA, system_prefix: "", system_role: s.owner, ...extra })

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tt-"))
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

/** Connects to the DB as su and runs fn (for DBs other than the golden DB). */
const withSiteAdmin = async <T>(s: Site, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    if (s.database === DEFAULT_DB) { return fn(admin) }
    const url = new URL(SUPERUSER_URL)
    url.pathname = `/${s.database}`
    const c = new pg.Client({ connectionString: url.toString() })
    await c.connect()
    try { return await fn(c) } finally { await c.end() }
}

const cleanup = async () => {
    for (const s of [SITES.a, SITES.b]) { await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(s.database)} WITH (FORCE)`) }
    for (const schema of [SCHEMA, `${SCHEMA}_cache`, DATA]) { await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`) }
    for (const s of Object.values(SITES)) {
        for (const role of [s.app, s.owner]) {
            if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
                await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
                await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
            }
        }
    }
}

/** Creates the tile-server schema in the DB (migration CLI; same shape as tile_auth_role_mode.ts) and puts a table of points. */
const prepareSite = async (s: Site) => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await withSiteAdmin(s, async c => {
        await c.query("CREATE EXTENSION IF NOT EXISTS postgis")
        await c.query("BEGIN")
        const prepared = await PrepareOwnerRole(c, { role: s.owner, schema: SCHEMA, user: s.app, createUserPassword: s.password })
        await c.query(prepared.ok ? "COMMIT" : "ROLLBACK")
        if (!prepared.ok) { throw new Error(`PrepareOwnerRole ${s.database}: ${prepared.reason}`) }
    })
    const dir = path.join(tmp, `migrate-${s.database}`)
    mkdirSync(dir)
    writeFileSync(path.join(dir, "db.yaml"), yaml.dump(dbOf(s)))
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, "*", SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: dir, PGPASSFILE: pgpass, REDIS_URL: "", DATABASE_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate ${s.database} exited ${r}`) }
    await withSiteAdmin(s, c => c.query(`
        CREATE SCHEMA ${DATA};
        CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
        INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
        GRANT USAGE ON SCHEMA ${DATA} TO ${s.app};
        GRANT SELECT ON ${DATA}.pts TO ${s.app};
    `))
}

// Puts the DB and user the query ran as into the tile as an attribute string.
const WHO_SQL = `SELECT id, 'tt[' || current_database() || '/' || current_user || ']' AS who, geom FROM ${DATA}.pts`

// The tile that contains the points (lon 139.01 to 139.05, lat 35).
const Z = 10
const TILE_X = Math.floor((139.03 + 180) / 360 * 2 ** Z)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** Z)

const SERVERS = {
    "city-a": { db: dbOf(SITES.a, { password: "${KZ_ENV_GOLDEN_TT_A_PASSWORD}" }), auth: "none", role_mode: "ignore", api_key_sha256: sha256(KEY_A) },
    "city-b": { db: dbOf(SITES.b), auth: "key", api_key_sha256: sha256(KEY_B) },
    // A schema whose version is not done (another schema in the same DB, so a different destination from city-b). The only key is the admin key.
    "city-d": { db: dbOf(SITES.b, { system_schema: `${P}none` }) },
    // Errors: the same destination as db.yaml (default), a missing environment variable, an unknown key, the name default, a name that does not match the format.
    "dup-default": { db: dbOf(SITES.default) },
    // The same destination with only one side omitting port (omitting means 5432).
    "dup-port-a": { db: (({ port: _port, ...db }) => db)(dbOf(SITES.b, { system_schema: `${P}port` })) },
    "dup-port-b": { db: dbOf(SITES.b, { system_schema: `${P}port`, port: 5432 }) },
    "bad-env": { db: dbOf(SITES.b, { system_schema: `${P}env`, password: "${KZ_ENV_GOLDEN_TT_NOT_SET}" }) },
    "bad-key": { db: dbOf(SITES.b, { system_schema: `${P}key` }), auht: "none" },
    "default": { db: dbOf(SITES.b, { system_schema: `${P}dflt` }) },
    "Bad_Name": { db: dbOf(SITES.b, { system_schema: `${P}name` }) },
}

let allOutput = ""

interface Call { status: number, reason?: string, rows?: number, layer?: Record<string, unknown> }

const run = async () => {
    await cleanup()
    for (const s of [SITES.a, SITES.b]) { await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(s.database)}`) }
    for (const s of Object.values(SITES)) { await prepareSite(s) }
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(dbOf(SITES.default)))
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump(SERVERS))

    const port = await freePort()
    // Go through tsx directly: with npx, SIGTERM may not reach tile-server (same as tile_render_user.ts).
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: path.join(tmp, "cache"), TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, TILE_SERVER_AUTH: "",
            KZ_ENV_GOLDEN_TT_A_PASSWORD: SITES.a.password, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", c => { allOutput += c })
    child.stderr.on("data", c => { allOutput += c })
    const base = `http://127.0.0.1:${port}`

    /** key: the key to send (null sends none). */
    const call = async (method: string, urlPath: string, body?: unknown, key: string | null = KEY): Promise<Call> => {
        const res = await fetch(`${base}${urlPath}`, {
            method,
            headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const json = await res.json().catch(() => null) as any
        if (process.env.GOLDEN_TT_LOG && !res.ok) { console.log(method, urlPath, res.status, JSON.stringify(json)) }
        const row = json?.rows?.[0]
        return {
            status: res.status,
            ...(json?.reason ? { reason: json.reason } : {}),
            ...(Array.isArray(json?.rows) && !row ? { rows: 0 } : {}),
            ...(row?.layer_id ? { layer: { layer_id: row.layer_id, tile_url_template: row.tile_url_template, pg_role_ignored: row.pg_role_ignored } } : {}),
        }
    }
    const create = (prefix: string, id: string, key: string | null, extra: Record<string, unknown> = {}) =>
        call("POST", `${prefix}/layers`, { layer_id: id, sql: WHO_SQL, geom_column: "geom", cache_mode: "direct", mode: "sync", ...extra }, key)
    const tile = async (prefix: string, id: string) => {
        const res = await fetch(`${base}${prefix}/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}.pbf`)
        if (!res.ok) {
            const json = await res.json().catch(() => null) as any
            return { status: res.status, reason: json?.reason ?? null }
        }
        const raw = Buffer.from(await res.arrayBuffer())
        const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
        return { status: res.status, who: [...new Set(body.toString("latin1").match(/tt\[[^\]]*\]/g) ?? [])] }
    }

    const out: Record<string, unknown> = {}
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${KEY}` } }).then(r => r.ok, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${allOutput}`) }
            await sleep(500)
        }

        const versions = await fetch(`${base}/versions`).then(async r => ({ status: r.status, json: await r.json() as any }))
        out["01 GET /versions (no authentication)"] = { status: versions.status, supported: versions.json?.supported, server: typeof versions.json?.server }

        out["02 v0 (default)"] = {
            "create": await create("", "golden-tt-default", KEY),
            "tile": await tile("", "golden-tt-default"),
            "GET /connection destination is db.yaml": (await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${KEY}` } }).then(r => r.json()) as any).rows?.[0]?.target?.database === DEFAULT_DB,
        }

        out["03 city-a (auth: none, role_mode: ignore)"] = {
            "create without a key (pg_role is not used)": await create("/v1/city-a", "golden-tt-a", null, { pg_role: SITES.a.owner }),
            "tile (city-a's DB, connection user)": await tile("/v1/city-a", "golden-tt-a"),
            "GET /connection without a key": await call("GET", "/v1/city-a/connection", undefined, null),
            "GET /connection destination": await fetch(`${base}/v1/city-a/connection`).then(r => r.json()).then((j: any) => ({
                database: j.rows?.[0]?.target?.database, user: j.rows?.[0]?.user, system_schema: j.rows?.[0]?.system_schema })),
            "/v1/city-a/setup (does not exist)": await call("POST", "/v1/city-a/setup", { db: {} }),
        }

        out["04 city-b (auth: key)"] = {
            "create without a key (401)": await create("/v1/city-b", "golden-tt-b-x", null),
            "create with city-a's key (401)": await create("/v1/city-b", "golden-tt-b-x", KEY_A),
            "create with city-b's key": await create("/v1/city-b", "golden-tt-b", KEY_B),
            "create with the admin key": await create("/v1/city-b", "golden-tt-b2", KEY),
            "tile (city-b's DB)": await tile("/v1/city-b", "golden-tt-b"),
            "v0 endpoint with city-b's key (401)": await create("", "golden-tt-b-v0", KEY_B),
            "city-a endpoint with city-b's key (passes because auth: none)": await call("GET", "/v1/city-a/layers?ids=golden-tt-a", undefined, KEY_B),
        }

        out["05 other tenants' layers are not visible"] = {
            "city-a's layer from city-b": await call("GET", "/v1/city-b/layers?ids=golden-tt-a", undefined, KEY_B),
            "tile of city-a's layer from city-b": await tile("/v1/city-b", "golden-tt-a"),
            "city-b's layer from default": await call("GET", "/layers?ids=golden-tt-b"),
            "tile of default's layer from city-a": await tile("/v1/city-a", "golden-tt-default"),
        }

        out["06 404"] = {
            "unknown tenant": await call("GET", "/v1/nope/layers?ids=x"),
            "name with an invalid shape": await call("GET", "/v1/Bad.Name/layers?ids=x"),
            "default (not in v1)": await call("GET", "/v1/default/layers?ids=x"),
            "/v1 alone": await call("GET", "/v1"),
            "tile of an unknown tenant": await tile("/v1/nope", "golden-tt-a"),
        }

        out["07 configuration error (503 for that tenant only)"] = Object.fromEntries(await Promise.all(
            ["dup-default", "dup-port-a", "dup-port-b", "bad-env", "bad-key"].map(async n => [n, await call("GET", `/v1/${n}/layers?ids=x`)])))

        out["08 schema not yet versioned (only city-d stops)"] = {
            "create on city-d": await create("/v1/city-d", "golden-tt-d", KEY),
            "city-d tile": await tile("/v1/city-d", "golden-tt-d"),
            "default tile afterwards": await tile("", "golden-tt-default"),
            "city-b tile afterwards": await tile("/v1/city-b", "golden-tt-b"),
        }

        await sleep(500)
        const lines = allOutput.replace(/\x1b\[[0-9;]*m/g, "").split("\n")
            .filter(l => /\[(SERVERS|SECURITY)\]/.test(l))
            .map(l => l.slice(l.search(/\[(SERVERS|SECURITY)\]/)).trim()
                .replaceAll(String(conn.port), "<port>").replaceAll(conn.host, "<host>"))
        out["09 startup log"] = lines.sort()
        const secrets = { ...Object.fromEntries(Object.values(SITES).map(s => [s.app, s.password])), KEY_A, KEY_B, KEY }
        out["10 no password or key printed"] = Object.entries(secrets)
            .filter(([, v]) => allOutput.includes(v) || JSON.stringify(out).includes(v)).map(([n]) => n)
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }
    if (process.env.GOLDEN_TT_LOG) { console.log(allOutput) }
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
