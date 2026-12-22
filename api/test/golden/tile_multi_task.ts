// Golden test that runs two tile-servers (same Redis, separate LocalFS): serve-only mode, multiple tasks, SIGTERM, and concurrent migrate.
// Starts two real tile-servers (tile-server/src/app.ts) as child processes: all (golden-tm-all) and serve (golden-tm-serve; TILE_SERVER_MODE=serve).
// Tasks are told apart by TILE_SERVER_TASK_ID (they run on the same host). Redis is GOLDEN_TILE_REDIS_URL (default redis://localhost:6381/13; same as tile_reload.ts;
// FLUSHDB at the start and end). The check interval is 1 second.
//
// Fixtures (names start with golden_tm_; removed before and after)
// - default (db.yaml): schema golden_tm_tile in the golden DB.
// - DBs golden_tm_a, golden_tm_b and golden_tm_c (each with schema golden_tm_tile, a table of 5 points, and a slow view that sleeps per row). city-b has auth: none.
// - DB golden_tm_m (for concurrent migrate; run as the owner login user).
//
// What it checks
// - serve handles only tiles, PMTiles and COG (admin endpoints, /setup and tenant status return 404; details cannot be read with the admin key, but can with the monitoring token).
// - Workers: rebuild, PMTiles, seed and the periodic task run only on all; preread runs on both.
// - A reload takes effect on both tasks.
// - SIGTERM: requests already received are answered in full, running jobs past the limit go back to the queue, and serve keeps serving while all is stopped.
// - restart: one task at a time. The task that ran the CLI (all) goes last.
// - When two migrate processes start at once, one applies and the other reports nothing to apply.
// - servers.yaml is fetched from SSM Parameter Store (kazamap-tile servers pull; a fake SSM is pointed to with AWS_ENDPOINT_URL_SSM, so nothing reaches AWS).
//
//   cd api && npx tsx test/golden/tile_multi_task.ts

import { createHash } from "node:crypto"
import { ChildProcess, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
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
const GOLDEN_PATH = path.join(HERE, "tile_multi_task.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_TILE_REDIS_URL ?? "redis://localhost:6381/13")
const REDIS_CONN = { host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }

const P = "golden_tm_"
const SCHEMA = `${P}tile`
const DATA = `${P}data`
const KEY = "golden-tile-key-tm-admin"
const KEY_A = "golden-tile-key-tm-city-a"
const STATUS_TOKEN = "golden-tile-status-tm-token"
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432) }
const DEFAULT_DB = decodeURIComponent(su.pathname.slice(1))

/** The DB and role of default and of each tenant (every schema is golden_tm_tile). */
const SITES = {
    default: { database: DEFAULT_DB, owner: `${P}owner`, app: `${P}app`, password: "golden-tm-pass-default-1" },
    a: { database: `${P}a`, owner: `${P}a_owner`, app: `${P}a_app`, password: "golden-tm-pass-a-2" },
    b: { database: `${P}b`, owner: `${P}b_owner`, app: `${P}b_app`, password: "golden-tm-pass-b-3" },
    c: { database: `${P}c`, owner: `${P}c_owner`, app: `${P}c_app`, password: "golden-tm-pass-c-4" },
} as const
type Site = typeof SITES[keyof typeof SITES]
const TENANT_SITES = [SITES.a, SITES.b, SITES.c]
/** The DB used to check concurrent migrate (the owner's login user, i.e. not split; the automatic migrate at startup runs). */
const MIG = { database: `${P}m`, user: `${P}m_user`, password: "golden-tm-pass-m-5" }
const dbOf = (s: Site, extra: Record<string, unknown> = {}) =>
    ({ ...conn, database: s.database, user: s.app, password: s.password, system_schema: SCHEMA, system_prefix: "", system_role: s.owner, ...extra })

const cityA = { db: dbOf(SITES.a), api_key_sha256: sha256(KEY_A) }
const cityB = { db: dbOf(SITES.b), auth: "none" }
const cityC = { db: dbOf(SITES.c), auth: "none" }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tm-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)
const writeServers = (v: unknown) => writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump(v))

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})
const _pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter(k => k in o).map(k => [k, o[k]]))
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const plainOf = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "")

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const redis = new Redis(REDIS_CONN)

/** Connects to the DB as su and runs fn (for DBs other than the golden DB). */
const withDbAdmin = async <T>(database: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    if (database === DEFAULT_DB) { return fn(admin) }
    const url = new URL(SUPERUSER_URL)
    url.pathname = `/${database}`
    const c = new pg.Client({ connectionString: url.toString() })
    await c.connect()
    try { return await fn(c) } finally { await c.end() }
}

const cleanup = async () => {
    for (const database of [...TENANT_SITES.map(s => s.database), MIG.database]) {
        await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(database)} WITH (FORCE)`)
    }
    for (const schema of [SCHEMA, `${SCHEMA}_cache`, DATA]) { await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`) }
    for (const role of [...Object.values(SITES).flatMap(s => [s.app, s.owner]), MIG.user]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

const migrateEnv = (dir: string): NodeJS.ProcessEnv => {
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, "*", SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: dir, PGPASSFILE: pgpass, REDIS_URL: "", DATABASE_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    return env
}

/** Runs migrate.ts as a child process (exit code and output). */
const runMigrate = (dir: string, args: string[] = []) => new Promise<{ code: number | null, out: string }>(resolve => {
    let out = ""
    const child = spawn("npx", ["tsx", "src/migrate.ts", ...args], { cwd: TILE_DIR, env: migrateEnv(dir), stdio: ["ignore", "pipe", "pipe"] })
    child.stdout.on("data", c => { out += c })
    child.stderr.on("data", c => { out += c })
    child.on("exit", code => resolve({ code, out: plainOf(out) }))
})

/** Creates the tile-server schema (migration CLI), a table of points and a slow view in the DB (same as tile_reload.ts). */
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
    await withDbAdmin(s.database, c => c.query(`
        CREATE SCHEMA ${DATA};
        CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
        INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
        CREATE VIEW ${DATA}.slow AS SELECT g AS id, ST_SetSRID(ST_MakePoint(139, 35), 4326)::geometry(Point, 4326) AS geom
            FROM generate_series(1, 150) g WHERE pg_catalog.pg_sleep(0.02) IS NOT NULL;
        GRANT USAGE ON SCHEMA ${DATA} TO ${s.app};
        GRANT SELECT ON ${DATA}.pts, ${DATA}.slow TO ${s.app};
    `))
}

// Puts the DB the query ran on into the tile as an attribute string (same as tile_tenants.ts).
const WHO_SQL = `SELECT id, 'tm[' || current_database() || ']' AS who, geom FROM ${DATA}.pts`
/** Takes about 3 seconds (150 rows x 0.02 seconds). */
const SLOW_SQL = `SELECT id, geom FROM ${DATA}.slow`
const Z = 10
const TILE_X = Math.floor((139.03 + 180) / 360 * 2 ** Z)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** Z)

const ENV_BASE = { CONFIG_DIR: configDir, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }

/** Runs the admin CLI as a child process (stdin is not a TTY). env: imitates running inside the container (TILE_SERVER_TASK_ID). */
let cliOutput = ""
const cli = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number | null, out: string }>(resolve => {
    let out = ""
    const child = spawn("npx", ["tsx", "src/cli.ts", ...args], { cwd: TILE_DIR, env: { ...process.env, ...ENV_BASE, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    child.stdout.on("data", c => { out += c })
    child.stderr.on("data", c => { out += c })
    child.on("exit", code => {
        cliOutput += out
        resolve({ code, out: plainOf(out) })
    })
})
/** The result line of each task in the CLI output (schedule ids and times are masked; task names are kept because they come from TILE_SERVER_TASK_ID). */
const resultLines = (out: string) => out.split("\n").filter(l => /^\s+(OK|NG) /.test(l))
    .map(l => l.trim().replace(/ [0-9a-f]{8} /, " <id> ").replace(/ \d{4}-\d\d-\d\dT[\d:.]+Z/, " <at>")).sort()

/** One tile-server. */
interface Task { name: "all" | "serve", id: string, port: number, child?: ChildProcess, out: string, exits: (number | null)[] }

const run = async () => {
    await cleanup()
    await redis.flushdb()
    for (const s of TENANT_SITES) { await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(s.database)}`) }
    for (const [label, s] of Object.entries(SITES)) { await prepareSite(s, label) }
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(dbOf(SITES.default)))
    writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump(REDIS_CONN))
    writeServers({ "city-a": cityA, "city-b": cityB })

    const tasks: Record<Task["name"], Task> = {
        all: { name: "all", id: "golden-tm-all", port: await freePort(), out: "", exits: [] },
        serve: { name: "serve", id: "golden-tm-serve", port: await freePort(), out: "", exits: [] },
    }
    const baseOf = (t: Task) => `http://127.0.0.1:${t.port}`
    const start = async (t: Task, env: Record<string, string> = {}) => {
        // Go through tsx directly: with npx, SIGTERM may not reach tile-server (same as tile_status.ts).
        const child = spawn("tsx", ["src/app.ts"], {
            cwd: TILE_DIR,
            env: {
                ...process.env, ...ENV_BASE, LOCAL_CACHE_DIR: path.join(tmp, `cache-${t.name}`), PMTILES_DIR: path.join(tmp, `pmtiles-${t.name}`), TILE_PORT: String(t.port),
                TILE_SERVER_API_KEY: KEY, TILE_SERVER_STATUS_TOKEN: STATUS_TOKEN, TILE_SERVER_AUTH: "", TILE_SERVER_STATUS_INTERVAL_SEC: "1", TILE_PREFETCH_ENABLED: "false",
                TILE_SERVER_TASK_ID: t.id, TILE_SERVER_MODE: t.name, TILE_SERVER_SHUTDOWN_TIMEOUT_SEC: "", ...env,
            },
            stdio: ["ignore", "pipe", "pipe"],
        })
        t.child = child
        child.stdout!.on("data", c => { t.out += c })
        child.stderr!.on("data", c => { t.out += c })
        child.on("exit", code => { t.exits.push(code) })
        for (let i = 0; i < 160; i++) {
            const r = await fetch(`${baseOf(t)}/healthz`).then(res => res.json() as Promise<any>, () => null)
            // The tasks the CLI waits for are those that put a result in Redis (after the first check).
            if (r?.status === "ok" && await redis.exists(`tile-status:task:${t.id}`)) { return }
            if (child.exitCode !== null) { throw new Error(`tile-server ${t.name} exited: ${t.out}`) }
            await sleep(250)
        }
        throw new Error(`tile-server ${t.name} did not become ok`)
    }
    /** Waits for it to finish ("timeout" once the limit is passed). */
    const exitOf = (t: Task, ms = 30_000) => {
        const child = t.child!
        if (child.exitCode !== null) { return Promise.resolve<number | null | string>(child.exitCode) }
        return Promise.race([new Promise<number | null>(resolve => child.once("exit", resolve)), sleep(ms).then(() => "timeout")])
    }
    const stop = async (t: Task) => {
        if (!t.child || t.child.exitCode !== null) { return }
        const exited = exitOf(t)
        t.child.kill("SIGTERM")
        await exited
    }

    const call = async (t: Task, method: string, urlPath: string, body?: unknown, key: string | null = KEY) => {
        const res = await fetch(`${baseOf(t)}${urlPath}`, {
            method,
            headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        return res.status
    }
    const create = (prefix: string, id: string, extra: Record<string, unknown> = {}) =>
        call(tasks.all, "POST", `${prefix}/layers`, { layer_id: id, sql: WHO_SQL, geom_column: "geom", cache_mode: "direct", mode: "sync", ...extra })
    const tile = async (t: Task, prefix: string, id: string) => {
        const res = await fetch(`${baseOf(t)}${prefix}/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}.pbf`)
        if (!res.ok) { return { status: res.status } }
        const raw = Buffer.from(await res.arrayBuffer())
        const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
        return { status: res.status, who: [...new Set(body.toString("latin1").match(/tm\[[^\]]*\]/g) ?? [])] }
    }
    /** Rebuild state of the layer (status in all's GET /layers). */
    const waitLayer = async (prefix: string, id: string, want: string, tries = 80) => {
        let s = ""
        for (let i = 0; i < tries; i++) {
            const res = await fetch(`${baseOf(tasks.all)}${prefix}/layers?ids=${id}`, { headers: { Authorization: `Bearer ${KEY}` } })
            const json = await res.json().catch(() => null) as any
            s = json?.rows?.[0]?.status ?? `(${res.status})`
            if (s === want) { return s }
            await sleep(250)
        }
        return s
    }
    const queues = Object.fromEntries(["layer-build", "tile-prefetch", "pmtiles-export", "tile-seed", "periodic-tasks"].map(n => [n, new Queue(n, { connection: REDIS_CONN })]))
    const waitActiveBuild = async () => {
        for (let i = 0; i < 80; i++) {
            if ((await queues["layer-build"].getJobCounts("active")).active > 0) { return true }
            await sleep(100)
        }
        return false
    }
    /** The lines of the log from the given marker onward. */
    const linesOf = (text: string, tag: string) => plainOf(text).split("\n").filter(l => l.includes(tag)).map(l => l.slice(l.indexOf(tag)))
    const secrets = [...Object.values(SITES).map(s => s.password), MIG.password, KEY, KEY_A, STATUS_TOKEN]

    const out: Record<string, unknown> = {}
    try {
        await start(tasks.all, { TILE_SERVER_SHUTDOWN_TIMEOUT_SEC: "10" })
        await start(tasks.serve)
        out["01 startup"] = {
            "[MODE] and [CONFIG] of serve": [...linesOf(tasks.serve.out, "[MODE]"), ...linesOf(tasks.serve.out, "[CONFIG]")],
            "[MODE] of all": linesOf(tasks.all.out, "[MODE]"),
            "[SECURITY] of auth: none (city-b)": {
                all: linesOf(tasks.all.out, "[SECURITY]").filter(l => l.includes("city-b")).length,
                serve: linesOf(tasks.serve.out, "[SECURITY]").filter(l => l.includes("city-b")).length,
            },
        }

        const serve = tasks.serve
        const statusOf = async (key: string) => {
            const res = await fetch(`${baseOf(serve)}/status`, { headers: { Authorization: `Bearer ${key}` } })
            const json = await res.json().catch(() => null) as any
            return res.ok ? { status: res.status, mode: json?.process?.mode, task: json?.process?.task } : { status: res.status }
        }
        out["02 serve endpoints"] = {
            "layers created through all": { "city-a": await create("/v1/city-a", "golden-tm-a"), "city-b": await create("/v1/city-b", "golden-tm-b", {}), default: await create("", "golden-tm-d") },
            "tiles of serve": {
                "city-a": await tile(serve, "/v1/city-a", "golden-tm-a"),
                "city-b": await tile(serve, "/v1/city-b", "golden-tm-b"),
                "default (v0)": await tile(serve, "", "golden-tm-d"),
            },
            "admin endpoints of serve": {
                "POST /v1/city-a/layers (admin key)": await call(serve, "POST", "/v1/city-a/layers", { layer_id: "golden-tm-x", sql: WHO_SQL, geom_column: "geom" }),
                "POST /v1/city-b/layers (auth: none, no key)": await call(serve, "POST", "/v1/city-b/layers", { layer_id: "golden-tm-x", sql: WHO_SQL, geom_column: "geom" }, null),
                "GET /v1/city-a/layers (tenant key)": await call(serve, "GET", "/v1/city-a/layers?ids=golden-tm-a", undefined, KEY_A),
                "GET /layers (v0, admin key)": await call(serve, "GET", "/layers?ids=golden-tm-d"),
                "POST /setup": await call(serve, "POST", "/setup", {}),
                "GET /destinations": await call(serve, "GET", "/destinations"),
                "GET /v1/city-b/status (auth: none)": await call(serve, "GET", "/v1/city-b/status", undefined, null),
            },
            "admin endpoint of all (auth: none, no key)": await call(tasks.all, "POST", "/v1/city-b/layers", { layer_id: "golden-tm-b-none", sql: WHO_SQL, geom_column: "geom", mode: "sync" }, null),
            "details of serve": {
                "/healthz": await call(serve, "GET", "/healthz", undefined, null),
                "admin key": await statusOf(KEY),
                "tenant key": await statusOf(KEY_A),
                "monitoring token": await statusOf(STATUS_TOKEN),
            },
        }

        // The tasks that started workers (worker name = task id; rebuild, PMTiles, seed and the periodic task run only on all, preread on both).
        // getWorkers does not filter by Redis DB number (tile-servers of other DBs on the same Redis also appear), so look only at the names of these two tasks.
        const ids = Object.values(tasks).map(t => t.id)
        out["03 workers"] = Object.fromEntries(await Promise.all(Object.entries(queues).map(async ([n, q]) =>
            [n, [...new Set((await q.getWorkers()).map(w => String(w.rawname ?? "").split(":w:")[1]))].filter(id => ids.includes(id)).sort()])))

        // A reload takes effect on both (adds city-c).
        writeServers({ "city-a": cityA, "city-b": cityB, "city-c": cityC })
        const reloaded = await cli(["reload"])
        out["04 reload (both tasks)"] = {
            code: reloaded.code,
            results: resultLines(reloaded.out),
            "layer of city-c (all)": await create("/v1/city-c", "golden-tm-c"),
            "tile of city-c (serve)": await tile(serve, "/v1/city-c", "golden-tm-c"),
        }

        // SIGTERM: a request already received is answered in full (all; limit 10 seconds). Stop while a tile that takes 3 seconds is being built.
        await create("/v1/city-a", "golden-tm-a-slow-direct", { sql: SLOW_SQL })
        const started = Date.now()
        const inFlight = tile(tasks.all, "/v1/city-a", "golden-tm-a-slow-direct")
        await sleep(700)
        const exited1 = exitOf(tasks.all)
        tasks.all.child!.kill("SIGTERM")
        await sleep(300)
        const refused = await fetch(`${baseOf(tasks.all)}/healthz`).then(() => false, () => true)
        const slowTile = await inFlight
        out["05 SIGTERM finishes in-flight requests (up to 10 seconds)"] = {
            "tile in flight": { status: slowTile.status, "longer than 2 seconds": Date.now() - started > 2000 },
            "new connections are refused": refused,
            "exit code": await exited1,
            "[SHUTDOWN]": linesOf(tasks.all.out, "[SHUTDOWN]"),
        }

        // SIGTERM: running jobs past the limit (1 second) go back to the queue. serve keeps serving while all is stopped.
        tasks.all.out = ""
        await start(tasks.all, { TILE_SERVER_SHUTDOWN_TIMEOUT_SEC: "1" })
        await call(tasks.all, "POST", "/v1/city-a/layers", { layer_id: "golden-tm-a-slow", sql: SLOW_SQL, geom_column: "geom", cache_mode: "cache", mode: "async" })
        const active = await waitActiveBuild()
        const exited2 = exitOf(tasks.all)
        tasks.all.child!.kill("SIGTERM")
        const code2 = await exited2
        out["06 SIGTERM returns jobs (up to 1 second)"] = {
            "the rebuild was running": active,
            "exit code": code2,
            "[SHUTDOWN]": linesOf(tasks.all.out, "[SHUTDOWN]"),
            "returned to the queue (serve does not take rebuilds)": (await queues["layer-build"].getJobCounts("wait")).wait >= 1,
            "tile of serve while stopped": await tile(serve, "/v1/city-a", "golden-tm-a"),
        }
        await start(tasks.all)
        ;(out["06 SIGTERM returns jobs (up to 1 second)"] as Record<string, unknown>)["the restarted all finishes it"] = await waitLayer("/v1/city-a", "golden-tm-a-slow", "active")

        // restart: one at a time. The task that ran the CLI (inside all's container, so TILE_SERVER_TASK_ID is all) goes last.
        const order: string[] = []
        const restartCli = cli(["restart"], { TILE_SERVER_TASK_ID: tasks.all.id })
        const serveExit = await exitOf(serve, 60_000)
        order.push("serve")
        const lockWhileServeDown = await redis.get("tile-control:restart-lock")
        const allAliveWhileServeDown = tasks.all.child!.exitCode === null
        await start(serve)
        const restarted = await restartCli
        const allExit = await exitOf(tasks.all, 60_000)
        order.push("all")
        await start(tasks.all)
        let lockAfter = 1
        for (let i = 0; i < 40 && lockAfter; i++) {
            lockAfter = await redis.exists("tile-control:restart-lock")
            await sleep(250)
        }
        out["07 restart (one at a time; the CLI's own task last)"] = {
            code: restarted.code,
            results: resultLines(restarted.out),
            "last, and the notice": restarted.out.includes(`this task (${tasks.all.id}) restarts next`),
            "order of completion": order,
            "exit code": { serve: serveExit, all: allExit },
            "lock while serve is down": lockWhileServeDown ? JSON.parse(lockWhileServeDown).task : null,
            "all keeps running while serve is down": allAliveWhileServeDown,
            "the lock is released after restart": lockAfter === 0,
            "tiles after restart": { all: await tile(tasks.all, "/v1/city-a", "golden-tm-a"), serve: await tile(serve, "/v1/city-c", "golden-tm-c") },
        }
        out["08 [CONTROL] log"] = {
            // The connections of the status check (every second here) are counted too when it runs at the moment of the stop
            all: linesOf(tasks.all.out, "[CONTROL]").map(l => l.replace(/cancelled [1-9]\d* running/, "cancelled 1 or more running").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")),
            serve: linesOf(serve.out, "[CONTROL]").map(l => l.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")),
        }
    } finally {
        await stop(tasks.serve)
        await stop(tasks.all)
        for (const q of Object.values(queues)) { await q.close() }
    }

    // Fetch servers.yaml from SSM Parameter Store. A fake SSM (JSON GetParameter and GetParametersByPath only).
    const ssmText = "# servers.yaml stored in SSM (comments are kept too)\n" + yaml.dump({ "city-a": cityA })
    // Hierarchy: two parameters directly under the path (returned in reverse name order, one per page, no trailing newline) and a deeper level that is not read.
    const ssmTree: Record<string, string> = {
        "/golden/tm/tenants/b": yaml.dump({ "city-b": cityB }).trimEnd(),
        "/golden/tm/tenants/a": "# block of city-a\n" + yaml.dump({ "city-a": cityA }),
        "/golden/tm/tenants/old/c": yaml.dump({ "city-c": cityC }),
    }
    const ssmCalls: unknown[] = []
    const ssm = createHttpServer((req, res) => {
        let body = ""
        req.on("data", c => { body += c })
        req.on("end", () => {
            const parsed = JSON.parse(body || "{}")
            ssmCalls.push({ target: req.headers["x-amz-target"], ...parsed })
            res.setHeader("Content-Type", "application/x-amz-json-1.1")
            if (req.headers["x-amz-target"] === "AmazonSSM.GetParametersByPath") {
                const names = Object.keys(ssmTree).filter(n => n.startsWith(`${parsed.Path}/`) && (parsed.Recursive || !n.slice(parsed.Path.length + 1).includes("/")))
                const at = Number(parsed.NextToken ?? 0)
                res.end(JSON.stringify({
                    Parameters: names.slice(at, at + 1).map(n => ({ Name: n, Type: "SecureString", Value: ssmTree[n], Version: 1 })),
                    ...(at + 1 < names.length ? { NextToken: String(at + 1) } : {}),
                }))
                return
            }
            if (parsed.Name !== "/golden/tm/servers") {
                res.statusCode = 400
                res.end(JSON.stringify({ __type: "ParameterNotFound", message: "not found" }))
                return
            }
            res.end(JSON.stringify({ Parameter: { Name: parsed.Name, Type: "SecureString", Value: ssmText, Version: 1 } }))
        })
    })
    await new Promise<void>(resolve => ssm.listen(0, "127.0.0.1", () => resolve()))
    try {
        const ssmEnv = (name: string) => ({
            TILE_SERVER_SERVERS_SSM: name, AWS_ENDPOINT_URL_SSM: `http://127.0.0.1:${(ssm.address() as { port: number }).port}`,
            AWS_REGION: "ap-northeast-1", AWS_ACCESS_KEY_ID: "golden", AWS_SECRET_ACCESS_KEY: "golden", AWS_SESSION_TOKEN: "",
        })
        const yamlPath = path.join(configDir, "servers.yaml")
        writeServers({ "city-z": cityA })
        const before = readFileSync(yamlPath, "utf-8")
        const missing = await cli(["servers", "pull"], ssmEnv("/golden/tm/nope"))
        const unchanged = readFileSync(yamlPath, "utf-8") === before
        const pulled = await cli(["servers", "pull"], ssmEnv("/golden/tm/servers"))
        const written = readFileSync(yamlPath, "utf-8")
        const add = await cli(["tenant", "add", "city-y", "--host", conn.host, "--database", "x", "--user", "x", "--password", "x", "--system-schema", SCHEMA, "--yes"], ssmEnv("/golden/tm/servers"))
        writeServers({ "city-z": cityA })
        const listed = await cli(["tenant", "list"], ssmEnv("/golden/tm/servers"))
        const callsOf09 = ssmCalls.length
        const beforePath = readFileSync(yamlPath, "utf-8")
        const emptyPath = await cli(["servers", "pull"], ssmEnv("/golden/tm/none/"))
        const emptyUnchanged = readFileSync(yamlPath, "utf-8") === beforePath
        const pathCalls = ssmCalls.length
        const pathPulled = await cli(["servers", "pull"], ssmEnv("/golden/tm/tenants/"))
        const pathWritten = readFileSync(yamlPath, "utf-8")
        const pathListed = await cli(["tenant", "list"], ssmEnv("/golden/tm/tenants/"))
        ssmTree["/golden/tm/tenants/c"] = yaml.dump({ "city-a": cityA })
        const dupChecked = await cli(["config", "check"], ssmEnv("/golden/tm/tenants/"))
        // A parameter that starts with an indented line (no tenant name) stops without being merged into the last tenant of the previous parameter.
        // A parameter that is only a comment (the 00-header) passes.
        ssmTree["/golden/tm/tenants/c"] = "# header only\n\n# tenants are in the other parameters\n"
        const commentOnly = await cli(["config", "check"], ssmEnv("/golden/tm/tenants/"))
        ssmTree["/golden/tm/tenants/c"] = "  render_select: []\n"
        const beforeMalformed = readFileSync(yamlPath, "utf-8")
        const malformedChecked = await cli(["config", "check"], ssmEnv("/golden/tm/tenants/"))
        const malformedUnchanged = readFileSync(yamlPath, "utf-8") === beforeMalformed
        out["09 fetch servers.yaml from SSM"] = {
            "missing parameter": { code: missing.code, "name and code only": missing.out.includes("/golden/tm/nope (ParameterNotFound)"), "the file is unchanged": unchanged },
            "servers pull": { code: pulled.code, "written as is (comments too)": written === ssmText, "mode": (statSync(yamlPath).mode & 0o777).toString(8) },
            "requests": ssmCalls.slice(0, callsOf09).map(c => _pick(c as Record<string, unknown>, ["target", "Name", "WithDecryption"])),
            "tenant add works only with a file": { code: add.code, "notice": add.out.includes("works only with a file") },
            "read commands fetch again first (tenant list)": { code: listed.code, "city-a": listed.out.includes("city-a"), "no city-z": !listed.out.includes("city-z") },
            "no .tmp left": readdirSync(configDir).filter(f => f.endsWith(".tmp")),
        }
        out["09b fetch servers.yaml from an SSM hierarchy (a name ending in /)"] = {
            "nothing directly under it": { code: emptyPath.code, "name and reason": emptyPath.out.includes("SSM path /golden/tm/none/ has no parameters"), "the file is unchanged": emptyUnchanged },
            "servers pull": {
                code: pathPulled.code,
                "in name order, with a name line in between, without reading deeper levels": pathWritten === `# /golden/tm/tenants/a\n${ssmTree["/golden/tm/tenants/a"]}# /golden/tm/tenants/b\n${ssmTree["/golden/tm/tenants/b"]}\n`,
                "mode": (statSync(yamlPath).mode & 0o777).toString(8),
            },
            "requests": ssmCalls.slice(pathCalls, pathCalls + 2).map(c => _pick(c as Record<string, unknown>, ["target", "Path", "Recursive", "WithDecryption", "NextToken"])),
            "tenant list": { code: pathListed.code, "city-a": pathListed.out.includes("city-a"), "city-b": pathListed.out.includes("city-b"), "no city-c": !pathListed.out.includes("city-c") },
            "the same tenant in two parameters": { code: dupChecked.code, "duplicate key": /duplicat/i.test(dupChecked.out) },
            "a parameter with only comments is accepted": { code: commentOnly.code, "does not show the name": !commentOnly.out.includes("not a mapping") },
            "a parameter that is not a mapping of tenants": {
                code: malformedChecked.code,
                "shows the name": malformedChecked.out.includes("not a mapping of tenant names on their own: /golden/tm/tenants/c"),
                "the file is unchanged": malformedUnchanged,
            },
        }
    } finally {
        await new Promise(resolve => ssm.close(resolve))
    }

    // Concurrent migrate (when several tasks start at once on ECS, each runs migrate in the entrypoint).
    await admin.query(`CREATE ROLE ${MIG.user} LOGIN PASSWORD '${MIG.password}'`)
    await admin.query(`CREATE DATABASE ${MIG.database} OWNER ${MIG.user}`)
    await withDbAdmin(MIG.database, async c => {
        await c.query("CREATE EXTENSION postgis")
    })
    const migDir = path.join(tmp, "migrate-m")
    mkdirSync(migDir)
    writeFileSync(path.join(migDir, "db.yaml"), yaml.dump({ ...conn, database: MIG.database, user: MIG.user, password: MIG.password, system_schema: SCHEMA, system_prefix: "" }))
    const both = await Promise.all([runMigrate(migDir), runMigrate(migDir)])
    const versions = await withDbAdmin(MIG.database, c => c.query(`SELECT count(*)::int AS n, count(DISTINCT (system, major, minor, patch))::int AS d, bool_and(finished_at IS NOT NULL) AS done FROM ${SCHEMA}.db_versions`))
    out["10 concurrent migrate runs"] = {
        "exit code": both.map(r => r.code),
        "applied": both.filter(r => r.out.includes("[Migrate] done")).length,
        "nothing to apply": both.filter(r => r.out.includes("no migrations to apply")).length,
        "version rows do not overlap and are done": versions.rows[0].n === versions.rows[0].d && versions.rows[0].done === true,
    }

    const allText = tasks.all.out + tasks.serve.out + cliOutput
    out["11 passwords and keys do not appear"] = secrets.filter(v => allText.includes(v))
    if (process.env.GOLDEN_TM_LOG) { console.log(tasks.all.out, tasks.serve.out, cliOutput) }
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
