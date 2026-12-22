import { Queue, Worker, Job, Processor } from "bullmq"
import IORedis from "ioredis"
import _ from "ansuko"
import { NewBullMQConnection } from "@src/manager/bullmq"
import { PausableWorker } from "@src/manager/pausable_worker"
import { OnReconnect } from "kazamap-shared/helpers/redis"
import { ImportProgress } from "kazamap-shared/types/import"
import type { ImportScheduleRunProgress } from "kazamap-shared/types/import_schedule"
import { RecordServerError } from "@src/manager/error_report"

// The BullMQ queue for data imports (same style as tile-server's manager/queue.ts; heavy imports run as BullMQ jobs).
// Connects to the api's Redis (redis-app, redis.yaml). For now the worker runs inside the api process (worker/ingest.ts).
// If this is split into a separate ingestor later, the ingestor only calls StartIngestWorker and the api only uses Enqueue and the state readers.

export const INGEST_QUEUE_NAME = "ingest"

/**
 * Job kinds. ingest is one import (jobId = import_id), gc is cleanup of temp files etc. (repeatable),
 * sync is one scheduled import run (Sync tables): it creates the record (imports) and enqueues ingest (job scheduler id = "sync:<schedule_uid>"),
 * schedule_run is the fetch, preread and sorting of one run of a whole-scenario schedule (jobId = "run-<run_uid>"; schedule_run.ts)
 */
export type IngestJobName = "ingest" | "gc" | "sync" | "schedule_run"

/** The contents of an import (Plan, effective role, ...) live in kazamap_meta.imports / import_schedules, so a job only carries uids */
export interface IngestJobData {
    import_id?: string
    schedule_uid?: string
    /** A run of a whole-scenario schedule (uid in import_schedule_runs) */
    run_uid?: string
}

const runJobId = (runUid: string) => `run-${runUid}`

/**
 * Enqueues the job for one run of a whole-scenario schedule. attempts is 1 (a run that may have enqueued some imports is not redone;
 * a job picked up again after the worker died = stalled is failed by the run job)
 */
export const EnqueueScheduleRun = async (runUid: string): Promise<void> => {
    await GetIngestQueue().add("schedule_run", { run_uid: runUid }, {
        jobId: runJobId(runUid),
        attempts: 1,
        removeOnComplete: { age: 60 * 60 },
        removeOnFail: { age: 24 * 60 * 60 },
    })
}

/** Progress of a run job (fetch, preread). null when there is none */
export const GetScheduleRunProgress = async (runUid: string): Promise<ImportScheduleRunProgress | null> => {
    const job = await GetIngestQueue().getJob(runJobId(runUid))
    const p = job?.progress
    return p && typeof p === "object" ? p as ImportScheduleRunProgress : null
}

/** The run job is waiting or running (cleanup uses it to find runs without a job) */
export const HasPendingScheduleRunJob = async (runUid: string): Promise<boolean> =>
    ["waiting", "active", "delayed", "prioritized", "waiting-children"].includes(await GetIngestQueue().getJobState(runJobId(runUid)))

/** Cancel flag (kept in Redis so workers in other processes see it too; the worker checks it periodically) */
const CANCEL_KEY_PREFIX = "kazamap:ingest:cancel:"
const CANCEL_KEY_TTL_SEC = 24 * 60 * 60

let connection: IORedis | undefined
let queue: Queue<IngestJobData, unknown, IngestJobName> | undefined
let worker: Worker<IngestJobData, unknown, IngestJobName> | undefined
/** While starting (StartIngestWorker) */
let starting: Promise<Worker<IngestJobData, unknown, IngestJobName>> | null = null

/** The connection for BullMQ (manager/bullmq.ts). Before setup there is no redis.yaml, so callers must check RedisValidConfig() first */
const getConnection = (): IORedis => {
    connection ??= NewBullMQConnection("INGEST_QUEUE")
    return connection
}

export const GetIngestQueue = (): Queue<IngestJobData, unknown, IngestJobName> => {
    if (!queue) {
        queue = new Queue<IngestJobData, unknown, IngestJobName>(INGEST_QUEUE_NAME, { connection: getConnection() })
    }
    return queue
}

/**
 * Enqueues one import. jobId is the import_id, which prevents double enqueueing.
 * kazamap_meta.imports is the source of truth for state, so BullMQ jobs are removed soon after they finish (progress is only read while running).
 * attempts is 1 (a failed import is not retried automatically; the user retries it as a new import)
 */
export const EnqueueIngest = async (importId: string): Promise<void> => {
    await GetIngestQueue().add("ingest", { import_id: importId }, {
        jobId: importId,
        attempts: 1,
        removeOnComplete: { age: 60 * 60 },
        removeOnFail: { age: 24 * 60 * 60 },
    })
}

/** Progress of a running import (job.progress). null when there is no job or no progress yet */
export const GetIngestProgress = async (importId: string): Promise<ImportProgress | null> => {
    const job = await GetIngestQueue().getJob(importId)
    const progress = job?.progress
    return _.isObject(progress) && !_.isEmpty(progress) ? progress as ImportProgress : null
}

/** Whether BullMQ still has the job (waiting, active or delayed). Used by cleanup to tell lost imports apart */
export const HasPendingIngestJob = async (importId: string): Promise<boolean> => {
    const state = await GetIngestQueue().getJobState(importId)
    return ["waiting", "active", "delayed", "prioritized", "waiting-children"].includes(state)
}

/** Removes a waiting job. Returns false if it is running (locked) and cannot be removed */
export const RemoveQueuedIngest = async (importId: string): Promise<boolean> => {
    const job = await GetIngestQueue().getJob(importId)
    if (!job) { return true }
    try {
        await job.remove()
        return true
    } catch {
        return false
    }
}

/**
 * Tells a running import to cancel. If this process's worker holds it, an AbortSignal is sent right away,
 * and a flag is also put in Redis for workers in other processes (the worker checks it with IsIngestCancelRequested)
 */
export const RequestIngestCancel = async (importId: string): Promise<void> => {
    await getConnection().set(`${CANCEL_KEY_PREFIX}${importId}`, "1", "EX", CANCEL_KEY_TTL_SEC)
    worker?.cancelJob(importId, "canceled")
}

export const IsIngestCancelRequested = async (importId: string): Promise<boolean> =>
    (await getConnection().exists(`${CANCEL_KEY_PREFIX}${importId}`)) > 0

export const ClearIngestCancel = async (importId: string): Promise<void> => {
    await getConnection().del(`${CANCEL_KEY_PREFIX}${importId}`)
}

// ------------------------------------------------------------------ Scheduled imports (Sync tables)

/** Id of the job scheduler of a scheduled import ("sync:<schedule_uid>") */
const SCHEDULER_PREFIX = "sync:"

/** Puts the time of a scheduled import into BullMQ (replaces it for the same id) */
export const UpsertScheduleJob = async (scheduleUid: string, pattern: string, tz: string): Promise<void> => {
    // BullMQ types the scheduler id as the job name type (NameType), but it is really any string
    await GetIngestQueue().upsertJobScheduler(`${SCHEDULER_PREFIX}${scheduleUid}` as unknown as IngestJobName, { pattern, tz }, {
        name: "sync",
        data: { schedule_uid: scheduleUid },
        opts: { attempts: 1, removeOnComplete: true, removeOnFail: 50 },
    })
}

export const RemoveScheduleJob = async (scheduleUid: string): Promise<void> => {
    await GetIngestQueue().removeJobScheduler(`${SCHEDULER_PREFIX}${scheduleUid}`)
}

/** The schedule_uid and next time (ms) of the scheduled imports in BullMQ */
export const ListScheduleJobs = async (): Promise<{ scheduleUid: string, next: number | null }[]> =>
    (await GetIngestQueue().getJobSchedulers(0, -1, true))
        .filter(s => String(s.key).startsWith(SCHEDULER_PREFIX))
        .map(s => ({ scheduleUid: String(s.key).slice(SCHEDULER_PREFIX.length), next: s.next ?? null }))

/** Interval of cleanup (temp files, lost jobs). It is a repeatable job, so restarting the process does not register it twice */
const GC_PATTERN = "*/30 * * * *"

/**
 * Starts the worker (only one per process). concurrency is import.concurrency in app.yaml (1 when omitted).
 * Callers must make sure redis.yaml and db.yaml exist before calling
 */
export const StartIngestWorker = async (
    processor: Processor<IngestJobData, unknown, IngestJobName>,
    concurrency = 1,
): Promise<Worker<IngestJobData, unknown, IngestJobName>> => {
    if (worker) { return worker }
    // Do not create two workers when a second call arrives while starting (during the await below; startup right after the version check can overlap the first POST /imports)
    starting ??= startIngestWorker(processor, concurrency).finally(() => { starting = null })
    return starting
}

/** Adds the cleanup repeatable job (overwritten for the same jobId and pattern) */
const addIngestGc = () => GetIngestQueue().add("gc", {}, {
    jobId: "ingest-gc",
    repeat: { pattern: GC_PATTERN },
    removeOnComplete: true,
    removeOnFail: 50,
})

/**
 * After Redis reconnects, puts the cleanup and the scheduled imports (onReconnect: reconcile with the records) back (OnReconnect;
 * the bundled Valkey is empty after it is recreated). Hooked once per connection
 */
let reconnectHooked: IORedis | undefined
export const OnIngestQueueReconnect = (onReconnect: () => Promise<unknown>): void => {
    const conn = getConnection()
    if (reconnectHooked === conn) { return }
    reconnectHooked = conn
    OnReconnect(conn, "IngestWorker", async () => {
        await addIngestGc()
        await onReconnect()
    })
}

const startIngestWorker = async (
    processor: Processor<IngestJobData, unknown, IngestJobName>,
    concurrency: number,
): Promise<Worker<IngestJobData, unknown, IngestJobName>> => {
    await addIngestGc()
    worker = new PausableWorker<IngestJobData, unknown, IngestJobName>(INGEST_QUEUE_NAME, processor, {
        connection: getConnection(),
        concurrency,
    })
    worker.on("failed", (job: Job<IngestJobData, unknown, IngestJobName> | undefined, err: Error) => {
        console.error("[IngestWorker]", "job failed", job?.name, job?.id, err)
        // Failures of periodic gc, sync etc. are also kept in the local record
        void RecordServerError("worker", err, null)
    })
    return worker
}

export const IsIngestWorkerRunning = () => !!worker

/**
 * Stops this process's worker from taking new jobs (running ones are neither stopped nor awaited). Used when the DB connection target changes.
 * The whole queue is not paused: other replicas keep working on the previous DB, so there is no reason to stop their imports
 * (and a crash midway does not leave it stopped)
 */
export const PauseIngestWorker = async (): Promise<void> => {
    await worker?.pause(true)
}

export const ResumeIngestWorker = (): void => {
    worker?.resume()
}

export const CloseIngestQueue = async (): Promise<void> => {
    await worker?.close()
    await queue?.close()
    await connection?.quit()
    worker = undefined
    queue = undefined
    connection = undefined
}
