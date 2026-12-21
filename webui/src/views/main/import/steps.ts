// Import steps: 1 preread, 2 file selection, 3 destination, 4 done.
// Steps only change what is shown; the data stays one state in use_import_state.ts (going back does not clear it, and checks of later steps are always computed from the state).
// The step is carried in the URL's ?step= (step 1 is not written; importRoute in routes.tsx and use_import_state.ts keep it in sync).
// Only screen-independent computations are here: step order, skipped steps, row states of step 2, default selection, and folding.

import { GroupImportSeries, type ImportSeriesFold, ImportSeriesFolds, type ImportSeriesRules, type SeriesFile } from "kazamap-shared/ingest/series"
import { PrereadSeriesFileOf } from "kazamap-shared/ingest/preread_facts"
import type { ImportPlanIssue, ImportTableFormat } from "kazamap-shared/types/import"
import { DetectScenarioFile } from "kazamap-shared/ingest/scenarios"
import type { PlanScenarioDef } from "kazamap-shared/plugin/types"
import type { UserScenarioRecord } from "kazamap-shared/types/user_scenarios"
import _ from "ansuko"
import { MatchingUserScenarios } from "./plan"
import type { PrereadInput, PrereadSnapshot } from "./preread"

export const IMPORT_STEPS = ["drop", "files", "dest", "done"] as const
export type ImportStep = typeof IMPORT_STEPS[number]

/** Step number (from 0) */
export const StepIndex = (step: ImportStep) => IMPORT_STEPS.indexOf(step)

/** Whether to skip step 2: a single non-zip file. For a zip, step 2 is shown even if only one data file is inside (so that excluded files such as a description .txt are visible). */
export const SkipsFileStep = (file: File) => !/\.zip$/i.test(file.name)

/**
 * State of a row in step 2 (a preview of what step 3 will ask, e.g. "ready 38, encoding to check 2").
 * reading: preread in progress / ready: ready / needs: something to check in step 3 (encoding, srid, position) / unread: formats preread does not read (FileGDB,
 * region pack readers, xlsx, etc.; the current preview reads them in step 4) / failed: cannot read / not_gis, unsupported (formats that cannot be read inside a zip), raster: not imported
 */
export type FileState = "reading" | "ready" | "needs" | "unread" | "failed" | "not_gis" | "unsupported" | "raster"

/** What to check in step 3. encoding: the encoding is ambiguous / srid: the CRS is not decided / position: the position columns of a table are not decided */
export type FileNeed = "encoding" | "srid" | "position"

export interface FileStatus {
    state: FileState
    needs: FileNeed[]
}

/** Table formats without position (position columns are guessed) */
const TABLE_TEXT_FORMATS: string[] = ["csv", "tsv"]

/**
 * Gives the row state of step 2 from the preread result. The CRS is "needs check" only when the file has position (has a shape, or the position columns are xy) but the SRID is unknown
 * and scoring cannot narrow it down (no ranking, or ambiguous). The top candidate of an unambiguous scoring proceeds as recommended.
 */
export const PrereadFileStatus = (input: PrereadInput): FileStatus => {
    if (input.kind === "not_gis") { return { state: "not_gis", needs: [] } }
    if (input.kind === "unsupported") { return { state: "unsupported", needs: [] } }
    if (input.kind === "raster") { return { state: "raster", needs: [] } }
    if (["waiting", "reading"].includes(input.status)) { return { state: "reading", needs: [] } }
    if (input.status === "failed") { return { state: "failed", needs: [] } }
    const facts = input.facts
    if (!facts) { return { state: "unread", needs: [] } }
    const needs: FileNeed[] = []
    if (facts.encoding && !facts.encoding.confident) { needs.push("encoding") }
    const located = facts.shape !== null || facts.geometry?.type === "xy"
    const ranking = facts.srid.ranking
    if (located && facts.srid.srid === null && (!ranking || ranking.ambiguous)) { needs.push("srid") }
    if (TABLE_TEXT_FORMATS.includes(input.format ?? "") && !facts.geometry) { needs.push("position") }
    return { state: needs.length ? "needs" : "ready", needs }
}

/** Whether the row can be imported (can be checked in step 2) */
export const IsSelectableFile = (input: PrereadInput) => input.kind === "data"

/**
 * Default selection: data whose format is format (decided by the import screen; the main format in a zip), except what cannot be read.
 * One import is one format (the Plan's format is one for the whole import until per-row formats exist).
 * Things matching exclude of the grouping rules are left out.
 */
export const DefaultFileSelection = (snapshot: PrereadSnapshot, format: ImportTableFormat, rules?: ImportSeriesRules | null): string[] => {
    const excluded = new Set(rules ? GroupImportSeries(seriesFilesOf(snapshot), { rules }).excluded : [])
    return snapshot.inputs.filter(i => IsSelectableFile(i) && i.format === format && i.status !== "failed" && !excluded.has(i.input)).map(i => i.input)
}

/** Selection after checking or unchecking (inputs is one row, or everything in a folded row). When a file of another format is selected, the selection of other formats is cleared. */
export const ToggleFileSelection = (snapshot: PrereadSnapshot, selected: readonly string[], inputs: readonly string[], on: boolean): string[] => {
    const byInput = new Map(snapshot.inputs.map(i => [i.input, i]))
    const targets = inputs.filter(i => { const x = byInput.get(i); return !!x && IsSelectableFile(x) })
    if (!on) { return selected.filter(i => !targets.includes(i)) }
    const format = byInput.get(targets[0] ?? "")?.format ?? null
    // Only one format is added (when formats are mixed in a folded row, only the files of the first file's format)
    const adding = targets.filter(i => byInput.get(i)?.format === format)
    const kept = selected.filter(i => byInput.get(i)?.format === format)
    return _.uniq([...kept, ...adding])
}

/** Format of the selected files (the preread format; null when the selection is empty or unknown) */
export const SelectionFormat = (snapshot: PrereadSnapshot, selected: readonly string[]): ImportTableFormat | null => {
    const first = snapshot.inputs.find(i => selected.includes(i.input))
    return (first?.format as ImportTableFormat | undefined) ?? null
}

/** Files passed to series detection (data inputs only; only those whose contents could be read by preread) */
const seriesFilesOf = (snapshot: PrereadSnapshot): SeriesFile[] => snapshot.inputs.filter(IsSelectableFile)
    // Files whose encoding is not decided are not split by contents (PrereadSeriesFileOf; same as the API server's preread)
    .map(i => PrereadSeriesFileOf(i.input, i.format ?? "", i.status === "done" ? i.facts : null))

/** A folded row of step 2. label: the series name or folder (null is a single file that is not folded). inputs are in the preread order. */
export interface FileFold {
    key: string
    label: string | null
    inputs: PrereadInput[]
}

/**
 * How step 2 folds. series: the same series as the first grouping in step 4 (GroupImportSeries; CRS differences are merged on the merging side, when conversion to 4326 is ON) /
 * folder: a folder inside the zip. Rows that are not data are not folded (one row each for series; put into the folder for folders).
 */
export const FileFolds = (snapshot: PrereadSnapshot, mode: ImportSeriesFold, options: { mergeSrid: boolean, rules?: ImportSeriesRules | null }): FileFold[] => {
    const series = GroupImportSeries(seriesFilesOf(snapshot), options)
    const byInput = new Map(snapshot.inputs.map(i => [i.input, i]))
    return ImportSeriesFolds(snapshot.inputs.map(i => i.input), series, mode).map(f => ({
        key: f.key,
        label: f.files.length > 1 || mode === "folder" ? f.label : null,
        inputs: f.files.flatMap(p => byInput.get(p) ?? []),
    }))
}

// ---------------------------------------------------------------- Judgment of missing information in step 3. Used by the file detail of the destination step (FileReedit)

/**
 * What was decided in step 3 (read from the current state; fileFixOf in use_import_state.ts). encoding: the decided encoding (null if not decided) /
 * srid: the confirmed SRID (null if not confirmed) / position: how the position is built was decided (columns chosen, or built in step 4) / bulk: applied in bulk
 */
export interface FileFix {
    encoding: string | null
    srid: number | null
    position: boolean
    bulk: FileNeed[]
    /** The CRS became ambiguous after choosing position columns in step 3 (a CRS check that was not in the preread judgment) */
    sridAfter?: boolean
}

/** State of a thing to check. open: not yet / done: decided / bulk: applied in bulk when decided for other files */
export type FileNeedState = "open" | "done" | "bulk"

export interface FileIssue {
    input: PrereadInput
    needs: { need: FileNeed, state: FileNeedState }[]
}

/**
 * Lists the file problems: for each selected file, what preread found that needs checking (PrereadFileStatus) and whether it was decided.
 * blocking: the number of files whose encoding is unchecked. It does not stop the step; it becomes the red marker (encoding) of the destination step (the import is not stopped).
 * CRS and position columns can be imported unchecked. The table-problem side is CollectTableIssues.
 */
export const CollectFileIssues = (inputs: PrereadInput[], fixOf: (input: string) => FileFix) => {
    const files: FileIssue[] = inputs.map(input => {
        const fix = fixOf(input.input)
        const done = (need: FileNeed) => need === "encoding" ? fix.encoding !== null : need === "srid" ? fix.srid !== null : fix.position
        return {
            input,
            needs: (n => fix.sridAfter && !n.includes("srid") ? [...n, "srid" as const] : n)(PrereadFileStatus(input).needs)
                .map(need => ({ need, state: !done(need) ? "open" as const : fix.bulk.includes(need) ? "bulk" as const : "done" as const })),
        }
    })
    const open = (need: FileNeed) => files.filter(f => f.needs.some(n => n.need === need && n.state === "open")).length
    return { files, open: { encoding: open("encoding"), srid: open("srid"), position: open("position") }, blocking: open("encoding") }
}

/**
 * The next file with an unresolved check (searched from after, then from the start; excluding after itself and what was just decided, skip.
 * The state is not redrawn right after deciding, so files applied in bulk are passed as skip)
 */
export const NextOpenFile = (files: FileIssue[], after: string | null, skip: readonly string[] = []): FileIssue | null => {
    const open = files.filter(f => f.input.input !== after && !skip.includes(f.input.input) && f.needs.some(n => n.state === "open"))
    const i = files.findIndex(f => f.input.input === after)
    return open.find(f => files.indexOf(f) > i) ?? open[0] ?? null
}

/** Number of encoding candidates treated as the same judgment (top scores; the same set of candidates in doubt is the same judgment) */
const ENCODING_JUDGEMENT_TOP = 2

/**
 * Preread judgment (encoding: the set of top-scoring candidates, i.e. which ones are in doubt; files whose top candidate merely swaps are the same judgment /
 * CRS: the top candidate of scoring)
 */
const judgementOf = (input: PrereadInput, need: FileNeed): string | null => {
    const f = input.facts
    if (!f) { return null }
    if (need === "encoding") { return f.encoding ? f.encoding.scores.slice(0, ENCODING_JUDGEMENT_TOP).map(x => x.encoding).sort().join("\u0000") || null : null }
    if (need === "srid") { return f.srid.ranking?.ranked[0] ? String(f.srid.ranking.ranked[0].srid) : null }
    return null
}

/**
 * Other files with the same judgment (applied together by default when confirming): the same check still open and the same preread recommendation
 * (encoding: the set of candidates in doubt; CRS: the top candidate of scoring). Position columns differ per file, so they are not applied together.
 */
export const SameJudgementFiles = (files: FileIssue[], input: string, need: FileNeed): string[] => {
    const self = files.find(f => f.input.input === input)
    const judged = self ? judgementOf(self.input, need) : null
    if (need === "position" || judged === null) { return [] }
    return files.filter(f => f.input.input !== input && f.needs.some(n => n.need === need && n.state === "open") && judgementOf(f.input, need) === judged).map(f => f.input.input)
}

// ---------------------------------------------------------------- Step 3 destination

/**
 * Tabs of the step 3 detail panel: basics (destination, write mode, how position is built, table shape), columns, position (method, CRS, convert to lon/lat),
 * read settings (encoding, header, etc.), SQL (this file only / whole table), schedule (shown only for a URL import when the server can run schedules).
 * Basics, columns and position are table settings; encoding, CRS and the per-file SQL are file settings.
 */
export const DETAIL_TABS = ["basic", "columns", "position", "read", "sql", "schedule"] as const
export type DetailTab = typeof DETAIL_TABS[number]

/**
 * Red (things related to safety, and things that would always be rejected if sent). Only a marker; the import is not stopped (PG decides in the end).
 * invalid: Plan validation problem / schema_exists: a new schema name equals a selectable schema / schema_reserved: equals an existing schema that cannot be chosen (kazamap system schemas, schemas that cannot be created in) /
 * schema_no_create: creating a new table in a schema that cannot be created in (selectable for external tables; the server returns forbidden_schema) /
 * encoding: a file whose encoding is unchecked (a file problem) / schema_denied: putting a table in a new schema without the privilege to create it
 * (database CREATE) (the destination field accepts a new schema name) /
 * format_mixed: files of different formats merged into one new table / geometry_type: adding a different geometry type to a typed geometry column of an existing table /
 * columns_no_match: no column matches the existing table (maybe the wrong destination) / columns_required: a NOT NULL column without a default that the file lacks
 * (yellow columns_required_trigger if there is a BEFORE INSERT trigger) / columns_unexcludable: a column the destination lacks cannot be turned into a not-imported column
 * (a key of history, a key of an external table, a column decided by hand, converted by SQL)
 */
export type TableStopCode = "exists" | "not_imported" | "duplicate" | "no_table" | "probing" | "srid_override" | "no_key" | "uid_mixed" | "invalid"
    | "schema_exists" | "schema_reserved" | "schema_no_create" | "schema_denied" | "encoding"
    | "format_mixed" | "geometry_type" | "columns_no_match" | "columns_required" | "columns_unexcludable"
/**
 * Warnings (the import is not stopped): no_srid (a file whose CRS is not decided) / mixed_crs (merging files with different CRS without converting to 4326) /
 * srid_unconfirmed (went on without confirming the CRS in step 3) / shape_mixed (geometry types are mixed) / columns_mixed (columns of merged files do not match; per file, they become empty) /
 * existing_columns (the existing table lacks columns, so append fails) / existing_added (replace, or fit_columns without kz_uid, adds columns to the table) /
 * existing_missing (columns only in the table are left empty) / existing_removed (replacing with fit_columns without kz_uid drops columns only in the table) /
 * existing_types (columns with different types) / existing_geometry (the SRID of the geometry differs from the existing table) / transform_error (the SQL transform cannot be read) /
 * external_columns (an external table lacks columns and the import fails; columns are not added) / existing_generated (a column that cannot be written, i.e. GENERATED ALWAYS) /
 * no_conflict_key (update by key was chosen for an external table but there is no key, or replacing without a key) /
 * existing_excluded (a column decided as not imported because the destination lacks it; columns[].include = false in the Plan) /
 * columns_required_trigger (columns_required where the table has a BEFORE INSERT trigger).
 * existing_columns and external_columns (failing on columns the destination lacks) became existing_excluded and columns_unexcludable, and external_required became columns_required.
 */
export type TableWarnCode = "no_srid" | "mixed_crs" | "srid_unconfirmed" | "shape_mixed" | "columns_mixed" | "existing_added" | "existing_missing" | "existing_removed" | "existing_types"
    | "existing_generated" | "no_conflict_key" | "external_missing" | "existing_excluded" | "columns_required_trigger"
    | "existing_geometry" | "transform_error" | "to4326_auto" | "retry_running"
    /** Address only reaches the municipality (detail is the sample count, the coarse count and the address columns) */
    | "geocode_coarse" | "geocode_coarse_all"

/**
 * Where a problem belongs: decided by where the setting is held in the Plan. file = file settings (encoding, CRS; reads and srid of MultiRow), shown in the file box;
 * table = table settings (write mode, columns, how position is built), shown in the destination box. The same problem is not shown in two places.
 */
export type IssueOwner = "file" | "table"
/** File setting problems (only those with an input; a CRS problem without a file, i.e. a merge problem, belongs to the table) */
const FILE_ISSUE_CODES: (TableStopCode | TableWarnCode)[] = ["encoding", "srid_unconfirmed", "no_srid"]

export interface TableIssue {
    tableId: string
    level: "stop" | "warn"
    code: TableStopCode | TableWarnCode
    /** Where to show it */
    owner: IssueOwner
    /** Tab to open when pressed */
    tab: DetailTab
    /** For a file problem, that file (pressing opens the file detail) */
    input?: string
    /** File named in the message (a table problem; e.g. columns_mixed "missing in 2024/shelter.shp"; pressing does not open the file detail) */
    file?: string
    /** Validation problem of invalid */
    issue?: ImportPlanIssue
    /** Name put in the message (column name, SRID, etc.) */
    detail?: string[]
}

const TAB_OF: Record<Exclude<TableStopCode | TableWarnCode, "invalid">, DetailTab> = {
    encoding: "read", exists: "basic", not_imported: "basic", duplicate: "basic", no_table: "basic", no_conflict_key: "basic", schema_exists: "basic", schema_reserved: "basic", schema_no_create: "basic", schema_denied: "basic",
    format_mixed: "basic", columns_no_match: "basic",
    probing: "position", srid_override: "position", no_srid: "position", mixed_crs: "position", to4326_auto: "position", srid_unconfirmed: "position", shape_mixed: "position", existing_geometry: "position",
    geometry_type: "position", geocode_coarse: "position", geocode_coarse_all: "position",
    no_key: "columns", uid_mixed: "columns", columns_mixed: "columns", existing_added: "columns", existing_missing: "columns", existing_removed: "columns", existing_types: "columns", existing_generated: "columns", external_missing: "columns",
    // Columns that cannot be emptied get a way out under the write mode, so this is basics
    existing_excluded: "columns", columns_required: "basic", columns_required_trigger: "basic", columns_unexcludable: "columns",
    transform_error: "sql", retry_running: "basic",
}

/** Item of a validation problem -> tab (columns, names and keys: columns / geometry, dissolve and world grid square: position / write destination and table shape: basics / SQL: SQL / others: read settings) */
const tabOfPath = (path: readonly (string | number)[]): DetailTab => {
    const head = String(path[0] ?? "")
    return ["columns", "lookups", "key_columns", "column_case"].includes(head) ? "columns"
        : ["geometry", "dissolve", "split"].includes(head) ? "position"
            : ["target", "table_mode"].includes(head) ? "basic" : head === "transform" ? "sql" : head === "schedule" ? "schedule" : "read"
}

/** Material for the per-table listing (use_import_state.ts collects it from the state) */
export interface TableIssueSource {
    tableId: string
    stop: Exclude<TableStopCode, "invalid" | "encoding"> | null
    /** Files with unchecked encoding (red per file) */
    encodingOpen: string[]
    /** Other reds (column differences, geometry types, formats; shown together with stop) */
    stops?: { code: Exclude<TableStopCode, "invalid" | "encoding">, detail?: string[] }[]
    warnings: { code: TableWarnCode, input?: string, file?: string, detail?: string[] }[]
    validation: ImportPlanIssue[]
}

const ownerOf = (code: TableStopCode | TableWarnCode, input: string | undefined): IssueOwner => input && FILE_ISSUE_CODES.includes(code) ? "file" : "table"

/**
 * Lists the problems of step 3 (the table-problem side): things that stop (red) and warnings (yellow). The step header, the tree markers and the import button use the same result.
 * Ordered by table order, and within a table the stopping ones come first. Validation problems are merged per item.
 */
export const CollectTableIssues = (sources: TableIssueSource[]) => {
    const issues: TableIssue[] = sources.flatMap(s => {
        const stops: TableIssue[] = [
            ...s.stop ? [{ tableId: s.tableId, level: "stop" as const, code: s.stop, owner: "table" as const, tab: TAB_OF[s.stop] }] : [],
            ...(s.stops ?? []).map(x => ({ tableId: s.tableId, level: "stop" as const, code: x.code, owner: "table" as const, tab: TAB_OF[x.code], ...x.detail ? { detail: x.detail } : {} })),
            ...s.encodingOpen.map(input => ({ tableId: s.tableId, level: "stop" as const, code: "encoding" as const, owner: "file" as const, tab: TAB_OF.encoding, input })),
            ..._.uniqBy(s.validation, i => i.path.join(".")).map(i => ({ tableId: s.tableId, level: "stop" as const, code: "invalid" as const, owner: "table" as const, tab: tabOfPath(i.path), issue: i })),
        ]
        const warns: TableIssue[] = s.warnings.map(w => ({
            tableId: s.tableId, level: "warn" as const, code: w.code, owner: ownerOf(w.code, w.input), tab: TAB_OF[w.code],
            ...w.input ? { input: w.input } : {}, ...w.file ? { file: w.file } : {}, ...w.detail ? { detail: w.detail } : {},
        }))
        return [...stops, ...warns]
    })
    return {
        issues, stops: issues.filter(i => i.level === "stop"), warns: issues.filter(i => i.level === "warn"),
        /** What is shown in the file box (per file) and in the destination box (per table) */
        ofFile: (input: string) => issues.filter(i => i.owner === "file" && i.input === input),
        ofTable: (tableId: string) => issues.filter(i => i.owner === "table" && i.tableId === tableId),
    }
}

/** Scenarios matched by preread. pack: a region pack scenario (detect) / users: saved scenarios (newest first) */
export interface PrereadScenarios {
    pack: PlanScenarioDef | null
    users: UserScenarioRecord[]
}

const isGeometryType = (type: string) => /^GEOMETRY/i.test(type)

/**
 * Gives the scenarios that match each input from the columns found by preread ("Import with this scenario" in step 1, and the marker on step 2 rows). Only a suggestion is applied;
 * the user chooses whether to use it. Preread column names can differ from the preview (CSV without a header, etc.), so they are matched again in step 3.
 * For formats that have shape but whose preread columns have no geometry column, a temporary geometry column is added for the geometry condition of detect.
 */
export const PrereadScenarioCandidates = (snapshot: PrereadSnapshot, scenarios: readonly UserScenarioRecord[] | undefined): Map<string, PrereadScenarios> => {
    const found = new Map<string, PrereadScenarios>()
    for (const input of snapshot.inputs) {
        const facts = input.facts
        if (!IsSelectableFile(input) || !facts || !input.format) { continue }
        const users = MatchingUserScenarios(scenarios, input.format, facts.columns.filter(c => !isGeometryType(c.type)).map(c => c.name))
        const columns = facts.columns.map(c => ({ name: c.name, geometry: isGeometryType(c.type) }))
        const values = new Map(facts.columns.map((c, j) => [c.name, facts.sample.find(r => r[j] !== null && r[j] !== "")?.[j] ?? null] as const))
        const pack = DetectScenarioFile({
            format: input.format,
            columns: facts.shape && !columns.some(c => c.geometry) ? [...columns, { name: "\u0000geometry", geometry: true }] : columns,
            values,
        })
        if (pack || users.length) { found.set(input.input, { pack, users }) }
    }
    return found
}
