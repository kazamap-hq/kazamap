// Golden test for a tenant with auth: none when the render user cannot be used.
// Starts the real tile-server (tile-server/src/app.ts) as a child process, rewriting render in servers.yaml and restarting (same shape as tile_render_user.ts).
// It looks at rebuild jobs, so it uses Redis (GOLDEN_TILE_REDIS_URL; default redis://localhost:6381/13; same as tile_reload.ts; FLUSHDB at the start and end).
//
// Fixtures (names start with golden_trk_; removed before and after)
// - default (db.yaml): schema golden_trk_tile in the golden DB.
// - DB golden_trk_r: schema golden_trk_tile and a table of points. Tenant city-r (auth: none, with render).
// - Render user golden_trk_render (can SET ROLE only to golden_trk_reader, the pg_role).
//
// What it checks
// - While the render user's password is correct, a layer with pg_role can be created without a key (it runs on the render user's connection).
// - For city-r with a wrong password (the render user cannot log in at startup):
// - POST /v1/city-r/layers without a key (with pg_role) returns 503 render_user_unavailable (nothing is left behind).
// - A POST with the admin key goes through (it falls back to the meta connection, the tile-server connection; the notice is the [SECURITY] line at startup).
// - A layer without pg_role uses the meta connection from the start, so it goes through without a key.
// - An async rebuild queued without a key (POST /layers/:id/refresh) can be queued, but the job (marked keyless) fails with 503 render_user_unavailable.
// A rebuild queued with the admin key runs.
// - Tile delivery works without a key as before (in simple mode, the map showing up comes first).
//
//   cd api && npx tsx test/golden/tile_render_keyless.ts

import { ChildProcess, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { Queue } from "bullmq"
import { Redis } from "ioredis"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_render_keyless.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_TILE_REDIS_URL ?? "redis://localhost:6381/13")
const REDIS_CONN = { host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }

const P = "golden_trk_"
const SCHEMA = `${P}tile`
const DATA = `${P}data`
const RENDER = `${P}render`
const READER = `${P}reader`
const KEY = "golden-tile-key-trk-admin"
const PASSWORDS = { default: "golden-trk-pass-default-1", r: "golden-trk-pass-r-2", render: "golden-trk-pass-render-3", wrong: "golden-trk-pass-wrong-4" }

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432) }
const DEFAULT_DB = decodeURIComponent(su.pathname.slice(1))

const SITES = {
    default: { database: DEFAULT_DB, owner: `${P}owner`, app: `${P}app`, password: PASSWORDS.default },
    r: { database: `${P}r`, owner: `${P}r_owner`, app: `${P}r_app`, password: PASSWORDS.r },
} as const
type Site = typeof SITES[keyof typeof SITES]
const dbOf = (s: Site, extra: Record<string, unknown> = {}) =>
    ({ ...conn, database: s.database, user: s.app, password: s.password, system_schema: SCHEMA, system_prefix: "", system_role: s.owner, ...extra })

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-trk-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)
const writeServers = (renderPassword: string) => writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump({
    "city-r": { db: dbOf(SITES.r, { render: { user: RENDER, password: renderPassword } }), auth: "none" },
}))

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const plainOf = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "")

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const redis = new Redis(REDIS_CONN)

const withDbAdmin = async <T>(database: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    if (database === DEFAULT_DB) { return fn(admin) }
    const url = new URL(SUPERUSER_URL)
    url.pathname = `/${database}`
    const c = new pg.Client({ connectionString: url.toString() })
    await c.connect()
    try { return await fn(c) } finally { await c.end() }
}

const cleanup = async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(SITES.r.database)} WITH (FORCE)`)
    for (const schema of [SCHEMA, `${SCHEMA}_cache`]) { await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`) }
    for (const role of [RENDER, READER, ...Object.values(SITES).flatMap(s => [s.app, s.owner])]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** Runs migrate.ts as a child process (same as tile_multi_task.ts). */
const runMigrate = (dir: string, args: string[] = []) => new Promise<{ code: number | null, out: string }>(resolve => {
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, "*", SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: dir, PGPASSFILE: pgpass, REDIS_URL: "", DATABASE_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    let out = ""
    const child = spawn("npx", ["tsx", "src/migrate.ts", ...args], { cwd: TILE_DIR, env, stdio: ["ignore", "pipe", "pipe"] })
    child.stdout.on("data", c => { out += c })
    child.stderr.on("data", c => { out += c })
    child.on("exit", code => resolve({ code, out: plainOf(out) }))
})

/** Creates the tile-server schema (migration CLI) in the DB. */
const prepareSite = async (s: Site, label: string) => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await withDbAdmin(s.database, async c => {
        await c.query("CREATE EXTENSION IF NOT EXISTS postgis")
        await c.query("BEGIN")
        const prepared = await PrepareOwnerRole(c, { role: s.owner, schema: SCHEMA, user: s.app, createUserPassword: s.password })
        await c.query(prepared.ok ? "COMMIT" : "ROLLBACK")
        if (!prepared.ok) { throw new Error(`PrepareOwnerRole ${label}: ${prepared.reason}`) }
    })
    const dir = path.join(tmp, `migrate-${label}`)
    mkdirSync(dir)
    writeFileSync(path.join(dir, "db.yaml"), yaml.dump(dbOf(s)))
    const r = await runMigrate(dir, ["--su-user", SU_USER])
    if (r.code !== 0) { throw new Error(`tile migrate ${label} exited ${r.code}: ${r.out}`) }
}

/** Membership that allows only SET ROLE (same as tile_render_user.ts). */
const grantSetOnly = async (role: string, to: string) => {
    const version = Number((await admin.query("SELECT pg_catalog.current_setting('server_version_num') AS v")).rows[0].v)
    await admin.query(version >= 160000 ? `GRANT ${role} TO ${to} WITH INHERIT FALSE, SET TRUE` : `ALTER ROLE ${to} NOINHERIT; GRANT ${role} TO ${to}`)
}

// Puts the connection the query ran on into the tile as an attribute string (current_user is the pg_role; session_user is the render user or the meta connection user).
const WHO_SQL = `SELECT id, 'trk[' || session_user || ']' AS who, geom FROM ${DATA}.pts`
const Z = 10
const TILE_X = Math.floor((139.03 + 180) / 360 * 2 ** Z)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** Z)

let allOutput = ""

interface Server {
    out: () => string
    call: (method: string, urlPath: string, body: unknown, key: string | null) => Promise<{ status: number, reason?: string }>
    tile: (id: string) => Promise<Record<string, unknown>>
}

/** Writes the password of render in servers.yaml, starts tile-server, runs fn, then stops it. */
const withServer = async <T>(renderPassword: string, fn: (s: Server) => Promise<T>): Promise<T> => {
    writeServers(renderPassword)
    const port = await freePort()
    const child: ChildProcess = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: mkdtempSync(path.join(tmp, "cache-")), PMTILES_DIR: path.join(tmp, "pmtiles"), TILE_PORT: String(port),
            TILE_SERVER_API_KEY: KEY, TILE_SERVER_AUTH: "", TILE_PREFETCH_ENABLED: "false", TILE_SERVER_TASK_ID: "golden-trk", TILE_SERVER_MODE: "all",
            DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout!.on("data", c => { output += c; allOutput += c })
    child.stderr!.on("data", c => { output += c; allOutput += c })
    const base = `http://127.0.0.1:${port}`
    const server: Server = {
        out: () => plainOf(output),
        call: async (method, urlPath, body, key) => {
            const res = await fetch(`${base}${urlPath}`, {
                method,
                headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            })
            const json = await res.json().catch(() => null) as any
            if (process.env.GOLDEN_TRK_LOG && !res.ok) { console.log(method, urlPath, JSON.stringify(json)) }
            return { status: res.status, ...(json?.reason ? { reason: json.reason } : {}) }
        },
        tile: async id => {
            const res = await fetch(`${base}/v1/city-r/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}.pbf`)
            if (!res.ok) { return { status: res.status } }
            const raw = Buffer.from(await res.arrayBuffer())
            const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
            return { status: res.status, who: [...new Set(body.toString("latin1").match(/trk\[[^\]]*\]/g) ?? [])] }
        },
    }
    try {
        for (let i = 0; i < 160; i++) {
            const r = await fetch(`${base}/healthz`).then(res => res.json() as Promise<any>, () => null)
            if (r?.status === "ok") { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${output}`) }
            await sleep(250)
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

const run = async () => {
    await cleanup()
    await redis.flushdb()
    await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(SITES.r.database)}`)
    for (const [label, s] of Object.entries(SITES)) { await prepareSite(s, label) }
    await admin.query(`CREATE ROLE ${RENDER} LOGIN PASSWORD '${PASSWORDS.render}'; CREATE ROLE ${READER} NOLOGIN; GRANT ${READER} TO ${SITES.r.app}`)
    await grantSetOnly(READER, RENDER)
    await withDbAdmin(SITES.r.database, c => c.query(`
        CREATE SCHEMA ${DATA};
        CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
        INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
        GRANT USAGE ON SCHEMA ${DATA} TO ${SITES.r.app}, ${READER};
        GRANT SELECT ON ${DATA}.pts TO ${SITES.r.app}, ${READER};
        GRANT USAGE, CREATE ON SCHEMA ${SCHEMA}_cache TO ${READER};
    `))
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(dbOf(SITES.default)))
    writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump(REDIS_CONN))

    const buildQueue = new Queue("layer-build", { connection: REDIS_CONN })
    /** Rebuild generation state (materialized_queries), read from the DB directly. GET /layers returns the active generation, so a failed generation is seen here. */
    const generations = (id: string) => withDbAdmin(SITES.r.database, async c =>
        (await c.query(`SELECT generation, status FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 ORDER BY generation`, [id])).rows)
    const waitGeneration = async (id: string, generation: number) => {
        for (let i = 0; i < 80; i++) {
            const row = (await generations(id)).find(r => r.generation === generation)
            if (row && row.status !== "building") { return row.status }
            await sleep(250)
        }
        return "(timeout)"
    }
    const create = (s: Server, id: string, key: string | null, extra: Record<string, unknown> = {}) =>
        s.call("POST", "/v1/city-r/layers", { layer_id: id, sql: WHO_SQL, geom_column: "geom", cache_mode: "cache", mode: "sync", pg_role: READER, ...extra }, key)

    const out: Record<string, unknown> = {}
    out["01 the render user's password is correct"] = await withServer(PASSWORDS.render, async s => ({
        "create without a key (with pg_role, cache)": await create(s, "golden-trk-cache", null),
        "tile (built on the render user's connection)": await s.tile("golden-trk-cache"),
        "[SECURITY] render user lines": s.out().split("\n").filter(l => l.includes("[SECURITY]") && l.includes("render user")).length,
    }))

    out["02 wrong render user password (city-r with auth: none)"] = await withServer(PASSWORDS.wrong, async s => {
        // Wait for the startup check (WarnDbSetup) to try the render user and fail.
        const security = () => s.out().split("\n").filter(l => l.includes("[SECURITY]") && l.includes("render user")).map(l => l.slice(l.indexOf("[SECURITY]")))
        for (let i = 0; i < 40 && security().length === 0; i++) { await sleep(250) }
        const startup = security()
        const created = {
            "no key, with pg_role": await create(s, "golden-trk-keyless", null),
            "no key, with pg_role (direct)": await create(s, "golden-trk-keyless-direct", null, { cache_mode: "direct" }),
            "no key, no pg_role (meta from the start)": await create(s, "golden-trk-keyless-norole", null, { pg_role: undefined, cache_mode: "direct" }),
            "admin key, with pg_role (falls back to meta)": await create(s, "golden-trk-admin", KEY),
        }
        const left = {
            "rows of the layer that gave 503 without a key (map_configs, materialized_queries)": await withDbAdmin(SITES.r.database, async c => (await c.query(
                `SELECT (SELECT count(*)::int FROM ${SCHEMA}.map_configs WHERE layer_id LIKE 'golden-trk-keyless%' AND layer_id <> 'golden-trk-keyless-norole') AS map_configs,
                        (SELECT count(*)::int FROM ${SCHEMA}.materialized_queries WHERE layer_id LIKE 'golden-trk-keyless%' AND layer_id <> 'golden-trk-keyless-norole') AS materialized_queries`)).rows[0]),
        }

        // Async rebuild: a job queued without a key runs as a keyless request (503). One queued with the admin key runs.
        const keylessRefresh = await s.call("POST", "/v1/city-r/layers/golden-trk-cache/refresh", { mode: "async" }, null)
        const keylessStatus = await waitGeneration("golden-trk-cache", 2)
        const failed = (await buildQueue.getFailed()).map(j => ({
            keyless: (j.data as any).keyless ?? false,
            failedReason: j.failedReason,
        }))
        const adminRefresh = await s.call("POST", "/v1/city-r/layers/golden-trk-cache/refresh", { mode: "async" }, KEY)
        const adminStatus = await waitGeneration("golden-trk-cache", 3)
        return {
            "startup [SECURITY] (cannot log in as the render user)": startup.map(l => l.replace(/: password authentication failed for user "[^"]+"/, ": <28P01>")),
            "create": created,
            "what remains": left,
            "rebuild (async)": {
                "enqueue without a key": keylessRefresh,
                "generation of the keyless job": keylessStatus,
                "failed job": failed,
                "enqueue with the admin key": adminRefresh,
                "generation of the admin-key job": adminStatus,
                "generation": await generations("golden-trk-cache"),
            },
            "tile (served even without a key)": {
                "golden-trk-cache": await s.tile("golden-trk-cache"),
                "golden-trk-admin": await s.tile("golden-trk-admin"),
                "golden-trk-keyless-norole": await s.tile("golden-trk-keyless-norole"),
            },
            "[SECURITY] lines added after startup (not printed on every failure)": security().length - startup.length,
        }
    })
    await buildQueue.close()

    out["03 no password or key printed"] = Object.entries({ ...PASSWORDS, key: KEY })
        .filter(([, p]) => allOutput.includes(p) || JSON.stringify(out).includes(p)).map(([n]) => n)
    if (process.env.GOLDEN_TRK_LOG) { console.log(allOutput) }
    return out
}

let result: unknown
try {
    result = await run()
} finally {
    try { await cleanup() } catch (e) { console.error("[GOLDEN] cleanup", e) }
    await redis.flushdb().catch(() => undefined)
    redis.disconnect()
    await admin.end()
}
compareGolden(GOLDEN_PATH, result)
process.exit(0)
