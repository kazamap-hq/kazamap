import _ from "ansuko"
import { GDAL_FID_COLUMN, GDAL_FORMATS, InferImportType } from "kazamap-shared/ingest/duckdb_types"
import { GeocodeResultColumns } from "kazamap-shared/ingest/geocode"
import { GroupImportSeries, type ImportSeriesRules, type SeriesFile } from "kazamap-shared/ingest/series"
import { ApplyTranslatedColumns, TranslatedColumns } from "./auto_translate"
import { TableReaderOf } from "kazamap-shared/plugin/registry"
import {
    IMPORT_DEFAULT_GEOMETRY_COLUMN, IMPORT_LIVE_SUFFIX, IMPORT_SOURCE_COLUMN, IMPORT_TABULAR_FORMATS, type ImportColumnType, type ImportInputRead, IsImportUidSource, type ImportPlanInput, type ImportTableFormat, type ImportTableMode, type ImportTargets, RenameReservedImportColumn,
} from "kazamap-shared/types/import"
import type { TableColumn, TableListItem } from "kazamap-shared/types/tables"
import type { useImportLocale } from "@_src/locales/helper"
import { ApplyImportAliases, AsciiTableName, BuildImportPlan, CanFitColumns, ImportAliasMatches, type ImportFormState, ImportTableLabelOf, InitialColumns, InitialTableName, NO_ASCII_TABLE_NAME, ParseSrid, type PlanValidation, ReaderTableName, ToSnakeName, TRANSFORM_SRID, UserScenarioEdited, UsesSourceUid, ValidateImportPlan } from "./plan"
import { ENCODING_FORMATS, ENTRY_FORMATS } from "./formats"
import type { PreviewInputProbe, PreviewResult } from "./preview"
import type { TableIssueSource } from "./steps"
import type { UrlSourceInput } from "./url"

// State and plans for importing several inputs at once by picking from a list (files in a zip, or layers in a file).
// Rows that go to the same import target are merged into one plan (source.entries / source.layers). Columns keep their source names
// (the plan omits columns; column_case: lower for snake_case). Read settings and geometry come from the global form (guessed from the input being shown).
// A per-target override (MultiOverride: what the user changed on the selected target) replaces only the items that were changed.
// Targets are held as tables (MultiTable); files (MultiRow) belong to a table by tableId, and overrides live on the table.

export type MultiDest = "new" | "append" | "replace"

/**
 * Settings held per import target: columns, lookup (name) columns, geometry, read settings, SQL transform, table shape (new tables),
 * keys (new tables; keys of existing tables are in MultiState.keys), fit columns to the file, kz_source, world grid square split,
 * and the saved scenario applied. The scenario is per target: holding it globally made other targets look applied and show "settings changed".
 * Format, the input being shown (entry / layer) and the default schema for new tables are global; table name and schema are on MultiTable.
 */
export const DEST_KEYS = [
    "columns", "lookups", "geometry", "encoding", "sheet", "range", "header_rows", "exclude_rows", "transform", "table_mode", "key_columns", "fit_columns", "source_column", "split",
    "userScenario",
] as const satisfies readonly (keyof ImportFormState)[]
export type DestKey = typeof DEST_KEYS[number]
/** Items that force a re-read: if a target has one, its columns can differ from the global read result. */
export const DEST_READ_KEYS: DestKey[] = ["encoding", "sheet", "range", "header_rows", "exclude_rows", "transform"]

/**
 * Per-target overrides: only the items changed on that target (missing items follow the global setting, i.e. the guess).
 * Held on the table (MultiTable) so they stay when files move or the table is renamed.
 */
export type MultiOverride = Partial<Pick<ImportFormState, DestKey>>

/** Read settings that can differ per file (plan source.input_reads). sheet / range are not per file. */
export const INPUT_READ_KEYS = ["encoding", "header_rows", "exclude_rows"] as const satisfies readonly DestKey[]
/**
 * Per-file read settings: only the items changed for that file (missing items follow the target's read settings). transform is SQL applied
 * to that file only (column mapping; applied before the UNION; plan source.input_reads transform).
 */
export type InputReadOverride = Partial<Pick<ImportFormState, typeof INPUT_READ_KEYS[number]>> & { transform?: string }

/**
 * Layers per-file read settings over the target's read settings (used for re-reading the shown file, for files read in the background by the map dialog,
 * and for single-input plans). The per-file SQL is not layered: it is separate from the table's SQL, and the preview reads with the table's SQL.
 */
export const WithInputReads = (form: ImportFormState, reads: InputReadOverride | null | undefined): ImportFormState =>
    reads ? { ...form, ..._.omit(reads, ["transform"]) as Omit<InputReadOverride, "transform"> } : form

/** Per-file read settings usable for a format (encoding for ENCODING_FORMATS; header and excluded rows for tabular formats). */
export const InputReadKeysOf = (format: ImportTableFormat) => INPUT_READ_KEYS.filter(k => k === "encoding" ? ENCODING_FORMATS.includes(format) : IMPORT_TABULAR_FORMATS.includes(format))

/** Per-file read settings -> value of plan source.input_reads (items the format cannot use are omitted; null if nothing is set). */
const inputReadOf = (format: ImportTableFormat, reads: InputReadOverride | null | undefined): ImportInputRead | null => {
    if (!reads) { return null }
    const keys = InputReadKeysOf(format)
    const read: ImportInputRead = {
        ...(keys.includes("encoding") && reads.encoding ? { encoding: reads.encoding } : {}),
        ...(keys.includes("header_rows") && reads.header_rows !== undefined && reads.header_rows !== "" ? { header_rows: Number(reads.header_rows) } : {}),
        ...(keys.includes("exclude_rows") && reads.exclude_rows ? { exclude_rows: reads.exclude_rows } : {}),
        ...(reads.transform?.trim() ? { transform: { sql: reads.transform } } : {}),
    }
    return Object.keys(read).length ? read : null
}

/**
 * An import target table (tables are first-class in the state). Each file (MultiRow) belongs to exactly one table by tableId.
 * A table with no checked file (including empty frames made by "new table" and tables whose files were all moved) is not imported.
 */
export interface MultiTable {
    id: string
    dest: MultiDest
    /** Table name when dest is "new". */
    table: string
    /** Schema when dest is "new" (null follows the global default). */
    schema: string | null
    /**
     * schema is a schema to be created (each target can create its own new schema; the name is in schema, empty while typing).
     * Tables going into the global default new schema (form.create_schema) keep schema null.
     */
    createSchema?: boolean
    /** Existing table (existingKey) when dest is append / replace. */
    existing: string | null
    /**
     * Key (target.conflict_key) when the existing table is an external table. null / omitted means key-less append; [] means "update by key"
     * was chosen but no key is set yet. Cleared when the destination table is changed.
     */
    conflictKey?: string[] | null
    /** Overrides for this table (null follows the guess). */
    override: MultiOverride | null
    /**
     * Set when the name derived from the file name matched an existing table, so table became name_1: the name of that existing table
     * (shown in the target box as "park already exists"). Not set for hand-typed names or after renaming.
     */
    shadows?: string | null
    /** Lowercase column names (omitted follows the import-wide default; settable per table from bulk settings and the columns tab). */
    snake?: boolean
    /** Keep source names as display names (omitted follows the import-wide default). */
    keepLabels?: boolean
    /** Name given by AI auto-translation. If table still equals it, the plan gets estimated.table_name (not set after renaming). */
    translated?: string
    /** Column names translated by bulk "translate column names (AI)" (source column -> translation). Applied before auto-translation (translatedOf). */
    translatedColumns?: Record<string, string>
}

export interface MultiRow {
    /** File name inside the zip, or layer name. */
    input: string
    checked: boolean
    /** Table the file goes into (MultiTable id). */
    tableId: string
    /** SRID entered on screen for inputs whose CRS could not be determined (empty means not entered). */
    srid: string
    /**
     * Whether srid was confirmed on the map or typed by the user. Guesses for ambiguous candidates are not copied to the row until confirmed,
     * so an unconfirmed srid holds only the guess from unambiguous candidates (used to choose between "estimated" and "choose and confirm" on redisplay).
     */
    sridConfirmed?: boolean
    /** Read settings for this file only (changed items only). Kept on the row, so it follows the file when moved to another table. */
    reads?: InputReadOverride | null
}

/**
 * Per-input probe results (input name -> what was learned by opening it). Inputs not opened yet are absent.
 * null for formats not opened per input (the server reads the CRS at import time).
 */
export type MultiProbes = Map<string, PreviewInputProbe> | null

/** What decides a row's CRS: per-input probes, geometry settings (native or not, SRID field), and the input shown on the map and table. */
export interface MultiSridContext {
    probes: MultiProbes
    geometry: Pick<ImportFormState["geometry"], "mode" | "srid"> & { sridConfirmed?: boolean }
    previewing: string | null
}

/**
 * CRS of a row: known (determined), probing (still opening), unknown (undetermined; the SRID must be confirmed), or
 * server (format not opened per input, or geometry not built natively).
 * For an undetermined row shown on the map and table, the SRID is the one in the geometry settings (pick from candidates on the map, same as a single import).
 * For other rows it is the SRID entered on the row (the geometry settings value is copied to the row when the display switches; see previewInput in use_import_state.ts).
 */
export const MultiSridOf = (row: MultiRow, { probes, geometry, previewing }: MultiSridContext):
    { state: "known", srid: number, overridden?: boolean } | { state: "probing" | "server" } | { state: "unknown", srid: number | null, shown: boolean, estimated: boolean } => {
    if (!probes || geometry.mode !== "native") { return { state: "server" } }
    const p = probes.get(row.input)
    if (!p) { return { state: "probing" } }
    const shown = previewing === row.input
    const own = ParseSrid(shown ? geometry.srid : row.srid)
    // A CRS determined from the file can also be re-picked on the map; the re-picked value wins.
    if (p.srid) { return own && own !== p.srid ? { state: "known", srid: own, overridden: true } : { state: "known", srid: p.srid } }
    // Unconfirmed rows are read with the preread recommendation (decided on the same basis as the preread; the shown row's SRID is the on-screen guess,
    // which ignores names inside the zip). Without a recommendation, the row's SRID. estimated: not confirmed (plan estimated.srid).
    const confirmed = shown ? !!geometry.sridConfirmed : !!row.sridConfirmed
    return { state: "unknown", srid: (confirmed ? own ?? p.recommended : p.recommended ?? own) ?? null, shown, estimated: !confirmed }
}

/**
 * First split after preread completes (GroupImportSeries): files whose names form a series and whose contents (format, geometry type, columns, CRS)
 * also match go into one table; every other file gets its own table. The table name is the series name (without varying digits and directories).
 * Only applies when neither table names nor targets were touched (everything still has the same default name). files is the preread contents, in row order.
 * mergeSrid: everything is converted to 4326, so files merge even with different CRSs. merged: some table combines two or more files.
 */
export const SeriesMultiTables = (
    state: MultiState, files: SeriesFile[], filename: string, mergeSrid: boolean, taken: TakenTableName = () => false,
    /** AI auto-translation (source name -> translation). A translation is used before the ASCII part of the name or the zip name. */
    translated: (name: string) => string | undefined = () => undefined,
    /** Series merge rules (loaded in step 2, or from the scenario chosen at the entry). */
    rules: ImportSeriesRules | null = null,
): { state: MultiState, merged: boolean } => {
    const fileTable = InitialTableName(filename)
    const [only] = state.tables
    if (state.kind !== "entries" || state.tables.length !== 1 || only.table !== fileTable || only.dest !== "new" || only.schema !== null) { return { state, merged: false } }
    const { groups } = GroupImportSeries(files, { mergeSrid, rules })
    const used = new Set<string>()
    const tableOf = new Map<string, string>()
    // Tables are created in the order of their first file (so the plan order matches the one before the first split). Groups without an ASCII name
    // (Japanese only) use the zip name plus a number. A name equal to an existing table gets _1.
    const named = groups.map(g => {
        // Series names are distinct, but snake-casing can make them collide (P05-22 and p05_22), so numbering is applied here too.
        const ai = g.name === null ? undefined : translated(g.name)
        const ascii = g.name === null ? null : ai ?? AsciiTableName(g.name)
        const zipName = translated(filename.replace(/\.[^.]*$/, ""))
        const { name, shadows } = ascii === null ? { name: numberedName(zipName ?? zipBaseName(filename), n => used.has(n) || taken(n)), shadows: null } : freeName(ascii, n => used.has(n), taken)
        used.add(name)
        return { name, shadows, files: g.files, translated: ai !== undefined || (ascii === null && zipName !== undefined) ? name : undefined }
    })
    const tables: MultiTable[] = []
    for (const r of state.rows) {
        const g = named.find(x => x.files.includes(r.input))
        if (!g || tableOf.has(g.name)) { continue }
        // The previous single table's overrides stay on the first file's table.
        const id = tables.length === 0 ? only.id : NextTableId({ ...state, tables })
        tables.push({ ...only, id, table: g.name, override: tables.length === 0 ? only.override : null, shadows: g.shadows, ...g.translated ? { translated: g.translated } : {} })
        tableOf.set(g.name, id)
    }
    if (!tables.length) { return { state, merged: false } }
    return {
        state: {
            ...state,
            tables,
            rows: state.rows.map(r => (g => g ? { ...r, tableId: tableOf.get(g.name)! } : { ...r, tableId: tables[0].id })(named.find(x => x.files.includes(r.input)))),
        },
        merged: groups.some(g => g.files.length > 1),
    }
}

/**
 * Undoes the split (used when series merge rules are loaded, to split again): puts all files back into the first table named after the file
 * (same as InitialMultiState). The first table's overrides stay. The id sequence is kept in seq so earlier results do not attach to another table.
 */
export const UngroupMultiTables = (state: MultiState, filename: string): MultiState => {
    const [first] = state.tables
    if (state.kind !== "entries" || !first) { return state }
    const only: MultiTable = { ..._.omit(first, ["shadows", "translated"]), dest: "new", table: InitialTableName(filename), schema: null, createSchema: false, existing: null }
    return { ...state, seq: TableIdSeq(state), tables: [only], rows: state.rows.map(r => ({ ...r, tableId: only.id })) }
}

export interface MultiState {
    kind: "entries" | "layers"
    /** Import target tables (order is the tree order, and the order plans are sent). */
    tables: MultiTable[]
    rows: MultiRow[]
    /** Keys for writing to a history table (append): existing table (existingKey) -> column names after import. Defaults to the previous import's key if untouched. */
    keys: Record<string, string[]>
    /** Largest table id number used so far (ids of deleted or recreated tables are not reused, so earlier results do not attach to another table). */
    seq?: number
}

/** Largest table id number (current tables and those used before). */
export const TableIdSeq = (state: Pick<MultiState, "tables" | "seq">) =>
    Math.max(state.seq ?? 0, ...state.tables.map(t => Number(t.id.replace(/^t/, "")) || 0))

/** Id for a new table (t1, t2, ...; the next after those used so far). */
export const NextTableId = (state: Pick<MultiState, "tables" | "seq">) => `t${TableIdSeq(state) + 1}`

/** A new empty table (names are chosen by MultiNewTableName). */
export const NewMultiTable = (state: Pick<MultiState, "tables" | "seq">, table: string): MultiTable =>
    ({ id: NextTableId(state), dest: "new", table, schema: null, createSchema: false, existing: null, override: null })

export interface MultiInput {
    name: string
    label: string
    featureCount: number | null
}

/** Value of an existing-table option (schema and table name; NUL cannot appear in a PG identifier, so keys cannot collide). */
const existingKey = (schema: string, table: string) => `${schema}\u0000${table}`
const splitKey = (key: string) => { const [schema, table] = key.split("\u0000"); return { schema, table } }

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path

/** Schema and table name a table writes to (empty if no existing table is chosen). schema: the global default for new tables. */
export const MultiTargetOf = (table: MultiTable, schema: string) =>
    table.dest === "new" ? { schema: table.schema ?? schema, table: table.table.trim() } : table.existing ? splitKey(table.existing) : { schema: "", table: "" }

/** Key of a table's destination (same key means same table). New tables in a new schema may share a name with another schema's, so whether the schema is created is part of the key. */
const targetKeyOfTable = (t: MultiTable, schema: string) => t.dest === "new"
    ? `new\u0000${t.createSchema ? "+" : ""}${existingKey(t.schema ?? schema, t.table.trim())}`
    : `ex\u0000${t.existing ?? t.id}`

/**
 * Merges tables that ended up with the same destination: if the destination of table id equals another table's, id's files move to that table
 * and table id is removed (the other table's settings are used). Tables with an empty name or undecided destination are not merged. into is the table merged into (null if not merged).
 */
export const MergeSameTargetTables = (state: MultiState, schema: string, id: string): { state: MultiState, into: string | null } => {
    const self = state.tables.find(t => t.id === id)
    if (!self || (self.dest === "new" ? !self.table.trim() : !self.existing)) { return { state, into: null } }
    const key = targetKeyOfTable(self, schema)
    const other = state.tables.find(t => t.id !== id && targetKeyOfTable(t, schema) === key)
    if (!other) { return { state, into: null } }
    return {
        state: { ...state, tables: state.tables.filter(t => t.id !== id), rows: state.rows.map(r => r.tableId === id ? { ...r, tableId: other.id } : r) },
        into: other.id,
    }
}

/**
 * Name for an input moved into a new table ("move to another table"): derived from the input name (extension removed for files in a zip;
 * for reader types, the reader's default naming), numbered if it collides with another new table's name.
 */
export const MultiNewTableName = (state: MultiState, input: string, format: ImportTableFormat, filename: string, taken: TakenTableName = () => false): { name: string, shadows: string | null } => {
    const fileTable = InitialTableName(filename)
    if (state.kind === "entries") {
        const ascii = AsciiTableName(baseName(input).replace(/\.[^.]+$/, ""))
        const used = newTableNames(state)
        return ascii === null ? { name: numberedName(zipBaseName(filename), n => used.has(n) || taken(n)), shadows: null } : freeName(ascii, n => used.has(n), taken)
    }
    return freeName(ReaderTableName(format, input) ?? ToSnakeName(baseName(input), fileTable), n => newTableNames(state).has(n), taken)
}

/** Whether a name is taken by an existing table (in the default schema for new tables, of any type: a table cannot be created with the same name). */
export type TakenTableName = (name: string) => boolean

/** TakenTableName from the list of existing tables (for schema). */
export const TakenTableNameOf = (tables: Pick<TableListItem, "table_schema" | "table_name">[] | undefined, schema: string): TakenTableName =>
    name => (tables ?? []).some(t => t.table_schema === schema && t.table_name === name)

const newTableNames = (state: Pick<MultiState, "tables">) => new Set(state.tables.filter(t => t.dest === "new").map(t => t.table.trim()))

/** Prefix when no ASCII name is available: the zip (uploaded file) name, or "table" if that has no ASCII either. */
const zipBaseName = (filename: string) => AsciiTableName(filename.replace(/\.[^.]*$/, ""))?.slice(0, 50) ?? NO_ASCII_TABLE_NAME

/** An unused name: prefix plus number (from _1). */
const numberedName = (base: string, used: (name: string) => boolean) => {
    let k = 1
    while (used(`${base}_${k}`)) { k++ }
    return `${base}_${k}`
}

/**
 * A name that collides with neither other new tables (used) nor existing tables (taken): name_2 ... for a collision with a new table,
 * name_1 ... for an existing table (shadows is that existing table's name).
 */
const freeName = (name: string, used: (name: string) => boolean, taken: TakenTableName): { name: string, shadows: string | null } => {
    if (!used(name) && !taken(name)) { return { name, shadows: null } }
    const shadows = taken(name) ? name : null
    let k = shadows ? 1 : 2
    while (used(`${name}_${k}`) || taken(`${name}_${k}`)) { k++ }
    return { name: `${name}_${k}`, shadows }
}

/**
 * A name that collides with neither other new tables nor existing tables (taken): name_2 ... for a new table, name_1 ... for an existing one.
 */
export const FreeMultiTableName = (state: Pick<MultiState, "tables">, name: string, taken: TakenTableName = () => false) =>
    freeName(name, n => newTableNames(state).has(n), taken).name

/** Whether the table goes into a schema that is created (the global default new schema (baseCreates), or the table's own new schema). */
export const MultiTableCreatesSchema = (table: MultiTable, baseCreates: boolean) => table.dest === "new" && (table.schema === null ? baseCreates : !!table.createSchema)

/**
 * Moves a single-input table's per-file read settings into the table's read settings (overrides):
 * with one input, the per-file settings equal the target's (plan top level), so they are shown and editable in the right pane's read settings.
 * Even if other inputs are added later, the moved settings stay table settings (they are not moved back).
 * Encoding is not moved: it is decided per file in step 3, and moving it would silently change the value when tables are moved, merged or split.
 * For a single-input table, the settings field reads and writes that row's encoding (RowEncodingOf).
 */
export const FoldSingleInputReads = (state: MultiState): MultiState => {
    const count = _.countBy(state.rows, r => r.tableId)
    // Per-file SQL and encoding are not moved (the SQL does not override the table's SQL; a single-input plan uses it only when the table has no SQL; see MultiGroups).
    const KEEP = ["transform", "encoding"]
    const folds = state.rows.filter(r => r.reads && count[r.tableId] === 1 && Object.keys(_.omit(r.reads, KEEP)).length > 0)
    if (!folds.length) { return state }
    const readsOf = new Map(folds.map(r => [r.tableId, _.omit(r.reads!, KEEP) as Omit<InputReadOverride, "transform" | "encoding">]))
    return {
        ...state,
        tables: state.tables.map(t => readsOf.has(t.id) ? { ...t, override: { ...t.override, ...readsOf.get(t.id) } } : t),
        rows: state.rows.map(r => folds.includes(r) ? { ...r, reads: (k => Object.keys(k).length ? k : null)(_.pick(r.reads!, KEEP) as InputReadOverride) } : r),
    }
}

/** The only row of a single-input table (so the settings field can read and write the per-file encoding). null for two or more. */
export const SingleTableRowOf = (state: MultiState, tableId: string): MultiRow | null =>
    (rows => rows.length === 1 ? rows[0] : null)(state.rows.filter(r => r.tableId === tableId))

/**
 * Inputs that can be listed (only when there are two or more). Layers if there are several layers or types (Kiban Chizu Joho types, GPKG, FileGDB, KML folders);
 * otherwise files if the zip has several target files (Fude Polygon per-municipality .json, several Shapefiles).
 */
export const MultiInputsOf = (format: ImportTableFormat, preview: PreviewResult | null, L: ReturnType<typeof useImportLocale>): { kind: MultiState["kind"], inputs: MultiInput[] } | null => {
    const probe = preview?.probe
    if (!probe) { return null }
    if (GDAL_FORMATS.includes(format) && probe.layers.length > 1) {
        const reader = TableReaderOf(format)
        return {
            kind: "layers",
            inputs: probe.layers.map(l => ({ name: l.name, label: reader ? reader.classLabel(l.name, L.pack_text_locale) : l.name, featureCount: l.featureCount })),
        }
    }
    if (ENTRY_FORMATS.includes(format) && probe.entries.length > 1) {
        // When files with the same name exist in different folders, show the full path to tell them apart.
        const count = new Map<string, number>()
        for (const e of probe.entries) { count.set(baseName(e), (count.get(baseName(e)) ?? 0) + 1) }
        return { kind: "entries", inputs: probe.entries.map(e => ({ name: e, label: (count.get(baseName(e)) ?? 0) > 1 ? e : baseName(e), featureCount: null })) }
    }
    return null
}

/**
 * Default list: everything checked. With several files, all share one table name (the zip name; merged into one).
 * With several layers or types, each row gets its own name (reader formats use the default naming such as fgd_blda; others derive from the layer name).
 */
export const InitialMultiState = (kind: MultiState["kind"], inputs: MultiInput[], format: ImportTableFormat, filename: string): MultiState => {
    const used = new Set<string>()
    const unique = (name: string) => {
        let n = name
        for (let k = 2; used.has(n); k++) { n = `${name}_${k}` }
        used.add(n)
        return n
    }
    const fileTable = InitialTableName(filename)
    const table = (id: string, name: string): MultiTable => ({ id, dest: "new", table: name, schema: null, createSchema: false, existing: null, override: null })
    const tables = kind === "entries"
        ? [table("t1", fileTable)]
        : inputs.map((i, k) => table(`t${k + 1}`, unique(ReaderTableName(format, i.name) ?? ToSnakeName(baseName(i.name), fileTable))))
    return {
        kind,
        keys: {},
        tables,
        rows: inputs.map((i, k) => ({ input: i.name, checked: true, tableId: kind === "entries" ? "t1" : tables[k].id, srid: "" })),
    }
}

/**
 * External tables (existing tables kazamap did not import) that an import can write to: table and partitioned.
 * Views, materialized views and foreign tables cannot be written. Written with DML only (append, update by key).
 */
export const IsWritableExternal = (t: Pick<TableListItem, "type" | "table_type">) => t.type === "external" && ["table", "partitioned"].includes(t.table_type)

/**
 * Existing tables selectable for append / replace: tables kazamap imported into schemas selectable as targets, plus writable external tables.
 * External tables are included even in schemas that cannot CREATE (only rows are written, so CREATE is not needed).
 * mode is append for a history-keeping table (a <name>_live exists; writing needs a key, chosen per target in the list). External tables are always plain.
 */
export const MultiExistingTables = (tables: TableListItem[] | undefined, targets: ImportTargets | null | undefined) => {
    const all = tables ?? []
    const schemas = targets?.schemas ?? []
    const isAppend = (t: TableListItem) => all.some(x => x.table_schema === t.table_schema && x.table_name === t.table_name + IMPORT_LIVE_SUFFIX && x.type === "kazamap" && x.table_type === "mview")
    // The server can re-import only into plain tables (REIMPORTABLE_SQL), so kazamap-imported partitioned tables are excluded (they would give not_imported). External tables may be partitioned.
    return all.filter(t => (t.type === "kazamap" && t.table_type === "table" && schemas.includes(t.table_schema)) || IsWritableExternal(t))
        .map(t => ({
            key: existingKey(t.table_schema, t.table_name), schema: t.table_schema, table: t.table_name, uid: t.uid,
            mode: (t.type === "kazamap" && isAppend(t) ? "append" : "plain") as ImportTableMode,
            /** External table: written with DML only (append, update by key). No adding columns, rebuilding, or matching by kz_uid. */
            external: t.type === "external",
            /** Geometry columns (name, SRID (0 is unknown), type such as Point or Geometry). For append / replace, the import SRID follows this table's SRID. */
            geometry: (t.geom_columns ?? []).map(c => ({ name: c.name, srid: c.srid, type: c.geom_type })),
        }))
}

/**
 * Table with the same name (the new table's name, plus <name>_live if history is kept; the server checks every pg_class kind and _live):
 * "exists" for a kazamap-imported table or a writable external table (table, partitioned), so the write mode can be chosen;
 * "not_imported" for others (views, materialized views, ...). null if none.
 */
export const SameNameTableOf = (tables: TableListItem[] | undefined, schema: string, table: string, tableMode: ImportTableMode): "exists" | "not_imported" | null => {
    const same = (tables ?? []).filter(t => t.table_schema === schema && (t.table_name === table || (tableMode === "append" && t.table_name === table + IMPORT_LIVE_SUFFIX)))
    if (!same.length) { return null }
    return same.some(t => t.table_name === table && ((t.type === "kazamap" && t.table_type === "table") || IsWritableExternal(t))) ? "exists" : "not_imported"
}

/** Conversion to 4326 when writing to an existing table: follows that table's SRID (when the geometry column's SRID is known, to4326 is on exactly when it is 4326; unchanged if unknown). */
export const ExistingTo4326 = (geometry: ImportFormState["geometry"], existing: ReturnType<typeof MultiExistingTables>[number] | undefined): ImportFormState["geometry"] => {
    const column = geometry.column.trim() || IMPORT_DEFAULT_GEOMETRY_COLUMN
    const srid = existing?.geometry.find(c => c.name === column)?.srid ?? 0
    return srid > 0 && !!geometry.to4326 !== (srid === TRANSFORM_SRID) ? { ...geometry, to4326: srid === TRANSFORM_SRID } : geometry
}

/** Column name of a plan that omits columns (same as the server's defaultColumnName: source name; lowercased for snake; reserved kz_ names are renamed). Used for key candidates. */
export const MultiDefaultColumnName = (source: string, snake: boolean) => RenameReservedImportColumn(snake ? source.toLowerCase() : source)

/** Table plan from BuildImportPlan (reference data scenarios are not used, so always a table). */
type TableInput = Extract<ImportPlanInput, { kind: "table" }>

/** One import target (rows going to the same target, merged) and its plan. */
export interface MultiGroup {
    key: string
    schema: string
    table: string
    dest: MultiDest
    inputs: string[]
    /** Value of the existing-table option (null for a new table). */
    existing: string | null
    /** Writes to a history-keeping table (append); needs keys. */
    tableMode: ImportTableMode
    /** Keys to match rows (used only when tableMode is append). */
    keys: string[]
    /** Match by the file's kz_uid (no key needed). Not used when writing to an external table (kz_uid is an ordinary column there). */
    usesUid: boolean
    /** Writes to an existing external table: DML only (append, update by key). */
    external: boolean
    /** Key when writing to an external table (MultiTable conflictKey; null is key-less append). */
    conflictKey: string[] | null
    /** Has an override (columns and geometry go into the plan). Key candidates are the override's column names. */
    override: MultiOverride | null
    /** Goes into a schema to be created (the global default new schema, or the row's new schema). */
    newSchema: boolean
    /** This import creates the new schema (plan create_schema; only the first of the targets going into the same new schema). */
    createsSchema: boolean
    /** Sent after the new schema exists (waits for the createsSchema import of the same schema to finish). */
    needsSchema: boolean
    /**
     * Reason to block the import (cases the server would always reject, or that affect safety): a kazamap-imported table with the same name (exists),
     * a table not imported by kazamap with the same name (not_imported), same destination as another table (duplicate), no table chosen (no_table),
     * CRS detection in progress (probing), only some of the merged files had their CRS re-picked (srid_override; cannot be written in a plan),
     * no key chosen (history table; no_key), kz_uid column in only some files (uid_mixed; the server returns invalid_key)
     */
    problem: "exists" | "not_imported" | "duplicate" | "no_table" | "probing" | "srid_override" | "no_key" | "uid_mixed" | null
    /**
     * Warnings (do not block the import): a file with undetermined CRS (plan without SRID; the server returns unknown_srid if converting to 4326),
     * merging files with different CRSs without converting to 4326 (server mixed_crs), to4326_auto (conversion to 4326 turned on automatically because merged files have different CRSs),
     * no_conflict_key (external table with "update by key" and no key, or replace without a key; the server would return not_imported or plan validation would reject it, but this only warns).
     */
    warnings: ("mixed_crs" | "to4326_auto" | "no_conflict_key")[]
    /** Files whose CRS is undetermined (read without SRID; the server returns unknown_srid if converting to 4326; file issue no_srid). */
    noSrid: string[]
    /**
     * Columns turned into not-imported columns because the destination lacks them (names after import; plan columns[].include = false). Only for write modes
     * that match by name and do not add columns (append, kz_uid replace, external tables) and only for targets that omit columns. Key columns are never excluded (shown red in ExistingColumnsDiff).
     */
    excluded: string[]
    plan: ImportPlanInput
    validation: PlanValidation
    /** Columns matched to destination columns by alias (source column -> destination column). Empty if none. */
    aliases: Map<string, string>
    /** AI auto-translations applied to new-table columns (source column -> column name). Empty if none. */
    translated: Map<string, string>
    /**
     * uid of the saved scenario applied to this target (even if edited; null if dropped with "Cancel"). Used as the overwrite default
     * for "save as scenario" on the completion step.
     */
    usedScenario: string | null
    /** usedScenario is a whole scenario (applied to that one table). The completion step uses it as the overwrite default only when saving as a whole scenario. */
    usedWhole: boolean
}

/**
 * Groups the checked rows by import target and builds plans. Read settings and geometry are the form (global settings) with the target's override layered on;
 * columns are omitted (source names kept; lowercased for snake).
 * Per-file read settings (row reads) go to source.input_reads for merged targets and to the plan top level for single-input targets.
 * Targets with no encoding decided (null): for one input, autoEncodingOf (guessed by reading that input; null for formats where the server guesses per input).
 * Merged targets write each input's guess into source.input_reads for inputs without a per-file encoding. Guessed values are flagged in the plan's estimated.
 * nativeSridOf: SRID to put in the plan when native geometry has no CRS in its type (per input; the layer's CRS; same idea as FileSridOf).
 * With probes (formats opened per input), inputs whose CRS could not be determined get the confirmed SRID: plan srid for one input,
 * per-input SRIDs (geometry.input_srids) for merged ones (not applied to inputs that have a CRS). The SRID in the geometry settings belongs to
 * the shown input, so it is not applied to every input (it must not override the CRS of inputs with a .prj).
 * Targets whose columns or lookup columns were changed by an override write columns (no column_case).
 * New schemas (global default form.create_schema, and row createSchema) are created, per schema, only by the plan of the first new-table target
 * going into it; the others are sent after that finishes.
 * Plans for existing history tables (append) use table_mode: append and keys (keyDefaults holds keys of the previous import). New table shape and keys come from the target's settings.
 * kz_source is not added to history tables or SQL-transformed targets (they cannot be combined).
 * fit_columns is decided by usesUid even for column-omitting plans (BuildImportPlan only looks at written columns).
 * If the file has a kz_uid column no key is needed (rows match by kz_uid): decided by the override's columns if present, otherwise by the shown input's columns (sourceUid)
 * (for a column-omitting plan the server looks at the input's columns; if only the shown input has kz_uid, the server returns invalid_key when reading).
 */
export const MultiGroups = ({
    state, form: shownForm, autoEncodingOf, filename, snake, keepLabels, urlSource, tables, existingTables, keyDefaults, nativeSridOf, probes, previewing, sourceUid, uidOf,
    destColumnsOf = () => null, factsOf = () => null, aliasOff = () => false, skip = [], translatedOf = () => undefined,
}: {
    state: MultiState
    form: ImportFormState
    /** Guessed encoding of an input (from reading it or from preread; never falls back to another input's guess; null for formats where the server guesses per input). */
    autoEncodingOf: (input: string) => string | null
    filename: string
    snake: boolean
    /** "Keep source names" (display names). */
    keepLabels: boolean
    urlSource: UrlSourceInput | null
    tables: TableListItem[] | undefined
    existingTables: ReturnType<typeof MultiExistingTables>
    keyDefaults: Map<string, string[]>
    nativeSridOf: (input: string) => number | null
    probes: MultiProbes
    previewing: string | null
    /** The shown input has a kz_uid column. */
    sourceUid: boolean
    /** Whether an input has a kz_uid column (known from preread; null if unknown, then the shown input is used). */
    uidOf: (input: string) => boolean | null
    /** Columns of an existing table (uid), for matching by alias (null if not read yet). */
    destColumnsOf?: (uid: string) => TableColumn[] | null
    /** Preread columns of an input (null if not read yet). */
    factsOf?: (input: string) => FactColumns
    /** Alias matches switched off on screen (target, source column). */
    aliasOff?: (key: string, source: string) => boolean
    /** Tables not sent this time (not chosen after returning from step 5). The schema-creating role is chosen among tables that are sent. */
    skip?: readonly string[]
    /** AI auto-translation of column names (source column -> translation). */
    translatedOf?: (source: string) => string | undefined
}): MultiGroup[] => {
    const rowOf = new Map(state.rows.map(r => [r.input, r]))
    // Unchecked files (excluded entries): kept in every table's import record, so /import/<id> can show "files not imported" later.
    const excludedEntries = state.kind === "entries" ? state.rows.filter(r => !r.checked).map(r => r.input) : []
    const existingOf = new Map(existingTables.map(t => [t.key, t]))
    // Tables with checked files (in table order). newSchema: a new table going into a schema to be created.
    const groups = state.tables.flatMap(t => {
        const inputs = state.rows.filter(r => r.checked && r.tableId === t.id).map(r => r.input)
        return inputs.length ? [{
            key: t.id, ...MultiTargetOf(t, shownForm.schema), dest: t.dest, existing: t.dest === "new" ? null : t.existing, conflictKey: t.conflictKey ?? null,
            inputs, override: t.override, newSchema: MultiTableCreatesSchema(t, shownForm.create_schema), snake: t.snake ?? snake, keepLabels: t.keepLabels ?? keepLabels,
            translatedTable: !!t.translated && t.translated === t.table, translatedColumns: t.translatedColumns,
        }] : []
    })
    // Two or more tables with the same destination (new: schema and table name; existing: the option value). From the second on, sending would give table_exists or replace the earlier one.
    const targetKeyOf = (g: typeof groups[number]) => g.dest === "new" ? `new\u0000${existingKey(g.schema, g.table)}` : `ex\u0000${g.existing ?? g.key}`
    const firstOf = new Map<string, string>()
    for (const g of groups) { if (!firstOf.has(targetKeyOf(g))) { firstOf.set(targetKeyOf(g), g.key) } }
    // Per new schema, the target that creates it (the first one sent; if the creator were not sent, the other tables in that schema would always fail with schema_failed).
    const creators = new Map<string, string>()
    for (const g of groups) {
        if (g.newSchema && g.dest === "new" && !skip.includes(g.key) && !creators.has(g.schema)) { creators.set(g.schema, g.key) }
    }
    return groups.map(g => {
        const { key, dest, override, snake, keepLabels } = g
        const one = g.inputs.length === 1
        const ex = g.existing ? existingOf.get(g.existing) : undefined
        // When writing to an existing table, the 4326 conversion follows that table's SRID.
        const destForm: ImportFormState = (f => ex ? { ...f, geometry: ExistingTo4326(f.geometry, ex) } : f)({ ...shownForm, ...override })
        // For one input, its read settings go to the plan top level (a per-file SQL acts as the table SQL when the table has none; same meaning).
        const oneReads = one ? rowOf.get(g.inputs[0])!.reads : null
        const merged = one ? (f => oneReads?.transform?.trim() && !f.transform.trim() ? { ...f, transform: oneReads.transform } : f)(WithInputReads(destForm, oneReads)) : destForm
        const geometry = merged.geometry
        const perInput = !!probes && geometry.mode === "native"
        // Encoding guess (only for inputs with neither a per-file nor a table encoding).
        const autoEncodings = new Map(merged.encoding ? [] : g.inputs.flatMap(i => (e => e && !rowOf.get(i)!.reads?.encoding ? [[i, e] as const] : [])(autoEncodingOf(i))))
        const form = { ...merged, encoding: merged.encoding ?? (one ? autoEncodings.get(g.inputs[0]) ?? null : null), geometry: perInput ? { ...geometry, srid: "" } : geometry }
        const sridOf = (input: string) => MultiSridOf(rowOf.get(input)!, { probes, geometry: { mode: geometry.mode, srid: shownForm.geometry.srid, sridConfirmed: shownForm.geometry.sridConfirmed }, previewing })
        const tableMode = g.existing ? ex?.mode ?? "plain" : merged.table_mode
        // External tables: kz_uid is an ordinary column (src_kz_uid), so rows are not matched by kz_uid and a kz_uid in only some files does not block.
        const external = !!ex?.external
        const conflictKey = external ? g.conflictKey : null
        // kz_uid: the override's columns decide if present; otherwise look at all files (the shown input if preread cannot tell for some file).
        // If only some files have it, the server returns invalid_key when reading.
        const uids = g.inputs.map(uidOf)
        const known = uids.every(u => u !== null)
        const uidMixed = !external && !override?.columns && known && uids.some(Boolean) && !uids.every(Boolean)
        const usesUid = !external && (override?.columns ? UsesSourceUid(override.columns) : known ? uids.every(Boolean) : sourceUid)
        const keys = tableMode !== "append" || usesUid ? [] : g.existing ? state.keys[g.existing] ?? keyDefaults.get(g.existing) ?? [] : merged.key_columns
        const same = dest === "new" && !g.newSchema ? SameNameTableOf(tables, g.schema, g.table, tableMode) : null
        const unknownStates = g.inputs.map(i => [i, sridOf(i)] as const).flatMap(([i, s]) => s.state === "unknown" ? [[i, s] as const] : [])
        const unknown = unknownStates.map(([i, s]) => [i, s.srid] as const)
        // Merging inputs with different CRSs into one table without choosing 4326 conversion: the server returns mixed_crs when reading. Only a warning here.
        const srids = new Set(g.inputs.map(sridOf).flatMap(s => s.state === "known" || s.state === "unknown" ? [s.srid] : []))
        // Inputs whose file-determined CRS was re-picked: if the CRSs of all merged inputs agree, it becomes the plan srid (everything read with it).
        // Otherwise it cannot be written in the contract (input_srids only applies to files without a CRS), so it blocks.
        const overridden = g.inputs.some(i => (s => s.state === "known" && !!s.overridden)(sridOf(i)))
        const forced = overridden && srids.size === 1 ? [...srids][0] : null
        const problem = dest !== "new" && !g.table ? "no_table" as const : firstOf.get(targetKeyOf(g)) !== key ? "duplicate" as const : same ? same
            : g.inputs.some(i => sridOf(i).state === "probing") ? "probing" as const
                : overridden && srids.size > 1 ? "srid_override" as const
                    : uidMixed ? "uid_mixed" as const
                        // A key is needed only to re-import into an existing history table (the server accepts a new table without keys).
                        : tableMode === "append" && g.existing && keys.length === 0 && !usesUid ? "no_key" as const : null
        // A new table merging files with different CRSs while 4326 conversion is OFF turns it ON automatically and notifies.
        // For existing tables the conversion follows the table's SRID (ExistingTo4326), so it stays a mixed_crs warning.
        // Rows with undecided SRID (null) are not counted as "different CRS".
        const knownSrids = [...srids].filter(x => x !== null)
        const autoTo4326 = !ex && knownSrids.length > 1 && !geometry.to4326
        const warnings: MultiGroup["warnings"] = [
            ...autoTo4326 ? ["to4326_auto" as const] : srids.size > 1 && !geometry.to4326 ? ["mixed_crs" as const] : [],
            ...external && (dest === "replace" || conflictKey !== null) && !conflictKey?.length ? ["no_conflict_key" as const] : [],
        ]
        const inputSrids = Object.fromEntries(unknown.flatMap(([i, srid]) => srid ? [[i, srid]] : []))
        // Columns are written only for targets whose columns or lookup columns were changed by an override (otherwise omitted: source names, lowercased for snake).
        const writesColumns = !!(override?.columns || override?.lookups)
        // For existing tables, columns are matched by alias. A column-omitting target builds columns from preread columns (only when the merged inputs' columns agree)
        // and writes them only when something matched. SQL-transformed targets are not matched: file columns differ from imported columns.
        const destColumns = ex && !merged.transform.trim() ? destColumnsOf(ex.uid) : null
        // New-table column names get the AI auto-translation (snake only). Existing tables follow the destination's column names, so it is not applied
        // (the destination may have non-ASCII column names). SQL-transformed targets are not translated: file columns differ from imported columns.
        const translating = dest === "new" && snake && !merged.transform.trim()
        const factColumns = (destColumns || translating) && !writesColumns ? (facts => facts.every(Boolean) && _.uniq(facts.map(f => f!.columns.map(c => c.name).join("\u0000"))).length === 1
            ? InitialColumns(facts[0]!.columns.map(c => ({ name: c.name, geometry: /^GEOMETRY/i.test(c.type) })), form.format as ImportTableFormat, snake, geometry.column, true)
            : null)(g.inputs.map(factsOf)) : null
        const aliasBase = writesColumns ? form.columns : factColumns
        const aliases = aliasBase && destColumns
            ? ImportAliasMatches(aliasBase, s => MultiDefaultColumnName(s, snake), destColumns, external, s => aliasOff(key, s))
            : new Map<string, string>()
        // Columns missing in the destination become not-imported columns, only for write modes that match by name and do not add columns
        // (append, kz_uid replace, external tables; not fit_columns). Key columns (history key, external table key) are kept (red in ExistingColumnsDiff). kz_uid (the row ID unless external) is not excluded.
        const fits = !external && merged.fit_columns && CanFitColumns(tableMode, dest === "new" ? null : dest)
        const addsColumns = fits || !(dest === "append" || usesUid || external)
        const keyNames = [...keys, ...conflictKey ?? []]
        const excluded = factColumns && destColumns && !addsColumns
            ? ApplyImportAliases(factColumns, aliases).filter(c => c.include && (external || !IsImportUidSource(c.source)) && !destColumns.some(d => d.name === c.name) && !keyNames.includes(c.name)).map(c => c.name)
            : []
        const translatedBase = translating ? writesColumns ? form.columns : factColumns : null
        const translated = translatedBase
            ? TranslatedColumns(translatedBase, s => MultiDefaultColumnName(s, snake), s => g.translatedColumns?.[s] ?? translatedOf(s), geometry.column.trim() || IMPORT_DEFAULT_GEOMETRY_COLUMN)
            : new Map<string, string>()
        const aliasColumns = !writesColumns && (aliases.size || excluded.length || translated.size) ? factColumns : null
        const { columns, ...built } = BuildImportPlan({
            ...form,
            ...autoTo4326 ? { geometry: { ...form.geometry, to4326: true } } : {},
            entry: state.kind === "layers" ? form.entry : null,
            layer: null,
            columns: ApplyTranslatedColumns(ApplyImportAliases(writesColumns ? form.columns : aliasColumns ?? [], aliases), translated).map(c => excluded.includes(c.name) ? { ...c, include: false } : c),
            lookups: override?.lookups ?? [],
            key_columns: keys,
            reference: null,
            schema: g.schema,
            create_schema: creators.get(g.schema) === key,
            table: g.table,
            table_mode: tableMode,
            if_exists: dest === "new" ? "error" : dest,
            conflict_key: conflictKey,
        }, filename, perInput ? (one ? unknown[0]?.[1] ?? forced : forced) : nativeSridOf(g.inputs[0]), urlSource, dest !== "new", external, keepLabels) as TableInput
        const { label: _fileLabel, ...builtTarget } = built.target
        const fit = !external && merged.fit_columns && CanFitColumns(tableMode, built.target.if_exists ?? null)
        const inputs = state.kind === "entries"
            ? (one ? { entry: g.inputs[0] } : { entries: g.inputs })
            : (one ? { layer: g.inputs[0] } : { layers: g.inputs })
        const inputReads = one ? [] : g.inputs.flatMap(i => (r => r ? [[i, r] as const] : [])(inputReadOf(merged.format, (reads => autoEncodings.has(i) ? { ...reads, encoding: autoEncodings.get(i) } : reads)(rowOf.get(i)!.reads))))
        // Flags for values filled in by guess: encoding, unconfirmed CRS (preread recommendation or unambiguous guess),
        // how the geometry is built (not set on this table and not the file's own shape), and columns with no type decided (only for plans that write columns).
        const writtenColumns = writesColumns ? form.columns : aliasColumns ?? []
        const guessedColumns = writtenColumns.filter(c => c.include && c.type === null).map(c => c.source)
        const estimated = {
            ...autoEncodings.size && (one ? !!form.encoding : true) ? { encoding: true as const } : {},
            ...unknownStates.some(([, s]) => s.srid && s.estimated) ? { srid: true as const } : {},
            ...!override?.geometry && !["native", "none"].includes(geometry.mode) ? { geometry: true as const } : {},
            ...guessedColumns.length ? { columns: guessedColumns } : {},
            ...g.translatedTable && dest === "new" ? { table_name: true as const } : {},
            ...translated.size ? { names: [...translated.keys()] } : {},
        }
        const plan: ImportPlanInput = {
            ...built,
            ...(writesColumns || aliasColumns ? { columns } : snake ? { column_case: "lower" as const } : {}),
            ...(!one && (built.geometry as { type?: string } | undefined)?.type === "native" && Object.keys(inputSrids).length
                ? { geometry: { ...(built.geometry as object), input_srids: inputSrids } as TableInput["geometry"] } : {}),
            source: {
                ...built.source, ...inputs, ...(inputReads.length ? { input_reads: Object.fromEntries(inputReads) } : {}),
                ...built.source.type === "upload" && excludedEntries.length ? { excluded_entries: excludedEntries } : {},
            },
            // Display name from the inputs (the input's name for one, the common prefix for merged). BuildImportPlan uses the file name.
            target: { ...builtTarget, ...(fit ? { fit_columns: true } : {}), ...(ImportTableLabelOf(keepLabels, g.table, one ? [g.inputs[0]] : []) === null ? { label: null } : {}) },
            // kz_source cannot be added to external tables.
            ...(!one && !external && form.source_column && tableMode !== "append" && !form.transform.trim() ? { source_column: true } : {}),
            ...Object.keys(estimated).length ? { estimated } : {},
        }
        // Saved-scenario flag: re-checked against the plan after the list's changes (no columns, kz_source, ...). BuildImportPlan checks the plan before columns are dropped,
        // so it is attached here for plans that do not write columns (each table of a whole scenario).
        const used = form.userScenario
        if (used && plan.kind === "table" && !UserScenarioEdited(plan, used.plan)) { plan.user_scenario = { uid: used.uid, version: used.version } }
        else if ("user_scenario" in plan) { delete plan.user_scenario }
        return {
            key, schema: g.schema, table: g.table, dest, inputs: g.inputs, existing: g.existing, tableMode, keys, usesUid, external, conflictKey, override,
            newSchema: g.newSchema, createsSchema: creators.get(g.schema) === key, needsSchema: g.newSchema && creators.get(g.schema) !== key,
            problem, warnings, noSrid: unknown.flatMap(([i, srid]) => srid ? [] : [i]), excluded, plan, validation: ValidateImportPlan(plan), aliases, translated, usedScenario: form.userScenario?.uid ?? null, usedWhole: !!form.userScenario?.whole,
        }
    })
}

/** Columns found by preread (name and type). Same shape as columns in PrereadFacts. */
type FactColumns = { columns: { name: string, type: string }[] } | null

/** PG type name (format_type) -> import type (IMPORT_COLUMN_TYPES). null for types that cannot be compared. */
const pgImportType = (type: string): ImportColumnType | null => {
    const t = type.toLowerCase().replace(/\(.*\)/, "").trim()
    if (["text", "character varying", "varchar", "character", "char"].includes(t)) { return "text" }
    if (["integer", "smallint"].includes(t)) { return "integer" }
    if (t === "bigint") { return "bigint" }
    if (t === "numeric") { return "numeric" }
    if (["double precision", "real"].includes(t)) { return "double precision" }
    if (t === "boolean") { return "boolean" }
    if (t === "date") { return "date" }
    if (t === "timestamp without time zone") { return "timestamp" }
    if (t === "timestamp with time zone") { return "timestamptz" }
    if (t === "time without time zone") { return "time" }
    if (["jsonb", "json"].includes(t)) { return "jsonb" }
    if (t === "bytea") { return "bytea" }
    return null
}

/** Whether values of the imported type fit the table's type (anything fits text; integer widens; date goes to timestamp). false if they may not fit. */
const fitsType = (from: ImportColumnType, to: ImportColumnType): boolean =>
    from === to || to === "text"
    || (to === "bigint" && from === "integer")
    || (["numeric", "double precision"].includes(to) && ["integer", "bigint", "numeric", "double precision"].includes(from))
    || (to === "timestamptz" && ["timestamp", "date"].includes(from))
    || (to === "timestamp" && from === "date")

/** Column differences from an existing table (ExistingColumnsDiff; split into red and yellow by ExistingColumnsIssues). */
export interface ExistingColumnsDiffResult {
    /**
     * Columns only on the importing side. Fails for append, kz_uid replace and external tables (unless fit_columns; red: could not be made not-imported columns),
     * added for other replaces and for fit_columns without kz_uid (see added).
     */
    unknown: string[]
    /** Columns not imported because the destination lacks them (MultiGroup.excluded; yellow). */
    excluded: string[]
    /** No column matches at all (counting not-imported columns too; possible wrong destination; red). */
    noMatch: boolean
    /** The table has a BEFORE INSERT trigger (makes required yellow: it can still import if the trigger fills the value). */
    trigger: boolean
    /** Imported columns the table cannot take values for (GENERATED ALWAYS identity, generated columns). PG makes the import fail. */
    generated: string[]
    added: boolean
    /** Columns only in the table (filled with empty or default; fails if NOT NULL without default). For external tables only nullable columns without default. For rebuilt, the columns that disappear. */
    missing: string[]
    /** replace with fit_columns and no kz_uid: rebuilt in the file's shape (missing is the columns that disappear; types are not compared). */
    rebuilt: boolean
    /** Columns only in the table that are NOT NULL without default (adding rows fails). Counted for kazamap tables too. */
    required: string[]
    /** Columns whose types differ (values of the imported type may not fit the table's type). */
    types: string[]
}

/**
 * Compares the columns with the existing table when writing to it (a warning): imported column names (plan columns; if omitted, the names the server would give
 * the preread columns by the same rules) against the table's columns (excluding kz_ columns and geometry columns). Returns the differences (null if they match,
 * if some file has no preread, or for fit_columns re-import by kz_uid). Types are compared using the preread type (the plan's type for columns whose type is set).
 */
export const ExistingColumnsDiff = (
    g: Pick<MultiGroup, "plan" | "usesUid" | "external"> & Partial<Pick<MultiGroup, "excluded">>, facts: FactColumns[], tableColumns: { name: string, type: string, not_null?: boolean, default?: string | null }[], snake: boolean,
    { generated: generatedColumns = [], trigger = false }: { generated?: string[], trigger?: boolean } = {},
): ExistingColumnsDiffResult | null => {
    const excluded = g.excluded ?? []
    const plan = g.plan
    // For fit_columns re-import by kz_uid, the server adds or rebuilds columns, so no comparison. fit_columns without kz_uid reports added columns and
    // columns missing in the file (empty in new rows) for append, and growing and disappearing columns (rebuilt) for replace.
    if (plan.kind !== "table" || (plan.target.fit_columns && g.usesUid)) { return null }
    const rebuilt = !!plan.target.fit_columns && plan.target.if_exists === "replace"
    // Preread columns (imported name -> guessed type).
    const factTypes = facts.every(Boolean)
        ? new Map(facts.flatMap(f => f!.columns
            // External tables import kz_uid as an ordinary column (src_kz_uid).
            .filter(c => !/^GEOMETRY/i.test(c.type) && (g.external || !IsImportUidSource(c.name)) && !(c.name === GDAL_FID_COLUMN && !IMPORT_TABULAR_FORMATS.includes(plan.format as ImportTableFormat)))
            .map(c => [MultiDefaultColumnName(c.name, snake), InferImportType(c.type)] as const)))
        : null
    const incoming: { name: string, type: ImportColumnType | null }[] | null = plan.columns
        ? [
            ...plan.columns.filter(c => c.include && (g.external || !IsImportUidSource(c.source)))
                .map(c => ({ name: c.name, type: c.type ?? factTypes?.get(MultiDefaultColumnName(c.source, snake)) ?? null })),
            ...(plan.lookups ?? []).map(l => ({ name: l.name, type: "text" as const })),
        ]
        : factTypes ? [...factTypes].map(([name, type]) => ({ name, type })) : null
    if (!incoming) { return null }
    // geocode also writes precision and matched-address columns (count them, otherwise the table's geocode_level etc. look like "columns not in the file" on append / replace).
    const geometry = plan.geometry as { type: string, level_column?: string | null, address_column?: string | null } | undefined
    if (geometry?.type === "geocode") { incoming.push(...GeocodeResultColumns(geometry).map(name => ({ name, type: "text" as const }))) }
    // kz_ columns of an external table are the user's columns (not kazamap's).
    const table = tableColumns.filter(c => (g.external || !c.name.startsWith("kz_")) && !/^(geometry|geography)\b/i.test(c.type))
    const names = incoming.map(c => c.name)
    const unknown = [
        ...names.filter(n => !table.some(c => c.name === n)),
        ...plan.source_column && !tableColumns.some(c => c.name === IMPORT_SOURCE_COLUMN) ? [IMPORT_SOURCE_COLUMN] : [],
    ]
    const missing = table.filter(c => !names.includes(c.name)).map(c => c.name)
    const types = incoming.filter(c => {
        const to = pgImportType(table.find(t => t.name === c.name)?.type ?? "")
        return !!c.type && !!to && !fitsType(c.type, to)
    }).map(c => c.name)
    // Write modes that match by name and do not add columns (append, kz_uid replace, external tables) fail on columns only on the importing side. Other replaces add them (server keepColumns, swap).
    // Append without kz_uid also adds them with fit_columns (server insert addColumns).
    const added = !!plan.target.fit_columns || !(plan.target.if_exists === "append" || g.usesUid || g.external)
    const generated = names.filter(n => generatedColumns.includes(n))
    // Columns the table cannot take values for are not counted as table-only columns (not writing them is correct).
    const unwritable = missing.filter(n => !generatedColumns.includes(n))
    // NOT NULL columns without default fail when rows are added (required; counted for kazamap tables too).
    // For external tables, columns with a default (including serial and BY DEFAULT identity) are not counted.
    const hasDefault = (n: string) => !!table.find(c => c.name === n)?.default
    const required = unwritable.filter(n => !hasDefault(n) && table.find(c => c.name === n)?.not_null)
    const left = unwritable.filter(n => (!g.external || !hasDefault(n)) && !required.includes(n))
    // No column matches at all (neither imported columns nor columns made not-imported).
    const noMatch = names.length + excluded.length > 0 && table.length > 0 && !names.some(n => table.some(c => c.name === n))
    if (rebuilt) {
        // Rebuilding drops columns not in the file, including geometry (if not created) and unwritable columns. Types and generated columns follow the file, so they are not compared.
        const geometry = plan.geometry as { type: string, column?: string } | undefined
        const geometryColumns = tableColumns.filter(c => /^(geometry|geography)\b/i.test(c.type)).map(c => c.name)
            .filter(n => !geometry || geometry.type === "none" || n !== (geometry.column ?? IMPORT_DEFAULT_GEOMETRY_COLUMN))
        const removed = [...missing, ...geometryColumns]
        return unknown.length || removed.length ? { unknown, excluded: [], noMatch: false, trigger, generated: [], added, missing: removed, required: [], types: [], rebuilt } : null
    }
    return unknown.length || excluded.length || noMatch || left.length || required.length || types.length || generated.length
        ? { unknown, excluded, noMatch, trigger, generated, added, missing: left, required, types, rebuilt } : null
}

/**
 * Red and yellow for column differences: a column missing in the destination is yellow if it will be added (existing_added), yellow if made a not-imported column (existing_excluded),
 * red if it cannot be (columns_unexcludable) / NOT NULL columns without default missing in the file are red (columns_required; yellow columns_required_trigger with a BEFORE INSERT trigger) /
 * no matching column at all is red (columns_no_match) / other columns missing in the file, type differences and unwritable columns are yellow (PG decides in the end)
 */
export const ExistingColumnsIssues = (diff: ExistingColumnsDiffResult | null, external: boolean): Pick<TableIssueSource, "warnings"> & { stops: NonNullable<TableIssueSource["stops"]> } => {
    if (!diff) { return { stops: [], warnings: [] } }
    const stops: NonNullable<TableIssueSource["stops"]> = [
        ...diff.noMatch ? [{ code: "columns_no_match" as const }] : [],
        ...diff.unknown.length && !diff.added ? [{ code: "columns_unexcludable" as const, detail: diff.unknown }] : [],
        ...diff.required.length && !diff.trigger ? [{ code: "columns_required" as const, detail: diff.required }] : [],
    ]
    const warnings: TableIssueSource["warnings"] = [
        ...diff.unknown.length && diff.added ? [{ code: "existing_added" as const, detail: diff.unknown }] : [],
        ...diff.excluded.length ? [{ code: "existing_excluded" as const, detail: diff.excluded }] : [],
        ...diff.required.length && diff.trigger ? [{ code: "columns_required_trigger" as const, detail: diff.required }] : [],
        ...diff.missing.length ? [{ code: external ? "external_missing" as const : diff.rebuilt ? "existing_removed" as const : "existing_missing" as const, detail: diff.missing }] : [],
        ...diff.types.length ? [{ code: "existing_types" as const, detail: diff.types }] : [],
        ...diff.generated.length ? [{ code: "existing_generated" as const, detail: diff.generated }] : [],
    ]
    return { stops, warnings }
}

/**
 * SRID of the geometry differs from the existing table (a warning): the SRID to import (4326 if converting to 4326, else the plan SRID, else per-file SRIDs)
 * against the SRID of the table's geometry column. Returns [imported SRID, table SRID] if they differ (null if unknown).
 */
export const ExistingGeometryDiff = (g: Pick<MultiGroup, "plan">, existing: ReturnType<typeof MultiExistingTables>[number], fileSrids: (number | null)[]): string[] | null => {
    // Replace that rebuilds in the file's shape (fit_columns) also creates the geometry column with the file's SRID.
    if (g.plan.kind !== "table" || (g.plan.target.fit_columns && g.plan.target.if_exists === "replace")) { return null }
    // The plan input type (zod input) does not type the geometry contents, so read only the fields used.
    const geometry = g.plan.geometry as { type: string, column?: string, srid?: number | null, transform_srid?: number | null } | undefined
    if (!geometry || geometry.type === "none") { return null }
    const table = existing.geometry.find(c => c.name === (geometry.column ?? IMPORT_DEFAULT_GEOMETRY_COLUMN))?.srid ?? 0
    if (table <= 0) { return null }
    const transform = geometry.transform_srid ?? null
    const own = geometry.srid ?? null
    const incoming = transform ? [transform] : own ? [own] : _.uniq(fileSrids.filter((n): n is number => !!n))
    const other = incoming.find(n => n !== table)
    return other ? [String(other), String(table)] : null
}

/** Contents found by preread (what DestIssueSource looks at; part of PrereadFacts). */
type FactContent = { shape: string | null, columns: { name: string, type: string }[] } | null

/** Shape family (point, linestring, polygon; without Multi, Z, M). null for types that accept any shape (Geometry, GeometryCollection). */
const shapeFamilyOf = (type: string): string | null => {
    const t = type.toLowerCase().replace(/^multi/, "").replace(/(zm|z|m)$/, "")
    return t === "line" ? "linestring" : ["point", "linestring", "polygon"].includes(t) ? t : null
}

/**
 * Material for the issues of one destination (split out of the step 3 check in use_import_state.ts). Which part owns which issue is decided in CollectTableIssues:
 * - red: stop (MultiGroup.problem, schema), files of different formats merged (format_mixed), a different geometry type into a typed geometry column of an existing table
 *   (geometry_type), red column differences (ExistingColumnsIssues), files whose encoding is unconfirmed (encodingOpen)
 * - yellow: files with undetermined or unconfirmed CRS (file issues), mixed geometry types (new tables: an untyped geometry column results),
 *   columns missing in some merged files (columns_mixed, per file), yellow column differences, geometry SRID differences, extra (unreadable SQL, import in progress, ...)
 */
export const DestIssueSource = (g: MultiGroup, ctx: {
    stop: TableIssueSource["stop"]
    /** Format and contents per input from preread (null if not read yet). */
    formatOf: (input: string) => string | null
    factsOf: (input: string) => FactContent
    encodingOpen: (input: string) => boolean
    /** Files whose CRS is not confirmed (step 3 not done, still guessed from the evidence). */
    sridOpen: (input: string) => boolean
    /** Guess that needs confirmation (empty string if no input is identified). */
    pending: string | null
    existing: ReturnType<typeof MultiExistingTables>[number] | undefined
    /** Columns of the existing table (null if not read), columns that cannot take values, and whether it has a BEFORE INSERT trigger. */
    tableColumns: { name: string, type: string, not_null?: boolean, default?: string | null }[] | null
    generated?: string[]
    trigger?: boolean
    /** Whether to compare columns (kz_uid re-import of a single file is shown in the write-mode field). */
    compareColumns: boolean
    fileSrids: (number | null)[]
    snake: boolean
    extra?: TableIssueSource["warnings"]
}): TableIssueSource => {
    const facts = g.inputs.map(ctx.factsOf)
    const known = facts.every(Boolean)
    // Files of different formats merged into one table (sending always fails).
    const formats = _.uniq(g.inputs.map(ctx.formatOf).filter((f): f is string => !!f))
    // Geometry types (new table: mixed is yellow; typed column of an existing table: a different type is red).
    const shapes = known ? _.uniq(facts.flatMap(f => f!.shape ? [f!.shape] : [])) : []
    const geometry = g.plan.kind === "table" ? g.plan.geometry as { type: string, column?: string } | undefined : undefined
    const column = ctx.existing && geometry && geometry.type !== "none" ? ctx.existing.geometry.find(c => c.name === (geometry.column ?? IMPORT_DEFAULT_GEOMETRY_COLUMN)) : undefined
    const columnFamily = column ? shapeFamilyOf(column.type) : null
    const wrongShapes = columnFamily ? shapes.filter(x => shapeFamilyOf(x) !== columnFamily) : []
    // Columns missing in some merged files (become NULL; per file; SQL-transformed tables are not compared).
    const transformed = g.plan.kind === "table" && !!g.plan.transform
    const columnsOf = (f: FactContent) => f!.columns.filter(c => !/^GEOMETRY/i.test(c.type)).map(c => c.name.toLowerCase())
    const all = g.inputs.length > 1 && known && !transformed ? _.uniq(facts.flatMap(f => columnsOf(f))) : []
    const gaps = all.length ? g.inputs.flatMap((input, i) => (lack => lack.length ? [{ input, lack }] : [])(all.filter(c => !columnsOf(facts[i]).includes(c)))) : []
    const diff = ctx.existing && ctx.tableColumns && ctx.compareColumns
        ? ExistingColumnsDiff(g, facts.map(f => f && { columns: f.columns }), ctx.tableColumns, ctx.snake, { generated: ctx.generated, trigger: ctx.trigger }) : null
    const columns = ExistingColumnsIssues(diff, g.external)
    const geometryDiff = ctx.existing && ctx.tableColumns ? ExistingGeometryDiff(g, ctx.existing, ctx.fileSrids) : null
    // Tables that do not build geometry from file coordinates (grid code, code join, address) do not care about the file's CRS.
    const ownCrs = !geometry || !["grid", "code_join", "geocode"].includes(geometry.type)
    const open = ownCrs ? g.inputs.filter(ctx.sridOpen) : []
    return {
        tableId: g.key,
        stop: ctx.stop,
        stops: [
            ...g.dest === "new" && formats.length > 1 ? [{ code: "format_mixed" as const, detail: formats }] : [],
            ...wrongShapes.length ? [{ code: "geometry_type" as const, detail: wrongShapes }] : [],
            ...columns.stops,
        ],
        encodingOpen: g.inputs.filter(ctx.encodingOpen),
        warnings: [
            ...g.warnings.map(code => ({ code })),
            ...ownCrs ? g.noSrid.map(input => ({ code: "no_srid" as const, input })) : [],
            ...open.map(input => ({ code: "srid_unconfirmed" as const, input })),
            ...ownCrs && !open.length && ctx.pending !== null ? [{ code: "srid_unconfirmed" as const, ...ctx.pending ? { input: ctx.pending } : {} }] : [],
            ...shapes.length > 1 && !wrongShapes.length ? [{ code: "shape_mixed" as const, detail: shapes }] : [],
            ...gaps.map(x => ({ code: "columns_mixed" as const, file: x.input, detail: x.lack })),
            ...columns.warnings,
            ...geometryDiff ? [{ code: "existing_geometry" as const, detail: geometryDiff }] : [],
            ...ctx.extra ?? [],
        ],
        validation: g.validation.issues,
    }
}
