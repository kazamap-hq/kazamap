import { Queue, Worker, Job, Processor } from "bullmq"
import IORedis from "ioredis"
import _ from "ansuko"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { OnReconnect } from "kazamap-shared/helpers/redis"
import { AnyObject, RedisOptions } from "kazamap-shared/types"
import { CurrentTenant, DEFAULT_TENANT } from "kazamap-shared/helpers/db"
import { PausableWorker } from "./pausable_worker"
import { TenantScopedKey } from "./tenant_scope"
import { IsMultiTenant, TenantTargetTag } from "./servers"
import { IsKeylessRequest } from "./request_auth"

export const LAYER_BUILD_QUEUE_NAME = "layer-build"
export const TILE_PREFETCH_QUEUE_NAME = "tile-prefetch"
export const PMTILES_EXPORT_QUEUE_NAME = "pmtiles-export"
export const TILE_SEED_QUEUE_NAME = "tile-seed"
export const BASEMAP_BUILD_QUEUE_NAME = "basemap-build"
export const PERIODIC_TASK_QUEUE_NAME = "periodic-tasks"

/**
 * Tenant that enqueued the job (servers.yaml). The worker runs it in that tenant's context (RunInTenant). Not set for default (the job shape is unchanged).
 * The tenant marker is also prefixed to jobId (see tenantJobId).
 */
interface TenantJobData {
    tenant_id?: string
    /** Marker of the tenant's connection target at enqueue time (TenantTargetTag). Keeps a tenant whose target changed on reload from running its previous jobs */
    tenant_target?: string
    /** Enqueued from a keyless request (run as a keyless request too) */
    keyless?: boolean
}

export interface LayerBuildJobData extends TenantJobData {
    layer_id: string
    generation: number
    materialized_query_id: string
    /** Bump cache_buster when the rebuild finishes (RefreshLayer's bump_cache_buster; bumping at enqueue would leave old-generation tiles immutable under the new ?v= during the rebuild) */
    bump_cache_buster?: boolean
    /** A later async refresh piggybacked while this job waited (RefreshLayer). Even if the later generation finished first, enqueue the new generation again instead of finishing without building (ProcessLayerBuildJob) */
    merged?: boolean
}

/** Neighbouring-tile prefetch job. z/x/y are the target tile itself */
export interface TilePrefetchJobData extends TenantJobData {
    layer_id: string
    query: AnyObject
    z: number
    x: number
    y: number
}

/** PMTiles bulk export job. The zoom range is used as given */
export interface PmtilesExportJobData extends TenantJobData {
    export_id: string
    /** null for a map export (raster only) */
    layer_id: string | null
    /** Export of a whole map. The shape (raster) is read from the row */
    map_uid?: string | null
    /** Raster export. geom_column and generation are not used */
    raster?: boolean
    /** Destination name (if absent, PMTILES_DIR is served by GET /pmtiles) */
    destination?: string | null
    geom_column: string
    generation: number
    min_zoom: number
    max_zoom: number
}

/**
 * Basemap export job (basemap.ts). Runs on a dedicated queue (basemap-build, one at a time): a whole-country build takes hours, so sharing the PMTiles export queue
 * would make every layer export wait meanwhile. The content (layer list etc.) is read from the basemap_builds row.
 */
export interface BasemapBuildJobData extends TenantJobData {
    build_id: string
    basemap_id: string
}

/** Seed job. The range and params are read from the tile_seeds row */
export interface TileSeedJobData extends TenantJobData {
    seed_id: string
    /** Empty for a map seed (one with map_uid) */
    layer_id: string
    /** Raster seed of a whole map */
    map_uid?: string
}

/** Periodic task base. Driven by BullMQ repeatable jobs */
export type PeriodicTaskName = "ttl-refresh-scan" | "gc-stale-cache-tables" | "gc-idle-auto-layers"
export interface PeriodicTaskJobData {
    name: PeriodicTaskName
    /** Tenant to run for (absent for default; one repeatable job per tenant) */
    tenant_id?: string
}

/** Periodic tasks and their periods (cron form) */
const PERIODIC_TASKS: { name: PeriodicTaskName, pattern: string }[] = [
    { name: "ttl-refresh-scan", pattern: "*/5 * * * *" },
    { name: "gc-stale-cache-tables", pattern: "*/10 * * * *" },
    { name: "gc-idle-auto-layers", pattern: "17 * * * *" },
]

/** jobId of a periodic task (default: the task name as before; tenants: `@<tenant>|<name>`) */
const periodicJobId = (tenant: string, name: PeriodicTaskName): string => tenant === DEFAULT_TENANT ? name : `@${tenant}|${name}`

/**
 * SECURITY (tenant isolation): attaches the current tenant to a job being enqueued. Throws outside a tenant context (after RequireTenantContext):
 * a job enqueued without it would be run by the worker as default and write to another tenant's database.
 */
const withTenant = <T extends TenantJobData>(data: T): T => {
    const tenant = CurrentTenant()
    if (!tenant) {
        throw new Error(_.jsonStringify({ position: "TILE_QUEUE", reason: "tenant_context_missing", message: "a job was enqueued outside a tenant context" }))
    }
    // default gets no marker. tenant_id and tenant_target in the passed data are stripped (otherwise a caller copying data could enqueue into another tenant).
    // Marker for jobs enqueued from keyless requests (a value passed by the caller is not used).
    const keyless = IsKeylessRequest() ? { keyless: true } : {}
    if (tenant === DEFAULT_TENANT) { return { ..._.omit(data, ["tenant_id", "tenant_target", "keyless"]), ...keyless } as T }
    const target = TenantTargetTag(tenant)
    return { ..._.omit(data, ["keyless"]), tenant_id: tenant, ...(target ? { tenant_target: target } : {}), ...keyless } as T
}

/** Tenant that runs the job (the tenant at enqueue time; default if none attached) */
export const JobTenant = (data: TenantJobData): string => data.tenant_id ?? DEFAULT_TENANT

/**
 * SECURITY (tenant isolation): prefixes jobId with the current tenant's marker (default is unchanged). Without it, jobs of different tenants with the same layer_id or
 * row id were deduplicated and never enqueued. The marker and id are joined with `|` (BullMQ custom ids must split into exactly three parts on `:`, so no `:` is added).
 */
const tenantJobId = (id: string): string => TenantScopedKey(id, "|")

let connection: IORedis | undefined
let queue: Queue<LayerBuildJobData> | undefined
let worker: Worker<LayerBuildJobData> | undefined
let tilePrefetchQueue: Queue<TilePrefetchJobData> | undefined
let tilePrefetchWorker: Worker<TilePrefetchJobData> | undefined
let pmtilesExportQueue: Queue<PmtilesExportJobData> | undefined
let pmtilesExportWorker: Worker<PmtilesExportJobData> | undefined
let tileSeedQueue: Queue<TileSeedJobData> | undefined
let tileSeedWorker: Worker<TileSeedJobData> | undefined
let basemapBuildQueue: Queue<BasemapBuildJobData> | undefined
let basemapBuildWorker: Worker<BasemapBuildJobData> | undefined
let periodicTaskQueue: Queue<PeriodicTaskJobData> | undefined
let periodicTaskWorker: Worker<PeriodicTaskJobData> | undefined

/**
 * BullMQ connection to tile-server's dedicated Redis (redis-tile). Separate from the cache-aside client of `shared/helpers/redis.ts`:
 * it opens a dedicated connection with `maxRetriesPerRequest: null`, which BullMQ requires.
 */
const getConnection = (): IORedis => {
    if (connection) { return connection }
    const config = ConfigGet<RedisOptions>("redis")
    if (!config) {
        throw new Error(_.jsonStringify({
            position: "QUEUE",
            reason: "redis_config_not_defined",
        }))
    }
    connection = new IORedis({
        host: config.host,
        port: config.port ?? 6379,
        username: config.username,
        password: config.password,
        db: config.db,
        tls: config.tls ? {} : undefined,
        maxRetriesPerRequest: null,
    })
    return connection
}

export const GetLayerBuildQueue = (): Queue<LayerBuildJobData> => {
    if (!queue) {
        queue = new Queue<LayerBuildJobData>(LAYER_BUILD_QUEUE_NAME, { connection: getConnection() })
    }
    return queue
}

/**
 * Id of a rebuild job (`build:{layer_id}:{generation}.{materialized_query_id}`). materialized_query_id is unique per row and never reused, so recreating a deleted layer with the same
 * layer_id (content-hash) does not collide with the previous failed job (kept by removeOnFail); with the generation only, a collision meant the job was not enqueued and the row stayed
 * building. Duplicates for the same row are skipped naturally by BullMQ's jobId.
 * BullMQ custom ids must split into exactly three parts on `:` (otherwise "Custom Id cannot contain :"), so generation and row id are joined with `.`
 * (layer_id never contains `:` or `.` per LAYER_ID_PATTERN).
 */
export const LayerBuildJobId = (layerId: string, generation: number, materializedQueryId: string | number): string =>
    tenantJobId(`build:${layerId}:${generation}.${materializedQueryId}`)

/** Enqueues with LayerBuildJobId as jobId (same idea as neighbouring-tile prefetch) */
export const EnqueueLayerBuild = async (data: LayerBuildJobData): Promise<void> => {
    await GetLayerBuildQueue().add("build", withTenant(data), {
        jobId: LayerBuildJobId(data.layer_id, data.generation, data.materialized_query_id),
        removeOnComplete: true,
        removeOnFail: 100,
    })
}

/**
 * Ids of jobs that have already reported losing their lock or key. One line per job: BullMQ 5.81.5 does not remove a job whose lock extension failed from its stalled watch,
 * and keeps logging "could not renew lock" every extension period; at job end it logs the failure to record completion, "Missing key (lock) for job", once or twice
 * (twice for a finished job, since moveToFailed fails for the same reason after moveToCompleted fails; once for a job that threw).
 * Removed when the job ends: on completed/failed, and some time after the end mark (endedAt) (a job that lost its key or lock gets neither completed nor failed.
 * If kept, a later lock loss for a job with the same id, e.g. a prefetch whose jobId is the cache key, would not be reported).
 */
const lostJobs = new Map<string, { endedAt?: number }>()
/** Window in which the second end-of-job "Missing key (lock)" is treated as the same job's (it comes right after the first) */
const LOST_JOB_ENDED_LINGER_MS = 5_000

/**
 * Handles the worker's 'error' (BullMQ failed talking to Redis). After the queues are emptied for a database switchover (ObliterateJobQueues), running jobs fail to extend their lock or record
 * completion with "could not renew lock" and "Missing key for job" ("Missing lock for job" when only the lock is lost). That is expected, so it is a one-line warning
 * (without a listener BullMQ printed whole stack traces).
 */
const onWorkerError = (name: string) => (err: Error) => {
    const msg = err?.message ?? ""
    const renewing = msg.match(/^could not renew lock for job (.+)$/)?.[1]
    const ended = msg.match(/^Missing (?:key|lock) for job (.+)\. \S+$/)?.[1]
    const lostId = renewing ?? ended
    if (lostId) {
        const now = Date.now()
        // Drop ids whose job ended a while ago (the next job with the same id is reported anew)
        for (const [id, state] of lostJobs) {
            if (state.endedAt !== undefined && now - state.endedAt > LOST_JOB_ENDED_LINGER_MS) { lostJobs.delete(id) }
        }
        const reported = lostJobs.get(lostId)
        const state = reported ?? {}
        if (!reported) { lostJobs.set(lostId, state) }
        if (ended) { state.endedAt ??= now }
        // Do not report the second and later lines of the same job (continued extension failures, the end-of-job record failure)
        if (reported) { return }
        // Outside the period right after a switchover this has another cause (the event loop was blocked for long, or a Redis blip expired the lock; a stalled redo may follow),
        // so do not blame the switchover and report it as an error
        if (now - lastObliterateAt <= OBLITERATE_AFTERMATH_MS) {
            console.warn(`[${name}]`, "a running job was removed from the queue (emptied by the DB switch)", msg)
        } else {
            console.error(`[${name}]`, "a running job lost its lock or its key in Redis (expected for a job that was running across a DB switch; otherwise the event loop was blocked or Redis was interrupted, and the job may be retried as stalled)", msg)
        }
        return
    }
    console.error(`[${name}]`, "worker error", err)
}

/** Time the queues were emptied, and how long after that failures of running jobs are attributed to the switchover (job locks are extended every 15 s and heavy tiles run long) */
let lastObliterateAt = 0
const OBLITERATE_AFTERMATH_MS = 10 * 60_000

/**
 * The Worker runs in-process (tile-server is currently a single process). Without db.yaml/redis.yaml (waiting for `/setup`) it cannot connect,
 * so callers must check `RedisValidConfig()` etc. before calling.
 */
/**
 * Worker name (identifies the task). BullMQ records it in a job's processedBy and in the connection name (getWorkers shows which task a worker belongs to;
 * without a name worker and queue connections cannot be told apart and counts get mixed up). app.ts sets it before starting the workers.
 */
let workerName: string | undefined
export const SetWorkerName = (name: string): void => { workerName = name }

export const StartLayerBuildWorker = (processor: Processor<LayerBuildJobData>): Worker<LayerBuildJobData> => {
    if (worker) { return worker }
    worker = new PausableWorker<LayerBuildJobData>(LAYER_BUILD_QUEUE_NAME, processor, { connection: getConnection(), name: workerName })
    worker.on("error", onWorkerError("LayerBuildWorker"))
    worker.on("completed", (job: Job<LayerBuildJobData> | undefined) => { if (job?.id) { lostJobs.delete(String(job.id)) } })
    worker.on("failed", (job: Job<LayerBuildJobData> | undefined, err: Error) => {
        if (job?.id) { lostJobs.delete(String(job.id)) }
        console.error("[LayerBuildWorker]", "job failed", job?.id, err)
    })
    return worker
}

export const GetTilePrefetchQueue = (): Queue<TilePrefetchJobData> => {
    if (!tilePrefetchQueue) {
        tilePrefetchQueue = new Queue<TilePrefetchJobData>(TILE_PREFETCH_QUEUE_NAME, { connection: getConnection() })
    }
    return tilePrefetchQueue
}

/**
 * Whichever arrives first, a real tile request or a prefetch job, the job body shares the idempotent "generate if not cached" logic (`RenderTile` in `manager/tile.ts`),
 * so no explicit winner decision or cancellation is needed. Using the actual cache key as jobId makes BullMQ skip duplicate enqueues of the same tile.
 */
export const EnqueueTilePrefetch = async (jobId: string, data: TilePrefetchJobData): Promise<void> => {
    // Do not enqueue once closing has started (prefetch is optional; enqueueing after tiles already returned during shutdown would fill the log with failures on the closed connection)
    if (closing) { return }
    await GetTilePrefetchQueue().add("prefetch", withTenant(data), {
        jobId: tenantJobId(jobId),
        // Low priority so it does not hinder normal tile generation and layer builds (a larger value is lower priority).
        priority: 100,
        removeOnComplete: true,
        removeOnFail: 50,
    })
}

/** Limits concurrency separately (low) so it does not squeeze the normal tile-serving connection pool */
export const StartTilePrefetchWorker = (processor: Processor<TilePrefetchJobData>): Worker<TilePrefetchJobData> => {
    if (tilePrefetchWorker) { return tilePrefetchWorker }
    tilePrefetchWorker = new PausableWorker<TilePrefetchJobData>(TILE_PREFETCH_QUEUE_NAME, processor, {
        connection: getConnection(),
        name: workerName,
        concurrency: _.toNumber(process.env.TILE_PREFETCH_CONCURRENCY) || 2,
    })
    tilePrefetchWorker.on("error", onWorkerError("TilePrefetchWorker"))
    tilePrefetchWorker.on("completed", (job: Job<TilePrefetchJobData> | undefined) => { if (job?.id) { lostJobs.delete(String(job.id)) } })
    tilePrefetchWorker.on("failed", (job: Job<TilePrefetchJobData> | undefined, err: Error) => {
        if (job?.id) { lostJobs.delete(String(job.id)) }
        console.error("[TilePrefetchWorker]", "job failed", job?.id, err)
    })
    return tilePrefetchWorker
}

export const GetPmtilesExportQueue = (): Queue<PmtilesExportJobData> => {
    if (!pmtilesExportQueue) {
        pmtilesExportQueue = new Queue<PmtilesExportJobData>(PMTILES_EXPORT_QUEUE_NAME, { connection: getConnection() })
    }
    return pmtilesExportQueue
}

/** Id of a PMTiles export job (with the current tenant's marker; gc.ts looks it up) */
export const PmtilesExportJobId = (exportId: string | number): string => tenantJobId(`pmtiles-export|${exportId}`)

/** Enqueues with `pmtiles_exports.id` as jobId (prevents duplicate enqueue for the same export row). delayMs is for automatic exports (enqueued right after a rebuild; see pmtiles.ts) */
export const EnqueuePmtilesExport = async (data: PmtilesExportJobData, opts: { delayMs?: number } = {}): Promise<void> => {
    await GetPmtilesExportQueue().add("export", withTenant(data), {
        jobId: PmtilesExportJobId(data.export_id),
        ...((opts.delayMs ?? 0) > 0 ? { delay: opts.delayMs } : {}),
        removeOnComplete: true,
        removeOnFail: 50,
    })
}

export const StartPmtilesExportWorker = (processor: Processor<PmtilesExportJobData>): Worker<PmtilesExportJobData> => {
    if (pmtilesExportWorker) { return pmtilesExportWorker }
    pmtilesExportWorker = new PausableWorker<PmtilesExportJobData>(PMTILES_EXPORT_QUEUE_NAME, processor, {
        connection: getConnection(),
        name: workerName,
        concurrency: _.toNumber(process.env.PMTILES_EXPORT_CONCURRENCY) || 1,
    })
    pmtilesExportWorker.on("error", onWorkerError("PmtilesExportWorker"))
    pmtilesExportWorker.on("completed", (job: Job<PmtilesExportJobData> | undefined) => { if (job?.id) { lostJobs.delete(String(job.id)) } })
    pmtilesExportWorker.on("failed", (job: Job<PmtilesExportJobData> | undefined, err: Error) => {
        if (job?.id) { lostJobs.delete(String(job.id)) }
        console.error("[PmtilesExportWorker]", "job failed", job?.id, err)
    })
    return pmtilesExportWorker
}

export const GetBasemapBuildQueue = (): Queue<BasemapBuildJobData> => {
    if (!basemapBuildQueue) {
        basemapBuildQueue = new Queue<BasemapBuildJobData>(BASEMAP_BUILD_QUEUE_NAME, { connection: getConnection() })
    }
    return basemapBuildQueue
}

/** Enqueues a basemap export (the row id is the jobId, so the same row is never enqueued twice) */
export const EnqueueBasemapBuild = async (data: BasemapBuildJobData): Promise<void> => {
    await GetBasemapBuildQueue().add("basemap", withTenant(data), {
        jobId: tenantJobId(`basemap-build|${data.build_id}`),
        removeOnComplete: true,
        removeOnFail: 50,
    })
}

/** States of waiting in the queue (not yet taken by a Worker) */
const QUEUED_STATES: readonly string[] = ["waiting", "prioritized", "delayed", "waiting-children"]

/**
 * Basemap exports (row ids) waiting in the queue. Exports run one at a time, so while waiting behind another export there is
 * no heartbeat (so markLost in basemap.ts does not treat them as stalled).
 */
export const QueuedBasemapBuildIds = async (buildIds: readonly string[]): Promise<string[]> => {
    // Setups without Redis (sync only) have no queue either
    if (!buildIds.length || !ConfigGet<RedisOptions>("redis")) { return [] }
    const q = GetBasemapBuildQueue()
    const states = await Promise.all(buildIds.map(async id => {
        const job = await q.getJob(tenantJobId(`basemap-build|${id}`))
        return job ? await job.getState() : null
    }))
    return buildIds.filter((_id, i) => QUEUED_STATES.includes(states[i] ?? ""))
}

/** Basemap exports run one at a time (one export uses BASEMAP_BUILD_THREADS connections; see basemap.ts) */
export const StartBasemapBuildWorker = (processor: Processor<BasemapBuildJobData>): Worker<BasemapBuildJobData> => {
    if (basemapBuildWorker) { return basemapBuildWorker }
    basemapBuildWorker = new PausableWorker<BasemapBuildJobData>(BASEMAP_BUILD_QUEUE_NAME, processor, {
        connection: getConnection(),
        name: workerName,
        concurrency: 1,
    })
    basemapBuildWorker.on("error", onWorkerError("BasemapBuildWorker"))
    basemapBuildWorker.on("completed", (job: Job<BasemapBuildJobData> | undefined) => { if (job?.id) { lostJobs.delete(String(job.id)) } })
    basemapBuildWorker.on("failed", (job: Job<BasemapBuildJobData> | undefined, err: Error) => {
        if (job?.id) { lostJobs.delete(String(job.id)) }
        console.error("[BasemapBuildWorker]", "job failed", job?.id, err)
    })
    return basemapBuildWorker
}

export const GetTileSeedQueue = (): Queue<TileSeedJobData> => {
    if (!tileSeedQueue) {
        tileSeedQueue = new Queue<TileSeedJobData>(TILE_SEED_QUEUE_NAME, { connection: getConnection() })
    }
    return tileSeedQueue
}

/** Priority of seeds to external destinations. BullMQ takes jobs without a priority first, so these queue behind seeds to LocalFS and automatic seeds */
export const TILE_SEED_LOW_PRIORITY = 10

/** Id of a seed job (with the current tenant's marker; gc.ts looks it up) */
export const TileSeedJobId = (seedId: string | number): string => tenantJobId(`tile-seed|${seedId}`)

/**
 * Enqueues with `tile_seeds.id` as jobId (prevents duplicate enqueue of the same row). delayMs is for automatic seeds (enqueued right after a rebuild; see seed.ts),
 * priority is for seeds to external destinations (TILE_SEED_LOW_PRIORITY).
 */
export const EnqueueTileSeed = async (data: TileSeedJobData, opts: { delayMs?: number; priority?: number } = {}): Promise<void> => {
    await GetTileSeedQueue().add("seed", withTenant(data), {
        jobId: TileSeedJobId(data.seed_id),
        ...((opts.delayMs ?? 0) > 0 ? { delay: opts.delayMs } : {}),
        ...((opts.priority ?? 0) > 0 ? { priority: opts.priority } : {}),
        removeOnComplete: true,
        removeOnFail: 50,
    })
}

/**
 * Seed jobs run one at a time (later seeds queue up). Inside one job, `threads` tiles are baked at a time (threads in the body; default TILE_SEED_CONCURRENCY, maximum
 * TILE_SEED_MAX_THREADS; reduced when the pool is busy; see allowedThreads in seed.ts), so the PG usage is a separate budget from prefetch (TILE_PREFETCH_CONCURRENCY).
 */
export const StartTileSeedWorker = (processor: Processor<TileSeedJobData>): Worker<TileSeedJobData> => {
    if (tileSeedWorker) { return tileSeedWorker }
    tileSeedWorker = new PausableWorker<TileSeedJobData>(TILE_SEED_QUEUE_NAME, processor, {
        connection: getConnection(),
        name: workerName,
        concurrency: 1,
    })
    tileSeedWorker.on("error", onWorkerError("TileSeedWorker"))
    tileSeedWorker.on("completed", (job: Job<TileSeedJobData> | undefined) => { if (job?.id) { lostJobs.delete(String(job.id)) } })
    tileSeedWorker.on("failed", (job: Job<TileSeedJobData> | undefined, err: Error) => {
        if (job?.id) { lostJobs.delete(String(job.id)) }
        console.error("[TileSeedWorker]", "job failed", job?.id, err)
    })
    return tileSeedWorker
}

export const GetPeriodicTaskQueue = (): Queue<PeriodicTaskJobData> => {
    if (!periodicTaskQueue) {
        periodicTaskQueue = new Queue<PeriodicTaskJobData>(PERIODIC_TASK_QUEUE_NAME, { connection: getConnection() })
    }
    return periodicTaskQueue
}

/** Queue names and Queues (for status and the admin CLI's queue command). Ordered as shown in the table */
export const JobQueues = (): Record<string, Queue> => ({
    [LAYER_BUILD_QUEUE_NAME]: GetLayerBuildQueue(),
    [TILE_PREFETCH_QUEUE_NAME]: GetTilePrefetchQueue(),
    [PMTILES_EXPORT_QUEUE_NAME]: GetPmtilesExportQueue(),
    [TILE_SEED_QUEUE_NAME]: GetTileSeedQueue(),
    [BASEMAP_BUILD_QUEUE_NAME]: GetBasemapBuildQueue(),
    [PERIODIC_TASK_QUEUE_NAME]: GetPeriodicTaskQueue(),
} as Record<string, Queue>)

/** Tenant that enqueued a job (JobTenant variant for when the job's data is not known) */
export const TenantOfJob = (job: Job): string => JobTenant((job.data ?? {}) as TenantJobData)

/**
 * SECURITY (tenant isolation): registers each periodic task's repeatable job per tenant (default and the error-free tenants of servers.yaml) and removes entries for
 * tenants no longer in the ledger (one job per tenant, so a slow tenant does not make the ones behind it wait).
 * Called at startup and after reload. Registration uses BullMQ job schedulers (`upsertJobScheduler`; the same id overwrites, so it is idempotent).
 * default is registered even without db.yaml (so it runs after setup without a restart; running does nothing while db.yaml is missing).
 * If several tasks call this concurrently with different servers.yaml, they may remove each other's registrations (they converge after reload).
 */
export const SyncPeriodicTasks = async (tenants: string[]): Promise<void> => {
    periodicTenants = tenants
    const q = GetPeriodicTaskQueue()
    const all = _.uniq([DEFAULT_TENANT, ...tenants])
    // The job scheduler id is the key itself (registrations from the earlier `add({ repeat })` had hash keys, and getRepeatableJobs returned no id, so they could not be removed)
    for (const tenant of all) {
        for (const t of PERIODIC_TASKS) {
            await q.upsertJobScheduler(periodicJobId(tenant, t.name), { pattern: t.pattern }, {
                name: t.name,
                data: { name: t.name, ...(tenant === DEFAULT_TENANT ? {} : { tenant_id: tenant }) },
                opts: { removeOnComplete: true, removeOnFail: 50 },
            })
        }
    }
    // Remove registrations of tenants not in the ledger, and registrations in the old form (`add({ repeat })`, hash key)
    const keep = new Set(all.flatMap(tenant => PERIODIC_TASKS.map(t => periodicJobId(tenant, t.name))))
    for (const r of await q.getJobSchedulers()) {
        if (keep.has(r.key)) { continue }
        if (!await q.removeJobScheduler(r.key)) { await q.removeRepeatableByKey(r.key) }
    }
}

/** Tenants last passed to SyncPeriodicTasks (registered again in the same form when Redis reconnects) */
let periodicTenants: string[] = []
/** Connections that already have the reconnect hook (attached once per connection) */
let periodicReconnectHooked: IORedis | undefined

/** Registers the periodic tasks (SyncPeriodicTasks) and starts the Worker */
export const StartPeriodicTasks = async (processor: Processor<PeriodicTaskJobData>, tenants: string[]): Promise<Worker<PeriodicTaskJobData>> => {
    await SyncPeriodicTasks(tenants)
    // Register again when Redis reconnects (the bundled Valkey comes back empty when recreated, and periodic tasks used to stay stopped until tile-server restarted; see OnReconnect)
    const conn = getConnection()
    if (periodicReconnectHooked !== conn) {
        periodicReconnectHooked = conn
        OnReconnect(conn, "PeriodicTasks", () => SyncPeriodicTasks(periodicTenants))
    }

    if (periodicTaskWorker) { return periodicTaskWorker }
    periodicTaskWorker = new PausableWorker<PeriodicTaskJobData>(PERIODIC_TASK_QUEUE_NAME, processor, {
        connection: getConnection(),
        name: workerName,
        concurrency: 1,
    })
    periodicTaskWorker.on("error", onWorkerError("PeriodicTaskWorker"))
    periodicTaskWorker.on("completed", (job: Job<PeriodicTaskJobData> | undefined) => { if (job?.id) { lostJobs.delete(String(job.id)) } })
    periodicTaskWorker.on("failed", (job: Job<PeriodicTaskJobData> | undefined, err: Error) => {
        if (job?.id) { lostJobs.delete(String(job.id)) }
        console.error("[PeriodicTaskWorker]", "job failed", job?.name, err)
    })
    return periodicTaskWorker
}

/** Workers started by this process (stopped and resumed on reload and restart) */
const localWorkers = (): Worker[] => _.compact([worker, tilePrefetchWorker, pmtilesExportWorker, tileSeedWorker, basemapBuildWorker, periodicTaskWorker]) as Worker[]

/**
 * Stops this process's workers from taking new jobs (draining for reload and restart). Jobs can still be enqueued (they accumulate in Redis)
 * and other tasks' workers keep taking them. Running jobs are not waited for (the caller waits; see control.ts).
 */
export const PauseWorkers = async (): Promise<void> => {
    await Promise.all(localWorkers().map(w => w.pause(true).catch(e => console.warn("[QUEUE]", "failed to pause a worker", w.name, (e as Error)?.message))))
}

/** Whether the process is shutting down (after ShutdownWorkers; ResumeWorkers does not restart then) */
let shuttingDown = false

/**
 * Stops the workers when the process ends (at the start of gracefulTerminate in app.ts). A later ResumeWorkers does nothing.
 * Without it, a SIGTERM arriving during a reload drain or a switchover let the reload's finally ResumeWorkers take effect after the shutdown's PauseWorkers,
 * and the process took new jobs while shutting down.
 */
export const ShutdownWorkers = async (): Promise<void> => {
    shuttingDown = true
    await PauseWorkers()
}

/** Resumes workers stopped by PauseWorkers (does nothing while shutting down) */
export const ResumeWorkers = (): void => {
    if (shuttingDown) { return }
    for (const w of localWorkers()) { if (w.isPaused()) { w.resume() } }
}

/** CloseQueue has started (prefetch is not enqueued) */
let closing = false

/**
 * Closes workers, queues and connections (when the process ends). force: do not wait for running jobs (after they were released by restart; waiting would keep
 * closing until the released jobs finish, and the end-of-shutdown timeout would kill the process).
 */
export const CloseQueue = async ({ force = false }: { force?: boolean } = {}): Promise<void> => {
    closing = true
    lostJobs.clear()
    await worker?.close(force)
    await queue?.close()
    await tilePrefetchWorker?.close(force)
    await tilePrefetchQueue?.close()
    await pmtilesExportWorker?.close(force)
    await pmtilesExportQueue?.close()
    await tileSeedWorker?.close(force)
    await tileSeedQueue?.close()
    await basemapBuildWorker?.close(force)
    await basemapBuildQueue?.close()
    await periodicTaskWorker?.close(force)
    await periodicTaskQueue?.close()
    await connection?.quit()
}

/**
 * Empties the queues of rebuilds, PMTiles exports, seeds, prefetch and basemap exports (rowJobQueues), including running jobs. Called on a database switchover (new and other) and when switching back:
 * jobs carry row ids from the previous DB (materialized_queries, pmtiles_exports, tile_seeds), and if kept they would rewrite rows with the same id for different layers in the new DB.
 * Rows left in creation in the previous DB have no job, so GC (markLostBuilds etc.) marks them error. The periodic task queue is kept.
 */
export const ObliterateJobQueues = async (): Promise<void> => {
    lastObliterateAt = Date.now()
    const queues = rowJobQueues()
    // SECURITY (tenant isolation): in a process with servers.yaml the queues are shared across tenants, so do not empty them (other tenants' jobs would be removed too).
    // Remove only the current tenant's jobs (removeTenantJobs).
    const tenant = CurrentTenant()
    // Throw outside a tenant context (fail closed: never obliterate the queues of all tenants)
    if (!tenant) { throw new Error(_.jsonStringify({ position: "TILE_QUEUE", reason: "tenant_context_missing", message: "job queues were cleared outside a tenant context" })) }
    if (IsMultiTenant()) {
        await Promise.all(queues.map(q => removeTenantJobs(q, tenant)))
        // obliterate removes the paused marker (PauseJobQueues) too, but we do not obliterate here, so resume
        await ResumeJobQueues()
        return
    }
    await Promise.all(queues.map(obliterateQueue))
}

/** States removeTenantJobs looks at (running = active cannot be removed because it holds a lock; see below) */
const REMOVABLE_JOB_STATES = ["waiting", "delayed", "prioritized", "paused", "waiting-children", "failed", "completed"] as const
const REMOVE_PAGE = 1000

/**
 * Removes the tenant's waiting, delayed, failed and other jobs from the queues (for a database switchover in a process with servers.yaml; see ObliterateJobQueues).
 * Running jobs cannot be removed (they hold a lock), but they run under the generation of the connection target they started with (RunInDbGeneration), so they stop with db_switched before touching the new DB.
 * The time limit is the same as for obliterate (so PUT /setup is not stalled when redis-tile is unreachable).
 */
const removeTenantJobs = async (q: Queue, tenant: string, match: (data: TenantJobData) => boolean = () => true): Promise<void> => {
    const work = (async () => {
        // Paging while removing shifts positions, so collect the ids first and then remove
        const ids: string[] = []
        for (let start = 0; ; start += REMOVE_PAGE) {
            const jobs = await q.getJobs([...REMOVABLE_JOB_STATES], start, start + REMOVE_PAGE - 1)
            for (const job of jobs) {
                if (job?.id && JobTenant(job.data as TenantJobData) === tenant && match(job.data as TenantJobData)) { ids.push(job.id) }
            }
            if (jobs.length < REMOVE_PAGE) { break }
        }
        for (const id of ids) {
            await q.remove(id).catch(e => console.warn("[QUEUE]", "failed to remove a job", q.name, id, (e as Error)?.message))
        }
        return true
    })().catch(e => {
        console.warn("[QUEUE]", "failed to remove the jobs of a tenant", q.name, tenant, (e as Error)?.message)
        return true
    })
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), OBLITERATE_TIMEOUT_MS) })
    const finished = await Promise.race([work, timedOut])
    clearTimeout(timer)
    if (!finished) { console.warn("[QUEUE]", `removing the jobs of tenant "${tenant}" did not finish in ${OBLITERATE_TIMEOUT_MS / 1000} s (redis-tile unreachable?); going on`, q.name) }
}

/**
 * Removes the current tenant's jobs that have no connection-target marker (tenant_target) (for a tenant whose target changed on reload). Jobs without a marker were
 * enqueued by a version before markers existed, and it is unknown which DB they belong to. Jobs with a marker are kept and made to fail on a marker mismatch when run (runJob in app.ts).
 */
export const RemoveUntaggedTenantJobs = async (): Promise<void> => {
    const tenant = CurrentTenant()
    if (!tenant || tenant === DEFAULT_TENANT) { return }
    const queues = rowJobQueues()
    await Promise.all(queues.map(q => removeTenantJobs(q, tenant, data => !data.tenant_target)))
}

/** Queues of jobs that carry DB row ids (stopped and emptied on a database switchover or tenant cleanup; periodic tasks excluded) */
const rowJobQueues = (): Queue[] =>
    [GetLayerBuildQueue(), GetPmtilesExportQueue(), GetTileSeedQueue(), GetTilePrefetchQueue(), GetBasemapBuildQueue()] as Queue[]

/** Upper bound for waiting on obliterate (if redis-tile is unreachable the queue connection waits forever with maxRetriesPerRequest: null, and PUT /setup would stall) */
const OBLITERATE_TIMEOUT_MS = 30_000

/**
 * Whether workers are (about to be) started in this process (if not started, nobody processes enqueued rebuilds). If the DB is swapped during the startup generation review (before workers
 * start), the review of the swapped-in DB must not be skipped, so this is true from the moment starting is decided (PlanWorkers).
 */
let workersPlanned = false
export const PlanWorkers = (): void => { workersPlanned = true }
export const WorkersStarted = (): boolean => workersPlanned || !!worker

/** Whether this process started the periodic task workers (not started in serve mode or while Redis is absent) */
export const PeriodicTasksStarted = (): boolean => !!periodicTaskWorker

/**
 * Pauses the row-id job queues (rowJobQueues) so workers take no new jobs. Called before swapping the DB (otherwise between the swap and emptying, a worker could take a job with a row id from the
 * previous DB and run it on the new DB's connection). The later ObliterateJobQueues empties them and removes the paused marker. The time limit is the same as for obliterate.
 * Even in a process with servers.yaml, the queue (shared by tenants) is paused as a whole: other tenants' jobs wait during the switchover (a few seconds) without being taken (not deleted;
 * ObliterateJobQueues removes only the current tenant's, and ResumeJobQueues or the resume after emptying restarts them).
 */
export const PauseJobQueues = async (): Promise<void> => {
    await Promise.all((rowJobQueues()).map(async q => {
        let timer: NodeJS.Timeout | undefined
        const timedOut = new Promise<void>(resolve => { timer = setTimeout(resolve, OBLITERATE_TIMEOUT_MS) })
        await Promise.race([q.pause().catch(e => console.warn("[QUEUE]", "failed to pause a queue", q.name, (e as Error)?.message)), timedOut])
        clearTimeout(timer)
    }))
}

/** Resumes queues stopped by PauseJobQueues (when the swap failed after pausing and before emptying; left paused, later jobs would never run) */
export const ResumeJobQueues = async (): Promise<void> => {
    await Promise.all((rowJobQueues()).map(q =>
        q.resume().catch(e => console.warn("[QUEUE]", "failed to resume a queue", q.name, (e as Error)?.message))))
}

const obliterateQueue = async (q: Queue): Promise<void> => {
    const done = q.obliterate({ force: true }).then(() => true, async e => {
        console.warn("[QUEUE]", "failed to obliterate a queue", q.name, (e as Error)?.message)
        // If it fails midway, meta's paused stays (only the final DEL removes it), and all later jobs go into the paused list
        await q.resume().catch(e2 => console.warn("[QUEUE]", "failed to resume a queue after a failed obliterate", q.name, (e2 as Error)?.message))
        return true
    })
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), OBLITERATE_TIMEOUT_MS) })
    const finished = await Promise.race([done, timedOut])
    clearTimeout(timer)
    if (!finished) { console.warn("[QUEUE]", `obliterating a queue did not finish in ${OBLITERATE_TIMEOUT_MS / 1000} s (redis-tile unreachable?); going on`, q.name) }
}
