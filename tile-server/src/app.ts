import "./dotenv_quiet"
import "ansuko/plugins/prototype"
import express, { Request, Response } from "express"
import { DelayedError, Job } from "bullmq"
import _ from "ansuko"
import clc from "cli-color"
import { BootstrapConfig } from "./manager/bootstrap_config"
import SetupGateway from "./gateway/setup"
import DbVersionGateway, { CurrentDbVersionCheck, DbVersionReady, WaitDbVersionOk } from "./gateway/db_version"
import { DbVersionFixCommand } from "./migrate"
import AuthGateway, { AuthMode, TenantAuthGateway } from "./gateway/auth"
import TenantGateway from "./gateway/tenant"
import CorsGateway from "./gateway/cors"
import AppRouter, { GuestRouter, V1Router } from "./router"
import { Close as DBClose, DEFAULT_TENANT, IsDbSwitchedError, RunInDbGeneration, RunInTenant, SetDefaultPoolIdleTimeoutSec, UseBasePoolMaxForRoles } from "kazamap-shared/helpers/db"
import { Close as RedisClose, ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { StartLayerBuildWorker, StartTilePrefetchWorker, StartPmtilesExportWorker, StartTileSeedWorker, StartBasemapBuildWorker, StartPeriodicTasks, CloseQueue, PlanWorkers, JobTenant, SetWorkerName, ShutdownWorkers } from "./manager/queue"
import { IsMultiTenant, LoadServers, ServedTenants, TenantTargetTag } from "./manager/servers"
import { DrainAndReleaseJobs, IsTenantHeld, StartControl, StopControl, TrackJob } from "./manager/control"
import { ProcessLayerBuildJob } from "./manager/layer"
import { ReconcileLayers, WarnDbSetup } from "./manager/db_startup"
import { ProcessTilePrefetchJob } from "./manager/tile"
import { ProcessPmtilesExportJob } from "./manager/pmtiles"
import { ProcessBasemapBuildJob } from "./manager/basemap"
import { ProcessTileSeedJob } from "./manager/seed"
import { RunTtlRefreshScan, RunGcStaleCacheTables, RunGcIdleAutoLayers } from "./manager/gc"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { CountJobRun, HealthzHandler, LatestStatus, NoteJobFailedForVersion, NotePeriodicFailure, NotePeriodicSuccess, StartStatusMonitor, StopStatusMonitor, SUPPORTED_API_VERSIONS, TenantStatusHandler } from "./manager/status"
import { EnsureTileServerApiKeyFile, TileServerApiKey, TileServerApiKeyWarning } from "kazamap-shared/helpers/tile_server_key"
import { WarnTileVerifyKeys } from "./manager/tile_token"
import { IsServeMode, ServerMode } from "./manager/mode"
import { TaskId } from "./manager/task"
import { ControlCacheClearHandler, ControlRestartHandler } from "./manager/control_http"
import { RunAsKeyless } from "./manager/request_auth"
import { RecordTileServerError } from "./manager/error_report"

/** authenticated: TILE_SERVER_API_KEY matched. keyless: TILE_SERVER_AUTH=none (management endpoints without a key; gateway/auth.ts) */
export type RequestEvent = Request & { authenticated?: boolean, keyless?: boolean }

export interface RequestParams {
    path?: string[]
    data?: any
    queryString?: Request["query"]
    headers?: Request["headers"]
    url?: string
    response?: Response
}

// SECURITY (authentication): the management auth mode. Refuses to start on unknown values, so a typo that opens or closes
// the management endpoints is not discovered only after it is running
if (!AuthMode()) {
    console.error(clc.red("[CONFIG]", `TILE_SERVER_AUTH must be "key" or "none" (got "${process.env.TILE_SERVER_AUTH}")`))
    process.exit(1)
}
// SECURITY (authorization): the process role. Refuses to start on unknown values, so management endpoints are never exposed
// by a process meant to be serve-only
if (!ServerMode()) {
    console.error(clc.red("[CONFIG]", `TILE_SERVER_MODE must be "all" or "serve" (got "${process.env.TILE_SERVER_MODE}")`))
    process.exit(1)
}
/**
 * Serve-only (serve): only the endpoints open to guests (tiles, PMTiles, COG) and the prefetch worker. No management endpoints,
 * keys, other workers or periodic tasks
 */
const serveOnly = IsServeMode()

// SECURITY (authentication): without TILE_SERVER_API_KEY, creates the key shared with the API in TILE_SERVER_API_KEY_FILE (compose sets it).
// Also with TILE_SERVER_AUTH=none, because /setup always needs the key. Not in serve-only mode, which has no management endpoints.
// When it cannot be written, the server still starts: tiles work, and management requests get 401 as without a key
if (!serveOnly) {
    try {
        const created = EnsureTileServerApiKeyFile()
        if (created) { console.log(clc.green("[CONFIG]", `TILE_SERVER_API_KEY is not set; created a random key in ${created}`)) }
    } catch (e) {
        console.error("[CONFIG]", clc.red(`cannot create the key file ${process.env.TILE_SERVER_API_KEY_FILE}: ${(e as Error).message}. Set TILE_SERVER_API_KEY for both api and tile, or make the directory writable`))
    }
}

BootstrapConfig()
// SECURITY (tenant isolation): the multi-DB registry (servers.yaml). With at least one tenant, touching the DB outside a tenant
// context throws (fail closed), so v0 endpoints, startup work and workers are wrapped in the default tenant's (db.yaml) context below
LoadServers()

/** Runs in the default tenant's (db.yaml) context. Without servers.yaml this is the same as not wrapping */
const inDefault = <T>(fn: () => T): T => RunInTenant(DEFAULT_TENANT, fn)

const app = express()
const port = process.env.TILE_PORT

// In strict mode, login connection pools have the same size as the main pool when roles' max_connection is omitted
UseBasePoolMaxForRoles()
// Pool connections are kept for 300 seconds when pool_options.idle_timeout_sec is omitted. With node-pg's default of 10 seconds,
// every short pause would make tiles start again from a new connection and the first ST_Transform of each connection
SetDefaultPoolIdleTimeoutSec(300)
// SECURITY (information leak): health check, before every gateway. Anyone can see only liveness and the overall status, and it never
// touches the DB or Redis (returns the latest periodic result). Details (?detail=1, /status) need the admin key or the monitoring token
// (manager/status.ts)
app.get("/healthz", HealthzHandler)
app.get("/status", HealthzHandler)
// API versions. Answers without authentication and before setup (before SetupGateway; a 503 could not be told apart from v0 not set up)
app.get("/versions", (_req, res) => {
    res.json({ server: process.env.TILE_SERVER_VERSION || process.env.npm_package_version || null, supported: SUPPORTED_API_VERSIONS })
})
// CORS for the endpoints served without authentication (/tiles, /pmtiles, /cogs). Preflights are answered without going through the gates
app.use(CorsGateway)
app.use(express.json())
// Restart and cache clear from the admin tool, before every gateway and also on serve tasks (manager/control_http.ts)
app.post("/control/restart", ControlRestartHandler)
app.post("/control/cache/clear", ControlCacheClearHandler)
// SECURITY (tenant isolation): v1 is `/v1/:tenant/...`: tenant context and generation (TenantGateway) -> the tenant's DB version ->
// the tenant's authentication -> v1 services. Requests starting with /v1 never fall through to v0 (the v0 gates and router below)
const v1 = express.Router({ mergeParams: true })
v1.use(TenantGateway)
if (serveOnly) {
    // Serve-only: no auth gate, only endpoints open to guests (the admin key only unlocks /status details). No tenant status either
    v1.use(DbVersionGateway)
    v1.use(GuestRouter)
} else {
    // Status of this tenant only. Before DbVersionGateway so it is visible during a mismatch. It checks authentication itself (TenantStatusHandler)
    v1.get("/status", TenantStatusHandler)
    v1.use(DbVersionGateway)
    v1.use(TenantAuthGateway)
    v1.use(V1Router)
}
app.use("/v1/:tenant", v1)
app.use("/v1", (_req, res) => { res.status(404).end() })
// v0 (no prefix) runs in the default tenant's (db.yaml) context.
// Requests run under the connection generation they started with: if PUT /setup replaces the DB meanwhile, they throw instead of
// borrowing a connection to the new DB. /setup is excluded because it replaces the DB itself and uses the new one
app.use((req, _res, next) => inDefault(() => req.path.startsWith("/setup") && !serveOnly ? next() : RunInDbGeneration(next)))
app.use(SetupGateway)
// The version check comes before the auth gate: during a mismatch, keyless management requests also get 503 with the version info.
// The versions are public through GET /versions anyway, so it goes before authentication and, as for tile endpoints, nothing touches
// a mismatched DB
app.use(DbVersionGateway)
if (serveOnly) {
    // Serve-only: management endpoints such as /setup and /layers are not mounted (404). Without db.yaml, SetupGateway keeps returning 503
    // (setup is done on an all task)
    app.use(GuestRouter)
} else {
    app.use(AuthGateway)
    app.use(AppRouter)
}

/** Time limit for receiving one whole request (Node's default is 5 minutes, too short for a basemap file on a slow link). The headers keep their own 60 seconds. */
const REQUEST_TIMEOUT_MS = 30 * 60_000

const server = app.listen(port, () => {
    console.log(clc.green(`Tile server started: ${port}`))
    StartStatusMonitor()
    // TILE_SERVER_AUTH=none: management endpoints pass even without a key, so there is no "empty key" warning; instead [SECURITY] says
    // they are open (it does not stop). A key, if set, still protects /setup, so the weak-key warning stays
    if (serveOnly) {
        console.log(clc.green("[MODE]", "TILE_SERVER_MODE=serve: only tiles, PMTiles and COGs are served; no management requests, no workers except tile prefetch, no migrate"))
    }
    const keyless = AuthMode() === "none" && !serveOnly
    if (keyless) {
        console.warn("[SECURITY]", clc.yellow("TILE_SERVER_AUTH=none: management requests (layers with user SQL, destinations, connection) are accepted without a key. "
            + "Anyone who can reach tile-server can run SQL on its DB. Keep it on an internal network or restrict it in front, and set a render user (db.yaml render). "
            + "/setup still needs TILE_SERVER_API_KEY."))
    }
    // In serve mode the key only unlocks status details. It is optional, so no "empty key" warning, only the weak-key warning when set
    const keyWarning = (keyless || serveOnly) && !TileServerApiKey() ? undefined : TileServerApiKeyWarning(TileServerApiKey())
    if (keyWarning) { console.warn(clc.yellow(keyWarning)) }
    // Keys that verify tile tokens for private layers (nothing is printed when not set)
    WarnTileVerifyKeys()
    // DB setup warnings (ACL, roles, PostGIS) depend only on the DB settings (shown even without redis.yaml)
    if (ConfigGet("db")) { void inDefault(() => WarnDbSetup()) }
    // Tenants' DB versions. A mismatched tenant gets 503 for that tenant only (DbVersionGateway). The command to run is logged
    void warnTenantDbVersions()
})

if (!serveOnly) { server.requestTimeout = REQUEST_TIMEOUT_MS }

/** Checks the DB version of each tenant in servers.yaml and logs the command to run under [DB_VERSION] on a mismatch (once at startup) */
const warnTenantDbVersions = async (): Promise<void> => {
    for (const tenant of ServedTenants()) {
        await RunInTenant(tenant, async () => {
            const check = await CurrentDbVersionCheck()
            if (!check || check.status === "ok") { return }
            const fix = DbVersionFixCommand(check)
            console.error("[DB_VERSION]", clc.red(`tenant "${tenant}": ${check.status} (system ${check.system ?? "-"}, db=${check.db ?? "-"}, tile-server=${check.api ?? "-"}); `
                + `its requests return 503 until resolved${fix ? `. Run: ${fix}` : ""}`))
        })
    }
}

/** How long jobs of a tenant being drained by reload are delayed when picked up */
const JOB_RELOAD_HOLD_MS = 5_000

/**
 * SECURITY (tenant isolation): runs a job in the set of the tenant that queued it (JobTenant) and under the connection generation it
 * started with (after a switch, ids of rows from the old DB never rewrite the new DB). Jobs of a tenant removed from servers.yaml
 * fail with unknown_tenant.
 * Jobs queued for a tenant's previous connection before a reload changed it (a different connection tag) fail with
 * tenant_target_changed without running (jobs queued earlier, or by other tasks still on the old settings).
 * With servers.yaml, workers start without waiting for any tenant's version, so jobs of a mismatched tenant fail without running
 * (other tenants' jobs still run).
 * Running jobs are counted for reload and restart draining (TrackJob). Jobs of a tenant in the middle of a reload are delayed (IsTenantHeld).
 */
const runJob = <D extends object>(handle: (data: D) => Promise<unknown>) => async (job: Job<D>, token?: string): Promise<unknown> => {
    const data = job.data as { tenant_id?: string, tenant_target?: string, keyless?: boolean }
    const tenant = JobTenant(data)
    // Jobs of a tenant being removed or switched by reload are delayed instead of run (other tenants' jobs still run)
    if (IsTenantHeld(tenant)) {
        await job.moveToDelayed(Date.now() + JOB_RELOAD_HOLD_MS, token)
        throw new DelayedError()
    }
    return TrackJob(job, token, tenant, () => RunInTenant(tenant, async () => {
        const target = tenant === DEFAULT_TENANT ? null : TenantTargetTag(tenant)
        if (data.tenant_target && target && data.tenant_target !== target) {
            // Failed without running (visible in queue list)
            throw new Error(_.jsonStringify({ position: "TILE_WORKER", reason: "tenant_target_changed", message: `the job was queued for the previous DB of tenant "${tenant}" (servers.yaml was reloaded)` }))
        }
        // Jobs of a mismatched tenant fail without running (they stay in queue list; run queue retry after upgrading)
        if (IsMultiTenant() && !await DbVersionReady()) {
            NoteJobFailedForVersion()
            throw new Error(_.jsonStringify({ position: "TILE_WORKER", reason: "db_version_mismatch", message: `the DB version of tenant "${tenant}" does not match; run kazamap-tile migrate --tenant ${tenant} and then kazamap-tile queue retry` }))
        }
        // SECURITY (authentication): jobs queued from a keyless request run as keyless requests.
        // Only failures that look like kazamap bugs are recorded in the tenant table (the deliberate failures above are not)
        const run = () => RunInDbGeneration(() => handle(job.data)).catch(async e => {
            await RecordTileServerError(e)
            throw e
        })
        return CountJobRun(() => data.keyless === true ? RunAsKeyless(run) : run())
    }))
}

/** Tenants that get the startup work: the default tenant if db.yaml exists, and the valid tenants in servers.yaml */
const periodicTenants = (): string[] => [...(ConfigGet("db") ? [DEFAULT_TENANT] : []), ...ServedTenants()]

/** Runs a periodic task for one tenant. A DB connection replaced mid-run is not a failure (the next run uses the new DB) */
const runPeriodicTask = async (name: string): Promise<void> => {
    try {
        if (name === "ttl-refresh-scan") { return await RunTtlRefreshScan() }
        if (name === "gc-idle-auto-layers") { return await RunGcIdleAutoLayers() }
        return await RunGcStaleCacheTables()
    } catch (e) {
        // The periodic task queue is not emptied on a switch, so throwing here would log "job failed" with a full stack
        if (IsDbSwitchedError(e)) {
            console.info("[PeriodicTaskWorker]", "stopped a task because the DB connection was switched", name)
            return
        }
        await RecordTileServerError(e)
        throw e
    }
}

/**
 * Per-tenant startup work in a process with servers.yaml. Waits until the version matches (WaitDbVersionOk; running tenant setup or
 * migrate lets it proceed without a restart), then runs the DB setup warnings (tenants only; the default tenant's run at listen) and
 * the generation reconcile. One tenant's failure or wait never blocks the others
 */
const startTenant = (tenant: string): Promise<void> => RunInTenant(tenant, async () => {
    const waited = !await DbVersionReady()
    await WaitDbVersionOk()
    if (waited) { console.log(clc.green("[DB_VERSION]", `tenant "${tenant}": DB version matches; starting its background work`)) }
    if (tenant !== DEFAULT_TENANT) { await WarnDbSetup() }
    // The generation reconcile (queues rebuilds) is the job of management (all) tasks, not serve-only ones
    if (serveOnly) { return }
    await RunInDbGeneration(() => ReconcileLayers()).catch(e => { if (!IsDbSwitchedError(e)) { throw e } })
}).catch(e => console.error("[Worker]", `tenant "${tenant}": start failed`, e))

// Workers for mode="async" build jobs. They cannot start without redis.yaml (waiting for /setup from the web UI), so they are skipped
// at startup in that case. Using async jobs after /setup needs a process restart (a known MVP limitation).
// On a DB version mismatch they do not start until it matches, so periodic tasks never write to an older or newer DB.
// Meanwhile DbVersionGateway returns 503. When an administrator upgrades (--su-user in a split setup), they start without a restart (WaitDbVersionOk).
// With servers.yaml, workers start immediately and the version wait and generation reconcile are per tenant (startTenant, runJob),
// so one DB's mismatch never blocks other tenants' jobs or periodic tasks
const startWorkers = async (): Promise<void> => {
    if (!RedisValidConfig()) {
        console.log(clc.yellow("[Worker]", "redis config not found; async layer build jobs are disabled until restart after /setup"))
        return
    }
    // Names workers after the task id (the job's processedBy: which task's worker ran it)
    SetWorkerName(await TaskId())
    // From here on, workers will start. Even if the DB is replaced before that (during the version check or reconcile), the reconcile
    // for the new DB still runs
    PlanWorkers()
    if (IsMultiTenant()) {
        startJobWorkers()
        for (const tenant of periodicTenants()) { void startTenant(tenant) }
        return
    }
    if (ConfigGet("db")) {
        const check = await inDefault(() => CurrentDbVersionCheck())
        if (check && check.status !== "ok") {
            console.error(clc.red(`[Worker] DB version mismatch: ${check.status} (db=${check.db ?? "-"}, tile-server=${check.api ?? "-"}). API responds 503 until resolved; workers start when the DB version matches`))
            await inDefault(() => WaitDbVersionOk())
            console.log(clc.green("[Worker] DB version matches; starting workers"))
        }
    }
    if (ConfigGet("db") && !serveOnly) {
        // Once at startup: rebuilds cache tables with old-style names and, in strict mode, generations not built over a login connection.
        // Queued before the workers start (they pick them up when started).
        // Runs under the connection generation: if PUT /setup replaces the DB during the reconcile, it stops instead of continuing on the
        // new DB with layer_ids read from the old one. The reconcile for the new DB is run by /setup (afterDbApplied)
        await inDefault(() => RunInDbGeneration(() => ReconcileLayers())).catch(e => { if (!IsDbSwitchedError(e)) { throw e } })
    }
    startJobWorkers()
}

/**
 * Starts the job workers and periodic tasks. Serve-only (serve) starts only prefetch (read-only), so a busy management task never delays
 * prefetching for delivery
 */
const startJobWorkers = (): void => {
    StartTilePrefetchWorker(runJob(ProcessTilePrefetchJob))
    if (serveOnly) { return }
    StartLayerBuildWorker(runJob(ProcessLayerBuildJob))
    StartPmtilesExportWorker(runJob(ProcessPmtilesExportJob))
    StartTileSeedWorker(runJob(ProcessTileSeedJob))
    StartBasemapBuildWorker(runJob(ProcessBasemapBuildJob))
    // Repeatable periodic jobs are per tenant, so one tenant's failure (DB unreachable) or slowness never blocks other tenants' periodic tasks
    StartPeriodicTasks((job, token) => {
        const tenant = job.data.tenant_id ?? DEFAULT_TENANT
        return TrackJob(job, token, tenant === DEFAULT_TENANT ? null : tenant, async () => {
            // redis.yaml is bootstrapped from REDIS_URL, but db.yaml may still be waiting for /setup.
            // Until set up, periodic tasks that touch the DB are skipped (instead of failing with config_not_defined every time)
            if (tenant === DEFAULT_TENANT && !ConfigGet("db")) { return }
            await RunInTenant(tenant, async () => {
                // SECURITY (tenant isolation): tenants with a mismatched version are skipped
                if (IsMultiTenant() && !await DbVersionReady()) { return }
                await RunInDbGeneration(() => runPeriodicTask(job.data.name))
                NotePeriodicSuccess(tenant, job.data.name)
            }).catch(e => {
                NotePeriodicFailure(tenant, job.data.name, e)
                throw e
            })
        })
    }, ServedTenants()).catch(e => console.error("[Worker]", "failed to start the periodic tasks", e))
}
startWorkers().catch(e => console.error("[Worker]", "start failed", e))
// Restart and reload. Requests arrive through Redis (none without redis.yaml). Started alongside the workers, not after them, so reload and
// restart are still accepted while a single DB's version mismatches or startup work failed, and the previous process's restart lock is
// released. Draining before the workers exist waits for nothing
StartControl({
    startTenant,
    terminate: () => gracefulTerminate(0, { jobsReleased: true }),
    healthy: () => !!LatestStatus() && !["down", "unknown"].includes(LatestStatus()!.status),
}).catch(e => console.error("[CONTROL]", "start failed", e))

/**
 * On shutdown, the maximum time to finish accepted requests and wait for running jobs. Shorter than ECS's stopTimeout (default 30 seconds;
 * SIGKILL after SIGTERM). After it, remaining connections are closed and jobs go back to the queue
 */
const shutdownGraceMs = (): number => {
    const sec = Number(_.trim(process.env.TILE_SERVER_SHUTDOWN_TIMEOUT_SEC) || 25)
    return (Number.isFinite(sec) && sec >= 0 ? sec : 25) * 1000
}

let isTerminating = false
/**
 * Terminates the process (SIGTERM, SIGINT, restart). Accepts no new connections and finishes accepted requests (tile delivery);
 * this process's workers take no new jobs and wait for running ones, moving them back to the queue after the limit (another task
 * or the restarted process picks them up). The DB and Redis are closed after requests and jobs are done.
 * jobsReleased: restart has already released the jobs (close the workers without waiting; waiting would block until the released jobs finish)
 */
/** Exit code for a failure (uncaughtException) during termination, so the termination already in progress does not exit with 0 */
let failedWhileTerminating = false
const gracefulTerminate = async (exitCode: number, { jobsReleased = false }: { jobsReleased?: boolean } = {}): Promise<void> => {
    if (isTerminating) {
        if (exitCode !== 0) { failedWhileTerminating = true }
        return
    }
    isTerminating = true
    const graceMs = shutdownGraceMs()
    const deadline = Date.now() + graceMs

    const tm = setTimeout(() => {
        console.error("Graceful terminate timeout")
        process.exit(1)
    }, graceMs + 10_000)
    tm.unref()

    try {
        // No new connections. Idle (keep-alive) connections are closed and accepted requests are finished
        const httpClosed = new Promise<void>(resolve => server.close(() => resolve()))
        server.closeIdleConnections()
        // Stop the workers first (so ResumeWorkers in the finally of a running reload does not restart them)
        await ShutdownWorkers()
        await StopControl()
        if (!jobsReleased) {
            const { drained, released } = await DrainAndReleaseJobs(deadline)
            if (!drained) { console.warn("[SHUTDOWN]", `running jobs did not finish in ${graceMs / 1000}s; moved ${released} back to the queue`) }
        }
        const left = deadline - Date.now()
        const returned = await Promise.race([httpClosed.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), Math.max(0, left)).unref())])
        if (!returned) {
            console.warn("[SHUTDOWN]", `requests did not finish in ${graceMs / 1000}s; closing their connections`)
            server.closeAllConnections()
        }
        await StopStatusMonitor()
        await CloseQueue({ force: true })
        await DBClose()
        await RedisClose()
    } catch (e) {
        console.error("Graceful terminate error", e)
        process.exit(1)
    }

    clearTimeout(tm)
    process.exit(failedWhileTerminating && exitCode === 0 ? 1 : exitCode)
}

process.on("SIGTERM", async () => {
    console.info("[SIGTERM]", "Received, shutting down gracefully...")
    await gracefulTerminate(0)
})

process.on("SIGINT", async () => {
    console.info("[SIGINT]", "Received, shutting down gracefully...")
    await gracefulTerminate(0)
})

// Uncaught exceptions outside a tenant context are recorded in the default tenant's (db.yaml) table (or only logged without it)
process.on("uncaughtException", async (e) => {
    console.error("[Uncaught Exception]", e instanceof Error ? e.stack : e)
    await RecordTileServerError(e)
    await gracefulTerminate(1)
})

process.on("unhandledRejection", (reason) => {
    console.error("[Unhandled Rejection]", reason instanceof Error ? reason.stack : reason)
    void RecordTileServerError(reason)
})
