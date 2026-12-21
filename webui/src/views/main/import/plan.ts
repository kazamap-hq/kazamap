import { type CodeJoinKind, CodeJoinKinds } from "kazamap-shared/ingest/code_join"
import { GDAL_FID_COLUMN, GDAL_FORMATS } from "kazamap-shared/ingest/duckdb_types"
import type { GeometryGuess } from "kazamap-shared/ingest/geometry_guess"
import { ColumnPresetColumnOf, ColumnPresetLookupsOf } from "kazamap-shared/ingest/column_presets"
import { MatchImportAliases, ToImportLabel } from "kazamap-shared/ingest/labels"
import type { ValueGuess } from "kazamap-shared/ingest/normalize"
import { CompileDateFormat, type CompiledDateFormat, DateFormatBaseOf, DateFormatPackContext, type DateFormatSpec } from "kazamap-shared/ingest/date_format"
import { BuildScenarioPlan, DetectScenarioFile } from "kazamap-shared/ingest/scenarios"
import { AsciiTableNameOf, ClipUtf8Bytes, SnakeTableName } from "kazamap-shared/ingest/table_name"
import { DatumLabelOf, DescribeSrid, type ScoredSridCandidate, SridLabelOf, SubdivisionLabel } from "kazamap-shared/ingest/srid"
import { ActivePacks, CodeKeyOf, Geocoders, GridOf, Grids, Localized, NormalizerOf, ScenarioOf, SridOwnerOf, TableReaderOf } from "kazamap-shared/plugin/registry"
import type { ColumnPresetDef, LicenseClass, LocalizedText, PlanScenarioDef, ScenarioPlanDef } from "kazamap-shared/plugin/types"
import {
    CORE_COLUMN_NORMALIZERS, IMPORT_DEFAULT_GEOMETRY_COLUMN, IMPORT_PLAN_VERSION, IMPORT_SHEET_FORMATS, IMPORT_TABULAR_FORMATS,
    type ImportColumnNormalizer, type ImportColumnType, type ImportExcludeRow, type ImportGeometryInput, type ImportLookupInput, type ImportPlan, type ImportPlanInput, type ImportPlanIssue, type ImportTableFormat, type ImportTableMode, type ImportTablePlan, type ImportIfExists, type ImportSyncSummary,
    type TableGeometryRequestInput,
    IMPORT_SPLIT_VERTICES_DEFAULT, PG_IDENTIFIER_MAX_BYTES, ParseImportPlan, RenameReservedImportColumn, IsImportSystemSource, IsImportUidSource, IsReservedImportColumn, IsValueNormalizer,
} from "kazamap-shared/types/import"
import type { ImportAssistSuggestion } from "kazamap-shared/types/import_assist"
import { IsTableUserScenario, MatchesUserScenario, ScenarioPlanOf, type UserScenarioRecord, type UserScenarioTableRecord } from "kazamap-shared/types/user_scenarios"
import _ from "ansuko"
import { FormatText } from "@_src/locales/helper"
import type { LOCALES } from "@_src/locales/types"
import { ENCODING_FORMATS, ENTRY_FORMATS } from "./formats"
import type { PreviewColumn, PreviewGeometry, PreviewResult, SridSource } from "./preview"
import type { UrlSourceInput } from "./url"

// Converts the import screen state to an ImportPlan. Validation uses shared ParseImportPlan (same as the API).
// Pure functions only; the screens in this directory build the state and call these.

/** Geometry build methods selectable on the screen */
export type GeometryMode = "none" | "native" | "xy" | "wkt" | "wkb" | "geojson" | "grid" | "code_join" | "geocode"
export const GEOMETRY_MODES: GeometryMode[] = ["none", "native", "xy", "wkt", "wkb", "geojson", "grid", "code_join", "geocode"]
/** Methods that pick one source column (use geometry.source) */
export const SOURCE_GEOMETRY_MODES: GeometryMode[] = ["wkt", "wkb", "geojson", "grid", "code_join"]
/** Methods that do not choose an SRID (grid uses the grid's SRID, 4326 for mesh; code_join and geocode use the reference data's SRID) */
export const FIXED_SRID_MODES: GeometryMode[] = ["grid", "code_join", "geocode"]

/** Choices for the number of header rows (2 or more builds the header) */
export const HEADER_ROW_OPTIONS = ["2", "3", "4", "5"]
/** Methods that need a region pack (not offered when there is no grid or code key) */
export const AvailableGeometryModes = (): GeometryMode[] =>
    GEOMETRY_MODES.filter(m => (m !== "grid" || Grids().length > 0) && (m !== "code_join" || CodeJoinKinds().length > 0) && (m !== "geocode" || Geocoders().length > 0))
/** Default code kind and grid (first registered; empty without a region pack) */
export const DefaultCodeJoinKind = (): CodeJoinKind => CodeJoinKinds()[0] ?? ""
export const DefaultGrid = (): string => Grids()[0]?.id ?? ""
/** Default geocoder (first registered) */
export const DefaultGeocoderId = (): string => Geocoders()[0]?.id ?? ""
/** Formats that can use the file's own geometry (native): GIS formats and GeoParquet */
export const NATIVE_FORMATS: ImportTableFormat[] = [...GDAL_FORMATS, "geoparquet", "parquet"]
/** Methods that can be converted to 4326 on import (mesh is already 4326) */
export const TRANSFORM_MODES: GeometryMode[] = ["native", "xy", "wkt", "wkb", "geojson", "code_join", "geocode"]
export const TRANSFORM_SRID = 4326
/** Methods built from a string (or BLOB) column. Checked with includes because the set may grow or shrink. */
export const STRING_GEOMETRY_MODES: GeometryMode[] = ["wkt", "wkb", "geojson"]
type StringMode = "wkt" | "wkb" | "geojson"
const isStringMode = (m: GeometryMode): m is StringMode => STRING_GEOMETRY_MODES.includes(m)

/** Column settings (per source column; geometry columns are not included) */
export interface ColumnSetting {
    source: string
    name: string
    /** null means guessed (PreviewColumn.inferred) */
    type: ImportColumnType | null
    include: boolean
    /** Value normalization */
    normalize: ImportColumnNormalizer[]
    /** Time zone used to read values without one, for timestamptz columns (omitted means the browser time zone; ColumnTimeZone) */
    timezone?: string
    /** Date/time format (date_format_dialog.tsx). Not used on the same column as a value reader (number, jp.date_ja, etc.) */
    date_format?: DateFormatSpec
    /** Name applied under an alias to a column of an existing table (set by ApplyImportAliases; not kept in the screen state) */
    aliased?: boolean
}

/** Browser time zone (basis of schedule times and default for timestamptz columns) */
export const LocalTimeZone = () => {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
    } catch {
        return "UTC"
    }
}

/**
 * Builds a column's date format (for samples and the grid; null on error). The reference date is the browser's now;
 * type is the type to import (the guessed type when not decided).
 */
export const CompileColumnDateFormat = (c: Pick<ColumnSetting, "type" | "timezone" | "date_format">, type: ImportColumnType | null): CompiledDateFormat | null => {
    if (!c.date_format) { return null }
    try {
        return CompileDateFormat(c.date_format, type, { ...DateFormatPackContext(), base: DateFormatBaseOf(ColumnTimeZone({ ...c, type }) ?? null) })
    } catch {
        return null
    }
}

/** Column timezone (timestamptz columns only; the browser time zone when not chosen) */
export const ColumnTimeZone = (c: Pick<ColumnSetting, "type" | "timezone">): string | undefined =>
    c.type === "timestamptz" ? c.timezone ?? LocalTimeZone() : undefined

export interface ImportFormState {
    format: ImportTableFormat
    encoding: string | null
    sheet: string | null
    range: string
    /** "" is automatic. "2" or more builds the header. */
    header_rows: string
    /** Rows to skip (table formats) */
    exclude_rows: ImportExcludeRow[]
    entry: string | null
    layer: string | null
    geometry: {
        mode: GeometryMode
        x: string | null
        y: string | null
        /** Source column for wkt / wkb / geojson / grid / code_join */
        source: string | null
        /** Kept as a string (to keep a half-typed value). Empty with native means the file's value. */
        srid: string
        /**
         * Whether the user decided the SRID (picked or entered a candidate). A guessed SRID cannot be imported while the candidates are ambiguous (SridRanking.ambiguous)
         * until the user confirms it on the map.
         */
        sridConfirmed: boolean
        column: string
        /** Code kind for code_join (jp.municipality of a region pack, etc.) */
        code: CodeJoinKind
        /** Grid for grid (jp.mesh of a region pack, etc.; omitted means the first registered) */
        grid?: string
        /** Address columns for geocode (joined in order into an address) */
        sources?: string[]
        /** Geocoder for geocode (jp.abr of a region pack, etc.; omitted means the first registered) */
        geocoder?: string
        /** Convert to EPSG:4326 on import (geometry.transform_srid of the Plan) */
        to4326?: boolean
        /**
         * The build method was chosen automatically by reading (native, because the file has geometry). Only shows "auto selected" on the screen and is not put in the Plan.
         * Cleared when the user picks another method.
         */
        auto?: boolean
    }
    columns: ColumnSetting[]
    /** Value code -> name column (added from a National Land Numerical Information preset) */
    lookups: ImportLookupInput[]
    schema: string
    create_schema: boolean
    table: string
    table_mode: ImportTableMode
    /**
     * What to do when a table with the same name exists. error: do not import; replace: replace it (for an append table, only changed rows get a new version and removed rows get a delete version);
     * append: add rows. Unused when the table does not exist (a scheduled import uses replace / append so that the 2nd run works).
     */
    if_exists: ImportIfExists
    /** Fit the table's columns to the file (target.fit_columns; only when re-importing into a plain table; see CanFitColumns) */
    fit_columns: boolean
    /** Key to match rows on re-import (column names after import; required when re-importing into an append table) */
    key_columns: string[]
    /**
     * Key used when writing to an external table, an existing table that kazamap did not import (target.conflict_key; the columns of a primary key / UNIQUE).
     * null or omitted means append without a key. [] means update by key was chosen but the key is not decided yet (cannot be sent).
     */
    conflict_key?: string[] | null
    /**
     * Schedule (Sync tables; URL imports only; registered with POST /imports/schedules after the import starts).
     * A schedule refers to a scenario, so the import settings are saved as a scenario. name is its name (the destination table's display name when empty).
     */
    schedule: {
        enabled: boolean, pattern: string, name?: string, timezone?: string,
        /** For a list (URL zip), make the whole thing one schedule (omitted means whole; false means per table; per table if it cannot be whole) */
        whole?: boolean,
    }
    /**
     * Import as the reference data scenario (when given an N03 or KEN_ALL file). Columns, geometry and dissolve follow the scenario;
     * the screen's column settings are not used. With replace, an existing reference data table is replaced.
     */
    reference: { scenario: string, replace: boolean } | null
    /**
     * A saved scenario (the user's own) was applied (ApplyUserScenario). plan is the contents of the applied version, used to see whether the settings were edited.
     * If not edited, user_scenario (uid, version) goes in the Plan (BuildImportPlan). The settings are expanded into the screen items like a normal import and can be edited.
     */
    userScenario?: UserScenarioRef | null
    /**
     * Transform SQL (one DuckDB SELECT over what source read). "" is not used. Only a value "applied" on the screen is put here
     * (the preview re-reads with it, and column and geometry settings use the output column names of the transform).
     */
    transform: string
    /** Add kz_source (the input's name) to a table that merges inputs (source_column of the Plan; used only when importing from a list, per destination). Omitted means not added. */
    source_column?: boolean
    /**
     * Split by world grid square (split of the Plan). Omitted or null means no split. Not put in the Plan for tables without position or that keep history
     * (the server does not accept it either; the screen does not show the switch).
     */
    split?: ImportSplitForm | null
}

/** Applied saved scenario (ImportFormState.userScenario) */
export type UserScenarioRef = Pick<UserScenarioTableRecord, "uid" | "version" | "title" | "plan"> & {
    /** One table of the whole scenario was applied (uid, version and title belong to the whole scenario; plan is how that table is read) */
    whole?: boolean
}

/** Settings for splitting by world grid square (same shape as split of the Plan; default is DefaultSplit) */
export interface ImportSplitForm {
    level: number
    max_vertices: number
    code_column: string
    part_column: string
}

/** Default when splitting is turned on (level 3, about 1 km; column name and vertex count are the same as the Plan defaults) */
export const DefaultSplit = (): ImportSplitForm => ({ level: 3, max_vertices: IMPORT_SPLIT_VERTICES_DEFAULT, code_column: "world_mesh", part_column: "src_no" })

/** Whether it can be split (has geometry and does not keep history; same condition as Plan validation) */
export const CanSplit = (state: Pick<ImportFormState, "geometry" | "table_mode">) => state.geometry.mode !== "none" && state.table_mode !== "append"

/** Whether converting to 4326 on import can be chosen (when the SRID is not 4326; code_join uses the reference data's SRID). nativeColumns: not shown on screens that decide the SRID (screens that add it later). */
export const CanTo4326 = (g: ImportFormState["geometry"], fileSrid: number | null, nativeColumns?: string[]) =>
    TRANSFORM_MODES.includes(g.mode) && !(g.mode === "native" && nativeColumns)
    && (FIXED_SRID_MODES.includes(g.mode) && g.mode !== "grid" || ((ParseSrid(g.srid) ?? (g.mode === "native" ? fileSrid : null)) ?? TRANSFORM_SRID) !== TRANSFORM_SRID)

/**
 * Converts a column or table name to snake_case (ASCII letters lowercase, separators and symbols become _; Japanese etc. are kept; kz_ gets src_).
 * Implemented by SnakeTableName in shared (the whole scheduled import gives the same names on the server).
 * lodash snakeCase is not used because it also splits before digits (N03_001 -> n_03_001).
 */
export const ToSnakeName = SnakeTableName

/**
 * Whether a name is just what the naming rule gives (snake_case, lowercase only, kz_ as src_). A name changed only by the rule does not keep the original name;
 * only names renamed by hand or by AI do (same as column_case: lower of a list).
 */
export const IsDerivedImportName = (source: string, name: string) =>
    // Names made only of symbols (such as #) do not become a name by the rule (an alternative like column_1 is used), so the original name is kept
    [ToSnakeName(source, ""), RenameReservedImportColumn(source.toLowerCase())].includes(name)

/**
 * Columns applied under an alias when writing to an existing table (source column name -> destination column name). Only columns whose name is still the rule's default (defaultName) are applied
 * (names renamed by hand or AI, and columns turned off on the screen (off), are not applied). Kazamap columns of the destination (ordinary columns for an external table) and geometry columns are excluded.
 */
export const ImportAliasMatches = (
    columns: Pick<ColumnSetting, "source" | "name" | "include">[], defaultName: (source: string) => string | undefined,
    dest: { name: string, type: string, display_name?: string | null }[] | null | undefined, external: boolean, off: (source: string) => boolean = () => false,
): Map<string, string> => {
    if (!dest?.length) { return new Map() }
    const table = dest.filter(c => (external || !c.name.startsWith("kz_")) && !/^(geometry|geography)\b/i.test(c.type))
    const incoming = columns.filter(c => c.include && !IsImportSystemSource(c.source))
        .map(c => ({ source: c.source, name: c.name, fixed: off(c.source) || c.name !== defaultName(c.source) }))
    return MatchImportAliases(incoming, table)
}

/** Uses the aliased column names as destination column names (just before building the Plan; the alias already exists in the destination, so the original name is not written) */
export const ApplyImportAliases = (columns: ColumnSetting[], aliases: Map<string, string>): ColumnSetting[] =>
    aliases.size ? columns.map(c => (name => name === undefined ? c : { ...c, name, aliased: true })(aliases.get(c.source))) : columns

/**
 * Table display name (target.label of the Plan): null when "keep original name" is off and the table name was derived from the input (file, entry, layer) name;
 * otherwise undefined (omitted: the server writes the original name; ImportTableLabel). Merged inputs (UNION) are not passed (the display name is the common prefix, so it stays omitted).
 * sheet: the sheet of a workbook with 2 or more sheets (inputs[0] is the file name). The display name becomes "file name sheet name" to tell sheets of one workbook apart
 * (the server does not know the sheet count, so the screen sets it). null when the table name was derived from the sheet name or its display name.
 */
export const ImportTableLabelOf = (keep: boolean, table: string, inputs: (string | null)[], sheet: string | null = null): string | null | undefined => {
    if (!keep) { return null }
    if (sheet) {
        const label = ToImportLabel(`${inputs[0]?.split(/[\\/]/).pop()?.replace(/\.[^.]*$/, "").trim() ?? ""} ${sheet.trim()}`)
        return !label || [sheet, ToSnakeName(sheet, ""), ToSnakeName(label, "")].includes(table) ? null : label
    }
    const derived = inputs.some(i => {
        const file = i?.split(/[\\/]/).pop()
        // An ASCII name made by dropping Japanese (AsciiTableName) keeps the original name as the display name
        const stem = file ? ToSnakeName(file.replace(/\.[^.]*$/, ""), "") : ""
        return !!file && [stem, stem.slice(0, 50), ToSnakeName(file, "")].includes(table)
    })
    return derived ? null : undefined
}

/**
 * Use the file's kz_uid column as the row ID (it is among the imported columns; same decision as uidSource in the server's read.ts).
 * When used, append matches rows by kz_uid (no key needed).
 */
export const UsesSourceUid = (columns: Pick<ColumnSetting, "source" | "include">[]) => columns.some(c => c.include && IsImportUidSource(c.source))

/**
 * Whether fitting columns to the file (target.fit_columns) can be chosen: replacing a plain table that kazamap imported (rebuilt in the file's shape) or appending (adds the columns the table lacks).
 * Available even for files without kz_uid (replace drops columns that exist only in the table and rebuilds).
 * Not used for external tables (the caller excludes them).
 */
export const CanFitColumns = (tableMode: ImportTableMode, ifExists: ImportIfExists | null) =>
    tableMode === "plain" && (ifExists === "replace" || ifExists === "append")

/** Difference between the file's columns and the existing table's columns when re-importing by the file's kz_uid (shown on the screen before sending; the server makes the final decision) */
export interface UidColumnDiff {
    /** Columns in the file but not in the table (column names after import) */
    unknown: string[]
    /** Columns in the table but not in the file (kazamap columns and geometry columns are not listed) */
    missing: string[]
    /** Columns in both whose file type (chosen, or guessed from the sample rows) does not fit the table's type */
    types: { name: string, file: ImportColumnType, table: string }[]
    /** The table's geometry column (it disappears when rebuilding in the file's shape with geometry building off) */
    geometry: string[]
}

/** format_type name -> import type name (same as PG_TYPE_ALIASES in the API's target.ts; type modifiers are dropped) */
const TABLE_TYPE_ALIASES: Record<string, string> = {
    "timestamp without time zone": "timestamp",
    "timestamp with time zone": "timestamptz",
    "time without time zone": "time",
    "character varying": "text",
    character: "text",
}
const tableTypeOf = (type: string) => {
    const base = type.replace(/\(.*\)$/, "").trim()
    return TABLE_TYPE_ALIASES[base] ?? base
}
/** Table types that accept a value of the file's type as is (the same type, and text) */
const WIDER_TYPES: Partial<Record<ImportColumnType, string[]>> = {
    integer: ["bigint", "numeric", "double precision"],
    bigint: ["numeric", "double precision"],
    "double precision": ["numeric"],
    numeric: ["double precision"],
    date: ["timestamp", "timestamptz"],
    timestamp: ["timestamptz"],
    timestamptz: ["timestamp"],
}
const GEOMETRY_TABLE_TYPES = ["geometry", "geography"]

export const UidColumnDiffOf = (
    state: Pick<ImportFormState, "columns" | "lookups">, inferred: Map<string, ImportColumnType>, tableColumns: { name: string, type: string }[],
): UidColumnDiff => {
    const file = [
        ...state.columns.filter(c => c.include && !IsImportSystemSource(c.source)).map(c => ({ name: c.name, type: c.type ?? inferred.get(c.source) ?? "text" })),
        ...state.lookups.map(l => ({ name: l.name, type: "text" as ImportColumnType })),
    ]
    const table = new Map(tableColumns.map(c => [c.name, tableTypeOf(c.type)]))
    const names = file.map(c => c.name)
    return {
        unknown: names.filter(n => !table.has(n)),
        missing: [...table].filter(([n, t]) => !names.includes(n) && !IsReservedImportColumn(n) && !GEOMETRY_TABLE_TYPES.includes(t)).map(([n]) => n),
        geometry: [...table].filter(([, t]) => GEOMETRY_TABLE_TYPES.includes(t)).map(([n]) => n),
        types: file.flatMap(c => {
            const t = table.get(c.name)
            return t === undefined || t === c.type || t === "text" || (WIDER_TYPES[c.type] ?? []).includes(t) ? [] : [{ name: c.name, file: c.type, table: t }]
        }),
    }
}

/** Columns not imported when kz_uid is used (kazamap columns such as kz_id and kz_created_at; same as skipped in the server's read.ts; kz_uid itself is not included) */
export const IsSkippedSystemSource = (source: string, usesUid: boolean) => usesUid && IsImportSystemSource(source) && !IsImportUidSource(source)

/** Makes names unique (from the second on: _2, _3, ...) */
const uniqueNames = (names: string[], taken: string[] = []) => {
    const used = new Set(taken)
    return names.map(n => {
        let name = n
        for (let k = 2; used.has(name); k++) { name = ClipUtf8Bytes(n, PG_IDENTIFIER_MAX_BYTES - String(k).length - 1) + `_${k}` }
        used.add(name)
        return name
    })
}

/**
 * Builds the initial column settings from the source columns (geometry columns are excluded; the GDAL FID is not imported).
 * lowerOnly: names used when importing selected from a list (same as column_case: lower of a Plan without columns; with snake it only lowercases letters).
 */
export const InitialColumns = (columns: Pick<PreviewColumn, "name" | "geometry">[], format: ImportTableFormat, snake: boolean, geometryColumn: string, lowerOnly = false): ColumnSetting[] => {
    const data = columns.filter(c => !c.geometry)
    const names = uniqueNames(
        data.map((c, i) => !snake ? c.name : lowerOnly ? RenameReservedImportColumn(c.name.toLowerCase()) : ToSnakeName(c.name, `column_${i + 1}`)),
        [geometryColumn],
    )
    return data.map((c, i) => ({
        source: c.name,
        name: names[i],
        type: null,
        normalize: [],
        include: !(c.name === GDAL_FID_COLUMN && !["csv", "tsv", "xlsx", "json", "parquet"].includes(format)),
    }))
}

/** File name -> initial table name */
export const InitialTableName = (filename: string) =>
    (AsciiTableName(filename.replace(/\.[^.]*$/, "")) ?? `${NO_ASCII_TABLE_NAME}_1`).slice(0, 50)

/** Prefix of a table name when no letters or digits remain (table_1 when the zip name is also Japanese) */
export const NO_ASCII_TABLE_NAME = "table"

/**
 * Table name made from a file name (implemented by AsciiTableNameOf in shared): the ToSnakeName result without characters outside lowercase letters, digits and _ (Japanese etc.) (shelter_<Japanese> -> shelter).
 * If only digits remain, t_ is prefixed (5339 -> t_5339; keeps grid square numbers in the name).
 * null when nothing remains (the caller uses the zip name plus a number, or table_1; the Japanese name stays in the display name, target.label). Not romanized.
 */
export const AsciiTableName = AsciiTableNameOf

/**
 * Default table name for the formats of a region pack reader (from the kind, e.g. fgd_blda and fgd_rdedg for Basic Map Information (Kiban Chizu Joho)). null when it is not a reader format.
 * (Named by kind, not by zip name, so importing each kind from the same zip does not collide.)
 */
export const ReaderTableName = (format: ImportTableFormat, layer: string): string | null => TableReaderOf(format)?.tableName(layer) ?? null

/** String SRID -> number (null when empty or invalid) */
export const ParseSrid = (s: string): number | null => {
    const n = Number(s.trim())
    return s.trim() && Number.isInteger(n) && n > 0 && n <= 999999 ? n : null
}

/**
 * SRID of the file's geometry: the CRS of the type (GEOMETRY('EPSG:6677'); the server uses it too), then the CRS of the GDAL layer (ST_Read_Meta).
 * When fromType is false, the server cannot tell from the type (state it explicitly in the Plan).
 */
export const FileSridOf = (preview: PreviewResult | null, layer: string | null): { srid: number | null, fromType: boolean } => {
    const typeSrid = preview?.columns.find(c => c.geometry)?.srid ?? null
    if (typeSrid) { return { srid: typeSrid, fromType: true } }
    const layers = preview?.probe.layers ?? []
    const meta = (layers.find(l => l.name === layer) ?? layers[0])?.srid ?? null
    return { srid: meta, fromType: false }
}

/** How the geometry is built for the map (the file's value when native has no SRID entered) */
export const PreviewGeometryOf = (state: Pick<ImportFormState, "geometry">, fileSrid: number | null): PreviewGeometry => {
    const g = state.geometry
    const srid = ParseSrid(g.srid)
    if (g.mode === "native") {
        return { type: "native", srid: srid ?? fileSrid }
    }
    if (g.mode === "xy" && g.x && g.y) { return { type: "xy", x: g.x, y: g.y, srid } }
    if (isStringMode(g.mode) && g.source) { return { type: g.mode, source: g.source, srid } }
    const grid = g.mode === "grid" ? GridOf(g.grid || DefaultGrid()) : null
    if (grid && g.source) { return { type: "grid", source: g.source, grid: grid.id, srid: grid.srid } }
    // Boundaries for code_join and points for geocode come from the server's reference data, so they are not built here (see them with POST /imports/match and /imports/geocode)
    return { type: "none" }
}

/** Source coordinates for scoring SRID candidates (null when no column is chosen) */
export const SridSourceOf = (state: Pick<ImportFormState, "geometry">): SridSource | null => {
    const g = state.geometry
    if (g.mode === "native") { return { type: "native" } }
    if (g.mode === "xy" && g.x && g.y) { return { type: "xy", x: g.x, y: g.y } }
    if (isStringMode(g.mode) && g.source) { return { type: g.mode, source: g.source } }
    return null
}

/**
 * Screen state -> ImportPlan (the shape before validation).
 * nativeSrid: the value put in the Plan when native has no SRID entered (the type has no CRS and the GDAL layer CRS is known; FileSridOf).
 * urlSource: importing from a URL (source is url; not combined with the reference data scenario).
 * external: the table with the same name is an external table. The file's kz_uid is not used as the row ID but imported as an ordinary column (src_kz_uid).
 * fit_columns is not used; a chosen key goes into target.conflict_key.
 * keepLabels: "keep original name". When off, label is null for columns and the table.
 * sheets: sheets of the workbook (with 2 or more, the table display name is "file name sheet name"; the first sheet when none is chosen; ImportTableLabelOf).
 */
export const BuildImportPlan = (
    state: ImportFormState, filename: string, nativeSrid: number | null = null, urlSource: UrlSourceInput | null = null, exists = false, external = false,
    keepLabels = true, sheets: readonly string[] = [],
): ImportPlanInput => {
    const scenario = state.reference ? ScenarioOf(state.reference.scenario) : null
    if (state.reference && scenario) {
        // Reference data scenario: columns, geometry and dissolve follow the scenario (the route that passes the file; for closed networks)
        return BuildScenarioPlan(scenario, {
            source: { type: "upload", filename, ...(state.format === "shapefile" && state.entry ? { entry: state.entry } : {}) },
            schema: state.schema, table: state.table, create_schema: state.create_schema, replace: state.reference.replace,
        })
    }
    const g = state.geometry
    const srid = ParseSrid(g.srid)
    const column = g.column.trim() || IMPORT_DEFAULT_GEOMETRY_COLUMN
    const transform_srid = g.to4326 && TRANSFORM_MODES.includes(g.mode) ? TRANSFORM_SRID : null
    const geometry: ImportGeometryInput =
        g.mode === "native" ? { type: "native", column, srid: srid ?? nativeSrid, transform_srid }
            // Without srid, validation rejects it (required on the screen). 0 is shown as a validation failure.
            : g.mode === "xy" ? { type: "xy", x: g.x ?? "", y: g.y ?? "", srid: srid ?? 0, column, transform_srid }
                : isStringMode(g.mode) ? { type: g.mode, source: g.source ?? "", srid: srid ?? 0, column, transform_srid }
                    : g.mode === "grid" ? { type: "grid", source: g.source ?? "", grid: g.grid || DefaultGrid(), column }
                        : g.mode === "code_join" ? { type: "code_join", source: g.source ?? "", code: g.code, column, transform_srid }
                            : g.mode === "geocode" ? { type: "geocode", geocoder: g.geocoder || DefaultGeocoderId(), sources: g.sources ?? [], column, transform_srid }
                                : { type: "none" }
    const tabular = IMPORT_TABULAR_FORMATS.includes(state.format)
    const sheet = IMPORT_SHEET_FORMATS.includes(state.format)
    const usesUid = !external && UsesSourceUid(state.columns)
    const ifExists = IfExistsOf(state, exists)
    // Also set when update by key was chosen but there is no key ([]), so it does not pass as an append without a key (Plan validation rejects it)
    const conflictKey = external && ifExists !== "error" && state.conflict_key ? state.conflict_key : null
    const built: ImportPlanInput = {
        version: IMPORT_PLAN_VERSION,
        kind: "table",
        format: state.format,
        // A URL import is fetched from the URL by the server (the file is not sent)
        source: {
            ...(urlSource ? { type: "url" as const, ...urlSource } : { type: "upload" as const, filename }),
            ...(ENTRY_FORMATS.includes(state.format) && state.entry ? { entry: state.entry } : {}),
            ...(state.layer ? { layer: state.layer } : {}),
        },
        ...(ENCODING_FORMATS.includes(state.format) && state.encoding ? { encoding: state.encoding } : {}),
        ...(sheet && state.sheet ? { sheet: state.sheet } : {}),
        ...(sheet && state.range.trim() ? { range: state.range.trim().toUpperCase() } : {}),
        ...(tabular && state.header_rows !== "" ? { header_rows: Number(state.header_rows) } : {}),
        ...(tabular && state.exclude_rows.length ? { exclude_rows: state.exclude_rows } : {}),
        // When kz_uid is the row ID, other kazamap columns (kz_id etc.) are not imported by the server either, so drop them here
        columns: state.columns.map(c => {
            const timezone = ColumnTimeZone(c)
            return {
                source: c.source, name: c.name, type: c.type, include: c.include && !IsSkippedSystemSource(c.source, usesUid), normalize: c.normalize,
                ...(timezone ? { timezone } : {}),
                ...(c.date_format ? { date_format: c.date_format } : {}),
                // When omitted, the server writes the original name (source) as the alias
                ...(c.name !== c.source && (c.aliased || !keepLabels || IsDerivedImportName(c.source, c.name)) ? { label: null } : {}),
            }
        }),
        ...(state.lookups.length ? { lookups: state.lookups } : {}),
        ...(state.transform.trim() ? { transform: { sql: state.transform } } : {}),
        geometry,
        target: {
            schema: state.schema, table: state.table, create_schema: state.create_schema, if_exists: ifExists,
            ...(state.fit_columns && !external && CanFitColumns(state.table_mode, ifExists) ? { fit_columns: true } : {}),
            ...(conflictKey ? { conflict_key: conflictKey } : {}),
            ...(label => label === undefined ? {} : { label })(
                ImportTableLabelOf(keepLabels, state.table, [filename, state.entry, state.layer], sheet && sheets.length > 1 ? state.sheet ?? sheets[0] : null)),
        },
        table_mode: state.table_mode,
        // Matching by kz_uid needs no key (the server would not use it)
        ...(state.table_mode === "append" && state.key_columns.length && !usesUid ? { key_columns: state.key_columns } : {}),
        ...(state.split && CanSplit(state) ? { split: state.split } : {}),
    }
    // When a saved scenario was applied and the settings were not edited, put its marker in (the reference is dropped when edited)
    const us = state.userScenario
    return us && !UserScenarioEdited(built, us.plan) ? { ...built, user_scenario: { uid: us.uid, version: us.version } } as ImportPlanInput : built
}

/**
 * if_exists of the Plan's target. The screen's choice when a table with the same name exists, otherwise error (replace / append for a scheduled import, because error would fail from the 2nd run).
 * A schedule with error would fail from the 2nd run, so it uses replace.
 */
export const IfExistsOf = (state: Pick<ImportFormState, "if_exists" | "schedule">, exists: boolean): ImportIfExists =>
    state.schedule.enabled ? (state.if_exists === "error" ? "replace" : state.if_exists) : exists ? state.if_exists : "error"

/** Validation result (look up per-item errors by a path string, e.g. "columns.2.name") */
export interface PlanValidation {
    ok: boolean
    issues: ImportPlanIssue[]
    byPath: Map<string, ImportPlanIssue>
}

export const ValidateImportPlan = (plan: ImportPlanInput): PlanValidation => {
    const parsed = ParseImportPlan(plan)
    const issues = parsed.ok ? [] : parsed.issues
    return { ok: parsed.ok, issues, byPath: new Map(issues.map(i => [i.path.join("."), i])) }
}

type ImportLocale = LOCALES["views"]["main"]["import"]

/**
 * Import failure reason -> message (unknown reasons give unknown). With plan, when values do not go in while appending to or replacing an existing table (invalid_value),
 * the message is about the table's types and constraints instead of the column settings.
 */
export const ImportErrorText = (L: ImportLocale, reason: string | null | undefined, plan?: ImportPlan | null): string =>
    reason === "invalid_value" && plan?.kind === "table" && plan.target.if_exists !== "error" ? L.errors.invalid_value_existing
        // Replacing while keeping columns, and the geometry does not fit (not rebuilt; stays failed and the message says how to fix it)
        : reason === "not_replaceable" && plan?.kind === "table" && plan.target.if_exists === "replace" && !plan.scenario && !plan.target.fit_columns ? L.errors.not_replaceable_replace
        : reason && Object.hasOwn(L.errors.reasons, reason) ? L.errors.reasons[reason as keyof ImportLocale["errors"]["reasons"]] : L.errors.unknown

/** Re-import result (ImportSummary.sync) -> message */
export const ImportSyncText = (L: ImportLocale, sync: ImportSyncSummary): string => {
    // Append does not delete rows (deleted is null), so deleted rows are not shown
    const text = FormatText(sync.method === "upsert" && sync.deleted === null ? L.sync.summary.upsert_append
        : sync.method === "conflict" && sync.deleted === null ? L.sync.summary.conflict_append
        : L.sync.summary[sync.method], {
        key: (sync.conflict_key ?? []).join(", "), inserted: sync.inserted ?? 0, updated: sync.updated ?? 0, deleted: sync.deleted ?? 0, unchanged: sync.unchanged ?? 0,
    })
        + (sync.added_columns?.length ? L.sync.added_columns.replace("{columns}", sync.added_columns.join(", ")) : "")
        + (sync.kept_columns?.length ? L.sync.kept_columns.replace("{columns}", sync.kept_columns.join(", ")) : "")
        + (sync.missing_geometry_columns?.length ? L.sync.missing_geometry_columns.replace("{columns}", sync.missing_geometry_columns.join(", ")) : "")
    // The current table has overlapping entities with the same key (by direct editing, etc.). Only one was matched.
    return sync.duplicates
        ? `${text}${L.sentence_join}${FormatText(L.sync.duplicates[sync.if_exists === "append" ? "append" : "replace"], { n: sync.duplicates })}`
        : text
}

/** One line of heading and contents (the separator comes from the locale; the English screen used to show a full-width colon) */
export const LabelValue = (L: ImportLocale, label: string, value: string): string =>
    L.label_value.replace("{label}", label).replace("{value}", value)

/** One Plan validation failure -> message (what and where) */
export const ImportIssueText = (L: ImportLocale, issue: ImportPlanIssue, columns: ColumnSetting[]): string => {
    const [head, index] = issue.path
    const where = head === "columns" && typeof index === "number"
        ? L.issue_column.replace("{label}", L.issue_paths.columns).replace("{name}", String(columns[index]?.source ?? index))
        // target.conflict_key (key of an external table) and target.schema are shown by the item name even under target
        : head === "target" && typeof index === "string" && Object.hasOwn(L.issue_paths, index) ? L.issue_paths[index as keyof ImportLocale["issue_paths"]]
            : typeof head === "string" && Object.hasOwn(L.issue_paths, head) ? L.issue_paths[head as keyof ImportLocale["issue_paths"]] : issue.path.join(".")
    return LabelValue(L, where, ImportIssueReason(L, issue))
}

/** Only the reason text of one Plan validation failure (shown under a field; "where" is the field itself, so it is not added) */
export const ImportIssueReason = (L: ImportLocale, issue: ImportPlanIssue): string =>
    issue.reason && Object.hasOwn(L.issues, issue.reason) ? L.issues[issue.reason as keyof ImportLocale["issues"]] : L.issues.generic

// ---------------------------------------------------------------- SRID names (chosen by name, not by number)

/** SRID -> display name (e.g. "JGD2011 Plane Rectangular zone 9 (6677)"; names come from the region pack's table). Unknown ones are "EPSG:xxxx". */
export const SridLabel = (L: ImportLocale, srid: number): string =>
    `${SridLabelOf(srid, L.pack_text_locale) ?? L.srid_names.other.replace("{srid}", String(srid))} (${srid})`

/** Groups of the SRID field's choices */
export const SridGroup = (L: ImportLocale, srid: number): string => L.srid_names.groups[DescribeSrid(srid)?.kind ?? "other"]

// ---------------------------------------------------------------- Region pack display names (text inside a pack is held by the pack per language)

/** Picks the region pack's text by the screen locale (the pack's default when missing) */
export const PackText = (L: ImportLocale, text: LocalizedText | undefined): string => Localized(text, L.pack_text_locale)

/**
 * One line of license per range ("value: category / license / attribution"; the separator follows the screen language). Used by the open data import (reference.tsx) and the info tab (table_source.tsx).
 * The attribution is omitted when it equals the license text (the license choice of Google's buildings).
 */
export const ValueLicenseLine = (LR: ImportLocale["reference"], values: string[], licenseClass: LicenseClass, license: string, attribution: string): string =>
    (attribution === license ? LR.value_license_line.replace(/ · \{attribution\}$/, "") : LR.value_license_line)
        .replace("{values}", () => values.join(LR.value_separator))
        .replace("{class}", () => LR.license_classes[licenseClass])
        .replace("{license}", () => license)
        .replace("{attribution}", () => attribution)

const isCoreNormalizer = (id: string): id is (typeof CORE_COLUMN_NORMALIZERS)[number] => (CORE_COLUMN_NORMALIZERS as readonly string[]).includes(id)

/** Display name and description of a normalization (core ones come from the locale, region pack ones from the pack's text) */
export const NormalizerLabel = (L: ImportLocale, id: ImportColumnNormalizer): string =>
    isCoreNormalizer(id) ? L.normalizers[id] : PackText(L, NormalizerOf(id)?.label) || id
export const NormalizerHint = (L: ImportLocale, id: ImportColumnNormalizer): string =>
    isCoreNormalizer(id) ? L.normalizer_hints[id] : PackText(L, NormalizerOf(id)?.hint)

/** Display names of code kinds and grids */
export const CodeJoinLabel = (L: ImportLocale, id: CodeJoinKind): string => PackText(L, CodeKeyOf(id)?.label) || id
export const GridLabel = (L: ImportLocale, id: string): string => PackText(L, GridOf(id)?.label) || id

/** Name of a region (the "within ..." of SRID scoring; the name in the pack manifest; the whole world without packs) */
export const RegionName = (L: ImportLocale, srid?: number): string => {
    // If there are candidate SRIDs, only regions that have their table (so US state plane candidates do not show "Japan, United States"; core ones such as 4326 apply to all enabled regions)
    const owned = srid !== undefined ? SridOwnerOf(srid)?.regionNames ?? [] : []
    return (owned.length ? owned : ActivePacks().map(p => p.manifest.name)).map(n => PackText(L, n)).join(L.list_separator) || L.candidates.world
}

/** Name of the subdivision under a region (e.g. "prefecture") */
export const SubdivisionName = (L: ImportLocale, srid?: number): string => {
    // If there are candidate SRIDs, the name from the pack that has them ("state" for US candidates, not the first pack's "prefecture")
    const own = srid !== undefined ? SridOwnerOf(srid)?.provider.subdivisions?.label : undefined
    return own ? PackText(L, own) : SubdivisionLabel(L.pack_text_locale) ?? L.candidates.subdivision
}

/** Display name of a datum */
export const DatumLabel = (L: ImportLocale, datum: string): string => DatumLabelOf(datum, L.pack_text_locale)

// ---------------------------------------------------------------- Guess and candidates (geometry_settings.tsx)

/** Orients a candidate's swap relative to the current x / y columns */
export const EffectiveSwap = (c: Pick<ScoredSridCandidate, "swap">, flipped: boolean) => c.swap !== flipped

/** Whether the guess equals the screen's settings */
export const IsGuessApplied = (guess: GeometryGuess, g: ImportFormState["geometry"]) => guess.type === "xy"
    ? g.mode === "xy" && ((g.x === guess.x && g.y === guess.y) || (g.x === guess.y && g.y === guess.x))
    : guess.type === "geocode" ? g.mode === "geocode" && (g.sources ?? []).join("\0") === guess.sources.join("\0")
        && (!guess.geocoder || (g.geocoder || DefaultGeocoderId()) === guess.geocoder)
    : g.mode === guess.type && g.source === guess.source && (guess.type !== "code_join" || g.code === guess.code)
        && (guess.type !== "grid" || (g.grid || DefaultGrid()) === guess.grid)

/** Guess -> screen settings (the SRID is used if written in the values, otherwise decided from candidates; a grid uses the grid's SRID, so it is not chosen) */
export const ApplyGuess = (guess: GeometryGuess, g: ImportFormState["geometry"]): ImportFormState["geometry"] =>
    guess.type === "xy" ? { ...g, mode: "xy", x: guess.x, y: guess.y, srid: "", sridConfirmed: false }
        : guess.type === "grid" ? { ...g, mode: "grid", source: guess.source, grid: guess.grid, srid: "", sridConfirmed: true }
            : guess.type === "code_join" ? { ...g, mode: "code_join", source: guess.source, code: guess.code, srid: "", sridConfirmed: true }
            : guess.type === "geocode" ? { ...g, mode: "geocode", sources: guess.sources, ...(guess.geocoder ? { geocoder: guess.geocoder } : {}), srid: "", sridConfirmed: true }
                : { ...g, mode: guess.type, source: guess.source, srid: guess.srid ? String(guess.srid) : "", sridConfirmed: false }

// ---------------------------------------------------------------- Value guess for columns and National Land Numerical Information presets

/**
 * Puts the value guess (read as number or date) into the column settings. Only columns whose type and normalization are both undecided (what the user decided is not changed).
 * Returns the same array when no column changed.
 */
export const ApplyValueGuesses = (columns: ColumnSetting[], guesses: Map<string, ValueGuess>): ColumnSetting[] => {
    let changed = false
    const next = columns.map(c => {
        const g = guesses.get(c.source)
        if (!g || c.type !== null || c.normalize.length > 0 || c.date_format) { return c }
        changed = true
        return { ...c, type: g.type, normalize: [...g.normalize] }
    })
    return changed ? next : columns
}

/**
 * Applies a preset: renames columns to the preset's names (unmatched columns keep theirs) and adds name columns (lookups) for columns that have a code table
 * (the code column is kept). Names that collide with other or geometry columns get _2 and so on. A lookup of the same source column is replaced.
 */
export const ApplyColumnPreset = (form: ImportFormState, preset: ColumnPresetDef): ImportFormState => {
    const columns = form.columns
    const wanted = columns.map(c => ColumnPresetColumnOf(preset, c.source)?.name ?? null)
    const keep = columns.filter((_c, i) => wanted[i] === null).map(c => c.name)
    const names = uniqueNames(wanted.filter((n): n is string => n !== null), [form.geometry.column, ...keep])
    let k = 0
    const renamed = columns.map((c, i) => wanted[i] === null ? c : { ...c, name: names[k++] })
    const added = ColumnPresetLookupsOf(preset, columns.map(c => c.source))
    const others = form.lookups.filter(l => !added.some(a => a.source === l.source))
    const lookupNames = uniqueNames(added.map(l => l.name), [form.geometry.column, ...renamed.map(c => c.name), ...others.map(l => l.name)])
    return { ...form, columns: renamed, lookups: [...others, ...added.map((l, i) => ({ ...l, name: lookupNames[i] }))] }
}


// ---------------------------------------------------------------- Adding geometry later (add_geometry.tsx)

/** Screen state -> body of POST /tables/:uid/geometry (before validation; an empty SRID becomes 0 so validation rejects it) */
export const BuildTableGeometryRequest = (g: ImportFormState["geometry"]): TableGeometryRequestInput => {
    const srid = ParseSrid(g.srid) ?? 0
    const column = g.column.trim() || IMPORT_DEFAULT_GEOMETRY_COLUMN
    // Deciding the SRID (native) does not convert
    const transform_srid = g.to4326 && g.mode !== "native" && TRANSFORM_MODES.includes(g.mode) ? TRANSFORM_SRID : null
    return {
        geometry: g.mode === "native" ? { type: "native", column, srid }
            : g.mode === "xy" ? { type: "xy", x: g.x ?? "", y: g.y ?? "", srid, column, transform_srid }
                : isStringMode(g.mode) ? { type: g.mode, source: g.source ?? "", srid, column, transform_srid }
                    : g.mode === "code_join" ? { type: "code_join", source: g.source ?? "", code: g.code, column, transform_srid }
                        : g.mode === "geocode" ? { type: "geocode", geocoder: g.geocoder || DefaultGeocoderId(), sources: g.sources ?? [], column, transform_srid }
                        // Mesh cannot be added later (no function is added to PG; only at import time)
                        : { type: "none" },
    }
}

// ---------------------------------------------------------------- Reference data

/**
 * Whether the given file belongs to a reference data scenario (detect of a region pack's scenario; for jp, N03: attributes N03_001, N03_004 and N03_007 plus geometry;
 * KEN_ALL: 15 columns without a header, the 3rd being a 7-digit postal code). If it matches, "Import as reference data" is shown.
 */
export const DetectReferenceFile = (format: ImportTableFormat, preview: PreviewResult | null, values: Map<string, unknown>): PlanScenarioDef | null =>
    DetectScenarioFile({ format, columns: (preview?.columns ?? []).map(c => ({ name: c.name, geometry: !!c.geometry })), values })

// ---------------------------------------------------------------- Saved scenarios

/** Saved scenarios of one table that match the file (format and source column names); the list order (newest first) is kept. The whole scenario is shown separately (wholeCandidates). */
export const MatchingUserScenarios = (scenarios: readonly UserScenarioRecord[] | undefined, format: string, columns: readonly string[]): UserScenarioTableRecord[] =>
    (scenarios ?? []).filter(IsTableUserScenario).filter(r => MatchesUserScenario(r.plan, { format, columns }))

/** Contents to compare (excluding destination and pack-only items; columns are ordered by source column name, so the file's column order does not matter). With keep, other columns that are not imported are excluded. */
const scenarioCore = (p: ScenarioPlanDef, keep?: Set<string>) => {
    const { defaultTable: _table, fileImportable: _file, indexes: _indexes, geometryWithReference: _ref, join: _join, columns, geometry, ...rest } = p
    const kept = columns?.filter(c => !keep || c.include !== false || keep.has(c.source))
    return JSON.parse(JSON.stringify({ ...rest, geometry: sameSridAsNoTransform(geometry), ...(kept ? { columns: _.sortBy(kept, c => c.source) } : {}) }))
}

/**
 * Converting to the same SRID as the one read is the same as not converting (when replacing or appending to an existing table, transform_srid is put in to match the destination column (ExistingTo4326 etc.)).
 * The destination is not part of the scenario, so this alone must not count as "settings changed".
 */
const sameSridAsNoTransform = (g: ScenarioPlanDef["geometry"]) => {
    const v = g as { srid?: number | null, transform_srid?: number | null }
    return v.transform_srid != null && v.transform_srid === v.srid ? { ...g, transform_srid: null } : g
}

/** Reading options decided from the file when the scenario does not state them (not compared when checking for edits) */
const AUTO_READ_KEYS = ["encoding", "sheet"] as const

/**
 * Whether the Plan built from the screen settings changed from the applied saved scenario. Columns in the file but not in the scenario (they become columns not imported) are ignored.
 * When the Plan does not pass validation it counts as unchanged (it cannot be sent, so the marker is not used).
 */
export const UserScenarioEdited = (plan: ImportPlanInput, scenario: ScenarioPlanDef): boolean => {
    const parsed = ParseImportPlan(plan)
    if (!parsed.ok || parsed.plan.kind !== "table") { return false }
    const keep = new Set((scenario.columns ?? []).map(c => c.source))
    const mine = ScenarioPlanOf(parsed.plan)
    // Reading options the scenario does not state (encoding, sheet) are decided from the file (left to it). Putting the screen's detected value in the Plan does not count as an edit.
    for (const key of AUTO_READ_KEYS) { if (scenario[key] === undefined) { delete mine[key] } }
    // The same for a reading without columns (a whole scenario kept from the list, with original names). The single-input screen always writes columns (including types decided from values),
    // so that alone does not count as an edit.
    // column_case is how column names are decided for a Plan without columns, so it is not compared with a Plan that has columns.
    const looseColumns = !scenario.columns
    if (looseColumns) { delete mine.columns; delete mine.column_case }
    // The source-name column (kz_source) is added only for multiple inputs (same as the scheduled UserScenarioImportPlan). Applying how a merged table of 2 files is read
    // to a single-file table does not count as an edit either.
    const source = parsed.plan.source as { entries?: string[], layers?: string[] }
    const multiInput = (source.entries?.length ?? 0) > 1 || (source.layers?.length ?? 0) > 1
    const theirs = _.omit(scenario, [...(multiInput ? [] : ["source_column"]), ...(looseColumns ? ["column_case"] : [])]) as ScenarioPlanDef
    return !_.isEqual(scenarioCore(mine, keep), scenarioCore(theirs))
}

/**
 * Applies a saved scenario to the screen settings ("Import with this scenario": filled in but editable). Columns in the file but not in the scenario are not imported.
 * The table name is the scenario's default table name (other destinations are unchanged). It stops importing as a pack scenario.
 */
export const ApplyUserScenario = (form: ImportFormState, scenario: UserScenarioRef): ImportFormState => {
    const p = scenario.plan
    const defs = new Map((p.columns ?? []).map(c => [c.source, c]))
    // A scenario without columns (how a table was read when importing columns with original names from the list) does not touch the column settings
    const columns: ColumnSetting[] = !p.columns ? form.columns : form.columns.map(c => {
        const d = defs.get(c.source)
        if (!d) { return { ...c, include: false } }
        return {
            source: c.source, name: d.name, type: d.type ?? null, include: d.include ?? true, normalize: (d.normalize ?? []) as ImportColumnNormalizer[],
            ...(d.timezone ? { timezone: d.timezone } : {}),
            ...(d.date_format ? { date_format: d.date_format as DateFormatSpec } : {}),
            // Columns whose original name was not kept as an alias (label: null)
            ...(d.label === null && d.name !== c.source ? { aliased: true } : {}),
        }
    })
    const g = p.geometry
    const srid = "srid" in g && g.srid !== null ? String(g.srid) : null
    const geometry: ImportFormState["geometry"] = {
        ...form.geometry,
        auto: false,
        mode: g.type,
        x: g.type === "xy" ? g.x : null,
        y: g.type === "xy" ? g.y : null,
        source: "source" in g ? g.source : null,
        // native that uses the file's value (srid: null) stays the file's value. An SRID written in the scenario is a decided one.
        srid: srid ?? (g.type === "native" ? form.geometry.srid : ""),
        sridConfirmed: srid !== null || (g.type === "native" ? form.geometry.sridConfirmed : FIXED_SRID_MODES.includes(g.type)),
        column: g.type === "none" ? form.geometry.column : g.column,
        code: g.type === "code_join" ? g.code as CodeJoinKind : form.geometry.code,
        grid: g.type === "grid" ? g.grid : form.geometry.grid,
        sources: g.type === "geocode" ? g.sources : [],
        geocoder: g.type === "geocode" ? g.geocoder : form.geometry.geocoder,
        to4326: "transform_srid" in g && g.transform_srid === TRANSFORM_SRID,
    }
    return {
        ...form,
        encoding: p.encoding ?? null,
        sheet: p.sheet ?? null,
        range: p.range ?? "",
        header_rows: p.header_rows !== undefined ? String(p.header_rows) : "",
        exclude_rows: (p.exclude_rows ?? []) as ImportExcludeRow[],
        columns,
        geometry,
        lookups: (p.lookups ?? []) as ImportLookupInput[],
        transform: p.transform?.sql ?? "",
        table_mode: p.table_mode ?? "plain",
        key_columns: p.key_columns ?? [],
        split: p.split ? { ...DefaultSplit(), ...p.split } : null,
        ...(p.source_column !== undefined ? { source_column: p.source_column } : {}),
        table: p.defaultTable,
        reference: null,
        userScenario: { uid: scenario.uid, version: scenario.version, title: scenario.title, plan: p, ...scenario.whole ? { whole: true } : {} },
    }
}

/**
 * Applies the Plan of an AI import draft (draft_import, draft_schedule_import) to the screen settings. Reading, columns and position are applied like a saved scenario
 * (ApplyUserScenario; columns in the file but not in the Plan are not imported), and the destination (schema, table name, behavior for the same name) and key are also set.
 * The saved scenario marker is not set. With schedule, the schedule is set (used only for URLs).
 * Display names of tables and columns follow the screen's rules (they are not kept in the screen state).
 */
export const ApplyDraftPlan = (form: ImportFormState, plan: ImportTablePlan, schedule?: { pattern: string, timezone: string }): ImportFormState => {
    const applied = ApplyUserScenario(form, { uid: "", version: "", title: "", plan: ScenarioPlanOf(plan) })
    const t = plan.target
    return {
        ...applied,
        userScenario: null,
        schema: t.schema,
        create_schema: t.create_schema,
        table: t.table,
        if_exists: t.if_exists,
        fit_columns: t.fit_columns ?? false,
        conflict_key: t.conflict_key ?? null,
        ...(schedule ? { schedule: { ...form.schedule, enabled: true, pattern: schedule.pattern, timezone: schedule.timezone } } : {}),
    }
}

/**
 * Whether the draft Plan may be applied to these settings (the file that was read). If the Plan lists columns and none of their source names is among the file's columns, it is not applied
 * (with another file, every column would miss and point to a column without position). A different file name alone does not stop it.
 */
export const DraftPlanFits = (form: ImportFormState, plan: ImportTablePlan): boolean =>
    !plan.columns?.length || plan.columns.some(c => form.columns.some(x => x.source === c.source))

// ---------------------------------------------------------------- AI assist

/** Keys of suggestion items ("layout" / "geometry" / "srid" / "table_name" / "column:<source column name>") */
export const AssistItemKeys = (s: ImportAssistSuggestion): string[] => [
    ...(s.layout ? ["layout"] : []),
    ...(s.geometry ? ["geometry"] : []),
    ...(s.srid ? ["srid"] : []),
    ...(s.table_name ? ["table_name"] : []),
    ...s.columns.filter(c => c.name !== null || c.type !== null || c.normalize.length > 0 || c.date_format !== null).map(c => `column:${c.source}`),
]

/**
 * Puts the selected AI suggestions (keys in selected) into the screen settings. It does not import (nothing runs without the user's confirmation).
 * The SRID is put in but not confirmed (sridConfirmed stays false; with ambiguous candidates it cannot be imported until chosen on the map).
 * Column names that collide with other or geometry columns get _2 and so on.
 */
export const ApplyAssistSuggestion = (form: ImportFormState, s: ImportAssistSuggestion, selected: Set<string>): ImportFormState => {
    let next = form
    if (s.layout && selected.has("layout")) {
        const l = s.layout
        next = {
            ...next,
            ...(l.range !== null && IMPORT_SHEET_FORMATS.includes(form.format) ? { range: l.range } : {}),
            ...(l.header_rows !== null ? { header_rows: String(l.header_rows) } : {}),
            exclude_rows: l.exclude_rows,
        }
    }
    if (s.geometry && selected.has("geometry")) {
        const g = s.geometry
        next = {
            ...next,
            geometry: {
                ...next.geometry,
                mode: g.type,
                x: g.type === "xy" ? g.x : next.geometry.x,
                y: g.type === "xy" ? g.y : next.geometry.y,
                source: g.source ?? next.geometry.source,
                code: g.code ?? next.geometry.code,
                grid: g.grid ?? next.geometry.grid,
                // When the build method changes, the SRID is decided again (from candidates unless srid is set below)
                ...(g.type !== form.geometry.mode ? { srid: "", sridConfirmed: FIXED_SRID_MODES.includes(g.type) } : {}),
            },
        }
    }
    if (s.srid && selected.has("srid")) {
        next = { ...next, geometry: { ...next.geometry, srid: String(s.srid.srid), sridConfirmed: false } }
    }
    if (s.table_name && selected.has("table_name")) {
        next = { ...next, table: s.table_name }
    }
    const picked = new Map(s.columns.filter(c => selected.has(`column:${c.source}`)).map(c => [c.source, c]))
    if (picked.size) {
        const renamed = next.columns.map(c => picked.get(c.source)?.name ?? null)
        const keep = next.columns.filter((_c, i) => renamed[i] === null).map(c => c.name)
        const names = uniqueNames(renamed.filter((n): n is string => n !== null), [next.geometry.column, ...keep, ...next.lookups.map(l => l.name)])
        let k = 0
        next = {
            ...next,
            columns: next.columns.map((c, i) => {
                const a = picked.get(c.source)
                if (!a) { return c }
                const patch: Partial<ColumnSetting> = a.type !== null ? { type: a.type, normalize: a.normalize } : a.normalize.length ? { normalize: a.normalize } : {}
                // Apply the date format suggestion (value readers were removed by SanitizeImportAssist). Applying a value reader (number, jp.date_ja, etc.) drops the date format.
                if (a.date_format) {
                    patch.date_format = a.date_format
                    patch.normalize = (patch.normalize ?? c.normalize).filter(n => !IsValueNormalizer(n))
                }
                const { date_format: dateFormat, ...rest } = c
                return {
                    ...(patch.normalize?.some(IsValueNormalizer) ? rest : { ...rest, ...(dateFormat ? { date_format: dateFormat } : {}) }),
                    ...(renamed[i] !== null ? { name: names[k++] } : {}),
                    ...patch,
                }
            }),
        }
    }
    return next
}
