import { createWriteStream } from "node:fs"
import { stat } from "node:fs/promises"
import { pipeline } from "node:stream/promises"
import busboy from "busboy"
import _ from "ansuko"
import { RequestEvent, RequestParams } from "@src/app"
import { HidesUserTables, RoleMissingFor, RoleNotConfiguredError } from "@src/manager/role_conn"
import { ExpressResponse, ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { HandleResponseRequestParams, HandleResponseServiceDef, ServiceDef } from "@src/router"
import { EnqueueIngest, GetIngestProgress, RemoveQueuedIngest, RequestIngestCancel } from "@src/manager/ingest/queue"
import {
    CanFetchUrl, GenerateImportId, GetImportConfig, GetImportRow, ImportRow, ImportTempDir, InsertImport, ListImportHistory, ListImportRows, PrepareImportTempDir,
    RemoveImportTempDir, SourceFilePath, ToImportRecord, TransitionImport,
} from "@src/manager/ingest/store"
import { CheckImportTarget } from "@src/manager/ingest/target"
import { RasterTargetPlan } from "@src/manager/ingest/raster_table"
import { CheckSplitTarget, CreateTargetPlan, SplitTargetPlan } from "@src/manager/ingest/write"
import { ReferenceError } from "@src/manager/ingest/code_join"
import {
    GeocodeReferenceSamples, LocateMunicipalities, MatchReferenceCodes, REFERENCE_GEOCODE_MAX, REFERENCE_LOCATE_MAX, REFERENCE_MATCH_MAX, ReferenceInfos,
} from "@src/manager/ingest/reference"
import { IngestError } from "@src/manager/ingest/error"
import { RunUploadInputsInChild } from "@src/manager/ingest/child"
import { GetImportReportStorage } from "@src/manager/ingest/report"
import { CheckFetchUrl } from "@src/manager/ingest/safe_fetch"
import { ClaimUploads, HintUpload, PreviewUpload, UploadDir, UploadFilename, UploadServer } from "@src/manager/ingest/upload"
import { FetchUrlSample, InspectUrl, UrlFetchPolicy } from "@src/manager/ingest/url_fetch"
import { StartIngest } from "@src/worker/ingest"
import { AiInfo, CanUseImportAssist, GetAiConfig } from "@src/manager/ai/provider"
import { SuggestImportPlan } from "@src/manager/ingest/assist"
import { TranslateImportNames } from "@src/manager/ingest/translate"
import {
    ASSIST_GLOSSARY_MAX, ParseImportAssistRequest, ParseImportGlossaryRequest, ParseImportTranslateRequest, type ImportGlossaryResponse,
} from "kazamap-shared/types/import_assist"
import { BuildImportGlossary } from "kazamap-shared/ingest/labels"
import { ColumnLabelsOf, ResolveColumnDisplay } from "kazamap-shared/helpers/kz_comment"
import type { TableColumn } from "kazamap-shared/types/tables"
import { GeocoderFor } from "kazamap-shared/ingest/geocode"
import { ParseImportScheduleCreate, ParseImportScheduleUpdate, type ImportScheduleRunAccepted, type ImportScheduleScenario } from "kazamap-shared/types/import_schedule"
import {
    BuildSchedulePlan, CheckSchedulePattern, GetScheduleRow, GetScheduleRunRecord, ImportScheduleRow, InsertScheduleVersion, ListScheduleRows, ListScheduleRowsForTable,
    ListScheduleRunRecords, OnScheduledImportFinished, RunSchedule, ScheduleRunAs, ScheduleScenarioOf, SyncScheduleJob, ToScheduleRecord, WholeScheduleScenario,
} from "@src/manager/ingest/schedule"
import { UserScenarioImportPlan } from "kazamap-shared/types/user_scenarios"
import { NotifyInfo } from "@src/manager/notify"
import { First, Rows } from "kazamap-shared/helpers/db"
import { MasterEntries, MasterOf } from "kazamap-shared/plugin/registry"
import { ActiveRegions } from "@src/manager/regions"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"
import { VISIBLE_TABLES_SQL } from "./tables"
import { FetchPrivileges } from "./system"
import { UserRole } from "kazamap-shared/types/auth"
import { AnyObject } from "kazamap-shared/types"
import { CodeJoinKinds, CodeJoinKind } from "kazamap-shared/ingest/code_join"
import { CanonicalId } from "kazamap-shared/plugin/registry"
import { URL_MAX_LENGTH, URL_SERVICES, UrlService } from "kazamap-shared/ingest/url_source"
import {
    IMPORT_FINISHED_STATUSES, ImportAccepted, ImportErrorReason, ImportPlan, ImportPlanIssue, ImportPlanJsonSchema, ImportPlanSchemaResponse, ImportSplitPlan, ImportTargets, ImportMasterFill, ParseImportPlan, ParseImportRequest, ImportRequestUploads,
    ParseDateFormatTryRequest, ParseServerPreviewRequest,
    ParseUploadHintsRequest, TryDateFormat,
} from "kazamap-shared/types/import"
import { DateFormatBaseOf, DateFormatPackContext } from "kazamap-shared/ingest/date_format"
import { IsUid } from "kazamap-shared/uid"

/**
 * Names of schemas that already exist in the database (existing_schemas of GET /imports/targets; used to check the names of new schemas).
 * pg_namespace is a catalog anyone can read, so it is read with the kazamap connection (independent of the effective role).
 */
const EXISTING_SCHEMAS_SQL = `
SELECT COALESCE(pg_catalog.array_agg(n.nspname::text ORDER BY n.nspname), '{}') AS names
FROM pg_catalog.pg_namespace n
WHERE n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\' AND n.nspname <> 'information_schema'`

// Data imports: accept, status and cancel. The import itself runs in the worker (worker/ingest.ts -> manager/ingest/runner.ts).
//
//   POST   /imports          multipart (plan, then file; for APIs) or JSON { plan, upload_id? | uploads? } (web UI; upload_id and uploads are files placed with tus).
//                             Saved to a temp directory and queued in BullMQ, 202 { import_id }
//   POST|HEAD|PATCH|DELETE /imports/uploads[/:id]  resumable uploads (tus; manager/ingest/upload.ts)
//   POST   /imports/uploads/:id/inspect  server preview of a placed file: the targets and layers in a zip (FileGDB)
//   POST   /imports/uploads/:id/preview  server preview of a placed file: the first rows (GeoParquet)
//   POST   /imports/uploads/:id/hints    assist hints for a placed file: counts per input, overall extent, scattered points
//   GET    /imports          own imports (newest first). ?schedule=<uid> is the history of a schedule, ?table=<uid of tables_info> is the history of imports into that table
//   GET    /imports/plan_schema  JSON Schema of ImportPlan (with the pack IDs as an enum; get_import_plan_schema of the AI)
//   POST   /imports/try_date_format  apply a date/time format to a series of values (try_date_format of the AI; no DB used)
//   GET    /imports/targets  import destination candidates (schemas the effective role can CREATE in, whether a new schema can be created, names of existing schemas, reference data)
//   POST   /imports/match    join forecast ({ kind, values }: whether values can join the boundaries of reference data)
//   POST   /imports/locate   municipality containing a point (4326) ({ points: [[x, y], ...] }; scoring of the SRID)
//   POST   /imports/geocode  look up sample addresses ({ values }: precision, matched address, point)
//   GET    /imports/unmatched/:id  list of addresses geocode could not look up (CSV; not stored in the DB, taken from the report storage)
//   POST   /imports/inspect  contents of a URL ({ url, service? }: CKAN resources, ArcGIS layers, WFS feature types, OGC API collections)
//   POST   /imports/sample   sample for a URL preview ({ url, service, resource? }; the body is the file itself)
//   POST   /imports/assist   AI assistance (ImportAssistRequest -> ImportAssistResponse; only proposes a Plan, never runs an import)
//   POST   /imports/glossary glossary attached to AI assistance ({ names, schema? } -> { glossary }: pairs of display name and column name of readable table columns)
//   GET    /imports/:id      status, progress, error
//   DELETE /imports/:id      cancel (queued becomes canceled at once; running is passed to the worker with 202)
//   GET    /imports/schedules[/:id]  schedules (Sync tables). ?table=<uid of tables_info> is the schedules of that table, ?mine=1 is only own even for admins (My account)
//   POST   /imports/schedules        register a schedule ({ scenario: { id } | { uid }, source, target, pattern, timezone, enabled? }).
//                                     A whole scenario takes targets ({ schema, if_exists, tables: [{ series, table, conflict_key? }] }) instead of target
//   PUT    /imports/schedules/:id    change ({ scenario?, source?, target? | targets?, pattern?, timezone?, enabled? })
//   DELETE /imports/schedules/:id    delete
//   POST   /imports/schedules/:id/run  run once now (works even when stopped). 202 { run_id, import_id } (import_id only for a one-table schedule)
//   GET    /imports/schedules/:id/runs[/:run_id]  runs of a schedule: stages, failures, the set of imports a run queued. ?limit= is the list size (default 20, max 100)
//
// Visible: only imports the user started and schedules the user registered (API admins see all). Not visible means 404.

/** API roles that can see and cancel other users' imports. */
const IMPORT_ADMIN_ROLES: UserRole[] = ["admin", "system"]

const LIST_LIMIT = 100

/** Time limit of POST /imports/inspect. */
const URL_REQUEST_TIMEOUT_MS = 30 * 1000
/** Time limit of POST /imports/sample (even a sample may fetch 100 MB). */
const URL_SAMPLE_TIMEOUT_MS = 5 * 60 * 1000
/** Number of POST /imports/sample requests accepted at once (per api process; one uses several times preview_max_bytes of memory). */
const URL_SAMPLE_CONCURRENCY = 2
let urlSamplesRunning = 0
/** Time limit for reading the zip listing of several placed files in a child process at accept time (short because it is only the listing). */
const UPLOAD_INPUTS_TIMEOUT_MS = 60 * 1000

/** Size limit of the plan in multipart (large enough even for a Plan with many columns). */
const PLAN_MAX_BYTES = 1024 * 1024

const importError = (reason: ImportErrorReason, statusCode: number, extra: { message?: string, issues?: ImportPlanIssue[] } = {}): ResponseData => ({
    ...ResponseApiError({ position: "IMPORTS", reason, ...(extra.message ? { message: extra.message } : {}), ...(extra.issues ? { detail: extra.issues } : {}) }),
    statusCode,
})

type Prepared =
    | { ok: true, plan: ImportPlan, importId: string }
    | { ok: false, error: ResponseData }

/** Source table of a Plan that splits an existing table (visible with the effective role). $1 = effective role, $2 = uid */
const SPLIT_SOURCE_SQL = `SELECT v.table_schema AS schema, v.table_name AS name FROM (${VISIBLE_TABLES_SQL}) v WHERE v.uid = $2 LIMIT 1`

// Source of the glossary: of the tables visible to the effective role, those with a column alias (properties.column_labels) or a kz[...] in a column comment. $1 = effective role.
// Only columns the effective role can SELECT (per-column GRANT, read from the current catalog; columns of deleted tables are not included). Row values are not read
const GLOSSARY_SOURCES_SQL = `
SELECT v.table_schema AS schema, v.properties,
       (SELECT pg_catalog.json_agg(c.value)
        FROM pg_catalog.json_array_elements(v.columns) c
        WHERE EXISTS (
            SELECT 1 FROM pg_catalog.pg_attribute a
            WHERE a.attrelid = v.table_oid AND a.attname = (c.value ->> 'name')::name AND a.attnum > 0 AND NOT a.attisdropped
              AND COALESCE(pg_catalog.has_column_privilege(v.effective_role, a.attrelid, a.attnum, 'SELECT'), false)
        )) AS columns
FROM (${VISIBLE_TABLES_SQL}) v
WHERE (v.properties -> 'column_labels') IS NOT NULL OR pg_catalog.strpos(v.columns::text, 'kz[') > 0
`

const splitSourceOf = (plan: ImportSplitPlan, pgRole: string | null) =>
    First<{ schema: string, name: string }>(SPLIT_SOURCE_SQL, [pgRole, plan.source.uid])

/** Checks the import source and destination (shared by accept and schedule registration). Returns a response when it fails. */
const checkPlanAccess = async (plan: ImportPlan, pgRole: string | null, role: UserRole | undefined): Promise<ResponseData | null> => {
    // URL import is stopped by import.url.enabled and access in app.yaml, and automatic scenario fetch by import.scenario_fetch (closed networks).
    // The URL is checked here as far as can be known (scheme, host allow/deny, a literal IP). The DNS check is done at fetch time (safe_fetch.ts)
    if (plan.source.type === "url") {
        if (!CanFetchUrl(role)) {
            return importError("url_fetch_disabled", 403)
        }
        const denied = CheckFetchUrl(plan.source.url, UrlFetchPolicy())
        if (denied) {
            return importError("url_not_allowed", 400, { message: denied })
        }
    }
    if (plan.source.type === "scenario" && !GetImportConfig().scenario_fetch) {
        return importError("scenario_fetch_disabled", 403)
    }
    // Building from a master level: that master and level must be in an active pack
    if (plan.kind === "create" && plan.fill?.type === "master" && !MasterOf(plan.fill.master)?.levels.some(l => l.id === plan.fill?.level)) {
        return importError("source_not_found", 404)
    }
    // Splitting an existing table: the source table must be visible with the effective role (whether it is readable is finally decided by PG at write time)
    const splitSource = plan.kind === "split" ? await splitSourceOf(plan, pgRole) : null
    if (plan.kind === "split" && !splitSource) {
        return importError("source_not_found", 404)
    }
    // Rasters are not created in the user's DB (they live in the kazamap records and storage), so the destination check is not needed.
    // For making data (the table of a Plan), that table is checked
    // Creating an empty table also checks the destination, like an import
    const tablePlan = plan.kind === "table" ? plan : plan.kind === "split" ? SplitTargetPlan(plan) : plan.kind === "create" ? CreateTargetPlan(plan) : RasterTargetPlan(plan)
    if (tablePlan) {
        // An external table can only be written by table imports (not by raster tables, splitting an existing table or creating an empty table)
        const targetError = await CheckImportTarget(tablePlan, pgRole, undefined, plan.kind === "table" ? {} : { external: false })
        if (targetError) {
            return importError(targetError.reason, targetError.statusCode)
        }
    }
    // The source table itself cannot be the destination; replacing is only for tables split from the same source
    const splitTargetError = plan.kind === "split" && splitSource ? await CheckSplitTarget(plan, splitSource) : null
    if (splitTargetError) {
        return importError(splitTargetError.reason, splitTargetError.statusCode,
            splitTargetError.reason === "invalid_plan" ? { message: "the target is the source table" } : {})
    }
    return null
}

/** Validates plan (the multipart string or the value in the JSON body), checks the destination and decides import_id (whatever can be rejected before writing files is rejected here). */
const preparePlan = async (raw: unknown, pgRole: string | null, role: UserRole | undefined): Promise<Prepared> => {
    const value = typeof raw === "string" ? _.parseJSON(raw) : raw
    if (!_.isObject(value) || Array.isArray(value)) {
        return { ok: false, error: importError("invalid_plan", 400, { message: "plan is not a JSON object" }) }
    }
    const parsed = ParseImportPlan(value)
    if (!parsed.ok) {
        return { ok: false, error: importError("invalid_plan", 400, { issues: parsed.issues }) }
    }
    const denied = await checkPlanAccess(parsed.plan, pgRole, role)
    if (denied) {
        return { ok: false, error: denied }
    }
    return { ok: true, plan: parsed.plan, importId: await GenerateImportId() }
}

interface Received {
    prepared: Prepared | null
    /** The file has been written (set only when plan passed). */
    written: boolean
    size: number | null
    failure: ResponseData | null
}

/**
 * Reads multipart. Send plan (a JSON string) first (so it can be validated and rejected before any file is written).
 * The file is streamed to a temp directory as is (never held in memory); above the limit (import.max_upload_bytes) it is 413.
 * busboy does not move on until the file stream is read, so uploads also pause while waiting for the plan check
 */
const receiveMultipart = (event: RequestEvent, pgRole: string | null, maxBytes: number): Promise<Received> => new Promise(resolve => {
    const state: Received = { prepared: null, written: false, size: null, failure: null }
    let preparing: Promise<Prepared> | null = null
    let writing: Promise<void> | null = null
    const fail = (error: ResponseData) => { state.failure ??= error }

    let bb: busboy.Busboy
    try {
        bb = busboy({
            headers: event.headers,
            limits: { files: 1, fields: 8, fieldSize: PLAN_MAX_BYTES, fileSize: maxBytes },
        })
    } catch {
        resolve({ ...state, failure: importError("invalid_request", 400, { message: "multipart/form-data is required" }) })
        return
    }

    bb.on("field", (name, value, info) => {
        if (name !== "plan" || preparing) { return }
        if (info.valueTruncated) {
            fail(importError("invalid_plan", 400, { message: "plan is too large" }))
            return
        }
        preparing = preparePlan(value, pgRole, event.userInfo?.user?.role).then(p => {
            state.prepared = p
            return p
        })
    })

    bb.on("file", (name, stream, info) => {
        if (name !== "file" || writing) {
            stream.resume()
            return
        }
        if (!preparing) {
            fail(importError("invalid_request", 400, { message: "plan must be sent before file" }))
            stream.resume()
            return
        }
        const plan = preparing
        writing = (async () => {
            const p = await plan
            // Automatic scenario fetch does not receive files
            if (!p.ok || p.plan.source.type !== "upload") {
                stream.resume()
                return
            }
            PrepareImportTempDir(p.importId)
            const dest = SourceFilePath(p.importId, p.plan.source.type === "upload" ? p.plan.source.filename : info.filename)
            await pipeline(stream, createWriteStream(dest))
            if (stream.truncated) {
                fail(importError("file_too_large", 413, { message: `max ${maxBytes} bytes` }))
                return
            }
            state.size = (await stat(dest)).size
            state.written = true
        })()
    })

    // Also when cut midway (client abort, broken multipart), return state so the partly written file can be deleted
    const finish = () => {
        Promise.allSettled([preparing, writing]).then(results => {
            for (const r of results) {
                if (r.status === "rejected") {
                    console.warn("[Imports]", "upload failed", r.reason)
                    fail(importError("invalid_request", 400, { message: (r.reason as Error)?.message }))
                }
            }
            resolve(state)
        })
    }
    bb.on("close", finish)
    bb.on("error", (e: Error) => {
        fail(importError("invalid_request", 400, { message: e.message }))
        event.unpipe(bb)
        event.resume()
        finish()
    })
    event.pipe(bb)
})

/** uid of a table (the base if _live) -> destination schema and name. 0 rows when not visible with the effective role. */
const TABLE_REF_SQL = `
WITH v AS (SELECT * FROM (${VISIBLE_TABLES_SQL}) v WHERE v.uid = $2)
SELECT COALESCE(b.uid, v.uid) AS uid, COALESCE(b.table_schema, v.table_schema) AS schema, COALESCE(b.table_name, v.table_name) AS name
FROM v
LEFT JOIN $T{tables_info_live} b ON b.live_uid = v.uid AND b.type = 'kazamap'
LIMIT 1`

const ImportsService = () => {

    /** Visible import (own; API admins see all). null when not visible. */
    const visibleRow = async (uid: string | undefined, event: RequestEvent): Promise<ImportRow | null> => {
        if (!IsUid(uid)) { return null }
        const row = await GetImportRow(uid)
        const user = event.userInfo?.user
        if (!row) { return null }
        if (row.created_user_uid === user?.uid || IMPORT_ADMIN_ROLES.includes(user?.role ?? "guest")) {
            return row
        }
        return null
    }

    const toRecord = async (row: ImportRow) =>
        ToImportRecord(row, row.status === "running" ? await GetIngestProgress(row.uid) : null)

    const isImportAdmin = (event: RequestEvent) => IMPORT_ADMIN_ROLES.includes(event.userInfo?.user?.role ?? "guest")

    /** Visible schedule (registered by the user; API admins see all). null when not visible. */
    const visibleSchedule = async (uid: string | undefined, event: RequestEvent): Promise<ImportScheduleRow | null> => {
        if (!IsUid(uid)) { return null }
        const row = await GetScheduleRow(uid)
        if (!row) { return null }
        return row.created_user_uid === event.userInfo?.user?.uid || isImportAdmin(event) ? row : null
    }

    /** uid of a table (query string) -> destination. null when not visible. */
    const tableRef = async (uid: unknown, event: RequestEvent) =>
        IsUid(uid)
            ? await First<{ uid: string, schema: string, name: string }>(TABLE_REF_SQL, [event.userInfo?.user?.pgRole ?? null, uid])
            : null

    /**
     * JSON POST /imports (the web UI path): { plan, upload_id?, upload_uses? } or { plan, uploads: [{ id, uses? }] }. Uploads move files placed with tus into the
     * temp directory of the import (only fully sent ones, by owner; ClaimUploads in manager/ingest/upload.ts. uses is the number of Plans using the same file;
     * hard links are made until it is used up). Several uploads (files cut out of a zip and ones added later) are allowed only for table Plans whose input is decided by an entry
     * (source.entries, source.entry); the job picks, per input, the zip that has it (UploadSourceInputs in source.ts)
     */
    const receiveJson = async (data: unknown, event: RequestEvent, pgRole: string | null): Promise<Received> => {
        const state: Received = { prepared: null, written: false, size: null, failure: null }
        const parsed = ParseImportRequest(data ?? {})
        if (!parsed.ok) {
            return { ...state, failure: importError("invalid_request", 400, { issues: parsed.issues }) }
        }
        const uploads = ImportRequestUploads(parsed.request)
        state.prepared = await preparePlan(parsed.request.plan, pgRole, event.userInfo?.user?.role)
        const prepared = state.prepared
        if (!prepared.ok) { return state }
        const source = prepared.plan.source
        if (source.type !== "upload") {
            return uploads.length || parsed.request.upload_uses !== undefined ? { ...state, failure: importError("invalid_request", 400, { message: "upload_id is only for upload sources" }) } : state
        }
        if (uploads.length === 0) { return state }
        if (uploads.length > 1 && (prepared.plan.kind !== "table" || !("entries" in source && source.entries || "entry" in source && source.entry) || "layers" in source && source.layers || "layer" in source && source.layer)) {
            return { ...state, failure: importError("invalid_request", 400, { message: "several uploads need a table plan with source.entries or source.entry" }) }
        }
        PrepareImportTempDir(prepared.importId)
        try {
            const claims = uploads.map((u, i) => ({ ...u, dest: SourceFilePath(prepared.importId, source.filename, i) }))
            // Several placed files: at accept time, check that the Plan input is in one of the zips (400 if not; it must not reach the job as read_failed and use up the remaining placed files).
            // The zip listing reads up to the file size at once, so it is read in a child process (not into the api main process memory)
            const plan = prepared.plan
            const check = uploads.length > 1 && plan.kind === "table"
                ? (paths: string[]) => RunUploadInputsInChild({
                    type: "upload_inputs", plan, paths, workDir: ImportTempDir(prepared.importId),
                }, new AbortController().signal, UPLOAD_INPUTS_TIMEOUT_MS).catch(e => {
                    throw e instanceof IngestError && e.reason === "read_failed" ? new IngestError("invalid_request", e.message) : e
                })
                : undefined
            const claimed = await ClaimUploads(claims, event.userInfo?.user?.uid ?? null, check)
            return { ...state, written: true, size: claimed.size }
        } catch (e) {
            if (!(e instanceof IngestError)) { throw e }
            return { ...state, failure: importError(e.reason, e.reason === "upload_not_found" ? 404 : e.reason === "invalid_request" ? 400 : 409, e.message !== e.reason ? { message: e.message } : {}) }
        }
    }

    /**
     * POST /imports - accepts an import (202 { import_id }). multipart (for APIs) or JSON (web UI; upload_id points to a file placed with tus).
     * SECURITY (privileges): the destination check (CheckImportTarget) uses the effective role (pg_role). The worker does SET LOCAL ROLE to the recorded pg_role
     * before CREATE (manager/ingest/write.ts), so even when it passes here the final decision is PG
     */
    const post_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const user = event.userInfo?.user
            const pgRole = user?.pgRole ?? null
            // A regular user who has not chosen a role (and, in strict mode, one with no role) is not queued. The worker sees only the recorded pg_role (null), so simple mode
            // would write with the connection role unless stopped here. Strict mode also returns at the entrance instead of queuing an import that would fail (the worker RequireStrictRole stays as a guard)
            if (RoleMissingFor(user)) { return importError("role_required", 403) }
            const json = /^application\/json\b/i.test(String(event.headers["content-type"] ?? ""))
            const { max_upload_bytes } = GetImportConfig()
            // Obviously large ones are rejected before reading (with some room for multipart boundaries)
            const length = Number(event.headers["content-length"])
            if (!json && Number.isFinite(length) && length > max_upload_bytes + PLAN_MAX_BYTES * 2) {
                return importError("file_too_large", 413, { message: `max ${max_upload_bytes} bytes` })
            }
            // So the worker runs even for the first import after setup (does nothing if already started)
            await StartIngest()

            const received = json ? await receiveJson(params.data, event, pgRole) : await receiveMultipart(event, pgRole, max_upload_bytes)
            const { prepared, failure } = received
            const cleanup = () => prepared?.ok && RemoveImportTempDir(prepared.importId)
            if (failure) {
                cleanup()
                return failure
            }
            if (!prepared) {
                return importError("invalid_request", 400, { message: "plan is required" })
            }
            if (!prepared.ok) {
                return prepared.error
            }
            const { plan, importId } = prepared
            if (plan.source.type === "scenario" || plan.source.type === "url") {
                // Temp directory for fetched files (the worker comes to take them)
                PrepareImportTempDir(importId)
            } else if (plan.source.type === "table" || plan.source.type === "none") {
                // Splitting an existing table and creating an empty table do not read files
            } else if (!received.written) {
                cleanup()
                return importError("missing_file", 400)
            }
            try {
                await InsertImport({
                    uid: importId,
                    plan,
                    pg_role: pgRole,
                    source_name: plan.source.type === "upload" ? plan.source.filename
                        : plan.source.type === "url" ? plan.source.url
                            : (plan.kind === "table" || plan.kind === "raster") && plan.scenario ? plan.scenario.id
                                : plan.kind === "split" ? await splitSourceOf(plan, pgRole).then(t => t ? `${t.schema}.${t.name}` : null) : null,
                    source_size: received.size,
                    created_user_uid: user?.uid ?? null,
                })
                await EnqueueIngest(importId)
            } catch (e) {
                cleanup()
                // Even if the record remains, without a job the cleanup (CleanupIngest) turns it into a failure
                throw e
            }
            return { ...ResponseJson({ import_id: importId } satisfies ImportAccepted), statusCode: 202 }
        },
        { role: "user" },
    ]

    /** Server preview failure -> response (internal paths are not shown). */
    const previewFailure = (e: unknown): ResponseData => {
        if (!(e instanceof IngestError)) { throw e }
        const status: Partial<Record<ImportErrorReason, number>> = {
            upload_not_found: 404, upload_incomplete: 409, preview_busy: 429, invalid_request: 400, timeout: 504, read_crashed: 422,
        }
        const message = e.message !== e.reason ? e.message.replaceAll(UploadDir(), "<temp>") : undefined
        return importError(e.reason, status[e.reason] ?? 422, message ? { message } : {})
    }

    /**
     * Resumable uploads (tus) and server previews of placed files (manager/ingest/upload.ts).
     * POST /imports/uploads (create) and HEAD / PATCH / DELETE /imports/uploads/:id go to the tus server.
     * POST /imports/uploads/:id/inspect, preview and hints return JSON / parquet.
     * SECURITY (ownership): the owner check is in upload.ts (onUploadCreate / onIncomingRequest, ClaimUpload, PreviewUpload). GET is not allowed through
     */
    const uploads = async (params: HandleResponseRequestParams, event: RequestEvent) => {
        const [id, action, ...rest] = params.path ?? []
        if (!action) {
            await UploadServer().handle(event, params.response)
            return
        }
        const reply = (data: ResponseData) => ExpressResponse(params.response, data)
        if (event.method !== "POST" || !["inspect", "preview", "hints"].includes(action) || rest.length > 0) {
            return reply(ResponseStatusCode(404))
        }
        const userUid = event.userInfo?.user?.uid ?? null
        if (action === "hints") {
            // Assist hints: counts per input, overall extent, scattered points
            const hints = ParseUploadHintsRequest(params.data ?? {})
            if (!hints.ok) {
                return reply(importError("invalid_request", 400, { issues: hints.issues }))
            }
            // When the request is dropped (the web UI switched to another file or closed the screen), stop reading (frees a slot of the preview concurrency limit)
            const abort = new AbortController()
            params.response.on("close", () => abort.abort())
            try {
                return reply(ResponseJson(await HintUpload(id, userUid, hints.request, abort.signal)))
            } catch (e) {
                return reply(previewFailure(e))
            }
        }
        const parsed = ParseServerPreviewRequest(params.data ?? {})
        if (!parsed.ok) {
            return reply(importError("invalid_request", 400, { issues: parsed.issues }))
        }
        try {
            const res = await PreviewUpload(id, userUid, parsed.request, action === "inspect" ? "inspect" : "rows")
            if (action === "inspect") {
                return reply(ResponseJson(res.inspection))
            }
            const filename = await UploadFilename(id, userUid)
            return reply({
                statusCode: 200,
                headers: {
                    "Content-Type": "application/vnd.apache.parquet",
                    // Target and layer (the chosen one, or the default if none is chosen). The browser compares them with entry / layer of the Plan
                    "X-Import-Entry": encodeURIComponent(res.inspection.entry ?? ""),
                    ...(filename ? { "X-Import-Filename": encodeURIComponent(filename) } : {}),
                },
                body: res.parquet,
            })
        } catch (e) {
            return reply(previewFailure(e))
        }
    }
    const uploadsDef: HandleResponseServiceDef = [uploads, { role: "user", enableSubPath: true, handleResponse: true }]

    /** GET /imports - own imports (newest first) / GET /imports/:id - one */
    const get_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            if (path.length === 0) {
                const query = (params.queryString ?? {}) as AnyObject
                // History: per schedule or per table. Non-admins see only their own imports
                if (!_.isNil(query.schedule) || !_.isNil(query.table)) {
                    const schedule = _.isNil(query.schedule) ? null : await visibleSchedule(String(query.schedule), event)
                    const table = _.isNil(query.table) ? null : await tableRef(query.table, event)
                    if ((!_.isNil(query.schedule) && !schedule) || (!_.isNil(query.table) && !table)) { return ResponseStatusCode(404) }
                    const rows = await ListImportHistory(
                        { ...(schedule ? { schedule: schedule.uid } : {}), ...(table ? { table } : {}) },
                        // The history of a schedule, if the schedule is visible, includes whoever queued it (queuing is done as the registrant)
                        schedule || isImportAdmin(event) ? null : event.userInfo?.user?.uid ?? null,
                        LIST_LIMIT,
                    )
                    return ResponseJson(await Promise.all(rows.map(toRecord)))
                }
                const rows = await ListImportRows(event.userInfo?.user?.uid ?? null, LIST_LIMIT)
                return ResponseJson(await Promise.all(rows.map(toRecord)))
            }
            if (path.length !== 1) {
                return ResponseStatusCode(404)
            }
            const row = await visibleRow(path[0], event)
            return row ? ResponseJson(await toRecord(row)) : ResponseStatusCode(404)
        },
        { role: "user" },
    ]

/**
 * Tables that can be built from a master level: the top level of the first pack with a master, looking from the head of the active regions.
 * The table name is the English level name as a snake_case plural (Prefecture -> prefectures, State -> states). If that is not a valid identifier, <master>_<level>
 */
const masterFillOf = (): ImportMasterFill | null => {
    const entries = MasterEntries()
    const region = ActiveRegions(GetConfig<AppConfig>("app") || null).find(r => entries.some(e => e.pack.manifest.id === r))
    const def = entries.find(e => e.pack.manifest.id === region)?.def ?? entries[0]?.def
    const level = def?.levels[0]
    if (!def || !level) { return null }
    const word = (level.label.en_US ?? level.id).trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
    const plural = word.endsWith("s") ? word : word.endsWith("y") ? `${word.slice(0, -1)}ies` : `${word}s`
    const table = /^[a-z][a-z0-9_]{0,62}$/.test(plural) && !plural.startsWith("kz_") ? plural : `${def.id.replace(/\./g, "_")}_${level.id}`
    return { master: def.id, level: level.id, label: level.label, table }
}

    /** GET /imports/targets - import destination candidates */
    const get_targets: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent) => {
            const pgRole = event.userInfo?.user?.pgRole ?? null
            // A regular user with no current role is not shown the schemas creatable or tables referable with the connection role (an import would also be 403 role_required)
            const hidden = HidesUserTables(event.userInfo?.user)
            const [privileges, references, existing] = await Promise.all([
                hidden ? null : FetchPrivileges(pgRole), hidden ? {} : ReferenceInfos(pgRole), First<{ names: string[] }>(EXISTING_SCHEMAS_SQL, []),
            ])
            const config = GetImportConfig()
            const targets: ImportTargets = {
                schemas: privileges?.creatable_schemas ?? [],
                can_create_schema: privileges?.can_create_schema ?? false,
                existing_schemas: existing?.names ?? [],
                default_schema: config.default_schema,
                max_upload_bytes: config.max_upload_bytes,
                upload_max_bytes: config.upload.max_bytes,
                references,
                scenario_fetch: config.scenario_fetch,
                url_fetch: CanFetchUrl(event.userInfo?.user?.role),
                url_preview_max_bytes: config.url.preview_max_bytes,
                ai: AiInfo(event.userInfo?.user?.role),
                report_ttl_days: config.report_ttl_days,
                sync: { ...config.sync, notify: (({ email, webhooks }) => email || webhooks.length > 0)(NotifyInfo()) },
                master_fill: privileges?.creatable_schemas?.length ? masterFillOf() : null,
            }
            return ResponseJson(targets)
        },
        { role: "user" },
    ]

    /**
     * DELETE /imports/:id - cancel. A queued import becomes canceled and its temp files are deleted (200).
     * A running one is passed to the worker (202; check GET for whether it became canceled). 409 when already finished
     */
    const delete_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            const row = path.length === 1 ? await visibleRow(path[0], event) : null
            if (!row) {
                return ResponseStatusCode(404)
            }
            if (IMPORT_FINISHED_STATUSES.includes(row.status)) {
                return importError("already_finished", 409)
            }
            if (row.status === "queued") {
                // Set the record to canceled first (it is no longer queued, so the worker does nothing even if it picks it up). If too late, treat it like running
                const canceled = await TransitionImport(row.uid, ["queued"], "canceled", { finish: true, error: { reason: "canceled" } })
                if (canceled) {
                    await RemoveQueuedIngest(row.uid)
                    RemoveImportTempDir(row.uid)
                    // For an import of a schedule run, check whether the run can be finished (for running, the worker calls this on cancel)
                    await OnScheduledImportFinished(canceled).catch(e => console.warn("[Imports]", "schedule hook failed", canceled.uid, e))
                    return ResponseJson(await toRecord(canceled))
                }
            }
            await RequestIngestCancel(row.uid)
            const latest = await GetImportRow(row.uid)
            return { ...ResponseJson(await toRecord(latest ?? row)), statusCode: 202 }
        },
        { role: "user" },
    ]

    /** Response when reference data cannot be read (missing, columns lacking, no privilege to read). */
    const referenceFailure = (e: unknown): ResponseData => {
        if (e instanceof ReferenceError) { return importError(e.reason, e.reason === "reference_not_found" ? 404 : 422, { message: e.message }) }
        if (e instanceof RoleNotConfiguredError) { return importError(e.reason, e.statusCode) }
        const code = (e as { code?: string })?.code ?? (_.parseJSON((e as Error)?.message ?? "") as { code?: string } | null)?.code
        if (code === "42501") { return importError("permission_denied", 403) }
        throw e
    }

    /**
     * POST /imports/match - join forecast. Body { kind: code ID (e.g. jp.municipality; aliases allowed), values: string[] } (up to REFERENCE_MATCH_MAX).
     * Reports how many sample values of the web UI join the boundaries and which codes do not. Reference data is read with the effective role
     */
    const post_match: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const data = (params.data ?? {}) as AnyObject
            const kind: CodeJoinKind = typeof data.kind === "string" ? CanonicalId("code", data.kind) : ""
            const values = data.values as unknown[]
            if (!CodeJoinKinds().includes(kind) || !Array.isArray(values) || values.length > REFERENCE_MATCH_MAX) {
                return importError("invalid_request", 400, { message: `kind and values (max ${REFERENCE_MATCH_MAX})` })
            }
            const user = event.userInfo?.user
            if (RoleMissingFor(user)) { return importError("role_required", 403) }
            try {
                return ResponseJson(await MatchReferenceCodes(kind, values.map(v => v === null || v === undefined ? "" : String(v)), user?.pgRole ?? null, user?.uid ?? null))
            } catch (e) {
                return referenceFailure(e)
            }
        },
        { role: "user", readOnly: true },
    ]

    /**
     * POST /imports/locate - the municipality containing a point (lon, lat; EPSG:4326), used to score the SRID.
     * Body { points: [[x, y], ...] } (up to REFERENCE_LOCATE_MAX points). The response is, in point order, { code, prefecture_name, municipality_name, ward_name } or null
     */
    const post_locate: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const points = ((params.data ?? {}) as AnyObject).points as unknown
            const valid = Array.isArray(points) && points.length <= REFERENCE_LOCATE_MAX
                && points.every(p => Array.isArray(p) && p.length === 2 && p.every(n => typeof n === "number" && Number.isFinite(n)))
            if (!valid) {
                return importError("invalid_request", 400, { message: `points: [[x, y], …] (max ${REFERENCE_LOCATE_MAX})` })
            }
            const user = event.userInfo?.user
            if (RoleMissingFor(user)) { return importError("role_required", 403) }
            try {
                return ResponseJson(await LocateMunicipalities(points as [number, number][], user?.pgRole ?? null, user?.uid ?? null))
            } catch (e) {
                return referenceFailure(e)
            }
        },
        { role: "user", readOnly: true },
    ]

    /**
     * POST /imports/geocode - look up sample addresses. Body { values: string[] (up to REFERENCE_GEOCODE_MAX), geocoder?: geocoder ID
     * (default when omitted) }. The response is, in value order, { level, address, point: [x, y] (4326) }. Reference data is read with the effective role. Addresses are never sent outside
     */
    const post_geocode: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const data = (params.data ?? {}) as AnyObject
            const values = data.values as unknown
            if (!Array.isArray(values) || values.length > REFERENCE_GEOCODE_MAX) {
                return importError("invalid_request", 400, { message: `values (max ${REFERENCE_GEOCODE_MAX})` })
            }
            const geocoder = data.geocoder === undefined || typeof data.geocoder === "string" ? GeocoderFor(data.geocoder as string | undefined) : null
            if (!geocoder) { return importError("invalid_request", 400, { message: "geocoder is not in this build" }) }
            const user = event.userInfo?.user
            if (RoleMissingFor(user)) { return importError("role_required", 403) }
            try {
                return ResponseJson(await GeocodeReferenceSamples(geocoder, values.map(v => v === null || v === undefined ? "" : String(v)), user?.pgRole ?? null, user?.uid ?? null))
            } catch (e) {
                return referenceFailure(e)
            }
        },
        { role: "user", readOnly: true },
    ]

    /**
     * GET /imports/unmatched/:id - list of addresses geocode could not look up (CSV; not put in the DB but kept somewhere so it can be served).
     * The contents are the user's addresses, so only the user who imported and API admins can see them (visibleRow). 404 once expired and deleted
     */
    const get_unmatched: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            if (path.length !== 1) { return ResponseStatusCode(404) }
            const row = await visibleRow(path[0], event)
            if (!row) { return ResponseStatusCode(404) }
            const body = await GetImportReportStorage().get(row.uid, "geocode_unmatched.csv")
            if (!body) { return ResponseStatusCode(404) }
            return {
                statusCode: 200,
                headers: {
                    "Content-Type": "text/csv; charset=utf-8",
                    "Content-Disposition": `attachment; filename="geocode_unmatched_${row.uid}.csv"`,
                    "Cache-Control": "no-store",
                },
                body,
            }
        },
        { role: "user", enableSubPath: true },
    ]

    /** Input of a URL import ({ url, service?, resource? }). Returns a response if invalid. */
    const urlRequest = (data: AnyObject, needService: boolean, role: UserRole | undefined): { url: string, service: UrlService | null, resource: string | null } | ResponseData => {
        if (!CanFetchUrl(role)) { return importError("url_fetch_disabled", 403) }
        const url = typeof data.url === "string" ? data.url.trim() : ""
        const service = data.service === undefined || data.service === null ? null : data.service as UrlService
        const resource = typeof data.resource === "string" && data.resource ? data.resource : null
        if (!url || url.length > URL_MAX_LENGTH || (service !== null && !URL_SERVICES.includes(service)) || (needService && !service)
            || (resource !== null && resource.length > 256)) {
            return importError("invalid_request", 400, { message: "url, service, resource" })
        }
        const denied = CheckFetchUrl(url, UrlFetchPolicy())
        if (denied) { return importError("url_not_allowed", 400, { message: denied }) }
        return { url, service, resource }
    }

    /** URL fetch failure -> response (status code per reason). */
    const urlFailure = (e: unknown): ResponseData => {
        if (!(e instanceof IngestError)) { throw e }
        const status: Partial<Record<ImportErrorReason, number>> = {
            url_not_allowed: 400, unsupported_source: 400, url_fetch_disabled: 403, preview_too_large: 413, fetch_failed: 502,
        }
        return importError(e.reason, status[e.reason] ?? 400, { message: e.message })
    }

    /**
     * POST /imports/inspect - inspects the contents of a URL. Body { url, service? } (service is guessed from the URL when absent).
     * SECURITY (SSRF): the api fetches a URL the user typed (it must pass the safe_fetch.ts check). Anyone who can import may call it
     */
    const post_inspect: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const req = urlRequest((params.data ?? {}) as AnyObject, false, event.userInfo?.user?.role)
            if (!("url" in req)) { return req }
            try {
                return ResponseJson(await InspectUrl(req.url, req.service, { policy: UrlFetchPolicy(), signal: AbortSignal.timeout(URL_REQUEST_TIMEOUT_MS) }))
            } catch (e) {
                return urlFailure(e)
            }
        },
        { role: "user", readOnly: true },
    ]

    /**
     * POST /imports/sample - sample for a URL preview (when the browser cannot fetch directly because of CORS).
     * Body { url, service, resource? }. The response body is the file itself (up to import.url.preview_max_bytes; line-based text only the head,
     * a feature service only the first page). The name is X-Import-Filename (URI-encoded); X-Import-Truncated: 1 when only the head
     */
    const post_sample: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const req = urlRequest((params.data ?? {}) as AnyObject, true, event.userInfo?.user?.role)
            if (!("url" in req)) { return req }
            // A sample holds the whole thing in memory (up to preview_max_bytes), so at most URL_SAMPLE_CONCURRENCY run at once
            if (urlSamplesRunning >= URL_SAMPLE_CONCURRENCY) { return importError("url_busy", 429) }
            urlSamplesRunning++
            try {
                const sample = await FetchUrlSample(
                    { url: req.url, service: req.service!, ...(req.resource ? { resource: req.resource } : {}) },
                    { policy: UrlFetchPolicy(), signal: AbortSignal.timeout(URL_SAMPLE_TIMEOUT_MS), maxBytes: GetImportConfig().url.preview_max_bytes },
                )
                return {
                    statusCode: 200,
                    headers: {
                        "Content-Type": "application/octet-stream",
                        "X-Import-Filename": encodeURIComponent(sample.filename),
                        "X-Import-Truncated": sample.truncated ? "1" : "0",
                        ...(sample.size !== null ? { "X-Import-Size": String(sample.size) } : {}),
                    },
                    body: sample.data,
                }
            } catch (e) {
                return urlFailure(e)
            } finally {
                urlSamplesRunning--
            }
        },
        { role: "user", readOnly: true },
    ]

    /** AI failure -> response (status code per reason). */
    const aiFailure = (e: unknown): ResponseData => {
        if (!(e instanceof IngestError)) { throw e }
        const status: Partial<Record<ImportErrorReason, number>> = {
            ai_auth_failed: 502, ai_rate_limited: 429, ai_refused: 422, ai_invalid_output: 502, ai_failed: 502,
        }
        console.warn("[IMPORTS]", "AI assist failed", e.reason, e.message)
        return importError(e.reason, status[e.reason] ?? 502, { message: e.message })
    }

    /**
     * POST /imports/assist - AI assistance. The body is ImportAssistRequest (what the web UI showed on screen and the user agreed to).
     * The response is only a proposal (ImportAssistResponse). No import is run.
     * SECURITY (AI access): 403 ai_disabled when ai in app.yaml is absent, the role is not in ai.access, or the provider is gemini (relay only). The key is used only inside provider.ts
     */
    const post_assist: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const config = GetAiConfig()
            if (!CanUseImportAssist(config, event.userInfo?.user?.role)) {
                return importError("ai_disabled", 403)
            }
            const parsed = ParseImportAssistRequest(params.data ?? {})
            if (!parsed.ok) {
                return importError("invalid_request", 400, { issues: parsed.issues })
            }
            try {
                return ResponseJson(await SuggestImportPlan(config, parsed.request, AbortSignal.timeout(config.timeoutMs * 3)))
            } catch (e) {
                return aiFailure(e)
            }
        },
        { role: "user", readOnly: true },
    ]

    /**
     * POST /imports/translate - automatic English translation. The body is ImportTranslateRequest (Japanese table and column names, samples, glossary).
     * The response maps original name -> English snake_case (ImportTranslateResponse). When ai.auto_translate is on, the web UI sends it after the preread (the web UI checks which switch;
     * if sent while off it only translates, and the import does not change).
     * SECURITY (AI access): usable under the same conditions as /imports/assist (403 ai_disabled when AI assistance is unavailable). The key is used only inside provider.ts
     */
    const post_translate: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const config = GetAiConfig()
            if (!CanUseImportAssist(config, event.userInfo?.user?.role)) {
                return importError("ai_disabled", 403)
            }
            const parsed = ParseImportTranslateRequest(params.data ?? {})
            if (!parsed.ok) {
                return importError("invalid_request", 400, { issues: parsed.issues })
            }
            try {
                return ResponseJson(await TranslateImportNames(config, parsed.request, AbortSignal.timeout(config.timeoutMs * 3)))
            } catch (e) {
                return aiFailure(e)
            }
        },
        { role: "user", readOnly: true },
    ]

    /**
     * POST /imports/glossary - glossary attached to AI assistance. The body is { names: file column names, schema?: destination schema }.
     * The returned glossary goes into what the web UI sends (glossary of ImportAssistRequest), is shown on screen, and is sent after the user agrees (the api does not add it in assist).
     * SECURITY (privileges, privacy): collects only the display names and column names of columns the effective role can SELECT, from tables visible to it (VISIBLE_TABLES_SQL). 403 ai_disabled when AI assistance is unavailable
     */
    const post_glossary: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            // A regular user with no current role is not shown the column names of tables visible with the connection role (an import would also be 403 role_required)
            if (HidesUserTables(event.userInfo?.user)) {
                return importError("role_required", 403)
            }
            if (!CanUseImportAssist(GetAiConfig(), event.userInfo?.user?.role)) {
                return importError("ai_disabled", 403)
            }
            const parsed = ParseImportGlossaryRequest(params.data ?? {})
            if (!parsed.ok) {
                return importError("invalid_request", 400, { issues: parsed.issues })
            }
            const rows = await Rows<{ schema: string, columns: TableColumn[] | null, properties: Record<string, unknown> | null }>(
                GLOSSARY_SOURCES_SQL, [event.userInfo?.user?.pgRole ?? null]) ?? []
            const tables = rows.map(r => {
                const labels = ColumnLabelsOf(r.properties)
                return {
                    schema: r.schema,
                    columns: (r.columns ?? []).filter(c => !/^(geometry|geography)\b/i.test(c.type))
                        .map(c => ({ name: c.name, display_name: ResolveColumnDisplay(c.name, c.comment, labels).display_name })),
                }
            })
            const glossary = BuildImportGlossary(parsed.request.names, tables, parsed.request.schema ?? null, ASSIST_GLOSSARY_MAX)
            return ResponseJson({ glossary } satisfies ImportGlossaryResponse)
        },
        { role: "user", readOnly: true },
    ]

    // ------------------------------------------------------------------ schedules (Sync tables)

    /** Reasons to stop a destination when registering a whole-scenario schedule (cannot write to the schema; a table shape mismatch is an import failure at run time). */
    const WHOLE_TARGET_SCHEMA_ERRORS: ImportErrorReason[] = ["system_schema", "schema_not_found", "forbidden_schema"]

    const scheduleError = (reason: ImportErrorReason, statusCode: number, extra: { message?: string, issues?: ImportPlanIssue[] } = {}): ResponseData =>
        ({ ...ResponseApiError({ position: "IMPORTS_SCHEDULES", reason, ...(extra.message ? { message: extra.message } : {}), ...(extra.issues ? { detail: extra.issues } : {}) }), statusCode })

    /**
     * GET /imports/schedules - own schedules (admins see all). ?table=<uid of tables_info> is the schedules into that table.
     *   ?mine=1 is only the ones the user registered, even for admins (My account)
     * GET /imports/schedules/:id - one
     * GET /imports/schedules/:id/runs - runs (newest first; ?limit= default 20, max 100) / GET /imports/schedules/:id/runs/:run_id - one run
     *   (only for people who can see the schedule = visibleSchedule)
     */
    const get_schedules: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            const query = (params.queryString ?? {}) as AnyObject
            if (path.length === 1) {
                const row = await visibleSchedule(path[0], event)
                return row ? ResponseJson(await ToScheduleRecord(row)) : ResponseStatusCode(404)
            }
            if ((path.length === 2 || path.length === 3) && path[1] === "runs") {
                const row = await visibleSchedule(path[0], event)
                if (!row) { return ResponseStatusCode(404) }
                if (path.length === 3) {
                    const run = IsUid(path[2]) ? await GetScheduleRunRecord(row.uid, path[2]) : null
                    return run ? ResponseJson(run) : ResponseStatusCode(404)
                }
                const limit = Math.min(100, Math.max(1, Number.parseInt(String(query.limit ?? "20"), 10) || 20))
                return ResponseJson(await ListScheduleRunRecords(row.uid, limit))
            }
            if (path.length) { return ResponseStatusCode(404) }
            const all = isImportAdmin(event) && query.mine !== "1"
            const mine = all ? null : event.userInfo?.user?.uid ?? null
            // Empty when narrowing has no uid (null means "all", so it must not be mixed up and return everyone's)
            if (!all && mine === null) { return ResponseJson([]) }
            let rows: ImportScheduleRow[]
            if (!_.isNil(query.table)) {
                const table = await tableRef(query.table, event)
                if (!table) { return ResponseStatusCode(404) }
                rows = (await ListScheduleRowsForTable(table.schema, table.name)).filter(r => mine === null || r.created_user_uid === mine)
            } else {
                rows = await ListScheduleRows(mine)
            }
            return ResponseJson(await Promise.all(rows.map(ToScheduleRecord)))
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * Checks a schedule (register, change): the Plan built from the time and scenario (BuildSchedulePlan), and the source and destination (checkPlanAccess).
     * user is the user and role at run time (the registrant for registration; the owner for a change: even if an admin edits, the owner's role is used). Returns a response when it fails
     */
    const checkSchedule = async (
        values: Pick<ImportScheduleRow, "source" | "target" | "targets" | "pattern" | "timezone"> & { scenario: ImportScheduleScenario },
        user: { pgRole: string | null, role: UserRole | undefined },
    ): Promise<ResponseData | null> => {
        if (!GetImportConfig().sync.enabled) { return scheduleError("not_schedulable", 403, { message: "import.sync.enabled is false" }) }
        const invalid = CheckSchedulePattern(values.pattern, values.timezone)
        if (invalid) { return scheduleError("invalid_schedule", 400, { message: invalid }) }
        if (values.targets) { return checkWholeSchedule({ ...values, targets: values.targets }, user) }
        if (!values.target) { return scheduleError("invalid_request", 400, { message: "target or targets is required" }) }
        const built = await BuildSchedulePlan({ ...values, target: values.target }, user.pgRole)
        if (!built.ok) { return scheduleError(built.reason, built.reason === "scenario_not_found" ? 404 : 400, { issues: built.issues }) }
        return checkPlanAccess(built.plan, user.pgRole, user.role)
    }

    /**
     * Checks a whole-scenario schedule: the whole scenario and zip URL (WholeScheduleScenario), whether the URL may be fetched, and the destination schema.
     * The per-table Plan is not known until the zip is read (which reader matches), so here, per table of the destination list, only whether the schema can be written
     * with the first reader of the whole scenario (the schema check of CheckImportTarget) is checked. A table shape mismatch is an import failure at run time (finally PG)
     */
    const checkWholeSchedule = async (
        values: { scenario: ImportScheduleScenario, source: ImportScheduleRow["source"], targets: NonNullable<ImportScheduleRow["targets"]> },
        user: { pgRole: string | null, role: UserRole | undefined },
    ): Promise<ResponseData | null> => {
        const whole = await WholeScheduleScenario(values.scenario, values.source)
        if (!whole.ok) { return scheduleError(whole.reason, whole.reason === "scenario_not_found" ? 404 : 400, { issues: whole.issues }) }
        if (values.source.type !== "url") { return scheduleError("invalid_plan", 400) }
        if (!CanFetchUrl(user.role)) { return importError("url_fetch_disabled", 403) }
        const denied = CheckFetchUrl(values.source.url, UrlFetchPolicy())
        if (denied) { return importError("url_not_allowed", 400, { message: denied }) }
        const { schema, if_exists, tables } = values.targets
        // Even if the destination list is empty, check the schema can create tables of a new series (the table name is provisional)
        for (const t of tables.length ? tables : [{ table: "kz_schedule_check", conflict_key: undefined }]) {
            const input = UserScenarioImportPlan(whole.tables[0].plan, { type: "upload", filename: "download.zip" },
                { schema, table: t.table, if_exists, create_schema: false, ...t.conflict_key ? { conflict_key: t.conflict_key } : {} }, whole.ref)
            const parsed = ParseImportPlan(input)
            if (!parsed.ok || parsed.plan.kind !== "table") { continue }
            const error = await CheckImportTarget(parsed.plan, user.pgRole)
            if (error && WHOLE_TARGET_SCHEMA_ERRORS.includes(error.reason)) { return scheduleError(error.reason, error.statusCode) }
        }
        return null
    }

    /**
     * POST /imports/schedules - registers a schedule (body ImportScheduleCreate). The response is ImportScheduleRecord (201)
     * POST /imports/schedules/:id/run - run once now (works even when stopped; 409 running if the previous run has not finished). 202 { run_id, import_id }
     *
     * SECURITY (privileges): queued as the registrant's import and written with the registrant's pg_role at run time (manager/ingest/schedule.ts).
     * The source and destination check (checkPlanAccess) uses the effective role at registration time. The final decision is PG at run time
     */
    const post_schedules: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            const user = event.userInfo?.user
            // A regular user with no chosen role (and, in strict mode, one with no role) is not registered (a run writes with the recorded role, so registering with null would depend on
            // the owner's default role at each run time). Return before waking the worker
            if (!path.length && RoleMissingFor(user)) { return scheduleError("role_required", 403) }
            await StartIngest()
            if (path.length === 2 && path[1] === "run") {
                const row = await visibleSchedule(path[0], event)
                if (!row) { return ResponseStatusCode(404) }
                const res = await RunSchedule(row.uid, true)
                if (!res.started) {
                    const status: Record<typeof res.reason, number> = {
                        not_found: 404, disabled: 409, running: 409, owner_missing: 409, invalid_plan: 409, scenario_not_found: 409, sync_disabled: 403,
                    }
                    const reason: Record<typeof res.reason, ImportErrorReason> = {
                        not_found: "invalid_request", disabled: "not_schedulable", running: "not_finished", owner_missing: "permission_denied",
                        invalid_plan: "invalid_plan", scenario_not_found: "scenario_not_found", sync_disabled: "not_schedulable",
                    }
                    return scheduleError(reason[res.reason], status[res.reason], { message: res.reason })
                }
                return { ...ResponseJson({ run_id: res.run_id, import_id: res.import_id } satisfies ImportScheduleRunAccepted), statusCode: 202 }
            }
            if (path.length) { return ResponseStatusCode(404) }
            const parsed = ParseImportScheduleCreate(params.data ?? {})
            if (!parsed.ok) { return scheduleError("invalid_request", 400, { issues: parsed.issues }) }
            const { scenario, source, pattern, timezone, enabled } = parsed.request
            const target = parsed.request.target ?? null
            const targets = parsed.request.targets ?? null
            const denied = await checkSchedule({ scenario, source, target, targets, pattern, timezone }, { pgRole: user?.pgRole ?? null, role: user?.role })
            if (denied) { return denied }
            const uid = await InsertScheduleVersion({
                uid: null, scenario, source, target, targets, pg_role: user?.pgRole ?? null, pattern, timezone, enabled, disabled_reason: null,
                created_user_uid: user?.uid ?? null, updated_user_uid: user?.uid ?? null,
            })
            const row = (await GetScheduleRow(uid))!
            await SyncScheduleJob(row, uid)
            return { ...ResponseJson(await ToScheduleRecord(row)), statusCode: 201 }
        },
        { role: "user", enableSubPath: true },
    ]

    /** PUT /imports/schedules/:id - change (body ImportScheduleUpdate; resuming clears the stop reason). The response is ImportScheduleRecord */
    const put_schedules: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            const row = path.length === 1 ? await visibleSchedule(path[0], event) : null
            if (!row) { return ResponseStatusCode(404) }
            const parsed = ParseImportScheduleUpdate(params.data ?? {})
            if (!parsed.ok) { return scheduleError("invalid_request", 400, { issues: parsed.issues }) }
            const next = { ...row, scenario: ScheduleScenarioOf(row), ..._.pickBy(parsed.request, v => v !== undefined) } as ImportScheduleRow & { scenario: ImportScheduleScenario }
            // The destination is either one table or the whole (replaced by whichever was written)
            if (parsed.request.targets) { next.target = null }
            if (parsed.request.target) { next.targets = null }
            // The check uses the owner's run role (even if an admin edits, the run uses the owner's role). When only stopping, the Plan is not looked at
            const stopsOnly = parsed.request.enabled === false && Object.keys(_.pickBy(parsed.request, v => v !== undefined)).length === 1
            if (!stopsOnly) {
                const runAs = await ScheduleRunAs(row)
                if (!runAs || runAs.pgRole === undefined) { return scheduleError("permission_denied", 409, { message: "owner_missing" }) }
                const denied = await checkSchedule(next, { pgRole: runAs.pgRole, role: runAs.role })
                if (denied) { return denied }
            }
            await InsertScheduleVersion({
                ...next,
                // The stop reason is kept only while it stays stopped
                disabled_reason: next.enabled ? null : parsed.request.enabled === false ? null : row.disabled_reason,
                updated_user_uid: event.userInfo?.user?.uid ?? null,
            })
            const latest = (await GetScheduleRow(row.uid))!
            await SyncScheduleJob(latest, row.uid)
            return ResponseJson(await ToScheduleRecord(latest))
        },
        { role: "user", enableSubPath: true },
    ]

    /** DELETE /imports/schedules/:id - delete (imported tables and history remain) */
    const delete_schedules: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            const row = path.length === 1 ? await visibleSchedule(path[0], event) : null
            if (!row) { return ResponseStatusCode(404) }
            await InsertScheduleVersion({ ...row, scenario: ScheduleScenarioOf(row), updated_user_uid: event.userInfo?.user?.uid ?? null, deleted: true })
            await SyncScheduleJob(null, row.uid)
            return ResponseJson({ uid: row.uid })
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * GET /imports/plan_schema - JSON Schema of ImportPlan (with the scenarios, normalizations, etc. of this build's packs as an enum).
     * Read by get_import_plan_schema of the AI (the MCP bundle does not include packs, so it cannot build the enum itself)
     */
    const get_plan_schema: ServiceDef = [
        async () => ResponseJson({ schema: ImportPlanJsonSchema() } satisfies ImportPlanSchemaResponse),
        { role: "user" },
    ]

    /**
     * POST /imports/try_date_format - apply a date/time format to a series of values (DateFormatTryRequest -> DateFormatTryResponse).
     * Read by try_date_format of the AI (era and AM/PM words come from the api packs; the MCP bundle does not include packs). A pure computation that looks at neither DB nor files.
     * A format error is issues in a 200 (so the AI can fix it); a wrong body shape is 400 invalid_request
     */
    const post_try_date_format: ServiceDef = [
        async (params: RequestParams) => {
            const parsed = ParseDateFormatTryRequest(params.data ?? {})
            if (!parsed.ok) {
                return importError("invalid_request", 400, { issues: parsed.issues })
            }
            const ctx = { ...DateFormatPackContext(), base: DateFormatBaseOf(parsed.request.timezone ?? null) }
            return ResponseJson(TryDateFormat(parsed.request, ctx))
        },
        { role: "user", readOnly: true },
    ]

    return {
        post_index,
        get_plan_schema,
        post_try_date_format,
        post_schedules,
        get_schedules,
        put_schedules,
        delete_schedules,
        post_assist,
        post_translate,
        post_glossary,
        get_index,
        get_targets,
        post_match,
        post_locate,
        post_geocode,
        get_unmatched,
        post_inspect,
        post_sample,
        delete_index,
        // tus (HEAD and PATCH are passed by the router only for tus)
        post_uploads: uploadsDef,
        head_uploads: uploadsDef,
        patch_uploads: uploadsDef,
        delete_uploads: uploadsDef,
    }
}

export default ImportsService
