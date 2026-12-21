// Sync tables: scheduled imports.
//
// - A scheduled import holds a scenario, a source and a target. The Plan is built from the scenario at every run, so editing the scenario changes the next runs
//   (whoever edits it, runs always use the latest). A scenario is a pack's ({ id }) or a user's ({ uid }; import_scenarios).
//   Deleting a user scenario stops the scheduled imports that refer to it (disabled_reason = scenario_deleted).
// - Only table imports whose source can be fetched again (URL import, open data scenario) can be scheduled.
//   An uploaded file cannot be fetched again, so a re-import means giving the file again on the screen.
// - From the second run on the table exists, so target.if_exists is replace or append (with error, the second run would fail with table_exists).
// - A run uses the registering user's pg_role as recorded at registration (it is stored and writes with that role; the schedule stops if the role is removed
//   from the roles the registering user may use).
// - The time is a cron pattern of 5 fields (minute hour day month weekday) and a time zone. The minute must be a single number (at most once an hour).
// Shared by the API and the web UI, so this file must not depend on Node APIs.

import * as z from "zod"
import {
    ImportPlanSchema, ImportScheduleSourceSchema, ImportTableTargetSchema, IsTimeZone, type ImportError, type ImportPlan, type ImportPlanIssue, type ImportStatus,
    type ImportTablePlan,
} from "./import"
import { SERIES_NAME_MAX } from "../ingest/series"
import { URL_FILE_SERVICES, type UrlService } from "../ingest/url_source"

/** Import sources that can be scheduled (those that can be fetched again). The set may change, so check with includes. */
export const IMPORT_SCHEDULE_SOURCES = ["url", "scenario"] as const

/** The 5 cron fields. The minute is a single number 0 to 59 (at most once an hour); the others are numbers, * , - /, and English abbreviations for month and weekday. */
const CRON_RE = /^([0-5]?[0-9])\s+([0-9*,/-]+)\s+([0-9*,/-]+|\?)\s+([0-9A-Za-z*,/-]+)\s+([0-9A-Za-z*,/-]+|\?)$/

export { IsTimeZone }

/** Shape of a cron string (the API verifies its validity with cron-parser) */
export const IsScheduleCronPattern = (s: string) => s.length <= 100 && CRON_RE.test(s.trim())

/** Choices shown on the screen (as cron patterns). "Other" means writing cron directly. */
export const IMPORT_SCHEDULE_PRESETS = {
    hourly: "0 * * * *",
    daily: "0 3 * * *",
    weekly: "0 3 * * 1",
    monthly: "0 3 1 * *",
} as const
export type ImportSchedulePreset = keyof typeof IMPORT_SCHEDULE_PRESETS

const pattern = z.string().trim().refine(IsScheduleCronPattern, { message: "a 5-field cron pattern (one number for the minute)", params: { reason: "invalid_schedule" } })
const timezone = z.string().refine(IsTimeZone, { message: "a time zone name (such as Europe/London)", params: { reason: "invalid_schedule" } })

/** Whether a Plan can be scheduled (returns the reason if not, null if it can) */
export const ScheduleBlocker = (plan: ImportPlan): string | null => {
    if (plan.kind === "raster") { return "a raster cannot be scheduled" }
    if (plan.kind !== "table") { return "splitting an existing table cannot be scheduled" }
    if (!(IMPORT_SCHEDULE_SOURCES as readonly string[]).includes(plan.source.type)) { return "only sources that can be fetched again (URL, public data scenario)" }
    if (plan.target.if_exists === "error") { return "set target.if_exists to replace or append for later runs" }
    if (plan.target.create_schema) { return "a Plan that creates a schema cannot be scheduled" }
    return null
}

const schedulablePlan = ImportPlanSchema.superRefine((plan, ctx) => {
    const blocker = ScheduleBlocker(plan)
    if (blocker) { ctx.addIssue({ code: "custom", path: [], message: blocker, params: { reason: "not_schedulable" } }) }
})

/** The scenario a scheduled import refers to. A pack scenario is an id; a user scenario (import_scenarios) is a uid. */
export const ImportScheduleScenarioSchema = z.union([
    z.strictObject({ id: z.string().min(1).max(64) }),
    z.strictObject({ uid: z.string().min(1).max(19) }),
])
export type ImportScheduleScenario = z.infer<typeof ImportScheduleScenarioSchema>

/** Destination. For later runs, if_exists must be replace or append and no schema is created (same as ScheduleBlocker; checked again on the assembled Plan). */
const target = ImportTableTargetSchema.superRefine((t, ctx) => {
    if (t.if_exists === "error") { ctx.addIssue({ code: "custom", path: ["if_exists"], message: "use replace or append for later runs", params: { reason: "not_schedulable" } }) }
    if (t.create_schema) { ctx.addIssue({ code: "custom", path: ["create_schema"], message: "a schedule cannot create a schema", params: { reason: "not_schedulable" } }) }
})

/** Maximum number of rows in the destination table of a whole scheduled import (the same 200 as tables of a whole scenario and groups of grouping rules) */
export const IMPORT_SCHEDULE_TABLES_MAX = 200

/**
 * One row of the destination table of a whole scheduled import. series is the default table name from the grouping (SeriesGroup.name of GroupImportSeries; null for a group without a name.
 * Several rows may have null; they are applied to unnamed groups in the order they appear in the zip). table is the actual table name (it keeps a rename made at registration).
 * conflict_key is the key used when updating an external table by key (the value at registration; the same as target.conflict_key).
 */
const wholeTable = z.strictObject({
    series: z.string().min(1).max(SERIES_NAME_MAX).nullable(),
    table: ImportTableTargetSchema.shape.table,
    conflict_key: ImportTableTargetSchema.shape.conflict_key,
})

/**
 * Destination of a whole scheduled import: one schema, a table mapping grouping names to table names, and one replace or append mode for everything.
 * A series not in the table (a new series) gets a new table named after the grouping name and is added to the table (kazamap adds the new version of the schedule). Tables of series that disappeared are left alone.
 */
export const ImportScheduleTargetsSchema = z.strictObject({
    schema: ImportTableTargetSchema.shape.schema,
    if_exists: z.enum(["replace", "append"]),
    tables: z.array(wholeTable).max(IMPORT_SCHEDULE_TABLES_MAX).default([]),
}).superRefine((t, ctx) => {
    const series = new Set<string | null>()
    const tables = new Set<string>()
    t.tables.forEach((r, i) => {
        if (r.series !== null && series.has(r.series)) { ctx.addIssue({ code: "custom", path: ["tables", i, "series"], message: "the same series name appears twice", params: { reason: "duplicate_table" } }) }
        if (tables.has(r.table.toLowerCase())) { ctx.addIssue({ code: "custom", path: ["tables", i, "table"], message: "the same table appears twice", params: { reason: "duplicate_table" } }) }
        series.add(r.series)
        tables.add(r.table.toLowerCase())
    })
})
export type ImportScheduleTargets = z.infer<typeof ImportScheduleTargetsSchema>
export type ImportScheduleTargetsInput = z.input<typeof ImportScheduleTargetsSchema>

/** URL kinds usable as the source of a whole scheduled import (those that fetch one zip; feature services and spreadsheets do not yield a zip) */
export const WHOLE_SCHEDULE_URL_SERVICES: UrlService[] = URL_FILE_SERVICES.filter(s => s !== "google_sheets")

/** The destination is either one table (target) or the whole (targets), not both */
const oneTarget = (v: { target?: unknown, targets?: unknown }, ctx: z.RefinementCtx) => {
    if ((v.target === undefined) === (v.targets === undefined)) {
        ctx.addIssue({ code: "custom", path: ["target"], message: "either target (one table) or targets (a whole scenario)", params: { reason: "invalid_request" } })
    }
}

/**
 * Body of POST /imports/schedules (scenario, source and destination; the API builds and validates the Plan).
 * A whole scenario uses targets instead of target.
 */
const createRequest = z.strictObject({
    scenario: ImportScheduleScenarioSchema,
    source: ImportScheduleSourceSchema,
    target: target.optional(),
    targets: ImportScheduleTargetsSchema.optional(),
    pattern,
    timezone,
    enabled: z.boolean().default(true),
}).superRefine(oneTarget)

/** Body of PUT /imports/schedules/:id (only what changes; target and targets cannot be written together, and writing one drops the other) */
const updateRequest = z.strictObject({
    scenario: ImportScheduleScenarioSchema.optional(),
    source: ImportScheduleSourceSchema.optional(),
    target: target.optional(),
    targets: ImportScheduleTargetsSchema.optional(),
    pattern: pattern.optional(),
    timezone: timezone.optional(),
    enabled: z.boolean().optional(),
}).refine(v => Object.values(v).some(x => x !== undefined), { message: "nothing to change", params: { reason: "invalid_request" } })
    .refine(v => v.target === undefined || v.targets === undefined, { message: "target and targets cannot be used together", params: { reason: "invalid_request" } })

/** Draft of a scheduled import by AI (a plan and the time; it becomes a scenario when registered on the screen; see draft_schedule_import in shared/ai/tools/draft.ts) */
const draftRequest = z.object({
    plan: schedulablePlan,
    pattern,
    timezone,
})

export type ImportScheduleCreate = z.infer<typeof createRequest>
export type ImportScheduleCreateInput = z.input<typeof createRequest>
export type ImportScheduleUpdate = z.infer<typeof updateRequest>
export type ImportScheduleUpdateInput = z.input<typeof updateRequest>

const toIssues = (error: z.ZodError): ImportPlanIssue[] => error.issues.map(i => ({
    path: i.path.filter((p): p is string | number => typeof p !== "symbol"),
    code: i.code,
    ...(i.code === "custom" && typeof i.params?.reason === "string" ? { reason: i.params.reason } : {}),
    message: i.message,
}))

/** Validates the body of POST /imports/schedules */
export const ParseImportScheduleCreate = (value: unknown): { ok: true, request: ImportScheduleCreate } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = createRequest.safeParse(value)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: toIssues(res.error) }
}

/** Validates the body of PUT /imports/schedules/:id */
export const ParseImportScheduleUpdate = (value: unknown): { ok: true, request: ImportScheduleUpdate } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = updateRequest.safeParse(value)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: toIssues(res.error) }
}

/** Validates an AI scheduled import draft (plan, pattern, timezone) */
export const ParseImportScheduleDraft = (value: unknown): { ok: true } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = draftRequest.safeParse(value)
    return res.success ? { ok: true } : { ok: false, issues: toIssues(res.error) }
}

/** Takes the source and destination of a scheduled import from an import Plan (for registration on the screen; null if the source cannot be fetched again) */
export const ScheduleSourceTargetOf = (plan: ImportTablePlan): { source: ImportScheduleCreateInput["source"], target: ImportScheduleCreateInput["target"] } | null =>
    plan.source.type === "url" || plan.source.type === "scenario"
        ? { source: plan.source, target: { ...plan.target, create_schema: false, if_exists: plan.target.if_exists === "error" ? "replace" : plan.target.if_exists } }
        : null

/**
 * Why a scheduled import stopped. failures: kazamap stopped it after consecutive failures (import.sync.max_failures in app.yaml).
 * owner_missing: the registering user was deleted or has a role that cannot import (for URL imports, also when removed from import.url.access).
 * scenario_deleted: the user scenario it refers to was deleted (choosing another scenario resumes it). null when the user stopped it.
 */
export type ImportScheduleDisabledReason = "failures" | "owner_missing" | "scenario_deleted"

/**
 * State of one run of a scheduled import. running: in the middle of fetching, preread, grouping or importing.
 * succeeded: all imports finished with no failure (still a success if some were canceled). failed: fetching, preread or grouping failed, or any import failed.
 * canceled: all imports were canceled (counted neither as a consecutive failure nor as a success).
 */
export type ImportScheduleRunStatus = "running" | "succeeded" | "failed" | "canceled"
export const IMPORT_SCHEDULE_RUN_FINISHED: ImportScheduleRunStatus[] = ["succeeded", "failed", "canceled"]

/**
 * State of a run whose imports have all finished (failed if any failed, canceled if all were canceled, otherwise succeeded). A run with no imports counts as a success,
 * but a run of a whole scheduled import that could not enqueue a single import is failed by the run's job with no_tables_matched.
 */
export const ScheduleRunStatusOf = (statuses: ImportStatus[]): Exclude<ImportScheduleRunStatus, "running"> =>
    statuses.includes("failed") ? "failed" : statuses.length > 0 && statuses.every(s => s === "canceled") ? "canceled" : "succeeded"

/**
 * Stage of a run: downloading (fetch), reading (preread), grouping, then importing.
 * A run of a one-table scheduled import has only importing (the import fetches by itself). A finished run keeps its last stage.
 */
export type ImportScheduleRunStage = "downloading" | "reading" | "grouping" | "importing"

/**
 * Result of the grouping of a run of a whole scheduled import (import_schedule_runs.summary).
 * files: number of data inputs that were preread. tables: tables for which an import was enqueued (created marks a new series that was not in the table and was added to it in this run).
 * unmatched: groups that were not imported (no_scenario_table: no reading in the whole scenario matches; invalid_plan: a Plan cannot be built with the matched reading).
 * excluded: files left out by exclude of the grouping rules.
 */
export interface ImportScheduleRunSummary {
    files: number
    tables: { series: string | null, table: string, files: string[], scenario_table: number, created: boolean, import_id: string }[]
    unmatched: { series: string | null, files: string[], reason: "no_scenario_table" | "invalid_plan", message?: string }[]
    excluded: string[]
}

/** Progress of a run (only while fetching or in preread; progress of the run's BullMQ job) */
export type ImportScheduleRunProgress =
    | { stage: "downloading", processed_bytes: number, total_bytes: number | null }
    | { stage: "reading", done: number, total: number }

/** The last run of a scheduled import (for a one-table schedule, the import of that run) */
export interface ImportScheduleRun {
    /** uid of the run (GET /imports/schedules/:id/runs/:run_id) */
    run_id: string
    /** The import of a run of a one-table schedule (the import job screen). null for a whole schedule, or a run that has not enqueued an import yet. */
    import_id: string | null
    status: ImportScheduleRunStatus
    /** Failure of the run (fetching, preread, grouping), or for a one-table schedule the import's failure */
    error: ImportError | null
    /** Stage of the run (rows in My account and the info tab show the current stage) */
    stage: ImportScheduleRunStage | null
    /** Progress of fetching and preread (only during a run of a whole schedule; null otherwise) */
    progress: ImportScheduleRunProgress | null
    /** Number of imports the run enqueued, and how many finished and failed (the "k / M tables" of importing) */
    imports: { total: number, finished: number, failed: number }
    started_at: string | null
    finished_at: string | null
}

/** An import enqueued by a run (imports of GET /imports/schedules/:id/runs) */
export interface ImportScheduleRunImport {
    import_id: string
    status: ImportStatus
    target_schema: string | null
    target_table: string | null
    table_uid: string | null
    row_count: number | null
    error: ImportError | null
    started_at: string | null
    finished_at: string | null
}

/** One item of GET /imports/schedules/:id/runs, and GET /imports/schedules/:id/runs/:run_id */
export interface ImportScheduleRunRecord {
    run_id: string
    schedule_uid: string
    /** A run enqueued by "run now" */
    manual: boolean
    status: ImportScheduleRunStatus
    stage: ImportScheduleRunStage | null
    /** Failure of fetching, preread or grouping (an import's failure is in error of imports) */
    error: ImportError | null
    /** Summary of the grouping result (whole schedules only, after grouping finished) */
    summary: ImportScheduleRunSummary | null
    /** Progress of fetching and preread (only during a run of a whole schedule; null otherwise) */
    progress: ImportScheduleRunProgress | null
    created_at: string
    started_at: string | null
    finished_at: string | null
    /** Imports enqueued by the run (in the order enqueued) */
    imports: ImportScheduleRunImport[]
}

/** Response of POST /imports/schedules/:id/run (202; import_id only for a one-table schedule) */
export interface ImportScheduleRunAccepted {
    run_id: string
    import_id: string | null
}

/** One item of GET /imports/schedules, and GET /imports/schedules/:id */
export interface ImportScheduleRecord {
    uid: string
    /** The scenario it refers to (id for packs, uid for user scenarios) */
    scenario: ImportScheduleScenario
    /** Scenario name (title of a user scenario; the id for packs; null for a deleted scenario) */
    scenario_title: string | null
    source: ImportPlan["source"]
    /** Destination of a one-table schedule (null for a whole schedule) */
    target: ImportTablePlan["target"] | null
    /** Destination of a whole schedule (null for a one-table schedule) */
    targets: ImportScheduleTargets | null
    /** List of destination tables (one for a one-table schedule; the tables of the destination table for a whole schedule; looked up from a table's info tab) */
    target_tables: string[]
    pattern: string
    timezone: string
    enabled: boolean
    disabled_reason: ImportScheduleDisabledReason | null
    target_schema: string | null
    target_table: string | null
    /** URL or scenario name (for display) */
    source_name: string | null
    /** Table of the last successful import (uid in tables_info) */
    table_uid: string | null
    created_user_uid: string | null
    created_at: string
    updated_at: string
    /** When it runs next (null if stopped) */
    next_run_at: string | null
    last_run: ImportScheduleRun | null
    /** Number of consecutive failures since the last success */
    consecutive_failures: number
}

