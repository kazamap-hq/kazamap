// ImportPlan for data import, and the types of the import job API.
//
// ImportPlan is defined once with zod; the TS type (z.infer), validation (ParseImportPlan) and the JSON Schema (ImportPlanJsonSchema(), used for the AI's
// structured output and the input of MCP tools) are all derived from it.
// Shared by the api and the web UI, so it must not depend on Node APIs.
//
// Validation here only covers "is the shape correct". Anything that needs the DB (can the target schema be CREATEd in, does a table of the same name exist, ...)
// is judged by the api.

import * as z from "zod"
import { CORE_COLUMN_NORMALIZERS, IMPORT_COLUMN_TYPES, type ImportColumnType, LICENSE_CLASSES, type LicenseClass, MASTER_NAME_RE } from "../plugin/types"
import type { ImportAiInfo } from "./import_assist"
import { GEOCODE_ADDRESS_COLUMN, GEOCODE_LEVEL_COLUMN, GeocoderFor, type GeocodeResultLevel } from "../ingest/geocode"
import { SCENARIO_SCOPE_ID_RE, SCENARIO_SCOPE_VALUE_MAX, SCENARIO_SCOPE_VALUES_MAX, ScenarioScopeIssues } from "../ingest/scenarios"
import {
    CanonicalFormat, CanonicalId, CodeKeys, Geocoders, Grids, NormalizerOf, Normalizers, ScenarioOf, Scenarios, RasterScenarioOf, RasterReaderOf, RasterReaders, TableReaderOf, TableReaders,
} from "../plugin/registry"
import { UID_RE } from "../uid"
import type { LonLatBoxes } from "../helpers/lonlat_box"
import { TABLE_GROUP_MAX_LENGTH, TABLE_LABEL_MAX_LENGTH } from "./tables"
import {
    CompileDateFormat, DATE_FORMAT_MAX_PATTERNS, type DateFormatContext, type DateFormatIssue, DateFormatIssues, DateFormatPackContext, type DateFormatSpec,
    DateFormatTypeOf, ParseDateFormat, PrepareDateFormatValue,
} from "../ingest/date_format"
import { URL_FEATURE_SERVICES, URL_FILE_SERVICES, URL_MAX_LENGTH, URL_RESOURCE_SERVICES, URL_SERVICES, type UrlService } from "../ingest/url_source"

/** Version of ImportPlan. Bump it when the shape changes (a saved Plan is read as the old shape when it is re-run). */
export const IMPORT_PLAN_VERSION = 1

/** Maximum length of a PG identifier (NAMEDATALEN - 1, in bytes). */
export const PG_IDENTIFIER_MAX_BYTES = 63

/** Suffix of the `_live` view of an append table. */
export const IMPORT_LIVE_SUFFIX = "_live"

/**
 * Prefix of the columns kazamap adds to an imported table. It keeps them from colliding with id / uid / created_at and so on in the source data.
 * It starts with a letter because Shapefile (dBASE) and ArcGIS require column names to start with a letter, so names do not change when exported.
 * No product name is baked in.
 * Every name starting with this prefix (case-insensitive) is reserved and cannot be used for data or geometry columns
 * (so system columns added later will not collide with existing imports; names used inside the append `_live` fit here too).
 */
export const IMPORT_SYSTEM_COLUMN_PREFIX = "kz_"

/** Names of the columns kazamap adds. */
export const IMPORT_COLUMNS = {
    /** Primary key (UID, CHAR(19)). For append, the ID of the entity. */
    uid: "kz_uid",
    /** append: ID of the version (UID, primary key). */
    id: "kz_id",
    /** append: time the version was written (clock_timestamp()). In `_live`, the time of the first version. */
    created_at: "kz_created_at",
    /** append: a column only in `_live`. Time of that version (the same shape as _live in kazamap_meta). */
    updated_at: "kz_updated_at",
    /** append: the deletion version. */
    deleted_at: "kz_deleted_at",
    /** append: the kazamap user who wrote the version. */
    created_user_uid: "kz_created_user_uid",
} as const satisfies Record<string, `${typeof IMPORT_SYSTEM_COLUMN_PREFIX}${string}`>

/** Whether the name is reserved by kazamap (cannot be used for data or geometry columns). */
export const IsReservedImportColumn = (name: string) => name.toLowerCase().startsWith(IMPORT_SYSTEM_COLUMN_PREFIX)

/**
 * If a column name of the file is a reserved name (starts with kz_), prefixes it with src_ (kz_source -> src_kz_source). The import screen's initial column names and
 * the column names used when a Plan omits columns (ReadSource in the api) must be built the same way.
 */
export const RenameReservedImportColumn = (name: string) => IsReservedImportColumn(name) ? `src_${name}` : name

/**
 * Whether a column of the file is kazamap's entity key (kz_uid), for re-importing an exported file. Case is ignored: Shapefile and others uppercase column names.
 * If the column exists it is not imported as a column but used as the row's kz_uid (a kz_uid that does not exist is a new row, one that exists is an update).
 * When a Plan writes columns, it counts only if the column is listed with include: true (name is not used; dropping it makes a normal import that assigns new kz_uid values).
 */
export const IsImportUidSource = (source: string) => source.toLowerCase() === IMPORT_COLUMNS.uid

/** Whether a column of the file is a name of a column kazamap adds. When kz_uid is used as the entity key, these columns are not imported: kazamap reassigns version IDs and times. */
export const IsImportSystemSource = (source: string) => (Object.values(IMPORT_COLUMNS) as string[]).includes(source.toLowerCase())

/** Default name of the geometry column. */
export const IMPORT_DEFAULT_GEOMETRY_COLUMN = "geom"

/** Maximum number of columns (a PG table allows 1600; room is left for kazamap's columns). */
export const IMPORT_COLUMNS_MAX = 1500

/** Maximum number of key columns used to match rows on re-import. */
export const IMPORT_KEY_COLUMNS_MAX = 16

// ------------------------------------------------------------------ formats

/**
 * Core formats whose import target is a PG table (vector GIS and tabular formats).
 * The table readers of region packs (jp.fgd = the basic items of Basic Map Information (Kiban Chizu Joho); source.layer is the kind, such as BldA) use the reader's ID as the format as is.
 */
export const IMPORT_TABLE_FORMATS = [
    // tabular
    "csv", "tsv", "xlsx", "json", "parquet",
    // vector GIS
    "geojson", "topojson", "shapefile", "gpkg", "kml", "kmz", "gpx", "flatgeobuf", "gml", "dxf", "filegdb", "geoparquet",
] as const
/** A format (a core one, or the ID of a region pack's reader, namespaced). */
export type ImportTableFormat = (typeof IMPORT_TABLE_FORMATS)[number] | `${string}.${string}`
/** Usable formats (core first, then region pack readers). */
export const ImportTableFormats = (): ImportTableFormat[] => [...IMPORT_TABLE_FORMATS, ...TableReaders().map(r => r.id as ImportTableFormat)]

/**
 * Raster. kazamap converts it to a COG in EPSG:3857 and stores it, and the tile server serves it.
 * geotiff: GeoTIFF / COG (.tif / .tiff; as a zip when it comes with a world file (.tfw)). image_world_file: a zip of PNG / JPEG plus a world file.
 * Raster readers of region packs (jp.fgd_dem = the digital elevation model of Basic Map Information (Kiban Chizu Joho); a zip of GML or an .xml; source.entry is the kind (DEM5A and so on; the finer one when omitted)).
 */
export const IMPORT_RASTER_FORMATS = ["geotiff", "image_world_file"] as const
export type ImportRasterFormat = (typeof IMPORT_RASTER_FORMATS)[number] | `${string}.${string}`
export const ImportRasterFormats = (): ImportRasterFormat[] => [...IMPORT_RASTER_FORMATS, ...RasterReaders().map(r => r.id as ImportRasterFormat)]

/**
 * Resampling when converting to 3857 (GDAL names). auto is decided by the value type (ResolveRasterResampling in shared/ingest/raster.ts):
 * palette and single-band integer data use nearest so class values are not made up by interpolation (same reason as EXACT of ST_ColorMap); everything else uses bilinear.
 */
export const IMPORT_RASTER_RESAMPLINGS = ["auto", "nearest", "bilinear", "cubic", "average", "mode"] as const
export type ImportRasterResampling = (typeof IMPORT_RASTER_RESAMPLINGS)[number]

/** Maximum length of a raster's display name. */
export const RASTER_NAME_MAX = 200

/** Tabular formats (where header_rows matters). May grow or shrink, so test with includes. */
export const IMPORT_TABULAR_FORMATS: ImportTableFormat[] = ["csv", "tsv", "xlsx"]
/** Formats with sheets and cell ranges (where sheet / range matter). */
export const IMPORT_SHEET_FORMATS: ImportTableFormat[] = ["xlsx"]

// ------------------------------------------------------------------ identifiers

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length

/** Whether the name is usable as a PG identifier (assumes it is quoted with %I; only length, control characters and surrounding spaces are checked, not the content). */
export const IsValidPgIdentifier = (s: string) =>
    s.length > 0
    && utf8Bytes(s) <= PG_IDENTIFIER_MAX_BYTES
    && !/[\u0000-\u001f\u007f]/.test(s)
    && s.trim() === s

const identifier = z.string().refine(IsValidPgIdentifier, {
    message: `not a valid PG identifier (empty, over ${PG_IDENTIFIER_MAX_BYTES} bytes, control characters, or leading/trailing spaces)`,
    params: { reason: "invalid_identifier" },
})

/** Column names and sheet names of the original file. They never become identifiers, so only the length is limited. */
const sourceName = z.string().min(1).max(1024)

/** Whether the string is an IANA time zone name (checkable with Intl in both the browser and node; used for the timezone of a schedule and of a column). */
export const IsTimeZone = (s: string) => {
    if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(s)) { return false }
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: s })
        return true
    } catch {
        return false
    }
}

/**
 * Whether the end of a value has a time zone (Z, +09, +09:00, +0900, UTC, GMT), only counting one after a time (the -01 of a date-only "2024-01-01" is not looked at).
 * A timestamptz column reads a value that has one in that time zone, and a value that does not in the column's timezone. The same expression is used in DuckDB regexp_matches (RE2).
 */
export const IMPORT_TIME_ZONE_SUFFIX_RE = "\\d:\\d{2}(:\\d{2}(\\.\\d+)?)?\\s*([Zz]|[+-]\\d{2}(:?\\d{2})?|UTC|GMT)$"
export const HasTimeZoneSuffix = (value: string) => TimeZoneSuffixOf(value) !== null
/** The time zone at the end of a value ("+09:00", "Z" and so on). null if there is none. */
export const TimeZoneSuffixOf = (value: string): string | null => new RegExp(IMPORT_TIME_ZONE_SUFFIX_RE).exec(value.trim())?.[3] ?? null

const srid = z.number().int().min(1).max(999999)

// ------------------------------------------------------------------ source

/** Maximum number of inputs (source.entries / source.layers) one Plan reads (the per-municipality .json files of farm parcel polygons number in the dozens). */
export const IMPORT_SOURCE_INPUTS_MAX = 500
/** Column that holds where a row came from (the file name inside the zip, or the layer name) when there are several inputs (source_column; kz_ like the other columns kazamap adds). */
export const IMPORT_SOURCE_COLUMN = "kz_source"
/** Several inputs (several importable things inside one file). They are aligned by column name and combined with UNION. */
const sourceInputs = <T extends z.ZodType>(item: T) => z.array(item).min(1).max(IMPORT_SOURCE_INPUTS_MAX).optional()

// ------------------------------------------------------------------ how to read

/**
 * Rows to drop in tabular formats (see shared/ingest/sheet_layout.ts). total: the first non-empty cell is "total", "sum" and the like /
 * note: exactly one non-empty cell, starting with a note marker such as "*", "Note" or "Source".
 */
export const IMPORT_EXCLUDE_ROWS = ["total", "note"] as const
export type ImportExcludeRow = (typeof IMPORT_EXCLUDE_ROWS)[number]

/** Character encoding (utf-8, shift_jis and so on). Whether it is supported is judged by the api (unsupported_encoding). */
const encoding = z.string().regex(/^[A-Za-z0-9_.:-]{1,32}$/).transform(s => s.toLowerCase())
/** With 2 or more rows the header is built (merged cells are filled to the right and joined from the top with "_"; see shared/ingest/sheet_layout.ts). */
const headerRows = z.number().int().min(0).max(20)
/** Rows to drop (tabular). When header_rows is 2 or more, or this is set, everything is read as strings (the type comes from the type of columns; null is text). */
const excludeRows = z.array(z.enum(IMPORT_EXCLUDE_ROWS)).max(IMPORT_EXCLUDE_ROWS.length)

/**
 * transform SQL (one DuckDB SELECT statement that refers to the result of reading as source). It is checked at run time (shared/ingest/transform.ts; invalid_transform).
 * The same shape is used at the top of a Plan (the table's transform) and per input (source.input_reads).
 */
const transformSql = z.object({ sql: z.string().min(1).max(100_000).refine(s => !s.includes("\0"), { params: { reason: "invalid_value" } }) })

/**
 * How to read each input being combined (a value of source.input_reads). What is written wins over the top-level value of the Plan, for that input only.
 * The fields are the encoding, header and dropped rows (an xlsx inside a zip does not become an input, so sheet / range are not here), and a per-input transform.
 */
const inputRead = z.object({
    encoding: encoding.optional(),
    header_rows: headerRows.optional(),
    exclude_rows: excludeRows.optional(),
    /**
     * A transform applied to that input only (to combine files with different column names into one table). source refers only to the reading of that input
     * (after the header is built and after the geometry column name and the coordinate system are aligned). It is applied per input, then the inputs are combined
     * with UNION ALL BY NAME, and then the top-level transform is applied. For a format where one input is several files (the meshes of Basic Map Information (Kiban Chizu Joho)),
     * that input's files are combined with UNION first and then this is applied. It does not override the top-level value (InputReadPlan does not layer them).
     */
    transform: transformSql.optional(),
})
export type ImportInputRead = z.infer<typeof inputRead>
/** Input (the name in source.entries / source.layers) -> how to read that input. */
const inputReads = z.record(z.string().min(1).max(1024), inputRead)
    .refine(r => Object.keys(r).length <= IMPORT_SOURCE_INPUTS_MAX, { message: "too many inputs" }).optional()

/** An uploaded file. The file itself is sent together in the multipart body of POST /imports. */
const uploadSource = z.object({
    type: z.literal("upload"),
    /** Original file name (used as a hint for the extension and the like; for display). */
    filename: z.string().min(1).max(1024),
    /** Target file inside the zip (the .shp of a Shapefile and so on). Guessed when omitted. */
    entry: z.string().min(1).max(1024).optional(),
    /** Layer name for formats with several layers (GPKG, FileGDB and so on). */
    layer: sourceName.optional(),
    /** Several target files inside the zip (cannot be written together with entry). They are read and combined with UNION. */
    entries: sourceInputs(z.string().min(1).max(1024)),
    /** Several layers (cannot be written together with layer; also the kinds of Basic Map Information (Kiban Chizu Joho)). They are read and combined with UNION. */
    layers: sourceInputs(sourceName),
    /** How to read each input of entries / layers (when combining files whose encoding or number of header rows differ). */
    input_reads: inputReads,
    /**
     * Files of the same file (zip) that were excluded on screen (paths inside the zip). Not read (only recorded, so that the "files not imported" can be shown
     * when the import is opened later).
     */
    excluded_entries: z.array(z.string().min(1).max(1024)).max(IMPORT_SOURCE_INPUTS_MAX).optional(),
})

/**
 * Import from a URL. service is the file kind (shared/ingest/url_source.ts). Whether the URL may be fetched (SSRF protection, allow list) is judged by the api.
 * It holds no credentials (userinfo in the URL is rejected; public data only. A Plan is saved and re-run, so no keys go in it).
 */
const urlSource = z.object({
    type: z.literal("url"),
    url: z.url({ protocol: /^https?$/ }).max(URL_MAX_LENGTH)
        .refine(u => { try { const x = new URL(u); return !x.username && !x.password } catch { return false } }, { message: "the URL cannot contain credentials (user:pass@)", params: { reason: "url_credentials" } }),
    service: z.enum(URL_SERVICES).default("file"),
    /**
     * Target inside the service. ckan: resource id / arcgis_feature_server: layer number / wfs: feature type name (typeName) /
     * ogc_api_features: collection id / google_sheets: sheet gid (the first sheet when omitted).
     */
    resource: z.string().min(1).max(256).optional(),
    /** Target file inside the zip (same as entry of upload). */
    entry: z.string().min(1).max(1024).optional(),
    /** Layer name for formats with several layers such as GPKG (a layer inside the file; a layer of the service is resource). */
    layer: sourceName.optional(),
    /** Same as entries / layers / input_reads of upload. */
    entries: sourceInputs(z.string().min(1).max(1024)),
    layers: sourceInputs(sourceName),
    input_reads: inputReads,
})

/**
 * Automatic fetch of an open data scenario. The only source is a fixed URL decided by the Plan's scenario
 * (defined by the region pack's scenario, shared/ingest/scenarios.ts; users do not enter a URL).
 * scopes is the range to fetch (scope id -> values; for jp, pref (prefecture code) and city (municipality code)). Nothing chosen means everything (the whole country or region).
 * Whether the values fit the scenario's scopes is checked by the cross-field validation (ScenarioScopeIssues).
 */
const scenarioSource = z.object({
    type: z.literal("scenario"),
    scopes: z.record(z.string().regex(SCENARIO_SCOPE_ID_RE), z.array(z.string().min(1).max(SCENARIO_SCOPE_VALUE_MAX)).max(SCENARIO_SCOPE_VALUES_MAX))
        .refine(r => Object.keys(r).length <= 8, { message: "too many scopes" }).default({}),
})

const source = z.discriminatedUnion("type", [uploadSource, urlSource, scenarioSource])

/** Sources a schedule can fetch again: URL and automatic scenario fetch (see shared/types/import_schedule.ts). */
export const ImportScheduleSourceSchema = z.discriminatedUnion("type", [urlSource, scenarioSource])

// ------------------------------------------------------------------ columns

/**
 * Type of a column after import (defined by the region pack contract; pack normalizers and scenarios use the same type; see plugin-api/index.ts).
 * null (omitted) leaves it to inference (DuckDB type inference on the server, InferImportType in shared/ingest/duckdb_types.ts; the web UI preview follows the same rule).
 */
export { IMPORT_COLUMN_TYPES, type ImportColumnType } from "../plugin/types"

/**
 * Normalization of column values. A type alone does not make reading implicitly lenient: it is stated explicitly per column.
 * Applied in DuckDB before type conversion (shared/ingest/normalize.ts). The order is always core first, then region packs.
 * half_width: full-width alphanumerics, symbols and spaces -> half-width (same as toHalfWidth of ansuko) / hyphen: dash and minus variants -> "-" (the Japanese "ichi" and long-vowel mark are not replaced;
 * only a long-vowel mark between digits) / number: full-width digits, digit separators, a full-width minus and a region pack's negative signs (the Japanese triangle marks) -> numeric notation (numeric types only) /
 * value readers of region packs: jp.date_ja (Japanese calendar (wareki) dates (Reiwa 5, R5.4.1) and year-month-day -> YYYY-MM-DD; date and time types only) and so on.
 * Mutually exclusive with number. IDs from before packs (date_ja) are read through aliases.
 */
export { CORE_COLUMN_NORMALIZERS } from "../plugin/types"
/** ID of a normalization (core or from a region pack). */
export type ImportColumnNormalizer = string
/** Usable normalization IDs (core first, then region packs; they are applied in this order). */
export const ImportColumnNormalizers = (): string[] => [...CORE_COLUMN_NORMALIZERS, ...Normalizers().map(d => d.id)]
/** Types number can be used with (may grow or shrink, so test with includes). */
export const NUMBER_NORMALIZE_TYPES: ImportColumnType[] = ["integer", "bigint", "double precision", "numeric"]

/** Types a normalization can be used with (null means no restriction; number is the numeric types, a region pack's value reader uses types of its definition). */
export const NormalizerTypes = (id: ImportColumnNormalizer): ImportColumnType[] | null =>
    id === "number" ? NUMBER_NORMALIZE_TYPES : NormalizerOf(id)?.types ?? null

/** Value readers (number and the ones from region packs; only one per column). */
export const IsValueNormalizer = (id: ImportColumnNormalizer) => id === "number" || !!NormalizerOf(id)

/** Validation reason for an ID not in this build (needs a region pack; also for regions that are turned off). */
const PLUGIN_REQUIRED = { message: "not in this build (needs a region pack)", params: { reason: "plugin_required" } }

/** Marker to fill in a JSON Schema enum later (the value is a function that returns the list of IDs; ToImportJsonSchema calls it when writing out). */
const PACK_ENUM = "x-kazamap-enum"

/**
 * enum of region pack IDs (for the JSON Schema of the AI and MCP). The active regions change with app.yaml, so the list is taken from the registry
 * when ToImportJsonSchema writes it out, not when the schema is built (at module load).
 */
const packEnum = <T extends z.ZodType>(schema: T, ids: () => string[]): T => schema.meta({ [PACK_ENUM]: ids }) as T

/** zod schema -> JSON Schema (turns the packEnum marker into an enum of the IDs of the currently active regions; no enum is added if the list is empty). */
export const ToImportJsonSchema = (schema: z.ZodType, options: Parameters<typeof z.toJSONSchema>[1] = {}) => z.toJSONSchema(schema, {
    ...options,
    override: ctx => {
        const json = ctx.jsonSchema as Record<string, unknown>
        const ids = json[PACK_ENUM]
        if (typeof ids !== "function") { return }
        delete json[PACK_ENUM]
        const list = (ids as () => string[])()
        if (list.length) { json.enum = list }
    },
})

/**
 * ID of a region pack (an alias is read as the current ID, then checked to exist in this build).
 * The JSON Schema (AI and MCP) lists the current IDs present in this build as an enum (aliases are accepted but not listed).
 */
const pluginId = (kind: "normalizer" | "code" | "grid", registered: () => string[]) => {
    return packEnum(z.string().min(1).max(64).transform(id => CanonicalId(kind, id)).refine(id => registered().includes(id), PLUGIN_REQUIRED), registered)
}

/**
 * Geocoder. Omitted means the default (the first registered; a Plan from before packs has no geocoder = ABR). An alias is read as the current ID.
 * plugin_required if it is not in this build.
 */
const geocoderId = () => {
    const schema = z.string().min(1).max(64).optional()
        .transform(id => GeocoderFor(id)?.id ?? id ?? "")
        .refine(id => Geocoders().some(g => g.id === id), PLUGIN_REQUIRED)
    return packEnum(schema, () => Geocoders().map(g => g.id))
}

/** Types date_format can be used with (may grow or shrink, so test with includes). */
export const DATE_FORMAT_TYPES: ImportColumnType[] = ["date", "timestamp", "timestamptz", "time"]
/** Maximum length (characters) of one date_format pattern or of a fixed value. */
export const DATE_FORMAT_PATTERN_MAX_LENGTH = 64
const noNul = { message: "contains NUL" }

/**
 * Date and time format specification. Patterns are a subset of LDML (M month, m minute) plus g and e for eras and * for skipping (shared/ingest/date_format.ts).
 * A value is read with the pattern that matched the longest part among those that read without breaking (the earlier one on a tie). year is the year for patterns without one ("import" is the year of the day of the import),
 * unmatched is for values that match nothing (error: the import fails (default), null, today: 00:00 of the reference date, now: the time of the run, { value }: a fixed value (ISO)).
 */
const dateFormatPatterns = z.array(z.string().min(1).max(DATE_FORMAT_PATTERN_MAX_LENGTH).refine(s => !s.includes("\0"), noNul)).min(1).max(DATE_FORMAT_MAX_PATTERNS)
    .describe([
        "Patterns (Unicode LDML subset). yyyy: 4-digit year, yy: 2-digit year (read as within the 100 years up to the import date),",
        "M: month, MMM / MMMM: month name (Nov, November, or a language pack's words): d-MMM-yyyy, MMM d, yyyy; d: day, H: hour 0-23, h: hour 1-12 with a (AM/PM, or a language pack's words),",
        "m: MINUTE (lowercase; month is uppercase M), s: second, S…: fraction of a second, X / XX / XXX: time zone (Z, +09, +0900, +09:00).",
        "With a language pack that has eras: g / gg / ggg era (letter / short name / full name) with e, the year of the era (1, or the pack's word for the first year); g and e go together and not with y.",
        "E / EEE / EEEE: weekday (Wed, Wednesday, or a language pack's words; needs M and d), checked against the date (a wrong weekday does not match).",
        "*: any run of non-digit characters, possibly empty (skips text in the middle such as a weekday you do not want checked: yyyy-MM-dd (*) HH:mm:ss); quote it as '*' to match *.",
        "M, d, H, h, m, s read 1-2 digits; MM, dd, HH... read exactly 2 digits only between other digit symbols without a separator (yyyyMMdd).",
        "Any other character matches itself; quote letters with ' ('T'). Full-width characters and dash-like characters are normalized in values and patterns,",
        "and spaces are optional except a space written between two numbers (yyyy/M/d H:mm). Text after the matched part is ignored (2023-04-01 (Sat) matches yyyy-MM-dd), text before it is not.",
        "Numbers written in words are not read. A date out of range (Feb 30, or a year past the end of an era) does not match.",
        "With several patterns, each value is read with the pattern that matches the longest part of it (the order does not matter).",
        "Examples: yyyy-MM-dd, d/M/yyyy, M/d/yyyy, MMM d, yyyy, d-MMM-yy, yyyyMMdd, yyyy/M/d H:mm, EEE, d MMM yyyy HH:mm:ss, M/d (no year: set year).",
        "Check them on sample values with try_date_format.",
    ].join(" "))
/** Description of year and unmatched for the AI (also used in the input of try_date_format). */
const dateFormatYear = z.union([z.number().int().min(1).max(9999), z.literal("import")]).optional()
    .describe("The year for patterns without one (M/d): a number, or \"import\" for the year of the day the import runs. Required when such a pattern is used.")

const dateFormat = z.object({
    patterns: dateFormatPatterns,
    year: dateFormatYear,
    unmatched: z.union([
        z.enum(["error", "null", "today", "now"]),
        z.object({ value: z.string().min(1).max(DATE_FORMAT_PATTERN_MAX_LENGTH).refine(s => !s.includes("\0"), noNul) }),
    ]).optional()
        .describe("Values that match no pattern: \"error\" fails the import (default), \"null\", \"today\" (00:00 of the import date), \"now\", or { value } in ISO form (2026-04-01, 2026-04-01 00:00:00, 09:00:00)."),
}).describe([
    "Read dates and times written in a fixed format. Only for columns of type date, timestamp, timestamptz or time, applied after normalize and before the type conversion.",
    "Do not combine with a value reader in normalize (number, ja_jp.date_ja, ...). A timestamptz column without X in the pattern uses the column's timezone.",
].join(" "))

/** Shape of a fixed value (ISO) of date_format, per column type (the value itself is checked by the type conversion and PG). */
const DATE_FORMAT_FIXED_VALUE_RE: Record<string, RegExp> = {
    date: /^\d{4}-\d{2}-\d{2}$/,
    timestamp: /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?$/,
    timestamptz: /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/,
    time: /^\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/,
}

/** Limits of POST /imports/try_date_format (the AI's try_date_format): number of values and length of one value (characters). */
export const DATE_FORMAT_TRY_MAX_VALUES = 100
export const DATE_FORMAT_TRY_VALUE_MAX_LENGTH = 200

/** Body of POST /imports/try_date_format. When type is omitted it is taken from the patterns (DateFormatTypeOf); timezone is the time zone of the reference date (same as timezone of a column). */
const dateFormatTryRequest = z.object({
    patterns: dateFormatPatterns,
    year: dateFormatYear,
    type: z.enum(IMPORT_COLUMN_TYPES).refine(t => DATE_FORMAT_TYPES.includes(t), { message: `type must be one of ${DATE_FORMAT_TYPES.join(", ")}` }).optional(),
    timezone: z.string().refine(IsTimeZone, { message: "a time zone name (such as Europe/London)" }).optional(),
    values: z.array(z.string().max(DATE_FORMAT_TRY_VALUE_MAX_LENGTH)).min(1).max(DATE_FORMAT_TRY_MAX_VALUES),
}).strict()

export type DateFormatTryRequest = z.infer<typeof dateFormatTryRequest>

export const ParseDateFormatTryRequest = (v: unknown): { ok: true, request: DateFormatTryRequest } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = dateFormatTryRequest.safeParse(v)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: toPlanIssues(res.error) }
}

/** Result for one value. result is the value read (in the shape of the column type), pattern is the pattern used, ignored is the ignored text after the matched part (if any). */
export interface DateFormatTryValue {
    value: string
    matched: boolean
    /** Empty after preprocessing (NULL on import). */
    empty?: true
    result: string | null
    pattern: string | null
    ignored?: string
}

/** Response of POST /imports/try_date_format. If issues is non-empty the patterns are wrong and results is empty. */
export interface DateFormatTryResponse {
    issues: DateFormatIssue[]
    type: ImportColumnType
    /** Reference date ("import" for patterns without a year, the century of yy). */
    today: string
    /** Number of matched values (empty values are not counted) and number of non-empty values. */
    matched: number
    total: number
    results: DateFormatTryValue[]
}

/**
 * Applies the patterns to a list of values (the same matching as import; values that do not match are returned as unmatched, and unmatched is not applied).
 * The eras and AM/PM of ctx come from the api's packs (DateFormatPackContext); base is now in the timezone.
 */
export const TryDateFormat = (req: DateFormatTryRequest, ctx: DateFormatContext): DateFormatTryResponse => {
    const spec: DateFormatSpec = { patterns: req.patterns, ...(req.year !== undefined ? { year: req.year } : {}) }
    const infos = req.patterns.map(ParseDateFormat).flatMap(p => p.ok ? [p.info] : [])
    const type = req.type ?? (infos.length ? DateFormatTypeOf(infos) : "date")
    const issues = DateFormatIssues(spec, { eras: !!ctx.eras?.length, type })
    if (issues.length) { return { issues, type, today: ctx.base.today, matched: 0, total: 0, results: [] } }
    const compiled = CompileDateFormat(spec, type, ctx)
    const results = req.values.map((value): DateFormatTryValue => {
        const prepared = PrepareDateFormatValue(value)
        if (!prepared) { return { value, matched: false, empty: true, result: null, pattern: null } }
        const m = compiled.match(value)
        if (m.pattern === null) { return { value, matched: false, result: null, pattern: null } }
        const ignored = prepared.slice(m.length)
        return { value, matched: true, result: m.value, pattern: req.patterns[m.pattern], ...(ignored.trim() ? { ignored } : {}) }
    })
    const filled = results.filter(r => !r.empty)
    return { issues: [], type, today: ctx.base.today, matched: filled.filter(r => r.matched).length, total: filled.length, results }
}

const column = z.object({
    /** Original column name. */
    source: sourceName,
    /** Column name after import. */
    name: identifier,
    type: z.enum(IMPORT_COLUMN_TYPES).nullable().default(null),
    /** false means the column is not imported. */
    include: z.boolean().default(true),
    /** Normalization of values (applied before type conversion). */
    normalize: z.array(pluginId("normalizer", ImportColumnNormalizers)).max(16)
        .refine(a => new Set(a).size === a.length, { message: "duplicated" }).default([]),
    /**
     * For a timestamptz column, the IANA time zone in which values without a written time zone (and values whose original type is timestamp or date) are read.
     * A time zone written in the value wins (HasTimeZoneSuffix). Not used when the original type is timestamptz. When omitted, the time zone of the api process is used (the original behavior). Not used for other types.
     */
    timezone: z.string().refine(IsTimeZone, { message: "a time zone name (such as Europe/London)" }).optional(),
    /**
     * Date and time format specification. Applied before type conversion (after normalize). Only for columns of the types in DATE_FORMAT_TYPES, and not used on the same column
     * as a value reader (number, jp.date_ja and so on). The reference date (the year of the import day, the century of yy, today, now) is the date at run time in the column's timezone (or the api process's).
     */
    date_format: dateFormat.optional(),
    /**
     * Alias of the column after import (properties.column_labels of tables_info). When omitted it is source if source and name differ
     * (so the original name stays as the display name even when the column name is made English; an original name longer than TABLE_LABEL_MAX_LENGTH is cut), and null writes nothing.
     * An alias already on an existing table is not overwritten (ImportColumnLabels). The description appears in the AI's get_import_plan_schema.
     */
    label: z.string().trim().min(1).max(TABLE_LABEL_MAX_LENGTH).nullable().optional()
        .describe("Display name of the column after the import. Omitted: the original column name (source) when name differs from it, so renaming a column (for example into English) keeps the original name as the display name. null: none. An existing display name is never overwritten."),
})

// ------------------------------------------------------------------ lookups (value code -> name)

/** Maximum rows of a code table (large tables such as municipality codes are handled as reference data). */
export const IMPORT_LOOKUP_MAX_VALUES = 5000
/** Maximum lookups in one Plan. */
export const IMPORT_LOOKUPS_MAX = 64

/** Maximum level of splitting by world grid square (split) (level 6; extension later), the range of the maximum vertex count (ST_Subdivide of DuckDB needs 5 or more) and its default. */
export const IMPORT_SPLIT_LEVEL_MAX = 6
export const IMPORT_SPLIT_VERTICES_MIN = 8
export const IMPORT_SPLIT_VERTICES_MAX = 65536
export const IMPORT_SPLIT_VERTICES_DEFAULT = 256
/**
 * How values are gathered when a raster is turned into data. polygonize: areas connected by the same value become polygons and are split by grid square (integer bands only).
 * mean / sum / mode: resampled to the grid squares, one row per square (gdalwarp average / sum / mode).
 * auto is decided by the band type (where ResolveRasterResampling gives nearest, that is, palette and single-band integer data, it is mode; otherwise mean).
 */
export const IMPORT_RASTER_TABLE_METHODS = ["auto", "polygonize", "mean", "sum", "mode"] as const
export type ImportRasterTableMethod = (typeof IMPORT_RASTER_TABLE_METHODS)[number]

/**
 * properties.split of tables_info for a split result. The grid is only the world grid square for now.
 * For a table made from a raster, raster holds the method and the band. One row per square (mean / sum / mode) is not split by vertex count and has no original shape number, so those are null.
 */
export interface ImportSplitMeta {
    grid: "global.world_mesh"
    level: number
    max_vertices: number | null
    code_column: string
    part_column: string | null
    raster?: { method: Exclude<ImportRasterTableMethod, "auto">, band: number }
    /**
     * A table made by splitting an existing table: the source table (the tables_info uid, schema and name at the time of splitting) and what was copied
     * into part_column (primary_key: the source primary key (text) / row_number: a number from 1). Re-importing (splitting again) does not exist yet.
     */
    table?: { uid: string, schema: string, table: string, part: "primary_key" | "row_number" }
}

/**
 * Where a created table came from (properties.created of tables_info): a table created from scratch, a table created by copying a structure, or
 * a table created from a level of a region master. It is only a record and is never read back. from is the uid in tables_info of the table that was copied
 * (it stays even if the source is deleted). It is a different key from properties.source (the attribution of a scenario).
 */
export type ImportCreatedMeta = { type: "create" } | { type: "copy", from: string } | { type: "master", master: string, level: string }

/**
 * Adds a name column from a code column. The code column is kept and a name column is added. The code table is embedded in the Plan, so a saved Plan alone can be re-run.
 * The original value (as a string; a number is "16001", and a decimal ".0" is dropped) is looked up in values, and NULL if absent. The type is text.
 */
const lookup = z.object({
    /** Original column (the code column). */
    source: sourceName,
    /** Name of the column to add. */
    name: identifier,
    /** Code -> name. */
    values: z.record(z.string().max(256), z.string().max(1024))
        .refine(r => Object.keys(r).length > 0 && Object.keys(r).length <= IMPORT_LOOKUP_MAX_VALUES, { message: `1 to ${IMPORT_LOOKUP_MAX_VALUES} entries` }),
    /** Where the code table came from (for display; e.g. "jp.ksj.p29:P29_003", the id of a column preset and the original column name). */
    label: z.string().max(200).optional(),
})

// ------------------------------------------------------------------ geometry

/** Name of the geometry column after import (geom when omitted). */
const geometryColumn = identifier.default(IMPORT_DEFAULT_GEOMETRY_COLUMN)

/**
 * SRID to convert to on import (only 4326 for now; may grow or shrink, so test with includes).
 * null means no conversion (the original SRID is kept). If the original SRID is unknown it cannot convert (unknown_srid). Rows whose value cannot be converted get no geometry.
 */
export const IMPORT_TRANSFORM_SRIDS = [4326] as const
const transformSrid = z.literal(IMPORT_TRANSFORM_SRIDS).nullable().default(null)

/**
 * How to build the geometry. A discriminated union.
 * Implemented: none / native / xy / wkt, wkb / geojson, grid (mesh), code_join and geocode.
 */
const geometryUnion = z.discriminatedUnion("type", [
    /** Import without coordinates (they can be assigned later). */
    z.object({ type: z.literal("none") }),
    /** The geometry the GIS format already has. If srid is null, the value from the file such as .prj is used (unknown_srid if there is none). */
    z.object({
        type: z.literal("native"),
        column: geometryColumn,
        srid: srid.nullable().default(null),
        transform_srid: transformSrid,
        /**
         * SRID per input (the name in source.entries / source.layers). Only for inputs whose type has no coordinate system (a Shapefile without .prj, when
         * several are chosen from a list and combined into one table). Separate from srid (which applies to every input and wins over .prj). With one input, use srid.
         */
        input_srids: z.record(z.string().min(1).max(1024), srid).optional(),
    }),
    /** Latitude/longitude columns / X and Y columns (longitude / X is x). */
    z.object({
        type: z.literal("xy"),
        x: sourceName,
        y: sourceName,
        srid,
        column: geometryColumn,
        transform_srid: transformSrid,
    }),
    /** Parse a string column. */
    z.object({ type: z.literal("wkt"), source: sourceName, srid, column: geometryColumn, transform_srid: transformSrid }),
    z.object({ type: z.literal("wkb"), source: sourceName, srid, column: geometryColumn, transform_srid: transformSrid }),
    /** A GeoJSON geometry string (RFC 7946, so the SRID defaults to 4326). */
    z.object({ type: z.literal("geojson"), source: sourceName, srid: srid.default(4326), column: geometryColumn, transform_srid: transformSrid }),
    /**
     * Code of a region pack's grid -> polygon (Standard Grid Square (Hyojun Chiiki Mesh) jp.mesh and so on; the SRID is the grid's: a mesh is fixed at 4326).
     * A { type: "mesh" } from before packs is read as { type: "grid", grid: "mesh" } (mesh is an alias of jp.mesh).
     */
    z.object({ type: z.literal("grid"), source: sourceName, grid: pluginId("grid", () => Grids().map(g => g.id)), column: geometryColumn }),
    /**
     * A region pack's code (municipality code jp.municipality / postal code jp.postal and so on) -> joined with boundary data.
     * The reference data is the table in import.reference of app.yaml. The join runs inside PG with the effective role's privileges (the reference table must be readable).
     * Values that cannot be a key and codes without a boundary get no geometry. The SRID is the reference data's.
     * When there is no boundary reference data and the join uses the simplified shapes of the region master, as_of (YYYY-MM-DD) selects the version that was valid on that day
     * (or a nearby version of the same code if that version has no shape). Without as_of, the newest version that has a shape is used. Not used when joining with reference data.
     */
    z.object({
        type: z.literal("code_join"),
        source: sourceName,
        code: pluginId("code", () => CodeKeys().map(k => k.id)),
        column: geometryColumn,
        transform_srid: transformSrid,
        as_of: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v)).optional(),
    }),
    /**
     * Address -> coordinates (shared/ingest/geocode.ts). The values of the columns in sources are joined in order into an address (prefecture, municipality and house number may be separate columns).
     * The geocoder comes from a region pack (geocoder; for Japan jp.abr = Address Base Registry (ABR)). The reference data is import.reference of app.yaml
     * (an in-house geocoder, so addresses are not sent outside). The point is the representative point of the reference data (the SRID is the reference data's).
     * level_column receives the match precision (the id of the geocoder's level, or unknown) and address_column the address that was matched (not added when null). Rows whose address does not match get no geometry.
     */
    z.object({
        type: z.literal("geocode"),
        geocoder: geocoderId(),
        sources: z.array(sourceName).min(1).max(8),
        column: geometryColumn,
        level_column: identifier.nullable().default(GEOCODE_LEVEL_COLUMN),
        address_column: identifier.nullable().default(GEOCODE_ADDRESS_COLUMN),
        transform_srid: transformSrid,
    }),
])

/** A { type: "mesh" } from before packs -> { type: "grid", grid: "mesh" } (mesh is an alias of jp.mesh; saved Plans are not rewritten). */
const legacyGeometry = (g: unknown) =>
    g && typeof g === "object" && (g as { type?: unknown }).type === "mesh" ? { ...g, type: "grid", grid: "mesh" } : g

const geometry = z.preprocess(legacyGeometry, geometryUnion)

// ------------------------------------------------------------------ target

/**
 * What to do when a table of the same name exists (replacing reference data scenarios is described below).
 * - error: do not import (default)
 * - replace: make the contents the new data.
 *   plain creates a new table and swaps it in with a rename inside the transaction (when dependent VIEWs and so on exist and the columns are the same,
 *   TRUNCATE + COPY; when the columns differ, has_dependents). Reference data scenarios always use TRUNCATE + COPY (the OID does not change).
 *   append matches rows by key (key_columns), adds a version only for changed and new rows, and adds a kz_deleted_at version for vanished rows (history is kept).
 * - append: add rows. plain does INSERT; append matches by key and adds a version only for changed and new rows (vanished rows stay as they are).
 * If the file has a kz_uid column (IsImportUidSource), rows are matched by it: plain rewrites rows whose kz_uid exists and adds rows whose kz_uid does not
 * (upsert; replace deletes rows whose kz_uid is not in the file; the table is not rebuilt). An append table is matched by kz_uid instead of key_columns.
 * A new table is imported with the file's kz_uid as it is. Columns are matched by name in that case (order is not looked at): a column missing from the file
 * stays as it is in existing rows and is NULL in new rows. A column the table does not have gives not_replaceable (columns are not added; drop it from the imported columns).
 * An existing table must be one kazamap imported (type = 'kazamap' in tables_info; design principle 2) with the same table_mode.
 * Except for a replace, the columns (names, order and the geometry type) must match (when matching by kz_uid only names, as above; the geometry type must match).
 * A table kazamap did not import (type = 'external') is written with DML only: append is INSERT (no key) or an upsert with
 * target.conflict_key. replace requires conflict_key and, after the upsert, deletes rows whose key is not in the file (no rebuild and no TRUNCATE).
 */
export const IMPORT_IF_EXISTS = ["error", "replace", "append"] as const
export type ImportIfExists = (typeof IMPORT_IF_EXISTS)[number]

const target = z.object({
    schema: identifier,
    /** true runs CREATE SCHEMA in the same transaction as the import (only when the effective role has CREATE privilege on the database). */
    create_schema: z.boolean().default(false),
    table: identifier,
    if_exists: z.enum(IMPORT_IF_EXISTS).default("error"),
    /**
     * Make the table's columns fit the file. Only effective when re-importing into a plain table
     * (kazamap rewrites the definition of a table it imported; the effective role must own the table).
     * append: add columns the table does not have (ALTER TABLE ... ADD COLUMN; columns missing from the file stay; also added when appending a file without kz_uid).
     * replace: when matching by the file's kz_uid, the table is rebuilt in the file's shape (swap; columns missing from the file disappear). A replace without kz_uid already rebuilds in the file's shape, so nothing changes.
     * Omitted or false: the table definition is not changed (a column the table does not have gives not_replaceable). Cannot be used on tables that keep history (append) or on reference data.
     */
    fit_columns: z.boolean().optional(),
})

/**
 * target of a table import. conflict_key does not exist on raster tables.
 */
const tableTarget = target.extend({
    /**
     * Update by key (upsert) into an existing table kazamap did not import (type = 'external' in tables_info).
     * The column names after import, in order. They must match the primary key of the table, or the columns of a UNIQUE that is not partial, an expression or deferrable (constraint or index)
     * (order does not matter; checked on intake by CheckImportTarget in the api; kazamap does not create indexes).
     * Runs INSERT ... ON CONFLICT (key) DO UPDATE and rewrites only rows whose values differ. If if_exists is replace, rows whose key is not in the file are deleted afterwards.
     * Only for re-importing into a plain table (if_exists is append / replace). Tables kazamap imported are matched by kz_uid, so it is not used for them.
     */
    conflict_key: z.array(identifier).min(1).max(IMPORT_KEY_COLUMNS_MAX).optional(),
    /**
     * Display name of the table after import (properties.label of tables_info). When omitted it is the original name (the file name, or the common head of combined inputs;
     * not written when it equals the table name or the sheet name; ImportTableLabel), null writes nothing, and a string writes that. An existing display name is not overwritten.
     */
    label: z.string().trim().min(1).max(TABLE_LABEL_MAX_LENGTH).nullable().optional()
        .describe("Display name of the table after the import. Omitted: the file name (without the extension) when the table name differs from it and from the sheet name. null: none. An existing display name is never overwritten."),
})

/** Destination of a schedule (the target of a table import; see shared/types/import_schedule.ts). */
export const ImportTableTargetSchema = tableTarget

/** Pairs with type / has_live of tables_info. */
export const IMPORT_TABLE_MODES = ["plain", "append"] as const
/** How column names are written when columns is omitted (column_case). */
export const IMPORT_COLUMN_CASES = ["lower"] as const
export type ImportTableMode = (typeof IMPORT_TABLE_MODES)[number]

// ------------------------------------------------------------------ plan

const planBase = {
    version: z.literal(IMPORT_PLAN_VERSION),
    source,
}

/**
 * Format (a core one, or the ID of a region pack's reader). Reader aliases (fgd and fgd_dem from before packs) are read as the current ID (saved Plans are not rewritten).
 * The JSON Schema (AI and MCP) lists the formats in this build as an enum.
 * A namespaced one (jp.fgd and so on) that is not in this build is plugin_required (a build without the pack).
 * Without the pack an alias (fgd) cannot be mapped and it cannot be told whether it belongs to a pack, so it is unsupported_format.
 */
const formatOf = (core: readonly string[], reader: (id: string) => unknown, all: () => string[]) => {
    const schema = z.string().min(1).max(64).transform(f => CanonicalFormat(f))
        .superRefine((f, ctx) => {
            if (core.includes(f) || !!reader(f)) { return }
            ctx.addIssue(f.includes(".")
                ? { code: "custom", ...PLUGIN_REQUIRED }
                : { code: "custom", message: "a format this build cannot read (some need a region pack)", params: { reason: "unsupported_format" } })
        })
    return packEnum(schema, all)
}
const tableFormat = formatOf(IMPORT_TABLE_FORMATS, TableReaderOf, ImportTableFormats) as unknown as z.ZodType<ImportTableFormat, string>
/** Validation of a table format (also used for AI assistance requests). */
export const ImportTableFormatSchema = tableFormat
const rasterFormat = formatOf(IMPORT_RASTER_FORMATS, RasterReaderOf, ImportRasterFormats) as unknown as z.ZodType<ImportRasterFormat, string>

/** ID of an open data scenario (one that exists in a pack of an active region; the JSON Schema lists them as an enum). */
const scenarioId = packEnum(z.string().min(1).max(64).refine(id => !!ScenarioOf(id) || !!RasterScenarioOf(id), PLUGIN_REQUIRED), () => Scenarios().filter(p => !!p.plan || !!p.raster).map(p => p.id))

/** Splitting by world grid square (the same shape for split of a table import and for a Plan that splits an existing table). */
const splitSpec = z.object({
    level: z.number().int().min(1).max(IMPORT_SPLIT_LEVEL_MAX),
    max_vertices: z.number().int().min(IMPORT_SPLIT_VERTICES_MIN).max(IMPORT_SPLIT_VERTICES_MAX).default(IMPORT_SPLIT_VERTICES_DEFAULT),
    code_column: identifier.default("world_mesh"),
    part_column: identifier.default("src_no"),
})

/** An import whose target is a PG table (vector GIS and tabular formats). */
const tablePlan = z.object({
    ...planBase,
    target: tableTarget,
    kind: z.literal("table"),
    format: tableFormat,
    /** Character encoding (utf-8, shift_jis and so on). When omitted it is detected per file (Shapefile: .cpg, then the LDID of .dbf, then the contents; CSV / TSV: the contents). */
    encoding: encoding.optional(),
    /** Range to read in tabular formats (sheet name of xlsx, a range in A1 notation, number of header rows). */
    sheet: sourceName.optional(),
    range: z.string().regex(/^[A-Za-z]{1,3}[1-9][0-9]{0,6}(:[A-Za-z]{1,3}[1-9][0-9]{0,6})?$/).optional(),
    header_rows: headerRows.optional(),
    exclude_rows: excludeRows.optional(),
    /** Per-column settings. When omitted, every original column is imported without renaming (only columns starting with kz_ get src_; RenameReservedImportColumn). */
    columns: z.array(column).max(IMPORT_COLUMNS_MAX).optional(),
    /**
     * How column names are written when columns is omitted. lower lowercases letters (L01_001 -> l01_001, so PG SQL needs no quotes;
     * for National Land Numerical Information (Kokudo Suchi Joho) scenarios and the like). Cannot be used when columns is written (the name is name of columns).
     */
    column_case: z.enum(IMPORT_COLUMN_CASES).optional(),
    /**
     * When there are several inputs (source.entries / source.layers), adds a column kz_source (text) with where the row came from (the file name inside the zip, or the layer name).
     * Not added by default. The column goes after the imported columns (after lookups). Cannot be combined with transform, dissolve or append.
     */
    source_column: z.boolean().optional(),
    geometry,
    /** Name columns from value codes. Added after the columns (columns) and before the geometry column. */
    lookups: z.array(lookup).max(IMPORT_LOOKUPS_MAX).optional(),
    /**
     * Tier 1 of the extension model: one DuckDB SELECT statement. It refers to the result of reading (after the header is built) as source.
     * columns, geometry, lookups and dissolve are written with the column names of the transform's output. It is checked at run time (shared/ingest/transform.ts; invalid_transform).
     */
    transform: transformSql.optional(),
    table_mode: z.enum(IMPORT_TABLE_MODES).default("plain"),
    /**
     * Key columns used to match rows (column names after import). Required when re-importing into an append table (target.if_exists is replace / append).
     * Values must be non-empty and unique within the new data (checked at run time; invalid_key).
     * Not needed when the file has a kz_uid column (rows are matched by kz_uid; key_columns is not used even if written).
     */
    key_columns: z.array(identifier).min(1).max(IMPORT_KEY_COLUMNS_MAX).optional(),
    /**
     * Merge rows. One row per value of the original columns in by; geometries are combined with ST_Union into a Multi type such as MultiPolygon
     * (for turning the per-island features of N03 into per-municipality ones; native geometry only). The imported columns and the original columns of lookups must be included in by.
     */
    dissolve: z.object({ by: z.array(sourceName).min(1).max(64) }).optional(),
    /**
     * Split by world grid square. Cuts shapes at the given level of the world grid square, and splits the ones whose vertices still exceed max_vertices with ST_Subdivide.
     * One row becomes several (original columns are copied). Adds the grid code (text) to code_column and the number of the original row (bigint, from 1; ST_Union can restore it) to part_column.
     * Shapes are cut in 4326 and kept in 4326. The level and so on are kept in properties.split of tables_info. Splitting happens after dissolve.
     * Shapes made in DuckDB are split in DuckDB; for code_join and geocode, the split happens after joining with the reference data inside PG.
     */
    split: splitSpec.optional(),
    /** Open data scenario (defined by a region pack, shared/ingest/scenarios.ts). Its attribution and license are kept in the metadata of the imported table. */
    scenario: z.object({ id: scenarioId, version: z.string().min(1).max(32) }).optional(),
    /**
     * Marker that the import came from a user's scenario (import_scenarios). It only records which version of which saved scenario the settings still match,
     * and the server does not read the contents (unlike scenario, it does not change how append and replace are handled or the attribution; the contents are already expanded into the Plan).
     * Not set when the settings were changed from the scenario on screen.
     */
    user_scenario: z.strictObject({ uid: z.string().min(1).max(19), version: z.string().min(1).max(40) }).optional(),
    /**
     * Markers of items the screen filled from the preread's guesses (the server does not read them). encoding: character encoding (encoding of the Plan or of
     * source.input_reads) / srid: coordinate system (srid or input_srids of geometry) / geometry: how the location is built (the kind and columns of geometry) /
     * columns: columns whose type was decided by guessing (source of columns) / table_name: the table name was given by automatic AI translation to English /
     * names: columns whose name was given by automatic AI translation to English (source of columns). When the import is opened later, it shows that the import used guesses.
     */
    estimated: z.object({
        encoding: z.literal(true).optional(),
        srid: z.literal(true).optional(),
        geometry: z.literal(true).optional(),
        columns: z.array(sourceName).max(IMPORT_COLUMNS_MAX).optional(),
        table_name: z.literal(true).optional(),
        names: z.array(sourceName).max(IMPORT_COLUMNS_MAX).optional(),
    }).strict().optional(),
})

/**
 * A raster. The destination is not the user's DB but kazamap's registry (kazamap_meta.rasters) and file storage,
 * so there is no schema or table, only a display name.
 */
const rasterPlan = z.object({
    ...planBase,
    kind: z.literal("raster"),
    format: rasterFormat,
    /** Open data raster scenario (WorldPop). Its attribution and license are kept in the properties of the registry. */
    scenario: z.object({ id: scenarioId, version: z.string().min(1).max(32) }).optional(),
    /** Name shown in the list and when overlaying. Not needed when no COG is made (cog: false). */
    name: z.string().trim().min(1).max(RASTER_NAME_MAX).optional(),
    /** World file (.tfw / .jgw / .pgw / .wld and so on) for the image inside the zip (same as source.entry; the only one when omitted). Defaults to the file with the same name as the image. */
    world_file: z.string().min(1).max(1024).optional(),
    /** Original coordinate system. null means the GeoTIFF's value (unknown_srid if there is none; the web UI lets the user pick a candidate on a map). */
    srid: srid.nullable().default(null),
    resampling: z.enum(IMPORT_RASTER_RESAMPLINGS).default("auto"),
    /** Make a COG for maps and add it to the registry (false means only table; a Plan with neither is rejected). */
    cog: z.boolean().default(true),
    /**
     * Turn the raster into data. Values are gathered at the given level of the world grid square and written to a table (target) in the user's DB.
     * Columns are code_column (grid code) and value_column (value), plus part_column (polygon number) for polygonize. Shapes are 4326.
     * Only the band given by band is used. It is rebuilt as a table import Plan and run (api/src/manager/ingest/raster_table.ts).
     */
    table: z.object({
        target,
        level: z.number().int().min(1).max(IMPORT_SPLIT_LEVEL_MAX),
        method: z.enum(IMPORT_RASTER_TABLE_METHODS).default("auto"),
        band: z.number().int().min(1).max(65535).default(1),
        /** polygonize only: maximum vertex count when splitting polygons (same as max_vertices of split). */
        max_vertices: z.number().int().min(IMPORT_SPLIT_VERTICES_MIN).max(IMPORT_SPLIT_VERTICES_MAX).default(IMPORT_SPLIT_VERTICES_DEFAULT),
        code_column: identifier.default("world_mesh"),
        value_column: identifier.default("value"),
        /** polygonize only: polygon number (from 1; ST_Union can restore a single polygon). */
        part_column: identifier.default("src_no"),
    }).optional(),
})

/**
 * An existing table. uid is the uid in tables_info (a table visible to the effective role; it need not be one kazamap imported).
 * geometry_column is the table's geometry column. columns are the source columns to copy (all columns the effective role can read when omitted; kz_ columns and other geometry / geography columns are excluded).
 */
const tableSource = z.object({
    type: z.literal("table"),
    uid: z.string().regex(UID_RE),
    geometry_column: sourceName,
    columns: z.array(sourceName).max(IMPORT_COLUMNS_MAX).optional(),
    /** SRID to use when the type of the geometry column has none (chosen on screen). When the type has an SRID that one is used and this is not looked at. */
    srid: srid.optional(),
})

/**
 * Splits an existing table by world grid square and creates a new table (the source table is never rewritten).
 * It runs as an import job but does not read a file and works only inside PG: it reads the source table with the effective role (RLS and column privileges still apply)
 * and splits and writes by the same procedure as split of a table import (SplitInPgSql in the api). Column types stay those of the source table.
 * part_column gets the source row's primary key (text, when it is one column), or a number from 1 when there is no primary key.
 * If a table of the same name exists: error (default), or replace (swap) when it was made by splitting the same source table (the source table itself cannot be the destination; CheckSplitTarget in the api).
 * create_schema can only be false (no schema is created; true is rejected).
 */
const splitPlan = z.object({
    version: z.literal(IMPORT_PLAN_VERSION),
    kind: z.literal("split"),
    source: tableSource,
    target: target.omit({ if_exists: true, fit_columns: true }).extend({ if_exists: z.enum(["error", "replace"]).default("error"), create_schema: z.literal(false).default(false) }),
    split: splitSpec,
})

/** Geometry column types of a table created from scratch. geometry is mixed (GeometryCollection too). point, linestring and polygon become Multi with multi. */
export const IMPORT_CREATE_GEOMETRY_TYPES = ["point", "linestring", "polygon", "geometry"] as const
export type ImportCreateGeometryType = (typeof IMPORT_CREATE_GEOMETRY_TYPES)[number]

/** A column of a created table (there is no original column, so no source). label is the column alias (properties.column_labels); null or omitted writes nothing. */
const createColumn = z.object({
    name: identifier,
    type: z.enum(IMPORT_COLUMN_TYPES),
    label: z.string().trim().min(1).max(TABLE_LABEL_MAX_LENGTH).nullable().optional(),
})

/**
 * Shape of a table created from a level of a region master. Columns are code (administrative code), name (the name in the region's language; the language the master's pack recommends) and
 * name_en (English name); the geometry is MultiPolygon in EPSG:4326 (the same as region_masters.geom). A create Plan with fill is rejected unless it has this shape
 * (so the screen cannot add columns that do not match the rows the api writes; an alias label may be added).
 */
export const MASTER_FILL_COLUMNS = [
    { name: "code", type: "text" },
    { name: "name", type: "text" },
    { name: "name_en", type: "text" },
] as const satisfies readonly { name: string, type: ImportColumnType }[]
export const MASTER_FILL_GEOMETRY = { type: "column", column: "geom", geom_type: "polygon", multi: true, srid: 4326 } as const

/**
 * Rows to put into the created table. master: the rows of a level of a region master (region_masters) that are valid today.
 * The api reads the contents over the kazamap_app connection and writes them with the user's role (the user need not be able to read the system schema).
 */
const createFill = z.discriminatedUnion("type", [
    z.object({ type: z.literal("master"), master: z.string().min(1).max(64), level: z.string().regex(MASTER_NAME_RE) }),
])

/**
 * Creates an empty kazamap table without reading a file. Zero rows. It runs as an import job.
 * The destination is checked the same way as an import (CheckImportTarget in the api; it does not go on to an external table). It is not created if a table of the same name exists (if_exists is only error).
 * The geometry column is always created with a type that has an SRID (geometry(type, srid)); a column without an SRID cannot be opened by the shape editing screen.
 * copied_from is the table whose structure was copied (a uid of tables_info). Only a record (kept in properties.created of tables_info; the source table is not read).
 */
const createPlan = z.object({
    version: z.literal(IMPORT_PLAN_VERSION),
    kind: z.literal("create"),
    /** Nothing to read (placed so that source.type can branch, as in an import Plan). */
    source: z.object({ type: z.literal("none") }).default({ type: "none" }),
    target: tableTarget.omit({ if_exists: true, fit_columns: true, conflict_key: true }).extend({
        if_exists: z.literal("error").default("error"),
        /** Display name (properties.label). Unlike an import, it is not guessed from a temporary file name when omitted (nothing is written). */
        label: z.string().trim().min(1).max(TABLE_LABEL_MAX_LENGTH).nullable().optional()
            .describe("Display name of the table. Omitted or null: none."),
        /** Group (properties.group of tables_info). Omitted or null writes nothing. */
        group: z.string().trim().min(1).max(TABLE_GROUP_MAX_LENGTH).nullable().optional(),
    }),
    columns: z.array(createColumn).max(IMPORT_COLUMNS_MAX).default([]),
    geometry: z.discriminatedUnion("type", [
        z.object({ type: z.literal("none") }),
        z.object({
            type: z.literal("column"),
            column: geometryColumn,
            geom_type: z.enum(IMPORT_CREATE_GEOMETRY_TYPES),
            /** Make it MultiPoint and so on (not looked at when geom_type is geometry). */
            multi: z.boolean().default(false),
            srid: srid.default(4326),
        }),
    ]),
    table_mode: z.enum(IMPORT_TABLE_MODES).default("plain"),
    copied_from: z.string().regex(UID_RE).optional(),
    /** Rows to put in after creating (an empty table when omitted). When present, the columns and the geometry must be the same as MASTER_FILL_COLUMNS and MASTER_FILL_GEOMETRY. */
    fill: createFill.optional(),
})

/** Type modifier name (PostGIS) for the geometry column of a created table: MultiPolygon, Geometry and so on. */
export const CreateGeometryTypmod = (g: { geom_type: ImportCreateGeometryType, multi: boolean }): string =>
    g.geom_type === "geometry" ? "Geometry"
        : `${g.multi ? "Multi" : ""}${({ point: "Point", linestring: "LineString", polygon: "Polygon" } as const)[g.geom_type]}`

/**
 * Type mapping when copying a structure: the type of the source column (the format_type string) -> the type to create. changed means a close type was used (digits, length, precision and
 * time zone are not copied; a type missing from the import types becomes text). Geometry columns (geometry, geography) are handled by CreateGeometryOf (null here).
 */
export const CreateColumnTypeOf = (pgType: string): { type: ImportColumnType, changed: boolean } | null => {
    const t = pgType.trim().toLowerCase()
    if (/^(geometry|geography)\b/.test(t)) { return null }
    if ((IMPORT_COLUMN_TYPES as readonly string[]).includes(t)) { return { type: t as ImportColumnType, changed: false } }
    const same: Record<string, ImportColumnType> = {
        smallint: "integer", real: "double precision", json: "jsonb", "character varying": "text",
        "timestamp without time zone": "timestamp", "timestamp with time zone": "timestamptz", "time without time zone": "time",
    }
    if (same[t]) { return { type: same[t], changed: false } }
    if (/^numeric\(/.test(t)) { return { type: "numeric", changed: true } }
    if (/^timestamp\(\d+\) without time zone$/.test(t)) { return { type: "timestamp", changed: true } }
    if (/^timestamp\(\d+\) with time zone$/.test(t)) { return { type: "timestamptz", changed: true } }
    if (/^time(\(\d+\))? with(out)? time zone$/.test(t)) { return { type: "time", changed: true } }
    return { type: "text", changed: true }
}

/**
 * Geometry column when copying a structure: geometry(T, srid) -> type, Multi and SRID. Z and M are not copied (changed). geography becomes a 4326 geometry (changed).
 * A geometry without a type is mixed and its SRID is null (chosen on screen). null if the column is not a geometry column.
 */
export const CreateGeometryOf = (pgType: string): { geom_type: ImportCreateGeometryType, multi: boolean, srid: number | null, changed: boolean } | null => {
    const m = /^(geometry|geography)(?:\(\s*([A-Za-z]+)\s*(?:,\s*(\d+)\s*)?\))?$/i.exec(pgType.trim())
    if (!m) { return null }
    const geography = m[1].toLowerCase() === "geography"
    const raw = (m[2] ?? "Geometry").toLowerCase()
    const srid = geography ? 4326 : m[3] && Number(m[3]) > 0 ? Number(m[3]) : null
    // Point, line and polygon (with Multi, Z, M) are kept as they are. Others (GeometryCollection, curves and so on) become mixed (changed).
    const shape = /^(multi)?(point|linestring|polygon)(zm|z|m)?$/.exec(raw)
    if (shape) {
        return { geom_type: shape[2] as ImportCreateGeometryType, multi: !!shape[1], srid, changed: geography || !!shape[3] }
    }
    return { geom_type: "geometry", multi: false, srid, changed: geography || raw !== "geometry" }
}

/**
 * date_format of a column: exclusivity with the type and with value readers, errors in the patterns (DateFormatIssues) and the shape of a fixed value.
 * An era symbol is plugin_required when the pack has no era table. Other errors are invalid_date_format (params.date_format holds the code of the DateFormatIssue).
 */
const checkDateFormat = (c: z.infer<typeof column>, i: number, hasReader: boolean, ctx: z.RefinementCtx) => {
    const spec = c.date_format!
    const at = ["columns", i, "date_format"]
    if (!c.type || !DATE_FORMAT_TYPES.includes(c.type)) {
        ctx.addIssue({ code: "custom", path: [...at], message: `date_format is only for columns of type ${DATE_FORMAT_TYPES.join(", ")}`, params: { reason: "not_applicable" } })
        return
    }
    if (hasReader) {
        ctx.addIssue({ code: "custom", path: ["columns", i, "normalize"], message: "date_format cannot be used with a value normalizer (number, jp.date_ja, …) on the same column", params: { reason: "not_applicable" } })
    }
    const eras = !!DateFormatPackContext().eras?.length
    // The number of patterns, their length and NUL are rejected on the zod side, so they are not reported again here.
    const shaped = (k: number | undefined) => k === undefined || (spec.patterns[k].length <= DATE_FORMAT_PATTERN_MAX_LENGTH && !spec.patterns[k].includes("\0"))
    const issues = DateFormatIssues(spec, { eras, type: c.type }).filter(x => !["no_patterns", "too_many_patterns"].includes(x.code) && shaped(x.pattern))
    for (const issue of issues) {
        const path = issue.code === "year_required" ? [...at, "year"]
            : issue.code === "today_on_time" ? [...at, "unmatched"]
            : issue.pattern !== undefined ? [...at, "patterns", issue.pattern] : [...at, "patterns"]
        const message = issue.code === "eras_required" ? "era symbols (g, e) need an era table (not in this build)"
            : issue.code === "year_required" ? "a pattern without a year needs year (a year or \"import\")"
            : issue.code === "time_needs_hour" ? "a pattern for a time column needs an hour (H, h)"
            : issue.code === "today_on_time" ? "today cannot be used for a time column (use now)"
            : `invalid pattern (${issue.code}${issue.symbol ? `: ${issue.symbol}` : ""})`
        const reason = issue.code === "eras_required" ? "plugin_required" : "invalid_date_format"
        ctx.addIssue({ code: "custom", path, message, params: { reason, date_format: issue.code } })
    }
    const fixed = typeof spec.unmatched === "object" ? spec.unmatched.value : null
    if (fixed !== null && !DATE_FORMAT_FIXED_VALUE_RE[c.type]?.test(fixed)) {
        ctx.addIssue({ code: "custom", path: [...at, "unmatched", "value"], message: `the fixed value must be ISO ${c.type} (YYYY-MM-DD, HH:mm:ss, …)`, params: { reason: "invalid_date_format", date_format: "bad_value" } })
    }
}

/** Cross-field validation: duplicate column names, reserved names and so on. */
const checkTablePlan =(plan: z.infer<typeof tablePlan>, ctx: z.RefinementCtx) => {
    // Several inputs (source.entries / source.layers).
    const inputs = plan.source.type === "upload" || plan.source.type === "url" ? plan.source : null
    if (inputs?.entries && inputs.entry) {
        ctx.addIssue({ code: "custom", path: ["source", "entries"], message: "entries and entry cannot be used together", params: { reason: "not_applicable" } })
    }
    if (inputs?.layers && inputs.layer) {
        ctx.addIssue({ code: "custom", path: ["source", "layers"], message: "layers and layer cannot be used together", params: { reason: "not_applicable" } })
    }
    if (inputs?.entries && inputs.layers) {
        ctx.addIssue({ code: "custom", path: ["source", "layers"], message: "entries and layers cannot be used together (a Plan reads one or the other)", params: { reason: "not_applicable" } })
    }
    for (const key of ["entries", "layers"] as const) {
        const list = inputs?.[key] ?? []
        if (new Set(list).size !== list.length) {
            ctx.addIssue({ code: "custom", path: ["source", key], message: "the same input appears twice", params: { reason: "duplicate_source" } })
        }
    }
    // SRID per input can only be written for the names of the combined inputs (entries / layers).
    if (plan.geometry.type === "native" && plan.geometry.input_srids) {
        const names = new Set([...(inputs?.entries ?? []), ...(inputs?.layers ?? [])])
        if (Object.keys(plan.geometry.input_srids).some(k => !names.has(k))) {
            ctx.addIssue({ code: "custom", path: ["geometry", "input_srids"], message: "not an input in entries / layers", params: { reason: "not_applicable" } })
        }
    }
    // The same goes for the per-input reading settings. Header and skipped rows are for tabular formats only (as at the top level).
    if (inputs?.input_reads) {
        const names = new Set([...(inputs.entries ?? []), ...(inputs.layers ?? [])])
        if (Object.keys(inputs.input_reads).some(k => !names.has(k))) {
            ctx.addIssue({ code: "custom", path: ["source", "input_reads"], message: "not an input in entries / layers", params: { reason: "not_applicable" } })
        }
        if (!IMPORT_TABULAR_FORMATS.includes(plan.format) && Object.values(inputs.input_reads).some(r => r.header_rows !== undefined || r.exclude_rows !== undefined)) {
            ctx.addIssue({ code: "custom", path: ["source", "input_reads"], message: `header and skipped rows cannot be used with ${plan.format}`, params: { reason: "not_applicable" } })
        }
        // With a per-input transform, the mapping from original column names to imported column names is unknown, so values cannot be read with the types of
        // the existing table's columns (read.ts withExistingTypes; "01101" would become 1101). A re-import must therefore write columns.
        if (plan.target.if_exists !== "error" && !plan.columns && Object.values(inputs.input_reads).some(r => r.transform)) {
            ctx.addIssue({ code: "custom", path: ["columns"], message: "a re-import with a transform per input needs columns", params: { reason: "columns_required" } })
        }
    }
    if (plan.source_column && !(inputs?.entries || inputs?.layers)) {
        ctx.addIssue({ code: "custom", path: ["source_column"], message: "source_column is only for source.entries / source.layers", params: { reason: "not_applicable" } })
    }
    // An append table treats kz_ columns as version-management columns (rebuilding _live and editing rows would drop kz_source), so it is not combined for now.
    if (plan.source_column && (plan.transform || plan.dissolve || plan.table_mode === "append")) {
        ctx.addIssue({ code: "custom", path: ["source_column"], message: "source_column cannot be combined with transform, dissolve or append", params: { reason: "not_applicable" } })
    }
    if (plan.column_case && plan.columns) {
        ctx.addIssue({ code: "custom", path: ["column_case"], message: "column_case is only for when columns is omitted", params: { reason: "not_applicable" } })
    }
    const included = (plan.columns ?? []).map((c, i) => ({ ...c, i })).filter(c => c.include)
    const seen = new Map<string, number>()
    for (const c of included) {
        if (IsReservedImportColumn(c.name)) {
            ctx.addIssue({ code: "custom", path: ["columns", c.i, "name"], message: `names starting with ${IMPORT_SYSTEM_COLUMN_PREFIX} are reserved for kazamap`, params: { reason: "reserved_column" } })
        }
        if (seen.has(c.name)) {
            ctx.addIssue({ code: "custom", path: ["columns", c.i, "name"], message: `duplicate column name (same as columns[${seen.get(c.name)}])`, params: { reason: "duplicate_column" } })
        } else {
            seen.set(c.name, c.i)
        }
    }
    const sources = new Set<string>()
    for (const [i, c] of (plan.columns ?? []).entries()) {
        // kazamap's own columns (kz_uid and so on) are not imported, so they cannot be given an alias.
        if (typeof c.label === "string" && IsImportSystemSource(c.source)) {
            ctx.addIssue({ code: "custom", path: ["columns", i, "label"], message: `${IMPORT_SYSTEM_COLUMN_PREFIX} columns cannot have a label`, params: { reason: "not_applicable" } })
        }
        if (sources.has(c.source)) {
            ctx.addIssue({ code: "custom", path: ["columns", i, "source"], message: "the source column appears twice", params: { reason: "duplicate_source" } })
        }
        sources.add(c.source)
    }
    for (const [i, l] of (plan.lookups ?? []).entries()) {
        if (IsReservedImportColumn(l.name)) {
            ctx.addIssue({ code: "custom", path: ["lookups", i, "name"], message: `names starting with ${IMPORT_SYSTEM_COLUMN_PREFIX} are reserved for kazamap`, params: { reason: "reserved_column" } })
        } else if (seen.has(l.name)) {
            ctx.addIssue({ code: "custom", path: ["lookups", i, "name"], message: "duplicate column name", params: { reason: "duplicate_column" } })
        }
        seen.set(l.name, -1)
    }
    if (plan.geometry.type !== "none") {
        const g = plan.geometry.column
        if (IsReservedImportColumn(g)) {
            ctx.addIssue({ code: "custom", path: ["geometry", "column"], message: `names starting with ${IMPORT_SYSTEM_COLUMN_PREFIX} are reserved for kazamap`, params: { reason: "reserved_column" } })
        } else if (seen.has(g)) {
            ctx.addIssue({ code: "custom", path: ["geometry", "column"], message: "the geometry column name is used by another column", params: { reason: "duplicate_column" } })
        }
        seen.set(g, -1)
    }
    if (plan.geometry.type === "geocode") {
        // The precision and address columns must not collide with other columns either.
        for (const key of ["level_column", "address_column"] as const) {
            const name = plan.geometry[key]
            if (name === null) { continue }
            if (IsReservedImportColumn(name)) {
                ctx.addIssue({ code: "custom", path: ["geometry", key], message: `names starting with ${IMPORT_SYSTEM_COLUMN_PREFIX} are reserved for kazamap`, params: { reason: "reserved_column" } })
            } else if (seen.has(name)) {
                ctx.addIssue({ code: "custom", path: ["geometry", key], message: "the column name is used by another column", params: { reason: "duplicate_column" } })
            }
            seen.set(name, -1)
        }
    }
    checkLiveName(plan, ctx)
    for (const [i, c] of (plan.columns ?? []).entries()) {
        // A value reader (number, or a region pack's jp.date_ja and so on) is limited to one, and only on columns of a type it supports.
        const readers = c.normalize.filter(IsValueNormalizer)
        const bad = readers.length > 1 || readers.some(n => {
            const types = NormalizerTypes(n)
            return types !== null && !(c.type && types.includes(c.type))
        })
        if (bad) {
            ctx.addIssue({ code: "custom", path: ["columns", i, "normalize"], message: "number is only for numeric columns, and date normalizers (jp.date_ja, …) only for date/time columns (one normalizer per column)", params: { reason: "not_applicable" } })
        }
        if (c.date_format) { checkDateFormat(c, i, readers.length > 0, ctx) }
    }
    const applicable = {
        sheet: IMPORT_SHEET_FORMATS,
        range: IMPORT_SHEET_FORMATS,
        header_rows: IMPORT_TABULAR_FORMATS,
        exclude_rows: IMPORT_TABULAR_FORMATS,
    } as const
    for (const [key, formats] of Object.entries(applicable) as [keyof typeof applicable, ImportTableFormat[]][]) {
        if (plan[key] !== undefined && !formats.includes(plan.format)) {
            ctx.addIssue({ code: "custom", path: [key], message: `cannot be used with ${plan.format}`, params: { reason: "not_applicable" } })
        }
    }
    if (plan.dissolve) {
        const by = new Set(plan.dissolve.by)
        if (plan.geometry.type !== "native") {
            ctx.addIssue({ code: "custom", path: ["dissolve"], message: "dissolve is only for the file's own geometry (native)", params: { reason: "not_applicable" } })
        }
        if (!plan.columns) {
            ctx.addIssue({ code: "custom", path: ["dissolve"], message: "dissolve needs columns", params: { reason: "not_applicable" } })
        }
        for (const c of included) {
            if (!by.has(c.source)) {
                ctx.addIssue({ code: "custom", path: ["columns", c.i, "source"], message: "columns not in dissolve.by cannot be imported", params: { reason: "not_in_dissolve" } })
            }
        }
        for (const [i, l] of (plan.lookups ?? []).entries()) {
            if (!by.has(l.source)) {
                ctx.addIssue({ code: "custom", path: ["lookups", i, "source"], message: "not a column in dissolve.by", params: { reason: "not_in_dissolve" } })
            }
        }
    }
    if (plan.split) {
        // A geometry is required (code_join and geocode split inside PG). append is not allowed because split rows would share keys.
        if (plan.geometry.type === "none") {
            ctx.addIssue({ code: "custom", path: ["split"], message: "split needs a geometry", params: { reason: "not_applicable" } })
        }
        if (plan.table_mode === "append") {
            ctx.addIssue({ code: "custom", path: ["split"], message: "split cannot be combined with append (split rows would share keys)", params: { reason: "not_applicable" } })
        }
        for (const key of ["code_column", "part_column"] as const) {
            const name = plan.split[key]
            if (IsReservedImportColumn(name)) {
                ctx.addIssue({ code: "custom", path: ["split", key], message: `names starting with ${IMPORT_SYSTEM_COLUMN_PREFIX} are reserved for kazamap`, params: { reason: "reserved_column" } })
            } else if (seen.has(name)) {
                ctx.addIssue({ code: "custom", path: ["split", key], message: "the column name is used by another column", params: { reason: "duplicate_column" } })
            }
            seen.set(name, -1)
        }
    }
    if (plan.source.type === "url") {
        checkUrlSource(plan.source, plan.format, ctx)
    }
    if (plan.source.type === "scenario" && !plan.scenario) {
        ctx.addIssue({ code: "custom", path: ["source"], message: "fetching needs a scenario", params: { reason: "scenario_required" } })
    }
    // The fetch scope (prefecture, municipality and so on) must fit the scenario's definition (the values go into the fetch URL). A scenario that selects municipalities (ABR lot numbers) needs at least one.
    const scenarioDef = plan.scenario ? ScenarioOf(plan.scenario.id) : null
    // Raster scenarios are only for a kind: "raster" Plan.
    if (plan.scenario && RasterScenarioOf(plan.scenario.id)) {
        ctx.addIssue({ code: "custom", path: ["scenario", "id"], message: "import a raster scenario with a kind: raster Plan", params: { reason: "not_applicable" } })
    }
    // A scenario without automatic fetch (guidance only, or one where the user just hands over files) cannot be fetched automatically.
    if (plan.source.type === "scenario" && scenarioDef && !scenarioDef.acquire) {
        ctx.addIssue({ code: "custom", path: ["source"], message: "this scenario cannot be fetched", params: { reason: "not_applicable" } })
    }
    if (plan.source.type === "scenario" && scenarioDef) {
        for (const i of ScenarioScopeIssues(scenarioDef, plan.source.scopes)) {
            ctx.addIssue({ code: "custom", path: ["source", "scopes", ...i.path], message: i.message, params: { reason: i.reason } })
        }
    }
    // A scenario that cannot be imported from a set of files handed over (the ABR main data and position references) can only be fetched automatically for now.
    if (plan.scenario && plan.source.type !== "scenario" && scenarioDef?.plan.fileImportable === false) {
        ctx.addIssue({ code: "custom", path: ["source"], message: "this scenario can only be fetched", params: { reason: "not_applicable" } })
    }
    // A reference data scenario can only replace (TRUNCATE + COPY); it keeps only the latest version.
    if (plan.scenario && (plan.target.if_exists === "append" || (plan.target.if_exists === "replace" && plan.table_mode !== "plain"))) {
        ctx.addIssue({ code: "custom", path: ["target", "if_exists"], message: "a reference data scenario can only replace the table (plain)", params: { reason: "not_applicable" } })
    }
    checkKeyColumns(plan, ctx)
}

/**
 * Key for re-import. Required when re-importing into an append table. Not used for plain tables (a replace swaps the whole table and an append is INSERT only).
 * Columns are names of imported columns (when columns is omitted they are the original column names, so that is checked at run time).
 */
const checkKeyColumns = (plan: z.infer<typeof tablePlan>, ctx: z.RefinementCtx) => {
    const keys = plan.key_columns
    if (plan.target.fit_columns && (plan.target.if_exists === "error" || plan.table_mode !== "plain" || plan.scenario)) {
        ctx.addIssue({ code: "custom", path: ["target", "fit_columns"], message: "fitting columns to the file is only for a re-import into a plain table", params: { reason: "not_applicable" } })
    }
    checkConflictKey(plan, ctx)
    if (plan.table_mode !== "append") {
        if (keys) {
            ctx.addIssue({ code: "custom", path: ["key_columns"], message: "keys are only for append tables", params: { reason: "not_applicable" } })
        }
        return
    }
    if (!keys) {
        // If the file has a kz_uid column, rows are matched by it and no key is needed. When columns is omitted this is unknown until the file is read,
        // so it is checked at run time (ReadSource in read.ts; invalid_key).
        if (plan.target.if_exists !== "error" && plan.columns && !plan.columns.some(c => c.include && IsImportUidSource(c.source))) {
            ctx.addIssue({ code: "custom", path: ["key_columns"], message: "a re-import into an append table needs key columns", params: { reason: "key_required" } })
        }
        return
    }
    const names = plan.columns ? new Set([...plan.columns.filter(c => c.include).map(c => c.name), ...(plan.lookups ?? []).map(l => l.name)]) : null
    const seen = new Set<string>()
    for (const [i, k] of keys.entries()) {
        if (seen.has(k)) {
            ctx.addIssue({ code: "custom", path: ["key_columns", i], message: "duplicate key column", params: { reason: "duplicate_column" } })
        }
        seen.add(k)
        if (names && !names.has(k)) {
            ctx.addIssue({ code: "custom", path: ["key_columns", i], message: "not among the imported columns", params: { reason: "key_not_found" } })
        }
    }
}

/**
 * Key of an external table (target.conflict_key). Only for a plain re-import, and not combined with fit_columns, which changes the table definition
 * (the definition of an external table is never changed). Whether it matches the table's key is checked on intake (CheckImportTarget in the api).
 */
const checkConflictKey = (plan: z.infer<typeof tablePlan>, ctx: z.RefinementCtx) => {
    const keys = plan.target.conflict_key
    if (!keys) { return }
    if (plan.target.if_exists === "error" || plan.target.create_schema || plan.table_mode !== "plain" || plan.scenario) {
        ctx.addIssue({ code: "custom", path: ["target", "conflict_key"], message: "updating by key is only for a re-import into a plain table", params: { reason: "not_applicable" } })
    }
    if (plan.target.fit_columns) {
        ctx.addIssue({ code: "custom", path: ["target", "fit_columns"], message: "the columns of a table updated by key cannot change", params: { reason: "not_applicable" } })
    }
    const names = plan.columns ? new Set([...plan.columns.filter(c => c.include).map(c => c.name), ...(plan.lookups ?? []).map(l => l.name)]) : null
    const seen = new Set<string>()
    for (const [i, k] of keys.entries()) {
        if (seen.has(k)) {
            ctx.addIssue({ code: "custom", path: ["target", "conflict_key", i], message: "duplicate key column", params: { reason: "duplicate_column" } })
        }
        seen.add(k)
        if (names && !names.has(k)) {
            ctx.addIssue({ code: "custom", path: ["target", "conflict_key", i], message: "not among the imported columns", params: { reason: "key_not_found" } })
        }
    }
}

/** Formats accepted per URL import service (feature services are gathered as GeoJSON; GML if a WFS cannot return GeoJSON). */
const URL_SERVICE_FORMATS: Partial<Record<UrlService, ImportTableFormat[]>> = {
    google_sheets: ["csv"],
    arcgis_feature_server: ["geojson"],
    wfs: ["geojson", "gml"],
    ogc_api_features: ["geojson"],
}

/** Validation of the source of a URL import (format, resource). A raster is only allowed for services that fetch a single file. */
const checkUrlSource = (source: z.infer<typeof urlSource>, format: string, ctx: z.RefinementCtx) => {
    const formats = URL_SERVICE_FORMATS[source.service]
    if (formats && !(formats as string[]).includes(format)) {
        ctx.addIssue({ code: "custom", path: ["format"], message: `${source.service} supports only ${formats.join(" / ")}`, params: { reason: "not_applicable" } })
    }
    if (URL_RESOURCE_SERVICES.includes(source.service) && !source.resource) {
        ctx.addIssue({ code: "custom", path: ["source", "resource"], message: `${source.service} needs resource`, params: { reason: "resource_required" } })
    }
    if (source.service === "arcgis_feature_server" && source.resource && !/^\d{1,6}$/.test(source.resource)) {
        ctx.addIssue({ code: "custom", path: ["source", "resource"], message: "an ArcGIS layer is a number", params: { reason: "invalid_resource" } })
    }
    if (URL_FEATURE_SERVICES.includes(source.service) && (source.entry || source.layer || source.entries || source.layers || source.input_reads)) {
        ctx.addIssue({ code: "custom", path: ["source"], message: "entry / layer cannot be used with a feature service", params: { reason: "not_applicable" } })
    }
}

/** Schema names PG does not allow to be created (names starting with pg_, and information_schema). */
export const IsReservedSchemaName = (schema: string): boolean => schema.toLowerCase().startsWith("pg_") || schema === "information_schema"

/** The append _live name (table name + _live) must also fit the PG identifier length. Shared by table import and empty table creation. */
const checkLiveName = (plan: { table_mode: string, target: { table: string } }, ctx: z.RefinementCtx) => {
    if (plan.table_mode === "append" && utf8Bytes(plan.target.table + IMPORT_LIVE_SUFFIX) > PG_IDENTIFIER_MAX_BYTES) {
        ctx.addIssue({ code: "custom", path: ["target", "table"], message: `with append, the name plus ${IMPORT_LIVE_SUFFIX} must also be within ${PG_IDENTIFIER_MAX_BYTES} bytes`, params: { reason: "name_too_long" } })
    }
}

/** Name of a schema to be created (PG cannot create schemas starting with pg_). */
const checkTarget = (plan: { target: z.infer<typeof target> }, ctx: z.RefinementCtx) => {
    if (plan.target.create_schema && IsReservedSchemaName(plan.target.schema)) {
        ctx.addIssue({ code: "custom", path: ["target", "schema"], message: "this schema name cannot be created", params: { reason: "reserved_schema" } })
    }
}

export const ImportPlanSchema = z.discriminatedUnion("kind", [
    tablePlan.superRefine((p, ctx) => { checkTablePlan(p, ctx); checkTarget(p, ctx) }),
    rasterPlan.superRefine((p, ctx) => {
        if (p.source.type === "url" && !URL_FILE_SERVICES.includes(p.source.service)) {
            ctx.addIssue({ code: "custom", path: ["source", "service"], message: "a raster can only come from a service that returns one file", params: { reason: "not_applicable" } })
        }
        if (p.source.type === "url") { checkUrlSource(p.source, p.format, ctx) }
        // Several inputs are for tables only (a raster is a single image).
        if ((p.source.type === "upload" || p.source.type === "url") && (p.source.entries || p.source.layers || p.source.input_reads)) {
            ctx.addIssue({ code: "custom", path: ["source"], message: "a raster cannot use entries / layers", params: { reason: "not_applicable" } })
        }
        // Raster scenarios: as for tables, automatic fetch needs scenario, and the scope must fit the scenario's definition (the values go into the fetch URL).
        if (p.source.type === "scenario" && !p.scenario) {
            ctx.addIssue({ code: "custom", path: ["source"], message: "fetching needs a scenario", params: { reason: "scenario_required" } })
        }
        const scenarioDef = p.scenario ? RasterScenarioOf(p.scenario.id) : null
        if (p.scenario && !scenarioDef && ScenarioOf(p.scenario.id)) {
            ctx.addIssue({ code: "custom", path: ["scenario", "id"], message: "import a table scenario with a kind: table Plan", params: { reason: "not_applicable" } })
        }
        if (p.source.type === "scenario" && scenarioDef && !scenarioDef.acquire) {
            ctx.addIssue({ code: "custom", path: ["source"], message: "this scenario cannot be fetched", params: { reason: "not_applicable" } })
        }
        if (p.source.type === "scenario" && scenarioDef) {
            for (const i of ScenarioScopeIssues(scenarioDef, p.source.scopes)) {
                ctx.addIssue({ code: "custom", path: ["source", "scopes", ...i.path], message: i.message, params: { reason: i.reason } })
            }
        }
        if (p.scenario && p.source.type !== "scenario" && scenarioDef?.raster.fileImportable === false) {
            ctx.addIssue({ code: "custom", path: ["source"], message: "this scenario can only be fetched", params: { reason: "not_applicable" } })
        }
        // Turning a raster into data: a Plan that makes neither a COG nor a table is rejected. Column names are checked for reserved names, collisions with each other and the geometry column.
        if (!p.cog && !p.table) {
            ctx.addIssue({ code: "custom", path: ["cog"], message: "needs cog or table", params: { reason: "not_applicable" } })
        }
        if (p.cog && p.name === undefined) {
            ctx.addIssue({ code: "custom", path: ["name"], message: "name is required to create a COG", params: { reason: "required" } })
        }
        if (p.table) {
            checkTarget({ target: p.table.target }, ctx)
            const seen = new Set([IMPORT_DEFAULT_GEOMETRY_COLUMN])
            const keys = p.table.method === "polygonize" ? ["code_column", "value_column", "part_column"] as const : ["code_column", "value_column"] as const
            for (const key of keys) {
                const name = p.table[key]
                if (IsReservedImportColumn(name)) {
                    ctx.addIssue({ code: "custom", path: ["table", key], message: `names starting with ${IMPORT_SYSTEM_COLUMN_PREFIX} are reserved for kazamap`, params: { reason: "reserved_column" } })
                } else if (seen.has(name)) {
                    ctx.addIssue({ code: "custom", path: ["table", key], message: "the column name is used by another column", params: { reason: "duplicate_column" } })
                }
                seen.add(name)
            }
        }
    }),
    splitPlan.superRefine((p, ctx) => {
        checkTarget(p, ctx)
        // Collisions with the columns copied from the source are checked at run time (they depend on the readable columns when columns is omitted). Here only the two added columns: reserved names, collisions with each other and the geometry column.
        const seen = new Set([p.source.geometry_column])
        for (const key of ["code_column", "part_column"] as const) {
            const name = p.split[key]
            if (IsReservedImportColumn(name)) {
                ctx.addIssue({ code: "custom", path: ["split", key], message: `names starting with ${IMPORT_SYSTEM_COLUMN_PREFIX} are reserved for kazamap`, params: { reason: "reserved_column" } })
            } else if (seen.has(name) || p.source.columns?.includes(name)) {
                ctx.addIssue({ code: "custom", path: ["split", key], message: "the column name is used by another column", params: { reason: "duplicate_column" } })
            }
            seen.add(name)
        }
        if (p.source.columns?.includes(p.source.geometry_column)) {
            ctx.addIssue({ code: "custom", path: ["source", "columns"], message: "do not list geometry_column in columns", params: { reason: "duplicate_column" } })
        }
    }),
    createPlan.superRefine((p, ctx) => {
        checkTarget(p, ctx)
        checkLiveName(p, ctx)
        // Column names: kz_ reservation and collisions (with the geometry column too). The shape of an identifier is checked by identifier.
        const seen = new Set<string>()
        const names: [string, (string | number)[]][] = [
            ...p.columns.map((c, i): [string, (string | number)[]] => [c.name, ["columns", i, "name"]]),
            ...(p.geometry.type === "column" ? [[p.geometry.column, ["geometry", "column"]] as [string, (string | number)[]]] : []),
        ]
        for (const [name, path] of names) {
            if (IsReservedImportColumn(name)) {
                ctx.addIssue({ code: "custom", path, message: `names starting with ${IMPORT_SYSTEM_COLUMN_PREFIX} are reserved for kazamap`, params: { reason: "reserved_column" } })
            } else if (seen.has(name)) {
                ctx.addIssue({ code: "custom", path, message: "the column name is used by another column", params: { reason: "duplicate_column" } })
            }
            seen.add(name)
        }
        // When creating from a master, only the fixed shape is allowed.
        if (p.fill?.type === "master") {
            const g = p.geometry
            const sameColumns = p.columns.length === MASTER_FILL_COLUMNS.length
                && p.columns.every((c, i) => c.name === MASTER_FILL_COLUMNS[i].name && c.type === MASTER_FILL_COLUMNS[i].type)
            const sameGeometry = g.type === "column" && g.column === MASTER_FILL_GEOMETRY.column && g.geom_type === MASTER_FILL_GEOMETRY.geom_type
                && g.multi === MASTER_FILL_GEOMETRY.multi && g.srid === MASTER_FILL_GEOMETRY.srid
            if (!sameColumns || !sameGeometry || p.copied_from) {
                ctx.addIssue({ code: "custom", path: ["fill"], message: "a table made from a master has fixed columns and geometry", params: { reason: "master_fill_shape" } })
            }
        }
    }),
])

/** An ImportPlan after validation and applying defaults. */
export type ImportPlan = z.infer<typeof ImportPlanSchema>
/** Input shape where defaults may be omitted (what the web UI and the AI build). */
export type ImportPlanInput = z.input<typeof ImportPlanSchema>
export type ImportTablePlan = Extract<ImportPlan, { kind: "table" }>
export type ImportRasterPlan = Extract<ImportPlan, { kind: "raster" }>
/** Splitting an existing table by world grid square. */
export type ImportSplitPlan = Extract<ImportPlan, { kind: "split" }>
/** Creating an empty table from scratch. */
export type ImportCreatePlan = Extract<ImportPlan, { kind: "create" }>
export type ImportRasterTable = NonNullable<ImportRasterPlan["table"]>
/** Destination table (of a table import, of a raster turned into data, and of splitting an existing table). null when only a raster COG is made. */
export const ImportTargetOf = (plan: ImportPlan): Pick<ImportTablePlan["target"], "schema" | "table" | "if_exists" | "create_schema"> | null =>
    plan.kind === "raster" ? plan.table?.target ?? null : plan.target
export type ImportGeometry = ImportTablePlan["geometry"]
export type ImportGeometryType = ImportGeometry["type"]
/** geometry in the input shape where defaults may be omitted (built by the web UI). */
export type ImportGeometryInput = Extract<ImportPlanInput, { kind: "table" }>["geometry"]
export type ImportColumn = NonNullable<ImportTablePlan["columns"]>[number]
export type ImportLookup = NonNullable<ImportTablePlan["lookups"]>[number]
/** lookup in the input shape where defaults may be omitted (built by the web UI). */
export type ImportLookupInput = NonNullable<Extract<ImportPlanInput, { kind: "table" }>["lookups"]>[number]

/**
 * The Plan used to read one input (a name in source.entries / source.layers; the Plan itself if there is none): the value of that input in source.input_reads
 * layered over the top level of the Plan. Preprocessing (encoding) and reading (header and dropped rows) look at this per input.
 */
export const InputReadPlan = (plan: ImportTablePlan, input: string | undefined): ImportTablePlan => {
    const read = inputReadOf(plan, input)
    // Items that are not written (undefined) stay as the top-level value. A per-input transform is separate from the top-level transform (the table's transform),
    // and layering would overwrite it, so it is not layered (read through InputTransformSql).
    return read ? { ...plan, ...Object.fromEntries(Object.entries(read).filter(([k, v]) => v !== undefined && k !== "transform")) } : plan
}

/** The value of that input in source.input_reads (undefined if there is none). */
const inputReadOf = (plan: ImportTablePlan, input: string | undefined): ImportInputRead | undefined => {
    const reads = plan.source.type !== "scenario" ? plan.source.input_reads : undefined
    // Own keys only (an input named constructor and the like must not pick up Object.prototype members).
    return input !== undefined && reads && Object.hasOwn(reads, input) ? reads[input] : undefined
}

/** SQL of the transform applied to that input only (transform of source.input_reads). undefined if there is none. */
export const InputTransformSql = (plan: ImportTablePlan, input: string | undefined): string | undefined => inputReadOf(plan, input)?.transform?.sql

/** Whether any input has a transform. */
export const HasInputTransforms = (plan: ImportTablePlan): boolean =>
    plan.source.type !== "scenario" && Object.values(plan.source.input_reads ?? {}).some(r => !!r.transform)
export type ImportSource = ImportPlan["source"]
export type ImportUrlSource = Extract<ImportSource, { type: "url" }>

/**
 * JSON Schema of ImportPlan (the input shape; items with defaults may be omitted).
 * Handed to the AI's structured output and to MCP tools. It does not include the cross-field validation (column name collisions and so on),
 * so the receiving side must always run ParseImportPlan as well.
 */
export const ImportPlanJsonSchema = () => ToImportJsonSchema(ImportPlanSchema, { io: "input", unrepresentable: "any" })

/** Response of GET /imports/plan_schema (ImportPlanJsonSchema with the pack IDs of this api build in the enum). */
export interface ImportPlanSchemaResponse {
    schema: Record<string, unknown>
}

/** One validation failure. path is the position in the JSON (e.g. ["columns", 2, "name"]); reason is set only for cross-field validation. */
export interface ImportPlanIssue {
    path: (string | number)[]
    code: string
    reason?: string
    message: string
}

export type ParseImportPlanResult =
    | { ok: true, plan: ImportPlan }
    | { ok: false, issues: ImportPlanIssue[] }

/** zod failure -> ImportPlanIssue (the reason of cross-field validation is params.reason). */
const toPlanIssues = (error: z.ZodError): ImportPlanIssue[] => error.issues.map(i => ({
    path: i.path.filter((p): p is string | number => typeof p !== "symbol"),
    code: i.code,
    ...(i.code === "custom" && typeof i.params?.reason === "string" ? { reason: i.params.reason } : {}),
    message: i.message,
}))

/** Validates an ImportPlan and fills in defaults. If invalid, returns issues (the web UI shows an error on the matching field using path). */
export const ParseImportPlan = (value: unknown): ParseImportPlanResult => {
    const res = ImportPlanSchema.safeParse(value)
    if (res.success) {
        return { ok: true, plan: res.data }
    }
    return {
        ok: false,
        issues: toPlanIssues(res.error),
    }
}

// ------------------------------------------------------------------ import jobs (kazamap_meta.imports)

/**
 * State of an import job. queued -> running -> succeeded / failed / canceled.
 * Finished states are IMPORT_FINISHED_STATUSES (may grow or shrink, so test with includes).
 */
export type ImportStatus = "queued" | "running" | "succeeded" | "failed" | "canceled"
export const IMPORT_FINISHED_STATUSES: ImportStatus[] = ["succeeded", "failed", "canceled"]

/**
 * Stage while running. downloading (automatic scenario fetch; processed_bytes / total_bytes) -> preparing (unzip, encoding conversion) -> reading (read and convert with DuckDB; the row count is not known yet)
 * -> writing (COPY to PG; processed_rows / total_rows) -> indexing (primary key, spatial index, _live, ANALYZE) -> scanning (tables_info).
 * A raster goes preparing (unzip) -> reading (gdalinfo) -> converting (to a 3857 COG) -> writing (store and registry).
 * geocode adds geocoding after writing (splitting addresses; processed_rows is the number of addresses split, total_rows is null).
 * Re-importing into an append table adds syncing after writing (match by key, add versions, REFRESH _live).
 */
export type ImportStage = "downloading" | "preparing" | "reading" | "converting" | "writing" | "geocoding" | "syncing" | "indexing" | "scanning"

/** Fine-grained progress while running (job.progress of BullMQ; exists only in Redis). */
export interface ImportProgress {
    stage: ImportStage
    processed_rows: number | null
    total_rows: number | null
    /** While downloading (total_bytes is null if unknown). */
    processed_bytes?: number
    total_bytes?: number | null
}

export type ImportErrorReason =
    | "invalid_request"
    | "invalid_plan"
    | "unsupported_source"
    | "unsupported_kind"
    | "unsupported_geometry"
    | "missing_file"
    | "file_too_large"
    | "forbidden_schema"
    | "cannot_create_schema"
    | "system_schema"
    | "schema_not_found"
    | "schema_exists"
    | "table_exists"
    // Run time.
    | "unsupported_format"
    | "unsupported_encoding"
    | "unsupported_option"
    | "invalid_encoding"
    | "invalid_value"
    | "invalid_column_name"
    | "too_many_columns"
    | "no_columns"
    /** The result of reading has 0 rows (an xlsx title row misread as column names, only a header, and so on). A table with 0 rows is not created. */
    | "no_rows"
    /** In a run of a whole-scenario schedule, no file matched the whole scenario's way of reading, so no import could be queued (counted as a failure). */
    | "no_tables_matched"
    | "column_not_found"
    | "geometry_not_found"
    | "entry_not_found"
    | "layer_not_found"
    | "ambiguous_entry"
    /** The coordinate systems of the geometries of the files being combined into one table (source.entries / source.layers) differ (make a table per coordinate system). */
    | "mixed_crs"
    | "archive_too_large"
    | "read_failed"
    /**
     * transform SQL cannot be used: syntax error, anything other than SELECT, two or more statements, tables other than source and CTEs, table functions, parameters,
     * unusable functions (shared/ingest/transform.ts), wrong column or function names.
     */
    | "invalid_transform"
    /** The child process for reading ended without returning a result (a native crash of DuckDB / GDAL, out of memory and so on). */
    | "read_crashed"
    | "permission_denied"
    /** In strict mode, the login connection of the user's own pg_role is not in roles of db.yaml (403). */
    | "role_not_configured"
    | "role_required"
    | "timeout"
    /** Something else (the user's app and so on) holds a lock on the target table or rows and it could not be taken within lock_timeout (55P03). */
    | "locked"
    | "write_failed"
    /**
     * In strict mode, the data was written to the user's table (COMMITted over the login connection), but the registration afterwards (scan, tables_info, attribution) failed.
     * Retrying would insert rows twice for append, so this is separate from write_failed. The table appears in the list after a rescan.
     */
    | "written_not_registered"
    | "scan_busy"
    // Raster.
    /** The coordinate system is unknown (an image with a world file, or a GeoTIFF without a CRS, and the Plan has no srid). It cannot be made 3857, so it cannot be imported. */
    | "unknown_srid"
    /** The world file was not found (no file with the same name as the image in the zip, and no world_file in the Plan). */
    | "world_file_not_found"
    /** GDAL cannot read it (broken, or a different format). */
    | "unsupported_raster"
    /** Conversion to a COG failed. */
    | "convert_failed"
    /** The converted file could not be saved to storage. */
    | "storage_failed"
    // Reference data, joins and automatic fetch.
    /** The table in import.reference of app.yaml does not exist (reference data has not been imported yet). */
    | "reference_not_found"
    /** Splitting an existing table: the source table does not exist or is not visible. */
    | "source_not_found"
    /** A column the reference data table needs (municipality_code, geom and so on) is missing. */
    | "reference_invalid"
    /** Cannot be replaced (not a table kazamap imported with the same scenario, or the columns do not match). */
    | "not_replaceable"
    /** Automatic fetch is disabled (import.scenario_fetch: false in app.yaml; closed network). */
    | "scenario_fetch_disabled"
    /** Automatic fetch or URL import failed (HTTP failure, timeout, too large, the service's response cannot be read). */
    | "fetch_failed"
    // URL import.
    /** URL import is disabled (import.url.enabled: false in app.yaml; closed network). */
    | "url_fetch_disabled"
    /** A URL that cannot be fetched (private, loopback or link-local address, a host not in the allow list or in the deny list, or http is disabled). */
    | "url_not_allowed"
    /** Too large to preview (import.url.preview_max_bytes; tabular text returns only the head, so this is for other formats). */
    | "preview_too_large"
    /** URL previews are busy (the limit of samples the api fetches at once; wait a little and retry). */
    | "url_busy"
    // AI assistance.
    /** AI assistance cannot be used (no ai in app.yaml, or the user's role is not in ai.access). */
    | "ai_disabled"
    /** The provider does not accept the key (wrong or expired). */
    | "ai_auth_failed"
    /** The provider's rate or volume limit. */
    | "ai_rate_limited"
    /** The provider did not answer (a refusal for safety). */
    | "ai_refused"
    /** The provider's response is not in the shape of a proposal (cut off, or broken JSON). */
    | "ai_invalid_output"
    /** Cannot connect to the provider, a provider error, or a timeout. */
    | "ai_failed"
    // Re-import and Sync tables.
    /** The table of the same name is not one kazamap imported (type = 'kazamap' in tables_info). Tables the user already had are never written to (design principle 2). */
    | "not_imported"
    /** The existing table and the Plan's table_mode differ (plain vs append). */
    | "table_mode_mismatch"
    /** Other VIEWs, foreign keys and so on depend on the table to replace, and the columns differ too (neither DROP nor TRUNCATE + COPY is possible). */
    | "has_dependents"
    /**
     * The effective role does not own the table and cannot change its columns. A rebuilding replace with different columns (TRUNCATE + COPY is not possible either; kept separate from has_dependents),
     * or an append with fit_columns that must add columns (42501 from ALTER TABLE).
     */
    | "not_owner"
    /** Key values are empty or duplicated in the new data, or a key column is missing (re-import into an append table). */
    | "invalid_key"
    // Appending to an external table (a failure of conflict_key intake gets its own reason).
    /** conflict_key is given but the target table does not exist yet (updating by key is only for existing external tables). */
    | "conflict_key_no_table"
    /** conflict_key is given but the target is a table kazamap imported (those are matched by kz_uid). */
    | "conflict_key_kazamap_table"
    /** The columns of conflict_key match neither the table's primary key nor any UNIQUE. */
    | "conflict_key_not_unique"
    /** A Plan that cannot run on a schedule (an upload, a raster, or if_exists is error). */
    | "not_schedulable"
    /** The schedule's time specification cannot be read or is too short. */
    | "invalid_schedule"
    /** The scenario the schedule refers to does not exist (a deleted user scenario, or a scenario of a pack that is not installed). */
    | "scenario_not_found"
    // Resumable upload and server-side preview.
    /** The file of upload_id does not exist (expired and deleted, already used by an import, or another user's). */
    | "upload_not_found"
    /** The file of upload_id has not finished uploading. */
    | "upload_incomplete"
    /** Server previews are busy (the limit of reads the api runs at once; wait a little and retry). */
    | "preview_busy"
    | "not_finished"
    | "already_finished"
    | "canceled"
    | "expired"
    | "internal_error"

export interface ImportError {
    reason: ImportErrorReason
    message?: string
    /** For invalid_plan. */
    issues?: ImportPlanIssue[]
    /** When the failure is from writing to PG, its SQLSTATE (22P02, 23505 and so on). Lets the error report narrow the reason down further. Contains no values. */
    sqlstate?: string
}

/**
 * Records that code_join joined with the simplified shapes of a region master instead of boundary reference data.
 * Shown in the import summary (summary.code_join.master), in properties.code_join_master of the table's tables_info and in the join estimate (POST /imports/match).
 * The shapes are simplified (about 100 m for jp) and attribution must be shown (CC BY 4.0 and so on).
 */
export interface ImportCodeJoinMaster {
    /** Id of the master (jp.area). */
    master: string
    /** The pack and version copied, and the sha256 of the data file (region_master_versions). */
    pack: string
    pack_version: string
    sha256: string
    /** Point in time of the version (as_of of the Plan's code_join, or else the master data's point in time MasterDef.source.asOf). */
    as_of: string
    license: string
    attribution: string
}

/** Summary when an import finishes (imports.properties.summary; only when it succeeded). */
export interface ImportSummary {
    /** uid in tables_info of the `_live` of an append table. */
    live_uid: string | null
    /** Imported columns (those kazamap creates, such as uid, are not included). The type is ImportColumnType. For a split of an existing table, the type of the source column (format_type). */
    columns: { name: string, type: ImportColumnType | (string & {}) }[]
    /** geom_type is the PostGIS typmod type ("Point" / "MultiPolygonZ" / "Geometry" and so on). An srid of 0 means unknown (unknown_srid). */
    geometry: { column: string, geom_type: string, srid: number } | null
    /** Rows whose geometry could not be built (empty or non-numeric coordinates, broken WKT; this does not fail the import itself). */
    null_geometry_rows: number
    /** Original character encoding when converted to UTF-8. */
    transcoded_from: string | null
    /** When converting the .dbf of a Shapefile to UTF-8, the number of values truncated because they did not fit in 254 bytes. */
    truncated_values: number
    /**
     * Number of original rows whose shapes that jump 180 degrees or more over the antimeridian were cut at +-180 (only longitude/latitude shapes and shapes split by the world grid square;
     * shapes imported in a projected coordinate system are not cut). No field if no row was cut.
     */
    antimeridian_cut?: number
    /**
     * code_join: keys for which no boundary was found (up to 20, most frequent first) and the number of rows whose value could not be a key.
     * master: no boundary reference data existed, so it joined with the simplified shapes of a region master.
     */
    code_join?: { unmatched_keys: { key: string, rows: number }[], invalid_rows: number, master?: ImportCodeJoinMaster }
    /**
     * geocode: number of rows per precision (unknown means no match; rows with an empty address are not counted).
     * The addresses that did not match are not recorded (personal addresses are not put in kazamap_meta; look for them with the table's precision column).
     */
    geocode?: {
        /** Precision (the id of the geocoder's level, or unknown; records from before packs keep aliases such as pref, and display reads them with CanonicalGeocodeLevel) -> number of rows. */
        levels: Partial<Record<GeocodeResultLevel, number>>
        empty_rows: number
        /**
         * CSV of addresses that could not be looked up (unknown, and those that matched only up to prefecture or municipality)
         * (GET /imports/unmatched/:id). Not put in the DB but in the report storage (for import.report_ttl_days of app.yaml). null if there is none (only at import time).
         */
        unmatched_report?: { addresses: number } | null
    }
    /** Re-import into an existing table (when target.if_exists is replace / append and the table existed). */
    sync?: ImportSyncSummary
    /**
     * A raster turned into data: the method of gathering (with auto resolved), the table import Plan it was rebuilt as (so that what was run can be seen later),
     * the expected number of rows (the number of grid squares for mean / sum / mode; null for polygonize) and the actual number of rows.
     */
    raster_table?: { method: Exclude<ImportRasterTableMethod, "auto">, plan: ImportTablePlan, estimated_rows: number | null, rows: number | null }
    /**
     * Splitting an existing table: number of rows read from the source table (those visible to the effective role; RLS can reduce it),
     * number of rows written, and what was copied into part_column.
     */
    split_table?: { source_rows: number, rows: number, part: "primary_key" | "row_number" }
}

/**
 * How a re-import was done. swap: a new table was created and swapped in by rename / truncate: TRUNCATE + COPY (reference data, or when something depends on the table) /
 * insert: INSERT into a plain table (also a keyless append to an external table) / versions: versions were added to an append table /
 * conflict: INSERT ... ON CONFLICT with target.conflict_key into an external table (replace DELETEs rows whose key is not in the file).
 */
export const IMPORT_SYNC_METHODS = ["swap", "truncate", "insert", "upsert", "versions", "conflict"] as const
export type ImportSyncMethod = (typeof IMPORT_SYNC_METHODS)[number]

/**
 * Result of a re-import. versions is the number of matched rows (inserted: new key, updated: value changed, deleted: vanished (replace only), unchanged: the same).
 * For swap / truncate, inserted is the new row count and deleted the previous row count; insert has only inserted (the others are null).
 * upsert (a plain append or replace where the file has kz_uid) is: inserted = kz_uid that did not exist, updated = value changed, unchanged = the same,
 * deleted = rows deleted because they are not in the file (replace only; null for append). conflict (update by key of an external table) is counted the same as upsert.
 */
export interface ImportSyncSummary {
    if_exists: Exclude<ImportIfExists, "error">
    method: ImportSyncMethod
    inserted: number
    updated: number | null
    deleted: number | null
    unchanged: number | null
    /** The keys matched for conflict (target.conflict_key). */
    conflict_key?: string[]
    /** Columns added to the table (omitted if none): for an append (upsert, insert) with target.fit_columns, and for a replace that keeps the table's columns (kept_columns). */
    added_columns?: string[]
    /**
     * For a replace (truncate): table columns that were not in the file (omitted if none). The columns are kept and rows get NULL or the default (PG fails if NOT NULL has no default).
     * The table used to be rebuilt and those columns disappeared.
     */
    kept_columns?: string[]
    /**
     * For a write matched by name (an append, or re-importing with kz_uid): the table's geometry columns that were not in the file (omitted if none).
     * Those columns are not written (new rows get NULL or the default; matched rows keep their current value). It is reported without stopping.
     */
    missing_geometry_columns?: string[]
    /**
     * versions only: the number of entities with the same key that overlapped in the current table (each counted without one; overlaps can arise from direct edits and so on).
     * Only the one with the smallest kz_uid is matched; for replace the rest are treated as vanished (included in deleted; they can be restored from history), for append they are left as they are.
     * It is returned in the result so that users can notice.
     */
    duplicates?: number
}

/**
 * Where an imported table came from (properties.source of tables_info; only when imported from an open data scenario).
 * So that kazamap itself satisfies the attribution obligation. Also used to judge whether the table can be replaced (target.if_exists = replace).
 */
export interface ImportSourceMeta {
    scenario: string
    version: string
    title: string
    publisher: string
    /**
     * License class (the basis for a warning when publishing tiles from a non-commercial table and so on).
     * If there are licenses per scope value, the strictest class including them.
     */
    license_class: LicenseClass
    license: string
    /** Attribution text (joined with "; " when there is attribution per scope value). */
    attribution: string
    homepage: string
    /** License per scope value (the original attribution per country of geoBoundaries and so on). Omitted if none. */
    licenses?: { license_class: LicenseClass, license: string, attribution: string, url?: string, values: string[] }[]
    /** Time imported (ISO 8601). */
    imported_at: string
}

const isLicenseClass = (v: unknown): v is LicenseClass => (LICENSE_CLASSES as readonly unknown[]).includes(v)

/**
 * Reads the origin from properties of tables_info (null if absent or the shape does not fit). properties can also be written from outside kazamap,
 * so the types are checked before showing it on screen (shown as plain text; homepage becomes a link only when it is http(s)).
 */
export const ImportSourceMetaOf = (properties: Record<string, unknown> | null | undefined): ImportSourceMeta | null => {
    const s = properties?.source
    if (!s || typeof s !== "object" || Array.isArray(s)) { return null }
    const o = s as Record<string, unknown>
    const texts = ["scenario", "version", "title", "publisher", "license", "attribution", "homepage", "imported_at"] as const
    if (!texts.every(k => typeof o[k] === "string") || !isLicenseClass(o.license_class)) { return null }
    const licenses = Array.isArray(o.licenses) ? o.licenses.filter((l): l is NonNullable<ImportSourceMeta["licenses"]>[number] =>
        !!l && typeof l === "object" && isLicenseClass(l.license_class) && typeof l.license === "string" && typeof l.attribution === "string"
        && (l.url === undefined || typeof l.url === "string") && Array.isArray(l.values) && l.values.every((v: unknown) => typeof v === "string")) : []
    return { ...(o as unknown as ImportSourceMeta), ...(licenses.length > 0 ? { licenses } : { licenses: undefined }) }
}

/**
 * Reads from properties of tables_info that code_join was joined with a region master (properties.code_join_master)
 * (null if absent or the shape does not fit; the types are checked since it can be written from outside, like ImportSourceMetaOf).
 */
export const ImportCodeJoinMasterOf = (properties: Record<string, unknown> | null | undefined): ImportCodeJoinMaster | null => {
    const m = properties?.code_join_master
    if (!m || typeof m !== "object" || Array.isArray(m)) { return null }
    const o = m as Record<string, unknown>
    const texts = ["master", "pack", "pack_version", "sha256", "as_of", "license", "attribution"] as const
    return texts.every(k => typeof o[k] === "string") ? o as unknown as ImportCodeJoinMaster : null
}

/**
 * Attribution text of a table (the attribution of the import's origin, followed by the master's attribution when joined with a region master).
 * null for a table without attribution. Used for the corner of the map on screen and for the source of a raster style.
 */
export const TableAttributionOf = (properties: Record<string, unknown> | null | undefined): string | null => {
    const texts = [ImportSourceMetaOf(properties)?.attribution, ImportCodeJoinMasterOf(properties)?.attribution].map(t => t?.trim()).filter(Boolean)
    return texts.length ? texts.join(" / ") : null
}

/** One entry of GET /imports/:id and GET /imports. */
export interface ImportRecord {
    uid: string
    status: ImportStatus
    plan: ImportPlan
    source_name: string | null
    source_size: number | null
    /** Table imports only (null for a raster). */
    target_schema: string | null
    target_table: string | null
    /** uid in tables_info of the imported table (the base table for append; the `_live` is its live_uid). */
    table_uid: string | null
    /** uid in kazamap_meta.rasters of the imported raster (GET /rasters/:uid). */
    raster_uid: string | null
    row_count: number | null
    error: ImportError | null
    /** Only when it succeeded. */
    summary: ImportSummary | null
    /** For an import queued by a schedule (Sync tables), the uid of that schedule. */
    schedule_uid: string | null
    /** Run of the schedule (GET /imports/schedules/:id/runs/:run_id). null if not from a schedule. */
    schedule_run_uid: string | null
    created_user_uid: string | null
    created_at: string
    updated_at: string
    started_at: string | null
    finished_at: string | null
    /** Only while running. */
    progress: ImportProgress | null
}

/** Response of POST /imports (202). */
export interface ImportAccepted {
    import_id: string
}

// ------------------------------------------------------------------ resumable upload and server-side preview

/** Chunk size of tus (small enough not to hit body limits of an ALB, a CDN and so on). */
export const IMPORT_UPLOAD_CHUNK_BYTES = 50 * 1024 * 1024

/**
 * Formats that the browser (DuckDB-WASM) cannot read, so the uploaded file (tus) is read and previewed on the server (the GDAL of WASM has no OpenFileGDB;
 * Basic Map Information (Kiban Chizu Joho): the GML driver of the WASM GDAL does not use a .gfs placed next to the file; confirmed).
 * The server returns the first rows as GeoParquet and the browser shows them with the parquet preview.
 */
export const IMPORT_SERVER_PREVIEW_FORMATS: ImportTableFormat[] = ["filegdb"]
/** Whether the format is previewed on the server (FileGDB, and the table readers of region packs; the server places the neighboring files and reads them with GDAL). */
export const IsServerPreviewFormat = (format: string) => IMPORT_SERVER_PREVIEW_FORMATS.includes(format as ImportTableFormat) || !!TableReaderOf(format)

/** Number of rows returned by a server preview (the same as PREVIEW_ROW_LIMIT of the web UI). */
export const IMPORT_SERVER_PREVIEW_ROWS = 5000

/** Number of uploaded files one import can use (uploads; the same as the number one api user can have uploaded at once). */
export const IMPORT_REQUEST_UPLOADS_MAX = 10

const uploadUses = z.number().int().min(1).max(IMPORT_SOURCE_INPUTS_MAX)

/**
 * JSON body of POST /imports (the web UI's route; instead of multipart). An upload Plan points to a file placed with tus by upload_id
 * (not put in the Plan: a Plan is saved and re-run, so it must not hold a temporary id). URL and scenario have no upload_id.
 * upload_uses is the number of Plans that use the same uploaded file (Plans are sent one after another per destination when there are several inputs;
 * only looked at for the first import. When omitted it is 1 = deleted once used; see ClaimUploads in api/src/manager/ingest/upload.ts).
 * uploads is for when there are several uploaded files (only the entries chosen from a zip are cut out and sent, and what is added later is sent additionally;
 * the inputs of one Plan can span two or more uploaded files). uses is per file. upload_id and upload_uses are the single-file notation and cannot be used together with uploads.
 */
const importRequest = z.object({
    plan: z.unknown(),
    upload_id: z.string().regex(UID_RE).optional(),
    upload_uses: uploadUses.optional(),
    uploads: z.array(z.object({ id: z.string().regex(UID_RE), uses: uploadUses.optional() }).strict()).min(1).max(IMPORT_REQUEST_UPLOADS_MAX)
        .refine(list => new Set(list.map(u => u.id)).size === list.length, { message: "duplicate upload id" }).optional(),
}).refine(r => !r.uploads || (r.upload_id === undefined && r.upload_uses === undefined), { message: "uploads cannot be used with upload_id / upload_uses", path: ["uploads"] })
export type ImportRequest = z.infer<typeof importRequest>

export const ParseImportRequest = (value: unknown): { ok: true, request: ImportRequest } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = importRequest.safeParse(value)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: toPlanIssues(res.error) }
}

/** The uploaded files of a request (the single upload_id notation is turned into the uploads shape too; empty if none). */
export const ImportRequestUploads = (request: ImportRequest): { id: string, uses: number }[] =>
    request.uploads?.map(u => ({ id: u.id, uses: u.uses ?? 1 }))
    ?? (request.upload_id ? [{ id: request.upload_id, uses: request.upload_uses ?? 1 }] : [])

/** Body of POST /imports/uploads/:id/inspect and preview (layer is for preview only; the first layer when omitted). */
const serverPreviewRequest = z.object({
    format: z.string().min(1).max(64).transform(f => CanonicalFormat(f) as ImportTableFormat)
        .refine(f => IsServerPreviewFormat(f), { message: "a format the server does not preview", params: { reason: "unsupported_format" } }),
    entry: z.string().min(1).max(1024).optional(),
    layer: sourceName.optional(),
})
export type ImportServerPreviewRequest = z.infer<typeof serverPreviewRequest>

export const ParseServerPreviewRequest = (value: unknown): { ok: true, request: ImportServerPreviewRequest } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = serverPreviewRequest.safeParse(value)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: toPlanIssues(res.error) }
}

/** Formats read for assistance hints (the same as the formats that are preread). */
export const IMPORT_HINT_FORMATS: ImportTableFormat[] = ["shapefile", "csv", "tsv", "geojson", "kmz"]
/** Number of inputs read in one request (the browser splits up large zips). */
export const IMPORT_HINT_INPUTS_MAX = 50
/** Number of sample points a hint returns (the same as SRID_SAMPLE_POINTS in shared/ingest/srid.ts: the number of points used for scoring). */
export const IMPORT_HINT_POINTS = 500

/**
 * Body of POST /imports/uploads/:id/hints: reads the whole uploaded file and returns the count, the overall extent and sample points scattered over the whole.
 * It assists the browser's preread (which reads only the head) and builds no Plan. entry is the path inside the zip (omitted for a single file that is not a zip),
 * encoding is the character encoding decided in the encoding step, xy is the position columns of a CSV / TSV (only the count if absent).
 */
const uploadHintsRequest = z.object({
    format: z.string().min(1).max(64).transform(f => CanonicalFormat(f) as ImportTableFormat)
        .refine(f => IMPORT_HINT_FORMATS.includes(f), { message: "a format whose hints are not read", params: { reason: "unsupported_format" } }),
    inputs: z.array(z.object({
        entry: z.string().min(1).max(1024).optional(),
        encoding: encoding.optional(),
        xy: z.object({ x: sourceName, y: sourceName }).strict().optional(),
    }).strict()).min(1).max(IMPORT_HINT_INPUTS_MAX),
}).strict()
export type ImportUploadHintsRequest = z.infer<typeof uploadHintsRequest>

export const ParseUploadHintsRequest = (value: unknown): { ok: true, request: ImportUploadHintsRequest } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = uploadHintsRequest.safeParse(value)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: toPlanIssues(res.error) }
}

/**
 * Hints per input (in the same order as inputs of the request). Coordinates stay in the original coordinate system (not converted). The point of a line or polygon is its centroid.
 * An input that could not be read has error (the same as the reason of an import failure; it is only a hint, so it is not shown on screen and the preread values stay).
 */
export interface ImportUploadHint {
    entry: string | null
    rows: number | null
    /**
     * Overall extent (in the original coordinate system; null if there is no geometry). If the values are degrees and cross the antimeridian, two boxes (the narrower arc of longitude),
     * otherwise one [xmin, ymin, xmax, ymax].
     */
    bbox: LonLatBoxes | null
    /** Points chosen scattered over the whole (up to IMPORT_HINT_POINTS; the way of choosing is fixed, so the same file gives the same points). */
    points: [number, number][]
    /** The SRID attached to the type (.prj, crs; null if none). */
    srid: number | null
    error?: ImportErrorReason
}

/** POST /imports/uploads/:id/inspect: candidates of targets inside the zip (the .gdb of a FileGDB), the chosen one and the list of layers. */
export interface ImportServerInspection {
    entries: string[]
    entry: string | null
    /** file_count: only for reader formats (Basic Map Information (Kiban Chizu Joho)). The number of files of that kind (the preview reads the first one). */
    layers: { name: string, srid: number | null, feature_count: number | null, file_count?: number }[]
}

/** GET /imports/targets: candidates of destinations (judged with the effective role). */
export interface ImportTargets {
    /** Schemas the effective role can CREATE in (kazamap's system schema excluded). */
    schemas: string[]
    /** The effective role has CREATE privilege on the database (can create new schemas). */
    can_create_schema: boolean
    /**
     * Names of schemas that already exist in the database (excluding names starting with pg_ and information_schema; including kazamap's system schema and schemas that cannot be CREATEd in).
     * A new schema with the same name cannot be created (the server rejects it with schema_exists or system_schema), so the screen stops it before sending.
     */
    existing_schemas: string[]
    /** import.default_schema of app.yaml (public if unset). It cannot be chosen if it is not in schemas. */
    default_schema: string
    /** Upload limit (bytes) of multipart POST /imports (for the API). */
    max_upload_bytes: number
    /** Limit (bytes) of the resumable upload (tus; the web UI's route; import.upload.max_bytes of app.yaml). */
    upload_max_bytes: number
    /** Reference data (import.reference of app.yaml). exists = false if the table does not exist. */
    /** Kind of reference data (id of ReferenceKindDef, such as jp.municipality) -> state. */
    references: Record<string, ImportReferenceInfo>
    /** Open data scenarios can be fetched automatically (import.scenario_fetch of app.yaml; false on closed networks). */
    scenario_fetch: boolean
    /** Import from a URL is possible (import.url.enabled of app.yaml; false on closed networks). */
    url_fetch: boolean
    /** Maximum bytes the api receives for a URL preview. */
    url_preview_max_bytes: number
    /** AI assistance (ai of app.yaml). The key is not included. */
    ai: ImportAiInfo
    /** Days import reports (the list of addresses that could not be looked up and so on) are kept (import.report_ttl_days of app.yaml). */
    report_ttl_days: number
    /**
     * Scheduled runs (Sync tables; import.sync of app.yaml). It stops after max_failures failures in a row (0 means it never stops).
     * notify is whether notification to administrators (notify of app.yaml) is configured.
     */
    sync: { enabled: boolean, max_failures: number, notify: boolean }
    /**
     * A table that can be made from a level of a region master (the "show {level} on the map" shown when the data screen is empty): the top level of the master of the first pack
     * of the active regions. null if there is no schema with CREATE privilege or no master.
     */
    master_fill: ImportMasterFill | null
}

/** A table that can be made from a master level. label is the level name (per language) and table is the default table name. */
export interface ImportMasterFill {
    master: string
    level: string
    label: Record<string, string>
    table: string
}

// ------------------------------------------------------------------ URL import

/** One target of POST /imports/inspect (a CKAN resource, an ArcGIS layer, a WFS feature type, an OGC API collection). */
export interface ImportUrlResource {
    /** Value to put in source.resource of the Plan. */
    id: string
    name: string
    /** CKAN format ("CSV" and so on), the ArcGIS geometry type and so on. For display. */
    format: string | null
    /** URL of the CKAN resource (to try a preview directly from the browser). */
    url: string | null
    size: number | null
}

/**
 * Response of POST /imports/inspect: what is at the URL. file / google_sheets get the download URL and file name,
 * ckan / arcgis_feature_server / wfs / ogc_api_features get the list of selectable targets.
 */
export interface ImportUrlInspection {
    service: UrlService
    /** URL to put in source.url of the Plan (for feature services, aligned to the service entry point). */
    url: string
    /** Selectable targets (empty for file / google_sheets). */
    resources: ImportUrlResource[]
    /** Target known from the URL (the 0 of .../FeatureServer/0 and so on). */
    resource: string | null
    /** file / google_sheets: the URL to fetch (to try a preview directly from the browser). */
    download_url: string | null
    /** Name and description of the feature service (for display). */
    title: string | null
}

/** One point of POST /imports/locate (the municipality the point falls in; null if none). */
export interface ImportLocatedMunicipality {
    code: string
    prefecture_name: string | null
    municipality_name: string | null
    ward_name: string | null
}

/** A reference data table (GET /imports/targets). */
export interface ImportReferenceInfo {
    schema: string
    table: string
    exists: boolean
    /** uid in tables_info (if any). */
    table_uid: string | null
    /** Version of the imported scenario (properties.source of tables_info; only for tables kazamap imported). */
    version: string | null
    /** Readable by the effective role (usable for joins and SRID scoring). */
    readable: boolean
    /** There is no table, and instead the simplified shapes of this region master (id) are used for joins and SRID scoring. */
    master?: string
}

// ------------------------------------------------------------------ adding a geometry later (POST /tables/:uid/geometry)

/**
 * Ways to build a geometry that can be added to an imported table later (the same shape as geometry of a Plan).
 * native means "decide the SRID of an existing geometry column" (column = that column, srid is required; resolves unknown_srid).
 * xy / wkt / wkb / geojson build a new geometry column (column) from the table's columns (x / y / source).
 * code_join looks up boundaries of the reference data with the codes in the table's column (source) and builds a new geometry column.
 * geocode builds a point and the precision and address columns from the addresses in the table's columns (sources).
 */
export const TABLE_GEOMETRY_TYPES = ["native", "xy", "wkt", "wkb", "geojson", "code_join", "geocode"] as const satisfies ImportGeometryType[]
export type TableGeometryType = (typeof TABLE_GEOMETRY_TYPES)[number]

const tableGeometryRequest = z.object({ geometry }).superRefine(({ geometry: g }, ctx) => {
    if (!(TABLE_GEOMETRY_TYPES as readonly string[]).includes(g.type)) {
        ctx.addIssue({ code: "custom", path: ["geometry", "type"], message: "a geometry that cannot be added later", params: { reason: "unsupported_geometry" } })
    }
    if (g.type === "native" && g.srid === null) {
        ctx.addIssue({ code: "custom", path: ["geometry", "srid"], message: "SRID is required", params: { reason: "srid_required" } })
    }
    // Deciding the SRID (native) only changes the column type, so no conversion is attached.
    if (g.type === "native" && g.transform_srid !== null) {
        ctx.addIssue({ code: "custom", path: ["geometry", "transform_srid"], message: "cannot transform when setting the SRID", params: { reason: "not_applicable" } })
    }
    if (g.type !== "none" && IsReservedImportColumn(g.column)) {
        ctx.addIssue({ code: "custom", path: ["geometry", "column"], message: "names starting with kz_ cannot be used", params: { reason: "reserved_column" } })
    }
    if (g.type === "geocode") {
        const names = [g.column, g.level_column, g.address_column].filter((n): n is string => n !== null)
        for (const key of ["level_column", "address_column"] as const) {
            const n = g[key]
            if (n !== null && IsReservedImportColumn(n)) {
                ctx.addIssue({ code: "custom", path: ["geometry", key], message: "names starting with kz_ cannot be used", params: { reason: "reserved_column" } })
            }
        }
        if (new Set(names).size !== names.length) {
            ctx.addIssue({ code: "custom", path: ["geometry"], message: "duplicate column name", params: { reason: "duplicate_column" } })
        }
    }
})
export type TableGeometryRequest = z.infer<typeof tableGeometryRequest>
export type TableGeometryRequestInput = z.input<typeof tableGeometryRequest>

export const ParseTableGeometryRequest = (value: unknown): { ok: true, request: TableGeometryRequest } | { ok: false, issues: ImportPlanIssue[] } => {
    const res = tableGeometryRequest.safeParse(value)
    if (res.success) { return { ok: true, request: res.data } }
    return {
        ok: false,
        issues: toPlanIssues(res.error),
    }
}

/** Reasons POST /tables/:uid/geometry fails. */
export type TableGeometryErrorReason =
    | "invalid_request"
    /** Not a table kazamap imported (type = 'kazamap' in tables_info): the structure of a table the user already had is never changed. */
    | "not_imported"
    | "rescan_required"
    | "column_not_found"
    /** A geometry column with the name to create already exists. */
    | "column_exists"
    /** native: the given column is not a geometry column. */
    | "geometry_not_found"
    /** native: the SRID of that column is already decided. */
    | "srid_known"
    /** Values could not be made into geometries (broken WKT / WKB / GeoJSON; PG has no way to skip parse failures). */
    | "invalid_value"
    /** code_join, geocode: the reference data table does not exist, is unreadable, or lacks columns. */
    | "reference_not_found"
    | "reference_invalid"
    /** _live cannot be rebuilt (other VIEWs and so on depend on _live). */
    | "has_dependents"
    | "permission_denied"
    | "timeout"
    | "busy"
    | "write_failed"
    /** In strict mode, the login connection of the user's own pg_role is not in roles of db.yaml (403). */
    | "role_not_configured"
    | "role_required"

/** Response of POST /tables/:uid/geometry. */
export interface TableGeometryResult {
    /** uid in tables_info of the base (the table itself if plain). */
    table_uid: string
    /** uid in tables_info of the `_live` of append (the uid is inherited when it is rebuilt). */
    live_uid: string | null
    column: string
    geom_type: string
    srid: number
    /** Number of rows, and rows whose geometry could not be built (empty or non-numeric coordinates). The name is chosen not to collide with rows of ResponseJson. */
    row_count: number
    null_geometry_rows: number
    /** geocode: rows per precision (the same as ImportSummary.geocode). */
    geocode?: ImportSummary["geocode"]
    /** code_join was joined with the simplified shapes of a region master (also written to properties.code_join_master of the table). */
    code_join_master?: ImportCodeJoinMaster
}
