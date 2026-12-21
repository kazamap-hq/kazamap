import { Job } from "bullmq"
import _ from "ansuko"
import { ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import { ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { IMPORT_FINISHED_STATUSES, ImportErrorReason } from "kazamap-shared/types/import"
import { IngestError } from "@src/manager/ingest/error"
import { DefaultIngestRunner, IngestRunner } from "@src/manager/ingest/runner"
import { CleanupRasters } from "@src/manager/raster/gc"
import { CleanupImportReports } from "@src/manager/ingest/report"
import { CleanupUploads } from "@src/manager/ingest/upload"
import { CleanupAiDrafts } from "@src/manager/ai/draft"
import { CleanupMcpOauth } from "@src/manager/mcp_oauth/store"
import { CleanupErrorReports, PullTileServerErrors, RecordServerError } from "@src/manager/error_report"
import { CleanupImages } from "@src/manager/images"
import {
    ClearIngestCancel, HasPendingIngestJob, IngestJobData, IngestJobName, IsIngestCancelRequested, IsIngestWorkerRunning, OnIngestQueueReconnect, StartIngestWorker,
} from "@src/manager/ingest/queue"
import {
    GetImportConfig, GetImportRow, ImportRow, ListImportTempDirs, ListUnfinishedImportRows, RemoveImportTempDir,
    SourceFilePaths, TransitionImport,
} from "@src/manager/ingest/store"
import { OnScheduledImportFinished, ReconcileSchedules, RunSchedule, SettleScheduleRuns } from "@src/manager/ingest/schedule"
import { CleanupScheduleRunDirs, ProcessScheduleRun } from "@src/manager/ingest/schedule_run"
import { IsUid } from "kazamap-shared/uid"

// Entry of the import worker. It runs inside the api process (app.ts calls StartIngest).
// So it can later be split out as kazamap-ingestor, whose main only needs to call StartIngest of this file
// (no dependency on HTTP, sessions or the router).
//
// State transitions (one row added to kazamap_meta.imports each time):
//   queued -(picked up by the worker)-> running -+-> succeeded
//                                                 +-> failed (details in error)
//                                                 +-> canceled (DELETE /imports/:id)
//   queued -(DELETE)-> canceled
// When done, the temp directory is deleted. For an import of a schedule (Sync tables), failures are counted and notified (manager/ingest/schedule.ts).
// One run of a schedule (a sync job) only creates a record and queues an ingest.

export { IngestError } from "@src/manager/ingest/error"
export type { IngestContext, IngestResult, IngestRunner } from "@src/manager/ingest/runner"

const CANCEL_POLL_MS = 1000

/**
 * Jobs running in this worker process (import_id for imports; gc and sync:<schedule_uid> for others). Used when the DB connection target changes,
 * to wait for them to finish or stop them. The value is the stop hook (imports only; gc and sync are short, so they are only waited for)
 */
const activeJobs = new Map<string, (() => void) | null>()
/** Imports stopped by a change of the DB connection target (turned into failures, not cancels). */
const interruptedImports = new Set<string>()

/** Running jobs (names of RunningIngestJobs). */
export const RunningIngestJobs = (): string[] => [...activeJobs.keys()]

/** Stops running imports (turns them into failures). Returns the names of the stopped jobs. */
export const InterruptRunningIngests = (): string[] =>
    [...activeJobs].filter(([, interrupt]) => !!interrupt).map(([name, interrupt]) => {
        interruptedImports.add(name)
        interrupt!()
        return name
    })

/** Combines the BullMQ AbortSignal (cancel within this process) with the Redis signal (cancel from another process). */
const watchCancel = (importId: string, signal: AbortSignal | undefined) => {
    const controller = new AbortController()
    const abort = () => controller.abort(new IngestError("canceled"))
    if (signal?.aborted) { abort() }
    signal?.addEventListener("abort", abort, { once: true })
    const timer = setInterval(() => {
        IsIngestCancelRequested(importId)
            .then(requested => requested && abort())
            .catch(e => console.warn("[IngestWorker]", "cancel check failed", importId, e))
    }, CANCEL_POLL_MS)
    timer.unref()
    return {
        signal: controller.signal,
        abort,
        dispose: () => {
            clearInterval(timer)
            signal?.removeEventListener("abort", abort)
        },
    }
}

const toIngestError = (e: unknown): { reason: ImportErrorReason, message?: string, sqlstate?: string } => {
    if (e instanceof IngestError) {
        return { reason: e.reason, ...(e.message !== e.reason ? { message: e.message } : {}), ...(e.sqlstate ? { sqlstate: e.sqlstate } : {}) }
    }
    return { reason: "internal_error", message: (e as Error)?.message ?? String(e) }
}

/** When an import of a schedule ends (success or failure): how failures are counted, notification and stopping (a notification failure does not change the import result). */
const afterFinished = async (row: ImportRow | null) => {
    if (!row?.schedule_uid) { return }
    await OnScheduledImportFinished(row).catch(e => console.warn("[IngestWorker]", "schedule hook failed", row.uid, e))
}

/** One import. */
const processIngest = async (job: Job<IngestJobData, unknown, IngestJobName>, runner: IngestRunner, signal?: AbortSignal) => {
    const importId = job.data.import_id
    if (!importId) { return }
    const current = await GetImportRow(importId)
    if (!current) {
        console.warn("[IngestWorker]", "import not found", importId)
        return
    }
    // A job BullMQ picked up again (stalled) may have written partway, so it is failed instead of retried
    if (current.status === "running") {
        await afterFinished(await TransitionImport(importId, ["running"], "failed", { finish: true, error: { reason: "internal_error", message: "interrupted" } }))
        RemoveImportTempDir(importId)
        return
    }
    const row = await TransitionImport(importId, ["queued"], "running", { start: true })
    if (!row) {
        // Canceled before being picked up (DELETE made it canceled first)
        return
    }
    const cancel = watchCancel(importId, signal)
    activeJobs.set(importId, cancel.abort)
    let finished: ImportRow | null = null
    try {
        // Placed files (in number order when there are several)
        const sourcePaths = row.plan.source.type === "upload" ? SourceFilePaths(importId) : []
        const result = await runner({
            row,
            sourcePaths,
            signal: cancel.signal,
            progress: p => job.updateProgress(p),
        })
        cancel.signal.throwIfAborted()
        finished = await TransitionImport(importId, ["running"], "succeeded", {
            finish: true,
            row_count: result.row_count,
            table_uid: result.table_uid,
            raster_uid: result.raster_uid,
            ...(result.summary ? { properties: { summary: result.summary } } : {}),
        })
    } catch (e) {
        // One stopped by a change of the DB connection target is a failure (kept apart from a user cancel; same shape as picking up a stalled job again)
        const interrupted = interruptedImports.has(importId)
        const canceled = cancel.signal.aborted && !interrupted
        const error = interrupted
            ? { reason: "internal_error" as const, message: "interrupted: db_switch" }
            : canceled ? { reason: "canceled" as const } : toIngestError(e)
        finished = await TransitionImport(importId, ["running"], canceled ? "canceled" : "failed", { finish: true, error })
        if (!canceled && !interrupted && error.reason === "internal_error") {
            console.error("[IngestWorker]", "ingest failed", importId, e)
            // Local error records (errors caused by the user's SQL or data are not recorded)
            await RecordServerError("worker", e, null)
        }
    } finally {
        activeJobs.set(importId, null)
        interruptedImports.delete(importId)
        cancel.dispose()
        RemoveImportTempDir(importId)
        await ClearIngestCancel(importId).catch(() => undefined)
    }
    await afterFinished(finished)
}

/** Time before deleting temp directories with no record (uploads cut off midway). */
const ORPHAN_DIR_MS = 60 * 60 * 1000
/** Time before failing unfinished imports that have no BullMQ job (avoids the gap just before queuing and just after pickup). */
const LOST_JOB_MS = 10 * 60 * 1000

/**
 * Cleanup (every 30 minutes):
 * - Temp directories: those of finished imports (normally the worker deletes them), ones with no record (1 hour or more),
 *   and ones past the deadline (import.temp_ttl_hours) (a still-queued one fails as expired; running is not touched)
 * - Lost jobs: queued / running with no BullMQ job (Redis was wiped, etc.) -> failed
 * - Schedule runs: finishes runs whose imports have all finished but the run did not (e.g. died before the end hook).
 *   Runs of a whole-scenario schedule that have not queued imports yet and have no run job are failed. Deletes work directories of runs that are not running
 */
export const CleanupIngest = async (now = Date.now()) => {
    const ttlMs = GetImportConfig().temp_ttl_hours * 60 * 60 * 1000
    const removed: string[] = []
    for (const { importId, mtimeMs } of ListImportTempDirs()) {
        if (!IsUid(importId)) { continue }
        const row = await GetImportRow(importId)
        const age = now - mtimeMs
        if (row && IMPORT_FINISHED_STATUSES.includes(row.status)) {
            RemoveImportTempDir(importId)
            removed.push(importId)
        } else if (!row && age > ORPHAN_DIR_MS) {
            RemoveImportTempDir(importId)
            removed.push(importId)
        } else if (row?.status === "queued" && age > ttlMs) {
            await afterFinished(await TransitionImport(importId, ["queued"], "failed", { finish: true, error: { reason: "expired" } }))
            RemoveImportTempDir(importId)
            removed.push(importId)
        }
    }
    const lost: string[] = []
    for (const row of await ListUnfinishedImportRows()) {
        if (now - new Date(row.updated_at).getTime() < LOST_JOB_MS) { continue }
        if (await HasPendingIngestJob(row.uid)) { continue }
        const done = await TransitionImport(row.uid, [row.status], "failed", { finish: true, error: { reason: "internal_error", message: "lost" } })
        await afterFinished(done)
        if (done) {
            RemoveImportTempDir(row.uid)
            lost.push(row.uid)
        }
    }
    const settledRuns = await SettleScheduleRuns(now)
    removed.push(...await CleanupScheduleRunDirs())
    return { removed, lost, settledRuns }
}

/**
 * Starts the worker (once per process; later calls do nothing). Returns false unless db.yaml / redis.yaml are both present
 * (before setup; call again when POST /imports arrives). runner is replaced in tests
 */
export const StartIngest = async (runner: IngestRunner = DefaultIngestRunner): Promise<boolean> => {
    if (!DBValidConfig() || !RedisValidConfig()) {
        return false
    }
    if (IsIngestWorkerRunning()) {
        return true
    }
    await StartIngestWorker(async (job, _token, signal) => {
        // Keep it in activeJobs until it ends (for imports, processIngest registers the stop hook)
        const name = job.name === "ingest" ? job.data.import_id ?? `ingest:${job.id}` : job.name === "sync" ? `sync:${job.data.schedule_uid ?? job.id}`
            : job.name === "schedule_run" ? `run:${job.data.run_uid ?? job.id}` : job.name
        activeJobs.set(name, null)
        try {
            return await processJob(job, runner, signal)
        } finally {
            activeJobs.delete(name)
        }
    }, GetImportConfig().concurrency)
    // Align the schedule times with the records (when Redis was wiped, changed from another process, or import.sync.enabled changed)
    await ReconcileSchedules().catch(e => console.warn("[IngestWorker]", "failed to reconcile the schedules", e))
    // Also when reconnecting to Redis (only the bundled Valkey was recreated), put the cleanup and schedules back
    OnIngestQueueReconnect(ReconcileSchedules)
    return true
}

/** One job (split by kind). */
const processJob = async (job: Job<IngestJobData, unknown, IngestJobName>, runner: IngestRunner, signal?: AbortSignal) => {
    if (job.name === "sync") {
        // One run of a schedule (only creates a record and queues an ingest)
        const res = job.data.schedule_uid ? await RunSchedule(job.data.schedule_uid) : null
        if (res && !res.started) { console.info("[IngestWorker]", "sync skipped", job.data.schedule_uid, res.reason) }
        return res
    }
    if (job.name === "schedule_run") {
        // A run of a whole-scenario schedule (fetch, preread and sort, then queue imports)
        return job.data.run_uid ? await ProcessScheduleRun(job.data.run_uid, job.attemptsStarted, p => job.updateProgress(p), signal) : null
    }
    if (job.name === "gc") {
        const res = await CleanupIngest()
        if (!_.isEmpty(res.removed) || !_.isEmpty(res.lost)) {
            console.info("[IngestWorker]", "cleanup", res)
        }
        const rasters = await CleanupRasters()
        if (!_.isEmpty(rasters.removed)) {
            console.info("[IngestWorker]", "raster cleanup", rasters)
        }
        // Files placed with resumable uploads (tus): half-sent or never imported ones are deleted after import.upload.ttl_hours
        const uploads = CleanupUploads()
        if (!_.isEmpty(uploads)) {
            console.info("[IngestWorker]", "upload cleanup", uploads)
        }
        // Import reports (e.g. the list of addresses that could not be looked up) are deleted after import.report_ttl_days
        const reports = await CleanupImportReports(GetImportConfig().report_ttl_days * 24 * 60 * 60 * 1000)
        if (!_.isEmpty(reports)) {
            console.info("[IngestWorker]", "report cleanup", reports)
        }
        // AI drafts (ai_drafts) are deleted past their deadline (ai.draft.ttl_days)
        const drafts = await CleanupAiDrafts()
        if (drafts) {
            console.info("[IngestWorker]", "ai draft cleanup", drafts)
        }
        // MCP OAuth tickets, expired tokens, disconnected connections and unused clients
        const mcpOauth = await CleanupMcpOauth()
        if (!_.isEmpty(mcpOauth)) {
            console.info("[IngestWorker]", "mcp oauth cleanup", mcpOauth)
        }
        // Collect the tile-server error records into the local records (GET /errors)
        const tileErrors = await PullTileServerErrors()
        if (tileErrors) {
            console.info("[IngestWorker]", "tile-server errors pulled", tileErrors)
        }
        // Local error records are deleted after the retention period (error_report.retention_days, from last_at)
        const errorReports = await CleanupErrorReports()
        if (errorReports) {
            console.info("[IngestWorker]", "error report cleanup", errorReports)
        }
        // Cover images are deleted IMAGE_KEEP_DAYS days after no latest version references them
        const images = await CleanupImages()
        if (images) {
            console.info("[IngestWorker]", "image cleanup", images)
        }
        return { ...res, rasters: rasters.removed, reports, uploads, drafts, error_reports: errorReports, tile_errors: tileErrors, images }
    }
    return processIngest(job, runner, signal)
}

