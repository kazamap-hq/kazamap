import os from "node:os"
import { IntervalHistogram, monitorEventLoopDelay } from "node:perf_hooks"
import { Request, Response } from "express"
import _ from "ansuko"
import clc from "cli-color"
import { CurrentTenant, DEFAULT_TENANT, GetClient, GetSystemPrefix, GetSystemSchemaName, PoolCount, PoolCounts, RunInTenant } from "kazamap-shared/helpers/db"
import { Client as RedisClient, Delete as RedisDelete, Get as RedisGet, Keys as RedisKeys, Set as RedisSet, ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { AuthMode, BearerOf, MatchesAdminKey, MatchesStatusToken } from "@src/gateway/auth"
import { CheckDbVersionAt, DbVersionCheck } from "@src/migrate"
import { ObserveDbVersionCheck } from "@src/gateway/db_version"
import { TenantRequest } from "@src/gateway/tenant"
import { IsMultiTenant, KeyDigest, LoadServers, MatchesTenantKey, MatchesTenantKeyDigest, Tenant } from "./servers"
import { JobQueues } from "./queue"
import { InFlightTileCount } from "./tile"
import { PROCESS_STARTED_AT, ShortError, TASK_STATUS_KEY_PREFIX, TaskId } from "./task"
import { IsServeMode, ServerMode } from "./mode"
import { ControlSnapshot, ControlState } from "./control"
import { GetLocalCacheStats } from "./local_cache"
import { GcBacklog, GcBacklogOf } from "./gc"

/**
 * tile-server status.
 * - Checks run at a fixed interval (TILE_SERVER_STATUS_INTERVAL_SEC, default 30 s) and the latest result is kept in memory, so each `/healthz` call does not query DB or Redis.
 * - What is checked: the process, Redis (redis-tile), per tenant the DB (SELECT 1) and version, pools, tiles being built and jobs, and counts per queue.
 * - Who sees what: `GET /healthz` is open to anyone (only liveness and the overall status; 200 even if a tenant's DB is down). Details (`/healthz?detail=1`, `/status`) show everything
 *   for an admin key or the monitoring token, and only that tenant's part for a tenant key. The tenant endpoint (`/v1/:tenant/status`) also shows only that tenant's part.
 * - What details never show: connection hostnames, user names, passwords, SQL, job contents. A failure reason is only an error code (ECONNREFUSED, SQLSTATE, etc.).
 * - One log line (`[STATUS]`) when the result changes. Periodic output of everything is opt-in via TILE_SERVER_STATUS_LOG_INTERVAL_SEC.
 * - Of each task's (process's) latest result, the in-process values (pools, tiles being built, jobs) are also put in Redis (`tile-status:task:<task>`).
 *   The admin CLI's `status` shows all tasks together (so when several tasks run on ECS you can tell which one is stuck).
 *   The HTTP detail (`/status`) also attaches, in `tasks`, all tasks' results read at each check (so the admin server can see all tasks in one request).
 * - Process and host state (CPU, memory, LocalFS tile cache, event loop lag) is also taken at each check and attached to the detail and each task's result (system).
 * - Per-tenant GC backlog (gc): counted after gc-stale-cache-tables finished and put in Redis (GcBacklog in gc.ts), to see GC clogging and building up.
 *   If the last count time is older than TILE_SERVER_STATUS_GC_STALE_SEC (default 1800 s) it appears in problems.
 */

/** Supported API versions (same as GET /versions) */
export const SUPPORTED_API_VERSIONS = ["v0", "v1"]

export type OverallStatus = "ok" | "degraded" | "down"

/** Result of one check. error is only an error code (connection strings and hostnames are never shown) */
export interface CheckResult {
    ok: boolean
    latency_ms: number | null
    error?: string
}

/** Values inside the process (for the HTTP detail, the responding task's; for the CLI, each task's as put in Redis) */
export interface TenantLocalReport {
    pools: ReturnType<typeof PoolCounts>
    in_flight: number
    /** active: jobs running in this process; failed_for_version: how many jobs were failed for a version mismatch (since startup) */
    jobs: { active: number, failed_for_version: number }
    /**
     * Last failure of a periodic task (since startup; not cleared by a later success, so you can see when it failed). last_success_at is when that periodic task last succeeded
     * (if later than at, it has recovered; null if it has never succeeded since startup)
     */
    periodic_failure: { task: string, at: string, error: string, last_success_at: string | null } | null
}

export type TenantState = "ok" | "db_unreachable" | "version_mismatch" | "invalid_config" | "setup_required"

export interface TenantReport extends Partial<TenantLocalReport> {
    ok: boolean
    state: TenantState
    auth: "key" | "none"
    db: CheckResult | null
    version: { status: string, system: string | null, db: string | null, api: string | null } | null
    /** GC backlog (as last counted; null if not counted yet or Redis is unreachable) */
    gc?: GcBacklog | null
}

export interface QueueReport {
    waiting: number
    active: number
    delayed: number
    prioritized: number
    paused: number
    failed: number
    completed: number
    /** Age in seconds of the oldest waiting job (waiting). Prioritized jobs are not looked at */
    oldest_waiting_sec: number | null
    /** The oldest waiting job exceeded TILE_SERVER_STATUS_QUEUE_STALL_SEC (default 900 s) */
    stalled: boolean
}

export interface ProcessReport {
    /** Task identifier (the task ID on ECS; otherwise the hostname) */
    task: string
    server_version: string | null
    api_versions: string[]
    /** TILE_SERVER_MODE (default all) */
    mode: string
    started_at: string
    uptime_sec: number
}

export interface StatusReport {
    status: OverallStatus | "unknown"
    checked_at: string | null
    /** The responding process (absent when the CLI checked on the spot) */
    process?: ProcessReport
    /** State of reload and restart on the responding task (absent when the CLI checked on the spot) */
    control?: ControlState
    /** Process and host state of the responding task (absent when the CLI checked on the spot) */
    system?: SystemReport
    /** Latest results of all tasks as put in Redis (only for checks inside tile-server; null if Redis is unreachable) */
    tasks?: TaskReport[] | null
    /** null if there is no redis.yaml */
    redis: CheckResult | null
    tenants: Record<string, TenantReport>
    /** null if Redis is unreachable */
    queues: Record<string, QueueReport> | null
    /** Reason it is not ok (same sentence as the [STATUS] log) */
    problems: string[]
}

/** Process and host state (connection targets and paths are not shown) */
export interface SystemReport {
    cpu: {
        /** Number of usable cores (os.availableParallelism) */
        cores: number
        /** Host load average (1, 5 and 15 minutes) */
        load_avg: number[]
        /** This process's CPU usage since the previous check (one core = 100, as in top; the first check is the average since startup) */
        process_pct: number
    }
    memory: {
        rss_bytes: number
        heap_used_bytes: number
        heap_total_bytes: number
        external_bytes: number
        host_total_bytes: number
        host_free_bytes: number
        /** Container (cgroup) memory limit (null if none) */
        limit_bytes: number | null
        /** Memory this process can still use (the limit, or the host's free memory) */
        available_bytes: number
    }
    /** This task's LocalFS tile cache (all tenants; files and bytes are null until the scan after startup ends) */
    tile_cache: { files: number | null, bytes: number | null, max_bytes: number }
    /** Event loop lag since the previous check (milliseconds) */
    event_loop: { mean_ms: number, p99_ms: number, max_ms: number } | null
}

/** Each task's latest result as put in Redis (values inside the process) */
export interface TaskReport extends Omit<ProcessReport, "uptime_sec"> {
    checked_at: string
    status: OverallStatus
    problems: string[]
    tenants: Record<string, TenantLocalReport>
    /** State and last result of reload/restart on this task */
    control: ControlState
    /** Process and host state (absent for tasks of a version before this field) */
    system?: SystemReport
}

const TIMEOUT_MS = 5_000

const envSec = (name: string, fallback: number, min = 0): number => {
    const v = _.toNumber(process.env[name])
    return _.isNil(v) || !Number.isFinite(v) || v < min ? fallback : v
}

const withTimeout = <T>(p: Promise<T>, ms = TIMEOUT_MS): Promise<T> => {
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "TIMEOUT" })), ms)
        timer.unref()
    })
    return Promise.race([p, timedOut]).finally(() => clearTimeout(timer))
}

// ---- Values inside the process (jobs, periodic tasks); written by runJob and the periodic tasks in app.ts ----

interface Activity {
    active: number
    failedForVersion: number
    periodicFailure: Omit<NonNullable<TenantLocalReport["periodic_failure"]>, "last_success_at"> | null
    /** Time of each periodic task's last success */
    periodicSuccess: Map<string, string>
}
const activities = new Map<string, Activity>()
const activityOf = (tenant = CurrentTenant() ?? DEFAULT_TENANT): Activity => {
    let a = activities.get(tenant)
    if (!a) {
        a = { active: 0, failedForVersion: 0, periodicFailure: null, periodicSuccess: new Map() }
        activities.set(tenant, a)
    }
    return a
}

/** Counted as running while the current tenant's job runs */
export const CountJobRun = async <T>(fn: () => Promise<T>): Promise<T> => {
    const a = activityOf()
    a.active++
    try {
        return await fn()
    } finally {
        a.active--
    }
}

/** The current tenant's job was delayed because of a version mismatch */
export const NoteJobFailedForVersion = (): void => { activityOf().failedForVersion++ }

/** A periodic task failed for that tenant */
export const NotePeriodicFailure = (tenant: string, task: string, e: unknown): void => {
    activityOf(tenant).periodicFailure = { task, at: new Date().toISOString(), error: ShortError(e) }
}

/** A periodic task succeeded for that tenant */
export const NotePeriodicSuccess = (tenant: string, task: string): void => {
    activityOf(tenant).periodicSuccess.set(task, new Date().toISOString())
}

/** Values inside the process for the current tenant */
const localReport = (): TenantLocalReport => {
    const a = activityOf()
    return {
        pools: PoolCounts(),
        in_flight: InFlightTileCount(),
        jobs: { active: a.active, failed_for_version: a.failedForVersion },
        periodic_failure: a.periodicFailure ? { ...a.periodicFailure, last_success_at: a.periodicSuccess.get(a.periodicFailure.task) ?? null } : null,
    }
}

// ---- Process and host state ----

let loopDelay: IntervalHistogram | null = null
/** Interval for measuring event loop lag (milliseconds). Measured values include this interval, so it is subtracted when reported */
const LOOP_RESOLUTION_MS = 20
let lastCpu = { usage: process.cpuUsage(), at: PROCESS_STARTED_AT }

const loopDelayMs = (ns: number): number => Math.max(0, Math.round(ns / 1e4) / 100 - LOOP_RESOLUTION_MS)
const round1 = (n: number): number => Math.round(n * 10) / 10

const collectSystem = (): SystemReport => {
    const now = Date.now()
    const usage = process.cpuUsage()
    const elapsedUs = Math.max(1, (now - lastCpu.at) * 1000)
    const cpuUs = (usage.user - lastCpu.usage.user) + (usage.system - lastCpu.usage.system)
    lastCpu = { usage, at: now }
    const mem = process.memoryUsage()
    // Without a cgroup limit this returns 0 or a very large value ("max")
    const limit = process.constrainedMemory()
    const cache = GetLocalCacheStats()
    let eventLoop: SystemReport["event_loop"] = null
    if (loopDelay && loopDelay.count > 0) {
        eventLoop = { mean_ms: round1(loopDelayMs(loopDelay.mean)), p99_ms: round1(loopDelayMs(loopDelay.percentile(99))), max_ms: round1(loopDelayMs(loopDelay.max)) }
        loopDelay.reset()
    }
    return {
        cpu: { cores: os.availableParallelism(), load_avg: os.loadavg().map(round1), process_pct: round1(cpuUs / elapsedUs * 100) },
        memory: {
            rss_bytes: mem.rss, heap_used_bytes: mem.heapUsed, heap_total_bytes: mem.heapTotal, external_bytes: mem.external,
            host_total_bytes: os.totalmem(), host_free_bytes: os.freemem(),
            limit_bytes: limit > 0 && limit < Number.MAX_SAFE_INTEGER ? limit : null,
            available_bytes: process.availableMemory(),
        },
        tile_cache: { files: cache.files, bytes: cache.bytes, max_bytes: cache.maxBytes },
        event_loop: eventLoop,
    }
}

// ---- Checks ----

/**
 * Runs SELECT 1 on the DB and reads the version from db_versions on the same connection (a dedicated connection, not the pool: if the DB is alive it is ok even when the pool is clogged; clogging shows as wait in the detail's pool counts).
 * Reading the version through the shared pool too queued behind the clogged tenant's waits and stalled the whole check loop. If the version cannot be read, version is null (the DB stays ok).
 * If the previous check has not finished, wait for it instead of connecting anew (when the DB does not respond, connections must not pile up with every check).
 */
const dbProbes = new Map<string, Promise<DbVersionCheck | null>>()
const probeDb = async (tenant: string): Promise<{ db: CheckResult, version: DbVersionCheck | null }> => {
    const started = Date.now()
    let probe = dbProbes.get(tenant)
    if (!probe) {
        // The version read is also kept for the gateway's version check (a match lifts the 503). Wrapped from before taking the connection (if the connection target is changed after connecting,
        // a version read from the previous DB must not be kept).
        probe = ObserveDbVersionCheck(async () => {
            const c = await GetClient()
            try {
                await c.query("SELECT 1")
                const schemaName = GetSystemSchemaName()
                if (!schemaName) { return null }
                return await CheckDbVersionAt(c, schemaName, GetSystemPrefix() ?? "").catch(e => {
                    console.warn("[STATUS]", "failed to read the db version", tenant, ShortError(e))
                    return null
                })
            } finally {
                await c.end().catch(() => undefined)
            }
        })
        dbProbes.set(tenant, probe)
        void probe.catch(() => undefined).then(() => { dbProbes.delete(tenant) })
    }
    try {
        const version = await withTimeout(probe)
        return { db: { ok: true, latency_ms: Date.now() - started }, version }
    } catch (e) {
        return { db: { ok: false, latency_ms: null, error: ShortError(e) }, version: null }
    }
}

const checkRedis = async (): Promise<CheckResult | null> => {
    if (!RedisValidConfig()) { return null }
    const started = Date.now()
    try {
        const pong = await withTimeout(RedisClient().then(c => c.ping()))
        return pong === "PONG" ? { ok: true, latency_ms: Date.now() - started } : { ok: false, latency_ms: null, error: "UNEXPECTED_PING_REPLY" }
    } catch (e) {
        return { ok: false, latency_ms: null, error: ShortError(e) }
    }
}

const QUEUE_COUNT_TYPES = ["waiting", "active", "delayed", "prioritized", "failed", "completed"] as const

/** Counts per queue (BullMQ getJobCounts; queues live in Redis, so every task sees the same values). null if Redis is unreachable */
const checkQueues = async (): Promise<Record<string, QueueReport> | null> => {
    const stallSec = envSec("TILE_SERVER_STATUS_QUEUE_STALL_SEC", 900, 1)
    try {
        const entries = await withTimeout(Promise.all(Object.entries(JobQueues()).map(async ([name, q]) => {
            const [counts, isPaused] = await Promise.all([q.getJobCounts(...QUEUE_COUNT_TYPES), q.isPaused()])
            // BullMQ counts the waiting jobs of a paused queue as waiting; they are reported as paused, and are not stalled
            const waiting = counts.waiting ?? 0
            const [oldest] = isPaused ? [] : await q.getJobs(["waiting"], 0, 0, true)
            const oldestSec = oldest?.timestamp ? Math.max(0, Math.floor((Date.now() - oldest.timestamp) / 1000)) : null
            const report: QueueReport = {
                waiting: isPaused ? 0 : waiting, active: counts.active ?? 0, delayed: counts.delayed ?? 0, prioritized: counts.prioritized ?? 0,
                paused: isPaused ? waiting : 0, failed: counts.failed ?? 0, completed: counts.completed ?? 0,
                oldest_waiting_sec: oldestSec, stalled: oldestSec !== null && oldestSec > stallSec,
            }
            return [name, report] as const
        })))
        return Object.fromEntries(entries)
    } catch (e) {
        console.warn("[STATUS]", "failed to read the job queues", ShortError(e))
        return null
    }
}

/** Checks one tenant (including default). A tenant with a configuration error does not touch the DB */
const checkTenant = async (name: string, tenant: Tenant | null, inProcess: boolean): Promise<TenantReport> => {
    const auth = tenant ? tenant.auth : AuthMode() ?? "key"
    if (tenant?.error) { return { ok: false, state: "invalid_config", auth, db: null, version: null } }
    return RunInTenant(name, async () => {
        const { db, version: check } = await probeDb(name)
        const version: TenantReport["version"] = check ? { status: check.status, system: check.system ?? null, db: check.db ?? null, api: check.api ?? null } : null
        const state: TenantState = !db.ok ? "db_unreachable" : version && version.status !== "ok" ? "version_mismatch" : "ok"
        const gc = RedisValidConfig() ? await withTimeout(GcBacklogOf(name)).catch(() => null) : null
        return { ok: state === "ok", state, auth, db, version, gc, ...(inProcess ? localReport() : {}) }
    })
}


const processReport = async (): Promise<ProcessReport> => ({
    task: await TaskId(),
    server_version: process.env.TILE_SERVER_VERSION || process.env.npm_package_version || null,
    api_versions: SUPPORTED_API_VERSIONS,
    mode: ServerMode() ?? "all",
    started_at: new Date(PROCESS_STARTED_AT).toISOString(),
    uptime_sec: Math.floor((Date.now() - PROCESS_STARTED_AT) / 1000),
})

/** Tenants to check: default if db.yaml exists (in a process without servers.yaml it is listed as setup_required even if missing), and every tenant of servers.yaml */
const targets = (): [string, Tenant | null][] => {
    const list: [string, Tenant | null][] = []
    if (ConfigGet("db") || !IsMultiTenant()) { list.push([DEFAULT_TENANT, null]) }
    for (const t of LoadServers().values()) { list.push([t.name, t]) }
    return list
}

/** From the results, the overall status and the reason it is not ok (a log sentence) */
const summarize = (redis: CheckResult | null, tenants: Record<string, TenantReport>, queues: Record<string, QueueReport> | null) => {
    const problems: string[] = []
    if (redis && !redis.ok) { problems.push(`redis: unreachable (${redis.error})`) }
    for (const [name, t] of Object.entries(tenants)) {
        if (t.ok || t.state === "setup_required") { continue }
        const detail = t.state === "db_unreachable" ? ` (${t.db?.error})` : t.state === "version_mismatch" ? ` (${t.version?.status}, system ${t.version?.system ?? "-"})` : ""
        problems.push(`tenant "${name}": ${t.state}${detail}`)
    }
    for (const [name, q] of Object.entries(queues ?? {})) {
        if (q.stalled) { problems.push(`queue ${name}: stalled (the oldest waiting job is over ${envSec("TILE_SERVER_STATUS_QUEUE_STALL_SEC", 900, 1)} s)`) }
    }
    // GC is not running (the last count time is old; tenants never counted yet are not looked at)
    const gcStaleSec = envSec("TILE_SERVER_STATUS_GC_STALE_SEC", 1800, 60)
    for (const [name, t] of Object.entries(tenants)) {
        const ageSec = t.gc ? Math.floor((Date.now() - Date.parse(t.gc.checked_at)) / 1000) : null
        if (t.ok && ageSec !== null && ageSec > gcStaleSec) { problems.push(`tenant "${name}": gc has not run for ${Math.floor(ageSec / 60)} min`) }
    }
    // down: nothing is healthy (Redis unreachable or absent, and every checked tenant is bad). default before setup is not counted
    const counted = Object.values(tenants).filter(t => t.state !== "setup_required")
    const status: OverallStatus = _.isEmpty(problems) ? "ok"
        : !redis?.ok && !_.isEmpty(counted) && counted.every(t => !t.ok) ? "down" : "degraded"
    return { status, problems }
}

/**
 * Runs one check. inProcess: also includes this process's values (pools, tiles being built, jobs) and process info (when run inside tile-server;
 * the admin CLI is a separate process, so it leaves them out and reads each task's values put in Redis).
 */
export const CollectStatus = async ({ inProcess = true }: { inProcess?: boolean } = {}): Promise<StatusReport> => {
    const [redis, tenantEntries] = await Promise.all([
        checkRedis(),
        Promise.all(targets().map(async ([name, tenant]) => {
            if (name === DEFAULT_TENANT && !ConfigGet("db")) {
                return [name, { ok: false, state: "setup_required", auth: AuthMode() ?? "key", db: null, version: null } as TenantReport] as const
            }
            return [name, await checkTenant(name, tenant, inProcess)] as const
        })),
    ])
    const tenants = Object.fromEntries(tenantEntries)
    const queues = redis?.ok ? await checkQueues() : null
    const system = inProcess ? collectSystem() : null
    const { status, problems } = summarize(redis, tenants, queues)
    return {
        status,
        checked_at: new Date().toISOString(),
        // State of reload/restart on this task (detail only; not shown on the tenant endpoint, tenantView)
        ...(inProcess ? { process: await processReport(), control: ControlSnapshot(), system: system! } : {}),
        redis,
        tenants,
        queues,
        problems,
    }
}

// ---- Checks at an interval (inside tile-server) ----

let latest: StatusReport | null = null

/** Latest result of the interval checks (null if none yet) */
export const LatestStatus = (): StatusReport | null => latest
let monitorTimer: NodeJS.Timeout | null = null
let checking = false
let lastLogKey: string | null = null
let lastStatus: OverallStatus | null = null
let lastFullLogAt = 0
let myTaskKey: string | null = null

/** One line when the result changes (the overall status or the reason it is not ok). Periodic output of everything is opt-in */
const logResult = (r: StatusReport) => {
    const status = r.status as OverallStatus
    const key = `${status}|${r.problems.join("; ")}`
    if (key !== lastLogKey) {
        const line = `${status} (was ${lastStatus ?? "-"})${_.isEmpty(r.problems) ? "" : `: ${r.problems.join("; ")}`}`
        if (status === "ok") { console.log("[STATUS]", clc.green(line)) } else { console.warn("[STATUS]", clc.yellow(line)) }
        lastLogKey = key
        lastStatus = status
    }
    const fullSec = envSec("TILE_SERVER_STATUS_LOG_INTERVAL_SEC", 0)
    if (fullSec > 0 && Date.now() - lastFullLogAt >= fullSec * 1000) {
        lastFullLogAt = Date.now()
        console.log("[STATUS]", _.jsonStringify(r))
    }
}

/** Puts the in-process values of this task's latest result in Redis (with a TTL; a stopped task disappears by expiry) */
const publishTask = async (r: StatusReport, intervalSec: number) => {
    if (!r.redis?.ok || !r.process) { return }
    const { uptime_sec: _uptime, ...proc } = r.process
    const report: TaskReport = {
        ...proc,
        checked_at: r.checked_at!,
        status: r.status as OverallStatus,
        problems: r.problems,
        tenants: _.mapValues(_.pickBy(r.tenants, t => !!t.pools), t => _.pick(t, ["pools", "in_flight", "jobs", "periodic_failure"]) as TenantLocalReport),
        control: ControlSnapshot(),
        system: r.system,
    }
    myTaskKey = `${TASK_STATUS_KEY_PREFIX}${proc.task}`
    await withTimeout(RedisSet(myTaskKey, report, Math.max(intervalSec * 3, 90))).catch(e => console.warn("[STATUS]", "failed to publish the task status to Redis", ShortError(e)))
}

/** Starts the interval checks (once at tile-server startup). The first check runs at once */
export const StartStatusMonitor = (): void => {
    if (monitorTimer) { return }
    const intervalSec = envSec("TILE_SERVER_STATUS_INTERVAL_SEC", 30, 1)
    loopDelay = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS })
    loopDelay.enable()
    const tick = async () => {
        if (checking) { return }
        checking = true
        try {
            const r = await CollectStatus()
            logResult(r)
            await publishTask(r, intervalSec)
            // All tasks' results (read after putting our own). Read at each check and kept, so a request does not SCAN Redis
            r.tasks = r.redis?.ok ? await TaskReports().catch(e => { console.warn("[STATUS]", "failed to read the task statuses from Redis", ShortError(e)); return null }) : null
            latest = r
        } catch (e) {
            console.warn("[STATUS]", "check failed", e)
        } finally {
            checking = false
        }
    }
    void tick()
    monitorTimer = setInterval(() => { void tick() }, intervalSec * 1000)
    monitorTimer.unref()
}

/** Stops the interval checks and removes this task's result from Redis (when stopping; if removal fails it expires anyway) */
export const StopStatusMonitor = async (): Promise<void> => {
    if (monitorTimer) { clearInterval(monitorTimer) }
    monitorTimer = null
    loopDelay?.disable()
    if (myTaskKey) { await withTimeout(RedisDelete(myTaskKey), 1_000).catch(() => undefined) }
}

/** Each task's latest result as put in Redis (the admin CLI's status) */
export const TaskReports = async (): Promise<TaskReport[]> => {
    const keys = (await withTimeout(RedisKeys(`${TASK_STATUS_KEY_PREFIX}*`))).sort()
    const reports = await Promise.all(keys.map(k => withTimeout(RedisGet(k)).catch(() => null)))
    return reports.filter(Boolean) as unknown as TaskReport[]
}

// ---- HTTP ----

const notChecked = (): StatusReport => ({ status: "unknown", checked_at: null, redis: null, tenants: {}, queues: null, problems: [] })

/**
 * SECURITY (status visibility): `GET /healthz` and `GET /status` (before every gateway; they answer before setup and while the DB version mismatches).
 * - `/healthz`: anyone. Only liveness and the overall status (200 even if a tenant's DB is down, so load balancers and ECS do not keep replacing tasks).
 * - `/healthz?detail=1` and `/status`: details. The admin key (TILE_SERVER_API_KEY) or the monitoring token (TILE_SERVER_STATUS_TOKEN) sees everything
 *   (including the responding task's system and all tasks in Redis as tasks; the admin server uses this token to see every tenant and task in one call).
 *   A servers.yaml tenant's api_key sees only that tenant's part (same form as `/v1/:tenant/status`; the first tenant whose key matches;
 *   configuring the same key for two tenants is not supported). A key is required even with TILE_SERVER_AUTH=none (the details show all tenants).
 *   In serve-only mode only the admin key and the monitoring token work (tenant keys are not read).
 * When changing: never widen what an unauthenticated caller or a tenant key sees.
 */
export const HealthzHandler = (req: Request, res: Response) => {
    // Keep it out of the CDN in front (CloudFront's AllViewer forwards Authorization but does not include it in the cache key, so a detail without Cache-Control
    // was cached and returned to callers without a token. With a cache that strips the query, the ?detail=1 detail also came back for /healthz).
    res.setHeader("Cache-Control", "no-store")
    const detail = req.path.replace(/\/+$/, "") === "/status" || ["1", "true"].includes(String(req.query.detail ?? ""))
    if (!detail) { return res.json({ result: true, status: latest?.status ?? "unknown" }) }
    const bearer = BearerOf(req)
    if (MatchesAdminKey(bearer) || MatchesStatusToken(bearer)) { return res.json({ result: true, ...(latest ?? notChecked()) }) }
    // Serve-only mode does not accept tenant keys (details are for the admin key and the monitoring token)
    // Compute the Bearer's SHA-256 once and compare it with each tenant's hash
    const digest = bearer === null || IsServeMode() ? null : KeyDigest(bearer)
    const tenant = digest === null ? null : [...LoadServers().values()].find(t => !t.error && MatchesTenantKeyDigest(t, digest))
    if (!tenant) { return res.status(401).end() }
    return res.json(tenantView(tenant.name))
}

/** Detail for one tenant only (other tenants, queue counts and task identifiers are not shown) */
const tenantView = (name: string) => {
    const r = latest ?? notChecked()
    return {
        result: true,
        status: r.status,
        checked_at: r.checked_at,
        process: r.process ? _.pick(r.process, ["server_version", "api_versions", "mode"]) : null,
        redis: r.redis ? { ok: r.redis.ok } : null,
        tenant: r.tenants[name] ?? null,
    }
}

/**
 * SECURITY (status visibility): `GET /v1/:tenant/status` (after TenantGateway and before DbVersionGateway; it answers even while the version mismatches).
 * Only that tenant's part (other tenants, queue counts and task identifiers are not shown). The admin key, the monitoring token and that tenant's api_key work,
 * and without a key if the tenant has `auth: none` (its admin endpoints are open without a key, so closing the detail would protect nothing).
 */
export const TenantStatusHandler = (req: Request, res: Response) => {
    const tenant = (req as TenantRequest).tenant!
    res.setHeader("Cache-Control", "no-store")   // Keep it out of the CDN in front (same as HealthzHandler)
    const bearer = BearerOf(req)
    const allowed = MatchesAdminKey(bearer) || MatchesStatusToken(bearer) || (bearer !== null && MatchesTenantKey(tenant, bearer)) || tenant.auth === "none"
    if (!allowed) { return res.status(401).end() }
    return res.json(tenantView(tenant.name))
}

/** A pool's counts in one table cell (total/max, idle, waiting) */
export const FormatPool = (p: PoolCount | null): string => p ? `${p.total}/${p.max} idle ${p.idle} wait ${p.waiting}` : "-"
