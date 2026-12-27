import { CronExpressionParser } from "cron-parser"
import { Client, First, Query, RollbackAndRelease, Rows, pgClient } from "kazamap-shared/helpers/db"
import { GuardTransaction } from "@src/manager/db_guard"
import { EffectiveRole } from "@src/gateway/auth"
import { RoleUnchosen } from "@src/manager/role_conn"
import { IMPORT_FINISHED_STATUSES, ImportError, ImportPlanInput, ImportPlanIssue, ImportStatus, ImportTablePlan, ParseImportPlan } from "kazamap-shared/types/import"
import {
    ImportScheduleDisabledReason, ImportScheduleRecord, ImportScheduleRunImport, ImportScheduleRunProgress, ImportScheduleRunRecord, ImportScheduleRunStage,
    ImportScheduleRunStatus, ImportScheduleRunSummary, ImportScheduleScenario, ImportScheduleTargets, ScheduleBlocker, ScheduleRunStatusOf, WHOLE_SCHEDULE_URL_SERVICES,
} from "kazamap-shared/types/import_schedule"
import { UserScenarioImportPlan } from "kazamap-shared/types/user_scenarios"
import type { ScenarioTableDef } from "kazamap-shared/plugin/types"
import type { ImportSeriesRules } from "kazamap-shared/ingest/series"
import { ScenarioOf } from "kazamap-shared/plugin/registry"
import { BuildScenarioPlan, ScenarioGeometryReferences } from "kazamap-shared/ingest/scenarios"
import { GetUserScenarioRow } from "@src/manager/user_scenarios"
import { ReferenceInfos } from "./reference"
import { NotifyEvent } from "kazamap-shared/types/setup"
import type { UserRole } from "kazamap-shared/types/auth"
import { Notify } from "@src/manager/notify"
import { FillText, NotifyTexts, NotifyTextsFor, NotifyLocale } from "@src/manager/mail_texts"
import { EnqueueIngest, EnqueueScheduleRun, GetScheduleRunProgress, HasPendingScheduleRunJob, ListScheduleJobs, RemoveScheduleJob, UpsertScheduleJob } from "./queue"
import { CanFetchUrl, GenerateImportId, GetImportConfig, ImportRow, InsertImport, PrepareImportTempDir } from "./store"

// Sync tables: scheduled imports.
// - A schedule holds a scenario (a pack's id or a user scenario's uid), a source and a target, and builds the Plan on every run
//   (BuildSchedulePlan). Editing the scenario changes the next run (always the latest, whoever edits it).
//   If a user's scenario was deleted, the schedule is stopped (scenario_deleted; deleting the scenario also stops it: StopSchedulesForScenario)
// - The ledger is kazamap_meta.import_schedules (an immutable log + _live). Each execution is a run, kept in the run ledger import_schedule_runs
//   (an immutable log + _live); the imports a run enqueued point to the run with schedule_run_uid. A one-table schedule is also "a run + one import".
//   Whether the previous run finished, how consecutive failures are counted and notifications are all counted per run (not per import)
// - The times are BullMQ job schedulers (id = "sync:<uid>"). The ledger is the source of truth, and BullMQ is reconciled with it at worker startup
//   and when the ledger changes (ReconcileSchedules)
// - One execution (RunSchedule) only creates a run and the import records (imports) and enqueues ingest. The import itself is the same as an ordinary import (worker/ingest.ts)
// - A whole-scenario schedule (a whole scenario + the destination table targets): RunSchedule creates a run (downloading) and enqueues the run job
//   (schedule_run.ts). The run job fetches the URL once, then preread -> sort -> match -> enqueue an import per table
// - If the previous run has not finished, this run is skipped (runs never overlap). A run ends when all its imports have ended (FinishScheduleRunIfDone).
//   If the end record is lost (for example the process died before the hook), the next execution and cleanup (SettleScheduleRuns) finish it again from the imports
// - The execution is enqueued as the registering user's import and written with **the role at registration (import_schedules.pg_role)**
//   (a user can hold several roles, so "the current one" is not unique). If the role is removed from the roles the user may use, it stops (owner_missing).
//   With no record (the user had no role at registration), the user's default role is used. If the user was deleted, it stops: owner_missing
// - When a run ends (OnScheduleRunFinished), consecutive failures are counted, and when import.sync.max_failures in app.yaml is reached, it stops and notifies (one notice per run)
//
// SECURITY (execution role and notices):
// - Execution role: import_schedules.pg_role (the role at registration) must be in pg_roles of the registering user in users_live (schedules of a deleted user,
//   a user who became a guest, or a user whose role was removed are stopped). With no record, the registering user's default role
// - Do not put values of the user's data in notice bodies (failure reasons, table names, import sources)

export interface ImportScheduleRow {
    uid: string
    scenario_id: string | null
    scenario_uid: string | null
    source: ImportTablePlan["source"]
    /** Destination of a one-table schedule (null for a whole-scenario schedule) */
    target: ImportTablePlan["target"] | null
    /** Destination of a whole-scenario schedule (null for a one-table schedule) */
    targets: ImportScheduleTargets | null
    pg_role: string | null
    pattern: string
    timezone: string
    enabled: boolean
    disabled_reason: ImportScheduleDisabledReason | null
    source_name: string | null
    target_schema: string | null
    target_table: string | null
    /** List of destination tables (rows of older versions are null: look at target_table) */
    target_tables: string[] | null
    created_user_uid: string | null
    updated_user_uid: string | null
    created_at: Date
    updated_at: Date
}

const LIVE_COLUMNS = `uid, scenario_id, scenario_uid, source, target, targets, pg_role, pattern, timezone, enabled, disabled_reason, source_name, target_schema, target_table,
    target_tables, created_user_uid, updated_user_uid, created_at, updated_at`

/** List of destination tables (one for a one-table schedule; for a whole-scenario schedule, the tables of the destination table) */
export const ScheduleTargetTables = (row: Pick<ImportScheduleRow, "target" | "targets">): string[] =>
    row.target ? [row.target.table] : row.targets?.tables.map(t => t.table) ?? []

/** The destination shown in notices (schema.table for one table; for a whole scenario, the schema and the number of tables) */
const scheduleTargetLabel = (row: Pick<ImportScheduleRow, "targets" | "target_schema" | "target_table">, t: NotifyTexts) =>
    row.targets ? FillText(t.target_whole, { schema: row.targets.schema, count: row.targets.tables.length }) : `${row.target_schema}.${row.target_table}`

export const GetScheduleRow = (uid: string, client?: pgClient) =>
    First<ImportScheduleRow>(`SELECT ${LIVE_COLUMNS} FROM $T{import_schedules_live} WHERE uid = $1`, [uid], client)

/** List of schedules (if userUid is not null, only those registered by that user; newest first) */
export const ListScheduleRows = async (userUid: string | null, client?: pgClient) =>
    await Rows<ImportScheduleRow>(`
        SELECT ${LIVE_COLUMNS} FROM $T{import_schedules_live}
        WHERE $1::text IS NULL OR created_user_uid = $1
        ORDER BY created_at DESC, uid`, [userUid], client) ?? []

/** Schedules that import into a table (the table's info tab; looked up by schema and name. A whole-scenario schedule counts when the table is in its destination table) */
export const ListScheduleRowsForTable = async (schema: string, table: string, client?: pgClient) =>
    await Rows<ImportScheduleRow>(`
        SELECT ${LIVE_COLUMNS} FROM $T{import_schedules_live}
        WHERE target_schema = $1 AND (target_table = $2 OR $2 = ANY(target_tables))
        ORDER BY created_at DESC, uid`, [schema, table], client) ?? []

/** Schedules that refer to a user scenario (when deleting the scenario) */
export const ListScheduleRowsForScenario = async (scenarioUid: string, client?: pgClient) =>
    await Rows<ImportScheduleRow>(`SELECT ${LIVE_COLUMNS} FROM $T{import_schedules_live} WHERE scenario_uid = $1 ORDER BY created_at DESC, uid`, [scenarioUid], client) ?? []

/** The scenario a schedule refers to (API shape) */
export const ScheduleScenarioOf = (row: Pick<ImportScheduleRow, "scenario_id" | "scenario_uid">): ImportScheduleScenario =>
    row.scenario_uid ? { uid: row.scenario_uid } : { id: row.scenario_id ?? "" }

/** Display name of the import source (decided the same way as imports.source_name: the URL itself for a URL, the pack scenario id for automatic fetch) */
export const ScheduleSourceName = (values: { source: ImportTablePlan["source"], scenario: ImportScheduleScenario }) =>
    values.source.type === "url" ? values.source.url : "id" in values.scenario ? values.scenario.id : null

export type SchedulePlanResult =
    | { ok: true, plan: ImportTablePlan, scenarioTitle: string }
    | { ok: false, reason: "scenario_not_found" | "invalid_plan", issues: ImportPlanIssue[] }

/**
 * Builds and validates the import Plan from scenario + source + target (on every register, change and run). pgRole is the role used to check whether the position reference
 * (the pack's geometryWithReference) can be joined (the registering user at registration; the role at registration at run time). A user scenario has no automatic fetch, so its source is only a URL
 */
export const BuildSchedulePlan = async (values: { scenario: ImportScheduleScenario, source: ImportTablePlan["source"], target: ImportTablePlan["target"] }, pgRole: string | null, client?: pgClient): Promise<SchedulePlanResult> => {
    const { scenario, source, target } = values
    let input: ImportPlanInput
    if ("uid" in scenario) {
        const row = await GetUserScenarioRow(scenario.uid, client)
        if (!row) { return { ok: false, reason: "scenario_not_found", issues: [{ path: ["scenario", "uid"], code: "custom", reason: "scenario_not_found", message: "no such scenario" }] } }
        if (source.type !== "url") {
            return { ok: false, reason: "invalid_plan", issues: [{ path: ["source", "type"], code: "custom", reason: "not_applicable", message: "a saved scenario is used with a URL" }] }
        }
        // A whole scenario (tables) cannot be used for a one-table schedule (a whole-scenario schedule is a separate path)
        if (!row.plan) {
            return { ok: false, reason: "invalid_plan", issues: [{ path: ["scenario", "uid"], code: "custom", reason: "not_applicable", message: "a scenario for a whole zip (tables) cannot be used for a schedule of one table" }] }
        }
        input = UserScenarioImportPlan(row.plan, source, target, { uid: row.uid, version: new Date(row.updated_at).toISOString() })
        const parsed = checkSchedulePlan(input)
        return parsed.ok ? { ...parsed, scenarioTitle: row.title } : parsed
    }
    const def = ScenarioOf(scenario.id)
    if (!def) { return { ok: false, reason: "scenario_not_found", issues: [{ path: ["scenario", "id"], code: "custom", reason: "scenario_not_found", message: "no such scenario" }] } }
    const needed = ScenarioGeometryReferences(def)
    const references = needed.length && def.plan.geometryWithReference
        ? Object.entries(await ReferenceInfos(pgRole).catch(() => ({}))).filter(([, r]) => r.exists && r.readable).map(([k]) => k)
        : undefined
    input = {
        ...BuildScenarioPlan(def, { source: source as Parameters<typeof BuildScenarioPlan>[1]["source"], schema: target.schema, table: target.table, replace: false, references }),
        target,
    } as ImportPlanInput
    const parsed = checkSchedulePlan(input)
    return parsed.ok ? { ...parsed, scenarioTitle: def.id } : parsed
}

const checkSchedulePlan = (input: ImportPlanInput): { ok: true, plan: ImportTablePlan } | { ok: false, reason: "invalid_plan", issues: ImportPlanIssue[] } => {
    const parsed = ParseImportPlan(input)
    if (!parsed.ok) { return { ok: false, reason: "invalid_plan", issues: parsed.issues } }
    const blocker = ScheduleBlocker(parsed.plan)
    if (blocker || parsed.plan.kind !== "table") {
        return { ok: false, reason: "invalid_plan", issues: [{ path: [], code: "custom", reason: "not_schedulable", message: blocker ?? "table imports only" }] }
    }
    return { ok: true, plan: parsed.plan }
}

export type WholeScheduleScenarioResult =
    | { ok: true, title: string, tables: ScenarioTableDef[], rules: ImportSeriesRules | null, ref: NonNullable<ImportTablePlan["user_scenario"]> }
    | { ok: false, reason: "scenario_not_found" | "invalid_plan", issues: ImportPlanIssue[] }

/**
 * Checks the scenario and source of a whole-scenario schedule (on every register, change and run). The scenario must be a user's whole scenario
 * (one with tables; a pack's tables are not used for schedules for now). The source must be a URL that fetches one zip (WHOLE_SCHEDULE_URL_SERVICES).
 * The Plan per table is built and validated by the run job after sorting (which reader matches is not known until the zip is read)
 */
export const WholeScheduleScenario = async (scenario: ImportScheduleScenario, source: ImportTablePlan["source"], client?: pgClient): Promise<WholeScheduleScenarioResult> => {
    const notApplicable = (path: (string | number)[], message: string): WholeScheduleScenarioResult =>
        ({ ok: false, reason: "invalid_plan", issues: [{ path, code: "custom", reason: "not_applicable", message }] })
    if (!("uid" in scenario)) { return notApplicable(["scenario"], "a schedule of a whole zip uses a saved scenario (uid)") }
    const row = await GetUserScenarioRow(scenario.uid, client)
    if (!row) { return { ok: false, reason: "scenario_not_found", issues: [{ path: ["scenario", "uid"], code: "custom", reason: "scenario_not_found", message: "no such scenario" }] } }
    if (!row.tables) { return notApplicable(["scenario", "uid"], "a scenario of one table cannot be used for a schedule of a whole zip (use target)") }
    if (source.type !== "url" || !WHOLE_SCHEDULE_URL_SERVICES.includes(source.service)) {
        return notApplicable(["source"], "a schedule of a whole zip fetches a file from a URL (file / ckan)")
    }
    return { ok: true, title: row.title, tables: row.tables, rules: row.series_rules, ref: { uid: row.uid, version: new Date(row.updated_at).toISOString() } }
}

/**
 * The import source shown in notices. A URL can hold a token in its query or path (a public sheet's URL can itself be the key),
 * so only the host name is shown. A scenario shows its id. Notices go outside kazamap (mail, Slack), so they show less than the screen (source_name)
 */
const notifySourceName = (row: ImportScheduleRow, t: NotifyTexts): string | null => {
    if (row.source.type !== "url") { return ScheduleSourceName({ source: row.source, scenario: ScheduleScenarioOf(row) }) }
    try {
        // The form in the notice's language (ja: "URL (host)")
        return FillText(t.source_url, { host: new URL(row.source.url).host })
    } catch {
        return "URL"
    }
}

/** Adds a new version (create, change, stop, delete). If uid is null, a new one is created. Returns the uid of the row added */
export const InsertScheduleVersion = async (values: {
    uid: string | null
    scenario: ImportScheduleScenario
    source: ImportTablePlan["source"]
    /** The destination of one table and the destination of a whole scenario (targets) are one or the other */
    target: ImportTablePlan["target"] | null
    targets?: ImportScheduleTargets | null
    pg_role: string | null
    pattern: string
    timezone: string
    enabled: boolean
    disabled_reason: ImportScheduleRow["disabled_reason"]
    created_user_uid: string | null
    updated_user_uid: string | null
    deleted?: boolean
}, client?: pgClient): Promise<string> => {
    const row = await First<{ uid: string }>(`
        INSERT INTO $T{import_schedules} (
            uid, created_user_uid, updated_user_uid, scenario_id, scenario_uid, source, target, targets, pg_role, pattern, timezone, enabled, disabled_reason,
            source_name, target_schema, target_table, target_tables, deleted_at
        )
        VALUES (COALESCE($1, $T{gen_uid}()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, CASE WHEN $18::boolean THEN pg_catalog.clock_timestamp() END)
        RETURNING uid`, [
        values.uid, values.created_user_uid, values.updated_user_uid,
        "id" in values.scenario ? values.scenario.id : null, "uid" in values.scenario ? values.scenario.uid : null,
        JSON.stringify(values.source), values.target ? JSON.stringify(values.target) : null, values.targets ? JSON.stringify(values.targets) : null,
        values.pg_role, values.pattern, values.timezone,
        values.enabled, values.disabled_reason, ScheduleSourceName(values),
        values.target?.schema ?? values.targets?.schema ?? null, values.target?.table ?? null,
        ScheduleTargetTables({ target: values.target, targets: values.targets ?? null }),
        values.deleted === true,
    ], client)
    return row!.uid
}

/**
 * Checks the contents of the cron expression (its shape is already checked by IsScheduleCronPattern in shared). Returns the reason if not allowed.
 * It must not run twice or more per hour (the minute is a single number only)
 */
export const CheckSchedulePattern = (pattern: string, timezone: string): string | null => {
    try {
        const it = CronExpressionParser.parse(pattern, { tz: timezone })
        const a = it.next().getTime()
        const b = it.next().getTime()
        if (b - a < 60 * 60 * 1000) { return "runs more than once an hour" }
        return null
    } catch (e) {
        return (e as Error)?.message ?? "invalid pattern"
    }
}

/** The next run time (null when stopped) */
export const NextRunAt = (row: Pick<ImportScheduleRow, "pattern" | "timezone" | "enabled">, now = new Date()): string | null => {
    if (!row.enabled || !GetImportConfig().sync.enabled) { return null }
    try {
        return CronExpressionParser.parse(row.pattern, { tz: row.timezone, currentDate: now }).next().toDate().toISOString()
    } catch {
        return null
    }
}

/** Aligns the BullMQ time with one ledger row */
export const SyncScheduleJob = async (row: Pick<ImportScheduleRow, "uid" | "pattern" | "timezone" | "enabled"> | null, uid: string) => {
    if (row?.enabled && GetImportConfig().sync.enabled) {
        await UpsertScheduleJob(uid, row.pattern, row.timezone)
    } else {
        await RemoveScheduleJob(uid)
    }
}

/** Aligns the ledger with BullMQ (at worker startup, or when Redis was lost, the ledger was changed directly, or sync.enabled changed) */
export const ReconcileSchedules = async () => {
    const rows = await ListScheduleRows(null)
    const enabled = GetImportConfig().sync.enabled
    const wanted = new Map(rows.filter(r => r.enabled && enabled).map(r => [r.uid, r]))
    for (const job of await ListScheduleJobs()) {
        if (!wanted.has(job.scheduleUid)) { await RemoveScheduleJob(job.scheduleUid) }
    }
    for (const row of wanted.values()) { await UpsertScheduleJob(row.uid, row.pattern, row.timezone) }
    return { scheduled: wanted.size }
}

// ------------------------------------------------------------------ Execution

// ------------------------------------------------------------------ Run ledger

export interface ScheduleRunRow {
    uid: string
    schedule_uid: string
    created_user_uid: string | null
    manual: boolean
    status: ImportScheduleRunStatus
    stage: ImportScheduleRunStage | null
    error: ImportError | null
    summary: ImportScheduleRunSummary | null
    created_at: Date
    updated_at: Date
    started_at: Date | null
    finished_at: Date | null
}

const RUN_COLUMNS = "uid, schedule_uid, created_user_uid, manual, status, stage, error, summary, created_at, updated_at, started_at, finished_at"

/** Runs of a schedule (newest first) */
export const ListScheduleRunRows = async (scheduleUid: string, limit: number, client?: pgClient) =>
    await Rows<ScheduleRunRow>(`
        SELECT ${RUN_COLUMNS} FROM $T{import_schedule_runs_live}
        WHERE schedule_uid = $1
        ORDER BY created_at DESC, uid
        LIMIT $2`, [scheduleUid, limit], client) ?? []

/** The latest row of a run (null if none) */
export const GetScheduleRunRow = (uid: string, client?: pgClient) =>
    First<ScheduleRunRow>(`SELECT ${RUN_COLUMNS} FROM $T{import_schedule_runs_live} WHERE uid = $1`, [uid], client)

interface RunImportRow {
    uid: string
    schedule_run_uid: string
    status: ImportStatus
    target_schema: string | null
    target_table: string | null
    table_uid: string | null
    row_count: string | null
    error: ImportError | null
    started_at: Date | null
    finished_at: Date | null
}

/** The imports a run enqueued (in the order they were enqueued) */
const runImportRows = async (runUids: string[], client?: pgClient) => runUids.length === 0 ? [] : await Rows<RunImportRow>(`
    SELECT uid, schedule_run_uid, status, target_schema, target_table, table_uid, row_count, error, started_at, finished_at FROM $T{imports_live}
    WHERE schedule_run_uid = ANY($1::text[])
    ORDER BY created_at, uid`, [runUids], client) ?? []

/** Records a new run (running). Returns the run's uid */
const insertScheduleRun = async (values: { schedule_uid: string, created_user_uid: string | null, manual: boolean, stage: ImportScheduleRunStage }, client: pgClient) =>
    (await First<{ uid: string }>(`
        INSERT INTO $T{import_schedule_runs} (created_user_uid, schedule_uid, manual, status, stage, started_at)
        VALUES ($1, $2, $3, 'running', $4, clock_timestamp())
        RETURNING uid`, [values.created_user_uid, values.schedule_uid, values.manual, values.stage], client))!.uid

/**
 * Ends the run if all its imports have ended (called from the end of an import, the next execution and cleanup). Returns the run if it was ended now, null if it is not yet or was already ended.
 * So the same run is not ended twice at once (a whole-scenario schedule can have imports that end at the same time), the first row of the run is locked with FOR UPDATE
 * and then the latest from the original table is read (the same as TransitionImport; _live is REFRESHed at the end of a statement). The status is decided from the imports
 * (ScheduleRunStatusOf: failed if any failed, canceled if all were canceled, otherwise succeeded)
 */
export const FinishScheduleRunIfDone = async (runUid: string): Promise<ScheduleRunRow | null> => {
    const client = await Client(true)
    try {
        await Query({ text: "SELECT id FROM $T{import_schedule_runs} WHERE uid = $1 ORDER BY id LIMIT 1 FOR UPDATE", values: [runUid] }, client)
        const latest = await First<{ status: ImportScheduleRunStatus, stage: ImportScheduleRunStage | null, error: ImportError | null }>(`
            SELECT status, stage, error FROM $T{import_schedule_runs} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [runUid], client)
        // A run still before enqueueing imports (fetch, preread, sort) is ended by the job of that stage
        if (!latest || latest.status !== "running" || latest.stage !== "importing") { return null }
        // The state of imports is also read from the original table. Reading _live inside a transaction that writes deadlocks with RunSchedule enqueueing a run at the same time
        // over the REFRESH lock
        const imports = await Rows<{ status: ImportStatus }>(`
            SELECT status FROM (
                SELECT DISTINCT ON (uid) status, deleted_at FROM $T{imports}
                WHERE schedule_run_uid = $1 ORDER BY uid, created_at DESC, id DESC
            ) i WHERE i.deleted_at IS NULL`, [runUid], client) ?? []
        if (imports.some(i => !IMPORT_FINISHED_STATUSES.includes(i.status))) { return null }
        await Query({
            text: `
                WITH latest AS (
                    SELECT * FROM $T{import_schedule_runs} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1
                )
                INSERT INTO $T{import_schedule_runs} (uid, created_user_uid, properties, schedule_uid, manual, status, stage, error, summary, started_at, finished_at)
                SELECT l.uid, l.created_user_uid, l.properties, l.schedule_uid, l.manual, $2, l.stage, l.error, l.summary, l.started_at, clock_timestamp()
                FROM latest l`,
            // If the run has a failure (a whole-scenario schedule with a table whose Plan could not be built), it fails even if the imports succeeded
            values: [runUid, latest.error ? "failed" : ScheduleRunStatusOf(imports.map(i => i.status))],
        }, client)
        await Query({ text: "COMMIT" }, client)
        return await GetScheduleRunRow(runUid)
    } finally {
        await RollbackAndRelease(client)
    }
}

/**
 * Adds a new version of a run (for the run job of a whole-scenario schedule: stage, sort summary, failure). Copies the latest version and overlays patch.
 * Writing status ends it (finished_at). Only a run that is still running is changed (an ended run is not). With beforeImporting, only a run before enqueueing imports
 * (a run in importing is ended by the end of the imports). The first row of the run is locked with FOR UPDATE (so it does not overlap FinishScheduleRunIfDone and cleanup).
 * With client it runs inside that transaction; otherwise it commits itself. Returns true if a version was added
 */
export const UpdateScheduleRun = async (
    runUid: string,
    patch: { stage?: ImportScheduleRunStage, status?: Exclude<ImportScheduleRunStatus, "running">, error?: ImportError | null, summary?: ImportScheduleRunSummary },
    client?: pgClient,
    options: { beforeImporting?: boolean } = {},
): Promise<boolean> => {
    const own = client ? null : await Client(true)
    const c = client ?? own!
    try {
        await Query({ text: "SELECT id FROM $T{import_schedule_runs} WHERE uid = $1 ORDER BY id LIMIT 1 FOR UPDATE", values: [runUid] }, c)
        const row = await First<{ uid: string }>(`
            WITH latest AS (
                SELECT * FROM $T{import_schedule_runs} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1
            )
            INSERT INTO $T{import_schedule_runs} (uid, created_user_uid, properties, schedule_uid, manual, status, stage, error, summary, started_at, finished_at)
            SELECT l.uid, l.created_user_uid, l.properties, l.schedule_uid, l.manual, COALESCE($2, l.status), COALESCE($3, l.stage),
                CASE WHEN $4::boolean THEN $5::json ELSE l.error END, CASE WHEN $6::boolean THEN $7::json ELSE l.summary END,
                l.started_at, CASE WHEN $2::text IS NOT NULL THEN clock_timestamp() ELSE l.finished_at END
            FROM latest l WHERE l.status = 'running' AND (NOT $8::boolean OR l.stage IS DISTINCT FROM 'importing')
            RETURNING uid`, [
            runUid, patch.status ?? null, patch.stage ?? null,
            patch.error !== undefined, patch.error ? JSON.stringify(patch.error) : null,
            patch.summary !== undefined, patch.summary ? JSON.stringify(patch.summary) : null,
            !!options.beforeImporting,
        ], c)
        if (own) { await Query({ text: "COMMIT" }, own) }
        return !!row
    } finally {
        if (own) { await RollbackAndRelease(own) }
    }
}

/**
 * Fails a run that is before enqueueing imports and does the post-end work (notice, stopping) (from the run job of a whole-scenario schedule and from cleanup). Returns true if it was failed.
 * A run in importing (after the imports were enqueued) is not changed: ending the run while imports are still running would send the notice first and let the next run be enqueued.
 * If an enqueued import does not run, the cleanup of lost imports fails it and ends the run
 */
export const FailScheduleRun = async (runUid: string, error: ImportError, summary?: ImportScheduleRunSummary): Promise<boolean> => {
    if (!await UpdateScheduleRun(runUid, { status: "failed", error, ...summary ? { summary } : {} }, undefined, { beforeImporting: true })) { return false }
    const run = await GetScheduleRunRow(runUid)
    if (run) { await OnScheduleRunFinished(run).catch(e => console.warn("[Sync]", "run hook failed", run.uid, e)) }
    return true
}

/** Ends the run if it can be ended, and does the post-end work (counting failures, notice, stopping) (true if it was ended) */
const settleScheduleRun = async (runUid: string): Promise<boolean> => {
    const run = await FinishScheduleRunIfDone(runUid)
    if (!run) { return false }
    await OnScheduleRunFinished(run).catch(e => console.warn("[Sync]", "run hook failed", run.uid, e))
    return true
}

/** How long a run before enqueueing imports may have no run job before it is failed (avoids the gap just before enqueueing and just after picking up; the same as LOST_JOB_MS of imports) */
const LOST_RUN_MS = 10 * 60 * 1000

/**
 * Cleanup (the worker's CleanupIngest): ends runs whose imports have all ended but which are not ended (for example the process died before the end-of-import hook).
 * A run of a whole-scenario schedule that is before enqueueing imports (fetch, preread, sort) and has no run job in BullMQ (Redis was lost etc.) is failed
 * (so the run does not stay running and stop the schedule). Returns the uids of the runs ended
 */
export const SettleScheduleRuns = async (now = Date.now()): Promise<string[]> => {
    const running = await Rows<{ uid: string, stage: ImportScheduleRunStage | null, updated_at: Date }>(`
        SELECT uid, stage, updated_at FROM $T{import_schedule_runs_live} WHERE status = 'running'`, []) ?? []
    const settled: string[] = []
    for (const r of running) {
        if (r.stage === "importing") {
            if (await settleScheduleRun(r.uid)) { settled.push(r.uid) }
            continue
        }
        if (now - new Date(r.updated_at).getTime() < LOST_RUN_MS || await HasPendingScheduleRunJob(r.uid)) { continue }
        if (await FailScheduleRun(r.uid, { reason: "internal_error", message: "lost" })) { settled.push(r.uid) }
    }
    return settled
}

/** Why a run failed (a failure of fetch, preread or sorting, or the reason of the first failed import) */
const runErrorOf = (run: Pick<ScheduleRunRow, "error">, imports: Pick<RunImportRow, "status" | "error">[]): ImportError | null =>
    run.error ?? imports.find(i => i.status === "failed")?.error ?? null

/** To the API response shape (progress is the run job's progress; only for a run in the middle of fetch or preread) */
export const ToScheduleRunRecord = (run: ScheduleRunRow, imports: RunImportRow[], progress: ImportScheduleRunProgress | null = null): ImportScheduleRunRecord => {
    const iso = (d: Date | string | null) => d === null ? null : new Date(d).toISOString()
    return {
        run_id: run.uid,
        schedule_uid: run.schedule_uid,
        manual: run.manual,
        status: run.status,
        stage: run.stage,
        error: run.error,
        summary: run.summary,
        progress,
        created_at: iso(run.created_at)!,
        started_at: iso(run.started_at),
        finished_at: iso(run.finished_at),
        imports: imports.filter(i => i.schedule_run_uid === run.uid).map((i): ImportScheduleRunImport => ({
            import_id: i.uid,
            status: i.status,
            target_schema: i.target_schema,
            target_table: i.target_table,
            table_uid: i.table_uid,
            row_count: i.row_count === null ? null : Number(i.row_count),
            error: i.error,
            started_at: iso(i.started_at),
            finished_at: iso(i.finished_at),
        })),
    }
}

/** Progress of a run in the middle of fetch or preread (null otherwise) */
const runProgressOf = async (run: ScheduleRunRow) =>
    run.status === "running" && (run.stage === "downloading" || run.stage === "reading") ? await GetScheduleRunProgress(run.uid).catch(() => null) : null

/** List of a schedule's runs (newest first, with their imports; GET /imports/schedules/:id/runs) */
export const ListScheduleRunRecords = async (scheduleUid: string, limit: number): Promise<ImportScheduleRunRecord[]> => {
    const runs = await ListScheduleRunRows(scheduleUid, limit)
    const imports = await runImportRows(runs.map(r => r.uid))
    return await Promise.all(runs.map(async r => ToScheduleRunRecord(r, imports, await runProgressOf(r))))
}

/** One run of a schedule (null if it is not that schedule's run; GET /imports/schedules/:id/runs/:run_id) */
export const GetScheduleRunRecord = async (scheduleUid: string, runUid: string): Promise<ImportScheduleRunRecord | null> => {
    const run = await GetScheduleRunRow(runUid)
    if (!run || run.schedule_uid !== scheduleUid) { return null }
    return ToScheduleRunRecord(run, await runImportRows([run.uid]), await runProgressOf(run))
}

/** The last run, and the number of failed runs in a row after the last succeeded run (canceled and in-progress runs are not counted) */
export const ScheduleRunState = async (uid: string, client?: pgClient): Promise<{ last: ScheduleRunRow | null, failures: number }> => {
    const runs = await ListScheduleRunRows(uid, 100, client)
    let failures = 0
    for (const r of runs) {
        if (r.status === "succeeded") { break }
        if (r.status === "failed") { failures++ }
    }
    return { last: runs[0] ?? null, failures }
}

const OWNER_SQL = `SELECT uid, email, pg_role, pg_roles, role FROM $T{users_live} WHERE uid = $1`

/** API roles of the registering user who can keep a schedule running (imports need user or above; this may grow or shrink, so check with includes) */
const OWNER_ROLES = ["user", "admin", "system"]

/**
 * The user and role a schedule runs with (the registering user's API role, and the pg_role at registration; pgRole is undefined if it was removed).
 * null if the registering user does not exist. The check when an admin edits someone else's schedule also uses this (the check is done with the owner's role)
 */
export const ScheduleRunAs = async (row: Pick<ImportScheduleRow, "created_user_uid" | "pg_role">, client?: pgClient): Promise<{ role: UserRole, pgRole: string | null | undefined } | null> => {
    const owner = row.created_user_uid
        ? await First<{ uid: string, email: string | null, pg_role: string | null, pg_roles: string[], role: string }>(OWNER_SQL, [row.created_user_uid], client)
        : null
    if (!owner) { return null }
    if (row.pg_role) { return { role: owner.role as UserRole, pgRole: owner.pg_roles.includes(row.pg_role) ? row.pg_role : undefined } }
    // An older version with no record uses the owner's default role. A general user who has usable roles but no default is stopped, the same as a removed role (it never writes with the connection role)
    const fallback = EffectiveRole(owner, null)
    return { role: owner.role as UserRole, pgRole: RoleUnchosen(owner.role, fallback, owner.pg_roles) ? undefined : fallback }
}

/** Stops a schedule (adds a version with enabled = false to the ledger and removes it from BullMQ) */
const disableSchedule = async (row: ImportScheduleRow, reason: NonNullable<ImportScheduleRow["disabled_reason"]>, updatedUserUid: string | null = null) => {
    await InsertScheduleVersion({ ...row, scenario: ScheduleScenarioOf(row), enabled: false, disabled_reason: reason, updated_user_uid: updatedUserUid })
    await RemoveScheduleJob(row.uid)
}

/**
 * SECURITY (authorization): when switching from simple mode to strict mode, records pgRole for schedules that have no role record.
 * Only for schedules whose registering user has pgRole among the roles they may use (the same pg_roles of users_live as the run check ScheduleRunAs).
 * Ones without it, or whose user is gone, are not recorded and are returned as failed (left as they are; with no record the run uses the registering user's default role).
 * Stopped schedules are also recorded (the role used when they are resumed). The writer is the admin who switches. Call it while imports are stopped
 * (like disableSchedule it only adds a version; the times do not change, so BullMQ is not touched)
 */
export const RecordScheduleRoles = async (pgRole: string, actorUid: string | null): Promise<{ recorded: number, failed: { uid: string, name: string | null, reason: string }[] }> => {
    const out = { recorded: 0, failed: [] as { uid: string, name: string | null, reason: string }[] }
    const rows = await Rows<ImportScheduleRow>(`SELECT ${LIVE_COLUMNS} FROM $T{import_schedules_live} WHERE pg_role IS NULL ORDER BY created_at, uid`) ?? []
    for (const row of rows) {
        const name = row.targets ? scheduleTargetLabel(row, NotifyTextsFor(NotifyLocale())) : row.target_schema && row.target_table ? `${row.target_schema}.${row.target_table}` : null
        try {
            const owner = row.created_user_uid ? await First<{ pg_roles: string[] }>(OWNER_SQL, [row.created_user_uid]) : null
            if (!owner?.pg_roles?.includes(pgRole)) {
                out.failed.push({ uid: row.uid, name, reason: "owner_without_role" })
                continue
            }
            await InsertScheduleVersion({ ...row, scenario: ScheduleScenarioOf(row), pg_role: pgRole, updated_user_uid: actorUid })
            out.recorded++
        } catch (e) {
            console.error("[SCHEDULE]", "recording the role of a schedule failed", row.uid, (e as Error)?.message)
            out.failed.push({ uid: row.uid, name, reason: "system_error" })
        }
    }
    return out
}

/**
 * When a user scenario is deleted, stops the schedules that refer to it (including other people's; disabled_reason = scenario_deleted).
 * The schedule rows stay, and choosing another scenario resumes them. The owners of the stopped ones are notified. Returns the number stopped
 */
export const StopSchedulesForScenario = async (scenarioUid: string, title: string, actorUid: string | null): Promise<number> => {
    const rows = await ListScheduleRowsForScenario(scenarioUid)
    for (const row of rows) {
        await disableSchedule(row, "scenario_deleted", actorUid)
        if (!row.enabled) { continue }
        const t = NotifyTextsFor(NotifyLocale())
        const target = scheduleTargetLabel(row, t)
        const owner = row.created_user_uid ? await First<{ email: string | null }>(OWNER_SQL, [row.created_user_uid]) : null
        await Notify({
            event: "import_schedule_disabled",
            title: FillText(t.disabled_title, { target }),
            text: [
                FillText(t.line_target, { label: t.label_table, target }), FillText(t.line_source, { source: notifySourceName(row, t) ?? "-" }),
                FillText(t.disabled_scenario_deleted, { title }),
            ].join("\n"),
            data: { schedule_uid: row.uid, table: target, source: notifySourceName(row, t), status: "disabled", error: "scenario_deleted" },
            ownerEmails: owner?.email ? [owner.email] : [],
        }).catch(e => console.warn("[Sync]", "notify failed", e))
    }
    return rows.length
}

export type RunScheduleResult =
    | { started: true, run_id: string, import_id: string | null }
    | { started: false, reason: "not_found" | "disabled" | "running" | "owner_missing" | "invalid_plan" | "scenario_not_found" | "sync_disabled" }

/**
 * One execution of a schedule (the worker's sync job, POST /imports/schedules/:id/run). Creates the records and enqueues ingest.
 * manual (run now) also runs a stopped schedule
 */
export const RunSchedule = async (uid: string, manual = false): Promise<RunScheduleResult> => {
    const row = await GetScheduleRow(uid)
    if (!row) {
        await RemoveScheduleJob(uid)
        return { started: false, reason: "not_found" }
    }
    if (!GetImportConfig().sync.enabled) { return { started: false, reason: "sync_disabled" } }
    if (!row.enabled && !manual) {
        await RemoveScheduleJob(uid)
        return { started: false, reason: "disabled" }
    }
    // If the end record of the previous run is missing (all its imports have ended), end it here (counting failures and notices also happen here)
    const previous = (await ListScheduleRunRows(uid, 1))[0]
    if (previous?.status === "running") { await settleScheduleRun(previous.uid) }
    // From the check "has the previous run ended" through the INSERT into the run and imports is one transaction that holds the per-schedule lock (schedule_run).
    // So even if the worker's cron, run now and several processes arrive at once, the same schedule is not enqueued twice.
    // Stopping (disableSchedule) and enqueueing (EnqueueIngest) happen after the commit
    const client = await Client(true)
    let committed = false
    let decided: { result: RunScheduleResult, disable?: ImportScheduleDisabledReason, wholeRun?: string }
    try {
        decided = await (async (): Promise<{ result: RunScheduleResult, disable?: ImportScheduleDisabledReason, wholeRun?: string }> => {
            if (!await GuardTransaction(client, "schedule_run", row.created_user_uid ?? undefined, uid)) {
                return { result: { started: false, reason: "running" } }
            }
            // The last run is read from the original table (reading _live inside a transaction deadlocks with other transactions writing at the same time).
            // The newest row = the latest version of the last run: an ended run gets no more versions and the next run is enqueued after the previous one ends,
            // so a version of an old run never comes after a newer run (a stuck run is ended by cleanup and the next execution)
            const last = await First<{ status: ImportScheduleRunStatus }>(`
                SELECT status FROM $T{import_schedule_runs} WHERE schedule_uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [uid], client)
            if (last?.status === "running") {
                return { result: { started: false, reason: "running" } }
            }
            // Writes with the role at registration. A schedule of a deleted or stopped user, or of a user whose role was removed, is stopped
            const runAs = await ScheduleRunAs(row, client)
            // Imports need user or above (the same as POST /imports)
            if (!runAs || !OWNER_ROLES.includes(runAs.role)) {
                return { result: { started: false, reason: "owner_missing" }, disable: "owner_missing" }
            }
            const runRole = runAs.pgRole
            if (runRole === undefined) {
                return { result: { started: false, reason: "owner_missing" }, disable: "owner_missing" }
            }
            // Whole-scenario schedule: only checks the scenario and source, and creates a run (downloading). From the fetch on, the run job (schedule_run.ts) does it
            if (row.targets) {
                const whole = await WholeScheduleScenario(ScheduleScenarioOf(row), row.source, client)
                if (!whole.ok) {
                    return whole.reason === "scenario_not_found" && row.scenario_uid
                        ? { result: { started: false, reason: "scenario_not_found" }, disable: "scenario_deleted" }
                        : { result: { started: false, reason: whole.reason } }
                }
                if (!CanFetchUrl(runAs.role)) {
                    return { result: { started: false, reason: "owner_missing" }, disable: "owner_missing" }
                }
                const runId = await insertScheduleRun({ schedule_uid: uid, created_user_uid: row.created_user_uid, manual, stage: "downloading" }, client)
                await client.query("COMMIT")
                committed = true
                return { result: { started: true, run_id: runId, import_id: null }, wholeRun: runId }
            }
            if (!row.target) { return { result: { started: false, reason: "invalid_plan" } } }
            // Builds and validates the Plan from the scenario's current version (editing the scenario changes the next run). If the user's scenario was deleted, it stops
            const parsed = await BuildSchedulePlan({ scenario: ScheduleScenarioOf(row), source: row.source, target: row.target }, runRole, client)
            if (!parsed.ok) {
                return parsed.reason === "scenario_not_found" && row.scenario_uid
                    ? { result: { started: false, reason: "scenario_not_found" }, disable: "scenario_deleted" }
                    : { result: { started: false, reason: parsed.reason } }
            }
            // A schedule of a user who was removed from the roles that may use URL imports (import.url.access) is also stopped
            if (parsed.plan.source.type === "url" && !CanFetchUrl(runAs.role)) {
                return { result: { started: false, reason: "owner_missing" }, disable: "owner_missing" }
            }
            // The run of a one-table schedule is only importing (the import fetches by itself)
            const runId = await insertScheduleRun({ schedule_uid: uid, created_user_uid: row.created_user_uid, manual, stage: "importing" }, client)
            const importId = await GenerateImportId(client)
            await InsertImport({
                uid: importId,
                plan: parsed.plan,
                pg_role: runRole,
                source_name: row.source_name,
                source_size: null,
                created_user_uid: row.created_user_uid,
                schedule_uid: uid,
                schedule_run_uid: runId,
            }, client)
            await client.query("COMMIT")
            committed = true
            return { result: { started: true, run_id: runId, import_id: importId } }
        })()
    } finally {
        await RollbackAndRelease(client)
    }
    if (decided.disable && row.enabled) { await disableSchedule(row, decided.disable) }
    if (decided.wholeRun) {
        // If it cannot be enqueued (Redis is down etc.), the run is failed (leaving it running would stop the schedule)
        await EnqueueScheduleRun(decided.wholeRun).catch(async e => {
            console.warn("[Sync]", "failed to enqueue the run", decided.wholeRun, e)
            await FailScheduleRun(decided.wholeRun!, { reason: "internal_error", message: "enqueue failed" })
        })
    }
    if (decided.result.started && decided.result.import_id) {
        PrepareImportTempDir(decided.result.import_id)
        await EnqueueIngest(decided.result.import_id)
    }
    return decided.result
}

const describeError = (error: ImportError | null) => error ? `${error.reason}${error.message ? `: ${error.message}` : ""}` : "unknown"

/** Maximum number of files listed in a notice (more shows "and n more") */
const NOTIFY_FILES_MAX = 10

const listFiles = (files: string[], t: NotifyTexts) =>
    files.length <= NOTIFY_FILES_MAX ? files.join(t.list_separator)
        : FillText(t.files_more, { files: files.slice(0, NOTIFY_FILES_MAX).join(t.list_separator), count: files.length - NOTIFY_FILES_MAX })

/**
 * Turns the sorting changes of a whole-scenario run (tables of new series, files that were not imported) into notice lines.
 * Only table names and file names inside the zip are shown (no data values)
 */
const summaryLines = (schema: string, summary: ImportScheduleRunSummary | null, t: NotifyTexts): string[] => [
    ...(summary?.tables ?? []).filter(x => x.created).map(x => FillText(t.line_new_table, { table: `${schema}.${x.table}`, files: listFiles(x.files, t) })),
    ...(summary?.unmatched ?? []).map(u => FillText(t.line_unmatched, {
        files: listFiles(u.files, t),
        reason: u.reason === "no_scenario_table" ? t.unmatched_no_table : FillText(t.unmatched_no_plan, { message: u.message ?? "-" }),
    })),
]

/**
 * When an import of a schedule ends (worker/ingest.ts, cancel of an import). If all imports of that run have ended, ends the run
 * and counts failures, notifies and stops (OnScheduleRunFinished)
 */
export const OnScheduledImportFinished = async (row: Pick<ImportRow, "uid" | "status" | "schedule_run_uid">) => {
    if (!row.schedule_run_uid || !IMPORT_FINISHED_STATUSES.includes(row.status)) { return }
    await settleScheduleRun(row.schedule_run_uid)
}

/**
 * When a run ends. Counts the failure and notifies, and stops the schedule after max_failures failures in a row. On success, if the previous finished run failed, notifies recovery.
 * A canceled run does nothing (it counts neither as a failure in a row nor as a success). One notice per run
 */
export const OnScheduleRunFinished = async (run: ScheduleRunRow) => {
    if (!["succeeded", "failed"].includes(run.status)) { return }
    const schedule = await GetScheduleRow(run.schedule_uid)
    if (!schedule) { return }
    const imports = await runImportRows([run.uid])
    // The run of a one-table schedule has one import (the notice shows the import's uid)
    const single = schedule.targets ? null : imports.length === 1 ? imports[0] : null
    const error = runErrorOf(run, imports)
    // The notice text uses the system's default language (the recipient's language is not known)
    const t = NotifyTextsFor(NotifyLocale())
    const target = scheduleTargetLabel(schedule, t)
    // Sorting changes of a whole-scenario run (tables of new series, files not imported). One notice per run, so they are also listed in failure and recovery notices
    const changes = schedule.targets ? summaryLines(schedule.targets.schema, run.summary, t) : []
    const owner = schedule.created_user_uid ? await First<{ email: string | null }>(OWNER_SQL, [schedule.created_user_uid]) : null
    const source = notifySourceName(schedule, t)
    const base = {
        data: { schedule_uid: schedule.uid, run_id: run.uid, import_id: single?.uid ?? null, table: target, source, status: run.status, error: error?.reason ?? null },
        ownerEmails: owner?.email ? [owner.email] : [],
    }
    const send = (event: NotifyEvent, title: string, text: string) =>
        Notify({ event, title, text, ...base }).catch(e => console.warn("[Sync]", "notify failed", e))
    // When several imports failed (a whole-scenario schedule), list the reason per table
    const failedTables = single ? [] : imports.filter(i => i.status === "failed")
        .map(i => FillText(t.line_failed_table, { table: `${i.target_schema}.${i.target_table}`, error: describeError(i.error) }))
    const label = schedule.targets ? t.label_destination : t.label_table
    const head = [FillText(t.line_target, { label, target }), FillText(t.line_source, { source: source ?? "-" })]
    const runLine = single ? FillText(t.line_import, { uid: single.uid }) : FillText(t.line_run, { uid: run.uid })

    const state = await ScheduleRunState(schedule.uid)
    if (run.status === "failed") {
        const max = GetImportConfig().sync.max_failures
        await send("import_schedule_failed", FillText(t.failed_title, { target }), [
            ...head, FillText(t.line_reason, { error: describeError(error) }), ...failedTables, ...changes,
            max > 0 ? FillText(t.line_failures_max, { count: state.failures, max }) : FillText(t.line_failures, { count: state.failures }), runLine,
        ].join("\n"))
        if (max > 0 && state.failures >= max && schedule.enabled) {
            await disableSchedule(schedule, "failures")
            await send("import_schedule_disabled", FillText(t.disabled_title, { target }), [
                ...head, FillText(t.disabled_failures, { count: state.failures }), FillText(t.line_last_reason, { error: describeError(error) }),
            ].join("\n"))
        }
        return
    }
    // Success: if the previous finished run (canceled ones excluded) failed, it is a recovery
    const runs = await ListScheduleRunRows(schedule.uid, 10)
    const previous = runs.find(r => r.uid !== run.uid && ["succeeded", "failed"].includes(r.status))
    if (previous?.status === "failed") {
        await send("import_schedule_recovered", FillText(t.recovered_title, { target }), [...head, ...changes, runLine].join("\n"))
        return
    }
    // A whole-scenario run created tables of new series, or the files not imported changed from the previous run (a new kind of notice).
    // If the files not imported are the same as the previous finished run, no notice (so files that never match do not trigger a notice every time)
    const unmatchedKey = (summary: ImportScheduleRunSummary | null) => JSON.stringify((summary?.unmatched ?? []).flatMap(u => u.files).sort())
    const sameUnmatched = !!previous && unmatchedKey(previous.summary) === unmatchedKey(run.summary)
    const newTables = (run.summary?.tables ?? []).some(t => t.created)
    if (schedule.targets && (newTables || (!sameUnmatched && (run.summary?.unmatched.length ?? 0) > 0))) {
        await send("import_schedule_changed", FillText(t.changed_title, { target }), [...head, ...changes, FillText(t.line_run, { uid: run.uid })].join("\n"))
    }
}

/** To the API response shape */
export const ToScheduleRecord = async (row: ImportScheduleRow): Promise<ImportScheduleRecord> => {
    const state = await ScheduleRunState(row.uid)
    const lastImports = state.last ? await runImportRows([state.last.uid]) : []
    const lastTable = await First<{ table_uid: string | null }>(`
        SELECT table_uid FROM $T{imports_live} WHERE schedule_uid = $1 AND status = 'succeeded' ORDER BY created_at DESC LIMIT 1`, [row.uid])
    const iso = (d: Date | string | null) => d === null ? null : new Date(d).toISOString()
    const scenario = ScheduleScenarioOf(row)
    const scenarioTitle = "uid" in scenario ? (await GetUserScenarioRow(scenario.uid))?.title ?? null : scenario.id
    const lastRun = state.last && {
        run_id: state.last.uid,
        // The run of a one-table schedule has one import (the screen goes to that import's job screen)
        import_id: !row.targets && lastImports.length === 1 ? lastImports[0].uid : null,
        status: state.last.status,
        error: runErrorOf(state.last, lastImports),
        stage: state.last.stage,
        progress: await runProgressOf(state.last),
        imports: {
            total: lastImports.length,
            finished: lastImports.filter(i => IMPORT_FINISHED_STATUSES.includes(i.status)).length,
            failed: lastImports.filter(i => i.status === "failed").length,
        },
        started_at: iso(state.last.started_at),
        finished_at: iso(state.last.finished_at),
    }
    return {
        uid: row.uid,
        scenario,
        scenario_title: scenarioTitle,
        source: row.source,
        target: row.target,
        targets: row.targets,
        target_tables: row.target_tables ?? (row.target_table ? [row.target_table] : []),
        pattern: row.pattern,
        timezone: row.timezone,
        enabled: row.enabled,
        disabled_reason: row.disabled_reason,
        target_schema: row.target_schema,
        target_table: row.target_table,
        source_name: row.source_name,
        table_uid: lastTable?.table_uid ?? null,
        created_user_uid: row.created_user_uid,
        created_at: iso(row.created_at)!,
        updated_at: iso(row.updated_at)!,
        next_run_at: NextRunAt(row),
        last_run: lastRun,
        consecutive_failures: state.failures,
    }
}

