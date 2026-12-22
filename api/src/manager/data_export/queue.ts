import { Queue, Worker, Job, Processor } from "bullmq"
import IORedis from "ioredis"
import _ from "ansuko"
import { NewBullMQConnection } from "@src/manager/bullmq"
import { PausableWorker } from "@src/manager/pausable_worker"
import { OnReconnect } from "kazamap-shared/helpers/redis"
import { DataExportProgress } from "kazamap-shared/types/data_export"
import { RecordServerError } from "@src/manager/error_report"

// Queue for data exports. Same style as the import queue (manager/ingest/queue.ts), but a separate queue so that concurrency can be set
// separately (data_export.concurrency) and exports do not wait behind heavy imports.
// The worker runs inside the api process (worker/data_export.ts).

export const DATA_EXPORT_QUEUE_NAME = "data_export"

/** Job kinds. export is one export (jobId = export_id); gc cleans up produced files and the like (repeatable). */
export type DataExportJobName = "export" | "gc"

/** The export's contents (request, effective role) live in kazamap_meta.exports, so a job only carries the uid. */
export interface DataExportJobData {
    export_id?: string
}

/** Cancel flag, kept in Redis so that a worker in another process also sees it (the worker checks it periodically). */
const CANCEL_KEY_PREFIX = "kazamap:data_export:cancel:"
const CANCEL_KEY_TTL_SEC = 24 * 60 * 60

let connection: IORedis | undefined
let queue: Queue<DataExportJobData, unknown, DataExportJobName> | undefined
let worker: Worker<DataExportJobData, unknown, DataExportJobName> | undefined
let starting: Promise<Worker<DataExportJobData, unknown, DataExportJobName>> | null = null

const getConnection = (): IORedis => {
    connection ??= NewBullMQConnection("DATA_EXPORT_QUEUE")
    return connection
}

/** The data export queue (created on first use). */
export const GetDataExportQueue = (): Queue<DataExportJobData, unknown, DataExportJobName> => {
    queue ??= new Queue<DataExportJobData, unknown, DataExportJobName>(DATA_EXPORT_QUEUE_NAME, { connection: getConnection() })
    return queue
}

/** Enqueues one export (like EnqueueIngest). The state of record is exports, so finished jobs are removed early. */
export const EnqueueDataExport = async (exportId: string): Promise<void> => {
    await GetDataExportQueue().add("export", { export_id: exportId }, {
        jobId: exportId,
        attempts: 1,
        removeOnComplete: { age: 60 * 60 },
        removeOnFail: { age: 24 * 60 * 60 },
    })
}

/** Progress of a running export (job.progress). null if there is no job yet. */
export const GetDataExportProgress = async (exportId: string): Promise<DataExportProgress | null> => {
    const job = await GetDataExportQueue().getJob(exportId)
    const progress = job?.progress
    return _.isObject(progress) && !_.isEmpty(progress) ? progress as DataExportProgress : null
}

/** Whether BullMQ still has the job (waiting, active or delayed). Used by cleanup to detect exports whose job went missing. */
export const HasPendingDataExportJob = async (exportId: string): Promise<boolean> => {
    const state = await GetDataExportQueue().getJobState(exportId)
    return ["waiting", "active", "delayed", "prioritized", "waiting-children"].includes(state)
}

/** Removes a waiting job. Returns false if it cannot be removed because it is running (locked). */
export const RemoveQueuedDataExport = async (exportId: string): Promise<boolean> => {
    const job = await GetDataExportQueue().getJob(exportId)
    if (!job) { return true }
    try {
        await job.remove()
        return true
    } catch {
        return false
    }
}

/** Tells a running export to cancel (immediately for a worker in this process, via the Redis flag for a worker in another process). */
export const RequestDataExportCancel = async (exportId: string): Promise<void> => {
    await getConnection().set(`${CANCEL_KEY_PREFIX}${exportId}`, "1", "EX", CANCEL_KEY_TTL_SEC)
    worker?.cancelJob(exportId, "canceled")
}

/** Whether a cancel was requested for the export. */
export const IsDataExportCancelRequested = async (exportId: string): Promise<boolean> =>
    (await getConnection().exists(`${CANCEL_KEY_PREFIX}${exportId}`)) > 0

/** Clears the cancel flag. */
export const ClearDataExportCancel = async (exportId: string): Promise<void> => {
    await getConnection().del(`${CANCEL_KEY_PREFIX}${exportId}`)
}

/** Schedule of cleanup (expired files, jobs that went missing). */
const GC_PATTERN = "*/30 * * * *"

/** Starts the worker (only one per process). concurrency is data_export.concurrency (1 when omitted). */
export const StartDataExportWorker = async (
    processor: Processor<DataExportJobData, unknown, DataExportJobName>,
    concurrency = 1,
): Promise<Worker<DataExportJobData, unknown, DataExportJobName>> => {
    if (worker) { return worker }
    starting ??= startWorker(processor, concurrency).finally(() => { starting = null })
    return starting
}

const startWorker = async (
    processor: Processor<DataExportJobData, unknown, DataExportJobName>,
    concurrency: number,
): Promise<Worker<DataExportJobData, unknown, DataExportJobName>> => {
    const addGc = () => GetDataExportQueue().add("gc", {}, {
        jobId: "data-export-gc",
        repeat: { pattern: GC_PATTERN },
        removeOnComplete: true,
        removeOnFail: 50,
    })
    await addGc()
    // Re-add the cleanup job after Redis reconnects (the bundled Valkey is empty after being recreated; see OnReconnect). There is one worker, so this is attached once.
    OnReconnect(getConnection(), "DataExportWorker", addGc)
    worker = new PausableWorker<DataExportJobData, unknown, DataExportJobName>(DATA_EXPORT_QUEUE_NAME, processor, {
        connection: getConnection(),
        concurrency,
    })
    worker.on("failed", (job: Job<DataExportJobData, unknown, DataExportJobName> | undefined, err: Error) => {
        console.error("[DataExportWorker]", "job failed", job?.name, job?.id, err)
        // Also record failures of repeatable jobs such as gc in the local error records.
        void RecordServerError("worker", err, null)
    })
    return worker
}

/** Whether this process has started the worker. */
export const IsDataExportWorkerRunning = () => !!worker

/** Stops this process's worker from picking up new jobs (used when the DB connection target changes; same as PauseIngestWorker). */
export const PauseDataExportWorker = async (): Promise<void> => {
    await worker?.pause(true)
}

/** Lets the worker pick up jobs again. */
export const ResumeDataExportWorker = (): void => {
    worker?.resume()
}

/** Closes the worker, queue and Redis connection. */
export const CloseDataExportQueue = async (): Promise<void> => {
    await worker?.close()
    await queue?.close()
    await connection?.quit()
    worker = undefined
    queue = undefined
    connection = undefined
}
