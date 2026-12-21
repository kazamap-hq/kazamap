import UseApiManager from "@_manager/api"
import { DuckDBUnsupportedError } from "@_manager/duckdb"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"
import _ from "ansuko"
import { isAxiosError, type AxiosError } from "axios"
import { DetectImportFormat, SourceKeepsDateTimeType } from "kazamap-shared/ingest/duckdb_types"
import { DetectColumnPresets } from "kazamap-shared/ingest/column_presets"
import { GroupImportSeries, SeriesRuleOf, type ImportSeriesRules, type SeriesFile } from "kazamap-shared/ingest/series"
import { PrereadSeriesFileOf } from "kazamap-shared/ingest/preread_facts"
import type { DateFormatSpec } from "kazamap-shared/ingest/date_format"
import { LocateReference } from "kazamap-shared/ingest/srid"
import { GeocodeReportLevels, GeocoderFor } from "kazamap-shared/ingest/geocode"
import { ScenarioOf, TableReaders } from "kazamap-shared/plugin/registry"
import type { ScenarioDef } from "kazamap-shared/plugin/types"
import { LICENSE_CONFIRM_CLASSES } from "kazamap-shared/ingest/scenarios"
import { IMPORT_SCHEDULE_PRESETS, type ImportScheduleTargetsInput, ScheduleSourceTargetOf, WHOLE_SCHEDULE_URL_SERVICES } from "kazamap-shared/types/import_schedule"
import {
    IsTableUserScenario, ScenarioPlanOf, ScenarioTableFactsOf, WholeScenarioTableOf, type ScenarioTableDef, type ScenarioTableMatchDef, type UserScenarioRecord, type UserScenarioTableRecord,
} from "kazamap-shared/types/user_scenarios"
import {
    IMPORT_DEFAULT_GEOMETRY_COLUMN, IMPORT_FINISHED_STATUSES, IMPORT_HINT_FORMATS, IMPORT_HINT_INPUTS_MAX, IMPORT_LIVE_SUFFIX, IMPORT_TABULAR_FORMATS, IsServerPreviewFormat, type ImportColumnNormalizer, type ImportLocatedMunicipality, type ImportPlanIssue,
    type ImportIfExists, type ImportPlanInput, type ImportRecord, type ImportTableFormat, type ImportTablePlan, type ImportTargets, IsImportUidSource, type ImportColumnType, ParseImportPlan,
} from "kazamap-shared/types/import"
import { ASSIST_COLUMNS_MAX, FitImportTranslateRequest, type ImportGlossaryResponse, type ImportTranslateRequestInput, type ImportTranslateResponse } from "kazamap-shared/types/import_assist"
import type { QueryColumn, QueryColumnKind } from "kazamap-shared/types/queries"
import type { TableColumn, TableDetail, TableListItem } from "kazamap-shared/types/tables"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { AssistReasons } from "./ai_assist"
import { ApplyTranslatedColumns, FileStem, type ImportTranslation, TranslateRequestOf, TranslatedColumns } from "./auto_translate"
import { useImportJobQuery, useImportJobs } from "./job_query"
import {
    DEST_KEYS, DEST_READ_KEYS, type DestKey, SingleTableRowOf, DestIssueSource, MergeSameTargetTables, ExistingTo4326, FoldSingleInputReads, InitialMultiState, type InputReadOverride, MultiDefaultColumnName, MultiExistingTables, IsWritableExternal, type MultiGroup,
    FreeMultiTableName, MultiGroups, MultiInputsOf, MultiNewTableName, type MultiOverride, type MultiRow, MultiSridOf, type MultiState, type MultiTable, MultiTableCreatesSchema, MultiTargetOf,
    NewMultiTable, NextTableId, TableIdSeq,
    SeriesMultiTables, TakenTableNameOf, UngroupMultiTables, WithInputReads,
} from "./multi_plan"
import { type RasterForm } from "./raster"
import type { ReferenceForm } from "./reference"
import { DetectRaster, DetectReaderRaster, type RasterDetection } from "./raster_preview"
import {
    ApplyGuess, ApplyImportAliases, ApplyValueGuesses, BuildImportPlan, type ColumnSetting, CompileColumnDateFormat, DefaultGeocoderId, EffectiveSwap, DetectReferenceFile, FileSridOf, DefaultCodeJoinKind, type ImportFormState, SOURCE_GEOMETRY_MODES, ImportAliasMatches, ImportErrorText, ImportIssueReason, ImportIssueText, InitialColumns,
    InitialTableName, IsGuessApplied, LocalTimeZone, ParseSrid, PreviewGeometryOf, ReaderTableName, UidColumnDiffOf, UsesSourceUid, ValidateImportPlan,
    ApplyDraftPlan, ApplyUserScenario, DraftPlanFits, MatchingUserScenarios, PackText, type UserScenarioRef,
} from "./plan"
import {
    ImportPreview, INPUT_DETECTED_ENCODING_FORMATS, PROBE_ENTRY_FORMATS, WarmSridTransforms, type PreviewColumn, type PreviewFeatures, type PreviewInputProbe, type PreviewOptions, type PreviewResult, PreviewError, SniffZip, CanLocate,
} from "./preview"
import { ApplyPrereadHints, PREREAD_FORMATS, PrereadFile, type PrereadSnapshot } from "./preread"
import {
    CollectFileIssues, CollectTableIssues, DefaultFileSelection, type DetailTab, type FileFix, type FileNeed, type ImportStep, SelectionFormat, SkipsFileStep, StepIndex,
    type TableIssue, PrereadScenarioCandidates, type PrereadScenarios,
} from "./steps"
import { type ExistingTable, NEW_SCHEMA, NewSchemaOf } from "./settings"
import {
    ImportUpload, ImportUploadError, ImportUploadSet, useImportSubmit, useServerPreviewSource, useUploadHints, type ImportUploadNeed, type ImportUploadSetProgress,
} from "./upload"
import type { UrlPicked, UrlSourceInput } from "./url"
import { useGeometryAssist } from "./use_geometry_assist"
import { type SaveScenarioChoice, WholeScenarioTablesOf } from "./user_scenarios"
import { useMarkAiDraftExecuted } from "../ai/draft_api"
import type { AiDraft, AiDraftImportBody } from "kazamap-shared/types/ai"
import { FormatBytes } from "../common/format_bytes"
import { ApiErrorOf } from "@_manager/error_report"
import type { ErrorReportRef } from "kazamap-shared/types/error_report"
import { useUserScenarios } from "./user_scenarios_query"
import { InitialRasterForm } from "./raster_form"

// State and calculations of the import screen (rendering is in index.tsx, steps_view.tsx, detail_view.tsx, done_view.tsx, settings_pane.tsx, preview_pane.tsx).
// The state is split into three:
// - Global: the file (preview), the format, the guess (base: settings of targets the user has not changed), the default schema for new tables, uploaded files, and submission and results.
// - Destination: per-target overrides (multi.rows[].override: only changed items such as columns, geometry, read settings, SQL transform, table shape; see DEST_KEYS in multi_plan.ts),
//   plus each row's table name, schema and write mode. In a list, the target that the shown input goes into is the selected one (active). The form shown in settings is the override layered over the global one;
//   when the user changes a target item it becomes that target's override (routeEdit). Re-reading uses the selected target's read settings.
// - Shown: the input shown on the map and table (previewing; form.entry / form.layer) and its read result (read, grid, assist).
// A destination is handled through dests (the list of import targets) whether the file has one input or many; whether to send, the order and the results are decided by dests.
// A file with several inputs is always a list (a file with one input has one destination).

/** What preread found for an input (only when it has finished). */
const prereadFactsOfSnapshot = (snapshot: PrereadSnapshot | null, input: string) => {
    const i = snapshot?.inputs.find(x => x.input === input)
    return i?.status === "done" ? i.facts : null
}

/** Name for tables made by "+ new table" (numbered new_table_2 ... on collision). */
const NEW_TABLE_NAME = "new_table"

/** Initial choice for fetching open data (the first item in the list, nothing selected). */
const INITIAL_REFERENCE_FORM: ReferenceForm = { scenarioId: null, scopes: {}, licenseConfirmed: false, target: null, name: null, replace: false }

/**
 * Entries other than dropping a file. public: open data (pack scenarios; the choice is held in referenceForm), url: from a URL (no scenario),
 * scenario: a saved scenario (uid).
 */
export type ImportEntry = "public" | "url" | "scenario"
/** Entry choice. uid: saved scenario (null is the first in the list). source: where to fetch from (null is the default). */
export type EntrySource = "auto" | "url" | "file"
export interface EntryForm {
    uid: string | null
    source: EntrySource | null
}
const INITIAL_ENTRY_FORM: EntryForm = { uid: null, source: null }
/** An opened AI import draft (aiDraft of use_import_state). */
export interface ImportAiDraft {
    draft: AiDraft
    plan: ImportTablePlan
    schedule?: { pattern: string, timezone: string }
    state: "pending" | "applied" | "missed" | "cancelled"
    before: { form: ImportFormState } | { table: MultiTable } | null
    tableId: string | null
    executed: boolean
}
/** Scenario chosen at the entry (passed along with the file or URL). */
export type EntryScenario = { pack: ScenarioDef } | { user: UserScenarioRecord }
/** Series merge rules and where they came from (the name shown in the step 2 banner: the loaded file name or the scenario name). */
export interface LoadedSeriesRules {
    rules: ImportSeriesRules
    name: string
}

/** No columns matched by alias. */
const EMPTY_ALIASES = new Map<string, string>()

/** No per-input detection has finished yet. */
const EMPTY_PROBES = new Map<string, PreviewInputProbe>()

/** Settings state (global and list). separated: the list whose default table names were reassigned from the preread results (separateByPreread; format and input order). */
interface EditState {
    base: ImportFormState | null
    multi: MultiState | null
    separated?: string
}

/** Detection result for an input that could not be read. */
const FAILED_PROBE: PreviewInputProbe = { srid: null, shape: null, failed: true, bbox: null }

/**
 * Per-input detection for the list (from preread results; only inputs that finished). If preread finished but has no entry for a name
 * (the list and preread choose targets differently), the input is treated as unreadable so it does not stay "in progress".
 */
const probesOfPreread = (snapshot: PrereadSnapshot, names: string[]): Map<string, PreviewInputProbe> => {
    const byInput = new Map(snapshot.inputs.map(i => [i.input, i]))
    return new Map(names.flatMap(name => {
        const i = byInput.get(name)
        if (!i) { return snapshot.finished ? [[name, FAILED_PROBE] as const] : [] }
        if (!["done", "failed"].includes(i.status)) { return [] }
        const probe: PreviewInputProbe = i.facts && i.status === "done"
            ? { srid: i.facts.srid.srid, shape: i.facts.shape, failed: false, bbox: i.facts.wgs84, recommended: (top => top && !EffectiveSwap(top, false) ? top.srid : null)(i.facts.srid.ranking?.ranked[0]) }
            : FAILED_PROBE
        return [[name, probe] as const]
    }))
}

/**
 * First split of a list whose preread detection is complete (files inside a zip in a preread format; not when importing as reference data)
 * (SeriesMultiTables: files whose names form a series and whose contents match go into one table, others one file per table; only for a list still at its defaults).
 * Returned unchanged if the detection is incomplete. Merged tables get kz_source by default (unless the user touched the switch).
 * Per-input CRS detection (probes, PROBE_ENTRY_FORMATS) stays Shapefile-only, so the confirmation flow of zips of xy CSVs is unchanged.
 */
const separateByPreread = <S extends EditState>(
    s: S, snapshot: PrereadSnapshot, filename: string, existing: TableListItem[] | undefined, translation: ImportTranslation | null,
    /** Series merge rules (when they change, split again: they are part of the key). */
    rules: ImportSeriesRules | null,
): S => {
    // Wait until the list of existing tables (undefined while loading) and the AI auto-translation arrive, so names do not change afterwards
    // (the next button of step 1 waits too).
    if (existing === undefined || !translation?.done || !snapshot.finished || !s.multi || !s.base || s.base.reference || s.multi.kind !== "entries" || !PREREAD_FORMATS.includes(s.base.format)) { return s }
    const names = s.multi.rows.map(r => r.input)
    // Reassign only once per list (format and input order): do not move on every re-read or scoring, and do not split again what the user reset to the default names.
    const key = JSON.stringify([s.base.format, names, rules])
    if (s.separated === key) { return s }
    const probes = probesOfPreread(snapshot, names)
    if (probes.size !== names.length) { return s }
    const byInput = new Map(snapshot.inputs.map(i => [i.input, i]))
    const format = s.base.format
    const files = seriesFilesOfPreread(snapshot, names, format)
    // A name equal to an existing table gets _1.
    const { state: grouped, merged } = SeriesMultiTables(s.multi, files, filename, !!s.base.geometry.to4326, TakenTableNameOf(existing, s.base.schema), n => translation.tables.get(n), rules)
    const base = merged && s.base.source_column === undefined ? { ...s.base, source_column: true } : s.base
    // Geometry columns of CSV and similar are per table: the global geometry is the guess for the first shown file, so a table whose geometry guess differs
    // (a CSV with different column names) gets its first file's guess as an override (no geometry if there is no guess).
    // Otherwise tables that are not shown would be sent with another file's column names.
    const factsOf = (input: string | undefined) => input && byInput.get(input)?.status === "done" ? byInput.get(input)?.facts ?? null : null
    const guessOf = (input: string | undefined) => factsOf(input)?.geometry ?? null
    const shownGuess = guessOf(grouped.rows[0]?.input)
    // If preread scoring has an unambiguous first place (one that does not swap X and Y), use its SRID as the guess (if ambiguous, leave it empty and confirm in step 3).
    const sridOf = (input: string | undefined) => {
        const srid = factsOf(input)?.srid
        const top = srid?.ranking && !srid.ranking.ambiguous ? srid.ranking.ranked[0] : undefined
        return srid?.srid ?? (top && !EffectiveSwap(top, false) ? top.srid : null)
    }
    const state = !TEXT_FORMATS.includes(format) ? grouped : {
        ...grouped,
        tables: grouped.tables.map(t => {
            const first = grouped.rows.find(r => r.tableId === t.id)?.input
            const guess = guessOf(first)
            if (t.override?.geometry || _.isEqual(guess, shownGuess)) { return t }
            const srid = guess?.type === "xy" ? sridOf(first) : null
            const geometry = guess
                ? (g => srid ? { ...g, srid: String(srid) } : g)(ApplyGuess(guess, base.geometry))
                : { ...base.geometry, mode: "none" as const, x: null, y: null, source: null }
            return { ...t, override: { ...t.override, geometry } }
        }),
    }
    return { ...s, base, multi: FoldSingleInputReads(state), separated: key }
}
/** Preread contents -> material for the split (SeriesFile of GroupImportSeries, in names order). Files whose encoding is undecided are not split by contents. */
const seriesFilesOfPreread = (snapshot: PrereadSnapshot, names: readonly string[], format: string): SeriesFile[] =>
    names.map(name => PrereadSeriesFileOf(name, format, prereadFactsOfSnapshot(snapshot, name)))

/** Whether a preread column is a geometry column (PrereadFacts type name). */
const isGeometryFact = (type: string) => /^GEOMETRY/i.test(type)

/**
 * State before a whole scenario is applied (restored by "Cancel": the split, table names, each table's settings and the series rules are
 * returned to before they were applied together).
 */
interface WholeBefore {
    edit: EditState
    rules: LoadedSeriesRules | null
    rulesRemoved: boolean
    fileSelection: { file: File, inputs: string[] } | null
}

/** Text file formats (the number of header rows is guessed and put into the initial settings). */
export const TEXT_FORMATS: ImportTableFormat[] = ["csv", "tsv"]

/**
 * A .json whose contents are GeoJSON (FeatureCollection / Feature) is geojson. A .zip is split by contents into Shapefile / FileGDB / a region pack reader (Kiban Chizu Joho).
 * For a region pack reader's extension (.xml), the reader's format if the head matches it (a Kiban Chizu Joho GML gives jp.fgd).
 */
const sniffFormat = async (file: File): Promise<ImportTableFormat> => {
    const candidates = TableReaders().filter(r => r.extensions.some(ext => file.name.toLowerCase().endsWith(ext.toLowerCase())))
    if (candidates.length > 0) {
        const head = await file.slice(0, 4096).text()
        const reader = candidates.find(r => r.detectHead(head))
        if (reader) { return reader.id as ImportTableFormat }
    }
    const detected = DetectImportFormat(file.name) ?? "csv"
    if (detected === "shapefile" && /\.zip$/i.test(file.name)) { return await SniffZip(file) ?? detected }
    if (detected !== "json") { return detected }
    const head = await file.slice(0, 4096).text()
    return /"type"\s*:\s*"(FeatureCollection|Feature)"/.test(head) ? "geojson" : "json"
}

/** Default import target schema (the server default; otherwise the first in the list; if no schema can be created, the server default stays, which is red schema_denied; empty if the targets are not loaded yet). */
const defaultSchemaOf = (targets: ImportTargets | null | undefined): string =>
    targets?.schemas.includes(targets.default_schema) ? targets.default_schema : _.first(targets?.schemas ?? []) ?? targets?.default_schema ?? ""

const initialForm = (file: File, format: ImportTableFormat, targets: ImportTargets | null | undefined): ImportFormState => ({
    format,
    encoding: null,
    sheet: null,
    range: "",
    header_rows: "",
    exclude_rows: [],
    entry: null,
    layer: null,
    // 4326 conversion is ON by default (can be turned OFF per table; when writing to an existing table it follows that table's SRID).
    geometry: { mode: "none", x: null, y: null, source: null, srid: "", sridConfirmed: false, column: IMPORT_DEFAULT_GEOMETRY_COLUMN, code: DefaultCodeJoinKind(), to4326: true },
    columns: [],
    lookups: [],
    schema: defaultSchemaOf(targets),
    create_schema: false,
    table: InitialTableName(file.name),
    table_mode: "plain",
    if_exists: "error",
    fit_columns: false,
    key_columns: [],
    conflict_key: null,
    schedule: { enabled: false, pattern: IMPORT_SCHEDULE_PRESETS.daily },
    reference: null,
    transform: "",
})

/** DuckDB type -> grid column kind (numbers are right-aligned and sorted numerically). */
/** Column normalizers and format specs applied to the grid (column name -> what to apply; keys are normalizeKey and dateFormatKey of use_import_state; without a type, the inferred type of the read column). */
const gridFormatsOf = (normalizeKey: string, dateFormatKey: string, result: PreviewResult | null) => {
    const normalize = new Map(JSON.parse(normalizeKey) as [string, ImportColumnNormalizer[]][])
    const inferred = new Map((result?.columns ?? []).map(c => [c.name, c.inferred]))
    const dateFormats = new Map((JSON.parse(dateFormatKey) as [string, ImportColumnType | null, string | null, DateFormatSpec][]).flatMap(([source, type, timezone, date_format]) =>
        (f => f ? [[source, f] as const] : [])(CompileColumnDateFormat({ type, timezone: timezone ?? undefined, date_format }, type ?? inferred.get(source) ?? null))))
    return { normalize, dateFormats }
}

/** Number of sample addresses used to count address precision (spread evenly over all files of the table; same count as the sample matching in the location tab). */
const GEOCODE_COARSE_SAMPLE = 200

/** Number of rows shown in the whole-table grid (merged tables), spread evenly over files. */
const TABLE_GRID_ROWS = 1000

const gridKind = (inferred: string): QueryColumnKind =>
    ["integer", "bigint", "numeric"].includes(inferred) ? "decimal" : inferred === "double precision" ? "float" : "other"

interface ReadState {
    key: string
    result?: PreviewResult
    error?: string
    /** The transform SQL failed (shown in the transform section). */
    transformError?: string
    /**
     * The previous result that could be read, kept when reading fails (it decides whether this is a list and which input is shown).
     * Clearing it would drop the list, re-read without the table's SQL, return to the list and fail again, repeatedly.
     */
    last?: PreviewResult
}

export interface SubmitError {
    reason: string | null
    message: string | null
    issues: ImportPlanIssue[]
    /** Report number for an API 5xx. */
    report?: ErrorReportRef
}

/** Result of importing from a list (per target; ones that could not start have error). */
/** Why the whole scenario cannot be scheduled (shown in the schedule field of step 3). */
export type WholeScheduleBlock = "service" | "reading" | "schemas" | "modes" | "columns" | "grouping" | "unchecked" | "series" | "matched"

/** Whole-scenario schedule check (when blocked is null it holds what is needed to register). */
export type WholeScheduleState =
    | { blocked: { reason: WholeScheduleBlock, items: string[] } }
    | {
        blocked: null
        /** The whole scenario to keep (the uid if an applied scenario was used unchanged). */
        scenario: { uid: string } | { tables: ScenarioTableDef[], series_rules: ImportSeriesRules | null }
        targets: ImportScheduleTargetsInput
        /** Default scenario name (the zip name). */
        title: string
    }

export interface BatchResult {
    key: string
    label: string
    /** Names of the inputs (files in a zip, layers) that go into the target. */
    inputs: string[]
    importId: string | null
    error: string | null
    /** Files imported without confirming the CRS in step 3 (step 5 shows "imported with the recommended candidate (unconfirmed)"). */
    unconfirmed: UnconfirmedSrid[]
    /** New schema this import creates (once it succeeds, a re-import treats it as an existing schema). */
    createdSchema: string | null
    /** The name derived from the file name already existed, so a new table was made as name_1: the name of that existing table (step 4 shows "park_1 was created (park is unchanged)"). */
    shadows: string | null
    /** The existing table's contents were replaced: estimated rows before sending (step 4 shows "replaced the contents of park (was about 12 rows)"; undefined if not a replace). */
    replacedRows?: number | null
    /** uid of the saved scenario applied (the overwrite default of "save as scenario" on the completion step). */
    usedScenario: string | null
    /** usedScenario is a whole scenario (the completion step uses it as the overwrite default only when saving as a whole scenario). */
    usedWhole: boolean
    /**
     * How this table is applied in a whole scenario (the bottom-left "save as scenario" of the completion step): if every input hits the same row of the series rules,
     * that row number (rule; null if none), and the format and column names found by preread (match; the columns present in all inputs if several; null if some input's columns are unknown).
     * A rule is applied by rule; if its format differs from an earlier table with the same rule, it falls back to match. A whole scenario cannot be kept if some table has neither.
     */
    scenarioRule: number | null
    scenarioMatch: ScenarioTableMatchDef | null
}

/** Files imported without confirming the CRS (input is null for a file with one input) and the SRID that was read. */
export interface UnconfirmedSrid {
    input: string | null
    srid: number | null
}

/** State of a table in step 5 results (default selection when re-importing, badge in the step 4 tree). null means not imported. */
export type TableResultState = "succeeded" | "failed" | "running"

/** Interval for watching a schema-creating import finish, and how many consecutive read failures end the waiting. */
const SCHEMA_WAIT_POLL_MS = 1000
const SCHEMA_WAIT_ERRORS_MAX = 5

/**
 * The form shown in settings: the selected target's override (changed items only) layered over the global one.
 * perInput: formats whose CRS is detected per input. Then the file geometry SRID belongs to the (shown) input and is not kept in the override (it stays on the global side).
 */
const editingOf = (base: ImportFormState, override: MultiOverride | null, perInput: boolean): ImportFormState => {
    if (!override) { return base }
    const f = { ...base, ...override }
    return perInput && override.geometry?.mode === "native"
        ? { ...f, geometry: { ...override.geometry, srid: base.geometry.srid, sridConfirmed: base.geometry.sridConfirmed } }
        : f
}

/** Read settings (the read part of the plan; for re-reading the shown input and for other inputs read in the background by the map dialog). */
const previewOptionsOf = (form: ImportFormState): PreviewOptions => ({
    format: form.format,
    encoding: form.encoding,
    ...(form.sheet ? { sheet: form.sheet } : {}),
    ...(form.range.trim() ? { range: form.range.trim().toUpperCase() } : {}),
    ...(form.header_rows !== "" ? { header_rows: Number(form.header_rows) } : {}),
    ...(IMPORT_TABULAR_FORMATS.includes(form.format) && form.exclude_rows.length ? { exclude_rows: form.exclude_rows } : {}),
    ...(form.entry ? { entry: form.entry } : {}),
    ...(form.layer ? { layer: form.layer } : {}),
    // Not used when importing as a reference-data scenario (not put in the plan).
    ...(form.transform.trim() && !form.reference ? { transform: form.transform } : {}),
})

/** Compares a target item. For formats with per-input detection, geometry is compared without the SRID (which belongs to the input). */
const destValueChanged = (key: DestKey, cur: ImportFormState, next: ImportFormState, perInput: boolean) => {
    if (key !== "geometry") { return cur[key] !== next[key] }
    const geometryOf = (f: ImportFormState) => perInput && f.geometry.mode === "native" ? { ...f.geometry, srid: "", sridConfirmed: false } : f.geometry
    return !_.isEqual(geometryOf(cur), geometryOf(next))
}

/** When an override forces a re-read, things rebuilt from the read result (columns, lookup columns, geometry) go on that target's side. */
const FOLLOW_READ_KEYS: DestKey[] = ["columns", "lookups", "geometry"]

/**
 * Splits a form edited in settings (next) into the global one (base) and the target's override (the inverse of editingOf).
 * Target items (DEST_KEYS) go to the override if the user changed them (user), if the override already has them, or (columns and geometry) if the target has an override that forces a re-read;
 * the rest (re-reads, things decided automatically by the guess) go to the global side, so the override keeps only what the user changed.
 * Non-target items (format, the shown input, ...) are global.
 */
const routeEdit = (base: ImportFormState, override: MultiOverride | null, next: ImportFormState, user: boolean, perInput: boolean) => {
    const cur = editingOf(base, override, perInput)
    const toBase: Partial<ImportFormState> = {}
    const toOverride: MultiOverride = { ...override }
    const readOverride = DEST_READ_KEYS.some(k => k in toOverride)
    for (const k of DEST_KEYS) {
        if (!destValueChanged(k, cur, next, perInput)) { continue }
        const target = user || k in toOverride || (readOverride && FOLLOW_READ_KEYS.includes(k)) ? toOverride : toBase
        Object.assign(target, { [k]: next[k] })
    }
    const rest = _.omit(next, DEST_KEYS) as Omit<ImportFormState, DestKey>
    const merged: ImportFormState = { ...base, ...rest, ...toBase }
    // The per-input SRID (the shown input's) stays on the global side.
    const inputSrid = perInput && next.geometry.mode === "native"
        ? { geometry: { ...merged.geometry, srid: next.geometry.srid, sridConfirmed: next.geometry.sridConfirmed } } : {}
    return { base: { ...merged, ...inputSrid }, override: _.isEmpty(toOverride) ? null : toOverride }
}

/**
 * Default keys for writing to a history table (append): keys of that table's previous successful import (existing-table option value -> keys).
 * Uses the same history query as re-import in the info tab (table_sync.tsx). Tables not read yet or without keys are omitted.
 */
const useKeyDefaults = (targets: { key: string, uid: string }[]) => {
    const { GetRows } = UseApiManager()
    const histories = useQueries({
        queries: targets.map(t => ({ queryKey: ["imports", "history", t.uid], queryFn: () => GetRows<ImportRecord>("imports", { table: t.uid }) })),
    })
    const key = JSON.stringify(targets.map((t, i) => {
        const last = (histories[i]?.data ?? []).find(r => r.status === "succeeded" && r.plan.kind === "table")
        return [t.key, last?.plan.kind === "table" ? last.plan.key_columns ?? [] : []]
    }))
    return useMemo(() => new Map((JSON.parse(key) as [string, string[]][]).filter(([, keys]) => keys.length > 0)), [key])
}

/** Columns of an existing table (uid), for the column mismatch warning (null if the table has not been read). */
/**
 * Details of an external table (candidate keys conflict_keys, privileges, NOT NULL columns), used by the write-mode choice in step 4. Not read if uid is null.
 * undefined while reading, null if it could not be read.
 */
export const useExternalDetail = (uid: string | null) => {
    const { GetFirst } = UseApiManager()
    const detail = useQuery({
        queryKey: ["imports", "target_detail", uid],
        queryFn: () => GetFirst<TableDetail>(`tables/${encodeURIComponent(uid!)}`).then(r => r ?? null),
        enabled: !!uid,
    })
    return !uid ? null : detail.isError ? null : detail.data
}

/** Columns of an existing table (from the scan record) and columns that cannot take values (generated_columns; current pg_attribute). Shares the query with useExternalDetail. */
const useExistingColumns = (uids: string[]) => {
    const { GetFirst } = UseApiManager()
    const details = useQueries({
        queries: uids.map(uid => ({ queryKey: ["imports", "target_detail", uid], queryFn: () => GetFirst<TableDetail>(`tables/${encodeURIComponent(uid)}`).then(r => r ?? null) })),
    })
    const key = JSON.stringify(uids.map((uid, i) => (d => [uid, d ? { columns: d.columns, generated: d.generated_columns ?? [], trigger: !!d.before_insert_trigger } : null])(details[i]?.data)))
    return useMemo(() => new Map(JSON.parse(key) as [string, { columns: TableColumn[] | null, generated: string[], trigger: boolean } | null][]), [key])
}

/** An import that could not be sent (could not be stored or was not accepted) -> the form shown on screen (the same for adding raster and geometry columns). */
export const SubmitErrorOf = (L: ReturnType<typeof useImportLocale>, e: unknown): SubmitError => {
    const api = ApiErrorOf(e)
    const hasBody = isAxiosError(e) && !!e.response?.data
    const message = e instanceof ImportUploadError ? `${L.errors.upload_failed} ${e.message}` : api?.message ?? (hasBody ? null : String((e as Error)?.message ?? e))
    return { reason: api?.reason ?? null, message, issues: Array.isArray(api?.detail) ? api.detail as ImportPlanIssue[] : [], ...(api?.report ? { report: api.report } : {}) }
}

/**
 * State and calculations of the import screen. onJob: move to a job or back from it (main/index.tsx replaces the route). importId: the job being viewed (/import/:id).
 * urlStep, onStep: the step in the URL (?step=) and writing it to the URL (see "Putting the step in the URL" below).
 * urlDetail, onDetail: whether the step 3 detail panel is open (?detail=1); opening pushes history, closing undoes it (history.back). replace only closes it in the URL.
 */
export const useImportState = ({ onJob, importId, urlStep, onStep, urlDetail = false, onDetail = () => {} }: {
    onJob: (importId: string | null) => void
    importId: string | null
    urlStep: ImportStep
    onStep: (step: ImportStep, replace: boolean) => void
    urlDetail?: boolean
    onDetail?: (open: boolean, replace: boolean) => void
}) => {
    const L = useImportLocale()
    const { GetFirst, GetRows, PostFirst, PostRows } = UseApiManager()
    const submitImport = useImportSubmit()
    const queryClient = useQueryClient()
    const serverPreviewSource = useServerPreviewSource()

    const targets = useQuery({ queryKey: ["imports", "targets"], queryFn: () => GetFirst<ImportTargets>("imports/targets").then(r => r ?? null) })
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
    /**
     * List of existing tables read from the preread effect (a closure from when the file was chosen), so the first split avoids names that already exist.
     * undefined while loading (proceeds as empty if it could not be read).
     */
    const tableList = useMemo(() => tables.isPending ? undefined : tables.data ?? [], [tables.isPending, tables.data])
    const tableListRef = useRef(tableList)
    useEffect(() => { tableListRef.current = tableList }, [tableList])

    const [preview, setPreview] = useState<ImportPreview | null>(null)
    // Global settings (base) and the list rows (multi: pick from a list to import; null for one input). Rows hold per-target overrides, and writes
    // from the settings sections look at both to route them, so they live in one state.
    const [edit, setEdit] = useState<EditState>({ base: null, multi: null })
    const base = edit.base
    const multi = edit.multi
    const setMulti = useCallback((fn: (m: MultiState | null) => MultiState | null) => setEdit(s => ({ ...s, multi: fn(s.multi) })), [])
    /** Rewrites only the global settings (does not touch per-target overrides). */
    const setBase = useCallback((fn: (f: ImportFormState) => ImportFormState) => setEdit(s => s.base ? { ...s, base: fn(s.base) } : s), [])
    // Where settings-section writes are routed: the table that holds the override (the selected target), and whether the format detects CRS per input (decided below and set on every render).
    const owner = useRef<{ tableId: string | null, perInput: boolean }>({ tableId: null, perInput: false })
    /**
     * Settings write. When a target is selected in a list, changed target items go to that target's override and everything else goes global (routeEdit).
     */
    const writeForm = useCallback((fn: (f: ImportFormState) => ImportFormState, user: boolean) => setEdit(s => {
        if (!s.base) { return s }
        const { tableId, perInput } = owner.current
        const table = tableId && s.multi ? s.multi.tables.find(t => t.id === tableId) : undefined
        if (!s.multi || !table) { return { ...s, base: fn(s.base) } }
        // The encoding of a single-input table lives on its row (per-file read settings; decided in step 3. FoldSingleInputReads does not move it).
        const row = SingleTableRowOf(s.multi, table.id)
        const own = editingOf(s.base, table.override, perInput)
        const cur = row?.reads?.encoding ? { ...own, encoding: row.reads.encoding } : own
        const next = fn(cur)
        if (next === cur) { return s }
        const toRow = !!row && next.encoding !== cur.encoding
        // Do not route the row's encoding to the global form or the table override: layering the row value made it look "changed" when other items were written, and it leaked into the global form.
        const routed = routeEdit(s.base, table.override, toRow || row?.reads?.encoding ? { ...next, encoding: own.encoding } : next, user, perInput)
        const rows = toRow ? s.multi.rows.map(r => r === row ? { ...r, reads: (k => Object.keys(k).length ? k : null)({ ..._.omit(r.reads ?? {}, ["encoding"]), ...next.encoding ? { encoding: next.encoding } : {} }) } : r) : s.multi.rows
        return { base: routed.base, multi: { ...s.multi, rows, tables: s.multi.tables.map(t => t === table ? { ...t, override: routed.override } : t) } }
    }), [])
    /** Writes from re-reads and guesses (go to the global form if the target has no override yet). */
    const setForm = useCallback((fn: (f: ImportFormState) => ImportFormState) => writeForm(fn, false), [writeForm])
    const [snake, setSnake] = useState(true)
    /** "Keep source names" (when column or table names change, the source name is kept as alias / display name; one setting for the whole import, on by default). */
    const [keepLabels, setKeepLabels] = useState(true)
    /** Alias matches switched off on screen (target key + \u0000 + source column; the key for a single-input file is "single"). */
    const [aliasOff, setAliasOff] = useState<string[]>([])
    const [dropError, setDropError] = useState<string | null>(null)
    const [read, setRead] = useState<ReadState | null>(null)
    // Encoding guesses for reads without a decided encoding (per input; CSV writes it into the plan).
    const [detectedEncodings, setDetectedEncodings] = useState<Record<string, string | null>>({})
    const [grid, setGrid] = useState<{ result: PreviewResult, raw: unknown[][], rows: unknown[][] } | null>(null)
    const [upload, setUpload] = useState<number | null>(null)
    // The import last sent from this screen. Watched until it finishes even after leaving the result screen (e.g. going back to settings from the left "Import" during an import);
    // when it finishes the list and the existing tables' columns are re-read (done by useImportJobQuery; without a watcher the column diff stayed as before the import).
    const [lastSubmitted, setLastSubmitted] = useState<string | null>(null)
    const lastJob = useImportJobQuery(lastSubmitted).data
    /** Files already uploaded when chosen, for formats the server reads (FileGDB), and the upload progress. */
    const [staged, setStaged] = useState<ImportUpload | null>(null)
    const [stagedProgress, setStagedProgress] = useState<number | null>(null)
    /** Deletes uploaded files that will not be used for an import (on re-choosing, starting over, or closing the screen; ones used by an import are set to null). */
    const stagedRef = useRef<ImportUpload | null>(null)
    const replaceStaged = (next: ImportUpload | null) => {
        void stagedRef.current?.cancel()
        stagedRef.current = next
        setStaged(next)
        setStagedProgress(next ? 0 : null)
    }
    useEffect(() => () => { void stagedRef.current?.cancel() }, [])
    /**
     * What is uploaded in the background after step 2: for a zip, a zip cut down to the entries the chosen files need; otherwise the whole file.
     * Not used for server-read formats (staged) or URL samples. Removed from the server too when the file changes, on starting over, or on closing the screen.
     */
    const uploadSetRef = useRef<ImportUploadSet | null>(null)
    const [sendProgress, setSendProgress] = useState<ImportUploadSetProgress | null>(null)
    const uploadSetOf = (file: File) => {
        const current = uploadSetRef.current
        if (current?.file === file) { return current }
        const set = new ImportUploadSet(file)
        uploadSetRef.current = set
        current?.close()
        set.subscribe(() => { if (uploadSetRef.current === set) { setSendProgress(set.progress) } })
        return set
    }
    const closeUploadSet = () => {
        uploadSetRef.current?.close()
        uploadSetRef.current = null
        setSendProgress(null)
    }
    useEffect(() => () => { uploadSetRef.current?.close() }, [])
    useEffect(() => {
        if (!staged) { return }
        const off = staged.subscribe(setStagedProgress)
        // When the upload finishes, clear the progress (a failure shows up as a preview failure).
        const clear = () => { if (stagedRef.current === staged || !stagedRef.current) { setStagedProgress(null) } }
        staged.done.then(clear, clear)
        return off
    }, [staged])
    const [submitError, setSubmitError] = useState<SubmitError | null>(null)
    // If the user leaves the screen with back / forward while sending, do not move to the job after it finishes (do not rewrite the URL they went to).
    const alive = useRef(true)
    useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
    }, [])
    const setImportId = (id: string | null) => { if (alive.current) { onJob(id) } }
    /** Moves to the result screen of a sent import and watches until it finishes (raster and reference data; table imports do the same inside submit). */
    const submitted = (id: string) => { setLastSubmitted(id); setImportId(id) }
    /** When registering the schedule failed (the import still proceeds). */
    const [scheduleError, setScheduleError] = useState<string | null>(null)
    /** Raster import (when the chosen file is a raster). */
    const [raster, setRaster] = useState<{ file: File, detection: Extract<RasterDetection, { kind: "raster" }> } | null>(null)
    const [rasterForm, setRasterForm] = useState<RasterForm | null>(null)
    /**
     * The entry that is open (open data, URL, saved scenario; scenario_entry.tsx). Kept after opening a URL sample (so the user can go back after step 3).
     * "Fix settings" after an automatic open-data import (no file) returns to this entry too.
     */
    const [entryPage, setEntryPage] = useState<ImportEntry | null>(null)
    const [entryForm, setEntryForm] = useState<EntryForm>(INITIAL_ENTRY_FORM)
    // Choice for fetching open data. Kept while the job screen is shown, and reopened when the user returns with "Fix settings".
    const [referenceForm, setReferenceForm] = useState<ReferenceForm>(INITIAL_REFERENCE_FORM)
    /** Series merge rules. ref is for reading from inside the preread split (separateByPreread). */
    const [seriesRules, setSeriesRulesState] = useState<LoadedSeriesRules | null>(null)
    const seriesRulesRef = useRef<LoadedSeriesRules | null>(null)
    // Whether "Remove" was pressed in step 2 (the scenario's rules were removed). Only then does "save as scenario" on the completion step overwrite by removing the rules.
    const [seriesRulesRemoved, setSeriesRulesRemoved] = useState(false)
    const setSeriesRules = (v: LoadedSeriesRules | null, removed = false) => { seriesRulesRef.current = v; setSeriesRulesState(v); setSeriesRulesRemoved(removed) }
    /** The chosen URL (while previewing a sample). */
    const [picked, setPicked] = useState<{ source: UrlSourceInput, truncated: boolean } | null>(null)
    const urlSource = picked?.source ?? null
    /** Rasters inside a region pack reader's zip (a DEM in a Kiban Chizu Joho basic-items zip; can be imported separately as a raster). */
    const [readerRaster, setReaderRaster] = useState<Extract<RasterDetection, { kind: "raster" }> | null>(null)
    const updateRasterForm = useCallback((fn: (f: RasterForm) => RasterForm) => setRasterForm(f => f && fn(f)), [])
    /**
     * Results of importing from a list (step 5; a re-import replaces that table's entry) and whether step 5 is shown (results stay when returning to step 4).
     */
    const [results, setResults] = useState<BatchResult[] | null>(null)
    /** Series rules at the time the result was sent (kept for the whole scenario saved from the completion step). */
    const [resultRules, setResultRules] = useState<ImportSeriesRules | null>(null)
    const [resultsOpen, setResultsOpen] = useState(false)
    const batch = resultsOpen ? results : null
    /**
     * Tables not imported when returning from step 5 to step 4 (null: not returned, so import all). Default: succeeded and running ones
     * (so only failed ones are selected). It holds the excluded ones, so tables added or split after returning are selected.
     */
    const [retrySkip, setRetrySkip] = useState<string[] | null>(null)
    /** Imports of a single-input file sent without confirming the CRS (shown on the step 5 job screen). */
    const [singleUnconfirmed, setSingleUnconfirmed] = useState<{ importId: string, srid: number | null } | null>(null)
    /** Saved scenario applied to an import of a single-input file (the overwrite default of "save as scenario" on the job screen). */
    const [singleUsedScenario, setSingleUsedScenario] = useState<{ importId: string, uid: string } | null>(null)
    /** Clears the results (the file was re-chosen, or another file is imported). */
    const clearResults = () => {
        setResults(null)
        setResultsOpen(false)
        setRetrySkip(null)
    }
    /** Waiting for a schema-creating import to finish. */
    const [waitingSchema, setWaitingSchema] = useState(false)
    /** The preview whose map dialog is open (closed when the file changes). */
    const [mapFor, setMapFor] = useState<ImportPreview | null>(null)
    /** Overlays other files on the step 3 map (read in the background only when pressed; same reading as the map dialog). */
    const [fixOthers, setFixOthers] = useState(false)
    /**
     * Things decided in step 3 that do not remain in the current state: files applied in bulk (the "(bulk)" of the list), files whose geometry columns
     * will be built in step 4, and files whose CRS became ambiguous after choosing geometry columns in step 3 (sridAfter: counted in "remaining").
     * Not used once the file changes.
     */
    const [fixMarks, setFixMarks] = useState<{ file: File, bulk: Record<string, FileNeed[]>, position: string[], sridAfter?: string[] } | null>(null)
    /** What is selected in the left tree of step 4 (a table or a file; null is nothing selected, so the right side shows guidance) and the table detail tab. */
    const [detailSel, setDetailSel] = useState<{ kind: "table" | "file", id: string } | null>(null)
    const [detailTab, setDetailTab] = useState<DetailTab>("basic")
    /** The issue to jump to and flash in the detail panel (pressed from the target box or the bottom banner = FocusIssue; n is for pressing the same issue again). */
    const [detailFocus, setDetailFocus] = useState<{ issue: TableIssue, n: number } | null>(null)
    /**
     * Geometry when the map dialog was opened (restored if closed without confirming): the global geometry and the selected target's override geometry.
     * The dialog changes only the CRS, so other things (detections and re-reads finished while it was open) are not restored.
     */
    const [mapStart, setMapStart] = useState<{ preview: ImportPreview, geometry: ImportFormState["geometry"], owner: string | null, override: MultiOverride | null } | null>(null)
    /**
     * The SRID of the global (base) geometry is a guess among ambiguous candidates. For formats that do not detect CRS per input (a zip of xy CSVs, etc.),
     * every target whose geometry was not changed uses the global guess, so targets that are not shown also cannot be imported until it is confirmed (warning).
     */
    const [ambiguousBase, setAmbiguousBase] = useState<string | null>(null)
    /** Schema and table name before importing as reference data (restored on cancel). */
    const [beforeReference, setBeforeReference] = useState<Pick<ImportFormState, "schema" | "create_schema" | "table"> | null>(null)
    /**
     * Settings before a saved scenario was applied (restored on cancel). In a list (zip) it is applied per destination, so it is kept per target key
     * (owner's tableId; "single" for a single-input file). With only one, cancelling one destination wrote another destination's settings back.
     */
    const [beforeUserScenario, setBeforeUserScenario] = useState<Record<string, ImportFormState>>({})
    /**
     * Scenario chosen in step 1 or at the entry (applied once the step 3 settings and preview are ready). If title is set, tell the user when it did not match (set for scenarios chosen at the entry).
     * before: when applying a whole scenario from the step 3 candidates, the state before redoing the split (otherwise the state just before applying).
     */
    const [pendingScenario, setPendingScenario] = useState<({ pack: string } | { uid: string, before?: WholeBefore }) & { title?: string } | null>(null)
    /**
     * The opened AI import draft. state: pending = apply once step 3 is ready / applied = applied (open data goes into the entry) /
     * missed = no target to apply to / cancelled = dropped. before: state before applying (restored on cancel; the settings for a single-input file, the target row for a list).
     * tableId: the list target applied to (null for a single-input file or open data). executed: whether the executed marker was set (including ones set when it was opened).
     */
    const [aiDraft, setAiDraftState] = useState<ImportAiDraft | null>(null)
    const aiDraftRef = useRef<ImportAiDraft | null>(null)
    const setAiDraft = (v: ImportAiDraft | null | ((d: ImportAiDraft | null) => ImportAiDraft | null)) => {
        const next = typeof v === "function" ? v(aiDraftRef.current) : v
        aiDraftRef.current = next
        setAiDraftState(next)
    }
    const markAiDraftExecuted = useMarkAiDraftExecuted()
    /** The scenario chosen at the entry did not match the file passed (its name; shown in step 3). */
    const [scenarioMissed, setScenarioMissed] = useState<string | null>(null)
    /**
     * The whole scenario applied: its name, number of tables applied, tables that did not match (left as automatically detected), and the state restored by "Cancel".
     * Cleared when the file is re-chosen.
     */
    const [wholeScenario, setWholeScenario] = useState<{ uid: string, title: string, applied: number, missed: string[], before: WholeBefore } | null>(null)
    /** Confirmation of a pack scenario's license (for classes in LICENSE_CONFIRM_CLASSES the import cannot be sent until the box is checked). */
    const [licenseConfirmed, setLicenseConfirmed] = useState(false)
    /** Registered schedule (plan and interval; so a resend does not register the same one twice). */
    const scheduled = useRef(new Set<string>())
    /** Scenario kept for the schedule (plan -> uid; so a resend after a registration failure does not create the same scenario again). */
    const scheduleScenarios = useRef(new Map<string, string>())
    /**
     * Map features of the list's inputs (key of read settings and geometry construction -> features; null if the position is undetermined or could not be read).
     * The map dialog overlays other files in gray. failed means could not be read. Holds the shown input's features and ones read one at a time in the background while the dialog is open.
     */
    /**
     * Address precision: for each geocode table, the number of sample addresses (from all files of the table), how many matched down to the municipality and how many were not found.
     * sig is the key the sample was built with (geocoder, address column, read settings; recount if it changes). accepted holds the tables where "this is fine" was pressed (no yellow shown).
     */
    const [geocodeCoarse, setGeocodeCoarse] = useState<Map<string, { sig: string, n: number, m: number }>>(new Map())
    const [geocodeAccepted, setGeocodeAccepted] = useState<string[]>([])
    /** Geocoder and address column of the target plan's geocode (compared with the head of geocodeCoarse's sig; null if not geocode). */
    const geocodeSigOf = (g: MultiGroup) => {
        const geometry = g.plan.kind === "table" ? g.plan.geometry as { type: string, geocoder?: string, sources?: string[] } | undefined : undefined
        return geometry?.type === "geocode" ? JSON.stringify([geometry.geocoder, geometry.sources]) : null
    }
    const acceptGeocode = (tableId: string) => setGeocodeAccepted(a => a.includes(tableId) ? a : [...a, tableId])
    const [overlayCache, setOverlayCache] = useState<{ preview: ImportPreview, map: Map<string, PreviewFeatures | null | "failed"> } | null>(null)

    // Delete the DuckDB file when the screen closes or the file changes.
    useEffect(() => () => { void preview?.close() }, [preview])

    /**
     * url: a URL sample (the server fetches from the URL, so the upload limit is not checked). rules: series merge rules (from the scenario chosen at the entry; otherwise automatic detection).
     * Returns true if opened as a table (false for too large, unreadable, or raster).
     */
    const choose = async (file: File, url: UrlPicked | null = null, rules: LoadedSeriesRules | null = null): Promise<boolean> => {
        // The screen uploads with a resumable upload (tus), so use its limit (import.upload.max_bytes).
        const max = targets.data?.upload_max_bytes
        if (!url && max && file.size > max) {
            setDropError(L.drop.too_large.replace("{size}", FormatBytes(max)))
            return false
        }
        setDropError(null)
        const detected = await DetectRaster(file)
        if (detected.kind === "needs_zip") {
            setDropError(L.errors.needs_zip)
            return false
        }
        setSubmitError(null)
        setPicked(url && { source: url.source, truncated: url.truncated })
        setPendingScenario(null)
        setScenarioMissed(null)
        setWholeScenario(null)
        if (detected.kind === "raster") {
            startRaster(file, detected)
            return false
        }
        setSeriesRules(rules)
        setRaster(null)
        const format = await sniffFormat(file)
        setReaderRaster(TableReaders().some(r => r.id === format) ? await DetectReaderRaster(file) : null)
        // Wait if the target list (default schema) has not arrived yet (opening the screen and dropping a file at once left the schema empty and gave "cannot be used as a name").
        const targetsData = targets.data ?? (await targets.refetch()).data
        setEdit({ base: initialForm(file, format, targetsData), multi: null })
        setDetectedEncodings({})
        setAliasOff([])
        setAmbiguousBase(null)
        setBeforeReference(null)
        scheduled.current.clear()
        scheduleScenarios.current.clear()
        setRead(null)
        setGrid(null)
        setSubmitError(null)
        clearResults()
        // Formats the browser cannot read are uploaded now and read by the server (same for URL samples; an import fetches from the URL again, so the upload is deleted later).
        const server = IsServerPreviewFormat(format) ? new ImportUpload(file) : null
        replaceStaged(server)
        closeUploadSet()
        setPrereadFormat(format)
        setFileSelection(null)
        setDetailSel(null)
        // URL samples have no steps (entry), so start from step 3.
        setStepState(url ? { step: "dest", reached: "dest" } : { step: "drop", reached: "drop" })
        setPreview(new ImportPreview(file, server && serverPreviewSource(server)))
        return true
    }
    /**
     * A file or URL sample passed from the entry. If a scenario was chosen, its series rules are used for the step 2 split, and the scenario is applied once the step 3 settings
     * and preview are ready (step 3 is told if it did not match). A file enters the step flow (from step 1), so the entry closes. A URL keeps the entry open (step 3 only).
     */
    const chooseFromEntry = async (file: File, url: UrlPicked | null, scenario: EntryScenario | null) => {
        const title = scenario ? "pack" in scenario ? PackText(L, scenario.pack.title) : scenario.user.title : ""
        const rules = scenario ? ("pack" in scenario ? scenario.pack.seriesRules : scenario.user.series_rules) ?? null : null
        if (!url) { setEntryPage(null) }
        const opened = await choose(file, url, rules && { rules, name: title })
        if (opened && scenario) { setPendingScenario("pack" in scenario ? { pack: scenario.pack.id, title } : { uid: scenario.user.uid, title }) }
    }
    /**
     * Loads or removes series merge rules (step 2 "Load series merge rules"; this import only). Redoes the step 2 default selection and the first split
     * with the rules (back to one table named after the file first; table names and destinations changed in step 3 are reset).
     */
    const loadSeriesRules = (rules: LoadedSeriesRules | null) => {
        setSeriesRules(rules, !rules && (seriesRulesRef.current !== null || seriesRulesRemoved))
        const pre = prereadRef.current
        if (!preview || !prereadFormat || pre?.file !== preview.file || !pre.snapshot.finished) { return }
        const file = preview.file
        setFileSelection({ file, inputs: DefaultFileSelection(pre.snapshot, prereadFormat, rules?.rules ?? null) })
        setEdit(s => {
            if (!s.multi) { return s }
            const reset = { ...s, multi: withSelection(UngroupMultiTables(s.multi, file.name), file), separated: undefined }
            return separateByPreread(reset, pre.snapshot, file.name, tableListRef.current, translationOf(file), rules?.rules ?? null)
        })
    }
    /** Switches to a raster import (a raster file, or a raster in a region pack reader's zip). */
    const startRaster = (file: File, detection: Extract<RasterDetection, { kind: "raster" }>) => {
        replaceStaged(null)
        setPreview(null)
        setEdit({ base: null, multi: null })
        setReaderRaster(null)
        setRaster({ file, detection })
        setRasterForm(InitialRasterForm(file, detection, targets.data))
    }

    // The last result that could be read (the previous result is shown during a re-read). It decides whether this is a list and which input is shown (read settings come from the selected target, so this is needed first).
    const shownResult = read?.result ?? read?.last ?? null

    // ---- Import by picking from a list: a file with several inputs is always a list ----
    const multiInputs = useMemo(() => base ? MultiInputsOf(base.format, shownResult, L) : null, [base, shownResult, L])
    // No list when the format changed so there is one input, when the kind changed (before the list is rebuilt), or when importing as reference data.
    const listMode = !!multi && !!multiInputs && multi.kind === multiInputs.kind && multi.rows.length === multiInputs.inputs.length && !base?.reference
    const entry = base?.entry ?? shownResult?.probe.entry ?? null
    /** The input shown on the map and table (the shown input; in a list, the selected target is the one it goes into). */
    const previewing = multi?.kind === "layers" ? base?.layer ?? shownResult?.probe.layers[0]?.name ?? null : entry
    // Preread (preread.ts): when a file is opened, all files in the zip are read in parallel in a Worker, giving candidates for CRS, shape, count and encoding.
    // Re-read only when the file changes (returning from the result screen and rebuilding the preview does not re-read the same file).
    // The preparation for CRS scoring transforms is done in the background when the import screen opens (once per page).
    useEffect(() => { void WarmSridTransforms() }, [])
    const [preread, setPreread] = useState<{ file: File, snapshot: PrereadSnapshot } | null>(null)
    /** When preread finishes, move from step 1 to the next (do not move if the user is back on step 1 looking at it). */
    /**
     * AI auto-translation, per preread file. ref is for reading from inside preread and the split. Step 1 waits until it arrives (done).
     * Table names go into the split (separateByPreread) and the table name of single-input files; column names are layered on when a new table's plan is built.
     */
    const translationRef = useRef<ImportTranslation | null>(null)
    const [translation, setTranslationState] = useState<ImportTranslation | null>(null)
    const translationOf = (file: File) => translationRef.current?.file === file ? translationRef.current : null
    const leaveDrop = (file: File) => {
        // Wait in step 1 until the AI auto-translation arrives (call it after translate).
        if (!translationOf(file)?.done) { return }
        const next: ImportStep = SkipsFileStep(file) ? "dest" : "files"
        setStepState(st => st.step === "drop" && st.reached === "drop" ? { step: next, reached: next } : st)
    }
    const prereadRef = useRef<{ file: File, snapshot: PrereadSnapshot } | null>(null)
    // For a single file that is not a zip, the format changes how it is read (.txt from csv to tsv), so re-read when the format changes (a zip does not depend on the format).
    const [prereadFormat, setPrereadFormat] = useState<ImportTableFormat | null>(null)
    // Steps (steps.ts): display-only state. reached is the furthest step reached (done and reachable steps can be pressed to go back).
    // Start from step 1 when the file changes. A file opened from a URL (an entry without steps) starts at step 3. The sync with ?step= is in "Putting the step in the URL" below.
    const [stepState, setStepState] = useState<{ step: ImportStep, reached: ImportStep }>({ step: "drop", reached: "drop" })
    /**
     * Files chosen in step 2. When preread finishes the default (DefaultFileSelection) is put in. The list's row checks (multi.rows[].checked) follow this;
     * toggling a check in the step 4 list is copied here too. ref is for applying it when the list is rebuilt (InitialMultiState).
     */
    const [fileSelection, setFileSelectionState] = useState<{ file: File, inputs: string[] } | null>(null)
    const fileSelectionRef = useRef<{ file: File, inputs: string[] } | null>(null)
    const setFileSelection = (v: { file: File, inputs: string[] } | null) => { fileSelectionRef.current = v; setFileSelectionState(v) }
    /** Makes the list's row checks follow the step 2 selection (unchanged if there is no selection or it is for another file). */
    const withSelection = (m: MultiState, file: File): MultiState => {
        const sel = fileSelectionRef.current
        if (!sel || sel.file !== file || m.kind !== "entries") { return m }
        const inputs = new Set(sel.inputs)
        // A list with no selection (e.g. after changing the format in the step 4 read settings) keeps the default (all checked).
        if (!m.rows.some(r => inputs.has(r.input))) { return m }
        return m.rows.every(r => r.checked === inputs.has(r.input)) ? m : { ...m, rows: m.rows.map(r => ({ ...r, checked: inputs.has(r.input) })) }
    }
    const prereadFile = preview?.file ?? null
    const prereadKey = prereadFile && prereadFormat ? (/\.zip$/i.test(prereadFile.name) ? "zip" : prereadFormat) : null
    useEffect(() => {
        if (!preview || !prereadFormat) { return }
        const controller = new AbortController()
        void PrereadFile(preview, prereadFormat, snapshot => {
            prereadRef.current = { file: preview.file, snapshot }
            setPreread(prereadRef.current)
            // Once detection completes, reassign default table names where CRS or geometry type differ (if the list does not exist yet, reassign when it is built).
            if (snapshot.finished) {
                // Step 2's default selection (if this file has none yet), and moving from step 1 to the next (when the existing table list arrives, if it has not yet).
                if (fileSelectionRef.current?.file !== preview.file) { setFileSelection({ file: preview.file, inputs: DefaultFileSelection(snapshot, prereadFormat, seriesRulesRef.current?.rules ?? null) }) }
                // If the list was built before preread (all checked), copy the step 2 selection (explanatory .txt files etc. had stayed as rows to import).
                setEdit(s => separateByPreread(s.multi ? { ...s, multi: withSelection(s.multi, preview.file) } : s, snapshot, preview.file.name, tableListRef.current, translationOf(preview.file), seriesRulesRef.current?.rules ?? null))
                if (tableListRef.current !== undefined) { leaveDrop(preview.file) }
            }
        }, controller.signal)
        return () => controller.abort()
        // Only when the file changes (or its format, if it is not a zip); preview is just the DuckDB access for that file.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [prereadFile, prereadKey])
    // When the existing table list arrives after preread, split here and go to the next step.
    useEffect(() => {
        const pre = prereadRef.current
        if (tableList === undefined || !preview || pre?.file !== preview.file || !pre.snapshot.finished) { return }
        setEdit(s => separateByPreread(s, pre.snapshot, preview.file.name, tableList, translationOf(preview.file), seriesRulesRef.current?.rules ?? null))
        leaveDrop(preview.file)
        // Only when the list arrives (the split happens once even if the list's contents change; see separated).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tableList === undefined])
    const prereadSnapshot = preread && preread.file === prereadFile ? preread.snapshot : null
    // Request the auto-translation: once, after preread finishes and the AI settings (ai in GET /imports/targets) arrive. If there is nothing to translate, AI is off or it fails, translate nothing and
    // mark done (the import is not blocked). When it arrives, reassign the split and single-input table names, and leave step 1.
    /** Requests a names-only bulk translation (for the auto-translation and bulk settings "column names: translate to English (AI)"; the glossary follows the columns of the existing table; translates even if no glossary entry is found). */
    const requestTranslation = async (request: ImportTranslateRequestInput, schema: string | undefined) => {
        const glossary = request.columns.length
            ? await PostFirst<ImportGlossaryResponse>("imports/glossary", { names: request.columns.map(c => c.name).slice(0, ASSIST_COLUMNS_MAX), ...schema ? { schema } : {} })
                .then(r => r?.glossary ?? []).catch(e => { console.warn("IMPORT_AUTO_TRANSLATE_GLOSSARY", e); return [] })
            : []
        return PostFirst<ImportTranslateResponse>("imports/translate", FitImportTranslateRequest({ ...request, ...glossary.length ? { glossary } : {} }))
    }
    const prereadFinished = !!prereadSnapshot?.finished
    useEffect(() => {
        if (!preview || !prereadFinished || targets.isPending || translationRef.current?.file === preview.file) { return }
        const file = preview.file
        const snapshot = prereadRef.current?.file === file ? prereadRef.current.snapshot : null
        if (!snapshot) { return }
        const finish = (tables: Map<string, string>, columns: Map<string, string>) => {
            if (prereadRef.current?.file !== file) { return }
            const t: ImportTranslation = { file, done: true, tables, columns }
            translationRef.current = t
            setTranslationState(t)
            setEdit(s => {
                const next = separateByPreread(s, snapshot, file.name, tableListRef.current, t, seriesRulesRef.current?.rules ?? null)
                // Table name of a single-input file (if it is still the one derived from the file name).
                const name = tables.get(FileStem(file.name))
                return name && next.base && next.base.table === InitialTableName(file.name) ? { ...next, base: { ...next.base, table: name } } : next
            })
            if (tableListRef.current !== undefined) { leaveDrop(file) }
        }
        const ai = targets.data?.ai
        const auto = ai?.enabled && !urlSource ? ai.auto_translate : null
        const request = auto ? TranslateRequestOf(snapshot, file.name, {
            tables: auto.table_names, columns: auto.column_names, format: edit.base?.format ?? "", mergeSrid: !!edit.base?.geometry.to4326,
        }) : null
        if (!request || request.tables.length + request.columns.length === 0) { finish(new Map(), new Map()); return }
        translationRef.current = { file, done: false, tables: new Map(), columns: new Map() }
        setTranslationState(translationRef.current)
        void requestTranslation(request, edit.base?.schema).then(res => {
            finish(new Map(Object.entries(res?.tables ?? {})), new Map(Object.entries(res?.columns ?? {})))
        }).catch(e => {
            console.warn("IMPORT_AUTO_TRANSLATE", e)
            finish(new Map(), new Map())
        })
        // Only when the file's preread finishes and when the AI settings arrive (edit just reads the format and schema at request time).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [preview?.file, prereadFinished, targets.isPending])
    /** What preread found for an input (only when it has finished). */
    const prereadFactsOf = (input: string) => prereadFactsOfSnapshot(prereadSnapshot, input)
    // Per-input detection: even for a bulk import, the CRS is detected per input. Only Shapefiles inside a zip (PROBE_ENTRY_FORMATS).
    // It uses the preread results (inputs are not each expanded and opened one by one), and shows the ones that could be read in the list.
    // When all are in, reassign default table names where CRS or geometry type differ.
    const probeEntries = listMode && multi?.kind === "entries" && !!base && PROBE_ENTRY_FORMATS.includes(base.format) ? multiInputs?.inputs ?? null : null
    const probeNamesKey = probeEntries && preview ? probeEntries.map(i => i.name).join("\u0000") : null
    const probes = useMemo(() => probeNamesKey === null ? null : prereadSnapshot ? probesOfPreread(prereadSnapshot, probeNamesKey.split("\u0000")) : EMPTY_PROBES, [prereadSnapshot, probeNamesKey])
    /**
     * The selected target (in a list): the table the shown input goes into. Its key (table id), its files (including unchecked ones) and the table (owner; holds the override).
     */
    const activeRows = useMemo(() => {
        if (!listMode || !multi || !base || !previewing) { return null }
        const shown = multi.rows.find(r => r.input === previewing)
        const table = shown && multi.tables.find(t => t.id === shown.tableId)
        if (!shown || !table) { return null }
        return { key: table.id, rows: multi.rows.filter(r => r.tableId === table.id), owner: table }
    }, [listMode, multi, base, previewing])
    const perInput = !!probes
    useEffect(() => { owner.current = { tableId: activeRows?.owner.id ?? null, perInput } })
    // Lowercase column names / keep source names as display names: in a list these are the selected target's (per table), otherwise the global default.
    const shownSnake = activeRows?.owner.snake ?? snake
    const shownKeepLabels = activeRows?.owner.keepLabels ?? keepLabels
    /** The form shown in settings (the selected target's override layered on, if it has one). */
    const form = useMemo(() => {
        if (!base) { return null }
        const f = editingOf(base, activeRows?.owner.override ?? null, perInput)
        // A single-input table uses that row's encoding (same as writeForm).
        const encoding = activeRows?.rows.length === 1 ? activeRows.rows[0].reads?.encoding : undefined
        return encoding ? { ...f, encoding } : f
    }, [base, activeRows, perInput])

    // ---- Re-reading (when the read settings change) ----
    // Read settings are the selected target's (when moving to another target with different read settings, re-read), with the shown file's own read settings layered on.
    const shownReads = listMode ? multi?.rows.find(r => r.input === previewing)?.reads ?? null : null
    const options = useMemo(() => form && previewOptionsOf(WithInputReads(form, shownReads)), [form, shownReads])
    const readKey = options ? JSON.stringify(options) : ""
    useEffect(() => {
        if (!preview || !options) { return }
        let cancelled = false
        preview.read(options).then(result => {
            if (cancelled) { return }
            setRead({ key: readKey, result })
            // Encoding to put in the plan of a target with no decided encoding (per input; the guess from a read with a decided encoding is not used).
            if (!options.encoding) {
                const input = options.entry ?? options.layer ?? result.probe.entry ?? ""
                // Ordered by when they were read (a re-read input goes last; a target not read yet uses the guess of the last input read).
                setDetectedEncodings(d => {
                    if (d[input] === result.probe.encoding && Object.keys(d).at(-1) === input) { return d }
                    return { ..._.omit(d, input), [input]: result.probe.encoding ?? null }
                })
            }
            // A file with several inputs is always a list: rebuild the list when the inputs change (file, format, read settings).
            // Do not discard it when it becomes one input (e.g. mid format change; listMode decides whether to use the list). Column names are the list's initial value (just lowercased).
            const inputs = MultiInputsOf(options.format, result, L)
            if (inputs) {
                const names = inputs.inputs.map(i => i.name).join("\u0000")
                setMulti(m => m && m.kind === inputs.kind && m.rows.map(r => r.input).join("\u0000") === names ? m : withSelection(InitialMultiState(inputs.kind, inputs.inputs, options.format, preview.file.name), preview.file))
                // If preread finished first, reassign the default table names of the new list right away.
                const pre = prereadRef.current
                if (pre?.file === preview.file && pre.snapshot.finished) { setEdit(s => separateByPreread(s, pre.snapshot, preview.file.name, tableListRef.current, translationOf(preview.file), seriesRulesRef.current?.rules ?? null)) }
            }
            setForm(f => adopt(f, result, shownSnake, !!inputs && !f.reference))
        }).catch(e => {
            if (cancelled) { return }
            console.warn("IMPORT_PREVIEW", e)
            if (e instanceof PreviewError && e.reason === "invalid_transform") {
                const reason = e.serverReason as keyof typeof L.transform.reasons | null
                const head = reason && L.transform.reasons[reason] ? L.transform.reasons[reason] : L.transform.reasons.invalid
                setRead(r => ({ key: readKey, transformError: e.message && e.message !== e.reason ? L.with_detail.replace("{text}", head).replace("{detail}", e.message) : head, last: r?.result ?? r?.last }))
                return
            }
            const message = e instanceof DuckDBUnsupportedError ? L.errors.engine
                : e instanceof PreviewError && e.reason === "no_shapefile" ? L.errors.no_shapefile
                    : e instanceof PreviewError && e.reason === "no_kml" ? L.errors.no_kml
                        : e instanceof PreviewError && e.reason === "no_gdb" ? L.errors.no_gdb
                            : e instanceof PreviewError && e.reason === "unsupported_format" ? L.errors.unsupported_preview
                                : e instanceof PreviewError && e.reason === "upload_failed" ? `${L.errors.upload_failed} ${e.message}`
                                    // Server preview failure: the API's reason text and details (layer candidates, etc.).
                                    : e instanceof PreviewError && e.reason === "server_failed" ? `${L.errors.preview_failed} ${ImportErrorText(L, e.serverReason)}${e.message !== e.reason ? FormatText(L.paren, { text: e.message }) : ""}`
                                        : `${L.errors.preview_failed} ${e instanceof Error ? e.message : String(e)}`
            setRead(r => ({ key: readKey, error: message, last: r?.result ?? r?.last }))
        })
        return () => { cancelled = true }
        // options has the same contents as readKey (compared by readKey). snake does not trigger a re-read.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [preview, readKey])
    const reading = !!preview && read?.key !== readKey
    const result = read?.key === readKey ? read.result ?? null : null


    // ---- Grid (values with column normalization applied; the column settings' samples are the values before applying) ----
    const normalizeKey = JSON.stringify(form?.columns.filter(c => c.normalize.length).map(c => [c.source, c.normalize]) ?? [])
    // Format specs depend on the type and time zone of the values read, so compare them together.
    // Do not apply formats to columns the import reads as date / time types (e.g. xlsx date cells; same as read.ts).
    const keepsDateType = (source: string) => !!form && SourceKeepsDateTimeType(form.format, result?.columns.find(c => c.name === source)?.duckType ?? "VARCHAR")
    const dateFormatKey = JSON.stringify(form?.columns.filter(c => c.date_format && !keepsDateType(c.source)).map(c => [c.source, c.type, c.timezone ?? null, c.date_format]) ?? [])
    useEffect(() => {
        if (!preview || !result) { return }
        let cancelled = false
        const { normalize, dateFormats } = gridFormatsOf(normalizeKey, dateFormatKey, result)
        Promise.all([preview.gridRows(), normalize.size || dateFormats.size ? preview.gridRows(undefined, normalize, dateFormats) : null])
            .then(([raw, normalized]) => { if (!cancelled) { setGrid({ result, raw, rows: normalized ?? raw }) } })
            .catch(e => console.warn("IMPORT_GRID", e))
        return () => { cancelled = true }
    }, [preview, result, normalizeKey, dateFormatKey])
    const gridRows = useMemo(() => grid && grid.result === shownResult ? grid.rows : [], [grid, shownResult])
    const rawRows = useMemo(() => grid && grid.result === shownResult ? grid.raw : [], [grid, shownResult])
    // The column header type is the type to import (set in the column settings, or guessed).
    const columnTypes = useMemo(() => new Map(form?.columns.map(c => [c.source, c.type]) ?? []), [form?.columns])
    const gridColumns = useMemo<QueryColumn[]>(() => (shownResult?.columns ?? []).map(c => {
        const type = columnTypes.get(c.name) ?? c.inferred
        return { name: c.name, type: c.geometry ? c.duckType : `${type} (${c.duckType})`, type_oid: 0, kind: gridKind(type) }
    }), [shownResult, columnTypes])
    // When the header was built from two or more rows, the table also uses the multi-level header.
    const gridHeaderParts = useMemo(() => shownResult?.headerParts ? shownResult.columns.map(c => shownResult.headerParts?.get(c.name) ?? null) : undefined, [shownResult])
    const sample = useMemo(() => {
        const m = new Map<string, unknown>()
        gridColumns.forEach((c, i) => m.set(c.name, rawRows.find(r => r[i] !== null && r[i] !== "")?.[i] ?? null))
        return m
    }, [gridColumns, rawRows])
    /** Sample values per column (grid rows; used to try candidates in the date format dialog). */
    const samplesOf = useCallback((source: string): (string | null)[] => {
        const i = gridColumns.findIndex(c => c.name === source)
        return i < 0 ? [] : rawRows.map(r => r[i] === null || r[i] === undefined ? null : String(r[i]))
    }, [gridColumns, rawRows])

    // ---- Guess, map and SRID candidates (use_geometry_assist.ts) ----
    const fileSrid = FileSridOf(shownResult, form?.layer ?? null)
    const geometry = form ? PreviewGeometryOf(form, fileSrid.srid) : { type: "none" as const }
    // The map dialog is open (while it is open, candidates are shown even for an SRID found from the file).
    const mapOpen = !!preview && mapFor === preview
    // Extent of other files of the same import (whose CRS is known): SRID candidates are ordered and marked by whether they are near it.
    const nearby = useMemo(() => probes
        ? [...probes.entries()].flatMap(([input, p]) => input !== previewing && p.bbox ? [p.bbox] : [])
        : [], [probes, previewing])
    const assist = useGeometryAssist({
        preview,
        result,
        readKey,
        fileCandidates: mapOpen,
        geometry: form?.geometry ?? null,
        setGeometry: fn => setForm(f => ({ ...f, geometry: fn(f.geometry) })),
        fileSrid: fileSrid.srid,
        // Same basis as preread (file name, name inside the zip, .prj; hints in preread.ts). Leaving out the name inside the zip misjudged the plane rectangular zone of some files.
        hintTexts: [preview?.file.name, listMode ? previewing : null, shownResult?.probe.prjText],
        nearby,
        autoGuess: true,
        // Whether the converted point falls in the address's municipality (only when the reference data can be read).
        locate: CanLocate(targets.data?.references[LocateReference() ?? ""])
            ? points => PostRows<ImportLocatedMunicipality | null>("imports/locate", { points })
            : undefined,
        // Settings to read string columns as numbers or dates (a guess; each re-read, only for columns whose type and normalization are not decided yet).
        onInspected: ({ values }) => {
            if (!values.size) { return }
            setForm(f => {
                const columns = ApplyValueGuesses(f.columns, values)
                return columns === f.columns ? f : { ...f, columns }
            })
        },
    })
    const { needsSrid, confirmNeeded, ghosts } = assist


    const presets = useMemo(() => DetectColumnPresets(form?.columns.map(c => c.source) ?? []).map(r => r.preset), [form?.columns])
    // For a reference data file (a region pack scenario's detect; for jp, N03 / KEN_ALL), show "import as reference data".
    // Not for URL imports (a reference data scenario takes a file or fetches automatically).
    const referenceFile = form && !urlSource ? DetectReferenceFile(form.format, shownResult, sample) : null
    // Saved scenarios that match the shown file (URLs too). Not shown while one is applied, when importing as a pack scenario,
    // or when a transform SQL was written (the columns are the SQL's output).
    const userScenarios = useUserScenarios()
    const userScenarioMatches = useMemo(() => form && shownResult && !form.reference && !form.userScenario && !form.transform.trim()
        ? MatchingUserScenarios(userScenarios.data, form.format, shownResult.columns.filter(c => !c.geometry).map(c => c.name))
        : [], [form, shownResult, userScenarios.data])
    // Scenarios matched per input by preread (the step 1 suggestion and the marks on step 2 rows; after preread finishes).
    const prereadScenarios = useMemo(() => prereadSnapshot?.finished ? PrereadScenarioCandidates(prereadSnapshot, userScenarios.data) : new Map<string, PrereadScenarios>(),
        [prereadSnapshot, userScenarios.data])
    /**
     * Material for how a table's inputs are applied in a whole scenario (the same when keeping from the completion step and when applying). rules: the series rules used for the split.
     * Columns only for inputs known from preread (an input whose read settings are undecided, so its column names may be garbled, counts as unknown).
     */
    const tableFactsOf = (format: string, inputs: readonly string[], rules: ImportSeriesRules | null) => ScenarioTableFactsOf(format, inputs.map(i => {
        const f = prereadFactsOfSnapshot(prereadSnapshot, i)
        return { rule: multi?.kind === "entries" ? SeriesRuleOf(rules, i) : null, columns: f && !(f.encoding && !f.encoding.confident) ? f.columns.map(c => c.name) : null }
    }))
    /**
     * Whole scenarios shown as step 3 candidates: those with at least one table whose read settings match when the checked files are split again with that scenario's series rules,
     * and the number of matching tables. Only for a zip list, after preread finishes, when no whole scenario is applied.
     */
    const wholeCandidates = useMemo(() => {
        if (!listMode || multi?.kind !== "entries" || !prereadSnapshot?.finished || !base || base.reference || wholeScenario) { return [] }
        const names = multi.rows.filter(r => r.checked).map(r => r.input)
        const files = seriesFilesOfPreread(prereadSnapshot, names, base.format)
        return (userScenarios.data ?? []).flatMap(r => {
            if (!r.tables) { return [] }
            const { groups } = GroupImportSeries(files, { rules: r.series_rules, mergeSrid: !!base.geometry.to4326 })
            const hits = groups.filter(g => WholeScenarioTableOf(r.tables!, tableFactsOf(base.format, g.files, r.series_rules)) !== null).length
            return hits ? [{ scenario: r, hits }] : []
        })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tableFactsOf is recreated on every render (it depends only on the preread and the kind of multi)
    }, [listMode, multi, prereadSnapshot, base, wholeScenario, userScenarios.data])
    const referenceScenario = form?.reference ? ScenarioOf(form.reference.scenario) : null
    const needsLicenseConfirm = !!referenceScenario && LICENSE_CONFIRM_CLASSES.includes(referenceScenario.licenseClass)

    /** User writes (in a list with a target selected, changing a target item makes it that target's override). */
    const update = (fn: (s: ImportFormState) => ImportFormState) => {
        setSubmitError(null)
        writeForm(fn, true)
    }
    const applyReference = () => {
        if (form) { setBeforeReference({ schema: form.schema, create_schema: form.create_schema, table: form.table }) }
        setLicenseConfirmed(false)
        update(f => {
            const scenario = referenceFile!
            const ref = scenario.provides ? targets.data?.references[scenario.provides.reference] : undefined
            const schema = ref && (targets.data?.schemas ?? []).includes(ref.schema) ? ref.schema : f.schema
            return { ...f, reference: { scenario: scenario.id, replace: false }, schema, create_schema: false, table: ref?.table ?? scenario.plan.defaultTable }
        })
    }
    /** Stops importing as reference data (restores the schema and table name; back to the list if it is a list). */
    const cancelReference = () => {
        update(f => ({ ...f, reference: null, ...beforeReference }))
        setBeforeReference(null)
    }
    /** Imports with a saved scenario (expanded into the settings so it can be edited; editing removes the scenario mark). */
    const userScenarioOwnerKey = () => activeRows?.owner.id ?? "single"
    const applyUserScenario = (scenario: UserScenarioTableRecord) => {
        const key = userScenarioOwnerKey()
        if (form && !form.userScenario) { setBeforeUserScenario(b => ({ ...b, [key]: form })) }
        update(f => ApplyUserScenario(f, scenario))
    }
    /** Stops importing with a saved scenario (restores that target's settings from before applying). */
    const cancelUserScenario = () => {
        const key = userScenarioOwnerKey()
        const before = beforeUserScenario[key]
        update(f => before ?? { ...f, userScenario: null })
        setBeforeUserScenario(b => _.omit(b, [key]))
    }

    // ---- AI import drafts ----
    /**
     * Opens a draft (from /draft/:uid; ImportView calls it once). By source: a URL opens the URL entry and fetches the sample automatically (initial in url.tsx),
     * open data puts the entry in the state where the scenario, range and storage are chosen, and an upload waits for the user to choose the file (the banner shows the file name).
     * When the sample is open and the step 3 settings and preview are ready, the plan is applied (the effect below). The state before applying is restored by "Cancel".
     */
    const startDraft = (draft: AiDraft) => {
        const body = draft.body as Partial<AiDraftImportBody>
        const parsed = ParseImportPlan(body.plan)
        if (!parsed.ok || parsed.plan.kind !== "table") { return }
        const plan = parsed.plan
        again()
        const schedule = body.schedule && typeof body.schedule.pattern === "string" && typeof body.schedule.timezone === "string" ? body.schedule : undefined
        setAiDraft({ draft, plan, ...(schedule ? { schedule } : {}), state: plan.source.type === "scenario" ? "applied" : "pending", before: null, tableId: null, executed: !!draft.executed_at })
        if (plan.source.type === "url") {
            setEntryPage("url")
        } else if (plan.source.type === "scenario") {
            setReferenceForm({
                scenarioId: plan.scenario?.id ?? null, scopes: plan.source.scopes, licenseConfirmed: false,
                target: { schema: plan.target.schema, table: plan.target.table }, name: null, replace: plan.target.if_exists === "replace",
            })
            setEntryForm({ uid: null, source: "auto" })
            setEntryPage("public")
        }
    }
    /**
     * Does not register the draft's schedule (open-data drafts only: the entry has no schedule field, so this is a button on the header row of the screen).
     * The import and the executed marker stay.
     */
    const dropDraftSchedule = () => setAiDraft(d => d && _.omit(d, ["schedule"]))
    /** Closes the draft (the banner's x; applied settings stay). */
    const closeDraft = () => setAiDraft(null)
    /** Drops the draft's settings (restores the state from before applying). */
    const cancelDraft = () => {
        const d = aiDraft
        if (!d?.before) { return }
        const before = d.before
        if ("form" in before) {
            update(() => before.form)
        } else {
            setEdit(s => s.multi ? { ...s, multi: { ...s.multi, tables: s.multi.tables.map(t => t.id === before.table.id ? before.table : t) } } : s)
        }
        setAiDraft({ ...d, state: "cancelled", before: null })
    }
    /** Marks the sent import with the draft (once; tableId is the list target the draft was applied to, null for open data). */
    const markAiDraft = (importId: string, tableId: string | null) => {
        const d = aiDraftRef.current
        if (!d || d.executed || d.state === "cancelled" || d.tableId !== tableId) { return }
        setAiDraft(x => x && { ...x, executed: true, draft: { ...x.draft, executed_at: new Date().toISOString() } })
        void markAiDraftExecuted(d.draft.uid, { import_id: importId })
    }
    /** An automatic open-data fetch was sent (the draft mark, and registering the draft's schedule: the entry has no schedule field, so it registers with the interval shown in the banner). */
    const submittedFromEntry = (id: string, plan?: ImportPlanInput) => {
        const d = aiDraftRef.current
        if (d && d.plan.source.type === "scenario" && !d.executed) {
            markAiDraft(id, null)
            const parsed = plan && d.schedule ? ParseImportPlan(plan) : null
            const sourceTarget = parsed?.ok && parsed.plan.kind === "table" ? ScheduleSourceTargetOf(parsed.plan) : null
            if (d.schedule && parsed?.ok && parsed.plan.kind === "table" && parsed.plan.scenario && sourceTarget) {
                const body = { scenario: { id: parsed.plan.scenario.id }, ...sourceTarget, pattern: d.schedule.pattern, timezone: d.schedule.timezone }
                void PostFirst("imports/schedules", body).then(() => setScheduleError(null), (e: unknown) => {
                    const data = (e as AxiosError<{ reason?: string }>)?.response?.data
                    if (alive.current) { setScheduleError(data?.reason ? ImportErrorText(L, data.reason) : String((e as Error)?.message ?? e)) }
                })
            }
        }
        submitted(id)
    }
    /**
     * Applies a draft plan to one target of a list (a zip etc.; a table with several inputs). The target is the only checked one, otherwise the one whose table name equals the plan's destination.
     * Not applied if no column fits (DraftPlanFits). Returns the target applied to (null if none).
     */
    const applyDraftToList = (plan: ImportTablePlan, schedule: AiDraftImportBody["schedule"]): MultiTable | null => {
        if (!multi || !base) { return null }
        const used = multi.tables.filter(t => multi.rows.some(x => x.checked && x.tableId === t.id))
        const t = used.length === 1 ? used[0] : used.find(x => x.table === plan.target.table)
        if (!t) { return null }
        const perInput = owner.current.perInput
        const inputs = multi.rows.filter(x => x.checked && x.tableId === t.id).map(x => x.input)
        const cur = editingOf(base, t.override, perInput)
        const facts = prereadFactsOfSnapshot(prereadSnapshot, inputs[0])
        const own = facts ? { ...cur, columns: InitialColumns(facts.columns.map(c => ({ name: c.name, geometry: isGeometryFact(c.type) })), base.format, t.snake ?? snake, cur.geometry.column, true) } : cur
        if (!DraftPlanFits(own, plan)) { return null }
        const routed = routeEdit(base, t.override, ApplyDraftPlan(own, plan, schedule), true, perInput).override
        // The destination (name and schema of a new table) goes on the target row. Append / replace into an existing table is chosen in the list (the row picks existing tables differently).
        // The schedule is a global setting.
        const named = t.dest === "new" ? { table: plan.target.table, schema: plan.target.schema === base.schema ? null : plan.target.schema } : {}
        setEdit(s => s.multi && s.base ? {
            base: schedule ? { ...s.base, schedule: { ...s.base.schedule, enabled: true, pattern: schedule.pattern, timezone: schedule.timezone } } : s.base,
            multi: { ...s.multi, tables: s.multi.tables.map(x => x.id === t.id ? { ...x, ...named, override: routed } : x) },
        } : s)
        return t
    }

    // ---- Whole scenario ----
    /** The current state (to restore from before applying a whole scenario). */
    const wholeBeforeNow = (): WholeBefore => ({ edit, rules: seriesRules, rulesRemoved: seriesRulesRemoved, fileSelection })
    /**
     * Applies a whole scenario to each table of the current split (rule -> match -> otherwise left as automatically detected; WholeScenarioTableOf).
     * For a list, each table's read settings are expanded into its override (a table not shown uses the preread columns; the settings of the same source column survive a re-read = adopt).
     * Table names stay as split (the rule's default table name is not used). Returns false if no table matched.
     */
    const applyWholeScenario = (r: UserScenarioRecord, before: WholeBefore): boolean => {
        if (!r.tables || !base) { return false }
        const tables = r.tables
        const refOf = (t: ScenarioTableDef): UserScenarioRef => ({ uid: r.uid, version: r.version, title: r.title, plan: t.plan, whole: true })
        if (!multi) {
            // Single-input file: match by column names (series rules apply to names inside a zip).
            if (!form || !shownResult) { return false }
            const i = WholeScenarioTableOf(tables, { rule: null, format: form.format, columns: shownResult.columns.map(c => c.name) })
            if (i === null) { return false }
            setBeforeUserScenario(b => ({ ...b, single: form }))
            update(f => ({ ...ApplyUserScenario(f, refOf(tables[i])), table: f.table }))
            setWholeScenario({ uid: r.uid, title: r.title, applied: 1, missed: [], before })
            return true
        }
        const overrides = new Map<string, MultiOverride | null>()
        const befores: Record<string, ImportFormState> = {}
        const missed: string[] = []
        for (const t of multi.tables) {
            const inputs = multi.rows.filter(x => x.checked && x.tableId === t.id).map(x => x.input)
            if (!inputs.length) { continue }
            const i = WholeScenarioTableOf(tables, tableFactsOf(base.format, inputs, r.series_rules))
            if (i === null) { missed.push(t.table); continue }
            const cur = editingOf(base, t.override, perInput)
            // Only read settings that write columns are applied to that table's columns (preread); read settings without columns keep source column names, so the override gets no columns.
            const facts = tables[i].plan.columns ? prereadFactsOfSnapshot(prereadSnapshot, inputs[0]) : null
            const own = facts
                ? { ...cur, columns: InitialColumns(facts.columns.map(c => ({ name: c.name, geometry: isGeometryFact(c.type) })), base.format, t.snake ?? snake, cur.geometry.column, true) }
                : cur
            befores[t.id] = own
            const routed = routeEdit(base, t.override, ApplyUserScenario(own, refOf(tables[i])), true, perInput).override
            // Do not put values equal in content (empty lookup columns, keys, ...) into the override (they are different arrays, so they count as "changed", and the plan would write columns, looking different from a read without columns).
            overrides.set(t.id, routed && _.omitBy(routed, (v, k) => !(k in (t.override ?? {})) && _.isEqual(v, cur[k as keyof MultiOverride])) as MultiOverride)
        }
        if (!overrides.size) { return false }
        setEdit(s => s.multi ? { ...s, multi: { ...s.multi, tables: s.multi.tables.map(t => overrides.has(t.id) ? { ...t, override: overrides.get(t.id)! } : t) } } : s)
        setBeforeUserScenario(b => ({ ...b, ...befores }))
        setWholeScenario({ uid: r.uid, title: r.title, applied: overrides.size, missed, before })
        return true
    }
    /**
     * Applies a whole scenario from the step 3 candidates: redoes the split with the scenario's series rules (same as step 2 "Load series merge rules"; table names, destinations and
     * settings changed in step 3 are reset; the screen asks for confirmation), then applies it to each table once the split is done (pendingScenario).
     */
    const applyWholeLater = (r: UserScenarioRecord) => {
        const before = wholeBeforeNow()
        setScenarioMissed(null)
        // Re-splitting changes table ids, so close the detail panel (same as resetTables, which rebuilds the tables).
        setDetailSel(null)
        loadSeriesRules(r.series_rules ? { rules: r.series_rules, name: r.title } : null)
        setPendingScenario({ uid: r.uid, title: r.title, before })
    }
    /** Drops the whole scenario (restores the split, table names, each table's settings and series rules to before applying). */
    const cancelWholeScenario = () => {
        if (!wholeScenario) { return }
        const { before } = wholeScenario
        setEdit(before.edit)
        setSeriesRules(before.rules, before.rulesRemoved)
        setFileSelection(before.fileSelection)
        setBeforeUserScenario({})
        setWholeScenario(null)
        setDetailSel(null)
    }
    /** Sample values (to see how many code_join keys can join; the grid's original values). */
    const valuesOf = (source: string) => {
        const i = gridColumns.findIndex(c => c.name === source)
        return i < 0 ? [] : rawRows.map(r => r[i]).filter(v => v !== null && v !== undefined && v !== "").map(String)
    }

    // ---- Plan and validation (a file with one input) ----
    // Table with the same name: whether kazamap imported it, and whether it is append (has <name>_live). Used for the overwrite / append choices (the server makes the final decision).
    // External tables (table, partitioned) can be written with DML only (views and materialized views cannot).
    const existingOf = (schema: string, table: string): ExistingTable | null => {
        const t = tables.data?.find(x => x.table_schema === schema && x.table_name === table)
        const live = tables.data?.some(x => x.table_schema === schema && x.table_name === table + IMPORT_LIVE_SUFFIX && x.type === "kazamap" && x.table_type === "mview")
        return t ? { uid: t.uid, imported: t.type === "kazamap", external: IsWritableExternal(t), tableMode: live && t.type === "kazamap" ? "append" : "plain" } : null
    }
    /**
     * When the destination (schema, table) of a single-input file changes, clears the key of an external table. When moving from or to an external table, goes back to append
     * instead of carrying over replace (for external tables replace means update by key plus delete; deleting must be an explicit choice; same as retargetMulti of the list).
     * When moving to an external table, also clears the kazamap table's table_mode and key_columns (external tables are plain only).
     */
    const retarget = (prev: ImportFormState, next: ImportFormState): ImportFormState => {
        if (prev.schema === next.schema && prev.table === next.table && prev.create_schema === next.create_schema) { return next }
        const was = prev.create_schema ? null : existingOf(prev.schema, prev.table)
        const now = next.create_schema ? null : existingOf(next.schema, next.table)
        return {
            ...next,
            conflict_key: null,
            ...(was?.external || now?.external) && next.if_exists === "replace" ? { if_exists: "append" as const } : {},
            ...now?.external ? { table_mode: "plain" as const, key_columns: [] } : {},
        }
    }
    /** Writes that change the destination (a file with one input). */
    const updateTarget = (fn: (s: ImportFormState) => ImportFormState) => update(f => retarget(f, fn(f)))
    const existing = form && !form.create_schema ? existingOf(form.schema, form.table) : null
    const exists = !!existing
    // When re-importing by the file's kz_uid, show the difference from the existing table's columns before sending (as far as the sample rows show; the server decides in the end).
    const diffTarget = form && !form.reference && existing?.imported && form.if_exists !== "error" && UsesSourceUid(form.columns)
        ? tables.data?.find(x => x.table_schema === form.schema && x.table_name === form.table)?.uid ?? null
        : null
    // GET /tables/:uid shares the query with the column differences of step 4 (useExistingColumns) and the external table's keys (useExternalDetail).
    const targetColumns = useExternalDetail(diffTarget)?.columns ?? null
    const columnDiff = useMemo(() => form && diffTarget && targetColumns
        ? UidColumnDiffOf(form, new Map((shownResult?.columns ?? []).map(c => [c.name, c.inferred])), targetColumns)
        : null, [form, diffTarget, targetColumns, shownResult])
    const encoding = form?.encoding ?? shownResult?.probe.encoding ?? null
    // When writing to an existing table (external tables too), the 4326 conversion follows that table's SRID (same as MultiGroups in the list).
    const writesExistingTable = !!form && !form.reference && !!(existing?.imported || existing?.external) && form.if_exists !== "error"
    const writesExternal = writesExistingTable && !!existing?.external
    // Existing tables used for the 4326 conversion of list targets and single-input files (computed once).
    const existingTables = useMemo(() => MultiExistingTables(tables.data, targets.data), [tables.data, targets.data])
    // Columns of the existing table matched by alias (the destination of a single-input file, and list targets that chose an existing table).
    // GET /tables/:uid shares the query with the column differences of step 4.
    const singleAliasUid = !listMode && writesExistingTable ? existing?.uid ?? null : null
    const aliasUids = _.uniq([
        ...singleAliasUid ? [singleAliasUid] : [],
        ...listMode ? (multi?.tables ?? []).flatMap(t => t.dest !== "new" && t.existing ? existingTables.filter(x => x.key === t.existing).map(x => x.uid) : []) : [],
    ])
    const aliasDetails = useExistingColumns(aliasUids)
    const destColumnsOf = useCallback((uid: string) => aliasDetails.get(uid)?.columns ?? null, [aliasDetails])
    const isAliasOff = useCallback((key: string, source: string) => aliasOff.includes(`${key}\u0000${source}`), [aliasOff])
    // Single-input file: only columns whose names are still the default are matched (same naming as renameColumns).
    const singleAliases = useMemo(() => {
        const columns = singleAliasUid ? destColumnsOf(singleAliasUid) : null
        if (!form || !shownResult || !columns || form.reference) { return new Map<string, string>() }
        const defaults = new Map(InitialColumns(shownResult.columns, form.format, snake, form.geometry.column, !!multi).map(c => [c.source, c.name]))
        return ImportAliasMatches(form.columns, src => defaults.get(src), columns, writesExternal, src => isAliasOff("single", src))
    }, [form, shownResult, singleAliasUid, destColumnsOf, snake, multi, writesExternal, isAliasOff])
    // AI auto-translation of this file (once it has arrived). For a single-input file it is applied only when writing to a new table, only with snake, and only to columns whose names are still the default.
    const fileTranslation = preview && translation?.file === preview.file && translation.done ? translation : null
    const translatedOf = useCallback((source: string) => fileTranslation?.columns.get(source), [fileTranslation])
    const singleTranslated = useMemo(() => {
        if (!form || !shownResult || form.reference || writesExistingTable || !snake || !fileTranslation?.columns.size || form.transform.trim()) { return EMPTY_ALIASES }
        const defaults = new Map(InitialColumns(shownResult.columns, form.format, snake, form.geometry.column, !!multi).map(c => [c.source, c.name]))
        return TranslatedColumns(form.columns, src => defaults.get(src), translatedOf, form.geometry.column.trim() || IMPORT_DEFAULT_GEOMETRY_COLUMN)
    }, [form, shownResult, writesExistingTable, snake, fileTranslation, translatedOf, multi])
    // When importing as reference data, a table with the same name is replaced (the server rejects it with not_replaceable unless it came from the same scenario).
    const plan = useMemo(() => {
        if (!form || !preview) { return null }
        const ex = writesExistingTable ? existingTables.find(t => t.schema === form.schema && t.table === form.table) : undefined
        const built = BuildImportPlan({
            ...form, encoding, entry, reference: form.reference && { ...form.reference, replace: exists }, columns: ApplyTranslatedColumns(ApplyImportAliases(form.columns, singleAliases), singleTranslated),
            ...ex ? { geometry: ExistingTo4326(form.geometry, ex) } : {},
        }, preview.file.name, fileSrid.fromType ? null : fileSrid.srid, urlSource, exists, writesExternal, keepLabels, shownResult?.probe.sheets)
        // Flags for values filled in by guess (uploaded files only): an unchosen encoding, an unconfirmed CRS (not ones found from the file),
        // a geometry construction still at the preread guess, and columns whose type is not decided.
        const guess = prereadSnapshot?.inputs.find(i => i.kind === "data" && (!entry || i.input === entry))?.facts?.geometry ?? null
        const guessedColumns = form.reference ? [] : form.columns.filter(c => c.include && c.type === null).map(c => c.source)
        const estimated = urlSource || built.kind !== "table" ? {} : {
            ...!form.encoding && built.encoding ? { encoding: true as const } : {},
            ...ParseSrid(form.geometry.srid) && !form.geometry.sridConfirmed && !(form.geometry.mode === "native" && fileSrid.srid) ? { srid: true as const } : {},
            ...guess && IsGuessApplied(guess, form.geometry) ? { geometry: true as const } : {},
            ...guessedColumns.length ? { columns: guessedColumns } : {},
            // Name given by the AI auto-translation.
            ...!writesExistingTable && !form.reference && (t => !!t && t === form.table)(fileTranslation?.tables.get(FileStem(preview.file.name))) ? { table_name: true as const } : {},
            ...singleTranslated.size ? { names: [...singleTranslated.keys()] } : {},
        }
        return Object.keys(estimated).length ? { ...built, estimated } as typeof built : built
    }, [form, preview, encoding, entry, fileSrid.fromType, fileSrid.srid, exists, urlSource, writesExistingTable, writesExternal, existingTables, keepLabels, singleAliases, singleTranslated, fileTranslation, shownResult?.probe.sheets, prereadSnapshot])
    const validation = useMemo(() => plan ? ValidateImportPlan(plan) : null, [plan])
    const issue = (path: string) => {
        const i = validation?.byPath.get(path) ?? submitError?.issues.find(x => x.path.join(".") === path)
        return i ? ImportIssueReason(L, i) : undefined
    }

    const changeSnake = (v: boolean) => {
        setSnake(v)
        if (shownResult && form) { update(f => ({ ...f, columns: renameColumns(f, shownResult, v, !!multi) })) }
    }

    // ---- Import targets of the list ----
    /**
     * When a list target's existing table is re-chosen (same as retarget): clears the key of an external table, and when moving from or to an external table goes back to append
     * instead of carrying over replace (for external tables replace means update by key plus delete).
     */
    const retargetMulti = (from: Pick<MultiTable, "existing" | "dest">, to: string | null): Pick<MultiTable, "conflictKey"> & Partial<Pick<MultiTable, "dest">> => {
        const external = (key: string | null) => !!key && !!existingTables.find(t => t.key === key)?.external
        return { conflictKey: null, ...from.dest === "replace" && (external(from.existing) || external(to)) ? { dest: "append" as const } : {} }
    }
    /** Schemas that cannot CREATE but have writable external tables (shown in the schema field as "existing tables only"). */
    const externalSchemas = useMemo(() => {
        const creatable = targets.data?.schemas ?? []
        return _.uniq(existingTables.filter(t => t.external && !creatable.includes(t.schema)).map(t => t.schema)).sort()
    }, [existingTables, targets.data])
    // Default keys for writing to a history table (append): keys of that table's previous successful import (same history as re-import in the info tab).
    const appendTargets = useMemo(() => listMode && multi
        ? existingTables.filter(t => t.mode === "append" && multi.tables.some(x => x.dest !== "new" && x.existing === t.key && multi.rows.some(r => r.checked && r.tableId === x.id)))
        : [], [listMode, multi, existingTables])
    const keyDefaults = useKeyDefaults(appendTargets)
    // Key candidates: columns the column-omitting plan imports (the GDAL FID is not imported; same as include of InitialColumns). A target with an override uses the override's column names.
    const keyFormat = base?.format
    const defaultKeyOptions = useMemo(() => shownResult && keyFormat
        ? InitialColumns(shownResult.columns, keyFormat, false, IMPORT_DEFAULT_GEOMETRY_COLUMN).filter(c => c.include).map(c => MultiDefaultColumnName(c.source, shownSnake))
        : [], [shownResult, keyFormat, shownSnake])
    const activeOverride = activeRows?.owner.override ?? null
    const keyOptions = activeOverride?.columns || activeOverride?.lookups
        ? [...(activeOverride.columns ?? base?.columns ?? []).filter(c => c.include).map(c => c.name), ...(activeOverride.lookups ?? []).map(l => l.name)]
        : defaultKeyOptions
    // The list's plan is built from the global settings (base) and per-target overrides (rows).
    const multiGroups = useMemo(() => listMode && base && preview ? MultiGroups({
        state: multi,
        form: base,
        // Encoding for inputs with no decided encoding: not written for formats where the server guesses per input. Otherwise the guess from reading that input on screen,
        // or the preread guess if it was not read yet. Never falls back to another input's guess (an unopened b.csv must not get a.csv's UTF-8).
        autoEncodingOf: input => INPUT_DETECTED_ENCODING_FORMATS.includes(base.format) ? null
            : detectedEncodings[input] ?? prereadFactsOfSnapshot(prereadSnapshot, input)?.encoding?.encoding ?? null,
        filename: preview.file.name,
        snake,
        keepLabels,
        urlSource,
        tables: tables.data,
        existingTables,
        keyDefaults,
        nativeSridOf: input => fileSrid.fromType ? null : shownResult?.probe.layers.find(l => l.name === input)?.srid ?? fileSrid.srid,
        probes,
        previewing,
        sourceUid: !!shownResult?.columns.some(c => IsImportUidSource(c.name)),
        uidOf: input => (f => f ? f.columns.some(c => IsImportUidSource(c.name)) : null)(prereadFactsOfSnapshot(prereadSnapshot, input)),
        destColumnsOf,
        factsOf: input => prereadFactsOfSnapshot(prereadSnapshot, input),
        aliasOff: isAliasOff,
        skip: retrySkip ?? [],
        translatedOf,
    }) : [], [listMode, multi, base, preview, detectedEncodings, snake, keepLabels, urlSource, tables.data, existingTables, keyDefaults, fileSrid.fromType, fileSrid.srid, shownResult, probes, previewing, prereadSnapshot, retrySkip, destColumnsOf, isAliasOff, translatedOf])
    /**
     * Changes the list's rows and tables (overrides live on the table, so they stay when files move.
     * Per-file read settings of a table that has become single-input are moved into the table's read settings).
     */
    const setMultiRows = (fn: (s: MultiState) => MultiState) => {
        setSubmitError(null)
        setEdit(s => {
            if (!s.multi || !s.base) { return s }
            const next = FoldSingleInputReads(fn(s.multi))
            return { ...s, multi: { ...next, seq: Math.max(TableIdSeq(s.multi), TableIdSeq(next)) } }
        })
    }
    /**
     * Targets shown in the list (tables in order; unchecked files are shown under their table too; tables without files are shown). group is the target that is imported
     * (one of dests; null if no file is checked). A file's CRS is decided by its table's geometry (the override if it has one).
     */
    const listGroups = useMemo(() => {
        if (!listMode || !multi || !base) { return [] }
        const groupOf = new Map(multiGroups.map(g => [g.key, g]))
        return multi.tables.map(t => {
            const mode = (t.override?.geometry ?? base.geometry).mode
            return {
                key: t.id,
                owner: t,
                ...MultiTargetOf(t, base.schema),
                dest: t.dest,
                group: groupOf.get(t.id) ?? null,
                rows: multi.rows.filter(r => r.tableId === t.id).map(r => ({ row: r, srid: MultiSridOf(r, { probes, geometry: { mode, srid: base.geometry.srid }, previewing }) })),
            }
        })
    }, [listMode, multi, base, multiGroups, probes, previewing])
    /**
     * Global settings rewrite when switching the shown input to input. For formats that detect CRS per input, the SRID in the geometry settings above is the shown input's
     * (the confirmation for inputs whose CRS cannot be determined), so the next row's SRID is put in (empty for rows with a determined CRS or not entered yet; if empty, choose again from the candidates).
     */
    const shownInputOf = (f: ImportFormState, rows: MultiRow[], input: string): ImportFormState => {
        if (multi?.kind === "layers") { return { ...f, layer: input } }
        const row = probes && probes.has(input) ? rows.find(r => r.input === input) : undefined
        const next = row?.srid ?? ""
        return { ...f, entry: input, geometry: probes ? { ...f.geometry, srid: next, sridConfirmed: !!next && !!row?.sridConfirmed } : f.geometry }
    }
    /**
     * Switches the input shown on the map and table (in a list, this also selects the target it goes into). If the row being left has an undetermined CRS, the SRID in the settings above is copied to the row first.
     * A guess among ambiguous candidates (confirmNeeded) is not copied unless confirmed on the map (the row stays empty, so the warning stays).
     */
    const previewInput = (input: string) => {
        if (!multi || !base || input === previewing) { return }
        setSubmitError(null)
        const probe = multi.kind === "entries" && probes && previewing ? probes.get(previewing) : undefined
        const leaving = probe ? previewing : null
        // For inputs whose CRS was determined from the file, keep only an SRID that was re-picked and confirmed (an unconfirmed re-pick is dropped).
        const unconfirmed = probe?.srid ? true : confirmNeeded
        setEdit(s => {
            if (!s.base || !s.multi) { return s }
            const g = s.base.geometry
            const keep = !unconfirmed || g.sridConfirmed
            const rows = leaving ? s.multi.rows.map(r => r.input === leaving ? { ...r, srid: keep ? g.srid : "", sridConfirmed: keep && g.sridConfirmed } : r) : s.multi.rows
            // If lowercasing differs between tables, make the global columns (shown for targets without an override) follow the target being moved to.
            const snakeOf = (i: string | null) => (t => t?.snake ?? snake)(s.multi!.tables.find(t => t.id === s.multi!.rows.find(r => r.input === i)?.tableId))
            const from = snakeOf(previewing)
            const to = snakeOf(input)
            const shown = shownInputOf(s.base, rows, input)
            return { base: from === to ? shown : { ...shown, columns: relabelColumns(shown.columns, from, to) }, multi: { ...s.multi, rows } }
        })
    }
    /** Selects a target (shows that table's first input; does nothing if the shown input is already in that table or the table has no files). */
    const selectDest = (key: string) => {
        const g = listGroups.find(x => x.key === key)
        if (!g || !g.rows.length || g.rows.some(x => x.row.input === previewing)) { return }
        previewInput((g.rows.find(x => x.row.checked) ?? g.rows[0]).row.input)
    }
    /** Removes the selected target's override (imports with the guess). */
    const resetActive = () => {
        const id = activeRows?.owner.id
        if (id) { patchTable(id, { override: null }) }
    }
    /** Rewrites a table. */
    const patchTable = (id: string, patch: Partial<Omit<MultiTable, "id">>) =>
        setMultiRows(m => ({ ...m, tables: m.tables.map(t => t.id === id ? { ...t, ...patch } : t) }))
    /** Rewrites the selected target's table (checked: check or uncheck all files of that table). */
    const patchActiveTable = (patch: Partial<Pick<MultiTable, "dest" | "table" | "existing" | "conflictKey" | "schema" | "createSchema">> & { checked?: boolean }, merge = false) => {
        if (!activeRows || !base) { return }
        const id = activeRows.key
        const { checked, ...rest } = patch
        const patched = (m: MultiState): MultiState => ({
            ...m,
            // Changing the name or destination clears the "already exists, so _1" marker.
            tables: m.tables.map(t => t.id === id ? { ...t, ...rest, ...rest.table !== undefined || rest.dest !== undefined || rest.existing !== undefined ? { shadows: null } : {} } : t),
            rows: checked === undefined ? m.rows : m.rows.map(r => r.tableId === id ? { ...r, checked } : r),
        })
        // When the name or target is decided (leaving the field or choosing), merge if it became the same target as another table (not while typing).
        setMultiRows(m => merge ? MergeSameTargetTables(patched(m), base.schema, id).state : patched(m))
        // After merging, step 4's tree selects the table merged into.
        const into = merge && multi ? MergeSameTargetTables(patched(multi), base.schema, id).into : null
        if (into && detailSel?.kind === "table" && detailSel.id === id) { setDetailSel({ kind: "table", id: into }) }
        // Copy toggling a whole table on or off to the step 2 selection too (same as checkInput; so the step 3 list and the selection when returning to step 2 do not diverge).
        const sel = fileSelectionRef.current
        if (checked !== undefined && multi?.kind === "entries" && sel && sel.file === preview?.file) {
            const inputs = multi.rows.filter(r => r.tableId === id).map(r => r.input)
            setFileSelection({ ...sel, inputs: checked ? _.uniq([...sel.inputs, ...inputs]) : sel.inputs.filter(i => !inputs.includes(i)) })
        }
    }

    // ---- Table name and write mode of the selected target (the "Table name" and "Write mode" on the right; form for single-input files, rows for a list) ----
    const listOwner = listMode ? activeRows?.owner ?? null : null
    const activeGroup = multiGroups.find(g => g.key === activeRows?.key) ?? null
    // Settings expanded from a saved scenario were edited (the plan built then has no scenario mark; in a list, the selected target's plan).
    const activePlan = listMode ? activeGroup?.plan ?? null : plan
    const userScenarioEdited = !!form?.userScenario && !!activePlan && !(activePlan.kind === "table" && activePlan.user_scenario)
    // Apply the scenario chosen in step 1 once the step 3 settings and preview are ready (only if it also matches in step 3; if column names differ between preread and preview, only candidates are shown).
    // A whole scenario for a list is applied after the preread split is done (applying before leaves it only on the first table).
    const separating = !!multi && multi.kind === "entries" && !!base && !base.reference && PREREAD_FORMATS.includes(base.format) && (!prereadFinished || !edit.separated)
    // Applied during render (not inside an effect; react-hooks/set-state-in-effect). pendingScenario is cleared first, so it runs once
    const applyPendingScenario = () => {
        if (!pendingScenario || !form || !shownResult || stepState.step !== "dest") { return }
        if ("uid" in pendingScenario && !userScenarios.data) { return }
        const whole = "uid" in pendingScenario ? userScenarios.data?.find(r => r.uid === pendingScenario.uid && !IsTableUserScenario(r)) : undefined
        if (whole && separating) { return }
        setPendingScenario(null)
        if (whole && "uid" in pendingScenario) {
            if (!applyWholeScenario(whole, pendingScenario.before ?? wholeBeforeNow()) && pendingScenario.title) { setScenarioMissed(pendingScenario.title) }
        } else if ("uid" in pendingScenario) {
            const found = userScenarioMatches.find(r => r.uid === pendingScenario.uid)
            if (found) { applyUserScenario(found) } else if (pendingScenario.title) { setScenarioMissed(pendingScenario.title) }
        } else if (referenceFile?.id === pendingScenario.pack) {
            if (!form.reference) { applyReference() }
        } else if (pendingScenario.title) {
            setScenarioMissed(pendingScenario.title)
        }
    }
    applyPendingScenario()
    // Apply the AI import draft (startDraft) once the step 3 settings and preview are ready (for a list, after the preread split).
    useEffect(() => {
        const d = aiDraftRef.current
        if (d?.state !== "pending" || !form || !shownResult || stepState.step !== "dest" || separating) { return }
        if (!listMode) {
            // Do not apply to a file where no column fits (another file was passed).
            if (!DraftPlanFits(form, d.plan)) { setAiDraft({ ...d, state: "missed" }); return }
            setAiDraft({ ...d, state: "applied", before: { form }, tableId: null })
            update(f => ApplyDraftPlan(f, d.plan, d.schedule))
            return
        }
        const t = applyDraftToList(d.plan, d.schedule)
        setAiDraft(t ? { ...d, state: "applied", before: { table: t }, tableId: t.id } : { ...d, state: "missed" })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the apply functions are recreated on every render, so run only when the draft and its inputs are ready
    }, [aiDraft?.state, form, shownResult, stepState.step, separating, listMode])
    /**
     * Write destination of the selected target. schemaChoice: the value of the schema field (NEW_SCHEMA for a new schema of a single-input file, the row's schema for a list; null is the global default).
     * newSchema: goes into a schema to be created.
     * existing: the table with the same name (none if it goes into a new schema). ifExists: what to do when a same-name table exists (for a list, from the row's write mode).
     */
    const target = useMemo(() => {
        if (!form || !base) { return null }
        if (!listOwner) {
            const ex = form.create_schema ? null : existingOf(form.schema, form.table)
            return { schema: form.schema, schemaChoice: form.create_schema ? NEW_SCHEMA : form.schema, newSchema: form.create_schema, table: form.table, existing: ex, ifExists: form.if_exists as ImportIfExists | null }
        }
        const t = MultiTargetOf(listOwner, base.schema)
        const table = listOwner.dest === "new" ? listOwner.table : t.table
        const newSchema = MultiTableCreatesSchema(listOwner, base.create_schema)
        const ex = newSchema ? null : existingOf(t.schema, table.trim())
        // "Do not import" in a list means all files of that target are unchecked. A checked new table has no choice yet (null).
        const skipped = !!activeRows && activeRows.rows.every(r => !r.checked)
        const ifExists: ImportIfExists | null = skipped ? "error" : listOwner.dest === "new" ? null : listOwner.dest
        return { schema: t.schema, schemaChoice: listOwner.dest === "new" ? listOwner.schema : t.schema, newSchema, table, existing: ex, ifExists }
        // existingOf only looks at tables.data.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [form, base, listOwner, activeRows, tables.data])
    /**
     * Changes the table name (and schema). schema: the row's schema in a list (null is the global default; undefined leaves it). For a single-input file it is the form's schema.
     * createSchema: in a list, whether schema is a schema to be created (only looked at when schema is passed).
     * In a list with append / replace chosen, if the new name is also a kazamap-imported table, the write mode stays (same as if_exists of a single-input file).
     */
    const setTargetTable = (table: string, schema?: string | null, createSchema = false) => {
        setSubmitError(null)
        if (!listOwner || !base) {
            // The key of an external table is per table, so clear it when the table changes (retarget).
            updateTarget(f => ({ ...f, table, ...(schema ? { schema, create_schema: false } : {}) }))
            return
        }
        const keep = schema === undefined
        const choice = keep ? (listOwner.dest === "new" ? listOwner.schema : MultiTargetOf(listOwner, base.schema).schema) : schema
        const creates = keep ? listOwner.dest === "new" && !!listOwner.createSchema : createSchema
        // A schema equal to the global default is not kept on the row (a new schema only when equal to the global default new schema).
        const own = choice === null || (choice === base.schema && creates === base.create_schema) ? null : choice
        const ex = creates ? undefined : existingTables.find(t => t.schema === (choice ?? base.schema) && t.table === table.trim())
        patchActiveTable(listOwner.dest !== "new" && ex
            ? { table, existing: ex.key, ...ex.key === listOwner.existing ? {} : retargetMulti(listOwner, ex.key), schema: own, createSchema: false }
            : { dest: "new", table, existing: null, conflictKey: null, schema: own, createSchema: own !== null && creates }, true)
    }
    /**
     * New schemas selectable in a list: the global default new schema and the new schemas created by other targets (empty names, before typing, are left out).
     */
    const newSchemas = useMemo(() => {
        if (!listMode || !base || !multi) { return [] }
        const names = [...base.create_schema ? [base.schema] : [], ...multi.tables.filter(t => t.dest === "new" && t.createSchema && t.schema !== null).map(t => t.schema!)]
        return _.uniq(names.filter(Boolean))
    }, [listMode, base, multi])
    /**
     * The schema field. value is the name of an existing schema, a new schema (NewSchemaValue; a new schema selectable in a list), or NEW_SCHEMA (create a new schema).
     * Creating a new schema in a list makes it this target's own (each target can create a different new schema).
     * When no list is shown (one target), it changes the global default (files moved to another table later go into the same schema).
     */
    const setTargetSchema = (value: string) => {
        if (!listOwner || !base) {
            updateTarget(f => value === NEW_SCHEMA ? { ...f, create_schema: true, schema: "" } : { ...f, create_schema: false, schema: value })
            return
        }
        const table = target?.table ?? ""
        const picked = NewSchemaOf(value)
        if (listGroups.length === 1 && listOwner.dest === "new") {
            setBase(f => value === NEW_SCHEMA ? { ...f, create_schema: true, schema: "" } : { ...f, schema: picked ?? value, create_schema: picked !== null })
            setTargetTable(table, null)
            return
        }
        if (value === NEW_SCHEMA) { setTargetTable(table, "", true); return }
        if (picked !== null) {
            // The global default new schema is not kept on the row.
            setTargetTable(table, base.create_schema && picked === base.schema ? null : picked, true)
            return
        }
        setTargetTable(table, value === base.schema && !base.create_schema ? null : value)
    }
    /**
     * Renames the selected target's new schema. For the global default new schema it changes the global default; for a row's new schema it also changes the other targets going into
     * a new schema with the same name (they stay in the same schema; if the name is still empty, only this target).
     */
    const renameTargetSchema = (name: string) => {
        setSubmitError(null)
        if (!listOwner || !base) { update(f => ({ ...f, schema: name })); return }
        if (listOwner.schema === null) { setBase(f => ({ ...f, schema: name })); return }
        const old = listOwner.schema
        setMultiRows(m => ({
            ...m,
            tables: m.tables.map(t => t.dest === "new" && t.createSchema && t.schema === old && (old !== "" || t.id === listOwner.id) ? { ...t, schema: name } : t),
        }))
    }
    /**
     * Puts in an AI suggestion. In a list, a table name suggestion goes into the selected target's table name (the other items are target settings).
     */
    const applyAssist = (fn: (f: ImportFormState) => ImportFormState) => {
        if (listOwner && form && target) {
            const next = fn(form)
            // The suggested table name goes into the global form (form.table), so compare with the selected target's name.
            if (next.table !== form.table && next.table !== target.table) { setTargetTable(next.table) }
            update(fn)
            return
        }
        updateTarget(fn)
    }
    /** What to do when a table with the same name exists (do not import, replace, append). */
    const setTargetIfExists = (v: ImportIfExists) => {
        setSubmitError(null)
        if (!listOwner) {
            update(f => ({ ...f, if_exists: v, ...(v !== "error" && target?.existing ? { table_mode: target.existing.tableMode } : {}) }))
            return
        }
        if (!target) { return }
        // "Do not import" in a list unchecks that target's files (choosing replace or append again re-checks them).
        if (v === "error") { patchActiveTable({ checked: false }); return }
        const ex = existingTables.find(t => t.schema === target.schema && t.table === target.table.trim())
        patchActiveTable(!ex
            ? { dest: "new", table: target.table, existing: null, schema: target.schema === base?.schema ? null : target.schema, checked: true }
            : { dest: v, existing: ex.key, checked: true }, true)
    }
    /**
     * Write mode for an external table: do not import (error), append (append without key), update by key (append with key), update by key and delete (replace with key).
     * key: the columns of a primary key / UNIQUE constraint (null is key-less append; [] means update by key was chosen but there is no key yet).
     */
    const setTargetWrite = (v: ImportIfExists, key: string[] | null) => {
        setSubmitError(null)
        if (!listOwner) {
            update(f => ({ ...f, if_exists: v, conflict_key: v === "error" ? f.conflict_key ?? null : key, ...(v !== "error" ? { table_mode: "plain" as const } : {}) }))
            return
        }
        if (!target) { return }
        if (v === "error") { patchActiveTable({ checked: false }); return }
        const ex = existingTables.find(t => t.schema === target.schema && t.table === target.table.trim())
        if (ex) { patchActiveTable({ dest: v, existing: ex.key, conflictKey: key, checked: true }, true) }
    }
    /** Keys (for an existing history table, keys of the list; otherwise the target's settings). */
    const setTargetKeys = (keys: string[]) => {
        const ex = activeGroup?.existing
        if (listOwner && ex) { setMultiRows(m => ({ ...m, keys: { ...m.keys, [ex]: keys } })); return }
        update(f => ({ ...f, key_columns: keys }))
    }
    /** A name that does not collide when a same-name table exists that cannot be written to (not imported by kazamap) (name_2 ...). */
    const freeTableName = target ? (() => {
        const used = new Set((tables.data ?? []).filter(t => t.table_schema === target.schema).map(t => t.table_name))
        let k = 2
        while (used.has(`${target.table.trim()}_${k}`)) { k++ }
        return `${target.table.trim()}_${k}`
    })() : ""
    /** Whether to import an input (card check; "Exclude" in bulk settings passes all of them in inputs). */
    const checkInputs = (inputs: string[], checked: boolean) => {
        setMultiRows(m => ({ ...m, rows: m.rows.map(r => inputs.includes(r.input) ? { ...r, checked } : r) }))
        // Copy to the step 2 selection too (so the same files are selected when returning to step 2).
        const sel = fileSelectionRef.current
        if (multi?.kind === "entries" && sel && sel.file === preview?.file) {
            setFileSelection({ ...sel, inputs: checked ? _.uniq([...sel.inputs, ...inputs]) : sel.inputs.filter(i => !inputs.includes(i)) })
        }
    }
    const checkInput = (input: string, checked: boolean) => checkInputs([input], checked)
    /**
     * Decides the step 2 selection. Makes the list's row checks follow it, and shows the first chosen file if the shown input was unchecked.
     * If the chosen files' format differs from the current format, changes the format (applies the selection when the list is rebuilt after re-reading).
     */
    const selectFiles = (inputs: string[]) => {
        if (!preview || !base) { return }
        setFileSelection({ file: preview.file, inputs })
        const format = prereadSnapshot ? SelectionFormat(prereadSnapshot, inputs) : null
        if (format && format !== base.format) {
            setEdit(s => s.base ? { ...s, base: { ...s.base, format, entry: inputs[0] ?? null } } : s)
            return
        }
        if (multi?.kind !== "entries") { return }
        setMultiRows(m => withSelection(m, preview.file))
        if (previewing && inputs[0] && !inputs.includes(previewing)) { previewInput(inputs[0]) }
    }
    // ---- Step 3: filling in missing information (CollectFileIssues in steps.ts, FixStep in steps_view.tsx) ----
    // What is decided in step 3 is written into the current state (encoding: the file's read settings reads for a list, global for a single input / CRS: the row's srid for formats that detect per input,
    // otherwise the target's geometry / geometry columns: the target's geometry). Step 4's settings and plan are used as they are. Reads also come from the state (so edits in step 4 still match).
    const marks = fixMarks && fixMarks.file === preview?.file ? fixMarks : null
    /** Settings of the target the input goes into (the form if there is no list). */
    const destFormOf = (input: string): ImportFormState | null => {
        if (!base) { return null }
        if (!listMode || !multi) { return form }
        const tableId = multi.rows.find(r => r.input === input)?.tableId
        const table = multi.tables.find(t => t.id === tableId)
        return table ? editingOf(base, table.override, perInput) : base
    }
    /**
     * Tries a per-file SQL: applies only the SQL on top of that file's read settings (encoding, header, ...) and returns the first rows
     * (the table's SQL is not applied; the server also applies the file's SQL first, then merges, then the table's SQL). Does not change the shown preview.
     */
    const tryFileSql = async (input: string, sql: string) => {
        const f = destFormOf(input)
        if (!f || !preview) { throw new Error("no preview") }
        const row = listMode ? multi?.rows.find(r => r.input === input) : undefined
        const read = { ...WithInputReads(f, row?.reads), reference: null, transform: sql }
        const located = multi?.kind === "layers" ? { ...read, layer: input } : listMode ? { ...read, entry: input } : read
        return preview.tryRead(previewOptionsOf(located))
    }
    /** Row for formats that detect CRS per input (that row's srid is the input's SRID). */
    const perInputRowOf = (input: string, f: ImportFormState | null) =>
        listMode && multi && probes && f?.geometry.mode === "native" ? multi.rows.find(r => r.input === input) ?? null : null
    /** What was decided in step 3 (from the current state). */
    const fileFixOf = (input: string): FileFix => {
        const f = destFormOf(input)
        const row = listMode ? multi?.rows.find(r => r.input === input) : undefined
        const encoding = f ? WithInputReads(f, row?.reads).encoding : null
        const pr = perInputRowOf(input, f)
        const shown = input === previewing
        const g = pr && shown && base ? base.geometry : f?.geometry
        const srid = pr && !shown ? (pr.sridConfirmed ? ParseSrid(pr.srid) : null) : g?.sridConfirmed ? ParseSrid(g.srid) : null
        return {
            encoding, srid, position: !!f && (f.geometry.mode !== "none" || !!marks?.position.includes(input)), bulk: marks?.bulk[input] ?? [],
            sridAfter: !!marks?.sridAfter?.includes(input),
        }
    }
    /** Marks as applied in bulk (others) / clears it (input; deciding it again by hand makes it not "bulk"). */
    const markBulk = (need: FileNeed, input: string, others: string[]) => {
        if (!preview) { return }
        setFixMarks(m => {
            const cur = m && m.file === preview.file ? m : { file: preview.file, bulk: {}, position: [] }
            const bulk = { ...cur.bulk, [input]: (cur.bulk[input] ?? []).filter(n => n !== need) }
            for (const o of others) { bulk[o] = _.uniq([...bulk[o] ?? [], need]) }
            return { ...cur, bulk }
        })
    }
    /** Confirms the encoding (others: also apply to other files with the same detection in bulk). */
    const confirmFileEncoding = (input: string, encoding: string, others: string[] = []) => {
        setSubmitError(null)
        if (listMode && multi) {
            const targets = new Set([input, ...others])
            setMultiRows(m => ({ ...m, rows: m.rows.map(r => targets.has(r.input) ? { ...r, reads: { ...r.reads, encoding } } : r) }))
        } else {
            update(f => ({ ...f, encoding }))
        }
        markBulk("encoding", input, others)
    }
    /**
     * Confirms the CRS (others: also for other files with the same detection). For formats that detect per input, the row's srid (and the global geometry SRID for the shown input);
     * otherwise the geometry of the shown input's target (same as "confirm with this CRS" in the map dialog).
     */
    const confirmFileSrid = (input: string, srid: number, others: string[] = []) => {
        setSubmitError(null)
        const value = String(srid)
        if (perInputRowOf(input, destFormOf(input))) {
            const targets = new Set([input, ...others])
            setEdit(s => !s.base || !s.multi ? s : {
                base: previewing && targets.has(previewing) ? { ...s.base, geometry: { ...s.base.geometry, srid: value, sridConfirmed: true } } : s.base,
                multi: { ...s.multi, rows: s.multi.rows.map(r => targets.has(r.input) ? { ...r, srid: value, sridConfirmed: true } : r) },
            })
        } else {
            update(f => ({ ...f, geometry: { ...f.geometry, srid: value, sridConfirmed: true } }))
        }
        markBulk("srid", input, others)
    }
    /** Sets or clears "build the geometry columns in step 4" (from addresses, codes, ...; not decided here). */
    const deferFilePosition = (input: string, on: boolean) => {
        if (!preview) { return }
        setFixMarks(m => {
            const cur = m && m.file === preview.file ? m : { file: preview.file, bulk: {}, position: [] }
            return { ...cur, position: on ? _.uniq([...cur.position, input]) : cur.position.filter(i => i !== input) }
        })
    }
    /**
     * Records whether the CRS of a file whose geometry columns were chosen in step 3 (where preread could not find the position) is ambiguous (counted in step 3's "remaining").
     * Only the shown file can be judged, so the result is kept when it was shown.
     */
    const markSridAfter = (input: string, on: boolean) => {
        if (!preview) { return }
        setFixMarks(m => {
            const cur = m && m.file === preview.file ? m : { file: preview.file, bulk: {}, position: [] }
            const list = cur.sridAfter ?? []
            if (list.includes(input) === on) { return m }
            return { ...cur, sridAfter: on ? [...list, input] : list.filter(i => i !== input) }
        })
    }
    /** Moves to a step (advances the furthest step reached; the URL is updated by "Putting the step in the URL" below). */
    const goStep = (step: ImportStep) => setStepState(st => ({ step, reached: StepIndex(step) > StepIndex(st.reached) ? step : st.reached }))

    // ---- Step 4: import confirmation and detailed settings (detail_view.tsx): what the left tree selects, the right tabs, table operations ----
    /**
     * Selects a table (the step 3 table detail; shows the first file if it has one and shows that table's settings). tab: the tab to open (when coming from a marker).
     */
    const selectTable = (id: string, tab?: DetailTab) => {
        setDetailSel({ kind: "table", id })
        setDetailFocus(null)
        if (tab) { setDetailTab(tab) }
        selectDest(id)
    }
    /** Selects a file (the step 3 file detail; makes it the shown input). */
    const selectFile = (input: string) => {
        setDetailSel({ kind: "file", id: input })
        setDetailFocus(null)
        if (listMode) { previewInput(input) }
    }
    /** Jumps to that issue's field in the detail panel (selecting and switching tabs is FocusIssue). */
    const focusIssue = (issue: TableIssue) => setDetailFocus(f => ({ issue, n: (f?.n ?? 0) + 1 }))
    /** Adds an empty table ("+ new table"; names that do not collide: new_table, new_table_2 ...). */
    const addTable = () => {
        if (!multi) { return }
        const table = NewMultiTable(multi, FreeMultiTableName(multi, NEW_TABLE_NAME, TakenTableNameOf(tables.data, base?.schema ?? "")))
        setMultiRows(m => ({ ...m, tables: [...m.tables, { ...table, id: NextTableId(m) }] }))
        setDetailSel({ kind: "table", id: NextTableId(multi) })
    }
    /** Adds an empty table whose destination is an existing table (kazamap-imported or a writable external table) ("load existing table"; write mode is append). */
    const addExistingTable = (key: string) => {
        if (!multi) { return }
        const ex = existingTables.find(t => t.key === key)
        if (!ex) { return }
        // If a table with that destination already exists, select it (adding a second would stop with duplicate when files go in).
        const same = multi.tables.find(t => t.dest !== "new" && t.existing === ex.key)
        if (same) { setDetailSel({ kind: "table", id: same.id }); return }
        const id = NextTableId(multi)
        setMultiRows(m => ({ ...m, tables: [...m.tables, { id: NextTableId(m), dest: "append", table: ex.table, schema: null, createSchema: false, existing: ex.key, override: null }] }))
        setDetailSel({ kind: "table", id })
    }
    /** Removes a table without files (does nothing if it has files). */
    const removeTable = (id: string) => {
        setMultiRows(m => m.rows.some(r => r.tableId === id) ? m : { ...m, tables: m.tables.filter(t => t.id !== id) })
        setDetailSel(sel => sel?.kind === "table" && sel.id === id ? null : sel)
    }
    /** Changes the name and destination of a table without files (for a table with files, show it and change it in the settings field). */
    const patchEmptyTable = (id: string, picked: Partial<Pick<MultiTable, "table" | "dest" | "existing">>) => {
        const cur = multi?.tables.find(t => t.id === id)
        const patch = cur && picked.existing !== undefined && picked.existing !== cur.existing ? { ...picked, ...retargetMulti({ ...cur, ...picked }, picked.existing) } : picked
        if (patch.existing === undefined || !multi || !base) { patchTable(id, { ...patch, shadows: null }); return }
        // If an existing table is chosen and another table has the same target, merge into that one (the empty table is removed; not while the name is being typed).
        const patched = (m: MultiState): MultiState => ({ ...m, tables: m.tables.map(t => t.id === id ? { ...t, ...patch, shadows: null } : t) })
        setMultiRows(m => MergeSameTargetTables(patched(m), base.schema, id).state)
        const into = MergeSameTargetTables(patched(multi), base.schema, id).into
        if (into) { setDetailSel({ kind: "table", id: into }) }
    }
    /**
     * Decides the destination in the target box field of step 3 (only on leaving the field or Enter). name is "schema.table" or "table" (the schema stays as it is).
     * A hand-typed name is taken as is: it becomes a new table (red exists if it is an existing table), and a schema that does not exist yet is created (red
     * schema_denied if the user cannot create it). If it becomes the same target as another new table, they are merged (same as MergeSameTargetTables elsewhere). Clears the "_1" marker.
     */
    const renameDest = (id: string, name: string) => {
        const cur = multi?.tables.find(t => t.id === id)
        if (!multi || !base || !cur) { return }
        const named = newDestOf(name, MultiTargetOf(cur, base.schema).schema)
        if (!named) { return }
        const { table, schema: own, createSchema } = named
        if (cur.dest === "new" && cur.table === table && cur.schema === own && !!cur.createSchema === createSchema) { return }
        const patched = (m: MultiState): MultiState => ({
            ...m,
            tables: m.tables.map(t => t.id === id ? { ...t, ...named, dest: "new", existing: null, conflictKey: null, shadows: null } : t),
        })
        setSubmitError(null)
        setMultiRows(m => MergeSameTargetTables(patched(m), base.schema, id).state)
        const into = MergeSameTargetTables(patched(multi), base.schema, id).into
        if (into) { setDetailSel(sel => sel?.kind === "table" && sel.id === id ? { kind: "table", id: into } : sel) }
    }
    /**
     * Turns the name typed in the target field or dialog ("schema.table" or "table"; schema if no schema is typed) into the items of a new table.
     * A schema that does not exist (neither in the database nor as a new schema created by another target) is created. A schema equal to the global default is not kept on the row (schema is null).
     */
    const newDestOf = (name: string, schema: string): Pick<MultiTable, "table" | "schema"> & { createSchema: boolean } | null => {
        if (!base) { return null }
        const dot = name.indexOf(".")
        const table = (dot > 0 ? name.slice(dot + 1) : name).trim()
        const sch = dot > 0 ? name.slice(0, dot).trim() : schema
        if (!table || !sch) { return null }
        const known = [...targets.data?.existing_schemas ?? [], ...targets.data?.schemas ?? [], ...externalSchemas]
        const creates = !known.includes(sch)
        const own = sch === base.schema && creates === base.create_schema ? null : sch
        return { table, schema: own, createSchema: own !== null && creates }
    }
    /**
     * Merges the chosen files (inputs) into one target ("make into one..."): creates a new table and moves the files into it,
     * or merges into the table with the same target if there is one (same MergeSameTargetTables as the target field and dialog). to: the name of the new table, or an existing table and write mode.
     */
    const gatherInputs = (inputs: string[], to: { name: string } | Pick<MultiTable, "existing" | "conflictKey"> & { dest: "append" | "replace" }) => {
        if (!multi || !base) { return }
        const first = multi.tables.find(t => t.id === multi.rows.find(r => r.input === inputs[0])?.tableId)
        const named = "name" in to ? newDestOf(to.name, first ? MultiTargetOf(first, base.schema).schema : base.schema) : null
        if ("name" in to && !named) { return }
        setSubmitError(null)
        setMultiRows(m => {
            const fresh = NewMultiTable(m, named?.table ?? "")
            const table: MultiTable = named ? { ...fresh, ...named } : { ...fresh, ...to as Pick<MultiTable, "existing" | "conflictKey" | "dest"> }
            const moved = { ...m, tables: [...m.tables, table], rows: m.rows.map(r => inputs.includes(r.input) ? { ...r, tableId: table.id } : r) }
            return MergeSameTargetTables(moved, base.schema, table.id).state
        })
    }
    /**
     * Returns to the initial split (tables, names and per-table settings back to when the list was built and the first preread split; the file selection, per-file read settings and SRIDs stay).
     */
    const resetTables = () => {
        if (!preview || !multi || !multiInputs || !base) { return }
        // Ids of rebuilt tables continue from those used so far (so earlier results of t1 do not attach to the rebuilt t1).
        const offset = TableIdSeq(multi)
        const initial = InitialMultiState(multiInputs.kind, multiInputs.inputs, base.format, preview.file.name)
        const shift = (id: string) => `t${(Number(id.replace(/^t/, "")) || 0) + offset}`
        const fresh: MultiState = { ...initial, seq: offset, tables: initial.tables.map(t => ({ ...t, id: shift(t.id) })), rows: initial.rows.map(r => ({ ...r, tableId: shift(r.tableId) })) }
        const keep = new Map(multi.rows.map(r => [r.input, r]))
        const rows = fresh.rows.map(r => (k => k ? { ...r, checked: k.checked, srid: k.srid, sridConfirmed: k.sridConfirmed, reads: k.reads } : r)(keep.get(r.input)))
        const snapshot = prereadRef.current?.file === preview.file ? prereadRef.current.snapshot : null
        setSubmitError(null)
        setDetailSel(null)
        // When returning from step 5, select all rebuilt tables (table ids change, so excluded ones cannot carry over).
        setRetrySkip(k => k && [])
        setEdit(s => {
            const next = { ...s, multi: { ...fresh, rows }, separated: undefined }
            return snapshot ? separateByPreread(next, snapshot, preview.file.name, tableList, translationOf(preview.file), seriesRulesRef.current?.rules ?? null) : next
        })
    }
    /** Sets per-file read settings (null goes back to the target's read settings). */
    const setInputReads = (input: string, reads: InputReadOverride | null) =>
        setMultiRows(m => ({ ...m, rows: m.rows.map(r => r.input === input ? { ...r, reads: reads && Object.keys(reads).length ? reads : null } : r) }))
    /** Moves an input to another target. to: table id (null is a new table named from the input's name). */
    const moveInput = (input: string, to: string | null) => {
        if (!base || !preview || !multi) { return }
        if (to !== null && !multi.tables.some(t => t.id === to)) { return }
        setMultiRows(m => {
            const named = to === null ? MultiNewTableName(m, input, base.format, preview.file.name, TakenTableNameOf(tables.data, base.schema)) : null
            const table = named ? { ...NewMultiTable(m, named.name), shadows: named.shadows } : null
            return {
                ...m,
                tables: table ? [...m.tables, table] : m.tables,
                rows: m.rows.map(r => r.input === input ? { ...r, tableId: table?.id ?? to! } : r),
            }
        })
    }
    /**
     * Decides "lowercase column names" and "keep source names as display names" per table (ids) (bulk settings and the columns tab).
     * Changing lowercasing also renames the override's columns and, for the selected target, the global columns (shown for targets without an override); columns renamed by hand stay.
     */
    const setTablesNaming = (ids: string[], patch: Pick<MultiTable, "snake" | "keepLabels">) => {
        setEdit(s => {
            if (!s.multi || !s.base) { return s }
            let columns = s.base.columns
            const tables = s.multi.tables.map(t => {
                if (!ids.includes(t.id)) { return t }
                const from = t.snake ?? snake
                const to = patch.snake ?? from
                if (from !== to && t.id === activeRows?.key && !t.override?.columns) { columns = relabelColumns(columns, from, to) }
                const override = from !== to && t.override?.columns ? { ...t.override, columns: relabelColumns(t.override.columns, from, to) } : t.override
                return { ...t, ...patch, override }
            })
            return { base: { ...s.base, columns }, multi: { ...s.multi, tables } }
        })
    }
    /**
     * Bulk settings "column names: translate to English (AI)": translates the Japanese column names of the files of tables ids through the same endpoint as the auto-translation (/imports/translate)
     * and puts them in the table's translatedColumns (applied only to columns of new tables whose names are still the default; see MultiGroups). Sent immediately when pressed. Returns false if it could not translate.
     */
    const translateTablesColumns = async (ids: string[]): Promise<boolean> => {
        const pre = preview && prereadRef.current?.file === preview.file ? prereadRef.current.snapshot : null
        if (!pre || !multi || !base) { return false }
        const inputs = new Set(multi.rows.filter(r => r.checked && ids.includes(r.tableId)).map(r => r.input))
        const request = TranslateRequestOf({ ...pre, inputs: pre.inputs.filter(i => inputs.has(i.input)) }, preview!.file.name, {
            tables: false, columns: true, format: base.format, mergeSrid: !!base.geometry.to4326,
        })
        if (!request.columns.length) { return true }
        const res = await requestTranslation(request, base.schema).catch(e => { console.warn("IMPORT_BULK_TRANSLATE", e); return null })
        if (!res) { return false }
        const columns = Object.entries(res.columns ?? {})
        if (!alive.current || !columns.length) { return !!alive.current }
        setEdit(s => s.multi ? {
            ...s, multi: { ...s.multi, tables: s.multi.tables.map(t => ids.includes(t.id) ? { ...t, translatedColumns: { ...t.translatedColumns, ...Object.fromEntries(columns) } } : t) },
        } : s)
        return true
    }
    /** Whether a table lowercases column names and keeps source names as display names (the global default if not decided). */
    const snakeOf = (id: string) => multi?.tables.find(t => t.id === id)?.snake ?? snake
    const keepLabelsOf = (id: string) => multi?.tables.find(t => t.id === id)?.keepLabels ?? keepLabels
    /** "Lowercase column names" in the columns tab (the selected target's table). */
    const changeListSnake = (v: boolean) => { if (activeRows) { setTablesNaming([activeRows.key], { snake: v }) } }
    /** "Keep source names" in the columns tab (the selected target's table). */
    const changeListKeepLabels = (v: boolean) => { if (activeRows) { setTablesNaming([activeRows.key], { keepLabels: v }) } }
    /**
     * Converts to lat/lon per table (ids) (bulk settings). Put into the table's override geometry (same as editing in the location tab of the detail).
     */
    const setTablesTo4326 = (ids: string[], to4326: boolean) => {
        setSubmitError(null)
        setEdit(s => {
            if (!s.multi || !s.base) { return s }
            let next = s.base
            const tables = s.multi.tables.map(t => {
                if (!ids.includes(t.id)) { return t }
                const cur = editingOf(next, t.override, perInput)
                const routed = routeEdit(next, t.override, { ...cur, geometry: { ...cur.geometry, to4326 } }, true, perInput)
                next = routed.base
                return { ...t, override: routed.override }
            })
            return { base: next, multi: { ...s.multi, tables } }
        })
    }
    /** Decides the encoding of files (inputs) (null goes back to per-file detection; bulk settings). */
    const setInputsEncoding = (inputs: string[], encoding: string | null) => {
        if (encoding) { confirmFileEncoding(inputs[0], encoding, inputs.slice(1)); return }
        setSubmitError(null)
        setMultiRows(m => ({ ...m, rows: m.rows.map(r => inputs.includes(r.input) && r.reads?.encoding ? { ...r, reads: (k => Object.keys(k).length ? k : null)(_.omit(r.reads, ["encoding"])) } : r) }))
    }

    // ---- Import targets of the list (a single-input file has one target) ----
    /**
     * Target of a single-input file: a same-name table exists but neither replace nor append was chosen (exists), or a table not imported by kazamap (not_imported; the user's own tables are not touched).
     */
    const singleKey = writesExternal ? form?.conflict_key ?? null : null
    const singleProblem = !exists || form?.reference ? null : !existing?.imported && !existing?.external ? "not_imported" as const : form?.if_exists === "error" ? "exists" as const : null
    // External tables: "update by key" chosen with no key, or replace without a key. Only a warning, not a stop.
    const singleNoKey = writesExternal && plan?.kind === "table" && (plan.target.if_exists === "replace" || singleKey !== null) && !singleKey?.length
    const dests = useMemo<MultiGroup[]>(() => {
        if (listMode) { return multiGroups }
        if (!form || !plan || !validation) { return [] }
        return [{
            key: "single",
            schema: form.schema,
            table: form.table,
            dest: form.if_exists === "error" ? "new" : form.if_exists,
            inputs: entry ? [entry] : [],
            // When writing to an existing table, step 4 shows the column differences from that table (CollectTableIssues; same as the list).
            existing: writesExistingTable ? existingTables.find(t => t.schema === form.schema && t.table === form.table)?.key ?? null : null,
            tableMode: form.table_mode,
            keys: form.key_columns,
            usesUid: !writesExternal && UsesSourceUid(form.columns),
            external: writesExternal,
            conflictKey: singleKey,
            override: null,
            newSchema: form.create_schema,
            createsSchema: form.create_schema,
            needsSchema: false,
            problem: singleProblem,
            warnings: singleNoKey ? ["no_conflict_key"] : [],
            noSrid: [],
            excluded: [],
            plan,
            validation,
            aliases: singleAliases,
            translated: singleTranslated,
            usedScenario: form.userScenario?.uid ?? null,
            usedWhole: !!form.userScenario?.whole,
        }]
    }, [listMode, multiGroups, form, plan, validation, entry, singleProblem, writesExistingTable, writesExternal, existingTables, singleKey, singleNoKey, singleAliases, singleTranslated])
    // Alias matches of the shown target (shown in the column field and the column mapping field), and switching them off.
    const aliasKey = listMode ? activeRows?.key ?? null : "single"
    const shownGroup = dests.find(g => g.key === aliasKey)
    const aliases = shownGroup?.aliases ?? EMPTY_ALIASES
    /** AI auto-translations applied to the shown target's columns (shown in the column field). */
    const translated = shownGroup?.translated ?? EMPTY_ALIASES
    const dismissAlias = (source: string) => {
        if (aliasKey !== null) { setAliasOff(a => _.uniq([...a, `${aliasKey}\u0000${source}`])) }
    }
    // Columns matched to destination columns by name or alias (not sent to the AI for translation): source column name -> decided column name.
    const shownDestUid = shownGroup?.existing ? existingTables.find(t => t.key === shownGroup.existing)?.uid ?? null : null
    const shownDestColumns = shownDestUid ? destColumnsOf(shownDestUid) : null
    const fixedNames = useMemo(() => {
        const names = new Set((shownDestColumns ?? []).map(c => c.name))
        return new Map((form?.columns ?? []).flatMap(c => (name => c.include && names.has(name) ? [[c.source, name] as const] : [])(aliases.get(c.source) ?? c.name)))
    }, [shownDestColumns, form?.columns, aliases])
    // The row under the output table's header: column names after import (alias-matched names, auto-translations, renamed ones; only when different from the source name; same form as the
    // display name plus column name of the data grid).
    const gridSubLabels = useMemo(() => {
        if (!form || form.reference) { return undefined }
        const nameOf = new Map(form.columns.filter(c => c.include).map(c => [c.source, aliases.get(c.source) ?? translated.get(c.source) ?? c.name]))
        const labels = gridColumns.map(c => (n => n && n !== c.name ? n : null)(nameOf.get(c.name)))
        return labels.some(Boolean) ? labels : undefined
    }, [form, gridColumns, aliases, translated])
    // Reasons to show AI assistance (where the rule-based guess is not confident).
    const assistReasons = form ? AssistReasons({
        form, result, guessed: assist.inspected ? !!assist.inspected.guess : undefined, needsSrid, confirmNeeded, fixedNames,
    }) : []
    // Remember whether the global geometry guess is ambiguous (when the shown target uses the global geometry and the candidate calculation has finished).
    const shownUsesBase = listMode && !perInput && !activeRows?.owner.override?.geometry
    if (shownUsesBase && base && !reading && assist.sridAmbiguous !== null) {
        const next = assist.sridAmbiguous && base.geometry.srid && !base.geometry.sridConfirmed ? base.geometry.srid : null
        if (next !== ambiguousBase) { setAmbiguousBase(next) }
    }
    /**
     * Targets that cannot be imported until the CRS is confirmed on the map (the warning in the list): the shown target when its candidates are ambiguous (confirmNeeded), and,
     * for formats that do not detect per input, targets still at the global ambiguous guess (geometry not changed).
     */
    const confirmKeys = useMemo(() => {
        const keys = new Set<string>()
        if (!listMode) { return keys }
        if (confirmNeeded && activeRows) { keys.add(activeRows.key) }
        if (!perInput && base && ambiguousBase && base.geometry.srid === ambiguousBase && !base.geometry.sridConfirmed) {
            for (const g of multiGroups) {
                if (!g.override?.geometry && base.geometry.mode !== "none") { keys.add(g.key) }
            }
        }
        return keys
    }, [listMode, confirmNeeded, activeRows, perInput, base, ambiguousBase, multiGroups])

    // ---- Step 5 results: job state per table, and the tables chosen for re-import ----
    const resultIds = (results ?? []).flatMap(r => r.importId ? [r.importId] : [])
    const resultJobs = useImportJobs(resultIds)
    /**
     * A table's previous result (null if none): could not start, failed, cancelled, or job not found is failed; before reading the job, or importing, is running.
     * record is the job (failure reason, PG error text).
     */
    const resultOf = (tableId: string): { state: TableResultState, result: BatchResult, record: ImportRecord | null } | null => {
        const r = results?.find(x => x.key === tableId)
        if (!r) { return null }
        if (!r.importId) { return { state: "failed", result: r, record: null } }
        const record = resultJobs[resultIds.indexOf(r.importId)]
        const state = record === undefined || (record && !IMPORT_FINISHED_STATUSES.includes(record.status)) ? "running" as const
            : record?.status === "succeeded" ? "succeeded" as const : "failed" as const
        return { state, result: r, record: record ?? null }
    }
    // When an import that created a new schema succeeds, treat the schema as existing (otherwise re-importing or resending after fixing settings tries to create it again and gets
    // schema_exists; when sent without waiting for the schema, it is learned here).
    const lastPlan = lastJob?.status === "succeeded" && lastJob.plan.kind === "table" ? lastJob.plan : null
    const createdSchemas = _.uniq([
        ...(results ?? []).flatMap(({ key, createdSchema }) => createdSchema && resultOf(key)?.state === "succeeded" ? [createdSchema] : []),
        ...lastPlan?.target.create_schema ? [lastPlan.target.schema] : [],
    ]).join("\u0000")
    // (fixed once while rendering; fixing it in an effect would keep re-rendering)
    const [appliedSchemas, setAppliedSchemas] = useState("")
    if (createdSchemas !== appliedSchemas) {
        setAppliedSchemas(createdSchemas)
        const schemas = createdSchemas ? createdSchemas.split("\u0000") : []
        if (schemas.length) {
            setEdit(s => !s.base ? s : {
                base: s.base.create_schema && schemas.includes(s.base.schema) ? { ...s.base, create_schema: false } : s.base,
                multi: s.multi && { ...s.multi, tables: s.multi.tables.map(t => t.createSchema && schemas.includes(t.schema ?? "") ? { ...t, createSchema: false } : t) },
            })
        }
    }
    /** Tables to import (only the chosen ones when returning from step 5). */
    const submitDests = retrySkip ? dests.filter(g => !retrySkip.includes(g.key)) : dests
    /**
     * Chooses or unchooses tables for re-import. Tables being imported can be chosen too (step 4 warning retry_running).
     * Choosing a new table that succeeded makes it a replace into the created table (append for a history table).
     */
    const setRetryTable = (tableId: string, on: boolean) => {
        setRetrySkip(k => k && (on ? k.filter(x => x !== tableId) : _.uniq([...k, tableId])))
        if (!on || resultOf(tableId)?.state !== "succeeded" || !base) { return }
        const t = multi?.tables.find(x => x.id === tableId)
        const target = t && t.dest === "new" ? MultiTargetOf(t, base.schema) : null
        const ex = target ? existingTables.find(e => e.schema === target.schema && e.table === target.table) : undefined
        if (ex) {
            setMultiRows(m => ({ ...m, tables: m.tables.map(x => x.id === tableId ? { ...x, dest: ex.mode === "append" ? "append" : "replace", existing: ex.key, createSchema: false } : x) }))
        }
    }

    // ---- Step 4 check (CollectTableIssues in steps.ts): stops (red) and warnings (yellow) ----
    // Columns of the table that a table writes to (warning when columns do not match: append matches by name, replace must match exactly).
    const existingColumnsOf = useExistingColumns(_.uniq(dests.flatMap(g => g.existing ? existingTables.filter(t => t.key === g.existing).map(t => t.uid) : [])))
    /** Files carried on without confirming the CRS in step 3 (what preread says needs confirmation; same check as CollectFileIssues). */
    // (React Compiler memoizes this, so useMemo is not used.)
    const fileIssues = prereadSnapshot ? CollectFileIssues(prereadSnapshot.inputs.filter(i => i.kind === "data"), fileFixOf).files : []
    const openFiles = (need: FileNeed) => new Set(fileIssues.filter(f => f.needs.some(n => n.need === need && n.state === "open")).map(f => f.input.input))
    const sridOpen = openFiles("srid")
    /** Files whose CRS stays a guess from evidence (such as plane rectangular zones) and is not confirmed on the map (not sent to a step check; yellow at the step 3 destination). */
    const sridEstimated = new Set(prereadSnapshot
        ? prereadSnapshot.inputs.filter(i => i.kind === "data" && !!i.facts?.srid.ranking?.estimated && fileFixOf(i.input).srid === null).map(i => i.input)
        : [])
    /** Files whose encoding is unconfirmed (red; only a marker, the import button can still be pressed). */
    const encodingOpen = openFiles("encoding")
    const schemasOf = targets.data?.schemas ?? []
    /** Targets that create a new table (in a list, dest is new; for a single-input file, no table with that name exists. Reference data scenarios are excluded). */
    const createsTable = (g: MultiGroup) => listMode ? g.dest === "new" : !exists && !form?.reference
    const transformErrorShown = read?.key === readKey && !!read.transformError
    // Tables dropped when returning from step 5 are not looked at (a table that succeeded would now be "exists" because the table already exists).
    const tableIssues = CollectTableIssues(submitDests.map(g => {
        // The new schema's name equals an existing schema (selectable ones: schema_exists; kazamap's schema, and schemas that cannot CREATE: schema_reserved).
        const stop = g.problem ?? (g.createsSchema ? (schemasOf.includes(g.schema) ? "schema_exists" as const
            : (targets.data?.existing_schemas ?? []).includes(g.schema) ? "schema_reserved" as const : null)
            // Creating a new table in a schema that cannot CREATE (selectable for external tables) (the server returns forbidden_schema).
            : createsTable(g) && !g.newSchema && !schemasOf.includes(g.schema) ? "schema_no_create" as const : null)
            // No permission to create a new schema (the server returns forbidden).
            ?? (g.newSchema && !targets.data?.can_create_schema ? "schema_denied" as const : null)
        // Files carried on without confirming the CRS in step 3, ones still at a guess from evidence, and ones still at a guess that needs confirmation.
        const open = g.inputs.filter(i => sridOpen.has(i) || sridEstimated.has(i))
        const pending = !open.length && (confirmKeys.has(g.key) || (!listMode && confirmNeeded))
        const ex = g.existing ? existingTables.find(t => t.key === g.existing) : undefined
        const existingDetail = ex ? existingColumnsOf.get(ex.uid) : null
        return DestIssueSource(g, {
            stop,
            formatOf: input => prereadSnapshot?.inputs.find(i => i.input === input)?.format ?? null,
            factsOf: input => prereadFactsOfSnapshot(prereadSnapshot, input),
            encodingOpen: input => encodingOpen.has(input),
            sridOpen: input => sridOpen.has(input) || sridEstimated.has(input),
            pending: pending ? (previewing && g.inputs.includes(previewing) ? previewing : "") : null,
            existing: ex,
            tableColumns: existingDetail?.columns ?? null,
            generated: existingDetail?.generated,
            trigger: existingDetail?.trigger,
            // A kz_uid re-import of a single-input file already shows the column difference in the write-mode field (UidColumnDiffOf), so do not add it again.
            compareColumns: listMode || !g.usesUid,
            fileSrids: g.inputs.map(i => probes?.get(i)?.srid ?? null),
            snake: multi?.tables.find(t => t.id === g.key)?.snake ?? snake,
            extra: [
                // The SQL transform cannot be read (the shown table; does not stop).
                ...transformErrorShown && (listMode ? activeRows?.key === g.key : true) ? [{ code: "transform_error" as const }] : [],
                // Re-importing a table that is being imported (selectable, but imports into the same table overlap).
                ...retrySkip && resultOf(g.key)?.state === "running" ? [{ code: "retry_running" as const }] : [],
                // Addresses that matched only to the municipality (yellow if there is even one in the sample; "this is fine" clears it).
                // Only when the geocoder and address column are the same as when it was counted (not shown after the geometry construction changes; a changed read setting recounts and replaces it).
                ...(c => c && c.m > 0 && !geocodeAccepted.includes(g.key) && geocodeSigOf(g) === JSON.stringify((JSON.parse(c.sig) as unknown[]).slice(0, 2))
                    ? [{ code: c.m === c.n ? "geocode_coarse_all" as const : "geocode_coarse" as const, detail: [String(c.n), String(c.m), ...(JSON.parse(c.sig) as [string, string[]])[1]] }]
                    : [])(geocodeCoarse.get(g.key)),
            ],
        })
    }))
    /** If the selected target is an external table, its details (key candidates, privileges, columns; used by the write-mode choice). */
    const externalUid = target?.existing?.external ? target.existing.uid : null
    const externalDetail = useExternalDetail(externalUid)
    /** Scheduling a key-less append into an external table (the same rows are added every time and overlap; registration is not stopped, only warned). */
    const scheduleAppendNoKey = !!form?.schedule.enabled && submitDests.some(g => g.external && g.plan.kind === "table" && g.plan.target.if_exists === "append" && !g.plan.target.conflict_key)

    // ---- Sending cut-down uploads ----
    /** Uses the set of uploaded items (formats the server reads are uploaded whole when chosen; URLs are fetched by the server). */
    const usesUploadSet = !!preview && !urlSource && !!base && !IsServerPreviewFormat(base.format)
    /**
     * Entries needed to read an input (path inside the zip) (entries of the preread input; InputEntries in shared/ingest/zip.ts).
     * null (send the whole file) if it is not a zip, or an input is not in preread (the format was changed by re-reading, or the input is a layer). Empty if there are no inputs (nothing to send).
     */
    const uploadNeedsOf = (inputs: string[] | null): ImportUploadNeed[] | null => {
        if (inputs?.length === 0) { return [] }
        if (!inputs || !preview || !/\.zip$/i.test(preview.file.name) || !prereadSnapshot) { return null }
        const byInput = new Map(prereadSnapshot.inputs.filter(i => i.kind === "data").map(i => [i.input, i]))
        const found = inputs.map(input => byInput.get(input))
        return found.every(i => !!i) ? found.map(i => ({ input: i!.input, entries: i!.entries })) : null
    }
    /** Plan input (source.entries / source.entry; layer choices are not included = the whole file). */
    const planInputsOf = (plan: ImportPlanInput): string[] | null => {
        const src = plan.source
        // A plan that creates an empty table (kind: create) can omit source (nothing to read).
        if (!src || src.type !== "upload" || ("layers" in src && src.layers) || ("layer" in src && src.layer)) { return null }
        return "entries" in src && src.entries ? src.entries : "entry" in src && src.entry ? [src.entry] : null
    }
    /**
     * What is sent in the background: while in step 3, the files chosen in step 2 (when re-importing after returning from step 5, the files of the chosen tables). Not sent while viewing results.
     * When the selection changes, only the additions are sent and unused ones are deleted (ImportUploadSet.sync).
     */
    const backgroundNeeds: ImportUploadNeed[] | null | undefined = !usesUploadSet || resultsOpen || stepState.step !== "dest" ? undefined
        : retrySkip ? uploadNeedsOf(submitDests.some(g => !planInputsOf(g.plan)) ? null : _.uniq(submitDests.flatMap(g => planInputsOf(g.plan) ?? [])))
            : uploadNeedsOf(fileSelection?.file === preview?.file ? fileSelection?.inputs ?? null : null)
    const backgroundKey = backgroundNeeds === undefined || !preview ? null : JSON.stringify(backgroundNeeds?.map(n => n.input) ?? null)
    useEffect(() => {
        if (backgroundKey === null || !preview) { return }
        uploadSetOf(preview.file).sync(backgroundNeeds ?? null).catch(e => console.warn("IMPORT_UPLOAD", e))
        // Only when what is sent changes (what is in backgroundKey).
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [backgroundKey])

    /**
     * Assist hints: once per uploaded item whose background upload finished, the server reads the preread inputs in it fully (count, whole extent,
     * scattered points) and overlays them on the preread result (ApplyPrereadHints). Decided values are not changed. On failure the preread values stay (a small toast notifies).
     */
    const fetchHints = useUploadHints()
    /** Hints could not be fetched (a small toast notifies; once per file). */
    const hintFailedRef = useRef<File | null>(null)
    const [hintNotice, setHintNotice] = useState(false)
    const hintedRef = useRef(new WeakSet<ImportUpload>())
    const hintChainRef = useRef<Promise<unknown>>(Promise.resolve())
    useEffect(() => {
        const set = uploadSetRef.current
        const pre = prereadRef.current
        if (!set || !preview || set.file !== preview.file || pre?.file !== preview.file || !pre.snapshot.finished) { return }
        const file = preview.file
        const zip = /\.zip$/i.test(file.name)
        for (const u of set.uploads) {
            if (u.status !== "done" || hintedRef.current.has(u)) { continue }
            hintedRef.current.add(u)
            // Inputs of the uploaded item that preread could read (requested per format; a CSV's encoding is the one decided in step 3, otherwise the recommendation; the geometry columns are the preread guess).
            const inputs = pre.snapshot.inputs.filter(i => i.kind === "data" && i.status === "done" && i.facts && IMPORT_HINT_FORMATS.includes(i.format as ImportTableFormat)
                && (u.entries === null || i.entries.every(e => u.entries!.has(e))))
            const decided = new Map((edit.multi?.rows ?? []).flatMap(r => r.reads?.encoding ? [[r.input, r.reads.encoding] as const] : []))
            const requests = Object.entries(_.groupBy(inputs, i => i.format!)).flatMap(([format, list]) => _.chunk(list, IMPORT_HINT_INPUTS_MAX).map(chunk => ({
                names: chunk.map(i => i.input),
                request: {
                    format: format as ImportTableFormat,
                    inputs: chunk.map(i => {
                        const text = TEXT_FORMATS.includes(i.format as ImportTableFormat)
                        const encoding = text ? decided.get(i.input) ?? i.facts!.encoding?.encoding : undefined
                        const g = i.facts!.geometry
                        return { ...zip ? { entry: i.input } : {}, ...encoding ? { encoding } : {}, ...text && g?.type === "xy" ? { xy: { x: g.x, y: g.y } } : {} }
                    }),
                },
            })))
            for (const { names, request } of requests) {
                void fetchHints(u, request).then(hints => {
                    const byInput = new Map(hints.map((h, k) => [names[k], h]))
                    // Overlay one at a time (onto the previous result). Stop if the file changed while waiting.
                    hintChainRef.current = hintChainRef.current.catch(() => undefined).then(async () => {
                        const cur = prereadRef.current
                        if (cur?.file !== file) { return }
                        const snapshot = await ApplyPrereadHints(preview, cur.snapshot, file.name, byInput)
                        if (prereadRef.current !== cur || snapshot === cur.snapshot) { return }
                        prereadRef.current = { file, snapshot }
                        setPreread(prereadRef.current)
                    })
                }).catch(e => {
                    console.warn("IMPORT_HINTS", e)
                    if (hintFailedRef.current !== file) { hintFailedRef.current = file; setHintNotice(true) }
                })
            }
        }
        // When more uploads exist or finish (sendProgress changes), and when preread finishes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sendProgress, prereadSnapshot?.finished, preview?.file])

    // Red (tableIssues.stops) is only a marker and does not stop the import. PG decides in the end (even if kazamap would judge it an error, a newer PG version or plpython may let it pass).
    // Cannot be pressed while re-reading or sending. It can be pressed when only the SQL transform cannot be read
    // (there is no read result in that case, but the import must still be possible).
    const canSubmit = submitDests.length > 0
        && (!!result || transformErrorShown) && !reading && upload === null && (listMode || !!form?.schema)
        && (!needsLicenseConfirm || licenseConfirmed)

    /** Waits for an import to finish (true on success). Gives up waiting (false) if reads keep failing. */
    const waitImport = async (importId: string): Promise<boolean> => {
        let errors = 0
        while (errors < SCHEMA_WAIT_ERRORS_MAX) {
            let record: ImportRecord | undefined
            try {
                record = await GetFirst<ImportRecord>(`imports/${encodeURIComponent(importId)}`)
                errors = 0
            } catch {
                errors++
            }
            if (record && IMPORT_FINISHED_STATUSES.includes(record.status)) { return record.status === "succeeded" }
            await new Promise(resolve => setTimeout(resolve, SCHEMA_WAIT_POLL_MS))
        }
        return false
    }
    /**
     * Sends plans one after another per target. For a single-input file (one target), shows why it could not be sent on the settings screen and moves to the result screen when it could
     * (and registers the schedule). For a list, one failure does not stop the others and results are shown in a list: the file is uploaded once and reused via upload_uses (remaining count).
     * If some could not start, deletes uploaded files left unused (all have been sent, so other imports are unaffected).
     * For a new schema, sends the schema-creating import first and waits for it to finish before sending the rest (the server checks that the schema exists when it accepts an import;
     * the schema is created inside the job). If the creating import could not start or failed, the rest going into that schema are not sent (ones into existing tables are).
     */
    /** Registers a schedule (only when "fetch periodically" is chosen for a URL). Returns the reason if it could not be registered. */
    /**
     * A plan that creates a new schema cannot be registered as it is (not_schedulable), so register it after the schema exists, with create_schema removed.
     * If the same plan and interval were already registered on this screen, do not register again (when returning from the result screen to settings and resending).
     */
    const registerSchedule = async (plan: ImportPlanInput): Promise<string | null> => {
        if (!urlSource || !form?.schedule.enabled) { return null }
        const parsed = ParseImportPlan("target" in plan ? { ...plan, target: { ...plan.target, create_schema: false } } : plan)
        const sourceTarget = parsed.ok && parsed.plan.kind === "table" ? ScheduleSourceTargetOf(parsed.plan) : null
        if (!parsed.ok || parsed.plan.kind !== "table" || !sourceTarget) { return ImportErrorText(L, "not_schedulable") }
        const tablePlan = parsed.plan
        const key = JSON.stringify([tablePlan, form.schedule.pattern])
        if (scheduled.current.has(key)) { return null }
        try {
            // A schedule refers to a scenario. A pack's automatic fetch uses that scenario; otherwise the import settings are kept as a scenario.
            // The name is the one typed (a field shown only for one target); if empty, the destination table's display name.
            let scenario: { id: string } | { uid: string }
            if (tablePlan.source.type === "scenario" && tablePlan.scenario) {
                scenario = { id: tablePlan.scenario.id }
            } else if (tablePlan.user_scenario) {
                // An import that used a saved scenario unchanged refers to that scenario (the same contents are not saved again).
                scenario = { uid: tablePlan.user_scenario.uid }
            } else {
                const scenarioKey = JSON.stringify(tablePlan)
                let uid = scheduleScenarios.current.get(scenarioKey)
                if (!uid) {
                    const name = submitDests.length <= 1 ? form.schedule.name?.trim() : ""
                    const saved = await PostFirst<UserScenarioRecord>("scenarios/user", { title: name || tablePlan.target.label || tablePlan.target.table, plan: ScenarioPlanOf(tablePlan) })
                    uid = saved!.uid
                    scheduleScenarios.current.set(scenarioKey, uid)
                    void queryClient.invalidateQueries({ queryKey: ["scenarios", "user"] })
                }
                scenario = { uid }
            }
            await PostFirst("imports/schedules", { scenario, ...sourceTarget, pattern: form.schedule.pattern, timezone: form.schedule.timezone ?? LocalTimeZone() })
            scheduled.current.add(key)
            return null
        } catch (e) {
            const data = (e as AxiosError<{ reason?: string, message?: string }>)?.response?.data
            return data?.reason ? (data.message ? L.with_detail.replace("{text}", ImportErrorText(L, data.reason)).replace("{detail}", data.message) : ImportErrorText(L, data.reason)) : String((e as Error)?.message ?? e)
        }
    }
    /**
     * Registers one whole schedule: keeps a whole scenario (series rules + read settings of all tables) and registers it with the destination table (split name -> table name).
     * The name is the step 3 field, or the zip name if empty. Returns the reason if it could not be registered.
     */
    const registerWhole = async (): Promise<string | null> => {
        if (!urlSource || !form || !wholeSchedule || wholeSchedule.blocked) { return null }
        const { targets: wholeTargets, title } = wholeSchedule
        const key = JSON.stringify(["whole", wholeTargets, form.schedule.pattern])
        if (scheduled.current.has(key)) { return null }
        try {
            let scenario: { uid: string }
            if ("uid" in wholeSchedule.scenario) {
                scenario = { uid: wholeSchedule.scenario.uid }
            } else {
                const scenarioKey = JSON.stringify(wholeSchedule.scenario)
                let uid = scheduleScenarios.current.get(scenarioKey)
                if (!uid) {
                    const saved = await PostFirst<UserScenarioRecord>("scenarios/user", { title: form.schedule.name?.trim() || title || wholeTargets.schema, ...wholeSchedule.scenario })
                    uid = saved!.uid
                    scheduleScenarios.current.set(scenarioKey, uid)
                    void queryClient.invalidateQueries({ queryKey: ["scenarios", "user"] })
                }
                scenario = { uid }
            }
            await PostFirst("imports/schedules", {
                scenario, source: { type: "url", ...urlSource }, targets: wholeTargets, pattern: form.schedule.pattern, timezone: form.schedule.timezone ?? LocalTimeZone(),
            })
            scheduled.current.add(key)
            return null
        } catch (e) {
            const data = (e as AxiosError<{ reason?: string, message?: string }>)?.response?.data
            return data?.reason ? (data.message ? L.with_detail.replace("{text}", ImportErrorText(L, data.reason)).replace("{detail}", data.message) : ImportErrorText(L, data.reason)) : String((e as Error)?.message ?? e)
        }
    }
    /** Registers a schedule after the schema-creating import finishes (returns the reason if it does not finish). */
    const registerAfterSchema = async (plan: ImportPlanInput, importId: string, ready?: boolean): Promise<string | null> =>
        (ready ?? await waitImport(importId)) ? registerSchedule(plan) : L.sync.schedule_after_schema
    /** Treats the created new schemas as existing (so resending after returning to settings does not try to create them again and get schema_exists). Also re-reads the schema list. */
    const schemaCreated = (schema: string) => {
        void queryClient.invalidateQueries({ queryKey: ["imports", "targets"] })
        if (!alive.current) { return }
        setEdit(s => !s.base ? s : {
            base: s.base.create_schema && s.base.schema === schema ? { ...s.base, create_schema: false } : s.base,
            multi: s.multi && { ...s.multi, tables: s.multi.tables.map(t => t.createSchema && t.schema === schema ? { ...t, createSchema: false } : t) },
        })
    }
    /**
     * Files sent without confirming the CRS in step 3 (same as the step 4 warning srid_unconfirmed) and their SRID (the row's SRID for a list, the settings SRID for a single-input file).
     */
    const unconfirmedOf = (g: MultiGroup): UnconfirmedSrid[] => tableIssues.warns.filter(w => w.tableId === g.key && w.code === "srid_unconfirmed").map(w => {
        const srid = w.input ? listGroups.flatMap(x => x.rows).find(x => x.row.input === w.input)?.srid : null
        return {
            input: w.input ?? null,
            srid: srid && (srid.state === "known" || srid.state === "unknown") ? srid.srid ?? null : ParseSrid(form?.geometry.srid ?? ""),
        }
    })
    /** How a table is applied in a whole scenario (scenarioRule and scenarioMatch of BatchResult). */
    const scenarioKeyOf = (g: MultiGroup): Pick<BatchResult, "scenarioRule" | "scenarioMatch"> => {
        const format = g.plan.kind === "table" ? g.plan.format : null
        const facts = tableFactsOf(format ?? "", g.inputs, seriesRulesRef.current?.rules ?? null)
        return { scenarioRule: facts.rule, scenarioMatch: format && facts.columns ? { format, columns: [...facts.columns] } : null }
    }
    /** Items of a result row that are decided before sending. */
    const resultBase = (g: MultiGroup) => ({
        ...scenarioKeyOf(g),
        key: g.key, label: `${g.schema}.${g.table}`, inputs: g.inputs, unconfirmed: unconfirmedOf(g), createdSchema: g.createsSchema ? g.schema : null, usedScenario: g.usedScenario, usedWhole: g.usedWhole,
        shadows: g.dest === "new" ? multi?.tables.find(t => t.id === g.key)?.shadows ?? null : null,
        ...g.dest === "replace" ? { replacedRows: tables.data?.find(t => t.table_schema === g.schema && t.table_name === g.table)?.reltuples ?? null } : {},
    })
    /**
     * Whether it can be a whole schedule. Only checked when a schedule was chosen for a zip list from a URL (otherwise null = not offered).
     * The server's run re-fetches the zip, re-splits with GroupImportSeries and applies the whole scenario's read settings (GroupWholeRun), so one whole schedule is possible only
     * when the screen's current list equals that split. If not, blocked (with a reason) and registration goes back to per table.
     */
    const wholeSchedule = useMemo((): WholeScheduleState | null => {
        if (!listMode || !urlSource || multi?.kind !== "entries" || !base || base.reference || !form?.schedule.enabled || !dests.length) { return null }
        const blocked = (reason: WholeScheduleBlock, items: string[] = []): WholeScheduleState => ({ blocked: { reason, items } })
        if (!WHOLE_SCHEDULE_URL_SERVICES.includes(urlSource.service)) { return blocked("service") }
        if (!PREREAD_FORMATS.includes(base.format) || !prereadSnapshot?.finished) { return blocked("reading") }
        if (_.uniq(dests.map(g => g.schema)).length > 1) { return blocked("schemas") }
        // New tables become replace from the second run on (same as per-table registration). Mixing append and replace cannot be one write mode for the whole.
        const modes = _.uniq(dests.map(g => g.dest === "append" ? "append" : "replace"))
        if (modes.length > 1) { return blocked("modes") }
        const plans = dests.map(g => (p => p.ok && p.plan.kind === "table" ? p.plan : null)(ParseImportPlan(g.plan)))
        if (plans.some(p => !p)) { return blocked("reading") }
        // Series rules are read from state (a ref is not read while rendering; the contents are the same as seriesRulesRef). How it is applied is the same as scenarioKeyOf.
        const rules = seriesRules?.rules ?? null
        const choices: SaveScenarioChoice[] = dests.map((g, i) => {
            const facts = tableFactsOf(base.format, g.inputs, rules)
            return { key: g.key, label: `${g.schema}.${g.table}`, plan: plans[i]!, rule: facts.rule, match: facts.columns ? { format: base.format, columns: [...facts.columns] } : null }
        })
        const { tables, skipped } = WholeScenarioTablesOf(choices)
        if (skipped.length) { return blocked("columns", skipped) }
        // The same split as the server (unchecked files are in the zip too, so include them; only the rule's exclude drops them).
        const mergeSrid = tables.some(t => "transform_srid" in t.plan.geometry && !!t.plan.geometry.transform_srid)
        const files = seriesFilesOfPreread(prereadSnapshot, multi.rows.map(r => r.input), base.format)
        const { groups, excluded } = GroupImportSeries(files, { rules, mergeSrid })
        const skip = new Set(excluded)
        const groupOf = new Map<string, number>()
        const regrouped: string[] = []
        dests.forEach(g => {
            const inputs = _.sortBy(g.inputs)
            const i = groups.findIndex(x => _.isEqual(_.sortBy(x.files.filter(p => !skip.has(p))), inputs))
            if (i < 0) { regrouped.push(`${g.schema}.${g.table}`) } else { groupOf.set(g.key, i) }
        })
        if (regrouped.length) { return blocked("grouping", regrouped) }
        // The server re-applies read settings per group (WholeScenarioTableOf; the earlier one in order wins). If, e.g., two tables have the same columns and another table's read settings
        // match, that table is imported with settings different from step 3 (the destination is looked up by split name so it is right, but the read settings differ). Fine if the read settings are the same.
        const readingOf = (plan: ScenarioTableDef["plan"]) => _.omit(plan, "defaultTable")
        const misread = dests.flatMap((g, k) => {
            const i = WholeScenarioTableOf(tables, tableFactsOf(base.format, g.inputs, rules))
            return i !== null && _.isEqual(readingOf(tables[i].plan), readingOf(ScenarioPlanOf(plans[k]!))) ? [] : [`${g.schema}.${g.table}`]
        })
        if (misread.length) { return blocked("matched", misread) }
        // If read settings also match a group that is not imported (unchecked in step 2), it would go into a new table from the next run.
        const used = new Set(groupOf.values())
        const stray = groups.flatMap((x, i) => {
            const paths = x.files.filter(p => !skip.has(p))
            return !used.has(i) && paths.length && WholeScenarioTableOf(tables, tableFactsOf(base.format, paths, rules)) !== null ? paths : []
        })
        if (stray.length) { return blocked("unchecked", stray) }
        // Two groups with the same split name (different formats) match only one in the destination table.
        const names = dests.flatMap(g => (n => n === null ? [] : [n])(groups[groupOf.get(g.key)!].name))
        if (names.length !== _.uniq(names).length) { return blocked("series", _.uniq(names.filter((n, i) => names.indexOf(n) !== i))) }
        // If an applied whole scenario was used unchanged, refer to that scenario (the same contents are not saved again).
        const reuse = wholeScenario && !wholeScenario.missed.length && plans.every(p => p!.user_scenario?.uid === wholeScenario.uid) ? wholeScenario.uid : null
        const ordered = _.sortBy(dests, g => groupOf.get(g.key)!)
        return {
            blocked: null,
            scenario: reuse ? { uid: reuse } : { tables, series_rules: rules },
            targets: {
                schema: dests[0].schema,
                if_exists: modes[0],
                tables: ordered.map(g => {
                    const key = g.plan.kind === "table" ? g.plan.target.conflict_key : undefined
                    return { series: groups[groupOf.get(g.key)!].name, table: g.table, ...key ? { conflict_key: key } : {} }
                }),
            },
            title: FileStem(preview?.file.name ?? ""),
        }
    // The whole zip is re-split, so it is not built on every render (do not move it on every keystroke in step 3's field). tableFactsOf is rebuilt on every render (its contents are only preread and the kind of multi).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [listMode, urlSource, multi, base, form?.schedule.enabled, dests, prereadSnapshot, seriesRules, wholeScenario, preview?.file.name])
    /** Registers a whole schedule (when "one for the whole" is chosen in step 3 and a whole schedule is possible; one registration for everything). */
    const registersWhole = !!wholeSchedule && !wholeSchedule.blocked && form?.schedule.whole !== false
    const submit = async () => {
        if (!canSubmit || !preview) { return }
        setSubmitError(null)
        setUpload(0)
        if (!listMode) {
            const [g] = dests
            try {
                // Importing from a URL does not send the file (the server fetches from the URL). For formats the server reads, use the uploaded item.
                // Otherwise use the item uploaded in the background (send what is missing here).
                const set = usesUploadSet ? uploadSetOf(preview.file) : null
                const needs = set && uploadNeedsOf(planInputsOf(g.plan))
                if (set) { await set.sync(needs, false) }
                const uploads = set?.uploadsFor(needs) ?? []
                const source = urlSource ? null : set ? uploads.map(upload => ({ upload, uses: 1 })) : staged?.file === preview.file ? staged : preview.file
                set?.hold(uploads)
                const id = await submitImport(g.plan, source, setUpload).catch(e => { set?.unhold(uploads); throw e })
                // Uploaded items used by an import are not deleted (the server moved them to the import's temp directory). The sample for a URL is deleted.
                if (set) { set.release(uploads, []) }
                else if (source === staged) { stagedRef.current = null }
                else { replaceStaged(null) }
                // Schedule (Sync tables): registers the same plan. If registration fails the import still proceeds (shown on screen).
                // When creating a new schema, register after the import finishes (after moving to the result screen).
                if (g.createsSchema) {
                    setScheduleError(null)
                    if (urlSource && form?.schedule.enabled) { void registerAfterSchema(g.plan, id).then(err => { if (alive.current) { setScheduleError(err) } }) }
                } else {
                    setScheduleError(await registerSchedule(g.plan))
                }
                const unconfirmed = unconfirmedOf(g)
                setSingleUnconfirmed(unconfirmed.length ? { importId: id, srid: unconfirmed[0].srid } : null)
                // A file to which a whole scenario was applied is not the overwrite default of a single table's "save as scenario" on the job screen (overwriting would turn it back into one table).
                setSingleUsedScenario(g.usedScenario && !g.usedWhole ? { importId: id, uid: g.usedScenario } : null)
                markAiDraft(id, aiDraftRef.current?.tableId ?? null)
                setLastSubmitted(id)
                setImportId(id)
            } catch (e) {
                setSubmitError(SubmitErrorOf(L, e))
            } finally {
                setUpload(null)
            }
            return
        }
        const set = usesUploadSet ? uploadSetOf(preview.file) : null
        const source = urlSource || set ? null : staged?.file === preview.file ? staged : new ImportUpload(preview.file)
        if (source && source === staged) { stagedRef.current = null }
        const prevResults = results
        const sent: BatchResult[] = []
        setScheduleError(null)
        const scheduleErrors: string[] = []
        // Send the schema-creating import first (the rest keep their order). Per new schema, whether the creating import has finished.
        // After returning from step 5, only the chosen tables.
        const ordered = [...submitDests.filter(g => g.createsSchema), ...submitDests.filter(g => !g.createsSchema)]
        const schemaReady = new Map<string, boolean>()
        const schedules = !!urlSource && !!form?.schedule.enabled
        // Sets of uploaded items: the item holding each table's inputs (send what is missing here), and the number of remaining plans that will use each.
        const needsOf = new Map(ordered.map(g => [g.key, set ? uploadNeedsOf(planInputsOf(g.plan)) : null]))
        if (set) {
            try {
                await set.sync(ordered.some(g => !needsOf.get(g.key)) ? null : ordered.flatMap(g => needsOf.get(g.key) ?? []), false)
            } catch (e) {
                setSubmitError(SubmitErrorOf(L, e))
                setUpload(null)
                return
            }
        }
        const uploadsOf = new Map(ordered.map(g => [g.key, set?.uploadsFor(needsOf.get(g.key) ?? null) ?? []]))
        const usesLeft = new Map<ImportUpload, number>()
        uploadsOf.forEach(us => us.forEach(u => usesLeft.set(u, (usesLeft.get(u) ?? 0) + 1)))
        set?.hold([...usesLeft.keys()])
        /** Uploaded items left over (that plans which could not start or were not sent would have used; deleted from the server at the end). */
        const leftover = new Set<ImportUpload>()
        try {
            for (const [i, g] of ordered.entries()) {
                const label = `${g.schema}.${g.table}`
                const mine = uploadsOf.get(g.key) ?? []
                const uses = mine.map(upload => ({ upload, uses: usesLeft.get(upload) ?? 1 }))
                mine.forEach(u => usesLeft.set(u, (usesLeft.get(u) ?? 1) - 1))
                if (g.needsSchema && !schemaReady.get(g.schema)) {
                    sent.push({ ...resultBase(g), importId: null, error: L.multi.schema_failed })
                    mine.forEach(u => leftover.add(u))
                    continue
                }
                try {
                    const id = await submitImport(g.plan, set ? uses : source, setUpload, { uses: ordered.length - i, label: `${preview.file.name} → ${label}` })
                    sent.push({ ...resultBase(g), importId: id, error: null })
                    markAiDraft(id, g.key)
                    let scheduleError: string | null
                    if (g.createsSchema) {
                        // Before sending the rest into the same schema and before registering a schedule, wait for the schema to be created.
                        let ready = true
                        if (schedules || ordered.some(x => x.needsSchema && x.schema === g.schema)) {
                            setWaitingSchema(true)
                            ready = await waitImport(id)
                            setWaitingSchema(false)
                        }
                        schemaReady.set(g.schema, ready)
                        if (ready) { schemaCreated(g.schema) }
                        // A whole schedule is registered once, after everything has been sent.
                        scheduleError = registersWhole ? null : await registerAfterSchema(g.plan, id, ready)
                    } else {
                        scheduleError = registersWhole ? null : await registerSchedule(g.plan)
                    }
                    // A schedule is registered per target with the same interval (the import proceeds even if registration fails).
                    if (scheduleError) { scheduleErrors.push(L.labeled.replace("{label}", label).replace("{text}", scheduleError)) }
                } catch (e) {
                    const err = SubmitErrorOf(L, e)
                    const issues = err.issues.slice(0, 3).map(x => ImportIssueText(L, x, form?.columns ?? []))
                    sent.push({ ...resultBase(g), importId: null, error: [err.reason ? ImportErrorText(L, err.reason) : L.errors.submit_failed, err.message, ...issues].filter(Boolean).join(" ") })
                    mine.forEach(u => leftover.add(u))
                    if (g.createsSchema) { schemaReady.set(g.schema, false) }
                }
            }
            // Whole schedule: only when all tables were sent and the new schemas were created (do not put tables that could not be sent into the destination table).
            // When only some are resent from step 5, also look at the previous results of tables not resent (do not register if a table is still failed from before).
            if (registersWhole) {
                const sentKeys = new Set(sent.map(r => r.key))
                const failed = sent.some(r => r.error) || (prevResults ?? []).some(r => r.error && !sentKeys.has(r.key) && dests.some(g => g.key === r.key))
                const error = failed ? L.sync.whole_not_sent
                    : [...schemaReady.values()].some(ready => !ready) ? L.sync.schedule_after_schema
                        : await registerWhole()
                if (error) { scheduleErrors.push(error) }
            }
        } finally {
            setWaitingSchema(false)
            if (scheduleErrors.length && alive.current) { setScheduleError(scheduleErrors.join(" / ")) }
            if (source && sent.some(r => r.error)) { await source.cancel() }
            // Used-up items are dropped (the server deletes them) and leftovers are deleted from the server. On re-import, only the chosen tables' parts are cut out again and sent.
            set?.release([...new Set([...uploadsOf.values()].flat())], [...leftover])
            // The item uploaded as a URL sample is used for the preview when returning from the result screen to settings, so it is not deleted here (deleted on re-choosing or closing the screen).
            setUpload(null)
        }
        if (!alive.current) { return }
        // Replace the entries of re-imported tables (in table order; results of deleted tables stay at the end).
        const sentKeys = new Set(sent.map(r => r.key))
        const order = dests.map(g => g.key)
        setResults(_.sortBy([...(prevResults ?? []).filter(r => !sentKeys.has(r.key)), ...sent], r => (k => k < 0 ? order.length : k)(order.indexOf(r.key))))
        setResultRules(seriesRulesRef.current?.rules ?? null)
        setResultsOpen(true)
        setRetrySkip(null)
    }
    /**
     * Returns from the result screen to settings. The uploaded file used by an import of a server-read format is gone (the server uses it up and deletes it; failures were deleted above),
     * so upload it again and rebuild the preview (settings stay; resending and switching the shown input use the new upload).
     */
    const backToSettings = (tableId?: string) => {
        setResultsOpen(false)
        // Step 5 to step 4: let the user choose the tables to import. By default only failed tables are chosen. Choose tableId (the "Fix" on a failed row) or the first failure.
        if (results) {
            setRetrySkip(results.filter(r => resultOf(r.key)?.state !== "failed").map(r => r.key))
            const focus = tableId ?? results.find(r => resultOf(r.key)?.state === "failed")?.key
            if (focus && multi?.tables.some(t => t.id === focus)) { selectTable(focus) }
        }
        if (!preview || !staged || stagedRef.current === staged) { return }
        const server = new ImportUpload(preview.file)
        replaceStaged(server)
        setRead(null)
        setPreview(new ImportPreview(preview.file, serverPreviewSource(server)))
    }

    /** Step 4 to the step 5 results (view without re-importing; a list shows the previous results, a single-input file the last sent job). */
    const showResults = () => {
        if (listMode && results) { setResultsOpen(true); setRetrySkip(null); return }
        if (lastSubmitted) { setImportId(lastSubmitted) }
    }
    const again = () => {
        setDetailSel(null)
        replaceStaged(null)
        closeUploadSet()
        clearResults()
        setPreview(null)
        setRaster(null)
        setReaderRaster(null)
        setEntryPage(null)
        setEntryForm(INITIAL_ENTRY_FORM)
        setReferenceForm(INITIAL_REFERENCE_FORM)
        setSeriesRules(null)
        setPendingScenario(null)
        setScenarioMissed(null)
        setAiDraft(null)
        setPicked(null)
        setEdit({ base: null, multi: null })
        setRead(null)
        setImportId(null)
        setFileSelection(null)
        setStepState({ step: "drop", reached: "drop" })
    }

    // ---- Putting the step in the URL: keep ?step= in the URL in sync with the shown step ----
    // A URL changed by back / forward is copied to the step (if the step is unreachable the URL is replaced with the current step). A step changed by an action is pushed to the URL (so back goes one step at a time).
    // For entries without steps (URL, open data, raster), and when no file is open (reload, choosing another file), ?step= is removed (back to the entry).
    // When returning from a job (/import/:id) it is replaced with the current step (onJob, which goes back to /import, has no ?step=).
    // Writing to the URL is done in the effect below; a URL changed from outside is copied to the screen in the router subscription further below
    // (setState in a callback, not inside an effect; react-hooks/set-state-in-effect).
    const usesSteps = !!preview && !urlSource && !raster
    const shownStep: ImportStep = !usesSteps ? "drop" : batch ? "done" : stepState.step
    const stepSyncRef = useRef({ url: urlStep, shown: shownStep, job: importId })
    useEffect(() => {
        const last = stepSyncRef.current
        stepSyncRef.current = { url: urlStep, shown: shownStep, job: importId }
        if (importId || urlStep === shownStep) { return }
        if (last.job || !usesSteps) { onStep(shownStep, true); return }
        // Changed from outside: handled by the router subscription
        if (urlStep !== last.url) { return }
        if (shownStep !== last.shown) { onStep(shownStep, false) }
    })

    // ---- Putting the detail panel's open state in the URL: opening pushes ?detail=1, back closes it, forward reopens the last one opened.
    // The close button is the same as back (undoes what was pushed; opening and closing does not grow the history). Changing files inside the panel does not push.
    // Changing steps drops detail in the step's URL (main/index.tsx), so here only the open panel is closed (during render, below).
    const panelOpen = listMode && shownStep === "dest" && !!detailSel
    const [detailStep, setDetailStep] = useState(shownStep)
    if (shownStep !== detailStep) {
        setDetailStep(shownStep)
        if (detailStep === "dest" && detailSel) { setDetailSel(null) }
    }
    const lastDetailRef = useRef(detailSel)
    const detailSyncRef = useRef({ url: urlDetail, open: panelOpen, step: shownStep })
    useEffect(() => {
        const last = detailSyncRef.current
        detailSyncRef.current = { url: urlDetail, open: panelOpen, step: shownStep }
        if (detailSel) { lastDetailRef.current = detailSel }
        if (shownStep !== last.step) { return }
        if (urlDetail === panelOpen) { return }
        // Changed from outside: handled by the router subscription
        if (urlDetail !== last.url) { return }
        if (panelOpen && !last.open) { onDetail(true, false) }
        else if (!panelOpen && last.open && urlDetail) { onDetail(false, false) }
    })

    // ---- Copying a URL changed from outside (back / forward, links to /import) to the screen ----
    // The router calls this after every navigation; only a step or detail that changed since the last call and differs from the screen is copied.
    // Our own writes (onStep, onDetail) match the screen, so they change nothing here.
    const urlSeenRef = useRef({ step: urlStep, detail: urlDetail })
    const onUrlChangedRef = useRef<(step: ImportStep, detail: boolean) => void>(() => {})
    useLayoutEffect(() => {
        onUrlChangedRef.current = (step, detail) => {
            const last = urlSeenRef.current
            urlSeenRef.current = { step, detail }
            if (importId || !usesSteps) { return }
            if (step !== last.step && step !== shownStep) {
                const can = step === "done" ? listMode && !!results
                    : StepIndex(step) <= StepIndex(stepState.reached) && !(step === "files" && SkipsFileStep(preview.file))
                if (!can) {
                    onStep(shownStep, true)
                } else if (step === "done") {
                    showResults()
                } else {
                    if (batch) { backToSettings() }
                    setStepState(st => ({ ...st, step }))
                }
            }
            if (detail !== last.detail && detail !== panelOpen) {
                if (!detail) { setDetailSel(null) }
                else if (shownStep === "dest" && listMode && lastDetailRef.current) { setDetailSel(lastDetailRef.current) }
                else { onDetail(false, true) }
            }
        }
    })
    const router = useRouter()
    useEffect(() => router.subscribe("onResolved", () => {
        const match = router.state.matches.find(m => m.routeId === "/import")
        if (!match) { return }
        const search = match.search as { step?: ImportStep, detail?: 1 }
        onUrlChangedRef.current(search.step ?? "drop", search.detail === 1)
    }), [router])

    // ---- Map notes ----
    const notices: string[] = []
    // For xy / wkt with no column chosen yet, show only the error in the settings field.
    if (form?.geometry.mode === "none") { notices.push(L.map.no_geometry) }
    // When a Shapefile has no .prj, say so (it means the same as "SRID unknown", so show only one of them).
    else if (needsSrid) { notices.push(shownResult?.probe.hasPrj === false && geometry.type === "native" ? L.hints.shp_no_prj : L.map.no_srid) }
    // Choosing and confirming a candidate is shown on the right of the map dialog (here is only how to read the map).
    if (ghosts?.features.length) { notices.push(L.map.ghosts_outline) }
    if (assist.features?.invalid) { notices.push(FormatText(L.map.invalid, { n: assist.features.invalid })) }
    if (assist.featuresError) { notices.push(L.map.failed.replace("{message}", assist.featuresError)) }
    if (assist.features?.approx && geometry.type !== "none") { notices.push(L.map.approx.replaceAll("{srid}", String(geometry.srid ?? ""))) }

    // ---- Map dialog ----
    /** Re-picking a CRS that was determined from the file (not confirmed yet). */
    const fileSridPending = form?.geometry.mode === "native" && !!fileSrid.srid && !!form.geometry.srid && !form.geometry.sridConfirmed
    /** Opens the map dialog. input: show that file first (the input whose CRS is being set). */
    const openMap = (input?: string) => {
        if (input) { previewInput(input) }
        setMapFor(preview)
    }
    // Remember the settings at the time it was opened (in the render after the file was shown again; added during render).
    if (mapOpen && preview && base && mapStart?.preview !== preview) {
        setMapStart({ preview, geometry: base.geometry, owner: activeRows?.owner.id ?? null, override: activeRows?.owner.override ?? null })
    }
    if (!mapOpen && mapStart) { setMapStart(null) }
    /**
     * Closes. If closed without confirming, drops the candidate chosen in the dialog and goes back to the CRS at the time it was opened (a previously confirmed value stays.
     * Re-picking a CRS determined from the file works the same way. Confirming saves it).
     */
    const closeMap = () => {
        const start = mapStart?.preview === preview ? mapStart : null
        if (start) {
            const geometryOf = (cur: MultiOverride | null): MultiOverride | null => {
                if (start.override?.geometry) { return { ...cur, geometry: start.override.geometry } }
                const rest = _.omit(cur ?? {}, ["geometry"]) as MultiOverride
                return _.isEmpty(rest) ? null : rest
            }
            setEdit(s => !s.base ? s : {
                base: { ...s.base, geometry: start.geometry },
                multi: s.multi && start.owner ? { ...s.multi, tables: s.multi.tables.map(t => t.id === start.owner ? { ...t, override: geometryOf(t.override) } : t) } : s.multi,
            })
        }
        setMapFor(null)
    }
    /**
     * Confirms the shown file's CRS with the candidate currently chosen (the warning in the list becomes a check). Closes the dialog.
     * If the CRS stays the one determined from the file (not re-picked), closes without changing anything.
     */
    const confirmSrid = () => {
        if (form?.geometry.srid) { update(f => ({ ...f, geometry: { ...f.geometry, sridConfirmed: true } })) }
        setMapFor(null)
    }
    const shownSrid = geometry.type !== "none" ? geometry.srid : null
    /**
     * Other files that can be overlaid in the map dialog (checked rows other than the shown input). Read settings and geometry construction are those of the input's target.
     * Not re-read if the key (read settings + construction) is the same (changing SRID or columns changes the position, so it is re-read). For formats that detect per input, the SRID is the row's.
     */
    const readTargetsOf = useCallback((g: (typeof listGroups)[number], except: string | null) => {
        if (!base || !multi) { return [] }
        const labels = new Map((multiInputs?.inputs ?? []).map(i => [i.name, i.label]))
        const f = editingOf(base, g.owner.override, perInput)
        return g.rows.filter(x => x.row.checked && x.row.input !== except).map(({ row, srid }) => {
            const read = WithInputReads(f, row.reads)
            const input = multi.kind === "layers" ? { ...read, layer: row.input } : { ...read, entry: row.input }
            const rowSrid = srid.state === "known" || srid.state === "unknown" ? srid.srid : null
            const shaped = perInput && f.geometry.mode === "native" ? { ...input, geometry: { ...input.geometry, srid: rowSrid ? String(rowSrid) : "" } } : input
            const options = previewOptionsOf(shaped)
            const geometry = PreviewGeometryOf(shaped, null)
            // Do not read ones whose position is undetermined (construction not decided, or no SRID). The SRID of native is decided after reading the file's value.
            const placeable = geometry.type !== "none" && (geometry.type === "native" || !!geometry.srid)
            return { input: row.input, label: labels.get(row.input) ?? row.input, key: JSON.stringify([options, geometry]), options, geometry, placeable }
        })
    }, [base, multi, multiInputs, perInput])
    const overlayTargets = useMemo(() => listMode ? listGroups.flatMap(g => readTargetsOf(g, previewing)) : [], [listMode, listGroups, readTargetsOf, previewing])
    /**
     * The whole table (merged tables): read settings and construction of the selected target's checked files (the shown one too; same as overlayTargets).
     * With two or more, the output table and map in the tab below the detail cover the whole table.
     */
    const tableTargets = useMemo(() => {
        const g = listMode ? listGroups.find(x => x.key === activeRows?.key) : undefined
        return g ? readTargetsOf(g, null) : []
    }, [listMode, listGroups, activeRows?.key, readTargetsOf])
    /** Whether the tab below the detail panel is showing the whole table (output table and map; not read while not shown; set by Views in detail_view.tsx). */
    const [tableView, setTableView] = useState<"out" | "map" | null>(null)
    const tableWide = tableTargets.length > 1
    // Also remember the shown input's features (so moving to another input overlays them without re-reading). Added during render when the features are new (no setState in an effect).
    const shownOverlayKey = options && listMode ? JSON.stringify([options, PreviewGeometryOf(form!, null)]) : ""
    const cached = overlayCache?.preview === preview ? overlayCache.map : null
    if (preview && shownOverlayKey && assist.features && cached?.get(shownOverlayKey) !== assist.features) {
        setOverlayCache({ preview, map: new Map(cached ?? []).set(shownOverlayKey, assist.features) })
    }
    // While the dialog is open, read unread ones one at a time in the background (DuckDB has one connection; it slots in between re-reads of the shown input and candidate calculations).
    // While viewing the whole table's map, read that table's files (built from the first rows put into DuckDB by preread).
    const tableInputs = new Set(tableWide && tableView === "map" ? tableTargets.map(t => t.input) : [])
    const nextOverlay = mapOpen || (fixOthers && stepState.step === "dest") ? overlayTargets.find(t => t.placeable && !cached?.has(t.key)) ?? null
        : overlayTargets.find(t => tableInputs.has(t.input) && t.placeable && !cached?.has(t.key)) ?? null
    useEffect(() => {
        if (!preview || !nextOverlay) { return }
        const { key } = nextOverlay
        preview.overlayFeatures(nextOverlay.options, nextOverlay.geometry)
            .catch(e => { console.warn("IMPORT_OVERLAY", nextOverlay.input, e); return "failed" as const })
            // Keep them even if reading finishes after closing (the same key gives the same features).
            .then(f => setOverlayCache(c => ({ preview, map: new Map(c?.preview === preview ? c.map : []).set(key, f) })))
        // Only when the key changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [preview, nextOverlay?.key])
    /** Other files in the map dialog (only ones that could be read can be chosen; the reason is shown in a tooltip). */
    const overlayFiles = useMemo(() => overlayTargets.map(t => {
        if (!t.placeable) { return { input: t.input, label: t.label, state: "no_position" as const, features: null } }
        if (!cached?.has(t.key)) { return { input: t.input, label: t.label, state: "loading" as const, features: null } }
        const features = cached.get(t.key) ?? null
        if (features === "failed") { return { input: t.input, label: t.label, state: "failed" as const, features: null } }
        return { input: t.input, label: t.label, state: features ? "ready" as const : "no_position" as const, features }
    }), [overlayTargets, cached])
    // Address precision: for each geocode table, build GEOCODE_COARSE_SAMPLE sample addresses, spread evenly over files, from the first rows of all files (put into DuckDB by preread),
    // match them with POST /imports/geocode and count addresses that matched only to the municipality or were not found (the table's yellow issue).
    // Only geocode tables build read settings (re-renders are frequent during preread, so others are not built).
    const geocodeTargetsKey = useMemo(() => JSON.stringify((listMode && base
        ? listGroups.filter(g => (g.owner.override?.geometry ?? base.geometry).mode === "geocode")
            .map(g => ({ key: g.key, f: editingOf(base, g.owner.override, perInput), parts: readTargetsOf(g, null).map(t => t.options) }))
        : form?.geometry.mode === "geocode" && options && dests[0] ? [{ key: dests[0].key, f: form, parts: [options] }] : [])
        .flatMap(t => t.f.geometry.mode === "geocode" && (t.f.geometry.sources ?? []).length > 0 && t.parts.length > 0
            ? [{ key: t.key, sig: JSON.stringify([t.f.geometry.geocoder || DefaultGeocoderId(), t.f.geometry.sources, t.parts]) }]
            : [])), [listMode, base, listGroups, perInput, readTargetsOf, form, options, dests])
    useEffect(() => {
        const wanted = JSON.parse(geocodeTargetsKey) as { key: string, sig: string }[]
        if (!preview || !wanted.length) { return }
        let cancelled = false
        void (async () => {
            for (const { key, sig } of wanted) {
                if (cancelled) { return }
                const [geocoderId, sources, parts] = JSON.parse(sig) as [string, string[], PreviewOptions[]]
                const geocoder = GeocoderFor(geocoderId)
                if (!geocoder) { continue }
                try {
                    const values = await preview.tableJoinedValues(parts, sources, GEOCODE_COARSE_SAMPLE)
                    if (cancelled || !values.length) { continue }
                    const rows = await PostRows<{ level: string | null }>("imports/geocode", { geocoder: geocoder.id, values }) ?? []
                    const report = new Set(GeocodeReportLevels(geocoder))
                    const found = rows.filter(r => r.level !== null)
                    const m = found.filter(r => report.has(r.level!)).length
                    if (!cancelled) { setGeocodeCoarse(c => new Map(c).set(key, { sig, n: found.length, m })) }
                } catch (e) {
                    console.warn("IMPORT_GEOCODE_COARSE", key, e)
                }
            }
        })()
        return () => { cancelled = true }
        // Only when the key (table, geocoder, address column, read settings) changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [preview, geocodeTargetsKey])

    /** Features of files not shown on the whole-table map (only ones that could be read; the shown file is assist.features), and whether reading is in progress. */
    const tableOthers = useMemo(() => {
        if (!tableWide || tableView !== "map") { return null }
        const others = tableTargets.filter(t => t.input !== previewing && t.placeable)
        const features = others.flatMap(t => { const f = cached?.get(t.key); return f && f !== "failed" ? f.fc.features : [] })
        return { fc: { type: "FeatureCollection" as const, features }, loading: others.some(t => !cached?.has(t.key)) }
    }, [tableWide, tableView, tableTargets, previewing, cached])
    /** The whole-table grid (up to TABLE_GRID_ROWS rows spread evenly over files; column normalization and format specs are the same as the shown table). */
    const tableGridKey = tableWide && tableView === "out" ? JSON.stringify([tableTargets.map(t => t.options), normalizeKey, dateFormatKey]) : ""
    const [tableGrid, setTableGrid] = useState<{ key: string, columns: PreviewColumn[], rows: unknown[][], total: number } | null>(null)
    useEffect(() => {
        if (!preview || !tableGridKey) { return }
        let cancelled = false
        const [parts] = JSON.parse(tableGridKey) as [PreviewOptions[]]
        const { normalize, dateFormats } = gridFormatsOf(normalizeKey, dateFormatKey, shownResult)
        preview.tableGridRows(parts, TABLE_GRID_ROWS, normalize, dateFormats)
            .then(r => { if (!cancelled) { setTableGrid({ key: tableGridKey, ...r }) } })
            .catch(e => console.warn("IMPORT_TABLE_GRID", e))
        return () => { cancelled = true }
        // Only when the key (read settings, normalization, format specs) changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [preview, tableGridKey])
    const tableGridShown = tableGrid && tableGrid.key === tableGridKey ? tableGrid : null
    const tableGridColumns = useMemo<QueryColumn[]>(() => (tableGridShown?.columns ?? []).map(c => {
        const type = columnTypes.get(c.name) ?? c.inferred
        return { name: c.name, type: c.geometry ? c.duckType : `${type} (${c.duckType})`, type_oid: 0, kind: gridKind(type) }
    }), [tableGridShown, columnTypes])
    const tableWideView = {
        wide: tableWide, files: tableTargets.length, view: tableView, setView: setTableView,
        grid: tableGridShown ? { columns: tableGridColumns, rows: tableGridShown.rows, total: tableGridShown.total, key: tableGridShown.key } : null,
        others: tableOthers,
    }
    /**
     * CRS hints: the CRSs of other files of the same import (determined from the file or confirmed). Shown only as a guide; never decided automatically.
     */
    const sridHints = useMemo(() => {
        const by = new Map<number, string[]>()
        const labelOf = new Map((multiInputs?.inputs ?? []).map(i => [i.name, i.label]))
        for (const { row, srid } of listGroups.flatMap(g => g.rows)) {
            if (row.input === previewing) { continue }
            const n = srid.state === "known" ? srid.srid : srid.state === "unknown" && row.sridConfirmed ? srid.srid : null
            if (n) { by.set(n, [...by.get(n) ?? [], labelOf.get(row.input) ?? row.input]) }
        }
        return [...by.entries()].map(([srid, inputs]) => ({ srid, inputs }))
    }, [listGroups, multiInputs, previewing])
    /**
     * State of the shown file's CRS (shows what was decided automatically; it is not called "recommended").
     * Shown on the location row at the right and the head of the map dialog.
     */
    const shownRow = listGroups.flatMap(g => g.rows).find(x => x.row.input === previewing)
    const sridStatus = !form || form.geometry.mode === "none" || form.reference ? null
        : shownRow?.srid.state === "probing" ? { kind: "probing" as const, srid: null }
            : confirmNeeded ? { kind: "confirm" as const, srid: shownSrid }
                : needsSrid ? { kind: "undecided" as const, srid: null }
                    : shownSrid ? {
                        kind: form.geometry.sridConfirmed ? "confirmed" as const : form.geometry.mode === "native" && !form.geometry.srid ? "file" as const
                            : fileSridPending ? "selected" as const : "guessed" as const,
                        srid: shownSrid,
                    } : null

    return {
        // Global
        targets, tables, preview, staged, stagedProgress, picked, urlSource, raster, rasterForm, updateRasterForm, readerRaster,
        entryPage, setEntryPage, entryForm, setEntryForm, chooseFromEntry, referenceForm, setReferenceForm, dropError, setDropError, choose, startRaster, again, submitted, setImportId,
        // AI import draft
        aiDraft, startDraft, closeDraft, cancelDraft, dropDraftSchedule, submittedFromEntry,
        // Series merge rules
        seriesRules, seriesRulesRemoved, loadSeriesRules, resultRules,
        // Preread, steps and the step 2 selection
        // Leaving step 1 waits for the existing table list and the AI auto-translation.
        preread: prereadSnapshot, tablesReady: tableList !== undefined && (!preview || !!fileTranslation), step: stepState.step, reachedStep: stepState.reached, goStep, fileSelection: fileSelection && fileSelection.file === preview?.file ? fileSelection.inputs : null, selectFiles,
        // Step 3: filling in missing information
        hintNotice, closeHintNotice: () => setHintNotice(false), tryFileSql,
        fileFixOf, confirmFileEncoding, confirmFileSrid, deferFilePosition, markSridAfter, fixOthers, setFixOthers,
        // Step 4: import confirmation and detailed settings
        detailSel, setDetailSel, detailTab, setDetailTab, detailFocus, focusIssue, selectTable, selectFile, addTable, addExistingTable, removeTable, patchEmptyTable, renameDest, resetTables, tableIssues,
        prereadFactsOf, sridOpen, destFormOf,
        // Read and the shown input
        form, update, snake: shownSnake, setSnake, changeSnake, keepLabels: shownKeepLabels, setKeepLabels, aliases, translated, dismissAlias, fixedNames, read, readKey, reading, result, shownResult, options, shownReads,
        gridColumns, gridRows, rawRows, gridHeaderParts, gridSubLabels, sample, samplesOf, fileSrid, geometry, assist, needsSrid, confirmNeeded, ghosts, notices,
        assistReasons, presets, referenceFile, applyReference, cancelReference, valuesOf,
        // Scenarios: candidates among saved scenarios, apply, cancel, edited or not; preread candidates and the step 1 selection; confirmation of a pack's license
        userScenarioMatches, applyUserScenario, cancelUserScenario, userScenarioEdited, prereadScenarios, scenarioMissed, closeScenarioMissed: () => setScenarioMissed(null),
        wholeCandidates, wholeScenario, applyWholeLater, cancelWholeScenario,
        needsLicenseConfirm, licenseConfirmed, setLicenseConfirmed, previewing, previewInput, sridStatus,
        // Map dialog
        mapOpen, openMap, closeMap, confirmSrid, overlayFiles, sridHints, fileSridPending,
        // Whole-table grid and map
        tableWideView,
        // "This is fine" for address precision
        acceptGeocode,
        // Settings of the target of a single-input file
        exists, existing, columnDiff, validation, issue,
        // The list and targets (active: the selected target)
        multi, setMultiRows, multiInputs, listMode, existingTables, externalSchemas, probes, keyOptions, listGroups, active: activeRows, activeGroup, confirmKeys,
        selectDest, resetActive, checkInput, setInputReads, moveInput, changeListSnake, dests,
        // Bulk settings
        checkInputs, snakeOf, keepLabelsOf, setTablesNaming, translateTablesColumns, changeListKeepLabels, setTablesTo4326, setInputsEncoding, gatherInputs,
        // Table name and write mode of the selected target
        base, target, setTargetTable, setTargetSchema, renameTargetSchema, newSchemas, setTargetIfExists, setTargetWrite, externalDetail, scheduleAppendNoKey,
        setTargetKeys, freeTableName, applyAssist,
        // Sending and results
        canSubmit, submit, upload, sendProgress, submitError, scheduleError, waitingSchema, batch, backToSettings, wholeSchedule, registersWhole,
        // Step 5 results and re-import
        submitDests, resultOf, retrySkip, transformErrorShown, setRetryTable, showResults, hasResults: listMode ? !!results : !!lastSubmitted, singleUnconfirmed, singleUsedScenario,
    }
}

export type ImportState = ReturnType<typeof useImportState>

/** Renames columns (snake_case toggle). Columns renamed by hand are renamed too. list: the name when importing from a list (just lowercased). */
const renameColumns = (form: ImportFormState, result: PreviewResult, snake: boolean, list: boolean) => {
    const fresh = InitialColumns(result.columns, form.format, snake, form.geometry.column, list)
    const byName = new Map(fresh.map(c => [c.source, c.name]))
    return form.columns.map(c => ({ ...c, name: byName.get(c.source) ?? c.name }))
}

/**
 * Renaming when lowercasing of column names changes (also used for tables with no read result): only columns whose names are still the default are renamed to the new style
 * (columns renamed by hand stay; the naming is MultiDefaultColumnName = same as the list's column names).
 */
const relabelColumns = (columns: ColumnSetting[], from: boolean, to: boolean) =>
    columns.map(c => c.name === MultiDefaultColumnName(c.source, from) ? { ...c, name: MultiDefaultColumnName(c.source, to) } : c)

/**
 * Reflects a re-read result into the screen state. If the source columns change, rebuilds the column settings (settings of the same source column stay),
 * and decides the default geometry (native if the file has geometry). For an xlsx whose header is not on row 1, spans several rows, or has excluded rows, puts in the guessed range,
 * header rows and excluded rows (which causes a re-read, rebuilding the column settings with the columns built from the header).
 * If the geometry setting points at a column that no longer exists (transform, header change), goes back to native if the file has geometry, otherwise none.
 */
const adopt = (form: ImportFormState, result: PreviewResult, snake: boolean, list: boolean): ImportFormState => {
    let next = form
    const sources = result.columns.filter(c => !c.geometry).map(c => c.name)
    if (sources.join("\u0000") !== form.columns.map(c => c.source).join("\u0000")) {
        const kept = new Map(form.columns.map(c => [c.source, c]))
        next = {
            ...next,
            columns: InitialColumns(result.columns, form.format, snake, form.geometry.column, list).map(c => kept.get(c.source) ?? c),
            // Drop lookup columns whose source column is gone.
            lookups: form.lookups.filter(l => sources.includes(l.source)),
        }
    }
    const hasNative = result.columns.some(c => c.geometry)
    const g = next.geometry
    const missing = (n: string | null | undefined) => !!n && !sources.includes(n)
    const stale = (g.mode === "xy" && (missing(g.x) || missing(g.y)))
        || (SOURCE_GEOMETRY_MODES.includes(g.mode) && missing(g.source))
        || (g.mode === "geocode" && (g.sources ?? []).some(missing))
    if (stale) {
        next = { ...next, geometry: { ...g, mode: hasNative ? "native" : "none", auto: hasNative, x: null, y: null, source: null, sources: [] } }
    }
    if (hasNative && form.columns.length === 0 && next.geometry.mode === "none") {
        next = { ...next, geometry: { ...next.geometry, mode: "native", auto: true } }
    }
    if (!hasNative && next.geometry.mode === "native") {
        next = { ...next, geometry: { ...next.geometry, mode: "none" } }
    }
    const p = result.probe
    // A region pack reader (Kiban Chizu Joho) names the table from its type on the first read (re-choosing the type is in settings.tsx).
    const readerLayer = form.layer ?? p.layers[0]?.name
    const readerTable = readerLayer ? ReaderTableName(form.format, readerLayer) : null
    if (readerTable && form.columns.length === 0) {
        // The type also goes into the plan (without it, a zip holding several types would fail on import with layer_not_found).
        next = { ...next, table: readerTable, layer: readerLayer }
    }
    if (form.format === "xlsx" && p.suggestedRange && !form.range && form.header_rows === "" && form.columns.length === 0) {
        next = { ...next, range: p.suggestedRange, header_rows: String(p.suggestedHeaderRows ?? 1), exclude_rows: p.suggestedExcludeRows }
    }
    // For a CSV / TSV whose header looks like two or more rows (e-Stat statistics tables, etc.), build it with that many rows from the start (changeable with "Header").
    if (TEXT_FORMATS.includes(form.format) && (p.suggestedHeaderRows ?? 1) > 1 && form.header_rows === "" && form.columns.length === 0) {
        next = { ...next, header_rows: String(p.suggestedHeaderRows) }
    }
    return next
}
