// Golden test for reload, restart, SIGTERM and jobs: tenant job failure on a DB version mismatch, per-tenant periodic jobs, scheduled CLI checks, jobs during a connection change, and requeue on shutdown.
// Starts one or two real tile-servers (tile-server/src/app.ts; same Redis, separate LocalFS; tasks are identified by TILE_SERVER_TASK_ID) as child processes
// and runs the admin CLI (tile-server/src/cli.ts) (same shape as tile_multi_task.ts and tile_reload.ts). Redis is GOLDEN_TILE_REDIS_URL
// (default redis://localhost:6381/13; FLUSHDB at the start and end). The check interval is 1 second.
//
// Fixtures (names start with golden_tcj_; removed before and after)
// - default (db.yaml): schema golden_tcj_tile in the golden DB.
// - DBs golden_tcj_a, golden_tcj_b, golden_tcj_c and golden_tcj_v (each with schema golden_tcj_tile, a table of 5 points, and a slow view that sleeps per row, about 20 seconds).
// - Tenants city-a (a), city-b (b) and city-v (v). city-c (c) is added by a reload and then removed. In the connection change case, city-a is switched to c.
//
// What it checks
// - Jobs of a tenant whose DB version does not match (city-v) fail with db_version_mismatch. After the version is restored, queue retry runs them.
// - Repeatable jobs of the periodic task are per tenant. They increase after a reload that adds a tenant and disappear after a reload that removes one (Queue.getRepeatableJobs and the next delayed job).
// - A malformed schedule (timeout_sec is not a number, at cannot be read) is not run (only logged; nothing changes even if servers.yaml was rewritten).
// - If servers.yaml is rewritten after the CLI check (a schedule with --at), each task reports check_failed and changes nothing.
// - While a long job of the tenant whose connection is changing (city-a) is drained, jobs of another tenant (city-b, a PMTiles export) still run
// (the rebuild worker runs one job at a time, so this is checked with a job in another queue).
// - A task that requeued a running job (a rebuild of a slow view) on SIGTERM or restart --force stops its statement after requeueing (it does not write to the DB).
// Another task picks the job up and runs it to the end exactly once (checked with the connections in pg_stat_activity). SIGTERM covers both a layer without pg_role (the tile-server connection) and
// a layer with pg_role (city-b's render user pool); restart covers the layer with pg_role.
//
// Bugs found when this was first added (fixed; the golden is the fixed behavior)
// - After a reload that removed a tenant, its registration stayed (the key of add({ repeat }) was a hash and could not be removed). It now uses a job scheduler (upsertJobScheduler).
// - A layer without pg_role (the rebuild CTAS uses GetClient, one connection outside the pool) was not stopped by AbandonAllDbWork. The GetClient connection is now included.
//
//   cd api && npx tsx test/golden/tile_control_jobs.ts

import { ChildProcess, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Queue } from "bullmq"
import { Redis } from "ioredis"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_control_jobs.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_TILE_REDIS_URL ?? "redis://localhost:6381/13")
const REDIS_CONN = { host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }

const P = "golden_tcj_"
const SCHEMA = `${P}tile`
const DATA = `${P}data`
const KEY = "golden-tile-key-tcj-admin"
/** city-b's render user (a layer with pg_role runs in the render user's pool) and the layer's pg_role. */
const RENDER = `${P}render`
const READER = `${P}reader`
const RENDER_PASSWORD = "golden-tcj-pass-render-6"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432) }
const DEFAULT_DB = decodeURIComponent(su.pathname.slice(1))

const SITES = {
    default: { database: DEFAULT_DB, owner: `${P}owner`, app: `${P}app`, password: "golden-tcj-pass-default-1" },
    a: { database: `${P}a`, owner: `${P}a_owner`, app: `${P}a_app`, password: "golden-tcj-pass-a-2" },
    b: { database: `${P}b`, owner: `${P}b_owner`, app: `${P}b_app`, password: "golden-tcj-pass-b-3" },
    c: { database: `${P}c`, owner: `${P}c_owner`, app: `${P}c_app`, password: "golden-tcj-pass-c-4" },
    v: { database: `${P}v`, owner: `${P}v_owner`, app: `${P}v_app`, password: "golden-tcj-pass-v-5" },
} as const
type Site = typeof SITES[keyof typeof SITES]
const TENANT_SITES = [SITES.a, SITES.b, SITES.c, SITES.v]
const dbOf = (s: Site) =>
    ({ ...conn, database: s.database, user: s.app, password: s.password, system_schema: SCHEMA, system_prefix: "", system_role: s.owner })

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tcj-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)
/** Writes servers.yaml (name -> DB). DB b gets a render user. */
const writeServers = (tenants: Record<string, Site>) =>
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump(Object.fromEntries(Object.entries(tenants).map(([n, s]) =>
        [n, { db: { ...dbOf(s), ...(s === SITES.b ? { render: { user: RENDER, password: RENDER_PASSWORD } } : {}) } }]))))

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const plainOf = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "")
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const redis = new Redis(REDIS_CONN)

const dbUrl = (database: string) => {
    const url = new URL(SUPERUSER_URL)
    url.pathname = `/${database}`
    return url.toString()
}
const withDbAdmin = async <T>(database: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    if (database === DEFAULT_DB) { return fn(admin) }
    const c = new pg.Client({ connectionString: dbUrl(database) })
    await c.connect()
    try { return await fn(c) } finally { await c.end() }
}

const cleanup = async () => {
    for (const s of TENANT_SITES) { await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(s.database)} WITH (FORCE)`) }
    for (const schema of [SCHEMA, `${SCHEMA}_cache`, DATA]) { await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`) }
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

/** Creates the tile-server schema (migration CLI), a table of points and a slow view in the DB (same as tile_multi_task.ts; the slow view takes about 20 seconds). */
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
            FROM generate_series(1, 1000) g WHERE pg_catalog.pg_sleep(0.02) IS NOT NULL;
        GRANT USAGE ON SCHEMA ${DATA} TO ${s.app};
        GRANT SELECT ON ${DATA}.pts, ${DATA}.slow TO ${s.app};
    `))
}

const FAST_SQL = `SELECT id, geom FROM ${DATA}.pts`
/** Takes about 20 seconds (1000 rows x 0.02 seconds). */
const SLOW_SQL = `SELECT id, geom FROM ${DATA}.slow`

const ENV_BASE = { CONFIG_DIR: configDir, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }

let cliOutput = ""
/** The whole task log (t.out is emptied at each separator). */
let taskOutput = ""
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
/** The result line of each task in the CLI output (schedule ids and times are masked). */
const resultLines = (out: string) => out.split("\n").filter(l => /^\s+(OK|NG) /.test(l))
    .map(l => l.trim().replace(/ [0-9a-f]{8} /, " <id> ").replace(/ \d{4}-\d\d-\d\dT[\d:.]+Z/, " <at>")).sort()

interface Task { name: string, id: string, port: number, child?: ChildProcess, out: string }

const run = async () => {
    await cleanup()
    await redis.flushdb()
    for (const s of TENANT_SITES) { await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(s.database)}`) }
    for (const [label, s] of Object.entries(SITES)) { await prepareSite(s, label) }
    // city-b's render user (can SET ROLE only to golden_tcj_reader, the pg_role; same as tile_render_user.ts).
    await admin.query(`CREATE ROLE ${RENDER} LOGIN PASSWORD '${RENDER_PASSWORD}'; CREATE ROLE ${READER} NOLOGIN; GRANT ${READER} TO ${SITES.b.app}`)
    const version = Number((await admin.query("SELECT pg_catalog.current_setting('server_version_num') AS v")).rows[0].v)
    await admin.query(version >= 160000 ? `GRANT ${READER} TO ${RENDER} WITH INHERIT FALSE, SET TRUE` : `ALTER ROLE ${RENDER} NOINHERIT; GRANT ${READER} TO ${RENDER}`)
    await withDbAdmin(SITES.b.database, c => c.query(`
        GRANT USAGE ON SCHEMA ${DATA} TO ${READER};
        GRANT SELECT ON ${DATA}.pts, ${DATA}.slow TO ${READER};
        GRANT USAGE, CREATE ON SCHEMA ${SCHEMA}_cache TO ${READER};
    `))
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(dbOf(SITES.default)))
    writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump(REDIS_CONN))

    const t1: Task = { name: "t1", id: "golden-tcj-1", port: await freePort(), out: "" }
    const t2: Task = { name: "t2", id: "golden-tcj-2", port: await freePort(), out: "" }
    const baseOf = (t: Task) => `http://127.0.0.1:${t.port}`
    const start = async (t: Task) => {
        const child = spawn("tsx", ["src/app.ts"], {
            cwd: TILE_DIR,
            env: {
                ...process.env, ...ENV_BASE, LOCAL_CACHE_DIR: path.join(tmp, `cache-${t.name}`), PMTILES_DIR: path.join(tmp, `pmtiles-${t.name}`), TILE_PORT: String(t.port),
                TILE_SERVER_API_KEY: KEY, TILE_SERVER_AUTH: "", TILE_SERVER_STATUS_INTERVAL_SEC: "1", TILE_PREFETCH_ENABLED: "false",
                TILE_SERVER_TASK_ID: t.id, TILE_SERVER_MODE: "all", TILE_SERVER_SHUTDOWN_TIMEOUT_SEC: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
        })
        t.child = child
        child.stdout!.on("data", c => { t.out += c; taskOutput += c })
        child.stderr!.on("data", c => { t.out += c; taskOutput += c })
        for (let i = 0; i < 160; i++) {
            const r = await fetch(`${baseOf(t)}/healthz`).then(res => res.json() as Promise<any>, () => null)
            // While city-v's version does not match, the state is degraded.
            if (["ok", "degraded"].includes(r?.status) && await redis.exists(`tile-status:task:${t.id}`)) { return }
            if (child.exitCode !== null) { throw new Error(`tile-server ${t.name} exited: ${t.out}`) }
            await sleep(250)
        }
        throw new Error(`tile-server ${t.name} did not become ok`)
    }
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
    const call = async (t: Task, method: string, urlPath: string, body?: unknown) => {
        const res = await fetch(`${baseOf(t)}${urlPath}`, {
            method,
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const json = await res.json().catch(() => null) as any
        if (process.env.GOLDEN_TCJ_LOG && !res.ok) { console.log(method, urlPath, JSON.stringify(json)) }
        return { status: res.status, ...(json?.reason ? { reason: json.reason } : {}) }
    }
    const create = (t: Task, tenant: string, id: string, extra: Record<string, unknown> = {}) =>
        call(t, "POST", `/v1/${tenant}/layers`, { layer_id: id, sql: FAST_SQL, geom_column: "geom", cache_mode: "cache", mode: "sync", ...extra })
    /** State of rebuild generations (materialized_queries). */
    const generations = (s: Site, id: string) => withDbAdmin(s.database, async c =>
        (await c.query(`SELECT generation, status FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 ORDER BY generation`, [id])).rows)
    const waitGeneration = async (s: Site, id: string, generation: number, tries = 160) => {
        for (let i = 0; i < tries; i++) {
            const row = (await generations(s, id)).find(r => r.generation === generation)
            if (row && row.status !== "building") { return row.status as string }
            await sleep(250)
        }
        return "(timeout)"
    }
    const buildQueue = new Queue("layer-build", { connection: REDIS_CONN })
    const periodicQueue = new Queue("periodic-tasks", { connection: REDIS_CONN })
    /** Running rebuild jobs (which task is running them). */
    const activeBuild = async () => {
        for (let i = 0; i < 80; i++) {
            const [job] = await buildQueue.getActive()
            if (job) { return job }
            await sleep(100)
        }
        return null
    }
    /**
      * Registration of the periodic task. The job scheduler keys (the task name for default, `@<tenant>|<name>` for tenants) and the next delayed jobs.
     */
    const periodicJobs = async () => ({
        "registered (job scheduler keys)": (await periodicQueue.getJobSchedulers()).map(r => r.key).sort(),
        "jobs of the next run (tenant|name)": [...new Set((await periodicQueue.getDelayed()).map(j => `${(j.data as any).tenant_id ?? "default"}|${(j.data as any).name}`))].sort(),
    })
    const controlState = async (t: Task) => (JSON.parse(await redis.get(`tile-status:task:${t.id}`) ?? "null") as any)?.control?.state ?? null
    const resultOf = async (t: Task) => JSON.parse(await redis.get(`tile-control:result:${t.id}`) ?? "null") as any
    const linesOf = (text: string, tag: string) => plainOf(text).split("\n").filter(l => l.includes(tag)).map(l => l.slice(l.indexOf(tag)).replace(UUID, "<id>"))

    /**
     * The "cancelled N running statement(s)" lines. The connections of the status check (every second here, one per tenant) are counted too when it runs
     * at the moment of the stop, so more than the job's own connections (least) is the same result.
     */
    const cancelledOf = (text: string, least: number) => linesOf(text, "[CONTROL]").filter(l => l.includes("cancelled"))
        .map(l => l.replace(/cancelled (\d+)/, (m, n) => Number(n) >= least ? `cancelled ${least} or more` : m))

    /**
      * Watches the connections that read the slow view in the DB: looks at pg_stat_activity every 0.1 seconds and records the first and last time each connection (pid) was seen.
      * Connections shorter than 0.8 seconds (such as the pre-build check statement) are not counted.
     */
    const watchSlow = async (database: string) => {
        const c = new pg.Client({ connectionString: SUPERUSER_URL })
        await c.connect()
        const seen = new Map<number, { first: number, last: number, lockWait: boolean }>()
        let watching = true
        const loop = (async () => {
            while (watching) {
                const rows = (await c.query(
                    `SELECT pid, wait_event_type FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND state = 'active' AND pid <> pg_catalog.pg_backend_pid() AND query LIKE $2`,
                    [database, `%${DATA}.slow%`])).rows
                const now = Date.now()
                for (const { pid, wait_event_type } of rows) {
                    const s = seen.get(pid) ?? { first: now, last: now, lockWait: false }
                    s.last = now
                    if (wait_event_type === "Lock") { s.lockWait = true }
                    seen.set(pid, s)
                }
                await sleep(100)
            }
        })()
        return {
            /** Stops watching and returns the connections that ran the statement, in the order they started (t0: the time the task was stopped). */
            finish: async (t0: number) => {
                watching = false
                await loop
                await c.end()
                if (process.env.GOLDEN_TCJ_LOG) { console.log("[watchSlow]", [...seen.values()].map(s => ({ first: s.first - t0, last: s.last - t0, lockWait: s.lockWait }))) }
                return [...seen.values()].filter(s => s.last - s.first >= 800).sort((a, b) => a.first - b.first).map(s => ({
                    "start": s.first < t0 ? "before the stop" : "after the stop",
                    "end": s.last - t0 < 3000 ? "within 3 seconds after the stop" : "later than 3 seconds",
                    "ran until the view was fully read (15 seconds or more)": s.last - s.first >= 15_000,
                    "there was a lock wait": s.lockWait,
                }))
            },
        }
    }

    const out: Record<string, unknown> = {}
    try {
        // ---- Setup for the version mismatch case: while the version matches, create a city-v layer, pause the queue and enqueue a rebuild (stop tile-server with the queue paused, break the version, then start it again) ----
        writeServers({ "city-a": SITES.a, "city-b": SITES.b, "city-v": SITES.v })
        await start(t1)
        const prepared = {
            "layer of city-v": await create(t1, "city-v", "golden-tcj-v"),
            "layer of city-b (for the export)": await create(t1, "city-b", "golden-tcj-b"),
        }
        await buildQueue.pause()
        const queuedV = await call(t1, "POST", "/v1/city-v/layers/golden-tcj-v/refresh", { mode: "async" })
        await stop(t1)
        const latest = await withDbAdmin(SITES.v.database, async c => (await c.query(
            `DELETE FROM ${SCHEMA}.db_versions WHERE ctid = (SELECT ctid FROM ${SCHEMA}.db_versions ORDER BY major DESC, minor DESC, patch DESC LIMIT 1) RETURNING row_to_json(db_versions.*) AS r`)).rows[0].r)
        await buildQueue.resume()
        t1.out = ""
        await start(t1)

        // ---- Version mismatch: jobs of a tenant with a mismatched version fail with db_version_mismatch. After the version is restored, queue retry runs them ----
        let failedV: { reason: string | null }[] = []
        for (let i = 0; i < 80 && failedV.length === 0; i++) {
            failedV = (await buildQueue.getFailed()).filter(j => (j.data as any).tenant_id === "city-v")
                .map(j => ({ reason: /"reason":"([a-z_]+)"/.exec(j.failedReason ?? "")?.[1] ?? j.failedReason ?? null }))
            if (failedV.length === 0) { await sleep(250) }
        }
        const statusDetail = await fetch(`${baseOf(t1)}/status`, { headers: { Authorization: `Bearer ${KEY}` } }).then(r => r.json() as Promise<any>)
        const whileMismatch = {
            "preparation": { ...prepared, "queue a rebuild of city-v (the queue is paused)": queuedV },
            "request to city-v": await call(t1, "GET", "/v1/city-v/layers?ids=golden-tcj-v"),
            "request to another tenant": await call(t1, "GET", "/v1/city-a/layers"),
            "failed job": failedV,
            "jobs.failed_for_version of /status": statusDetail?.process?.jobs?.failed_for_version ?? statusDetail?.jobs?.failed_for_version ?? null,
            "generations (the rebuild has not run)": await generations(SITES.v, "golden-tcj-v"),
        }
        await withDbAdmin(SITES.v.database, c => c.query(
            `INSERT INTO ${SCHEMA}.db_versions SELECT * FROM pg_catalog.json_populate_record(NULL::${SCHEMA}.db_versions, $1)`, [latest]))
        // The version is rechecked every 10 seconds (startTenant WaitDbVersionOk). Once it matches, the startup work runs.
        for (let i = 0; i < 100 && !linesOf(t1.out, "[DB_VERSION]").some(l => l.includes('"city-v": DB version matches')); i++) { await sleep(250) }
        const retried = await cli(["queue", "retry", "layer-build", "--tenant", "city-v", "--yes"])
        out["01 jobs of a tenant whose version does not match"] = {
            "while the version does not match": whileMismatch,
            "after the version is restored": {
                "[DB_VERSION]": linesOf(t1.out, "[DB_VERSION]").filter(l => l.includes("city-v")).map(l => l.replace(/\(system .*?\)/, "(<versions>)")),
                "queue retry": { code: retried.code, "retried 1 jobs": retried.out.includes("retried 1 jobs") },
                "generation that ran": await waitGeneration(SITES.v, "golden-tcj-v", 2),
                "generations": await generations(SITES.v, "golden-tcj-v"),
            },
        }

        // ---- Periodic task: repeatable jobs are per tenant ----
        const periodicAtStart = await periodicJobs()

        // ---- A malformed schedule is not run (city-c is not added even though it was written to servers.yaml) ----
        writeServers({ "city-a": SITES.a, "city-b": SITES.b, "city-v": SITES.v, "city-c": SITES.c })
        const now = () => new Date().toISOString()
        const malformed: Record<string, Record<string, unknown>> = {
            "timeout_sec is a string": { id: "golden-tcj-malformed-1", kind: "reload", at: now(), requested_at: now(), timeout_sec: "600", force: false, tasks: [t1.id] },
            "at is unreadable": { id: "golden-tcj-malformed-2", kind: "reload", at: "not-a-date", requested_at: now(), timeout_sec: 600, force: false, tasks: [t1.id] },
            "force is not a boolean": { id: "golden-tcj-malformed-3", kind: "reload", at: now(), requested_at: now(), timeout_sec: 600, force: "yes", tasks: [t1.id] },
            "servers_sha256 has the wrong format": { id: "golden-tcj-malformed-4", kind: "reload", at: now(), requested_at: now(), timeout_sec: 600, force: false, tasks: [t1.id], servers_sha256: "xyz" },
        }
        for (const req of Object.values(malformed)) {
            await redis.set("tile-control:request:reload", JSON.stringify(req))
            await redis.publish("tile-control", JSON.stringify({ type: "request", id: req.id }))
            await sleep(1500)
        }
        await redis.del("tile-control:request:reload")
        out["02 a malformed reservation"] = {
            "[CONTROL]": linesOf(t1.out, "[CONTROL]"),
            "no result is stored": await resultOf(t1),
            "city-c is not added": (await call(t1, "GET", "/v1/city-c/layers")).status,
        }

        // ---- If servers.yaml is rewritten after the CLI check, the result is check_failed (nothing changes) ----
        const at = new Date(Date.now() + 15_000)
        const scheduled = await cli(["reload", "--at", at.toISOString()])
        const cliBeforeAt = Date.now() < at.getTime()
        writeServers({ "city-a": SITES.a, "city-b": SITES.b, "city-v": SITES.v, "city-c": SITES.c, "city-c2": SITES.c })
        let r20: any = null
        for (let i = 0; i < 160; i++) {
            r20 = await resultOf(t1)
            if (r20?.kind === "reload" && Date.now() > at.getTime()) { break }
            await sleep(250)
        }
        out["03 servers.yaml is rewritten after the confirmation"] = {
            "reload --at": { code: scheduled.code, "scheduled": /scheduled: [0-9a-f]{8}/.test(scheduled.out), "the CLI finished before the scheduled time": cliBeforeAt },
            "task result": r20 ? { result: r20.result, detail: r20.detail ?? null } : null,
            "city-c is not added": (await call(t1, "GET", "/v1/city-c/layers")).status,
            "city-c2 is not added": (await call(t1, "GET", "/v1/city-c2/layers")).status,
        }

        // ---- Continued: jobs increase after the reload that adds a tenant and disappear after the one that removes it ----
        writeServers({ "city-a": SITES.a, "city-b": SITES.b, "city-v": SITES.v, "city-c": SITES.c })
        const added = await cli(["reload"])
        const periodicAfterAdd = await periodicJobs()
        writeServers({ "city-a": SITES.a, "city-b": SITES.b, "city-v": SITES.v })
        const removed = await cli(["reload"])
        out["04 repeatable jobs of the periodic task"] = {
            "at startup": periodicAtStart,
            "reload that adds city-c": { code: added.code, results: resultLines(added.out), "after adding": periodicAfterAdd },
            "reload that removes city-c": { code: removed.code, results: resultLines(removed.out), "after removing": await periodicJobs() },
        }

        // ---- Connection change: while waiting for a long job of the tenant whose connection changes (city-a), jobs of another tenant (city-b) still run (only task t1) ----
        const slowA = await create(t1, "city-a", "golden-tcj-a-slow", { sql: SLOW_SQL, mode: "async" })
        const activeA = await activeBuild()
        writeServers({ "city-a": SITES.c, "city-b": SITES.b, "city-v": SITES.v })
        let reloadDone = false
        const reloading = cli(["reload", "--timeout", "120"]).then(r => { reloadDone = true; return r })
        let drainingSeen = false
        for (let i = 0; i < 80 && !drainingSeen; i++) {
            drainingSeen = await controlState(t1) === "draining"
            if (!drainingSeen) { await sleep(250) }
        }
        const exportB = await call(t1, "POST", "/v1/city-b/layers/golden-tcj-b/export/pmtiles", { min_zoom: 10, max_zoom: 10, mode: "async" })
        let exportStatus = "(timeout)"
        for (let i = 0; i < 120; i++) {
            const row = await withDbAdmin(SITES.b.database, async c => (await c.query(`SELECT status FROM ${SCHEMA}.pmtiles_exports ORDER BY id DESC LIMIT 1`)).rows[0])
            if (row && row.status !== "building") { exportStatus = row.status; break }
            await sleep(250)
        }
        const exportDuringDrain = !reloadDone && await controlState(t1) === "draining"
        const reloaded = await reloading
        out["05 while a tenant that changes its connection drains"] = {
            "slow rebuild of city-a": { create: slowA, "was running": activeA?.data?.tenant_id === "city-a" },
            "entered draining": drainingSeen,
            "PMTiles export of city-b": { status: exportB.status, "result": exportStatus, "finished while draining": exportDuringDrain },
            "reload": { code: reloaded.code, results: resultLines(reloaded.out) },
            "the slow rebuild of city-a finished on the previous DB": await generations(SITES.a, "golden-tcj-a-slow"),
        }

        // ---- SIGTERM: the task that requeued the job stops its statement. Another task picks it up and runs it to the end once (tasks t1 and t2).
        // A layer without pg_role (the rebuild CTAS runs on the tile-server connection, one GetClient connection) and a layer with pg_role (runs in the render user pool) ----
        await start(t2)
        const tasks = [t1, t2]
        const sigterm = async (layerId: string, extra: Record<string, unknown>) => {
            const created = await create(t1, "city-b", layerId, { sql: SLOW_SQL, mode: "async", ...extra })
            const job = await activeBuild()
            const holder = tasks.find(t => t.id === job?.processedBy)
            // Stop after the slow view starts being read.
            await sleep(2000)
            const watch = await watchSlow(SITES.b.database)
            await sleep(500)
            const t0 = Date.now()
            holder?.child?.kill("SIGTERM")
            const exit = holder ? await exitOf(holder) : null
            const built = await waitGeneration(SITES.b, layerId, 1)
            const result = {
                create: created,
                "the task that was running was identified": !!holder,
                "exit code": exit,
                "[SHUTDOWN] and [CONTROL]": holder ? [...linesOf(holder.out, "[SHUTDOWN]"), ...cancelledOf(holder.out, extra.pg_role ? 2 : 1)] : null,
                "connection that ran the statement": await watch.finish(t0),
                "another task finished it": built,
                "generations": await generations(SITES.b, layerId),
            }
            if (holder) {
                holder.out = ""
                await start(holder)
            }
            return result
        }
        out["06 task that returned its job on SIGTERM"] = {
            "without pg_role (GetClient connection)": await sigterm("golden-tcj-b-slow-meta", {}),
            "with pg_role (render user pool)": await sigterm("golden-tcj-b-slow", { pg_role: READER }),
        }

        // ---- restart --force behaves the same. Restart only the task that is running the job, and after it finishes start the other one (it started after the schedule, so it is not restarted) ----
        const refreshB = await call(t1, "POST", "/v1/city-b/layers/golden-tcj-b-slow/refresh", { mode: "async" })
        const job2 = await activeBuild()
        const holder2 = tasks.find(t => t.id === job2?.processedBy)
        const other2 = tasks.find(t => t !== holder2)!
        await stop(other2)
        other2.out = ""
        await sleep(1500)
        const watch2 = await watchSlow(SITES.b.database)
        await sleep(500)
        const t0 = Date.now()
        const restarting = cli(["restart", "--force"])
        const exit2 = holder2 ? await exitOf(holder2, 60_000) : null
        await start(other2)
        const built2 = await waitGeneration(SITES.b, "golden-tcj-b-slow", 2)
        const restarted = await restarting
        const r5 = holder2 ? await resultOf(holder2) : null
        out["07 task that returned its job on restart --force"] = {
            refresh: refreshB,
            "the task that was running was identified": !!holder2,
            "exit code": exit2,
            "restart": { code: restarted.code, results: resultLines(restarted.out).map(l => l.replace(/golden-tcj-[12]/, "<running task>")) },
            "task result": r5 ? { result: r5.result, released_jobs: r5.released_jobs ?? null } : null,
            "[CONTROL]": holder2 ? cancelledOf(holder2.out, 2) : null,
            "connection that ran the statement": await watch2.finish(t0),
            "the restarted task finished it": built2,
            "generations": await generations(SITES.b, "golden-tcj-b-slow"),
            "the restart lock was released": await redis.exists("tile-control:restart-lock") === 0,
        }
    } finally {
        await stop(t1)
        await stop(t2)
        await buildQueue.close()
        await periodicQueue.close()
    }

    const secrets = [...Object.values(SITES).map(s => s.password), RENDER_PASSWORD, KEY]
    const allText = taskOutput + cliOutput
    out["08 passwords and keys do not appear"] = secrets.filter(v => allText.includes(v))
    if (process.env.GOLDEN_TCJ_LOG) { console.log(taskOutput, cliOutput) }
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
