import { existsSync } from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { Job } from "bullmq"
import { Redis } from "ioredis"
import _ from "ansuko"
import clc from "cli-color"
import { AnyObject, DBOptions } from "kazamap-shared/types"
import { AbandonAllDbWork, DEFAULT_TENANT, HasRenderConnection, RegisterTenant, RenderClient, RenderConnectionUser, RunInTenant, UnregisterTenant } from "kazamap-shared/helpers/db"
import { Client as RedisClient, Delete as RedisDelete, Eval as RedisEval, Get as RedisGet, Keys as RedisKeys, Set as RedisSet, SetIfAbsent as RedisSetIfAbsent, ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { Get as ConfigGet, Peek as ConfigPeek } from "kazamap-shared/helpers/config"
import { CheckDbVersion } from "@src/migrate"
import { ForgetDbVersionState, ResetDbVersionCheck } from "@src/gateway/db_version"
import { ApplyServersReload, HasServersChanges, PlanServersReload, ServedTenants, ServersReloadPlan } from "./servers"
import { PauseWorkers, RemoveUntaggedTenantJobs, ResumeWorkers, SyncPeriodicTasks, PeriodicTasksStarted } from "./queue"
import { PurgeAllCachedTiles, PurgeCachedLayer } from "./local_cache"
import { DeleteLayerMeta, PurgeAllLayerMeta } from "./layer_meta"
import { PROCESS_STARTED_AT, ShortError, TASK_STATUS_KEY_PREFIX, TaskId } from "./task"
import { PullServersYaml } from "./servers_source"

/**
 * Restart and reload. The admin CLI (`kazamap-tile reload`, `restart`) places a request in Redis (redis-tile) and notifies over pub/sub
 * (pub/sub plus a request key), and each task (tile-server process) runs the connection check, draining and switch on its own.
 * - reload: rereads servers.yaml without replacing the process. Adds sets for added tenants, removes those of removed tenants and
 *   replaces those of changed tenants. Delivery for unchanged tenants does not stop. Draining only waits for running jobs of tenants
 *   being removed or switched (other tenants' jobs keep running)
 * - restart: drains, then exits the process (docker restart or the ECS service brings it back). One task at a time through a Redis lock,
 *   so not every task goes down at once. After the lock holder has restarted, a task that has recovered (its first status check after
 *   startup is not down) releases the lock. If none recovers, the lock expires
 * - One request per kind (reload, restart). They run one at a time (reload first at the same time). Requests placed before startup
 *   are not run (startup already read servers.yaml and the env)
 * - restart runs the task that ran the CLI (last_task) last, so the CLI can wait for the result (that task restarts after the others are back)
 * - Forced restarts do not save the queue elsewhere (the queue stays in Redis)
 * SECURITY (control): anyone who can write to Redis can place requests; Redis is assumed to be writable only by administrators.
 */

export type ControlKind = "reload" | "restart"
const CONTROL_KINDS: ControlKind[] = ["reload", "restart"]

/** A request placed by the CLI */
export interface ControlRequest {
    id: string
    kind: ControlKind
    /** When to run (ISO; the time it was placed for immediate requests) */
    at: string
    /**
     * Maximum seconds to wait for draining. After it, reload switches without waiting for running jobs, and restart releases them
     * (back to the queue) and exits
     */
    timeout_sec: number
    /** Do not wait (release running jobs). The connection check still runs */
    force: boolean
    requested_at: string
    /** Tasks that had results in Redis when it was placed (the last restart task waits for the others) */
    tasks?: string[]
    /** The task restarted last (the one that ran the CLI, so it does not go down while the CLI waits for the result) */
    last_task?: string
    /** SHA-256 of the servers.yaml contents the CLI checked (ServersDigest). check_failed if what a task rereads differs */
    servers_sha256?: string
}

export type ControlResultKind = "applied" | "unchanged" | "check_failed" | "failed" | "cancelled" | "restarting"

/** Each task's result (tile-control:result:<task> in Redis, and the status) */
export interface ControlResult {
    id: string
    kind: ControlKind
    task: string
    result: ControlResultKind
    at: string
    /** Why the check failed, and so on. SECURITY (secrets): never includes connection targets or passwords */
    detail?: string
    changes?: Pick<ServersReloadPlan, "added" | "removed" | "retargeted" | "reconnected" | "retagged">
    /** The wait limit passed (switched or released without waiting) */
    timed_out?: boolean
    /** Number of running jobs released (moved back to the queue) by restart */
    released_jobs?: number
}

export interface ControlState {
    state: "idle" | "scheduled" | "waiting_others" | "checking" | "waiting_lock" | "draining" | "applying"
    /** The request running now, or the next one */
    request: Pick<ControlRequest, "id" | "kind" | "at"> | null
    /** Requests waiting for their time on this task (excluding the running one) */
    scheduled: Pick<ControlRequest, "id" | "kind" | "at">[]
    last: ControlResult | null
}

export interface ControlHooks {
    /**
     * Startup work for added or switched tenants (wait for the version, DB setup warnings, generation reconcile; startTenant in app.ts)
     */
    startTenant: (tenant: string) => Promise<void>
    /** restart: exits the process (closes the workers without waiting for running jobs) */
    terminate: () => Promise<void>
    /** Whether this process has recovered, for releasing the restart lock (the first status check is done and not down) */
    healthy: () => boolean
}

/** Request key (per kind) */
const requestKey = (kind: ControlKind): string => `tile-control:request:${kind}`
const RESULT_KEY_PREFIX = "tile-control:result:"
const RESTART_LOCK_KEY = "tile-control:restart-lock"
/** How long results are kept (shown by the CLI's status) */
const RESULT_TTL_SEC = 24 * 3600
/** Extra time added to the wait limit for the restart lock's expiry, so a task that never recovers does not block others' restarts forever */
export const RESTART_LOCK_EXTRA_SEC = 300
const LOCK_RETRY_MS = 2_000
const DRAIN_POLL_MS = 250
/** Default wait limit (seconds) */
export const DEFAULT_CONTROL_TIMEOUT_SEC = 600

/** The pub/sub channel, prefixed with REDIS_PREFIX like the keys (the same way as withPrefix in shared/helpers/redis.ts) */
const channel = (): string => `${process.env.REDIS_PREFIX ?? ""}tile-control`

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// ---- Running jobs (waited for by draining, released by restart) ----

interface ActiveJob { job: Job, token?: string, tenant: string | null }
const activeJobs = new Set<ActiveJob>()

/** Runs a job's work while counting it as running (runJob in app.ts, periodic tasks). tenant null means a periodic task (all tenants) */
export const TrackJob = async <T>(job: Job, token: string | undefined, tenant: string | null, fn: () => Promise<T>): Promise<T> => {
    const entry: ActiveJob = { job, token, tenant }
    activeJobs.add(entry)
    try {
        return await fn()
    } finally {
        activeJobs.delete(entry)
    }
}

/**
 * Tenants being removed or switched by reload (during draining and switching). Their jobs are delayed instead of run when picked up
 * (runJob in app.ts). Only these tenants are held, so a long job does not stop every tenant's jobs for up to --timeout
 */
const holdingTenants = new Set<string>()

/** Whether the tenant's jobs are delayed during a reload */
export const IsTenantHeld = (tenant: string): boolean => holdingTenants.has(tenant)

/** Waits until no running job matches. false when the limit passes or it is cancelled */
const waitJobs = async (match: (j: ActiveJob) => boolean, deadline: number, run?: Running): Promise<boolean> => {
    while ([...activeJobs].some(match)) {
        if (run?.cancelled || Date.now() >= deadline) { return false }
        await sleep(DRAIN_POLL_MS)
    }
    return true
}

/**
 * Stops this process's workers from taking new jobs and waits for running ones until deadline (restart, SIGTERM).
 * false when the limit passes or it is cancelled
 */
const drainJobs = async (deadline: number, run?: Running): Promise<boolean> => {
    await PauseWorkers()
    return waitJobs(() => true, deadline, run)
}

/**
 * Moves running jobs back to the queue (their locks are released too). Jobs that cannot be moved are requeued by BullMQ's stalled
 * mechanism. Returns how many were moved.
 * SECURITY (double execution): if any job was running (moved back or not), all of this process's DB work is stopped (AbandonAllDbWork; requests still being
 * finished stop too). Otherwise a handler could keep writing to the DB for up to the limit plus 10 seconds while another task runs the
 * same job. Rows of a stopped job stay in the building state and the task that picks it up runs it again.
 * Only called when the process exits (restart, SIGTERM)
 */
const releaseJobs = async (): Promise<number> => {
    let released = 0
    const running = activeJobs.size
    for (const { job, token } of activeJobs) {
        await job.moveToWait(token).then(() => { released++ }, e => console.warn("[CONTROL]", "failed to move a running job back to the queue", job.id, ShortError(e)))
    }
    // Nothing is stopped when there were no jobs, so requests still being finished are not affected
    if (running === 0) { return released }
    const cancelled = await AbandonAllDbWork().catch(() => 0)
    if (cancelled > 0) { console.log("[CONTROL]", `cancelled ${cancelled} running statement(s) before stopping`) }
    return released
}

/**
 * Before exiting (SIGTERM), stops the workers, waits for running jobs until deadline and moves the rest back to the queue
 * (another task or the restarted process picks them up at once; otherwise they would not run until considered stalled)
 */
export const DrainAndReleaseJobs = async (deadline: number): Promise<{ drained: boolean, released: number }> => {
    const drained = await drainJobs(deadline)
    return { drained, released: await releaseJobs() }
}

// ---- Task side ----

interface Running {
    req: ControlRequest
    phase: ControlState["state"]
    cancelled: boolean
    /** Timer while waiting for the time (cleared when it fires) */
    timer?: NodeJS.Timeout
}

let hooks: ControlHooks | null = null
let subscriber: Redis | null = null
/** Requests (one per kind) */
const scheduled = new Map<ControlKind, Running>()
/** The request running now (one at a time) */
let executing: Running | null = null
let last: ControlResult | null = null
const handled = new Set<string>()

/** Run order: earliest time first, reload first at the same time */
const byTurn = (a: Running, b: Running): number =>
    Date.parse(a.req.at) - Date.parse(b.req.at) || CONTROL_KINDS.indexOf(a.req.kind) - CONTROL_KINDS.indexOf(b.req.kind)
const brief = (req: ControlRequest) => _.pick(req, ["id", "kind", "at"]) as Pick<ControlRequest, "id" | "kind" | "at">

/** State on this task (TaskReport.control in the status, control in the HTTP details) */
export const ControlSnapshot = (): ControlState => {
    const waiting = [...scheduled.values()].filter(r => r !== executing).sort(byTurn)
    const current = executing ?? waiting[0]
    return {
        state: executing?.phase ?? (waiting.length > 0 ? "scheduled" : "idle"),
        request: current ? brief(current.req) : null,
        scheduled: waiting.map(r => brief(r.req)),
        last,
    }
}

/**
 * Starts accepting requests (at tile-server startup, alongside the workers). Does nothing without Redis (redis.yaml), since reload and
 * restart are delivered through Redis
 */
export const StartControl = async (h: ControlHooks): Promise<void> => {
    if (hooks || !RedisValidConfig()) { return }
    hooks = h
    subscriber = (await RedisClient()).duplicate()
    let lastError = ""
    subscriber.on("error", (e: Error) => {
        // The same error repeats while reconnecting, so log only when it changes
        if (e?.message !== lastError) { console.warn("[CONTROL]", "subscriber error", ShortError(e)) }
        lastError = e?.message ?? ""
    })
    subscriber.on("message", (_ch: string, message: string) => { void onMessage(message) })
    // After reconnecting, pick up requests from while disconnected (pub/sub drops messages while disconnected)
    subscriber.on("ready", () => { lastError = ""; void pickUp() })
    await subscriber.subscribe(channel())
    await pickUp()
    void releaseRestartLockWhenHealthy()
}

/** Stops accepting requests (when the process exits). Requests still waiting are not run */
export const StopControl = async (): Promise<void> => {
    for (const run of scheduled.values()) {
        if (run.timer) { clearTimeout(run.timer) }
        run.cancelled = true
    }
    await subscriber?.quit().catch(() => undefined)
    subscriber = null
}

const onMessage = async (message: string): Promise<void> => {
    const msg = _.parseJSON(message) as { type?: string, id?: string } | null
    if (msg?.type === "request") { return pickUp() }
    if (msg?.type === "purge") { return runPurge(msg as PurgeMessage) }
    if (msg?.type !== "cancel") { return }
    const run = [...scheduled.values()].find(r => r.req.id === msg.id)
    if (!run) { return }
    // Not cancelled once the switch has started (applying)
    if (run.phase === "applying") { return }
    run.cancelled = true
    // Requests still waiting for their time end here (a running one ends when the runner sees the cancel)
    if (run !== executing) {
        if (run.timer) { clearTimeout(run.timer) }
        await finish(run, { result: "cancelled" })
    }
}

/** Maximum wait limit in seconds (one day) */
const MAX_CONTROL_TIMEOUT_SEC = 86_400

/**
 * The first shape error of a request, or undefined. Without this, a non-numeric timeout_sec would never finish draining and an
 * unreadable at would run at once (not severe, since only administrators are assumed to write to Redis)
 */
const requestShapeError = (req: AnyObject, kind: ControlKind): string | undefined => {
    if (typeof req.id !== "string" || !req.id) { return "id" }
    if (req.kind !== kind) { return "kind" }
    if (typeof req.at !== "string" || Number.isNaN(Date.parse(req.at))) { return "at" }
    if (typeof req.requested_at !== "string" || Number.isNaN(Date.parse(req.requested_at))) { return "requested_at" }
    if (!Number.isInteger(req.timeout_sec) || req.timeout_sec < 0 || req.timeout_sec > MAX_CONTROL_TIMEOUT_SEC) { return "timeout_sec" }
    if (typeof req.force !== "boolean") { return "force" }
    if (!_.isNil(req.tasks) && !(_.isArray(req.tasks) && req.tasks.every(t => typeof t === "string"))) { return "tasks" }
    if (!_.isNil(req.last_task) && typeof req.last_task !== "string") { return "last_task" }
    if (!_.isNil(req.servers_sha256) && !/^[0-9a-f]{64}$/.test(String(req.servers_sha256))) { return "servers_sha256" }
    return undefined
}

/** Reads the requests and schedules those not yet run (placed after this process started) for their time */
const pickUp = async (): Promise<void> => {
    for (const kind of CONTROL_KINDS) {
        const raw = await RedisGet(requestKey(kind)).catch(e => { console.warn("[CONTROL]", "failed to read the request", ShortError(e)); return null })
        if (!raw || handled.has(String(raw.id)) || scheduled.has(kind)) { continue }
        const shapeError = requestShapeError(raw, kind)
        if (shapeError) {
            handled.add(String(raw.id))
            console.error("[CONTROL]", clc.red(`ignored a malformed ${kind} request (${shapeError}); put it again with kazamap-tile ${kind}`))
            continue
        }
        const req = raw as ControlRequest
        handled.add(req.id)
        if (Date.parse(req.requested_at) < PROCESS_STARTED_AT) { continue }
        const run: Running = { req, phase: "scheduled", cancelled: false }
        scheduled.set(kind, run)
        const delay = Math.max(0, Date.parse(req.at) - Date.now())
        if (delay > 0) { console.log("[CONTROL]", `${req.kind} ${req.id} is scheduled at ${req.at}`) }
        run.timer = setTimeout(() => {
            run.timer = undefined
            void runDue()
        }, delay)
        run.timer.unref()
    }
}

/** Runs due requests one at a time */
const runDue = async (): Promise<void> => {
    if (executing) { return }
    for (;;) {
        const due = [...scheduled.values()].filter(r => !r.timer && !r.cancelled).sort(byTurn)[0]
        if (!due) { return }
        executing = due
        try {
            await execute(due)
        } finally {
            executing = null
        }
    }
}

const execute = async (run: Running): Promise<void> => {
    try {
        const r = run.req.kind === "reload" ? await runReload(run) : await runRestart(run)
        if (r) { await finish(run, r) }
    } catch (e) {
        console.error("[CONTROL]", `${run.req.kind} ${run.req.id} failed`, e)
        await finish(run, { result: "failed", detail: ShortError(e) })
    }
}

/** Records the result (log, Redis, status) and makes room for the next request */
const finish = async (run: Running, r: Omit<ControlResult, "id" | "kind" | "task" | "at">): Promise<void> => {
    const result: ControlResult = { id: run.req.id, kind: run.req.kind, task: await TaskId(), at: new Date().toISOString(), ...r }
    last = result
    if (scheduled.get(run.req.kind) === run) { scheduled.delete(run.req.kind) }
    const line = `${run.req.kind} ${run.req.id}: ${r.result}${r.detail ? ` (${r.detail})` : ""}${r.timed_out ? " (timed out; did not wait for the running jobs)" : ""}`
    if (r.result === "check_failed" || r.result === "failed") { console.error("[CONTROL]", clc.red(line)) } else { console.log("[CONTROL]", line) }
    await RedisSet(`${RESULT_KEY_PREFIX}${result.task}`, result, RESULT_TTL_SEC).catch(e => console.warn("[CONTROL]", "failed to write the result", ShortError(e)))
}

/** JSON with sorted keys (the same contents give the same string regardless of formatting or key order) */
const canonicalJson = (v: unknown): string => {
    if (_.isArray(v)) { return `[${v.map(canonicalJson).join(",")}]` }
    if (_.isPlainObject(v)) {
        return `{${Object.keys(v as AnyObject).sort().map(k => `${JSON.stringify(k)}:${canonicalJson((v as AnyObject)[k])}`).join(",")}}`
    }
    return JSON.stringify(v ?? null)
}

/**
 * SHA-256 of the servers.yaml contents (the parsed YAML, `${...}` not expanded). The CLI puts it in the request and each task compares
 * it with what it rereads
 */
export const ServersDigest = (raw: unknown): string => createHash("sha256").update(canonicalJson(raw)).digest("hex")

/** The new servers.yaml contents. If missing, {} (no tenants) for restart and an error for reload. An error if present but unreadable */
const readServersYaml = (kind: ControlKind): unknown | string => {
    const raw = ConfigPeek("servers")
    if (raw !== false) { return raw }
    const exists = existsSync(path.resolve(process.env.CONFIG_DIR ?? "", "servers.yaml"))
    if (!exists && kind === "restart") { return {} }
    return exists ? "servers.yaml is empty or invalid YAML" : "servers.yaml is missing (to remove every tenant, write {})"
}

/**
 * SECURITY (tenant isolation, connection check): checks added and changed tenants with the new settings (the version matches, the render user
 * connects). The set is registered under a temporary name (`reload-check:<name>`), which does not fit the tenant name pattern and so cannot
 * be reached from requests, and removed afterwards
 */
const checkPlanned = async (plan: ServersReloadPlan): Promise<string[]> => {
    const failures: string[] = []
    for (const name of [...plan.added, ...plan.retargeted, ...plan.reconnected]) {
        const tmp = `reload-check:${name}:${randomUUID()}`
        RegisterTenant(tmp, plan.planned.get(name)!.db as DBOptions)
        try {
            const problem = await RunInTenant(tmp, async () => {
                const v = await CheckDbVersion()
                if (v.status !== "ok") { return `version ${v.status} (run kazamap-tile tenant setup ${name} or migrate --tenant ${name})` }
                if (HasRenderConnection()) {
                    if (!RenderConnectionUser()) { return "render has no user" }
                    const c = await RenderClient()
                    c.release()
                }
                return null
            })
            if (problem) { failures.push(`tenant "${name}": ${problem}`) }
        } catch (e) {
            failures.push(`tenant "${name}": cannot connect (${ShortError(e)})`)
        } finally {
            UnregisterTenant(tmp)
        }
    }
    return failures
}

/** Check before running a request (validating servers.yaml and connecting added and changed tenants). Returns the reason if it fails */
const checkServers = async (run: Running): Promise<{ plan: ServersReloadPlan } | { detail: string }> => {
    run.phase = "checking"
    // With SSM, fetch the value the operator rewrote before reading (nothing changes if it cannot be fetched)
    const pulled = await PullServersYaml().then(() => null, e => (e as Error).message)
    if (pulled) { return { detail: pulled } }
    const raw = readServersYaml(run.req.kind)
    if (typeof raw === "string") { return { detail: raw } }
    // Same contents as the CLI checked? (catches edits after the CLI's check or a changed SSM value; within one task the same contents
    // are checked and applied)
    if (run.req.servers_sha256 && ServersDigest(raw) !== run.req.servers_sha256) {
        return { detail: `servers.yaml differs from the one kazamap-tile ${run.req.kind} checked (it was changed after the check); run it again` }
    }
    const plan = PlanServersReload(raw)
    if (!_.isEmpty(plan.errors)) { return { detail: plan.errors.join("; ") } }
    const failures = await checkPlanned(plan)
    if (!_.isEmpty(failures)) { return { detail: failures.join("; ") } }
    return { plan }
}

/**
 * Drops a removed tenant's tile and metadata caches and its version check state (before removing its set, in the tenant's context).
 * Queued jobs are kept: they fail with unknown_tenant when run and are visible in queue list
 */
const forgetTenant = async (): Promise<void> => {
    await PurgeAllCachedTiles().catch(e => console.warn("[CONTROL]", "purge tile cache failed", ShortError(e)))
    await PurgeAllLayerMeta().catch(e => console.warn("[CONTROL]", "purge layer meta failed", ShortError(e)))
    ForgetDbVersionState()
}

/**
 * SECURITY (tenant isolation): drops a switched tenant's caches of the old DB and resets its version check (after replacing its set,
 * in the tenant's context). Jobs queued for the old connection are kept: their tag differs, so they fail with tenant_target_changed
 * when run (runJob in app.ts). Jobs without a tag (queued by an older version) are deleted, since it is unknown which DB they belong to
 */
const retargetTenant = async (): Promise<void> => {
    ResetDbVersionCheck()
    await PurgeAllCachedTiles().catch(e => console.warn("[CONTROL]", "purge tile cache failed", ShortError(e)))
    await PurgeAllLayerMeta().catch(e => console.warn("[CONTROL]", "purge layer meta failed", ShortError(e)))
    await RemoveUntaggedTenantJobs()
}

/**
 * SECURITY (tenant isolation): runs a reload. Changes nothing if the check fails. Waits for running jobs of removed and switched tenants
 * (not with --force or after the limit), then switches. While draining, only jobs of removed and changed tenants are delayed (IsTenantHeld);
 * while switching, this task's workers take no new jobs, so jobs queued with the old settings never run with the new set
 * (runJob in app.ts also checks the job's connection tag)
 */
const runReload = async (run: Running): Promise<Omit<ControlResult, "id" | "kind" | "task" | "at"> | null> => {
    const checked = await checkServers(run)
    if ("detail" in checked) { return { result: "check_failed", detail: checked.detail } }
    const { plan } = checked
    if (!HasServersChanges(plan)) { return { result: "unchanged" } }
    if (run.cancelled) { return { result: "cancelled" } }

    const affected = [...plan.removed, ...plan.retargeted]
    for (const name of affected) { holdingTenants.add(name) }
    try {
        let timedOut = false
        if (!_.isEmpty(affected)) {
            run.phase = "draining"
            const deadline = run.req.force ? Date.now() : Date.now() + run.req.timeout_sec * 1000
            timedOut = !await waitJobs(j => j.tenant !== null && affected.includes(j.tenant), deadline, run) && !run.req.force
            if (run.cancelled) { return { result: "cancelled" } }
        }
        // All workers are paused only during the switch (a few seconds)
        await PauseWorkers()
        try {
            return await applyReload(run, plan, timedOut)
        } finally {
            ResumeWorkers()
        }
    } finally {
        for (const name of affected) { holdingTenants.delete(name) }
    }
}

/**
 * The switch of a reload (second half of runReload, after the workers are paused). Cleanup after the registry changes (retargetTenant)
 * catches errors per tenant, and startup work for added and changed tenants (startTenant) always runs: otherwise one failure would report
 * failed although the registry had already changed, and startTenant would not run. Tenants whose cleanup failed are named in detail
 */
const applyReload = async (run: Running, plan: ServersReloadPlan, timedOut: boolean): Promise<Omit<ControlResult, "id" | "kind" | "task" | "at">> => {
    run.phase = "applying"
    // Removed tenants are handled before their sets are removed (needs the tenant context). Tenants with invalid settings (no set)
    // are just removed from the registry
    for (const name of plan.removed) {
        await _.swallow(() => RunInTenant(name, forgetTenant))
    }
    await ApplyServersReload(plan)
    const failedCleanups: string[] = []
    for (const name of plan.retargeted) {
        await RunInTenant(name, retargetTenant).catch(e => {
            console.error("[CONTROL]", `tenant "${name}": cleanup after the DB was changed failed`, ShortError(e))
            failedCleanups.push(name)
        })
    }
    // Tenants whose connection settings alone changed are rerun too (rechecks the render user and role_mode in WarnDbSetup), so fixing
    // the render password does not leave them on the main connection
    for (const name of [...plan.added, ...plan.retargeted, ...plan.reconnected]) { void hooks?.startTenant(name) }
    // Align periodic task registrations with the registry (add added tenants, remove removed ones). Processes without workers (serve)
    // do not register
    if (!_.isEmpty(plan.added) || !_.isEmpty(plan.removed)) {
        if (PeriodicTasksStarted()) {
            await SyncPeriodicTasks(ServedTenants()).catch(e => {
                console.error("[CONTROL]", "failed to update the periodic tasks", ShortError(e))
                failedCleanups.push("(periodic tasks)")
            })
        }
    }
    return {
        result: "applied",
        changes: _.pick(plan, ["added", "removed", "retargeted", "reconnected", "retagged"]),
        ...(timedOut ? { timed_out: true } : {}),
        ...(_.isEmpty(failedCleanups) ? {} : { detail: `cleanup failed for tenants: ${failedCleanups.join(", ")}` }),
    }
}

/**
 * Runs a restart. Does not exit if the check (of the servers.yaml the new process will read) fails. Waits for the lock (one task at a time),
 * waits for running jobs (with --force or after the limit, releases them back to the queue), then exits the process
 */
const runRestart = async (run: Running): Promise<Omit<ControlResult, "id" | "kind" | "task" | "at"> | null> => {
    const checked = await checkServers(run)
    if ("detail" in checked) { return { result: "check_failed", detail: checked.detail } }
    const task = await TaskId()
    // The task that ran the CLI goes last (waits until the others are back, so it does not go down while the CLI waits)
    if (run.req.last_task === task) {
        run.phase = "waiting_others"
        while (!(await RestartProgress(run.req, task)).done) {
            if (run.cancelled) { return { result: "cancelled" } }
            await sleep(LOCK_RETRY_MS)
        }
    }
    run.phase = "waiting_lock"
    const lockTtl = run.req.timeout_sec + RESTART_LOCK_EXTRA_SEC
    const myLock: RestartLockValue = { task, request_id: run.req.id, at: new Date().toISOString() }
    while (!await RedisSetIfAbsent(RESTART_LOCK_KEY, myLock, lockTtl)) {
        if (run.cancelled) { return { result: "cancelled" } }
        await sleep(LOCK_RETRY_MS)
    }
    run.phase = "draining"
    const deadline = run.req.force ? Date.now() : Date.now() + run.req.timeout_sec * 1000
    const drained = await drainJobs(deadline, run)
    if (run.cancelled) {
        ResumeWorkers()
        // Delete only our own lock (never a lock another task took after ours expired)
        await RedisEval(DELETE_LOCK_IF_SAME_SCRIPT, [RESTART_LOCK_KEY], [myLock.task, myLock.request_id, myLock.at]).catch(() => undefined)
        return { result: "cancelled" }
    }
    // Release: move running jobs back to the queue
    const released = await releaseJobs()
    await finish(run, { result: "restarting", released_jobs: released, ...(!drained && !run.req.force ? { timed_out: true } : {}) })
    await hooks!.terminate()
    return null
}

/** Deletes the lock only if its value is the same (never a lock another task retook between reading and deleting) */
const DELETE_LOCK_IF_SAME_SCRIPT = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local ok, o = pcall(cjson.decode, v)
if ok and o.task == ARGV[1] and o.request_id == ARGV[2] and o.at == ARGV[3] then return redis.call('DEL', KEYS[1]) end
return 0`

/**
 * Whether the lock holder has finished restarting: it came back under the same name (status start time after the lock), or it left
 * a restarting result for that request and disappeared (its status key expired, as when ECS replaces it with a task of another name)
 */
const lockHolderDone = async (lock: RestartLockValue): Promise<boolean> => {
    const [live, results] = await Promise.all([LiveTasks(), ControlResults()])
    const holder = live.find(l => l.task === lock.task)
    if (holder && Date.parse(holder.started_at) > Date.parse(lock.at)) { return true }
    const r = results[lock.task]
    return !holder && r?.id === lock.request_id && r.result === "restarting"
}

/**
 * SECURITY (availability): releases the restart lock once recovered. Only a lock taken before this process started, whose holder has
 * finished restarting (lockHolderDone), is released, and only after comparing the value (Lua). When changing: do not release on
 * "started after the lock and recovered" alone, or an unrelated task started by a scale-out could release it while the holder is still
 * draining, and two tasks could restart at once.
 * If the holder disappears without a restarting result, the lock expires
 */
const releaseRestartLockWhenHealthy = async (): Promise<void> => {
    const lock = await RestartLock().catch(() => null)
    if (!lock || Date.parse(String(lock.at)) >= PROCESS_STARTED_AT) { return }
    while (!hooks?.healthy()) {
        if (!subscriber) { return }
        await sleep(LOCK_RETRY_MS)
    }
    for (;;) {
        if (!subscriber) { return }
        const now = await RestartLock().catch(() => null)
        if (!now || now.at !== lock.at || now.task !== lock.task || now.request_id !== lock.request_id) { return }
        if (await lockHolderDone(lock).catch(() => false)) { break }
        await sleep(LOCK_RETRY_MS)
    }
    const deleted = await RedisEval(DELETE_LOCK_IF_SAME_SCRIPT, [RESTART_LOCK_KEY], [lock.task, lock.request_id, lock.at]).catch(() => 0)
    if (deleted) { console.log("[CONTROL]", `released the restart lock of ${lock.task} (it has restarted and this process is up)`) }
}

// ---- Cache clear ----

/**
 * Cache clear message (`POST /control/cache/clear` from the admin tool). Each task has its own tile cache (LocalFS, memory), so all tasks
 * are notified over pub/sub and each clears its own. No request is stored: messages sent while a task is disconnected are lost, and that
 * task's cache stays until evicted oldest first by its limit
 */
interface PurgeMessage {
    type: "purge"
    id: string
    /** null means all tenants (the default tenant and those in servers.yaml) */
    tenant: string | null
    /** null means the whole tenant */
    layer_id: string | null
}

/** Tenants this process serves: the default tenant if db.yaml exists, and the valid tenants in servers.yaml */
const knownTenants = (): string[] => [...(ConfigGet("db") ? [DEFAULT_TENANT] : []), ...ServedTenants()]

/** On a message, clears this task's tile cache and layer metadata. One tenant's failure does not stop the others */
const runPurge = async (msg: PurgeMessage): Promise<void> => {
    const tenants = msg.tenant === null ? knownTenants() : knownTenants().filter(t => t === msg.tenant)
    for (const tenant of tenants) {
        await RunInTenant(tenant, async () => {
            if (msg.layer_id) {
                await PurgeCachedLayer(msg.layer_id)
                await DeleteLayerMeta(msg.layer_id)
                return
            }
            await PurgeAllCachedTiles()
            await PurgeAllLayerMeta()
        }).catch(e => console.warn("[CONTROL]", `cache clear ${msg.id}: tenant "${tenant}" failed`, ShortError(e)))
    }
    console.log("[CONTROL]", `cache clear ${msg.id}: ${msg.layer_id ? `layer ${msg.layer_id} of ` : ""}${tenants.length > 0 ? tenants.join(", ") : "(no matching tenant)"}`)
}

/** Notifies all tasks of a cache clear. Returns how many received it (the receiver count of Redis PUBLISH) */
export const PublishCacheClear = async (tenant: string | null, layerId: string | null): Promise<{ id: string, delivered: number }> => {
    const msg: PurgeMessage = { type: "purge", id: randomUUID(), tenant, layer_id: layerId }
    const delivered = await (await RedisClient()).publish(channel(), _.jsonStringify(msg))
    return { id: msg.id, delivered }
}

// ---- CLI side ----

/** Whether a request is done: every task with results in Redis has a result for it or started after it */
export const ControlRequestDone = async (req: ControlRequest): Promise<boolean> => {
    const [tasks, results] = await Promise.all([LiveTasks(), ControlResults()])
    return tasks.every(t => results[t.task]?.id === req.id || Date.parse(t.started_at) > Date.parse(req.requested_at))
}

/** The request of that kind, or null */
export const GetControlRequest = async (kind: ControlKind): Promise<ControlRequest | null> => (await RedisGet(requestKey(kind))) as ControlRequest | null

/** All requests, in run order */
export const GetControlRequests = async (): Promise<ControlRequest[]> =>
    (_.compact(await Promise.all(CONTROL_KINDS.map(GetControlRequest))) as ControlRequest[])
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || CONTROL_KINDS.indexOf(a.kind) - CONTROL_KINDS.indexOf(b.kind))

/** Places a request and notifies each task. null if a request of that kind already exists (nothing changes) */
export const PutControlRequest = async (req: Omit<ControlRequest, "id" | "requested_at">): Promise<ControlRequest | null> => {
    const full: ControlRequest = { ...req, id: randomUUID(), requested_at: new Date().toISOString() }
    const restarts = full.kind === "restart" ? Math.max(1, full.tasks?.length ?? 1) : 1
    const ttl = Math.max(0, Math.ceil((Date.parse(full.at) - Date.now()) / 1000)) + (full.timeout_sec + RESTART_LOCK_EXTRA_SEC) * restarts + 300
    if (!await RedisSetIfAbsent(requestKey(full.kind), full, ttl)) { return null }
    await (await RedisClient()).publish(channel(), _.jsonStringify({ type: "request", id: full.id }))
    return full
}

/** Deletes a request (done or cancelled). cancel: notifies each task of the cancel (tasks that have started switching do not cancel) */
export const ClearControlRequest = async (req: Pick<ControlRequest, "id" | "kind">, { cancel = false }: { cancel?: boolean } = {}): Promise<void> => {
    const now = await GetControlRequest(req.kind)
    if (now?.id === req.id) { await RedisDelete(requestKey(req.kind)) }
    if (cancel) { await (await RedisClient()).publish(channel(), _.jsonStringify({ type: "cancel", id: req.id })) }
}

/** Name and start time of each task with results in Redis (tile-status:task:* in the status) */
export const LiveTasks = async (): Promise<{ task: string, started_at: string }[]> => {
    const keys = await RedisKeys(`${TASK_STATUS_KEY_PREFIX}*`)
    const reports = await Promise.all(keys.map(k => RedisGet(k).catch(() => null)))
    return (_.compact(reports) as { task: string, started_at: string }[]).map(r => _.pick(r, ["task", "started_at"]) as { task: string, started_at: string })
}

/**
 * Progress of a restart, excluding the last task (except). A task is done when it has a result for the request or no process of it
 * started before the request remains (restarted or gone). Not done while any task holds the lock (restarted but not yet recovered).
 * The lock the last task took for this same request does not count: it takes the lock only after the others are done, and a caller
 * that polls later than it would otherwise wait until that lock is released or expires
 */
export const RestartProgress = async (req: ControlRequest, except?: string): Promise<{ done: boolean, results: Record<string, ControlResult | null> }> => {
    const [live, results, lock] = await Promise.all([LiveTasks(), ControlResults(), RestartLock()])
    const others = (req.tasks ?? []).filter(t => t !== except)
    const finished = (t: string) => results[t]?.id === req.id
        || !live.some(l => l.task === t && Date.parse(l.started_at) <= Date.parse(req.requested_at))
    return {
        done: (!lock || (lock.task === except && lock.request_id === req.id)) && others.every(finished),
        results: Object.fromEntries(others.map(t => [t, results[t]?.id === req.id ? results[t] : null])),
    }
}

/** Each task's last result, by task name */
export const ControlResults = async (): Promise<Record<string, ControlResult>> => {
    const keys = await RedisKeys(`${RESULT_KEY_PREFIX}*`)
    const results = await Promise.all(keys.map(k => RedisGet(k).catch(() => null)))
    return Object.fromEntries((results.filter(Boolean) as unknown as ControlResult[]).map(r => [r.task, r]))
}

/** The restart lock (who is restarting), or null */
export const RestartLock = async (): Promise<RestartLockValue | null> =>
    (await RedisGet(RESTART_LOCK_KEY)) as RestartLockValue | null

interface RestartLockValue { task: string, request_id: string, at: string }
