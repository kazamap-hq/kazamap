// Golden test for tile-server status (status endpoints, and the status and queue commands of the admin CLI).
// Starts the real tile-server (tile-server/src/app.ts) as a child process with Redis (GOLDEN_TILE_REDIS_URL; default redis://localhost:6381/13; same as tile_races.ts; FLUSHDB at the start and end)
// and calls the tile-server HTTP API and CLI (tile-server/src/cli.ts) directly. The check interval is 1 second (TILE_SERVER_STATUS_INTERVAL_SEC).
//
// Fixtures (names start with golden_ts_; removed before and after)
// - default (db.yaml): schema golden_ts_tile in the golden DB.
// - Tenants city-a and city-b (servers.yaml, auth: key, each with an api_key): schema golden_ts_tile in DBs golden_ts_a and golden_ts_b.
// - Tenant city-c (auth: none): schema golden_ts_c in the golden DB (the same DB as default, a different schema).
//
// What it checks
// - /healthz returns 200 without a key and only the overall status. Details (?detail=1, /status) show everything with the admin key or the monitoring token, and only the tenant's own part with a tenant key.
// - The tenant endpoint (/v1/:tenant/status) shows only that tenant. Another tenant's key gets nothing; a tenant with auth: none shows without a key.
// - Details do not show the connection's user, password or DB name.
// - When city-a's DB is stopped, /healthz stays 200, the details are degraded, and only city-a is db_unreachable. After it comes back it is ok. [STATUS] is logged only when it changes.
// - CLI status (an immediate check plus the result each task put in Redis), and queue list / retry / clean (used by failing jobs of an unknown tenant).
// - queue clean --active: after stopping tile-server, a job made active by an own Worker (holding the lock) can be removed.
//
//   cd api && npx tsx test/golden/tile_status.ts

import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Queue, Worker } from "bullmq"
import { Redis } from "ioredis"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_status.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_TILE_REDIS_URL ?? "redis://localhost:6381/13")
const REDIS_CONN = { host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }

const P = "golden_ts_"
const KEY = "golden-tile-key-ts-admin"
const TOKEN = "golden-tile-status-token-ts"
const KEY_A = "golden-tile-key-ts-city-a"
const KEY_B = "golden-tile-key-ts-city-b"
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432) }
const DEFAULT_DB = decodeURIComponent(su.pathname.slice(1))

/** The DB, schema and role of default and of each tenant. */
const SITES = {
    default: { database: DEFAULT_DB, schema: `${P}tile`, owner: `${P}owner`, app: `${P}app`, password: "golden-ts-pass-default-1" },
    a: { database: `${P}a`, schema: `${P}tile`, owner: `${P}a_owner`, app: `${P}a_app`, password: "golden-ts-pass-a-2" },
    b: { database: `${P}b`, schema: `${P}tile`, owner: `${P}b_owner`, app: `${P}b_app`, password: "golden-ts-pass-b-3" },
    c: { database: DEFAULT_DB, schema: `${P}c`, owner: `${P}c_owner`, app: `${P}c_app`, password: "golden-ts-pass-c-4" },
} as const
type Site = typeof SITES[keyof typeof SITES]
const dbOf = (s: Site) =>
    ({ ...conn, database: s.database, user: s.app, password: s.password, system_schema: s.schema, system_prefix: "", system_role: s.owner })

const SERVERS = {
    "city-a": { db: dbOf(SITES.a), api_key_sha256: sha256(KEY_A) },
    "city-b": { db: dbOf(SITES.b), api_key_sha256: sha256(KEY_B) },
    "city-c": { db: dbOf(SITES.c), auth: "none" },
}

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-ts-"))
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
const plainOf = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "")

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const redis = new Redis(REDIS_CONN)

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
    for (const s of [SITES.a, SITES.b]) {
        await admin.query(`ALTER DATABASE ${pg.escapeIdentifier(s.database)} ALLOW_CONNECTIONS true`).catch(() => undefined)
        await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(s.database)} WITH (FORCE)`)
    }
    for (const s of [SITES.default, SITES.c]) {
        for (const schema of [s.schema, `${s.schema}_cache`]) { await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`) }
    }
    for (const s of Object.values(SITES)) {
        for (const role of [s.app, s.owner]) {
            if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
                await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
                await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
            }
        }
    }
}

/** Creates the tile-server schema in the DB (migration CLI; same shape as tile_tenant_isolation.ts). */
const prepareSite = async (s: Site, label: string) => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await withSiteAdmin(s, async c => {
        await c.query("CREATE EXTENSION IF NOT EXISTS postgis")
        await c.query("BEGIN")
        const prepared = await PrepareOwnerRole(c, { role: s.owner, schema: s.schema, user: s.app, createUserPassword: s.password })
        await c.query(prepared.ok ? "COMMIT" : "ROLLBACK")
        if (!prepared.ok) { throw new Error(`PrepareOwnerRole ${label}: ${prepared.reason}`) }
    })
    const dir = path.join(tmp, `migrate-${label}`)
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
    if (r !== 0) { throw new Error(`tile migrate ${label} exited ${r}`) }
}

let allOutput = ""

/** Runs the admin CLI as a child process (stdin is not a TTY). */
const cli = (args: string[]) => new Promise<{ code: number | null, out: string }>(resolve => {
    let out = ""
    const child = spawn("npx", ["tsx", "src/cli.ts", ...args], {
        cwd: TILE_DIR,
        env: { ...process.env, CONFIG_DIR: configDir, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", c => { out += c })
    child.stderr.on("data", c => { out += c })
    child.on("exit", code => {
        allOutput += out
        resolve({ code, out: plainOf(out) })
    })
})
/** The JSON in the output (skips preamble lines such as dotenv's). */
const jsonOf = (out: string) => JSON.parse(out.slice(out.indexOf("\n{") + 1))

const run = async () => {
    await cleanup()
    await redis.flushdb()
    for (const s of [SITES.a, SITES.b]) { await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(s.database)}`) }
    for (const [label, s] of Object.entries(SITES)) { await prepareSite(s, label) }
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(dbOf(SITES.default)))
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump(SERVERS))
    writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump(REDIS_CONN))

    const port = await freePort()
    // Go through tsx directly: with npx, SIGTERM may not reach tile-server (same as tile_render_user.ts).
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: path.join(tmp, "cache"), PMTILES_DIR: path.join(tmp, "pmtiles"), TILE_PORT: String(port),
            TILE_SERVER_API_KEY: KEY, TILE_SERVER_STATUS_TOKEN: TOKEN, TILE_SERVER_AUTH: "", TILE_SERVER_STATUS_INTERVAL_SEC: "1", TILE_PREFETCH_ENABLED: "false",
            DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", c => { allOutput += c })
    child.stderr.on("data", c => { allOutput += c })
    const base = `http://127.0.0.1:${port}`

    const get = async (urlPath: string, key?: string): Promise<{ status: number, json: any }> => {
        const res = await fetch(`${base}${urlPath}`, { headers: key ? { Authorization: `Bearer ${key}` } : {} })
        const text = await res.text()
        let json: any = null
        try { json = JSON.parse(text) } catch { /* a 401 has no body */ }
        return { status: res.status, json }
    }
    /** Waits until the status of /healthz becomes the given one (check interval 1 second). */
    const waitStatus = async (want: string) => {
        for (let i = 0; i < 60; i++) {
            const r = await get("/healthz").catch(() => null)
            if (r?.json?.status === want) { return r }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${allOutput}`) }
            await sleep(500)
        }
        return get("/healthz")
    }
    /** The shape of the details (counts, times and ids vary, so only shape and state). */
    const shapeOf = (r: any) => ({
        status: r.status,
        keys: Object.keys(r).sort(),
        process: r.process ? { keys: Object.keys(r.process).sort(), mode: r.process.mode, api_versions: r.process.api_versions } : null,
        redis: r.redis ? { ok: r.redis.ok } : null,
        tenants: Object.fromEntries(Object.entries(r.tenants ?? {}).map(([name, t]: [string, any]) => [name, {
            ok: t.ok, state: t.state, auth: t.auth, db_ok: t.db?.ok ?? null, db_error: t.db?.error ? "(code)" : undefined, version: t.version?.status ?? null,
            main_pool: t.pools?.main ? Object.keys(t.pools.main).sort() : null, in_flight: typeof t.in_flight, jobs: t.jobs ? Object.keys(t.jobs).sort() : null,
        }])),
        queues: r.queues ? Object.fromEntries(Object.entries(r.queues).map(([n, q]: [string, any]) => [n, Object.keys(q).sort().join(",")])) : null,
        problems: (r.problems ?? []).map((p: string) => p.replace(/\(([0-9A-Z]{5}|57P01|ECONNREFUSED|TIMEOUT)\)/, "(<code>)")),
    })
    const _sameKeys = (a: any, b: any) => JSON.stringify(Object.keys(a ?? {}).sort()) === JSON.stringify(Object.keys(b ?? {}).sort())
    const secrets = Object.values(SITES).flatMap(s => [s.password, s.app, s.owner]).concat([SITES.a.database, SITES.b.database, KEY, TOKEN, KEY_A, KEY_B])
    const leaked = (r: { json: any }) => secrets.filter(v => JSON.stringify(r.json ?? "").includes(v))

    const out: Record<string, unknown> = {}
    try {
        const first = await waitStatus("ok")

        out["01 /healthz (no key)"] = { status: first.status, json: first.json }
        out["02 detail visibility (HTTP status)"] = {
            "/healthz?detail=1, no key": (await get("/healthz?detail=1")).status,
            "/healthz?detail=1with city-a key": (await get("/healthz?detail=1", KEY_A)).status,
            "/healthz?detail=1with monitoring token": (await get("/healthz?detail=1", TOKEN)).status,
            "/healthz?detail=1with admin key": (await get("/healthz?detail=1", KEY)).status,
            "/status, no key": (await get("/status")).status,
            "/statuswith wrong key": (await get("/status", "wrong-key")).status,
            "/statuswith admin key": (await get("/status", KEY)).status,
        }
        const detail = await get("/status", TOKEN)
        out["03 detail shape (monitoring token)"] = shapeOf(detail.json)
        // With a tenant key, the top-level details also show only that tenant's part.
        const topA = await get("/healthz?detail=1", KEY_A)
        const topB = await get("/status", KEY_B)
        out["03b top-level detail with a tenant key"] = {
            "city-a key (/healthz?detail=1)": { status: topA.status, keys: Object.keys(topA.json ?? {}).sort(), tenant: topA.json?.tenant?.state ?? null, auth: topA.json?.tenant?.auth ?? null },
            "city-b key (/status)": { status: topB.status, auth: topB.json?.tenant?.auth ?? null, "same shape as the tenant endpoint": _sameKeys(topB.json, (await get("/v1/city-b/status", KEY_B)).json) },
            "not exposed": leaked(topA),
        }
        out["04 detail has no destination user, password, DB name or key"] = leaked(detail)

        const tenantView = await get("/v1/city-a/status", KEY_A)
        out["05 tenant endpoint"] = {
            "city-a no key": (await get("/v1/city-a/status")).status,
            "city-a own key": tenantView.status,
            "city-a with city-b key": (await get("/v1/city-a/status", KEY_B)).status,
            "city-a with admin key": (await get("/v1/city-a/status", KEY)).status,
            "city-a with monitoring token": (await get("/v1/city-a/status", TOKEN)).status,
            "city-b with city-a key": (await get("/v1/city-b/status", KEY_A)).status,
            "city-c (auth: none) no key": (await get("/v1/city-c/status")).status,
            "unknown tenant": (await get("/v1/nope/status", KEY)).status,
            "city-a content keys": Object.keys(tenantView.json).sort(),
            "city-a tenant": { state: tenantView.json.tenant?.state, auth: tenantView.json.tenant?.auth, process: Object.keys(tenantView.json.process ?? {}).sort() },
            "not exposed in city-a content": leaked(tenantView),
        }

        // Stop city-a's DB: /healthz stays 200 and the details are degraded.
        await admin.query(`ALTER DATABASE ${pg.escapeIdentifier(SITES.a.database)} ALLOW_CONNECTIONS false`)
        await admin.query("SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1", [SITES.a.database])
        try {
            const degraded = await waitStatus("degraded")
            out["06 stop city-a's DB"] = {
                "/healthz": { status: degraded.status, json: degraded.json },
                "detail": shapeOf((await get("/status", KEY)).json),
                "city-a endpoint (own key)": await get("/v1/city-a/status", KEY_A).then(r => ({ status: r.status, state: r.json?.tenant?.state })),
                "city-b endpoint (own key)": await get("/v1/city-b/status", KEY_B).then(r => ({ status: r.status, state: r.json?.tenant?.state })),
            }
            const cliDegraded = await cli(["status"])
            out["07 CLI status (while stopped)"] = {
                code: cliDegraded.code,
                "overall": cliDegraded.out.split("\n").find(l => l.startsWith("overall")),
                "city-a row": cliDegraded.out.split("\n").find(l => l.includes("city-a ("))?.replace(/\([0-9A-Z]{5}\)|\(57P01\)/, "(<code>)"),
            }
        } finally {
            await admin.query(`ALTER DATABASE ${pg.escapeIdentifier(SITES.a.database)} ALLOW_CONNECTIONS true`)
        }
        const recovered = await waitStatus("ok")
        out["08 ok after restoring"] = { status: recovered.status, json: recovered.json }

        // CLI status: an immediate check and the result each task put in Redis.
        const cliStatus = await cli(["status", "--json"])
        const cliJson = jsonOf(cliStatus.out)
        out["09 CLI status --json"] = {
            code: cliStatus.code,
            ...shapeOf(cliJson),
            tasks: cliJson.tasks?.map((t: any) => ({ keys: Object.keys(t).sort(), mode: t.mode, status: t.status, tenants: Object.keys(t.tenants).sort() })),
            "not exposed": leaked({ json: cliJson }),
        }

        // queue: a job of an unknown tenant (not in servers.yaml) fails with unknown_tenant (runJob in app.ts).
        const seedQueue = new Queue("tile-seed", { connection: REDIS_CONN })
        try {
            const failedCount = async () => (await seedQueue.getJobCounts("failed")).failed ?? 0
            const waitFailed = async (n: number) => {
                for (let i = 0; i < 40 && await failedCount() < n; i++) { await sleep(250) }
                return failedCount()
            }
            await seedQueue.add("tile-seed", { tenant_id: "ghost", seed_id: "1", layer_id: "x" }, { jobId: "golden-ts-ghost" })
            await waitFailed(1)
            const listAll = await cli(["queue", "list"])
            const listSeed = await cli(["queue", "list", "tile-seed", "--tenant", "ghost"])
            const retryNoYes = await cli(["queue", "retry", "tile-seed", "--tenant", "ghost"])
            const retried = await cli(["queue", "retry", "tile-seed", "--tenant", "ghost", "--yes"])
            const failedAfterRetry = await waitFailed(1)
            const retryOther = await cli(["queue", "retry", "tile-seed", "--tenant", "city-a", "--yes"])
            const cleaned = await cli(["queue", "clean", "tile-seed", "--failed", "--tenant", "ghost", "--yes"])
            out["10 CLI queue"] = {
                "list (counts)": { code: listAll.code, queues: listAll.out.split("\n").map(l => l.split(/\s+/)[0]).filter(w => w && w !== "queue"), "failure columns": listAll.out.split("\n").find(l => l.startsWith("tile-seed"))?.split(/\s+/).slice(1, 8) },
                "list tile-seed --tenant ghost": { code: listSeed.code, lines: listSeed.out.split("\n").filter(l => l.startsWith("golden-ts-ghost")).map(l => ({ state: l.split(/\s+/)[1], tenant: l.split(/\s+/)[2], unknown_tenant: l.includes("unknown_tenant") })) },
                "retry (without --yes, not a TTY)": { code: retryNoYes.code, "hints --yes": retryNoYes.out.includes("--yes") },
                "retry --yes": { code: retried.code, audit: retried.out.includes("[CLI_AUDIT]"), "rerun, fails again": failedAfterRetry },
                "retry for another tenant": { code: retryOther.code, "none": /does not belong|no failed job/.test(retryOther.out) },
                "clean --failed --yes": { code: cleaned.code, audit: cleaned.out.includes("[CLI_AUDIT]"), "failed count afterwards": await failedCount() },
                "clean (nothing specified to remove)": (await cli(["queue", "clean", "tile-seed"])).code,
                "clean periodic-tasks --waiting --yes (the next run of a periodic task is not removed)": await (async () => {
                    const periodic = new Queue("periodic-tasks", { connection: REDIS_CONN })
                    try {
                        const before = (await periodic.getJobCounts("delayed")).delayed
                        const r = await cli(["queue", "clean", "periodic-tasks", "--waiting", "--yes"])
                        return { code: r.code, "none": r.out.includes("no jobs to remove"), "delayed count unchanged": (await periodic.getJobCounts("delayed")).delayed === before && before > 0 }
                    } finally {
                        await periodic.close()
                    }
                })(),
                "list unknown queue": (await cli(["queue", "list", "nope"])).code,
            }
        } finally {
            await seedQueue.close()
        }

        // When it stops, the result this task put in Redis is removed.
        const exited = new Promise(resolve => child.once("exit", resolve))
        child.kill("SIGTERM")
        await exited
        const afterStop = await cli(["status", "--json"])
        out["11 CLI status after stopping tile-server"] = { code: afterStop.code, status: jsonOf(afterStop.out).status, tasks: jsonOf(afterStop.out).tasks?.length ?? null }

        // queue clean --active: while tile-server is stopped, make a job active with an own Worker (no autorun), so that it holds the lock.
        const activeQueue = new Queue("tile-seed", { connection: REDIS_CONN })
        const holder = new Worker("tile-seed", null, { connection: REDIS_CONN, autorun: false, lockDuration: 600_000 })
        try {
            await activeQueue.add("tile-seed", { tenant_id: "ghost", seed_id: "2", layer_id: "x" }, { jobId: "golden-ts-active" })
            const taken = await holder.getNextJob("golden-ts-token")
            const lockKey = activeQueue.toKey("golden-ts-active:lock")
            const holding = taken?.id === "golden-ts-active" && await redis.exists(lockKey) === 1
            const cleanWaiting = await cli(["queue", "clean", "tile-seed", "--all", "--tenant", "ghost", "--yes"])
            const stateAfterAll = await activeQueue.getJobState("golden-ts-active")
            const cleanActive = await cli(["queue", "clean", "tile-seed", "--active", "--tenant", "ghost", "--yes"])
            out["14 CLI queue clean --active"] = {
                "made active (holds a lock)": holding,
                "not removed by --all": { code: cleanWaiting.code, state: stateAfterAll },
                "--active --yes": {
                    code: cleanActive.code, audit: cleanActive.out.includes("[CLI_AUDIT]"), "hints that processing does not stop": cleanActive.out.includes("does not stop"),
                    "no job": await activeQueue.getJob("golden-ts-active") === undefined, "no lock": await redis.exists(lockKey) === 0,
                },
            }
        } finally {
            await holder.close()
            await activeQueue.close()
        }

        const plain = plainOf(allOutput)
        // Depending on how the DB was stopped, the reason code can change from 57P01 (terminated) to 55000 (not accepting). Mask the code and merge the following identical lines.
        const statusLines = plain.split("\n").filter(l => l.includes("[STATUS]")).map(l => l.slice(l.indexOf("[STATUS]")).replace(/\(([0-9A-Z]{5}|57P01|ECONNREFUSED|TIMEOUT)\)/, "(<code>)"))
        out["12 [STATUS] log (only when changed)"] = statusLines.filter((l, i) => l !== statusLines[i - 1])
        out["13 no password or key printed"] = [...Object.values(SITES).map(s => s.password), KEY, TOKEN, KEY_A, KEY_B].filter(v => allOutput.includes(v))
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }
    if (process.env.GOLDEN_TS_LOG) { console.log(allOutput) }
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
