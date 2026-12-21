import { statSync } from "node:fs"
import path from "node:path"
import { Job } from "bullmq"
import _ from "ansuko"
import { ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import { ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { DATA_EXPORT_EXTENSIONS, DATA_EXPORT_FINISHED_STATUSES, DataExportError, DataExportLocale } from "kazamap-shared/types/data_export"
import { IsUid } from "kazamap-shared/uid"
import { LoadUserRole, type User } from "@src/gateway/auth"
import { AuditLog } from "@src/manager/audit_log"
import { RecordServerError } from "@src/manager/error_report"
import { CanDataExport } from "@src/manager/export_access"
import { RunExportInChild } from "@src/manager/ingest/child"
import { IngestError } from "@src/manager/ingest/error"
import { GetImportConfig } from "@src/manager/ingest/store"
import { ChildExportInput, FitExportHeaders, SanitizeExportName } from "@src/manager/data_export/convert"
import { FinishExport } from "@src/manager/data_export/finish"
import { DataExportFailure } from "@src/manager/data_export/error"
import { PrepareExportArea } from "@src/manager/data_export/area"
import { CancelExportBackend, ReadExportToCsv } from "@src/manager/data_export/pg_read"
import { ResolveExportSource } from "@src/manager/data_export/source"
import { SqlAccessSetting } from "@src/manager/query_tx"
import { ACCESS_ROLES } from "kazamap-shared/types/queries"
import {
    ClearDataExportCancel, DataExportJobData, DataExportJobName, HasPendingDataExportJob, IsDataExportCancelRequested, IsDataExportWorkerRunning,
    StartDataExportWorker,
} from "@src/manager/data_export/queue"
import {
    ExportExpiresAt, ExportResultPath, ExportRow, GetDataExportConfig, GetExportRow, ListExportTempDirs, ListUnfinishedExportRows, PrepareExportTempDir,
    RemoveExportTempDir, RemoveExportWorkFiles, TransitionExport,
} from "@src/manager/data_export/store"

// Worker for data export. It runs inside the api process (app.ts calls StartDataExport).
//
// State transitions (one row added to kazamap_meta.exports each time, same as imports):
//   queued -(picked up by the worker)-> running -+-> succeeded (the finished file is <temp directory>/exports/<uid>/out; deleted after data_export.ttl_hours)
//                                                 +-> failed (details in error)
//                                                 +-> canceled (DELETE /exports/:uid; COPY is stopped with pg_cancel_backend and the child with SIGKILL)
//   queued -(DELETE)-> canceled
// Flow of one export: COPY with the reading role (source.ts: tables and queries use the user, layers use the owner's role) -> CSV (pg_read.ts) -> format with DuckDB in a child process (convert.ts)
// -> ogr2ogr and zip (finish.ts) -> delete working files -> succeeded and audit log

const CANCEL_POLL_MS = 1000
const PROGRESS_INTERVAL_MS = 1000

/** Combines the BullMQ AbortSignal (cancel within this process) with the Redis signal (cancel from another process) (same as watchCancel for imports). */
const watchCancel = (exportId: string, signal: AbortSignal | undefined) => {
    const controller = new AbortController()
    const abort = () => controller.abort(new DataExportFailure("canceled"))
    if (signal?.aborted) { abort() }
    signal?.addEventListener("abort", abort, { once: true })
    const timer = setInterval(() => {
        IsDataExportCancelRequested(exportId)
            .then(requested => requested && abort())
            .catch(e => console.warn("[DataExportWorker]", "cancel check failed", exportId, e))
    }, CANCEL_POLL_MS)
    timer.unref()
    return {
        signal: controller.signal,
        dispose: () => {
            clearInterval(timer)
            signal?.removeEventListener("abort", abort)
        },
    }
}

/**
 * At run time too, checks the user who started it may still do this export (it is not read if the user was disabled, deleted, or lost the privilege or role after queuing).
 * Accepting (POST) checks with the user re-read for each request, so the worker likewise re-reads from users_live (LoadUserRole)
 */
const checkActor = async (row: ExportRow): Promise<{ uid: string, isAdmin: boolean }> => {
    const uid = row.created_user_uid?.trim()
    const user = uid ? await LoadUserRole(uid) : null
    if (!uid || !user || user.disabled || !await CanDataExport({ uid, role: user.role } as User)) { throw new DataExportFailure("export_forbidden") }
    if (row.pg_role && !(user.pg_roles ?? []).includes(row.pg_role)) { throw new DataExportFailure("role_required") }
    // Query results only for people who can use the query tab (sql_access; same as CanUseSql at accept time)
    if (row.request.source.kind === "query" && !ACCESS_ROLES[SqlAccessSetting()].includes(user.role ?? "guest")) { throw new DataExportFailure("export_forbidden") }
    return { uid, isAdmin: user.role === "admin" }
}

/** Language for date formats (request.options.locale; POST /exports fills in the default). */
const localeOf = (row: ExportRow): DataExportLocale => row.request.options?.locale ?? "en_US"

const toError = (e: unknown): DataExportError => {
    // The text of internal_error (the exception message) is not put in the record (it can contain server paths; the details are in the worker log)
    if (e instanceof DataExportFailure) { return { reason: e.reason, ...(e.message !== e.reason && e.reason !== "internal_error" ? { message: e.message } : {}) } }
    // Failure of a child process (DuckDB / GDAL). The temp directory in the message is replaced with <temp> (ToReadError)
    if (e instanceof IngestError) { return e.reason === "read_crashed" ? { reason: "crashed", message: e.message } : { reason: "convert_failed", message: e.message } }
    return { reason: "internal_error" }
}

/** One export. */
const processExport = async (job: Job<DataExportJobData, unknown, DataExportJobName>, signal?: AbortSignal) => {
    const exportId = job.data.export_id
    if (!exportId) { return }
    const current = await GetExportRow(exportId)
    if (!current) {
        console.warn("[DataExportWorker]", "export not found", exportId)
        return
    }
    // A job BullMQ picked up again after the worker died (stalled) is not retried but failed
    if (current.status === "running") {
        await TransitionExport(exportId, ["running"], "failed", { finish: true, error: { reason: "internal_error", message: "interrupted" } })
        RemoveExportTempDir(exportId)
        return
    }
    const row = await TransitionExport(exportId, ["queued"], "running", { start: true })
    if (!row) { return }
    const cancel = watchCancel(exportId, signal)
    const workDir = PrepareExportTempDir(exportId)
    let last = 0
    try {
        const actor = await checkActor(row)
        const source = await ResolveExportSource(row.request.source, { ...actor, pgRole: row.pg_role, apiKey: row.properties?.api_key === true })
        const area = row.request.area ? await PrepareExportArea(row.request.area, source.pgRole) : null
        const read = await ReadExportToCsv({
            request: row.request,
            source,
            area,
            userUid: row.created_user_uid,
            csvFile: path.join(workDir, "data.csv"),
            signal: cancel.signal,
            cancel: CancelExportBackend(source.pgRole),
            onBytes: bytes => {
                if (Date.now() - last < PROGRESS_INTERVAL_MS) { return }
                last = Date.now()
                job.updateProgress({ stage: "reading", bytes }).catch(() => undefined)
            },
        })
        await job.updateProgress({ stage: "converting", bytes: null }).catch(() => undefined)
        const outFile = ExportResultPath(exportId, row.format)
        const options = row.request.options ?? {}
        const encoding = options.encoding ?? "utf8"
        const fitted = FitExportHeaders(read.columns, row.format, encoding)
        const input: ChildExportInput = {
            type: "export",
            workDir,
            csvFile: path.join(workDir, "data.csv"),
            columns: fitted.columns,
            format: row.format,
            rowCount: read.rowCount,
            srs: read.srs,
            targetSrid: options.srid ?? null,
            sridColumn: read.sridColumn,
            srsBySrid: read.srsBySrid,
            locale: localeOf(row),
            encoding,
            coordinates: options.coordinates ?? null,
            splitLayout: options.split_layout ?? "layers",
            baseName: SanitizeExportName(read.baseName),
            filesDir: path.join(workDir, "stage", "files"),
            ogrDir: path.join(workDir, "stage", "ogr"),
            memoryLimit: GetImportConfig().memory_limit,
        }
        const converted = await RunExportInChild(input, cancel.signal)
        cancel.signal.throwIfAborted()
        const finished = await FinishExport(input, converted, outFile, cancel.signal)
        RemoveExportWorkFiles(exportId)
        const fileSize = statSync(outFile).size
        const renamed = [...fitted.renamed, ...finished.renamed_columns ?? []]
        const warnings = { ...read.warnings, ...converted.warnings, ...(renamed.length ? { renamed_columns: renamed } : {}) }
        const done = await TransitionExport(exportId, ["running"], "succeeded", {
            finish: true,
            file_name: `${read.baseName}.${DATA_EXPORT_EXTENSIONS[row.format]}`,
            file_size: fileSize,
            row_count: read.rowCount,
            ...(_.isEmpty(warnings) ? {} : { properties: { warnings } }),
        })
        // Who, what, how many rows, which format (values and filter values are not included).
        // The SQL of a query and the regions of a range are not included (SQL may contain secrets; the record row tells which source). read_role is the role that read, such as the layer owner's role
        AuditLog("EXPORTS", "data_export", { uid: row.created_user_uid, pgRole: row.pg_role }, {
            export_uid: exportId, source_kind: row.request.source.kind, table_uid: read.tableUid, layer_uid: source.layerUid, source_name: read.sourceName,
            read_role: source.pgRole, area: area?.source ?? null, format: row.format, row_count: read.rowCount, file_size: fileSize,
        })
        if (!done) { RemoveExportTempDir(exportId) }
    } catch (e) {
        const canceled = cancel.signal.aborted
        const error = canceled ? { reason: "canceled" as const } : toError(e)
        await TransitionExport(exportId, ["running"], canceled ? "canceled" : "failed", { finish: true, error })
        if (!canceled && error.reason === "internal_error") {
            console.error("[DataExportWorker]", "export failed", exportId, e)
            // Local error records (errors caused by the user's SQL or data are not recorded)
            await RecordServerError("worker", e, null)
        }
        RemoveExportTempDir(exportId)
    } finally {
        cancel.dispose()
        await ClearDataExportCancel(exportId).catch(() => undefined)
    }
}

/** Time before deleting temp directories with no record (those that died before queuing). */
const ORPHAN_DIR_MS = 60 * 60 * 1000
/** Time before failing unfinished exports that have no BullMQ job. */
const LOST_JOB_MS = 10 * 60 * 1000

/**
 * Cleanup (every 30 minutes):
 * - Temp directories: finished files past the deadline (data_export.ttl_hours), leftovers of failures and cancels, and ones with no record (1 hour or more).
 *   A download past the deadline is 410 even if the file remains (service/exports.ts)
 * - Lost jobs: queued / running with no BullMQ job -> failed. Ones still queued past the deadline also fail (expired)
 */
export const CleanupDataExports = async (now = Date.now()) => {
    const ttlMs = GetDataExportConfig().ttl_hours * 60 * 60 * 1000
    const removed: string[] = []
    for (const { exportId, mtimeMs } of ListExportTempDirs()) {
        const row = await GetExportRow(exportId)
        const expires = row ? ExportExpiresAt(row) : null
        const stale = !row ? now - mtimeMs > ORPHAN_DIR_MS
            : row.status === "succeeded" ? !expires || expires.getTime() <= now
                : DATA_EXPORT_FINISHED_STATUSES.includes(row.status)
        if (stale) {
            RemoveExportTempDir(exportId)
            removed.push(exportId)
        }
    }
    const lost: string[] = []
    for (const row of await ListUnfinishedExportRows()) {
        const age = now - new Date(row.updated_at).getTime()
        if (age < LOST_JOB_MS) { continue }
        const expired = row.status === "queued" && age > ttlMs
        if (!expired && await HasPendingDataExportJob(row.uid)) { continue }
        const done = await TransitionExport(row.uid, [row.status], "failed", {
            finish: true, error: expired ? { reason: "expired" } : { reason: "internal_error", message: "lost" },
        })
        if (done && IsUid(row.uid)) {
            RemoveExportTempDir(row.uid)
            lost.push(row.uid)
        }
    }
    return { removed, lost }
}

/**
 * Starts the worker (once per process). Returns false unless db.yaml / redis.yaml are both present (before setup; call again when POST /exports arrives)
 */
export const StartDataExport = async (): Promise<boolean> => {
    if (!DBValidConfig() || !RedisValidConfig()) {
        return false
    }
    if (IsDataExportWorkerRunning()) {
        return true
    }
    await StartDataExportWorker(async (job, _token, signal) => {
        if (job.name === "gc") {
            const res = await CleanupDataExports()
            if (!_.isEmpty(res.removed) || !_.isEmpty(res.lost)) { console.info("[DataExportWorker]", "cleanup", res) }
            return res
        }
        return processExport(job, signal)
    }, GetDataExportConfig().concurrency)
    return true
}
