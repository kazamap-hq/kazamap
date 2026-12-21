import { Job, Queue } from "bullmq"
import IORedis from "ioredis"
import _ from "ansuko"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { Client as RedisClient, Keys as RedisKeys, ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { RedisOptions } from "kazamap-shared/types"
import { NewBullMQConnection } from "@src/manager/bullmq"
import { DeleteAllSessions, SESSION_KEY_PATTERN } from "@src/manager/session"
import { INGEST_QUEUE_NAME, RequestIngestCancel } from "@src/manager/ingest/queue"
import { DATA_EXPORT_QUEUE_NAME, RequestDataExportCancel } from "@src/manager/data_export/queue"
import { API_QUEUE_NAMES, QueueReport, ReadApiQueueCounts, ShortError } from "@src/manager/status"

/**
 * Server admin for queues and Redis. The CLI's `kazamap queue` and `kazamap redis` call these directly when Redis is reachable, and
 * otherwise through api's `/system/queues*` and `/system/redis*` (service/system.ts).
 * Covers only api's Redis (redis.yaml) and api's queues (API_QUEUE_NAMES in status.ts). tile queues are handled by `kazamap-tile queue`
 * in the tile-server container.
 * Anything that rewrites or removes can return just counts with dryRun (the CLI shows them, asks for yes, then calls again).
 * SECURITY (secrets): results carry no values or secrets (no job data or Redis values; key names only as counts per prefix).
 */

/** Error with a reason and HTTP status, returned as is by the /system endpoints and printed by the CLI */
export class ServerAdminError extends Error {
    constructor(readonly reason: string, readonly statusCode: number, message: string) {
        super(message)
    }
}

export const ADMIN_QUEUE_NAMES: readonly string[] = API_QUEUE_NAMES

/** States for list (the values --state accepts) */
export const QUEUE_LIST_STATES = ["active", "waiting", "prioritized", "delayed", "paused", "waiting-children", "failed", "completed"] as const
export type QueueListState = typeof QUEUE_LIST_STATES[number]

/** clean kinds and the states they remove (active jobs only with active; same shape as kazamap-tile queue clean for tile) */
export const QUEUE_CLEAN_STATES = {
    failed: ["failed"],
    completed: ["completed"],
    waiting: ["waiting", "prioritized", "delayed", "paused", "waiting-children"],
    all: ["waiting", "prioritized", "delayed", "paused", "waiting-children", "failed", "completed"],
    active: ["active"],
} as const satisfies Record<string, readonly QueueListState[]>
export type QueueCleanKind = keyof typeof QUEUE_CLEAN_STATES
export const QUEUE_CLEAN_KINDS = Object.keys(QUEUE_CLEAN_STATES) as QueueCleanKind[]

export interface QueueJobRow {
    id: string
    name: string
    state: string
    created_at: string | null
    attempts: number
    /** Failure reason (up to 160 characters, newlines collapsed) */
    failed_reason: string | null
}

export interface QueueListResult {
    queue: string
    jobs: QueueJobRow[]
    /** Cut off at limit */
    limited: boolean
}

export interface QueueCleanResult {
    queue: string
    kind: QueueCleanKind
    states: string[]
    /** Jobs to remove (all dryRun returns). Repeating jobs (the job scheduler's next run) are neither counted nor removed */
    matched: number
    removed: number
    /** ids of jobs that could not be removed (became active after the confirmation, or already gone) */
    failed: string[]
    /** With active, the number of imports and exports sent a cancel request (the same request as cancelling on screen; the worker stops and records canceled) */
    cancel_sent: number
    dry_run: boolean
}

export interface QueueRetryResult {
    queue: string
    job_id: string | null
    matched: number
    retried: number
    failed: string[]
    dry_run: boolean
}

export interface RedisInfoResult {
    ok: boolean
    latency_ms: number | null
    error?: string
    version: string | null
    used_memory_bytes: number | null
    maxmemory_bytes: number | null
    /** DBSIZE (everything in that db, including keys outside REDIS_PREFIX) */
    db_keys: number | null
    /** REDIS_PREFIX ("" if empty) */
    prefix: string
    /** Key counts per prefix (largest first). scanned is how many keys were counted; truncated means it stopped at the limit */
    prefixes: { prefix: string, keys: number }[]
    scanned: number
    truncated: boolean
}

export interface FlushSessionsResult {
    /** Sessions to remove or removed (including guests in the middle of signing in) */
    sessions: number
    /** Keys removed (sessions, and the per-user session sets) */
    removed_keys: number
    dry_run: boolean
}

const PAGE = 1000
/** Maximum keys counted by redis info (beyond that it stops with truncated) */
const INFO_SCAN_LIMIT = 200_000

// ---- Queues (one connection for fetching and removing jobs, separate from the counting one; closed by CloseServerAdmin) ----

let connection: IORedis | null = null
let queues: Record<string, Queue> = {}

const queueOf = (name: string): Queue => {
    if (!RedisValidConfig()) { throw new ServerAdminError("redis_not_configured", 503, "Redis is not configured (no redis.yaml in CONFIG_DIR)") }
    if (!ADMIN_QUEUE_NAMES.includes(name)) {
        throw new ServerAdminError("unknown_queue", 404, `unknown queue "${name}". The api's queues: ${ADMIN_QUEUE_NAMES.join(" | ")} (tile-server queues: kazamap-tile queue in the tile-server container)`)
    }
    connection ??= NewBullMQConnection("SERVER_ADMIN_QUEUES")
    queues[name] ??= new Queue(name, { connection })
    return queues[name]
}

/** Closes the connection (at the end of the CLI, or when api stops) */
export const CloseServerAdmin = async (): Promise<void> => {
    const handles = queues
    const c = connection
    queues = {}
    connection = null
    await Promise.all(Object.values(handles).map(q => q.close().catch(() => undefined)))
    if (c) { await c.quit().catch(() => c.disconnect()) }
}

/**
 * Pauses all of api's queues (Queue.pause writes a flag into the queue in Redis, so running api workers stop picking up new jobs too;
 * running jobs are neither stopped nor awaited). Used by balus before removing. The flag goes away with the FLUSHDB that follows,
 * so queues do not stay paused after a fresh start.
 */
export const PauseApiQueues = async (): Promise<void> => {
    for (const name of ADMIN_QUEUE_NAMES) { await queueOf(name).pause() }
}

/** Undoes PauseApiQueues (when balus's database step fails and nothing else is removed) */
export const ResumeApiQueues = async (): Promise<void> => {
    for (const name of ADMIN_QUEUE_NAMES) { await queueOf(name).resume() }
}

/** Collects jobs in those states page by page (stops at limit; same as collectJobs in kazamap-tile) */
const collectJobs = async (q: Queue, states: readonly string[], limit = Infinity): Promise<{ job: Job, state: string }[]> => {
    const out: { job: Job, state: string }[] = []
    for (const state of states) {
        for (let start = 0; out.length < limit; start += PAGE) {
            const jobs = await q.getJobs([state as never], start, start + PAGE - 1, true)
            for (const job of jobs as Job[]) {
                if (job?.id) { out.push({ job, state }) }
                if (out.length >= limit) { break }
            }
            if (jobs.length < PAGE) { break }
        }
    }
    return out
}

const rowOf = ({ job, state }: { job: Job, state: string }): QueueJobRow => ({
    id: String(job.id),
    name: job.name,
    state,
    created_at: job.timestamp ? new Date(job.timestamp).toISOString() : null,
    attempts: job.attemptsMade ?? 0,
    failed_reason: job.failedReason ? job.failedReason.replace(/\s+/g, " ").slice(0, 160) : null,
})

/** Counts per queue (the same helper as status). null if Redis is unreachable */
export const QueueCounts = async (): Promise<Record<string, QueueReport> | null> => {
    if (!RedisValidConfig()) { throw new ServerAdminError("redis_not_configured", 503, "Redis is not configured (no redis.yaml in CONFIG_DIR)") }
    return await ReadApiQueueCounts()
}

/** Jobs in a queue (by default every state except completed; state narrows to one; up to limit) */
export const ListQueueJobs = async (name: string, { state, limit = 50 }: { state?: string, limit?: number } = {}): Promise<QueueListResult> => {
    const q = queueOf(name)
    if (state !== undefined && !(QUEUE_LIST_STATES as readonly string[]).includes(state)) {
        throw new ServerAdminError("invalid_state", 400, `state must be one of ${QUEUE_LIST_STATES.join(" | ")}`)
    }
    if (!Number.isInteger(limit) || limit < 1) { throw new ServerAdminError("invalid_limit", 400, "limit must be an integer of 1 or more") }
    const states = state ? [state] : QUEUE_LIST_STATES.filter(s => s !== "completed")
    const jobs = await collectJobs(q, states, limit)
    return { queue: name, jobs: jobs.map(rowOf), limited: jobs.length >= limit }
}

/**
 * Sends a cancel request to a running import or export (same as cancelling on screen: workers in any process check every few seconds,
 * stop, and record canceled). Other jobs (gc, schedules, runs, blank basemaps, town blocks) have no such request, so nothing is sent.
 */
const sendCancel = async (queueName: string, job: Job): Promise<boolean> => {
    const data = (job.data ?? {}) as { import_id?: unknown, export_id?: unknown }
    if (queueName === INGEST_QUEUE_NAME && job.name === "ingest" && typeof data.import_id === "string") {
        await RequestIngestCancel(data.import_id)
        return true
    }
    if (queueName === DATA_EXPORT_QUEUE_NAME && job.name === "export" && typeof data.export_id === "string") {
        await RequestDataExportCancel(data.export_id)
        return true
    }
    return false
}

/**
 * Removes jobs (only counts with dryRun). Repeating jobs (the job scheduler's next run: import gc, schedule sync) are kept, since
 * removing them would stop them until api restarts.
 * With active, imports and exports first get a cancel request (their work stops), then the lock is removed and the job removed
 * (the running worker loses the lock at its next renewal and fails to record the end; jobs without a cancel request keep running).
 */
export const CleanQueue = async (name: string, kind: string, dryRun: boolean): Promise<QueueCleanResult> => {
    const q = queueOf(name)
    if (!(QUEUE_CLEAN_KINDS as string[]).includes(kind)) {
        throw new ServerAdminError("invalid_kind", 400, `kind must be one of ${QUEUE_CLEAN_KINDS.join(" | ")} (active jobs are removed only with active)`)
    }
    const k = kind as QueueCleanKind
    const states = [...QUEUE_CLEAN_STATES[k]]
    const jobs = (await collectJobs(q, states)).filter(({ job }) => !job.repeatJobKey)
    const result: QueueCleanResult = { queue: name, kind: k, states, matched: jobs.length, removed: 0, failed: [], cancel_sent: 0, dry_run: dryRun }
    if (dryRun || _.isEmpty(jobs)) { return result }
    const client = k === "active" ? await q.client : null
    for (const { job } of jobs) {
        try {
            // SECURITY (irreversible delete): removing active jobs. A locked job cannot be removed, so the lock goes first
            // (same as kazamap-tile queue clean --active)
            if (client) {
                if (await sendCancel(name, job).catch(() => false)) { result.cancel_sent++ }
                await client.del(q.toKey(`${job.id}:lock`))
            }
            await job.remove()
            result.removed++
        } catch {
            // Jobs that became active (locked) after the confirmation cannot be removed (unless active)
            result.failed.push(String(job.id))
        }
    }
    return result
}

/** Retries failed jobs (only that one with jobId; only counts with dryRun) */
export const RetryQueue = async (name: string, jobId: string | null, dryRun: boolean): Promise<QueueRetryResult> => {
    const q = queueOf(name)
    let jobs: Job[]
    if (jobId !== null) {
        const job = await q.getJob(jobId)
        if (!job || !await job.isFailed()) { throw new ServerAdminError("job_not_found", 404, `no failed job ${jobId} in queue ${name}`) }
        jobs = [job]
    } else {
        jobs = (await collectJobs(q, ["failed"])).map(j => j.job)
    }
    const result: QueueRetryResult = { queue: name, job_id: jobId, matched: jobs.length, retried: 0, failed: [], dry_run: dryRun }
    if (dryRun) { return result }
    for (const job of jobs) {
        try {
            await job.retry("failed")
            result.retried++
        } catch {
            result.failed.push(String(job.id))
        }
    }
    return result
}

// ---- Redis ----

/** One INFO field (a "key:value" line) */
const infoValue = (info: string, key: string): string | null => {
    const line = info.split(/\r?\n/).find(l => l.startsWith(`${key}:`))
    return line ? line.slice(key.length + 1).trim() : null
}

/** Key prefix (up to the first ":"; for kazamap: and bull:, up to the second ":" = kazamap:ingest, bull:ingest) */
const prefixOf = (key: string): string => {
    const parts = key.split(":")
    if (parts.length === 1) { return key }
    return ["kazamap", "bull"].includes(parts[0]) && parts.length > 2 ? `${parts[0]}:${parts[1]}:` : `${parts[0]}:`
}

/** Reachability, version, memory use and key counts (per prefix). Values are never read */
export const RedisInfo = async (): Promise<RedisInfoResult> => {
    if (!RedisValidConfig()) { throw new ServerAdminError("redis_not_configured", 503, "Redis is not configured (no redis.yaml in CONFIG_DIR)") }
    const prefix = process.env.REDIS_PREFIX ?? ""
    const empty = { version: null, used_memory_bytes: null, maxmemory_bytes: null, db_keys: null, prefix, prefixes: [], scanned: 0, truncated: false }
    const started = Date.now()
    let client
    try {
        client = await RedisClient()
        await client.ping()
    } catch (e) {
        return { ok: false, latency_ms: null, error: ShortError(e), ...empty }
    }
    const latency = Date.now() - started
    const [server, memory, dbKeys] = await Promise.all([client.info("server"), client.info("memory"), client.dbsize()])
    const counts = new Map<string, number>()
    let scanned = 0
    let truncated = false
    const stream = client.scanStream({ match: `${prefix}*`, count: 1000 })
    for await (const batch of stream) {
        for (const k of batch as string[]) {
            const p = prefixOf(k.slice(prefix.length))
            counts.set(p, (counts.get(p) ?? 0) + 1)
            scanned++
        }
        if (scanned >= INFO_SCAN_LIMIT) {
            truncated = true
            stream.destroy()
            break
        }
    }
    const num = (v: string | null) => v === null ? null : _.toNumber(v) ?? null
    return {
        ok: true, latency_ms: latency,
        version: infoValue(server, "valkey_version") ?? infoValue(server, "redis_version"),
        used_memory_bytes: num(infoValue(memory, "used_memory")),
        maxmemory_bytes: num(infoValue(memory, "maxmemory")),
        db_keys: dbKeys,
        prefix,
        prefixes: [...counts.entries()].map(([p, n]) => ({ prefix: p, keys: n })).sort((a, b) => b.keys - a.keys || a.prefix.localeCompare(b.prefix)),
        scanned, truncated,
    }
}

/** Removes all sessions (everyone is signed out; other keys are untouched; only counts with dryRun) */
export const FlushSessions = async (dryRun: boolean): Promise<FlushSessionsResult> => {
    if (!RedisValidConfig()) { throw new ServerAdminError("redis_not_configured", 503, "Redis is not configured (no redis.yaml in CONFIG_DIR); sessions are kept in Redis") }
    const sessions = (await RedisKeys(SESSION_KEY_PATTERN)).length
    if (dryRun) { return { sessions, removed_keys: 0, dry_run: true } }
    return { sessions, removed_keys: await DeleteAllSessions(), dry_run: false }
}

// ---- Whether the CLI connects directly ----

/** How long to wait for a direct connection (env KAZAMAP_REDIS_PROBE_SEC, default 3 seconds). Invalid values give the default */
export const RedisProbeMs = (): number => {
    const v = Number(process.env.KAZAMAP_REDIS_PROBE_SEC)
    return Number.isFinite(v) && v > 0 ? Math.round(v * 1000) : 3_000
}

/**
 * Whether the Redis in redis.yaml answers within the given time (decides whether the CLI runs directly or goes through api).
 * null when reached, otherwise the reason (an error code). A connection only for this check (no retries, closed at once);
 * BullMQ and helpers/redis connections keep retrying, so they are not used here.
 */
export const ProbeRedis = async (timeoutMs: number): Promise<string | null> => {
    if (!RedisValidConfig()) { return "NO_REDIS_YAML" }
    const config = ConfigGet<RedisOptions>("redis") || null
    if (!config?.host) { return "NO_REDIS_YAML" }
    const probe = new IORedis({
        host: config.host,
        port: config.port ?? 6379,
        username: config.username,
        password: config.password,
        db: _.toNumber(config.db) ?? undefined,
        tls: config.tls ? {} : undefined,
        lazyConnect: true,
        connectTimeout: timeoutMs,
        commandTimeout: timeoutMs,
        maxRetriesPerRequest: 0,
        retryStrategy: () => null,
        enableOfflineQueue: false,
    })
    // The failure code (ECONNREFUSED and the like) arrives in the error event; connect itself may only report "closed"
    let lastError: unknown = null
    probe.on("error", e => { lastError = e })
    try {
        await probe.connect()
        return await probe.ping() === "PONG" ? null : "UNEXPECTED_PING_REPLY"
    } catch (e) {
        const reason = ShortError(lastError ?? e)
        return reason === "error" && /timed? ?out/i.test(((lastError ?? e) as Error)?.message ?? "") ? "TIMEOUT" : reason
    } finally {
        probe.disconnect()
    }
}
