// Reproduction test for tile-server "tile clogging". A hand-run script, not golden.
// Starts the real tile-server (tile-server/src/app.ts) as a child process with two tenants in servers.yaml and applies the following load for a few minutes.
// - Abort storm: many concurrent requests, each aborted after 0-300 ms (imitates MapLibre pan and zoom). Both tenants.
// - Concurrent misses on the same tile: every 2 s, 30 concurrent requests for one not-yet-built tile (both tenants).
// - Slow tenant: only the slow DB makes each tile SQL wait SLOW_SEC seconds (pg_sleep; fills the pool). Non-aborted requests keep flowing too.
// - Fast watcher: non-aborted requests keep going to the fast tenant, measuring response status and time (compared before and during the load).
// Every 5 s it records the /status detail (pool, tiles being built), the tile-server process's file descriptors, Redis connections and PG connections,
// and after the load stops checks that everything recovers (0 waiting, 0 in flight, counts about the same as before the load).
//
// Created resources (names start with kz_clog_; removed before and after): DBs kz_clog_fast and kz_clog_slow, each with schema kz_clog_tile and data kz_clog_data.
// Redis is GOLDEN_TILE_REDIS_URL with the DB changed to 12 (13 is tile_races, 14 is dev's second stack, 15 is golden). FLUSHDB at the start and the end.
// Takes the golden lock (common.ts) so roles and Redis do not collide with other golden runs.
//
//   cd api && npx tsx test/bench/tile_clog.ts
//   Tunable with CLOG_DURATION_SEC=180 CLOG_SLOW_SEC=1 CLOG_POOL_MAX=5 CLOG_PREFETCH=true CLOG_DRAIN_LIMIT_SEC=300 (defaults are these values). The result JSON goes to CLOG_OUT (default: a temp directory).

import { execFile, execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Redis } from "ioredis"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL } from "../golden/common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TILE_DIR = path.resolve(HERE, "../../../tile-server")
const REDIS_URL = new URL(process.env.GOLDEN_TILE_REDIS_URL ?? "redis://localhost:6381/13")
const REDIS_CONN = { host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: 12 }

const DURATION_SEC = Number(process.env.CLOG_DURATION_SEC ?? 180)
const SLOW_SEC = Number(process.env.CLOG_SLOW_SEC ?? 1)
const POOL_MAX = Number(process.env.CLOG_POOL_MAX ?? 5)
const PREFETCH = process.env.CLOG_PREFETCH ?? "true"
const BASELINE_SEC = 20
const DRAIN_LIMIT_SEC = Number(process.env.CLOG_DRAIN_LIMIT_SEC ?? 300)
/** Time limit for non-aborted requests (before fetch's default of 300 s; a timeout is counted as timeout). */
const PATIENT_MS = 120_000
const SAMPLE_MS = 5000

const P = "kz_clog_"
const KEY = "kz-clog-admin-key"
const SCHEMA = `${P}tile`
const DATA = `${P}data`

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432) }

const SITES = {
    fast: { database: `${P}fast`, owner: `${P}fast_owner`, app: `${P}fast_app`, password: "kz-clog-pass-fast-1" },
    slow: { database: `${P}slow`, owner: `${P}slow_owner`, app: `${P}slow_app`, password: "kz-clog-pass-slow-2" },
} as const
type SiteName = keyof typeof SITES
type Site = typeof SITES[SiteName]
const dbOf = (s: Site) => ({
    ...conn, database: s.database, user: s.app, password: s.password, system_schema: SCHEMA, system_prefix: "", system_role: s.owner,
    pool_options: { max_connection: POOL_MAX },
})
const SERVERS = { fast: { db: dbOf(SITES.fast), auth: "none" }, slow: { db: dbOf(SITES.slow), auth: "none" } }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-clog-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)
const OUT = process.env.CLOG_OUT ?? path.join(tmp, "result.json")

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const now = () => Date.now()

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const redis = new Redis(REDIS_CONN)

const siteUrl = (s: Site) => {
    const url = new URL(SUPERUSER_URL)
    url.pathname = `/${s.database}`
    return url.toString()
}
const withSiteAdmin = async <T>(s: Site, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: siteUrl(s) })
    await c.connect()
    try { return await fn(c) } finally { await c.end() }
}

const cleanup = async () => {
    for (const s of Object.values(SITES)) {
        await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(s.database)} WITH (FORCE)`)
        for (const role of [s.app, s.owner]) {
            if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
                await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
                await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
            }
        }
    }
}

/** Creates the tile-server schema (upgrade CLI) and the data (20,000 points; a function that waits on each call) in the DB. Same shape as tile_status.ts. */
const prepareSite = async (s: Site, label: string) => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await withSiteAdmin(s, async c => {
        await c.query("CREATE EXTENSION IF NOT EXISTS postgis")
        await c.query("BEGIN")
        const prepared = await PrepareOwnerRole(c, { role: s.owner, schema: SCHEMA, user: s.app, createUserPassword: s.password })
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
    await withSiteAdmin(s, c => c.query(`
        CREATE SCHEMA ${DATA};
        CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
        INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + random(), 35 + random()), 4326) FROM generate_series(1, 20000) g;
        CREATE INDEX ON ${DATA}.pts USING gist (geom);
        ANALYZE ${DATA}.pts;
        CREATE FUNCTION ${DATA}.slow(s float8) RETURNS boolean LANGUAGE sql VOLATILE AS $$ SELECT true FROM pg_catalog.pg_sleep(s) $$;
        GRANT USAGE ON SCHEMA ${DATA} TO ${s.app};
        GRANT SELECT ON ${DATA}.pts TO ${s.app};
        GRANT EXECUTE ON FUNCTION ${DATA}.slow(float8) TO ${s.app};
        GRANT USAGE, CREATE ON SCHEMA ${pg.escapeIdentifier(`${SCHEMA}_cache`)} TO ${s.app};
    `))
}

// slow waits only once per SQL (an uncorrelated scalar subquery = InitPlan)
const LAYER_SQL: Record<SiteName, string> = {
    fast: `SELECT id, geom FROM ${DATA}.pts`,
    slow: `SELECT id, geom FROM ${DATA}.pts WHERE (SELECT ${DATA}.slow(${SLOW_SEC}))`,
}

/** A tile at zoom z within the area containing the points (lon 139-140, lat 35-36); the location is random. */
const randomTile = (z: number) => {
    const lon = 139 + Math.random()
    const lat = 35 + Math.random()
    return {
        z,
        x: Math.floor((lon + 180) / 360 * 2 ** z),
        y: Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * 2 ** z),
    }
}

/** PIDs of child and grandchild processes (down to the node under npx and tsx). */
const descendants = (pid: number): number[] => {
    let kids: number[] = []
    try { kids = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number) } catch { /* no children */ }
    return [pid, ...kids.flatMap(descendants)]
}
/**
 * Number of lsof lines (header excluded). Called synchronously it would stall this test's event loop and in-flight requests got 408 from tile-server, so it is async with a timeout.
 * -n -P avoids name lookups. Returns null if it cannot be read.
 */
const lsofLines = (args: string[]) => new Promise<number | null>(resolve => {
    execFile("lsof", ["-n", "-P", ...args], { encoding: "utf8", timeout: 20_000 }, (e, out) => {
        // lsof exits with 1 when there are no entries
        if (e && !out) { resolve((e as any).killed ? null : 0); return }
        resolve(Math.max(0, out.split("\n").filter(Boolean).length - 1))
    })
})
const sumOf = async (xs: Promise<number | null>[]) => {
    const ns = await Promise.all(xs)
    return ns.some(n => n === null) ? -1 : ns.reduce<number>((a, n) => a + (n ?? 0), 0)
}
/** Number of open file descriptors of the process (sockets included) and of TCP ones. -1 if it cannot be read. */
const fdCount = (pids: number[]) => sumOf(pids.map(pid => lsofLines(["-p", String(pid)])))
const tcpCount = (pids: number[]) => sumOf(pids.map(pid => lsofLines(["-a", "-i", "TCP", "-p", String(pid)])))
/** Number of clients connected to Redis DB 12 (including this script's own one). */
const redisClients = async () => (await redis.client("LIST") as string).split("\n").filter(l => / db=12 /.test(` ${l} `)).length
/** PG connections per DB (tile-server's user only): all and active. */
const pgConns = async () => {
    const r = await admin.query<{ datname: string, total: number, active: number }>(
        `SELECT datname, count(*)::int AS total, count(*) FILTER (WHERE state = 'active')::int AS active
         FROM pg_catalog.pg_stat_activity WHERE usename = ANY($1) GROUP BY datname`,
        [[SITES.fast.app, SITES.slow.app]],
    )
    return Object.fromEntries(r.rows.map(row => [row.datname, { total: row.total, active: row.active }]))
}

const pct = (xs: number[], p: number) => {
    if (xs.length === 0) { return null }
    const s = [...xs].sort((a, b) => a - b)
    return s[Math.min(s.length - 1, Math.floor(s.length * p))]
}

const run = async () => {
    await cleanup()
    await redis.flushdb()
    for (const s of Object.values(SITES)) { await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(s.database)}`) }
    for (const [label, s] of Object.entries(SITES)) { await prepareSite(s, label) }
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump(SERVERS))
    writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump(REDIS_CONN))

    const port = await freePort()
    let serverLog = ""
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: path.join(tmp, "cache"), PMTILES_DIR: path.join(tmp, "pmtiles"), TILE_PORT: String(port),
            TILE_SERVER_API_KEY: KEY, TILE_SERVER_AUTH: "", TILE_SERVER_STATUS_INTERVAL_SEC: "5", TILE_PREFETCH_ENABLED: PREFETCH,
            DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", c => { serverLog += c })
    child.stderr.on("data", c => { serverLog += c })
    const base = `http://127.0.0.1:${port}`
    const statusOf = async () => {
        const res = await fetch(`${base}/status`, { headers: { Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(10_000) })
        return res.json() as Promise<any>
    }
    for (let i = 0; ; i++) {
        const st = await statusOf().catch(() => null)
        if (st?.status === "ok") { break }
        if (child.exitCode !== null || i > 120) { throw new Error(`tile-server did not become ok: ${serverLog.slice(-3000)}`) }
        await sleep(500)
    }
    for (const name of Object.keys(SITES) as SiteName[]) {
        const res = await fetch(`${base}/v1/${name}/layers`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ layer_id: "pts", sql: LAYER_SQL[name], geom_column: "geom", cache_mode: "direct", mode: "sync" }),
        })
        if (!res.ok) { throw new Error(`create layer ${name}: ${res.status} ${await res.text()}`) }
    }
    const pids = descendants(child.pid!)

    // ---------------------------------------------------------------- measurement
    type Sample = { t: number, phase: string, lag_ms: number, status_age: number | null, fds: number, tcp: number, redis: number, pg: Record<string, { total: number, active: number }>, tenants: Record<string, any>, queues: any }
    const samples: Sample[] = []
    let phase = "baseline"
    const t0 = now()
    // Delay of this script's own event loop (max drift of a 100 ms timer; reset at each record)
    let lagMax = 0
    let lagPrev = now()
    const lagTimer = setInterval(() => { const t = now(); lagMax = Math.max(lagMax, t - lagPrev - 100); lagPrev = t }, 100)
    const sampleOnce = async () => {
        const st = await statusOf().catch(() => null)
        const tenants = Object.fromEntries(Object.keys(SITES).map(n => {
            const t = st?.tenants?.[n]
            return [n, t ? { state: t.state, main: t.pools?.main, render: t.pools?.render, in_flight: t.in_flight } : null]
        }))
        const statusAge = st?.checked_at ? Math.round((now() - Date.parse(st.checked_at)) / 1000) : null
        const lag = lagMax
        lagMax = 0
        const s: Sample = { t: Math.round((now() - t0) / 1000), phase, lag_ms: lag, status_age: statusAge, fds: await fdCount(pids), tcp: await tcpCount(pids), redis: await redisClients(), pg: await pgConns(), tenants, queues: st?.queues ?? null }
        samples.push(s)
        const pool = (n: string) => {
            const m = s.tenants[n]?.main
            return m ? `${m.total}/${m.max} 空${m.idle} 待${m.waiting} 作${s.tenants[n].in_flight}` : "-"
        }
        console.info(`[CLOG] t=${s.t}s ${phase} lag=${s.lag_ms}ms age=${s.status_age}s fds=${s.fds} tcp=${s.tcp} redis=${s.redis} pg=${JSON.stringify(s.pg)} fast[${pool("fast")}] slow[${pool("slow")}]`)
    }
    let sampling = true
    const sampler = (async () => { while (sampling) { await sampleOnce(); await sleep(SAMPLE_MS) } })()

    type Hit = { t: number, phase: string, ms: number, status: number | string }
    const probe: Hit[] = []
    const counts: Record<string, Record<string, number>> = {}
    const count = (kind: string, status: number | string) => {
        counts[kind] ??= {}
        counts[kind][String(status)] = (counts[kind][String(status)] ?? 0) + 1
    }
    const tileUrl = (tenant: SiteName, t: { z: number, x: number, y: number }) => `${base}/v1/${tenant}/tiles/pts/${t.z}/${t.x}/${t.y}.pbf`
    const fetchTile = async (url: string, abortAfterMs = PATIENT_MS) => {
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(), abortAfterMs)
        const start = now()
        try {
            const res = await fetch(url, { signal: ac.signal })
            await res.arrayBuffer()
            return { status: res.status as number | string, ms: now() - start }
        } catch (e) {
            const status = ac.signal.aborted ? (abortAfterMs === PATIENT_MS ? "timeout" : "aborted") : `error:${(e as any)?.cause?.code ?? (e as Error).name}`
            return { status, ms: now() - start }
        } finally {
            clearTimeout(timer)
        }
    }

    let probing = true
    // Fast watcher: 4 non-aborted requests (half for an already built tile = cache, half for a new tile)
    const probes = Array.from({ length: 4 }, (_x, i) => (async () => {
        const known = randomTile(12)
        while (probing) {
            const url = tileUrl("fast", i % 2 === 0 ? known : randomTile(10 + Math.floor(Math.random() * 6)))
            const r = await fetchTile(url)
            probe.push({ t: now() - t0, phase, ...r })
            await sleep(100)
        }
    })())

    await sleep(BASELINE_SEC * 1000)

    // ---------------------------------------------------------------- load
    phase = "load"
    const loadEnd = now() + DURATION_SEC * 1000
    const loops: Promise<void>[] = []
    // Abort storm: 40 requests per tenant, aborted after 0-300 ms
    for (const tenant of Object.keys(SITES) as SiteName[]) {
        for (let i = 0; i < 40; i++) {
            loops.push((async () => {
                while (now() < loadEnd) {
                    const r = await fetchTile(tileUrl(tenant, randomTile(10 + Math.floor(Math.random() * 7))), Math.random() * 300)
                    count(`abort_storm:${tenant}`, r.status)
                }
            })())
        }
    }
    // 20 non-aborted requests to slow (keep the pool full)
    for (let i = 0; i < 20; i++) {
        loops.push((async () => {
            while (now() < loadEnd) {
                const r = await fetchTile(tileUrl("slow", randomTile(10 + Math.floor(Math.random() * 7))))
                count("steady:slow", r.status)
            }
        })())
    }
    // Concurrent misses on the same tile: every 2 s, 30 requests for a new tile (z 17 is a random location, so they rarely overlap)
    const burstStats: Record<SiteName, { bursts: number, mismatched: number, maxMs: number }> = { fast: { bursts: 0, mismatched: 0, maxMs: 0 }, slow: { bursts: 0, mismatched: 0, maxMs: 0 } }
    loops.push((async () => {
        while (now() < loadEnd) {
            await Promise.all((Object.keys(SITES) as SiteName[]).map(async tenant => {
                const url = tileUrl(tenant, randomTile(17))
                const rs = await Promise.all(Array.from({ length: 30 }, () => fetchTile(url)))
                for (const r of rs) { count(`burst:${tenant}`, r.status) }
                const b = burstStats[tenant]
                b.bursts++
                if (new Set(rs.map(r => r.status)).size > 1) { b.mismatched++ }
                b.maxMs = Math.max(b.maxMs, ...rs.map(r => r.ms))
            }))
            await sleep(2000)
        }
    })())
    await Promise.all(loops)

    // ---------------------------------------------------------------- wait for recovery
    phase = "drain"
    const drainStart = now()
    let drainedSec: number | null = null
    while (now() - drainStart < DRAIN_LIMIT_SEC * 1000) {
        const st = await statusOf().catch(() => null)
        // When the status is stale (checks have stopped), do not trust the pool counts; look at PG active instead
        const fresh = !!st?.checked_at && now() - Date.parse(st.checked_at) < 3 * SAMPLE_MS
        const pgActive = Object.values(await pgConns()).reduce((a, c) => a + c.active, 0)
        const quiet = !fresh ? pgActive === 0 : Object.keys(SITES).every(n => {
            const t = st?.tenants?.[n]
            return t && t.in_flight === 0 && (t.pools?.main?.waiting ?? 0) === 0 && (t.pools?.main?.total ?? 0) === (t.pools?.main?.idle ?? 0)
        })
        // The next run of a periodic task (a delayed job) is not counted as remaining
        const queued = Object.values(st?.queues ?? {}).some((q: any) => (q.waiting ?? 0) + (q.active ?? 0) + (q.prioritized ?? 0) > 0)
        if (quiet && !queued) { drainedSec = Math.round((now() - drainStart) / 1000); break }
        await sleep(1000)
    }
    // The connections left idle (pool idle_timeout) are not counted as recovery, so wait a little before taking the final value
    phase = "after"
    await sleep(15000)
    probing = false
    await Promise.all(probes)
    sampling = false
    await sampler
    await sampleOnce()
    clearInterval(lagTimer)

    const probeOf = (ph: string) => {
        const hs = probe.filter(h => h.phase === ph)
        const ms = hs.filter(h => h.status === 200 || h.status === 204).map(h => h.ms)
        return { n: hs.length, ok: ms.length, not_ok: hs.length - ms.length, statuses: [...new Set(hs.map(h => String(h.status)))], p50: pct(ms, 0.5), p95: pct(ms, 0.95), max: pct(ms, 1) }
    }
    const first = samples.find(s => s.phase === "baseline")!
    const last = samples[samples.length - 1]
    const peak = (fn: (s: Sample) => number) => Math.max(...samples.map(fn))
    const result = {
        params: { DURATION_SEC, SLOW_SEC, POOL_MAX, PREFETCH, BASELINE_SEC },
        probe_fast: { baseline: probeOf("baseline"), load: probeOf("load"), drain: probeOf("drain"), after: probeOf("after") },
        counts,
        burst: burstStats,
        drained_sec: drainedSec,
        status_age_max: Math.max(...samples.map(s => s.status_age ?? 0)),
        client_lag_max_ms: Math.max(...samples.map(s => s.lag_ms)),
        before: { fds: first.fds, tcp: first.tcp, redis: first.redis, pg: first.pg, tenants: first.tenants },
        peak: {
            fds: peak(s => s.fds), tcp: peak(s => s.tcp), redis: peak(s => s.redis),
            slow_waiting: peak(s => s.tenants.slow?.main?.waiting ?? 0), slow_total: peak(s => s.tenants.slow?.main?.total ?? 0),
            fast_waiting: peak(s => s.tenants.fast?.main?.waiting ?? 0), fast_total: peak(s => s.tenants.fast?.main?.total ?? 0),
            slow_in_flight: peak(s => s.tenants.slow?.in_flight ?? 0),
        },
        after: { fds: last.fds, tcp: last.tcp, redis: last.redis, pg: last.pg, tenants: last.tenants, queues: last.queues },
        server_errors: serverLog.split("\n").filter(l => /error|uncaught|unhandled/i.test(l)).slice(0, 30),
        samples,
    }
    writeFileSync(OUT, JSON.stringify(result, null, 2))
    const { samples: _s, ...summary } = result
    console.info(JSON.stringify(summary, null, 2))
    console.info(`[CLOG] result: ${OUT}`)

    child.kill("SIGTERM")
    await new Promise(resolve => child.once("exit", resolve))
}

try {
    await run()
} finally {
    await cleanup().catch(e => console.warn("cleanup failed", e))
    await redis.flushdb().catch(() => undefined)
    redis.disconnect()
    await admin.end()
}
