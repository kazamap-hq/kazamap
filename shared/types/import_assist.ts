// Types for the AI assist of data import: request, structured-output schema, validation and suggestion.
//
// Flow: the web UI builds the schema and a few sample rows (ImportAssistRequest) and shows them to the user. After the user agrees,
// POST /imports/assist asks the AI provider configured in app.yaml (ai) with structured output (ImportAssistOutputJsonSchema).
// The response is validated by ParseImportAssistOutput and SanitizeImportAssist, and the resulting ImportAssistSuggestion is returned.
// The web UI shows it item by item and only the items the user picks go into the screen's settings.
// Nothing is imported until the user presses "import": the AI only suggests a plan.
//
// Suggestion items use the same value ranges as the corresponding ImportPlan items (column types, normalizers, excluded rows,
// how to build geometry, code kinds). The AI is not asked to write the whole plan, so that items the AI must not decide
// (source, target, ...) never appear in its output. Once applied to the screen, the plan is validated as usual by BuildImportPlan -> ParseImportPlan.
// Shared by the api and the web UI, so it must not depend on Node APIs.

import * as z from "zod"
import { TABLE_LABEL_MAX_LENGTH } from "./tables"
import { CanonicalId, CodeKeys, Grids } from "../plugin/registry"
import {
    CompileDateFormat, DATE_FORMAT_MAX_PATTERNS, DateFormatBaseOf, DateFormatIssues, DateFormatPackContext, type DateFormatSpec, DateFormatTypeOf,
    ParseDateFormat, PrepareDateFormatValue,
} from "../ingest/date_format"
import {
    DATE_FORMAT_PATTERN_MAX_LENGTH, DATE_FORMAT_TYPES, IMPORT_COLUMN_TYPES, IMPORT_EXCLUDE_ROWS, IMPORT_SHEET_FORMATS, IMPORT_TABULAR_FORMATS, ImportColumnNormalizers, ImportTableFormatSchema,
    IsReservedImportColumn, IsValidPgIdentifier, IsValueNormalizer, NUMBER_NORMALIZE_TYPES, NormalizerTypes, ToImportJsonSchema, type ImportColumnNormalizer,
    type ImportColumnType, type ImportPlanIssue,
} from "./import"

// ------------------------------------------------------------------ Settings and providers

/**
 * AI provider of an organization key (ai.provider in app.yaml). ollama is called through an OpenAI-compatible API (/v1).
 * gemini is used only for relaying conversations inside the UI (POST /ai/messages). The set may change, so check membership with includes.
 */
export const AI_PROVIDERS = ["anthropic", "openai", "gemini", "ollama"] as const
export type AiProvider = (typeof AI_PROVIDERS)[number]

/**
 * Providers that can run the import AI assist (structured output; provider.ts in the api). gemini is excluded:
 * structured output is not written in Gemini's format. The set may change, so check membership with includes.
 */
export const IMPORT_ASSIST_PROVIDERS = ["anthropic", "openai", "ollama"] as const satisfies readonly AiProvider[]
export type ImportAssistProvider = (typeof IMPORT_ASSIST_PROVIDERS)[number]

export const IsImportAssistProvider = (provider: AiProvider): provider is ImportAssistProvider =>
    (IMPORT_ASSIST_PROVIDERS as readonly AiProvider[]).includes(provider)

/** The ai block of GET /imports/targets (no key is returned) */
export interface ImportAiInfo {
    /** Whether this user can use the AI assist (ai is set in app.yaml, the user's role is in ai.access, and provider is in IMPORT_ASSIST_PROVIDERS) */
    enabled: boolean
    provider: ImportAssistProvider | null
    model: string | null
    /** Whether to have the AI translate only Japanese names after preread (ai.auto_translate in app.yaml). Both are false unless enabled. */
    auto_translate: { table_names: boolean, column_names: boolean }
}

// ------------------------------------------------------------------ What is sent (shown to the user, who must agree)

/**
 * What to ask the AI to suggest. layout: table read range, header rows and excluded rows / columns: meaning, type and normalizers of columns /
 * names: English snake_case column names / geometry: how to build the geometry / srid: coordinate system
 */
export const IMPORT_ASSIST_TASKS = ["layout", "columns", "names", "geometry", "srid"] as const
export type ImportAssistTask = (typeof IMPORT_ASSIST_TASKS)[number]

/** Number of sample values sent per column (only the schema and a few sample rows are sent) */
export const ASSIST_SAMPLE_ROWS = 5
/** Maximum number of columns sent */
export const ASSIST_COLUMNS_MAX = 200
/** Maximum length of one value sent (longer values are cut) */
export const ASSIST_VALUE_MAX = 200
/** Maximum rows and columns of the top cells of the table (for layout: lets the AI read headings, title rows and notes) */
export const ASSIST_CELL_ROWS = 30
export const ASSIST_CELL_COLUMNS = 40
/** Maximum length of the coordinate-system hint text (.prj, or text the user pasted from a spec or metadata) */
export const ASSIST_HINT_MAX = 20_000
/** Maximum number of glossary pairs (display name of a column of an existing table -> column name) */
export const ASSIST_GLOSSARY_MAX = 200

const value = z.string().max(ASSIST_VALUE_MAX)

const assistColumn = z.object({
    /** Original column name */
    name: z.string().min(1).max(1024),
    /** DuckDB type in the preview (VARCHAR, BIGINT, GEOMETRY, ...) */
    type: z.string().max(64),
    samples: z.array(value.nullable()).max(ASSIST_SAMPLE_ROWS),
    /** A fixed column name (a column matched by name or alias to a column of an existing table). names must return this name as is. */
    fixed_name: z.string().min(1).max(63).optional(),
})

/** One glossary pair (label: display name of a column of an existing table, name: its column name) */
const glossaryEntry = z.object({
    label: z.string().min(1).max(TABLE_LABEL_MAX_LENGTH),
    name: z.string().min(1).max(63),
})
export type ImportGlossaryEntry = z.infer<typeof glossaryEntry>

const assistRequest = z.object({
    tasks: z.array(z.enum(IMPORT_ASSIST_TASKS)).min(1).max(IMPORT_ASSIST_TASKS.length)
        .refine(a => new Set(a).size === a.length, { message: "duplicated" }),
    /** File name (a hint such as a zone number or a prefecture name) */
    filename: z.string().max(256),
    format: ImportTableFormatSchema,
    /** xlsx sheet name */
    sheet: z.string().max(256).optional(),
    /** Top cells of the table (xlsx or CSV read without headings; only for layout) */
    cells: z.array(z.array(value.nullable()).max(ASSIST_CELL_COLUMNS)).max(ASSIST_CELL_ROWS).optional(),
    /** Columns as currently read (including geometry-typed columns) */
    columns: z.array(assistColumn).max(ASSIST_COLUMNS_MAX),
    /** Hint text such as coordinate systems (contents of .prj, or spec text pasted by the user) */
    hint_text: z.string().max(ASSIST_HINT_MAX).optional(),
    /** Glossary (only for names; looked up with POST /imports/glossary). Aligns the English names with column names of existing tables. */
    glossary: z.array(glossaryEntry).max(ASSIST_GLOSSARY_MAX).optional(),
    /** Language for reasons and notes */
    language: z.enum(["en", "ja"]).default("en"),
})

export type ImportAssistRequest = z.infer<typeof assistRequest>
export type ImportAssistRequestInput = z.input<typeof assistRequest>

export const ParseImportAssistRequest = (v: unknown): { ok: true, request: ImportAssistRequest } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = assistRequest.safeParse(v)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: toIssues(res.error) }
}

/** Body of POST /imports/glossary: the file's column names and the destination schema (if one display name has several translations, the one in this schema is chosen) */
const glossaryRequest = z.object({
    names: z.array(z.string().max(1024)).max(ASSIST_COLUMNS_MAX),
    schema: z.string().max(63).optional(),
})

export type ImportGlossaryRequest = z.infer<typeof glossaryRequest>

/** Response of POST /imports/glossary */
export interface ImportGlossaryResponse {
    glossary: ImportGlossaryEntry[]
}

export const ParseImportGlossaryRequest = (v: unknown): { ok: true, request: ImportGlossaryRequest } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = glossaryRequest.safeParse(v)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: toIssues(res.error) }
}

/** Maximum size of the request (kept within the api's 100 KB JSON body limit; FitImportAssistRequest trims it) */
export const ASSIST_REQUEST_MAX_BYTES = 90_000

const jsonBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length

/**
 * Trims the request to ASSIST_REQUEST_MAX_BYTES, reducing in this order: hint text, top cell rows, glossary (halved each time;
 * suggestions work without it), samples per column, value length, then cells and hint text entirely.
 * Column names are never reduced: if too many columns do not fit, the request is returned as is and the api answers 400.
 */
export const FitImportAssistRequest = <T extends ImportAssistRequestInput>(req: T): T => {
    let r = req
    while (jsonBytes(r) > ASSIST_REQUEST_MAX_BYTES) {
        if (r.hint_text && r.hint_text.length > 500) { r = { ...r, hint_text: r.hint_text.slice(0, Math.floor(r.hint_text.length / 2)) }; continue }
        if (r.cells && r.cells.length > 5) { r = { ...r, cells: r.cells.slice(0, Math.floor(r.cells.length * 2 / 3)) }; continue }
        if (r.glossary?.length) { r = { ...r, glossary: r.glossary.length > 1 ? r.glossary.slice(0, Math.floor(r.glossary.length / 2)) : undefined }; continue }
        const most = Math.max(0, ...r.columns.map(c => c.samples.length))
        if (most > 1) { r = { ...r, columns: r.columns.map(c => ({ ...c, samples: c.samples.slice(0, most - 1) })) }; continue }
        const longest = Math.max(0, ...r.columns.flatMap(c => c.samples.map(v => v?.length ?? 0)), ...(r.cells ?? []).flat().map(v => v?.length ?? 0))
        if (longest > 20) {
            const n = Math.floor(longest / 2)
            const cut = (v: string | null) => v && v.length > n ? v.slice(0, n) : v
            r = { ...r, columns: r.columns.map(c => ({ ...c, samples: c.samples.map(cut) })), ...(r.cells ? { cells: r.cells.map(row => row.map(cut)) } : {}) }
            continue
        }
        if (r.cells?.length) { r = { ...r, cells: undefined }; continue }
        if (r.hint_text) { r = { ...r, hint_text: undefined }; continue }
        break
    }
    return r
}

// ------------------------------------------------------------------ Automatic translation (POST /imports/translate)
//
// After preread, only Japanese names (table and column names containing non-Latin characters) are translated in a single call.
// The UI sends this only when ai.auto_translate is on (no consent screen: turning it on is the consent).
// The per-file AI assist (names in /imports/assist) stays as it is.

/** Maximum number of table names and of columns to translate */
export const TRANSLATE_TABLES_MAX = 500
export const TRANSLATE_COLUMNS_MAX = 500
/** Maximum length of a translated table name (same as InitialTableName; leaves room for a suffix such as _1) */
export const TRANSLATE_TABLE_NAME_MAX = 50

const translateRequest = z.object({
    /** Table names to translate (file, sheet or layer name without extension; a common prefix for grouped files) */
    tables: z.array(z.string().min(1).max(256)).max(TRANSLATE_TABLES_MAX),
    /** Columns to translate (original column name and sample values from the first file that has it) */
    columns: z.array(assistColumn.omit({ type: true, fixed_name: true })).max(TRANSLATE_COLUMNS_MAX),
    /** Glossary (looked up with POST /imports/glossary) */
    glossary: z.array(glossaryEntry).max(ASSIST_GLOSSARY_MAX).optional(),
}).refine(r => r.tables.length + r.columns.length > 0, { message: "nothing to translate" })

export type ImportTranslateRequest = z.infer<typeof translateRequest>
export type ImportTranslateRequestInput = z.input<typeof translateRequest>

export const ParseImportTranslateRequest = (v: unknown): { ok: true, request: ImportTranslateRequest } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = translateRequest.safeParse(v)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: toIssues(res.error) }
}

/** Structured-output shape (original name -> English snake_case). Every field is required (same as assistOutput). */
const translateOutput = z.object({
    tables: z.array(z.object({ source: z.string(), name: z.string() })),
    columns: z.array(z.object({ source: z.string(), name: z.string() })),
})

export type ImportTranslateOutput = z.infer<typeof translateOutput>

export const ImportTranslateOutputJsonSchema: Record<string, unknown> = (() => {
    const { $schema: _drop, ...schema } = z.toJSONSchema(translateOutput, { target: "draft-7" }) as Record<string, unknown>
    return schema
})()

export const ParseImportTranslateOutput = (v: unknown): { ok: true, output: ImportTranslateOutput } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = translateOutput.safeParse(v)
    return res.success ? { ok: true, output: res.data } : { ok: false, issues: toIssues(res.error) }
}

/** Response of POST /imports/translate (original name -> translated name; unusable names are left out) */
export interface ImportTranslateResponse {
    tables: Record<string, string>
    columns: Record<string, string>
    provider: ImportAssistProvider
    model: string
    usage: { input_tokens: number | null, output_tokens: number | null }
}

/** English snake_case (starts with a lowercase letter; only lowercase letters, digits and _) */
const SNAKE_NAME = /^[a-z][a-z0-9_]*$/

/**
 * Keeps only the usable translations from the AI, checked against the names that were sent (the AI output is untrusted input).
 * Only names that were sent (the first one wins on duplicates); English snake_case within a length usable as a PG identifier
 * (table names up to TRANSLATE_TABLE_NAME_MAX); column names must not start with kz_.
 * Collisions among translated names are not checked here: the caller decides what happens when two columns get the same translation in one table.
 */
export const SanitizeImportTranslate = (output: ImportTranslateOutput, request: ImportTranslateRequest): Pick<ImportTranslateResponse, "tables" | "columns"> => {
    const pick = (pairs: { source: string, name: string }[], known: Set<string>, ok: (name: string) => boolean) => {
        const out: Record<string, string> = {}
        for (const p of pairs) {
            const name = p.name.trim()
            if (!known.has(p.source) || Object.hasOwn(out, p.source) || !SNAKE_NAME.test(name) || !ok(name)) { continue }
            out[p.source] = name
        }
        return out
    }
    return {
        tables: pick(output.tables, new Set(request.tables), n => n.length <= TRANSLATE_TABLE_NAME_MAX),
        columns: pick(output.columns, new Set(request.columns.map(c => c.name)), n => IsValidPgIdentifier(n) && !IsReservedImportColumn(n)),
    }
}

/** Trims the request to ASSIST_REQUEST_MAX_BYTES, reducing the glossary (halved each time), then the number of samples, then value length (names are never reduced) */
export const FitImportTranslateRequest = <T extends ImportTranslateRequestInput>(req: T): T => {
    let r = req
    while (jsonBytes(r) > ASSIST_REQUEST_MAX_BYTES) {
        if (r.glossary?.length) { r = { ...r, glossary: r.glossary.length > 1 ? r.glossary.slice(0, Math.floor(r.glossary.length / 2)) : undefined }; continue }
        const most = Math.max(0, ...r.columns.map(c => c.samples.length))
        if (most > 0) { r = { ...r, columns: r.columns.map(c => ({ ...c, samples: c.samples.slice(0, most - 1) })) }; continue }
        break
    }
    return r
}

/** Used as the input of the MCP tool (import assist) */
export const ImportAssistRequestJsonSchema = () => ToImportJsonSchema(assistRequest, { io: "input" })

// ------------------------------------------------------------------ AI output (JSON Schema for structured output)

/** What a column means. The set may change, so check membership with includes. */
export const IMPORT_ASSIST_MEANINGS = [
    "address", "municipality_code", "postal_code", "longitude", "latitude", "x", "y", "wkt", "wkb", "geojson", "mesh_code",
    "identifier", "name", "category", "date", "number", "text", "other",
] as const
export type ImportAssistMeaning = (typeof IMPORT_ASSIST_MEANINGS)[number]

/** Meanings whose columns stay text even when they look numeric (code columns are kept as text) */
export const CODE_MEANINGS: ImportAssistMeaning[] = ["municipality_code", "postal_code", "mesh_code", "identifier"]

/** Geometry kinds that can be suggested (the contents of grid and code_join are IDs of region packs) */
export const IMPORT_ASSIST_GEOMETRY_TYPES = ["none", "native", "xy", "wkt", "wkb", "geojson", "grid", "code_join"] as const
export type ImportAssistGeometryType = (typeof IMPORT_ASSIST_GEOMETRY_TYPES)[number]

/**
 * The shape the AI is asked to write. To fit structured-output limits (e.g. OpenAI strict), every field is required and absent values are written as null.
 * Numeric ranges, integer-ness and string lengths cannot be expressed in JSON Schema for some providers, so they are not written here
 * and are checked in SanitizeImportAssist. Value ranges are validated by ParseImportAssistOutput (shape) and SanitizeImportAssist (matching against the columns that were sent).
 */
const assistOutput = z.object({
    layout: z.object({
        /** A1-style range (xlsx only; from the heading row to the end of the data) */
        range: z.string().nullable(),
        header_rows: z.number().nullable(),
        exclude_rows: z.array(z.enum(IMPORT_EXCLUDE_ROWS)),
        reason: z.string(),
    }).nullable(),
    columns: z.array(z.object({
        /** Original column name (one of the names that were sent) */
        source: z.string(),
        /** Column name after import (English snake_case) */
        name: z.string().nullable(),
        type: z.enum(IMPORT_COLUMN_TYPES).nullable(),
        /** Normalizer IDs (those of region packs; aliases from before packs are accepted too and mapped in SanitizeImportAssist, which validates them) */
        normalize: z.array(z.string()),
        meaning: z.enum(IMPORT_ASSIST_MEANINGS),
        /** Short description of the column (shown on screen only) */
        label: z.string(),
        /** Date/time format spec. year is the year for formats without one (null means the year of the import date). */
        date_format: z.object({
            patterns: z.array(z.string()),
            year: z.number().nullable(),
        }).nullable(),
    })),
    geometry: z.object({
        type: z.enum(IMPORT_ASSIST_GEOMETRY_TYPES),
        x: z.string().nullable(),
        y: z.string().nullable(),
        source: z.string().nullable(),
        /** Grid ID (for grid; e.g. jp.mesh of a region pack) */
        grid: z.string().nullable(),
        /** Code ID (for code_join; e.g. jp.municipality of a region pack) */
        code: z.string().nullable(),
        reason: z.string(),
    }).nullable(),
    srid: z.object({
        srid: z.number().nullable(),
        reason: z.string(),
    }).nullable(),
    table_name: z.string().nullable(),
    notes: z.string(),
})

export type ImportAssistOutput = z.infer<typeof assistOutput>

/** JSON Schema passed to structured output (output_config.format of Anthropic, response_format of OpenAI) */
export const ImportAssistOutputJsonSchema: Record<string, unknown> = (() => {
    const { $schema: _drop, ...schema } = z.toJSONSchema(assistOutput, { target: "draft-7" }) as Record<string, unknown>
    return schema
})()

export const ParseImportAssistOutput = (v: unknown): { ok: true, output: ImportAssistOutput } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = assistOutput.safeParse(v)
    return res.success ? { ok: true, output: res.data } : { ok: false, issues: toIssues(res.error) }
}

// ------------------------------------------------------------------ Suggestion (after validation; the response of POST /imports/assist)

export interface ImportAssistColumn {
    source: string
    /** null means no change (unusable or duplicate names were dropped) */
    name: string | null
    type: ImportColumnType | null
    normalize: ImportColumnNormalizer[]
    meaning: ImportAssistMeaning
    label: string
    /** Date/time format spec. Invalid formats and formats matching none of the samples were dropped. When set, type is a date/time type and normalize has no value reader. */
    date_format: DateFormatSpec | null
}

export interface ImportAssistSuggestion {
    layout: { range: string | null, header_rows: number | null, exclude_rows: (typeof IMPORT_EXCLUDE_ROWS)[number][], reason: string } | null
    columns: ImportAssistColumn[]
    geometry: {
        type: ImportAssistGeometryType
        x: string | null
        y: string | null
        source: string | null
        grid: string | null
        code: string | null
        reason: string
    } | null
    srid: { srid: number, reason: string } | null
    table_name: string | null
    notes: string
    /** Items dropped because they do not match the columns that were sent or cannot be used in the plan (shown on screen; e.g. "columns.foo.name") */
    dropped: string[]
}

export interface ImportAssistResponse {
    suggestion: ImportAssistSuggestion
    provider: ImportAssistProvider
    model: string
    usage: { input_tokens: number | null, output_tokens: number | null }
}

/**
 * Validates the AI's date/time format spec. Patterns are trimmed, empty and duplicate ones dropped, at most 8 kept.
 * The type is kept if it is already a date/time type, otherwise derived from the patterns (DateFormatTypeOf).
 * Returns null if a pattern is invalid (DateFormatIssues; era names need the pack's table).
 * Also returns null when there are non-empty samples and none of them matches (a format that cannot read the samples is not offered;
 * values that do not match are handled by the default error, chosen in the screen's dialog).
 */
const sanitizeDateFormat = (d: { patterns: string[], year: number | null }, type: ImportColumnType | null, samples: (string | null)[]): { spec: DateFormatSpec, type: ImportColumnType } | null => {
    const patterns = [...new Set(d.patterns.map(p => p.trim()).filter(p => p && p.length <= DATE_FORMAT_PATTERN_MAX_LENGTH && !p.includes("\0")))].slice(0, DATE_FORMAT_MAX_PATTERNS)
    if (!patterns.length) { return null }
    const infos = patterns.map(ParseDateFormat).flatMap(p => p.ok ? [p.info] : [])
    const target = type && DATE_FORMAT_TYPES.includes(type) ? type : infos.length ? DateFormatTypeOf(infos) : "date"
    const needsYear = infos.some(i => i.hasDate && !i.hasYear)
    const year = d.year !== null && Number.isInteger(d.year) && d.year >= 1 && d.year <= 9999 ? d.year : "import" as const
    const spec: DateFormatSpec = { patterns, ...(needsYear ? { year } : {}) }
    const pack = DateFormatPackContext()
    if (DateFormatIssues(spec, { eras: !!pack.eras?.length, type: target }).length) { return null }
    const filled = samples.filter((v): v is string => v !== null && PrepareDateFormatValue(v) !== "")
    if (filled.length) {
        const compiled = CompileDateFormat(spec, target, { ...pack, base: DateFormatBaseOf() })
        if (!filled.some(v => compiled.match(v).pattern !== null)) { return null }
    }
    return { spec, type: target }
}

const A1_RANGE = /^[A-Za-z]{1,3}[1-9][0-9]{0,6}(:[A-Za-z]{1,3}[1-9][0-9]{0,6})?$/
const GEOMETRY_TYPE_PATTERN = /^GEOMETRY\b|^WKB_BLOB$/i
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n) : s
/** Maximum length of reasons and notes (they are only shown on screen, so they are cut) */
const TEXT_MAX = 2000

/**
 * Keeps only what can go into the plan, checked against what was sent (the AI output is untrusted input).
 * - Items that were not asked for (not in tasks) are dropped.
 * - Columns only if their name was sent (the first one wins on duplicates). A name must be usable as a PG identifier, must not start with kz_,
 *   and must not collide with other suggested names. A column with a fixed name (fixed_name) gets that name; other columns must not collide with it.
 * - Normalizers only if the ID exists in this build (aliases are mapped) and matches the type (number for numeric types, the defined type for ones like jp.date_ja).
 *   Code columns turn a numeric type into text.
 * - Geometry only if its column names are among the columns sent. native only when the file has a geometry column.
 * - The range is for xlsx only and in A1 form. Header rows are 0 to 20. SRID is 1 to 999999.
 */
export const SanitizeImportAssist = (output: ImportAssistOutput, request: ImportAssistRequest): ImportAssistSuggestion => {
    const dropped: string[] = []
    const tasks = request.tasks
    const has = (t: ImportAssistTask) => tasks.includes(t)
    const dataColumns = request.columns.filter(c => !GEOMETRY_TYPE_PATTERN.test(c.type)).map(c => c.name)
    const known = new Set(dataColumns)
    const hasNative = request.columns.some(c => GEOMETRY_TYPE_PATTERN.test(c.type))

    // ---- Read range
    let layout: ImportAssistSuggestion["layout"] = null
    if (has("layout") && output.layout && IMPORT_TABULAR_FORMATS.includes(request.format)) {
        const l = output.layout
        let range = l.range?.trim().toUpperCase() || null
        if (range && (!IMPORT_SHEET_FORMATS.includes(request.format) || !A1_RANGE.test(range))) { dropped.push("layout.range"); range = null }
        let headerRows = l.header_rows
        if (headerRows !== null && !(Number.isInteger(headerRows) && headerRows >= 0 && headerRows <= 20)) { dropped.push("layout.header_rows"); headerRows = null }
        layout = { range, header_rows: headerRows, exclude_rows: [...new Set(l.exclude_rows)], reason: clip(l.reason, TEXT_MAX) }
    }

    // ---- Columns
    const columns: ImportAssistColumn[] = []
    if (has("columns") || has("names")) {
        const fixedNames = new Map(request.columns.flatMap(c => c.fixed_name ? [[c.name, c.fixed_name] as const] : []))
        const usedNames = new Set<string>(fixedNames.values())
        const samplesOf = new Map(request.columns.map(c => [c.name, c.samples]))
        const seen = new Set<string>()
        for (const c of output.columns) {
            if (!known.has(c.source)) { dropped.push(`columns.${c.source}`); continue }
            if (seen.has(c.source)) { continue }
            seen.add(c.source)
            let name: string | null = null
            const fixed = fixedNames.get(c.source)
            if (has("names") && fixed !== undefined) {
                name = fixed
                if (c.name !== null && c.name.trim() !== fixed) { dropped.push(`columns.${c.source}.name`) }
            } else if (has("names") && c.name !== null) {
                const n = c.name.trim()
                if (IsValidPgIdentifier(n) && !IsReservedImportColumn(n) && !usedNames.has(n)) {
                    name = n
                    usedNames.add(n)
                } else {
                    dropped.push(`columns.${c.source}.name`)
                }
            }
            let type: ImportColumnType | null = has("columns") ? c.type : null
            if (type && CODE_MEANINGS.includes(c.meaning) && NUMBER_NORMALIZE_TYPES.includes(type)) { type = "text" }
            const normalize = has("columns") ? [...new Set(c.normalize)].filter(n => {
                const id = CanonicalId("normalizer", n)
                const types = NormalizerTypes(id)
                const ok = ImportColumnNormalizers().includes(id) && (types === null || (!!type && types.includes(type)))
                if (!ok) { dropped.push(`columns.${c.source}.normalize.${n}`) }
                return ok
            }).map(n => CanonicalId("normalizer", n)) : []
            // A format spec sets the type to date/time and drops the value reader
            const dateFormat = has("columns") && c.date_format ? sanitizeDateFormat(c.date_format, type, samplesOf.get(c.source) ?? []) : null
            if (has("columns") && c.date_format && !dateFormat) { dropped.push(`columns.${c.source}.date_format`) }
            if (dateFormat) {
                type = dateFormat.type
                for (const n of normalize.filter(IsValueNormalizer)) { dropped.push(`columns.${c.source}.normalize.${n}`) }
            }
            // Only one value reader (number, jp.date_ja, ...) is kept: the first
            const reader = dateFormat ? undefined : normalize.find(IsValueNormalizer)
            for (const n of normalize.filter(n => IsValueNormalizer(n) && n !== reader && !dateFormat)) { dropped.push(`columns.${c.source}.normalize.${n}`) }
            columns.push({
                source: c.source, name, type, normalize: normalize.filter(n => !IsValueNormalizer(n) || n === reader), meaning: c.meaning, label: clip(c.label, TEXT_MAX),
                date_format: dateFormat?.spec ?? null,
            })
        }
    }

    // ---- Geometry
    let geometry: ImportAssistSuggestion["geometry"] = null
    if (has("geometry") && output.geometry) {
        const g = output.geometry
        const grid = g.type === "grid" && g.grid ? CanonicalId("grid", g.grid) : null
        const code = g.type === "code_join" && g.code ? CanonicalId("code", g.code) : null
        const ok = g.type === "none" ? true
            : g.type === "native" ? hasNative
                : g.type === "xy" ? !!g.x && !!g.y && known.has(g.x) && known.has(g.y) && g.x !== g.y
                    : g.type === "code_join" ? !!g.source && known.has(g.source) && !!code && CodeKeys().some(k => k.id === code)
                        : g.type === "grid" ? !!g.source && known.has(g.source) && !!grid && Grids().some(x => x.id === grid)
                            : !!g.source && known.has(g.source)
        if (ok) {
            geometry = {
                type: g.type,
                x: g.type === "xy" ? g.x : null,
                y: g.type === "xy" ? g.y : null,
                source: ["wkt", "wkb", "geojson", "grid", "code_join"].includes(g.type) ? g.source : null,
                grid,
                code,
                reason: clip(g.reason, TEXT_MAX),
            }
        } else {
            dropped.push("geometry")
        }
    }

    // ---- SRID (grid, code_join and none do not choose an SRID)
    let srid: ImportAssistSuggestion["srid"] = null
    if (has("srid") && output.srid?.srid !== null && output.srid?.srid !== undefined && !["none", "grid", "code_join"].includes(geometry?.type ?? "")) {
        const n = output.srid.srid
        if (Number.isInteger(n) && n >= 1 && n <= 999999) { srid = { srid: n, reason: clip(output.srid.reason, TEXT_MAX) } } else { dropped.push("srid") }
    }

    // ---- Table name
    let tableName: string | null = null
    if (has("names") && output.table_name !== null) {
        const t = output.table_name.trim()
        if (IsValidPgIdentifier(t)) { tableName = t } else { dropped.push("table_name") }
    }

    return { layout, columns, geometry, srid, table_name: tableName, notes: clip(output.notes, TEXT_MAX), dropped }
}

const toIssues = (error: z.ZodError): ImportPlanIssue[] => error.issues.map(i => ({
    path: i.path.filter((p): p is string | number => typeof p !== "symbol"),
    code: i.code,
    message: i.message,
}))
