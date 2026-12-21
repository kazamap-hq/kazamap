import { linkSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import path from "node:path"
import { Client, First, Query, RollbackAndRelease, Rows, pgClient } from "kazamap-shared/helpers/db"
import { ImportError, ImportPlan, ImportTablePlan, ImportUrlSource, ParseImportPlan } from "kazamap-shared/types/import"
import { ImportScheduleRunProgress, ImportScheduleRunSummary, ImportScheduleTargets } from "kazamap-shared/types/import_schedule"
import { ScenarioTableFactsOf, UserScenarioImportPlan, WholeScenarioTableOf } from "kazamap-shared/types/user_scenarios"
import type { ScenarioTableDef } from "kazamap-shared/plugin/types"
import { GroupImportSeries, SeriesRuleOf, type ImportSeriesRules, type SeriesFile } from "kazamap-shared/ingest/series"
import { AsciiTableNameOf, FreeTableName } from "kazamap-shared/ingest/table_name"
import { UrlFilename } from "kazamap-shared/ingest/url_source"
import { IsUid } from "kazamap-shared/uid"
import { RunSeriesPrereadInChild } from "./child"
import { IngestError } from "./error"
import { EnqueueIngest } from "./queue"
import {
    FailScheduleRun, GetScheduleRow, GetScheduleRunRow, InsertScheduleVersion, OnScheduleRunFinished, ScheduleRunAs, ScheduleScenarioOf, UpdateScheduleRun,
    WholeScheduleScenario, type ImportScheduleRow,
} from "./schedule"
import type { SeriesPrereadInput } from "./series_preread"
import { GenerateImportId, GetImportConfig, IngestTempRoot, InsertImport, PrepareImportTempDir, RemoveImportTempDir, SourceFilePath } from "./store"
import { FetchUrlFile } from "./url_fetch"

// The job for one run of a whole-scenario scheduled import. The worker runs what RunSchedule created (stage downloading) and enqueued:
//   1. Fetch the URL once (FetchUrlFile in url_fetch.ts; not refetched per import, so contents do not drift between tables)
//   2. Server preread (in a child process)
//   3. The same sorting as the screen (GroupImportSeries, with the whole scenario's grouping rules) and the matching by columns (ScenarioTableFactsOf, WholeScenarioTableOf)
//   4. Enqueue an import per table (the fetched file is hard-linked into each import's temp directory, and each import is an upload-type source)
// The destination is looked up from the destination table (targets.tables) by the sorted name (SeriesGroup.name). A series that is not in the table
// creates a new table named by the sorted name and is added to the table (if the name overlaps an existing table, name_2).
// A group that no reader setting matches is not imported but recorded. If no import can be enqueued, the run fails (no_tables_matched).
// A failure of fetch, preread or sorting also fails the run (the run's error).
// Stages and progress: the stage is in the run records (UpdateScheduleRun); the fetched bytes and the preread k / N are in BullMQ's job.progress.
//
// SECURITY (opening untrusted zips and outbound fetch):
// - The only place that opens an untrusted zip is the preread (child process, no unpacking, UnzipLimit). This file never uses a path inside the zip as a file location
//   (it only places the fixed name download.zip and source.zip in the import's temp directory). Paths inside the zip go only into the Plan's source.entry / entries
//   and the run summary and notices (imports then go through the same reading and checks as imports of uploaded files).
// - Imports run as the registering user's imports, with the role they had at registration (ScheduleRunAs), the same as a one-table scheduled import.

/** Work directory of a run (<root>/schedule_runs/<run_uid>; where the fetched file and the preread work; removed when the job ends) */
const RUNS_DIR = "schedule_runs"
export const ScheduleRunTempDir = (runUid: string) => {
    if (!IsUid(runUid)) { throw new Error(`invalid run id: ${runUid}`) }
    return path.join(IngestTempRoot(), RUNS_DIR, runUid)
}

/** source.filename of an import (for display and the extension: the URL's name if it ends in .zip, otherwise download.zip) */
const zipFilenameOf = (url: string) => {
    const name = UrlFilename(url)
    return /\.zip$/i.test(name) ? name : "download.zip"
}

/** Column names found by the preread (an input whose encoding is not decided may have garbled names, so it is treated as unknown; the same as the screen's tableFactsOf) */
const columnsOf = (input: SeriesPrereadInput | undefined): string[] | null => {
    const core = input?.status === "done" ? input.core : null
    return core && !(core.encoding && !core.encoding.confident) ? core.columns.map(c => c.name) : null
}

export interface WholeRunTable {
    series: string | null
    files: string[]
    /** Index into the whole scenario's tables that was matched */
    scenarioTable: number
    table: string
    /** It was not in the destination table (a new series; it is added to the table) */
    created: boolean
    conflict_key?: string[]
}

export interface WholeRunGrouping {
    tables: WholeRunTable[]
    unmatched: ImportScheduleRunSummary["unmatched"]
    excluded: string[]
}

/**
 * Sorts and matches (a pure function; golden tests also call it). files is the material for sorting from the preread, inputs is the preread result per input (column names).
 * existing is the tables that already exist in the destination schema (lowercase). The name of a new series must not overlap those or the destination table
 */
export const GroupWholeRun = (values: {
    files: SeriesFile[]
    inputs: SeriesPrereadInput[]
    tables: ScenarioTableDef[]
    rules: ImportSeriesRules | null
    targets: ImportScheduleTargets
    existing: Set<string>
    zipFilename: string
}): WholeRunGrouping => {
    const { files, tables, rules, targets, existing } = values
    // Files with different datums are merged only when read by converting to 4326 (the same as the screen's mergeSrid = to4326; the reader settings kept in step 4 are all the same)
    const mergeSrid = tables.some(t => "transform_srid" in t.plan.geometry && !!t.plan.geometry.transform_srid)
    const { groups, excluded } = GroupImportSeries(files, { rules, mergeSrid })
    const skip = new Set(excluded)
    const byInput = new Map(values.inputs.map(i => [i.input, i]))
    const formatOf = new Map(files.map(f => [f.path, f.format]))
    const taken = new Set([...existing, ...targets.tables.map(t => t.table.toLowerCase())])
    const usedSeries = new Set<string>()
    // Unnamed groups (series null) go to the null rows of the destination table in the order they appear in the zip (if the table has too few, new tables)
    const unnamed = targets.tables.filter(t => t.series === null)
    let unnamedUsed = 0
    const zipStem = values.zipFilename.replace(/\.[^.]*$/, "")
    const out: WholeRunGrouping = { tables: [], unmatched: [], excluded: files.map(f => f.path).filter(p => skip.has(p)) }
    for (const g of groups) {
        const paths = g.files.filter(p => !skip.has(p))
        if (!paths.length) { continue }
        const format = formatOf.get(paths[0]) ?? ""
        const facts = ScenarioTableFactsOf(format, paths.map(p => ({ rule: SeriesRuleOf(rules, p), columns: columnsOf(byInput.get(p)) })))
        const i = WholeScenarioTableOf(tables, facts)
        if (i === null) {
            out.unmatched.push({ series: g.name, files: paths, reason: "no_scenario_table" })
            continue
        }
        // Look up the destination table (the same sorted name only once; unnamed groups take the null rows in order)
        const mapped = g.name === null ? unnamed[unnamedUsed++]
            : usedSeries.has(g.name) ? undefined : targets.tables.find(t => t.series === g.name)
        if (g.name !== null) { usedSeries.add(g.name) }
        if (mapped) {
            out.tables.push({ series: g.name, files: paths, scenarioTable: i, table: mapped.table, created: false, ...mapped.conflict_key ? { conflict_key: mapped.conflict_key } : {} })
            continue
        }
        const base = (g.name === null ? null : AsciiTableNameOf(g.name)) ?? AsciiTableNameOf(zipStem) ?? "table"
        const table = FreeTableName(base, n => taken.has(n))
        taken.add(table.toLowerCase())
        out.tables.push({ series: g.name, files: paths, scenarioTable: i, table, created: true })
    }
    return out
}

/** Names of tables, views and so on that already exist in the destination schema (lowercase; so the name of a new series does not overlap) */
const existingRelations = async (schema: string) => new Set((await Rows<{ name: string }>(`
    SELECT c.relname AS name FROM pg_catalog.pg_class c
    WHERE c.relnamespace = pg_catalog.to_regnamespace($1)::oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`, [schema]) ?? []).map(r => r.name.toLowerCase()))

/** The latest version of a scheduled import (from the original table; _live is not read inside a transaction). null if it was removed */
const latestScheduleVersion = async (uid: string, client: pgClient) => await First<Omit<ImportScheduleRow, "updated_at" | "updated_user_uid"> & { deleted_at: Date | null }>(`
    SELECT uid, scenario_id, scenario_uid, source, target, targets, pg_role, pattern, timezone, enabled, disabled_reason, source_name, target_schema, target_table,
        target_tables, created_user_uid, created_at, deleted_at
    FROM $T{import_schedules} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [uid], client)

const errorOf = (e: unknown): ImportError =>
    e instanceof IngestError ? { reason: e.reason, ...(e.message && e.message !== e.reason ? { message: e.message } : {}) } : { reason: "internal_error", message: (e as Error)?.message ?? String(e) }

/**
 * One run job (schedule_run in worker/ingest.ts). If attemptsStarted is 2 or more (the worker died and it was picked up again), it may have gone partway,
 * so it is failed and not redone (the same as imports)
 */
export const ProcessScheduleRun = async (
    runUid: string, attemptsStarted: number, progress: (p: ImportScheduleRunProgress) => Promise<unknown>, signal: AbortSignal = new AbortController().signal,
): Promise<{ run_uid: string, imports: string[] } | null> => {
    const run = await GetScheduleRunRow(runUid)
    // If picked up again after the imports were enqueued (importing), the run is left to the end of the imports (an import that failed to be enqueued is failed by the lost-job cleanup)
    if (!run || run.status !== "running" || run.stage === "importing") { return null }
    if (attemptsStarted > 1 || run.stage !== "downloading") {
        await FailScheduleRun(runUid, { reason: "internal_error", message: "interrupted" })
        return null
    }
    const dir = ScheduleRunTempDir(runUid)
    mkdirSync(dir, { recursive: true })
    const report = (p: ImportScheduleRunProgress) => { progress(p).catch(() => undefined) }
    try {
        const schedule = await GetScheduleRow(run.schedule_uid)
        if (!schedule?.targets) { throw new IngestError("invalid_plan", "the schedule is gone or is not a schedule of a whole zip") }
        const whole = await WholeScheduleScenario(ScheduleScenarioOf(schedule), schedule.source)
        if (!whole.ok) { throw new IngestError(whole.reason, whole.issues[0]?.message) }
        const runAs = await ScheduleRunAs(schedule)
        if (!runAs || runAs.pgRole === undefined) { throw new IngestError("permission_denied", "owner_missing") }

        // 1. Fetch
        const source = schedule.source as ImportUrlSource
        const fetched = await FetchUrlFile(source, dir, { signal, progress: (received, total) => report({ stage: "downloading", processed_bytes: received, total_bytes: total }) })
        if (!fetched.zip) { throw new IngestError("unsupported_format", "a schedule of a whole zip expects a zip") }

        // 2. Preread (child process; the time limit is import.read_timeout_sec, the same as the import read)
        await UpdateScheduleRun(runUid, { stage: "reading" })
        const config = GetImportConfig()
        const workDir = path.join(dir, "preread")
        mkdirSync(workDir, { recursive: true })
        const zipFilename = zipFilenameOf(source.url)
        const read = await RunSeriesPrereadInChild({
            type: "series_preread", sourcePath: fetched.path, filename: zipFilename, format: null, workDir, maxExtractBytes: config.url.max_bytes, memoryLimit: config.memory_limit,
        }, signal, p => report({ stage: "reading", done: p.done, total: p.total }), config.read_timeout_ms)

        // 3. Sort and match
        await UpdateScheduleRun(runUid, { stage: "grouping" })
        const grouping = GroupWholeRun({
            files: read.files, inputs: read.inputs, tables: whole.tables, rules: whole.rules, targets: schedule.targets,
            existing: await existingRelations(schedule.targets.schema), zipFilename,
        })
        const plans: { table: WholeRunTable, plan: ImportPlan }[] = []
        const unmatched = [...grouping.unmatched]
        for (const t of grouping.tables) {
            const input = UserScenarioImportPlan(
                whole.tables[t.scenarioTable].plan,
                { type: "upload", filename: zipFilename, ...t.files.length === 1 ? { entry: t.files[0] } : { entries: t.files } } as ImportTablePlan["source"],
                // A table of a new series is only created (error). Even if a table with the same name appears between deciding the name and the import running, it is not replaced
                { schema: schedule.targets.schema, table: t.table, if_exists: t.created ? "error" : schedule.targets.if_exists, create_schema: false, ...t.conflict_key ? { conflict_key: t.conflict_key } : {} },
                whole.ref,
            )
            const parsed = ParseImportPlan(input)
            if (!parsed.ok || parsed.plan.kind !== "table") {
                const issue = parsed.ok ? null : parsed.issues[0]
                unmatched.push({ series: t.series, files: t.files, reason: "invalid_plan", message: issue ? `${issue.path.join(".")}: ${issue.message}` : "not a table import" })
                continue
            }
            plans.push({ table: t, plan: parsed.plan })
        }

        // 4. Enqueue the imports (records, the run stage and the addition to the destination table in one transaction; the end of an import finishes the run only for a run in importing)
        const linked: string[] = []
        const client = await Client(true)
        let summary: ImportScheduleRunSummary
        try {
            const tables: ImportScheduleRunSummary["tables"] = []
            for (const { table, plan } of plans) {
                const importId = await GenerateImportId(client)
                PrepareImportTempDir(importId)
                linked.push(importId)
                linkSync(fetched.path, SourceFilePath(importId, zipFilename))
                await InsertImport({
                    uid: importId, plan, pg_role: runAs.pgRole, source_name: schedule.source_name, source_size: fetched.size,
                    created_user_uid: schedule.created_user_uid, schedule_uid: schedule.uid, schedule_run_uid: runUid,
                }, client)
                tables.push({ series: table.series, table: table.table, files: table.files, scenario_table: table.scenarioTable, created: table.created, import_id: importId })
            }
            summary = { files: read.files.length, tables, unmatched, excluded: grouping.excluded }
            // Adds the tables of new series to the destination table (this is a version added by kazamap, so updated_user_uid is null; it is laid on the latest version)
            const created = plans.filter(p => p.table.created)
            const latest = created.length ? await latestScheduleVersion(schedule.uid, client) : null
            if (latest && !latest.deleted_at && latest.targets) {
                // The new table of an unnamed group is behind the null rows of the table, so it is added as a null row as is (from the next run they match in order)
                const known = new Set(latest.targets.tables.map(t => t.series))
                const added = created.filter(p => p.table.series === null || !known.has(p.table.series)).map(p => ({ series: p.table.series, table: p.table.table }))
                if (added.length) {
                    await InsertScheduleVersion({
                        ...latest, scenario: ScheduleScenarioOf(latest), targets: { ...latest.targets, tables: [...latest.targets.tables, ...added] }, updated_user_uid: null,
                    }, client)
                }
            }
            const invalid = unmatched.find(u => u.reason === "invalid_plan")
            if (!tables.length) {
                // A run where nothing could be enqueued fails
                await UpdateScheduleRun(runUid, { status: "failed", error: invalid ? { reason: "invalid_plan", message: invalid.message } : { reason: "no_tables_matched" }, summary }, client)
            } else {
                // If a table's Plan could not be built, the run fails (the run's error) even if the other imports succeed
                await UpdateScheduleRun(runUid, { stage: "importing", summary, ...invalid ? { error: { reason: "invalid_plan", message: invalid.message } } : {} }, client)
            }
            await Query({ text: "COMMIT" }, client)
        } catch (e) {
            linked.forEach(id => RemoveImportTempDir(id))
            throw e
        } finally {
            await RollbackAndRelease(client)
        }
        if (!summary.tables.length) {
            const finished = await GetScheduleRunRow(runUid)
            if (finished) { await OnScheduleRunFinished(finished).catch(e => console.warn("[Sync]", "run hook failed", runUid, e)) }
            return { run_uid: runUid, imports: [] }
        }
        // After the commit the run is not failed (it is already importing). An import that could not be enqueued stays queued, and the lost-job cleanup (10 minutes) fails it and ends the run
        for (const t of summary.tables) {
            await EnqueueIngest(t.import_id).catch(e => console.warn("[Sync]", "failed to enqueue an import of the run", runUid, t.import_id, e))
        }
        return { run_uid: runUid, imports: summary.tables.map(t => t.import_id) }
    } catch (e) {
        if (!(e instanceof IngestError)) { console.error("[Sync]", "schedule run failed", runUid, e) }
        await FailScheduleRun(runUid, errorOf(e))
        return null
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

/** Cleanup: removes work directories of runs that are not running (left by a job that died midway). Returns the uids of the runs removed */
export const CleanupScheduleRunDirs = async (): Promise<string[]> => {
    let names: string[]
    try {
        names = readdirSync(path.join(IngestTempRoot(), RUNS_DIR))
    } catch {
        return []
    }
    const removed: string[] = []
    for (const name of names) {
        if (!IsUid(name)) { continue }
        const run = await GetScheduleRunRow(name)
        if (run?.status === "running" && run.stage !== "importing") { continue }
        rmSync(ScheduleRunTempDir(name), { recursive: true, force: true })
        removed.push(name)
    }
    return removed
}
