import {
    DropDuckDBFiles, DuckDBIdent, DuckDBLiteral, DuckDBRows, DuckDBScalar, GetDuckDB, LoadDuckDBExtension, RegisterDuckDBFile,
} from "@_manager/duckdb"
import { Inflate, inflateSync, unzipSync } from "fflate"
import { type DbfFieldRename, DbfLdidEncoding, DbfRenameSql, TranscodeDbf } from "kazamap-shared/ingest/dbf"
import {
    GDAL_FORMATS, GdalReadArgs, InferImportType, IsGeometryType, SridOfGeometryType, StringGeometryExpr, XyGeometryExpr,
} from "kazamap-shared/ingest/duckdb_types"
import { DetectEncoding, ENCODING_DETECT_BYTES, IsUtf8, NormalizeEncoding, PreviewEncodings } from "kazamap-shared/ingest/encoding"
import { PREREAD_BBOX_POINTS, PrereadCsvDescribeSql, PrereadHeaderOnlyShapefile, PrereadShapefileDescribeSql } from "kazamap-shared/ingest/preread_facts"
import { type GeometryGuess, GuessGeometry } from "kazamap-shared/ingest/geometry_guess"
import { GridMacrosSql } from "kazamap-shared/ingest/duckdb_types"
import { ANTIMERIDIAN_MACROS_SQL } from "kazamap-shared/ingest/antimeridian"
import { GuessValueNormalize, NormalizeExpr, NormalizeMacrosSql, type ValueGuess } from "kazamap-shared/ingest/normalize"
import { type CompiledDateFormat, DATE_FORMAT_MACROS_SQL } from "kazamap-shared/ingest/date_format"
import { GridOf } from "kazamap-shared/plugin/registry"
import { ApplySqlTemplate } from "kazamap-shared/plugin/types"
import { ColumnLetter, CombineHeaderRows, GuessSheetLayout, HeaderRowParts, SheetLayoutRelationSql, UsesSheetLayout } from "kazamap-shared/ingest/sheet_layout"
import {
    AddressInMunicipality, CountSubdivisions, IsDegreeValues, LooksLikeAddress, SridCandidates, SRID_SAMPLE_POINTS, ScoreSridCandidates, SridCandidateKey,
    type SridCandidate, type SridHints, type SridRanking, type SridStats, SridStatsSql, ToSridStats,
} from "kazamap-shared/ingest/srid"
import {
    IsServerPreviewFormat, type ImportColumnNormalizer, type ImportColumnType, type ImportExcludeRow, type ImportLocatedMunicipality, type ImportReferenceInfo,
    type ImportServerInspection, type ImportTableFormat, TimeZoneSuffixOf,
} from "kazamap-shared/types/import"
import type { TableSample } from "kazamap-shared/types/tables"
import { CanonicalTransformSql, TransformError, TransformRelationSql } from "kazamap-shared/ingest/transform"
import {
    GeoJsonEntries, IsKmzPath, IsMacJunk, KmzEntries, PickGeoJsonEntry, PickKmzEntry, ReadZipDirectoryAt, ReadZipEntryAt, ReadZipEntryHeadAt, ShapefileParts, SniffZipFormat, TextEntries,
    type ZipEntry,
} from "kazamap-shared/ingest/zip"
import { FitBoundsOf, type LonLatBoxes, NarrowerBoxes, ShiftLonSql, SplitBBox } from "kazamap-shared/helpers/lonlat_box"

// Import preview: reads the files the user selected with the browser's DuckDB (manager/duckdb.ts).
// It reads the same way as the server (manager/ingest/read.ts and source.ts of the API) to show something close to the imported result:
// - CSV / TSV: read_csv. Anything that is not UTF-8 is converted with TextDecoder (same table as the server). The preview reads only the head.
// - xlsx: read_xlsx (sheet / range / header). A title row makes the default read 0 rows, so the header row and range are guessed.
// - Shapefile (zip): pick the .shp, rebuild the .dbf in UTF-8 and add a .cpg (TranscodeDbf of shared; same as the server).
//   Field names over 10 bytes become temporary names, so ST_Read is wrapped with DbfRenameSql to restore the original names (mapping in shapefileRenames).
// - KMZ: expand one KML inside and ST_Read it (same choice as the server).
// - FileGDB: the browser's GDAL has no OpenFileGDB, so the placed file (tus) is read by the server (ServerPreviewSource).
//   The head rows the server returns (GeoParquet) are read with read_parquet into the same temp table as other formats.
// - GDAL formats (GeoJSON, GPKG, etc.): ST_Read. The layer is chosen from the ST_Read_Meta list (passing a missing layer can crash).
// - Multi-row headers and skipped rows: read everything as strings including the header rows, then build the header and drop rows (sheet_layout.ts of shared; same SQL as the server).
// - Basic Map Information (Kiban Chizu Joho): read by the server like FileGDB (the WASM GDAL does not use .gfs). The preview covers only the first mesh of the chosen kind.
// - transform SQL: applied right after reading (same check and same construction as the server; transform.ts of shared; the check uses the json extension).
//   When only the head of a CSV was read, aggregation and sorting also apply to the head rows only.
// The head rows read (PREVIEW_ROW_LIMIT) go into a temp table per way of reading, and the grid, map and popup query it.
// The temp tables are created per input during preread (preload) and kept up to CACHE_LIMIT_BYTES (they are not re-read when the file changes).
// Files are not sent to the server (that happens when "Import" is pressed; only formats read by the server are placed when selected).
// For zips (Shapefile, KMZ) the central directory at the end is read and only the target entry is taken out with File.slice (the whole is not loaded in memory).

/** Only the first paragraph of a DuckDB error (details such as CSV inference are long) */
const firstParagraph = (e: unknown) => ((e as Error)?.message ?? String(e)).split(/\n\s*\n/)[0].trim()

/** Number of rows read by the preview (also the upper limit shown on the map) */
export const PREVIEW_ROW_LIMIT = 5000
/** Number of rows shown in the grid */
export const PREVIEW_GRID_ROWS = 100
/** Number of leading bytes read for CSV / TSV (not cut in the middle of a line) */
const TEXT_HEAD_BYTES = 8 * 1024 * 1024
/**
 * Maximum length of one read_csv line (a WKB geometry column exceeds the default 2MB; so do CSVs exported by kazamap). Only the first TEXT_HEAD_BYTES are read,
 * so one line cannot be longer than that (CP932 can grow 1.5 times when turned into UTF-8, so use 2 times). buffer_size is set the same (default is 16 times max_line_size).
 */
const CSV_MAX_LINE_BYTES = TEXT_HEAD_BYTES * 2
const CSV_LINE_OPTIONS = [`max_line_size = ${CSV_MAX_LINE_BYTES}`, `buffer_size = ${CSV_MAX_LINE_BYTES}`]
/** Range searched for the header row and data range of xlsx (rows and columns) */
const XLSX_PROBE_ROWS = 200
const XLSX_PROBE_RANGE = `A1:ZZ${XLSX_PROBE_ROWS}`
/** Number of rows read to guess the header row count of CSV / TSV */
const TEXT_PROBE_ROWS = 20
/** Selectable encodings (CSV / TSV / Shapefile) */
/** Encodings selectable in the preview (UTF-8 and those of region packs) */
export const PREVIEW_ENCODINGS = PreviewEncodings()
export { ENCODING_FORMATS, ENTRY_FORMATS, INPUT_DETECTED_ENCODING_FORMATS } from "./formats"
/**
 * Formats that can be previewed neither by the browser nor by the server (none for now; FileGDB and region pack readers are read by the server: IsServerPreviewFormat).
 * Formats that cannot be previewed cannot be imported from the screen (they can be imported with an API Plan).
 */
export const UNSUPPORTED_PREVIEW_FORMATS: ImportTableFormat[] = []

/** Number of head rows used for guessing */
const GUESS_ROWS = 200
/** Number of rows per statement when putting a table sample into a temp table */
const SAMPLE_INSERT_ROWS = 200
/** Upper limit of DuckDB memory for keeping the head rows read (a temp table per way of reading) (bytes; the oldest are dropped when exceeded) */
const CACHE_LIMIT_BYTES = 256 * 1024 * 1024

/** Key of a way of reading (empty items are not written, item order is fixed, encoding is normalized; the same way of reading gives the same key) */
const optionsKeyOf = (o: PreviewOptions): string => JSON.stringify(Object.keys(o).sort().flatMap(k => {
    const v = (o as unknown as Record<string, unknown>)[k]
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0)) { return [] }
    return [[k, k === "encoding" ? NormalizeEncoding(v as string) ?? v : v]]
}))
/** Number of other candidates drawn faintly on the map */
export const GHOST_CANDIDATES = 4
/** Number of candidates checked against the municipality of the address, and number of points per candidate (POST /imports/locate takes up to 2,000 points) */
const LOCATE_CANDIDATES = 5
const LOCATE_POINTS = 40

/** Looks up the municipality that contains a point (lon, lat) (POST /imports/locate; passed only when CanLocate) */
export type LocateMunicipalities = (points: [number, number][]) => Promise<(ImportLocatedMunicipality | null)[]>

/** Whether POST /imports/locate can be used: boundary reference data can be read, or there is none and the region master can look it up */
export const CanLocate = (reference: ImportReferenceInfo | undefined): boolean => !!reference && (reference.readable || !!reference.master)

/** Expression that turns points read with a candidate SRID into 4326 (x / y are the source coordinate columns; a candidate's swap exchanges the axes) */
const toWgs84Sql = (c: SridCandidate) => {
    const [x, y] = c.swap ? ["y", "x"] : ["x", "y"]
    return c.srid === 4326 ? `ST_Point(${x}, ${y})` : `ST_Transform(ST_Point(${x}, ${y}), 'EPSG:${Math.trunc(c.srid)}', 'EPSG:4326', always_xy := true)`
}

/** kz_row in the preview temp table is the row number in reading order (from 0; WASM runs on 1 thread, so the order is stable) */
const ROW_COLUMN = "kz_row"
/** Number of rows when trying a per-file SQL (tryRead) */
const PREVIEW_TRY_ROWS = 10

/**
 * server_failed: the server preview failed (serverReason has the API's reason) / upload_failed: could not be placed on the server /
 * invalid_transform: the transform SQL fails the check, or has errors such as column names
 */
export type PreviewErrorReason = "unsupported_format" | "no_shapefile" | "no_kml" | "no_geojson" | "no_text" | "no_gdb" | "read_failed" | "server_failed" | "upload_failed" | "invalid_transform"

export class PreviewError extends Error {
    readonly reason: PreviewErrorReason
    /** The API's reason for server_failed (ImportErrorReason), or the check's reason for invalid_transform (TransformErrorReason; null for errors such as column names) */
    readonly serverReason: string | null
    constructor(reason: PreviewErrorReason, message?: string, serverReason: string | null = null) {
        super(message ?? reason)
        this.reason = reason
        this.serverReason = serverReason
    }
}

/**
 * Reader for the server preview (made by useServerPreviewSource in import/upload.ts).
 * inspect: list of targets and layers inside a zip / rows: the head rows (GeoParquet bytes)
 */
export interface ServerPreviewSource {
    inspect: (format: ImportTableFormat, entry?: string | null) => Promise<ImportServerInspection>
    rows: (format: ImportTableFormat, entry?: string | null, layer?: string | null) => Promise<Uint8Array>
}

/** Way of reading (same meaning as the read part of the Plan) */
export interface PreviewOptions {
    format: ImportTableFormat
    /** CSV / TSV / Shapefile. null is automatic (CSV is detected; Shapefile uses .cpg, then the LDID of .dbf, then detection) */
    encoding: string | null
    sheet?: string
    range?: string
    /** Number of header rows of CSV / TSV / xlsx (undefined is automatic; 2 or more builds the header) */
    header_rows?: number
    /** Rows to skip (table formats) */
    exclude_rows?: ImportExcludeRow[]
    /** .shp inside a Shapefile zip, .kml inside a KMZ, .gdb inside a FileGDB zip */
    entry?: string
    /** Layer of GPKG, FileGDB, etc. */
    layer?: string
    /** transform SQL (applied right after reading) */
    transform?: string
}

export interface PreviewColumn {
    /** Source column name */
    name: string
    /** DuckDB type */
    duckType: string
    /** Type the server makes when none is specified (InferImportType) */
    inferred: ImportColumnType
    geometry: boolean
    /** SRID for a geometry column whose type has a CRS */
    srid: number | null
    /**
     * For a CSV / TSV column guessed as timestamptz: the time zone written at the end of the head rows' values ("+09:00", "Z", etc.; duplicates removed).
     * Type inference gives UTC-converted values, so the column is re-read as strings to collect them (shown as "auto" in the column settings).
     */
    timeZones?: string[]
}

/** What was learned by reading the file (choices of reading and guesses) */
export interface PreviewProbe {
    /** Encoding used for CSV / TSV / Shapefile (detected, or from .cpg) */
    encoding: string | null
    /** .shp inside a Shapefile zip, .kml inside a KMZ */
    entries: string[]
    entry: string | null
    /** Whether the Shapefile has a .prj */
    hasPrj: boolean | null
    /** Contents of the Shapefile's .prj (a hint for the SRID) */
    prjText: string | null
    /** Layers of a GDAL format (the user chooses only when there are 2 or more) */
    layers: { name: string, srid: number | null, featureCount: number | null, fileCount?: number }[]
    /** Sheet names of xlsx */
    sheets: string[]
    /** For xlsx whose header row is not row 1, has multiple rows, or has skipped rows: the guessed range, header rows (from 1), row count and skipped rows */
    suggestedRange: string | null
    suggestedHeaderRow: number | null
    suggestedHeaderRows: number | null
    suggestedExcludeRows: ImportExcludeRow[]
}

/**
 * What is known about one input of a list (each input is judged even in a bulk import; built from the preread result).
 * srid is the CRS of the type (same as what the server reads when importing; null when there is no .prj or it cannot be read), shape is the geometry type (used to decide the default for merging),
 * failed means it could not be read.
 */
export interface PreviewInputProbe {
    srid: number | null
    shape: "point" | "line" | "polygon" | null
    failed: boolean
    /** Extent of the centroids of the first PROBE_BBOX_ROWS rows (lon/lat). Only when the SRID is known (used to score SRID candidates of other files) */
    bbox: [number, number, number, number] | null
    /** Top candidate of preread scoring for an input whose SRID is unknown (set even when ambiguous; not set when X and Y must be swapped). Read as the recommendation when the row's SRID is empty. */
    recommended?: number | null
}

/** Number of rows used for the input's extent (PreviewInputProbe.bbox) */
export const PROBE_BBOX_ROWS = PREREAD_BBOX_POINTS

/**
 * Formats that use per-input CRS judgment in a list (PreviewInputProbe; per-row SRID and confirmation): Shapefile inside a zip. KMZ and GeoJSON zips have the CRS fixed to 4326 by the format,
 * and layers are known from ST_Read_Meta. The default way of splitting tables uses the judgment for all preread formats (PREREAD_FORMATS in preread.ts).
 */
export const PROBE_ENTRY_FORMATS: ImportTableFormat[] = ["shapefile"]

export interface PreviewResult {
    probe: PreviewProbe
    columns: PreviewColumn[]
    /** Number of rows read (if it is PREVIEW_ROW_LIMIT, the file has more) */
    rowCount: number
    truncated: boolean
    /** Only the head of a CSV / TSV was read */
    headOnly: boolean
    /** When the header is built from 2 or more rows: column name -> header parts (from the top). Makes the preview table a multi-level header. null otherwise. */
    headerParts: Map<string, string[]> | null
}

// ---------------------------------------------------------------- Encoding

export { DetectEncoding }

/** Cuts the first max bytes of the text at the last newline (the whole text if the file is shorter) */
const headBytes = async (file: File, max: number): Promise<{ bytes: Uint8Array, whole: boolean }> => {
    const whole = file.size <= max
    const bytes = new Uint8Array(await file.slice(0, max).arrayBuffer())
    if (whole) { return { bytes, whole } }
    const nl = bytes.lastIndexOf(0x0a)
    return { bytes: nl > 0 ? bytes.subarray(0, nl + 1) : bytes, whole }
}

// ------------------------------------------------------------------ zip

/** List of names inside a zip (not expanded) */
export const listZip = (data: Uint8Array): string[] => {
    const names: string[] = []
    unzipSync(data, { filter: f => { names.push(f.name); return false } })
    return names
}

/**
 * Guesses the format from the contents of a zip (shapefile if there is a .shp, filegdb if there is a .gdbtable). Reads only the central directory at the end (not the whole file).
 * null when it cannot be read (a broken zip shows an error when read as a Shapefile).
 */
export const SniffZip = async (file: File): Promise<ImportTableFormat | null> => {
    try {
        const readAt = async (position: number, length: number) => new Uint8Array(await file.slice(position, position + length).arrayBuffer())
        const entries = await ReadZipDirectoryAt(readAt, file.size)
        return SniffZipFormat(entries.flatMap(e => e.path ?? []))
    } catch (e) {
        console.warn("IMPORT_SNIFF_ZIP", e)
        return null
    }
}

const stemOf = (name: string) => name.replace(/\.[^./]*$/, "")
const extOf = (name: string) => /\.([^./]*)$/.exec(name)?.[1]?.toLowerCase() ?? ""

/** Sheet names of xlsx (<sheet name=...> in xl/workbook.xml; in workbook order) */
/** Sheet names of xlsx (xl/workbook.xml; reads only that file in the zip) */
const xlsxSheets = (xml: Uint8Array | null): string[] => {
    try {
        if (!xml) { return [] }
        const doc = new DOMParser().parseFromString(new TextDecoder().decode(xml), "application/xml")
        return Array.from(doc.getElementsByTagName("sheet")).map(s => s.getAttribute("name") ?? "").filter(Boolean)
    } catch (e) {
        console.warn("IMPORT_XLSX_SHEETS", e)
        return []
    }
}

// ---------------------------------------------------------------- Preparing CRS conversion

let sridWarm: Promise<void> | null = null

/**
 * Prepares the coordinate transformation (PROJ) for each SRID candidate (hundreds) in the background when the import screen opens. The first scoring needs 6-8 seconds for the setup alone,
 * and from the second time about 1.6 seconds (measured on dev). The result does not change (the same SridStatsSql is run on 1 point).
 * They run one by one, so preview queries can get in between (the DuckDB Worker processes them in arrival order). Scoring still works if this fails.
 */
export const WarmSridTransforms = (): Promise<void> => {
    sridWarm ??= (async () => {
        await LoadDuckDBExtension("spatial")
        const table = "kz_srid_warm"
        await DuckDBRows(`CREATE OR REPLACE TEMP TABLE ${table} AS SELECT 0.0::DOUBLE AS x, 0.0::DOUBLE AS y`)
        try {
            for (const c of SridCandidates()) { await DuckDBRows(SridStatsSql(table, c)).catch(() => undefined) }
        } finally {
            await DuckDBRows(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined)
        }
    })().catch(e => { console.warn("IMPORT_SRID_WARM", e) })
    return sridWarm
}

// ---------------------------------------------------------------- Macros (normalization, region pack grids; same SQL as the server)

let normalizeMacros: Promise<void> | null = null
let gridMacros: Promise<void> | null = null
let antimeridianMacros: Promise<void> | null = null

/** Normalization macros (there is one connection, so run only once; to show normalized values in the grid) */
const ensureNormalizeMacros = () => {
    normalizeMacros ??= (async () => { for (const sql of NormalizeMacrosSql()) { await DuckDBRows(sql) } })()
        .catch(e => { normalizeMacros = null; throw e })
    return normalizeMacros
}

/** Date format macros (use kz_half_width and kz_hyphen, so after the normalization macros) */
let dateFormatMacros: Promise<void> | null = null
const ensureDateFormatMacros = async () => {
    await ensureNormalizeMacros()
    dateFormatMacros ??= (async () => { for (const sql of DATE_FORMAT_MACROS_SQL) { await DuckDBRows(sql) } })()
        .catch(e => { dateFormatMacros = null; throw e })
    return dateFormatMacros
}

/** Grid macros (Standard Grid Square etc.; one connection, so run only once; use ST_MakeEnvelope of spatial, so after loading spatial) */
const ensureGridMacros = async () => {
    await LoadDuckDBExtension("spatial")
    gridMacros ??= (async () => { for (const sql of GridMacrosSql()) { await DuckDBRows(sql) } })()
        .catch(e => { gridMacros = null; throw e })
    return gridMacros
}

/** Macro that cuts at the antimeridian (same SQL as the import; after loading spatial) */
const ensureAntimeridianMacros = async () => {
    await LoadDuckDBExtension("spatial")
    antimeridianMacros ??= (async () => { for (const sql of ANTIMERIDIAN_MACROS_SQL) { await DuckDBRows(sql) } })()
        .catch(e => { antimeridianMacros = null; throw e })
    return antimeridianMacros
}

/** One row of DESCRIBE -> preview column */
const previewColumnOf = (d: { column_name: string, column_type: string }): PreviewColumn => ({
    name: d.column_name,
    duckType: d.column_type,
    inferred: InferImportType(d.column_type),
    geometry: IsGeometryType(d.column_type),
    srid: IsGeometryType(d.column_type) ? SridOfGeometryType(d.column_type) : null,
})

const EMPTY_PROBE = (): PreviewProbe => ({
    encoding: null, entries: [], entry: null, hasPrj: null, prjText: null, layers: [], sheets: [],
    suggestedRange: null, suggestedHeaderRow: null, suggestedHeaderRows: null, suggestedExcludeRows: [],
})

// ---------------------------------------------------------------- Reading

let sessionSeq = 0

/**
 * Preview of one file. Registers the file in DuckDB and re-reads with read() whenever the way of reading changes.
 * close() removes the file and temp tables when done.
 */
/** Preview stage: open the file (expand, convert encoding, list layers, ask the server) -> read the head rows -> inspect columns -> inspect the CRS */
export type PreviewStage = "opening" | "rows" | "inspecting" | "srid"
export interface PreviewStageState {
    stage: PreviewStage
    /** Time the stage was entered (Date.now()) */
    since: number
}

export class ImportPreview {
    private readonly prefix: string
    /** Preview temp table (per file; not to be mixed up with the close of the previous file) */
    private readonly table: string
    private registered: string[] = []
    /** Files rebuilt per way of reading (expanded Shapefile, converted encoding) */
    private prepared = new Map<string, string>()
    /** Mapping of temporary field names of the rebuilt .dbf (path of the .shp that prepareShapefile registered -> renames of TranscodeDbf) */
    private shapefileRenames = new Map<string, DbfFieldRename[]>()
    private result: PreviewResult | null = null
    /** Whether the format read is CSV or TSV (whether integer columns become text codes; fromText of GuessValueNormalize) */
    private fromText = false
    /** Size of the registered files in memory (bytes) */
    private sizes = new Map<string, number>()
    /** Temp table read by the table, map and guesses (the one for the way of reading currently shown: one of cache, or table for a table sample) */
    private shown: string
    /**
     * Head rows read per way of reading: key (optionsKeyOf; an automatic encoding or input is written with the value decided by reading) -> temp table.
     * Put in during preread (Preload) and not re-read when the file changes. When CACHE_LIMIT_BYTES is exceeded, unused old ones are dropped first.
     */
    private readonly cache = new Map<string, { table: string, result: PreviewResult, used: number }>()
    /** Key of the way of reading used -> key decided by reading (automatic encoding and input replaced by the decided values) */
    private readonly cacheAlias = new Map<string, string>()
    /** Fills an automatic encoding or input with the value decided by an earlier read (input -> encoding, automatic input) */
    private readonly autoEncoding = new Map<string, string>()
    private autoEntry: string | null = null
    private cacheSeq = 0
    private cacheClock = 0
    /** Number of the directory that holds the header-only Shapefile of preread */
    private prereadSeq = 0
    /** DuckDB has one connection, so re-reads, grid and map queries run one after another (no reading while a temp table is being rebuilt) */
    private queue: Promise<unknown> = Promise.resolve()

    private serial<T>(fn: () => Promise<T>): Promise<T> {
        this.pending++
        const run = () => fn().finally(() => {
            // Clear the stage when nothing is waiting
            if (--this.pending === 0) { this.setStage(null) }
        })
        const next = this.queue.then(run, run)
        this.queue = next.catch(() => undefined)
        return next
    }

    /**
     * Current stage (the screen shows "Opening file - 12 s"). DuckDB-WASM does not report progress inside a query
     * (there is one Worker that is busy during a query, and PROGRESS_UPDATE only gives 0% at start and end), so the stage and elapsed time are shown, not a ratio.
     */
    private pending = 0
    private stageValue: PreviewStageState | null = null
    private readonly stageListeners = new Set<(s: PreviewStageState | null) => void>()

    get stage() { return this.stageValue }

    subscribeStage(listener: (s: PreviewStageState | null) => void) {
        this.stageListeners.add(listener)
        return () => { this.stageListeners.delete(listener) }
    }

    private setStage(stage: PreviewStage | null) {
        if ((this.stageValue?.stage ?? null) === stage) { return }
        this.stageValue = stage ? { stage, since: Date.now() } : null
        this.stageListeners.forEach(l => l(this.stageValue))
    }

    readonly file: File
    /** Reader for formats read by the server (IsServerPreviewFormat). Without it that format cannot be previewed. */
    private readonly server: ServerPreviewSource | null
    /** Result of the server's inspect (per entry; the server is not asked again when the way of reading changes) */
    private readonly inspections = new Map<string, Promise<ImportServerInspection>>()

    constructor(file: File, server: ServerPreviewSource | null = null) {
        this.file = file
        this.server = server
        this.prefix = `import_${++sessionSeq}`
        this.table = `kz_preview_${sessionSeq}`
        this.shown = this.table
    }

    /** Reads a range of the file (the list and entries of a zip are read without loading the whole in memory) */
    private readonly readAt = async (position: number, length: number) =>
        new Uint8Array(await this.file.slice(position, position + length).arrayBuffer())
    private zipEntries: Promise<ZipEntry[]> | null = null

    /** List of a zip (reads only the central directory) */
    private entries() {
        this.zipEntries ??= ReadZipDirectoryAt(this.readAt, this.file.size)
        return this.zipEntries
    }

    /** Entries inside a zip that may be expanded (path is normalized to "/" separators, same as the server's entry; the list of targets and selection use this path) */
    private async fileEntries() {
        return (await this.entries()).flatMap(e => e.path === null ? [] : [{ ...e, path: e.path }])
    }

    /** Takes out only one file inside a zip */
    private entryBytes(entry: ZipEntry) {
        return ReadZipEntryAt(this.readAt, entry, data => inflateSync(data))
    }

    /** The head of one file inside a zip (up to the last newline; the whole of a large CSV is not expanded) */
    private async entryHead(entry: ZipEntry, max: number): Promise<{ bytes: Uint8Array, whole: boolean }> {
        const inflateHead = (data: Uint8Array) => {
            const chunks: Uint8Array[] = []
            const inflate = new Inflate(chunk => { chunks.push(chunk) })
            // The input was cut in the middle, so no end marker is added (only what could be read comes out)
            inflate.push(data, false)
            const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0))
            let p = 0
            for (const c of chunks) { out.set(c, p); p += c.length }
            return out
        }
        const { bytes, whole } = await ReadZipEntryHeadAt(this.readAt, entry, inflateHead, max)
        if (whole) { return { bytes, whole } }
        const nl = bytes.lastIndexOf(0x0a)
        return { bytes: nl > 0 ? bytes.subarray(0, nl + 1) : bytes, whole }
    }

    /** One file inside a zip (by name; null if missing) */
    private async entryBytesOf(name: string) {
        const entry = (await this.entries()).find(e => e.name === name)
        return entry ? this.entryBytes(entry) : null
    }

    private async register(name: string, data: Uint8Array | File) {
        const path = `${this.prefix}/${name}`
        // A File is registered without reading its contents (no memory use), so it is not counted. Bytes move to the Worker when registered, so count them first.
        const size = data instanceof File ? 0 : data.length
        await RegisterDuckDBFile(path, data)
        this.registered.push(path)
        this.sizes.set(path, size)
        return path
    }

    /** CSV / TSV: registers the head (converted to UTF-8 when needed) */
    private async prepareText(options: PreviewOptions, probe: PreviewProbe): Promise<{ path: string, headOnly: boolean }> {
        // CSV inside a zip (e-Stat statistics are a .txt in a zip; same choice as the server's extractTextFromZip; the first one if it cannot be decided)
        let inZip: (ZipEntry & { path: string }) | null = null
        if (extOf(this.file.name) === "zip") {
            const entries = await this.fileEntries()
            probe.entries = TextEntries(entries.map(e => e.path))
            const target = options.entry && entries.some(e => e.path === options.entry) ? options.entry : probe.entries[0]
            inZip = entries.find(e => e.path === target) ?? null
            if (!inZip) { throw new PreviewError("no_text") }
            probe.entry = inZip.path
        }
        const { bytes, whole } = inZip ? await this.entryHead(inZip, TEXT_HEAD_BYTES) : await headBytes(this.file, TEXT_HEAD_BYTES)
        const detected = DetectEncoding(bytes.subarray(0, ENCODING_DETECT_BYTES))
        const encoding = NormalizeEncoding(options.encoding) ?? detected
        probe.encoding = encoding
        const key = `text:${inZip?.path ?? ""}:${encoding}`
        let path = this.prepared.get(key)
        if (!path) {
            const data = IsUtf8(encoding) ? bytes : new TextEncoder().encode(new TextDecoder(encoding).decode(bytes))
            path = await this.register(`${this.prepared.size}.${options.format === "tsv" ? "tsv" : "csv"}`, data)
            this.prepared.set(key, path)
        }
        return { path, headOnly: !whole }
    }

    /** Shapefile (zip): decides the .shp, expands the component files and makes the .dbf UTF-8 (same as the server's prepareShapefile) */
    private async prepareShapefile(options: PreviewOptions, probe: PreviewProbe): Promise<string> {
        const entries = await this.fileEntries()
        // macOS companion files (__MACOSX/, ._x.shp) are not .shp (same as ClassifyZipInputs of preread)
        const shps = entries.map(e => e.path).filter(n => extOf(n) === "shp" && !IsMacJunk(n))
        probe.entries = shps
        const shp = options.entry && shps.includes(options.entry) ? options.entry : shps[0]
        if (!shp) { throw new PreviewError("no_shapefile") }
        probe.entry = shp
        // Take out only the component files (.shp / .dbf / .prj ... with the same name); the whole zip is not read
        const wanted = new Set(ShapefileParts(entries.map(e => e.path), shp))
        const parts: Record<string, Uint8Array> = Object.fromEntries(await Promise.all(entries
            .filter(e => wanted.has(e.path))
            .map(async e => [e.path, await this.entryBytes(e)] as const)))
        const part = (ext: string) => Object.keys(parts).find(n => extOf(n) === ext) ?? null
        probe.hasPrj = !!part("prj")
        probe.prjText = part("prj") ? new TextDecoder("latin1").decode(parts[part("prj")!]).slice(0, 4096) : null
        const cpg = part("cpg")
        const dbf = part("dbf")
        // Encoding: specified, then .cpg, then the LDID of .dbf, then detection (same order as the server; for a single-input file, the detected value goes into the Plan)
        const declared = NormalizeEncoding(options.encoding)
            ?? (cpg ? NormalizeEncoding(new TextDecoder("latin1").decode(parts[cpg])) : null)
            ?? (dbf ? DbfLdidEncoding(parts[dbf]) : null)
            ?? (dbf ? DetectEncoding(parts[dbf].subarray(Math.min(parts[dbf].length, 32))) : null)
            ?? "utf-8"
        probe.encoding = declared
        const key = `shp:${shp}:${declared}`
        const cached = this.prepared.get(key)
        if (cached) { return cached }
        const dir = `shp${this.prepared.size}`
        const base = stemOf(shp).split("/").pop()!
        let shpPath = ""
        let renames: DbfFieldRename[] = []
        for (const [name, bytes] of Object.entries(parts)) {
            const ext = extOf(name)
            if (ext === "cpg") { continue }
            const transcoded = ext === "dbf" && !IsUtf8(declared) ? TranscodeDbf(bytes, declared) : null
            if (transcoded) { renames = transcoded.renames }
            const path = await this.register(`${dir}/${base}.${ext}`, transcoded?.data ?? bytes)
            if (ext === "shp") { shpPath = path }
        }
        await this.register(`${dir}/${base}.cpg`, new TextEncoder().encode("UTF-8"))
        this.prepared.set(key, shpPath)
        this.shapefileRenames.set(shpPath, renames)
        return shpPath
    }

    /** KMZ: expands one KML inside and registers it (same choice as the server's prepareKmz; the first if it cannot be decided; for a zip without KML but with a .kmz, inside that .kmz) */
    private async prepareKmz(options: PreviewOptions, probe: PreviewProbe): Promise<string> {
        const entries = await this.fileEntries()
        const names = entries.map(e => e.path)
        probe.entries = KmzEntries(names)
        const kml = PickKmzEntry(names, options.entry) ?? probe.entries[0]
        if (!kml) { throw new PreviewError("no_kml") }
        probe.entry = kml
        const key = `kmz:${kml}`
        const cached = this.prepared.get(key)
        if (cached) { return cached }
        let bytes = await this.entryBytes(entries.find(e => e.path === kml)!)
        if (IsKmzPath(kml)) {
            // A .kmz inside a zip (e-Stat boundary KML): expand just one level; the KML inside is chosen the way it is when nothing is specified (same as the server's prepareKmz)
            const outer = bytes
            const readAt = async (position: number, length: number) => outer.subarray(position, position + length)
            const inner = (await ReadZipDirectoryAt(readAt, outer.length)).filter(e => e.path !== null && !IsKmzPath(e.path))
            const innerKml = PickKmzEntry(inner.map(e => e.path!))
            const target = inner.find(e => e.path === innerKml)
            if (!target) { throw new PreviewError("no_kml") }
            bytes = await ReadZipEntryAt(readAt, target, data => inflateSync(data))
        }
        const path = await this.register(`kmz${this.prepared.size}.kml`, bytes)
        this.prepared.set(key, path)
        return path
    }

    /**
     * GeoJSON zip (field polygons, etc.): expands one GeoJSON inside and registers it (same choice as the server's prepareGeoJsonZip;
     * the first if it cannot be decided)
     */
    private async prepareGeoJsonZip(options: PreviewOptions, probe: PreviewProbe): Promise<string> {
        const entries = await this.fileEntries()
        const names = entries.map(e => e.path)
        probe.entries = GeoJsonEntries(names)
        const json = PickGeoJsonEntry(names, options.entry) ?? probe.entries[0]
        if (!json) { throw new PreviewError("no_geojson") }
        probe.entry = json
        const key = `geojson:${json}`
        const cached = this.prepared.get(key)
        if (cached) { return cached }
        const path = await this.register(`geojson${this.prepared.size}.geojson`, await this.entryBytes(entries.find(e => e.path === json)!))
        this.prepared.set(key, path)
        return path
    }

    /** List of layers of a GDAL format (ST_Read_Meta) */
    private async gdalLayers(path: string): Promise<PreviewProbe["layers"]> {
        // Nested lists (geometry_fields) are taken out on the SQL side (a list inside a DuckDBRows row is an Arrow Vector and cannot be read with [0])
        const rows = await DuckDBRows<{ name: string, feature_count: number | null, auth_name: string | null, auth_code: string | null }>(`
            SELECT l.name AS name, l.feature_count AS feature_count, l.geometry_fields[1].crs.auth_name AS auth_name, l.geometry_fields[1].crs.auth_code AS auth_code
            FROM (SELECT unnest(layers) AS l FROM ST_Read_Meta(${DuckDBLiteral(path)}))`)
        return rows.map(r => {
            const code = r.auth_name === "EPSG" ? Number(r.auth_code) : NaN
            return { name: String(r.name), srid: Number.isInteger(code) && code > 0 ? code : null, featureCount: r.feature_count ?? null }
        })
    }

    /**
     * Preread: opens a header-only Shapefile (.shp and .shx as 0-row headers, .dbf with only the field definitions, .prj as is)
     * and reads the CRS of the geometry type and the column types (same GDAL and same reading as the current preview, so the SRID judgment equals that of the fully expanded file).
     * encoding is the encoding of the .dbf field names (rebuilt if not UTF-8). null if it cannot be opened.
     */
    shapefileSchema(shpHeader: Uint8Array, dbfHeader: Uint8Array | null, prj: string | null, encoding: string): Promise<{ srid: number | null, columns: PreviewColumn[] } | null> {
        return this.serial(async () => {
            const before = this.registered.length
            try {
                await LoadDuckDBExtension("spatial")
                const dir = `pre${++this.prereadSeq}`
                // The files and SQL are built by shared (same as the API server's preread). Registering moves the buffer to the DuckDB Worker
                // (the original array becomes unusable), but each file has its own array, so registering in order is fine.
                const { files, renames } = PrereadHeaderOnlyShapefile(shpHeader, dbfHeader, prj, encoding)
                let shp = ""
                for (const f of files) {
                    const path = await this.register(`${dir}/x.${f.ext}`, f.data)
                    if (f.ext === "shp") { shp = path }
                }
                const described = await DuckDBRows<{ column_name: string, column_type: string }>(PrereadShapefileDescribeSql(DuckDBLiteral(shp), renames))
                const columns = described.map(previewColumnOf)
                return { srid: columns.find(c => c.geometry)?.srid ?? null, columns }
            } catch (e) {
                console.warn("IMPORT_PREREAD_SHAPEFILE", e)
                return null
            } finally {
                const added = this.registered.splice(before)
                added.forEach(p => this.sizes.delete(p))
                await DropDuckDBFiles(added)
            }
        })
    }

    /**
     * Preread: runs DESCRIBE with DuckDB read_csv on the head of a CSV / TSV (made UTF-8) to read column types (same reading as the current preview;
     * use the same inference as import so that integer columns do not show as DOUBLE). null if it cannot be read.
     */
    csvColumns(text: Uint8Array, format: ImportTableFormat): Promise<PreviewColumn[] | null> {
        return this.serial(async () => {
            const before = this.registered.length
            try {
                const path = await this.register(`pre${++this.prereadSeq}.${format === "tsv" ? "tsv" : "csv"}`, text)
                const described = await DuckDBRows<{ column_name: string, column_type: string }>(PrereadCsvDescribeSql(DuckDBLiteral(path), format, CSV_LINE_OPTIONS))
                return described.map(previewColumnOf)
            } catch (e) {
                console.warn("IMPORT_PREREAD_CSV", e)
                return null
            } finally {
                const added = this.registered.splice(before)
                added.forEach(p => this.sizes.delete(p))
                await DropDuckDBFiles(added)
            }
        })
    }

    /** Preread: puts points (source coordinates) into a temp table and passes it to fn (cleans up too) */
    private async withPoints<T>(points: { x: number, y: number }[], fn: (table: string) => Promise<T>): Promise<T> {
        await LoadDuckDBExtension("spatial")
        const table = `${this.table}_prepts`
        const rows = points.filter(p => Number.isFinite(p.x) && Number.isFinite(p.y))
        await DuckDBRows(`CREATE OR REPLACE TEMP TABLE ${table} (x DOUBLE, y DOUBLE)`)
        try {
            for (let i = 0; i < rows.length; i += SAMPLE_INSERT_ROWS) {
                await DuckDBRows(`INSERT INTO ${table} VALUES ${rows.slice(i, i + SAMPLE_INSERT_ROWS).map(p => `(${p.x}, ${p.y})`).join(", ")}`)
            }
            return await fn(table)
        } finally {
            await DuckDBRows(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined)
        }
    }

    /**
     * Preread: extent of the head points (PROBE_BBOX_ROWS points) in 4326 (nearby for scoring the SRID of other files; same use as bbox of the old probeEntry).
     * null when they cannot be converted or there are no points.
     */
    pointsBBox(points: { x: number, y: number }[], srid: number): Promise<[number, number, number, number] | null> {
        // The extent is the narrower arc of longitude (the narrower of min/max of the source longitude and the shifted longitude) as one box (east gets +360 when crossing; FitBoundsOf)
        return this.serial(() => this.withPoints(points.slice(0, PROBE_BBOX_ROWS), async table => {
            const p = "ST_Point(x, y)"
            const g = srid === 4326 ? p : `ST_Transform(${p}, 'EPSG:${Math.trunc(srid)}', 'EPSG:4326', always_xy := true)`
            const [r] = await DuckDBRows<{ w: number | null, s: number | null, e: number | null, n: number | null, sw: number | null, se: number | null }>(`
                SELECT min(x) AS w, min(y) AS s, max(x) AS e, max(y) AS n, min(${ShiftLonSql("x")}) AS sw, max(${ShiftLonSql("x")}) AS se
                FROM (SELECT ST_X(g) AS x, ST_Y(g) AS y FROM (SELECT TRY(${g}) AS g FROM ${table}) WHERE g IS NOT NULL)
                WHERE isfinite(x) AND isfinite(y)`)
            const b = [r?.w, r?.s, r?.e, r?.n].map(Number)
            if (!r || !b.every(Number.isFinite) || Math.abs(b[1]) > 90 || Math.abs(b[3]) > 90) { return null }
            return FitBoundsOf(NarrowerBoxes(b, [Number(r.sw), b[1], Number(r.se), b[3]]))
        }).catch(e => { console.warn("IMPORT_PREREAD_BBOX", e); return null }))
    }

    /** Preread: scores SRID candidates with the head points (up to SRID_SAMPLE_POINTS; same scoring as sridCandidates; no check against the address municipality) */
    scoreSridPoints(points: { x: number, y: number }[], context: Omit<SridCandidatesContext, "addressColumn" | "locate">): Promise<SridRanking | null> {
        return this.serial(() => this.withPoints(points.slice(0, SRID_SAMPLE_POINTS), async table => {
            const sample = await DuckDBRows<{ x: number, y: number }>(`SELECT x, y FROM ${table}`)
            if (!sample.length) { return null }
            return ScoreSridCandidates(await this.sridStatsOf(table), { degreeValues: IsDegreeValues(sample), ...context, nearby: nearbyBoxes(context.nearby) })
        }).catch(e => { console.warn("IMPORT_PREREAD_SRID", e); return null }))
    }

    /** Aggregate per candidate (temp table of points: x and y columns) */
    private async sridStatsOf(points: string): Promise<Map<string, SridStats>> {
        const stats = new Map<string, SridStats>()
        for (const c of SridCandidates()) {
            stats.set(SridCandidateKey(c), ToSridStats((await DuckDBRows(SridStatsSql(points, c)))[0]))
        }
        return stats
    }

    /** Reads the file with way of reading options and puts the head rows into a temp table */
    read(options: PreviewOptions): Promise<PreviewResult> {
        return this.serial(() => this.readNow(options))
    }

    /**
     * Format read by the server (FileGDB): asks the server for the target (.gdb) and layer and registers the head rows (GeoParquet).
     * When the target cannot be decided (2 or more .gdb), the first is read (same as the .shp of a Shapefile; the Plan gets the decided entry).
     */
    private async prepareServer(server: ServerPreviewSource, options: PreviewOptions, probe: PreviewProbe): Promise<string> {
        const inspect = (entry: string | null) => {
            const key = entry ?? ""
            const cached = this.inspections.get(key) ?? server.inspect(options.format, entry)
            this.inspections.set(key, cached)
            cached.catch(() => this.inspections.delete(key))
            return cached
        }
        let inspection = await inspect(options.entry ?? null)
        if (inspection.entry === null && inspection.entries[0]) { inspection = await inspect(inspection.entries[0]) }
        if (inspection.entry === null) { throw new PreviewError("no_gdb") }
        probe.entries = inspection.entries
        probe.entry = inspection.entry
        probe.layers = inspection.layers.map(l => ({ name: l.name, srid: l.srid, featureCount: l.feature_count, fileCount: l.file_count }))
        const layer = options.layer && probe.layers.some(l => l.name === options.layer) ? options.layer : null
        const key = `server:${inspection.entry}:${layer ?? ""}`
        const cached = this.prepared.get(key)
        if (cached) { return cached }
        const path = await this.register(`server${this.prepared.size}.parquet`, await server.rows(options.format, inspection.entry, layer))
        this.prepared.set(key, path)
        return path
    }

    private async readNow(options: PreviewOptions): Promise<PreviewResult> {
        this.fromText = ["csv", "tsv"].includes(options.format)
        const read = await this.cachedRead(options, true)
        this.shown = read.table
        this.result = read.result
        await this.trimCache()
        return this.result
    }

    /**
     * Preread: reads and keeps the head rows with way of reading options (not re-read when the file changes or for the whole-table grid and map).
     * When over the limit (CACHE_LIMIT_BYTES), it does not read and returns full (earlier entries are not dropped). If it cannot read, failed (it is read as before when opened).
     */
    preload(options: PreviewOptions): Promise<"loaded" | "failed" | "full"> {
        return this.serial(async () => {
            if (await this.cacheBytes() >= CACHE_LIMIT_BYTES) { return "full" }
            try {
                await this.cachedRead(options, false)
                return "loaded"
            } catch (e) {
                console.warn("IMPORT_PRELOAD", options.entry ?? options.layer ?? this.file.name, e)
                return "failed"
            }
        })
    }

    /** Key with the automatic encoding and input filled with values decided by an earlier read */
    private resolvedKeyOf(options: PreviewOptions) {
        const entry = options.entry || this.autoEntry || undefined
        return optionsKeyOf({ ...options, entry, encoding: options.encoding || this.autoEncoding.get(entry ?? "") || null })
    }

    /**
     * Temp table of the head rows for way of reading options (the existing one, or read and keep). When stage is false (background reads),
     * the things expanded for reading (Shapefile component files, encoding conversion) are cleaned up (the rows are in the temp table; this avoids filling memory with a zip of many inputs).
     */
    private async cachedRead(options: PreviewOptions, stage: boolean): Promise<{ table: string, result: PreviewResult }> {
        const asked = optionsKeyOf(options)
        const hit = this.cache.get(this.cacheAlias.get(asked) ?? this.resolvedKeyOf(options))
        if (hit) {
            hit.used = ++this.cacheClock
            return hit
        }
        const table = `${this.table}_c${++this.cacheSeq}`
        const keys = new Set(this.prepared.keys())
        const before = this.registered.length
        let result: PreviewResult
        try {
            result = await this.readInto(options, table, stage)
        } catch (e) {
            await DuckDBRows(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined)
            throw e
        } finally {
            if (!stage) { await this.dropAdded(before, keys) }
        }
        const { entry, encoding } = result.probe
        if (!options.entry && entry) { this.autoEntry = entry }
        if (!options.encoding && encoding) { this.autoEncoding.set(options.entry || entry || "", encoding) }
        const key = this.resolvedKeyOf({ ...options, entry: options.entry || entry || undefined, encoding: options.encoding || encoding })
        const old = this.cache.get(key)
        if (old && old.table !== this.shown) { await DuckDBRows(`DROP TABLE IF EXISTS ${old.table}`).catch(() => undefined) }
        const read = { table, result, used: ++this.cacheClock }
        this.cache.set(key, read)
        this.cacheAlias.set(asked, key)
        return read
    }

    /** Cleans up the expanded ones (bytes) among the registrations added for reading (a File registered as is uses no memory, so it stays) */
    private async dropAdded(before: number, keys: Set<string>) {
        const added = new Set(this.registered.slice(before).filter(p => (this.sizes.get(p) ?? 0) > 0))
        if (!added.size) { return }
        this.registered = this.registered.filter(p => !added.has(p))
        for (const [k, p] of [...this.prepared]) { if (!keys.has(k) && added.has(p)) { this.prepared.delete(k) } }
        added.forEach(p => this.shapefileRenames.delete(p))
        added.forEach(p => this.sizes.delete(p))
        await DropDuckDBFiles([...added])
    }

    /** Memory DuckDB is using now (bytes) */
    private async cacheBytes(): Promise<number> {
        const [r] = await DuckDBRows<{ n: number | bigint | null }>("SELECT sum(memory_usage_bytes) AS n FROM duckdb_memory()")
        return Number(r?.n ?? 0)
    }

    /** When over the limit, drops unused old ones other than the one shown and keep */
    private async trimCache(keep: string[] = []) {
        while (await this.cacheBytes() > CACHE_LIMIT_BYTES) {
            const victim = [...this.cache].filter(([, c]) => c.table !== this.shown && !keep.includes(c.table)).sort(([, a], [, b]) => a.used - b.used)[0]
            if (!victim) { return }
            this.cache.delete(victim[0])
            for (const [a, k] of [...this.cacheAlias]) { if (k === victim[0]) { this.cacheAlias.delete(a) } }
            await DuckDBRows(`DROP TABLE IF EXISTS ${victim[1].table}`).catch(() => undefined)
        }
    }

    /** Reads the head rows with way of reading options into temp table table (stage: whether to show the stage on screen; not shown for other inputs read in the background) */
    private async readInto(options: PreviewOptions, table: string, stage: boolean): Promise<PreviewResult> {
        if (UNSUPPORTED_PREVIEW_FORMATS.includes(options.format)) { throw new PreviewError("unsupported_format", options.format) }
        if (IsServerPreviewFormat(options.format) && !this.server) { throw new PreviewError("unsupported_format", options.format) }
        if (stage) { this.setStage("opening") }
        await GetDuckDB()
        const probe = EMPTY_PROBE()
        let relation: string
        let headOnly = false
        let headerParts: PreviewResult["headerParts"] = null
        /** Read text of CSV / TSV (to re-read the time zone of timestamptz columns) */
        let csvText: string | null = null
        // Reading that builds the header or drops rows (same as the server's read.ts): read everything as strings with header = false, including the header rows
        const layout = UsesSheetLayout(options.header_rows, options.exclude_rows) ? { headerRows: options.header_rows ?? 1 } : null
        const header = layout ? false : options.header_rows === undefined ? null : options.header_rows > 0
        try {
            if (["csv", "tsv"].includes(options.format)) {
                const text = await this.prepareText(options, probe)
                csvText = text.path
                headOnly = text.headOnly
                const opts = [
                    ...(header === null ? [] : [`header = ${header}`]),
                    ...(options.format === "tsv" ? ["delim = '\\t'"] : []),
                    ...(layout ? ["all_varchar = true", "null_padding = true"] : []),
                ]
                relation = `read_csv(${[DuckDBLiteral(text.path), ...opts, ...CSV_LINE_OPTIONS].join(", ")})`
                probe.suggestedHeaderRows = await this.suggestTextHeaderRows(text.path, options.format)
            } else if (options.format === "xlsx") {
                await LoadDuckDBExtension("excel")
                // Register the File as is (read_xlsx reads only the range it needs; the whole is not loaded in memory)
                const path = this.prepared.get("xlsx") ?? await this.register("book.xlsx", this.file)
                this.prepared.set("xlsx", path)
                probe.sheets = xlsxSheets(await this.entryBytesOf("xl/workbook.xml"))
                const sheet = options.sheet ? [`sheet = ${DuckDBLiteral(options.sheet)}`] : []
                Object.assign(probe, await this.suggestXlsxRange(path, sheet))
                const opts = [
                    ...sheet,
                    ...(options.range ? [`range = ${DuckDBLiteral(options.range)}`] : []),
                    ...(header === null ? [] : [`header = ${header}`]),
                    // When the header is not built, read columns of empty cells as strings (same as the server's read.ts; if the first data row is empty the column becomes DOUBLE and later strings fail)
                    ...(layout ? ["all_varchar = true", ...(options.range?.includes(":") ? ["stop_at_empty = false"] : [])] : ["empty_as_varchar = true"]),
                ]
                relation = `read_xlsx(${[DuckDBLiteral(path), ...opts].join(", ")})`
            } else if (options.format === "json") {
                const path = this.prepared.get("json") ?? await this.register("data.json", this.file)
                this.prepared.set("json", path)
                relation = `read_json_auto(${DuckDBLiteral(path)})`
            } else if (IsServerPreviewFormat(options.format) && this.server) {
                // Geometry stays GEOMETRY('EPSG:xxxx') (crs of GeoParquet). spatial is needed to read it.
                await LoadDuckDBExtension("spatial")
                await LoadDuckDBExtension("parquet")
                relation = `read_parquet(${DuckDBLiteral(await this.prepareServer(this.server, options, probe))})`
            } else if (["parquet", "geoparquet"].includes(options.format)) {
                await LoadDuckDBExtension("spatial")
                await LoadDuckDBExtension("parquet")
                const path = this.prepared.get("parquet") ?? await this.register("data.parquet", this.file)
                this.prepared.set("parquet", path)
                relation = `read_parquet(${DuckDBLiteral(path)})`
            } else if (GDAL_FORMATS.includes(options.format)) {
                await LoadDuckDBExtension("spatial")
                let path: string
                if (options.format === "shapefile") {
                    path = await this.prepareShapefile(options, probe)
                } else if (options.format === "kmz") {
                    path = await this.prepareKmz(options, probe)
                } else if (options.format === "geojson" && extOf(this.file.name) === "zip") {
                    path = await this.prepareGeoJsonZip(options, probe)
                } else {
                    // GDAL decides the format by extension for some formats, so keep the original extension. Register the File as is and GDAL reads only the range it needs
                    // (confirmed that the layer list and head rows of a 200,000-row GPKG, GeoJSON or FlatGeobuf file can be read).
                    path = this.prepared.get("gdal") ?? await this.register(`source.${extOf(this.file.name) || "dat"}`, this.file)
                    this.prepared.set("gdal", path)
                }
                probe.layers = await this.gdalLayers(path)
                const layer = options.layer && probe.layers.some(l => l.name === options.layer) ? options.layer : null
                // Drivers are only those of the format (same as the server; GDAL_FORMAT_DRIVERS)
                const drivers = GdalReadArgs(options.format)
                const read = layer
                    ? `ST_Read(${DuckDBLiteral(path)}, ${drivers}, layer = ${DuckDBLiteral(layer)})`
                    : `ST_Read(${DuckDBLiteral(path)}, ${drivers})`
                // Shapefile: restore the field names that became temporary names when the .dbf was rebuilt (same as the server's read.ts)
                relation = options.format === "shapefile" ? DbfRenameSql(read, this.shapefileRenames.get(path) ?? []) : read
            } else {
                throw new PreviewError("unsupported_format", options.format)
            }

            if (layout && ["csv", "tsv", "xlsx"].includes(options.format)) {
                const positional = (await DuckDBRows<{ column_name: string }>(`DESCRIBE SELECT * FROM ${relation}`)).map(d => d.column_name)
                const n = layout.headerRows
                const headerRows = n > 0
                    ? (await DuckDBRows(`SELECT * FROM ${relation} LIMIT ${n}`)).map(r => positional.map(c => r[c] === null || r[c] === undefined ? null : String(r[c])))
                    : []
                const names = CombineHeaderRows(headerRows, positional.length)
                relation = SheetLayoutRelationSql(relation, positional, names, n, options.exclude_rows ?? [])
                // Not shown when SQL transforms them, because the columns change
                if (n > 1 && !options.transform) {
                    const parts = HeaderRowParts(headerRows, positional.length)
                    headerParts = new Map(names.map((name, j) => [name, parts[j]]))
                }
            }
            if (options.transform) {
                // The check uses the json extension (json_serialize_sql); spatial functions in transform use spatial
                await LoadDuckDBExtension("json")
                await LoadDuckDBExtension("spatial")
                // A failure to read the file is separate from a transform error (stays read_failed)
                await DuckDBRows(`DESCRIBE SELECT * FROM ${relation}`)
                try {
                    relation = TransformRelationSql(relation, await CanonicalTransformSql(options.transform, DuckDBScalar))
                    await DuckDBRows(`DESCRIBE SELECT * FROM ${relation}`)
                } catch (e) {
                    // Errors in column or function names (Binder / Catalog) are also returned as SQL problems (same as the server)
                    throw e instanceof TransformError
                        ? new PreviewError("invalid_transform", e.detail, e.reason)
                        : new PreviewError("invalid_transform", firstParagraph(e))
                }
            }
            if (stage) { this.setStage("rows") }
            const described = await DuckDBRows<{ column_name: string, column_type: string }>(`DESCRIBE SELECT * FROM ${relation}`)
            await DuckDBRows(`CREATE OR REPLACE TEMP TABLE ${table} AS
                SELECT row_number() OVER () - 1 AS ${ROW_COLUMN}, * FROM (SELECT * FROM ${relation} LIMIT ${PREVIEW_ROW_LIMIT})`)
            const [{ n }] = await DuckDBRows<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)
            const columns = described.map(previewColumnOf)
            if (csvText && !layout && !options.transform) { await this.collectTimeZones(csvText, header, options.format, columns) }
            return { probe, columns, rowCount: n, truncated: n >= PREVIEW_ROW_LIMIT, headOnly, headerParts }
        } catch (e) {
            if (e instanceof PreviewError) { throw e }
            throw new PreviewError("read_failed", firstParagraph(e))
        }
    }

    /** Re-reads, as strings, the trailing time zone of the values of CSV / TSV columns guessed as timestamptz (PreviewColumn.timeZones) and puts them in */
    private async collectTimeZones(path: string, header: boolean | null, format: ImportTableFormat, columns: PreviewColumn[]) {
        const targets = columns.filter(c => c.duckType === "TIMESTAMP WITH TIME ZONE")
        if (!targets.length) { return }
        const opts = [...(header === null ? [] : [`header = ${header}`]), ...(format === "tsv" ? ["delim = '\\t'"] : []), "all_varchar = true"]
        const rows = await DuckDBRows(`SELECT ${targets.map((c, i) => `${DuckDBIdent(c.name)} AS c${i}`).join(", ")}
            FROM read_csv(${[DuckDBLiteral(path), ...opts, ...CSV_LINE_OPTIONS].join(", ")}) LIMIT ${PREVIEW_ROW_LIMIT}`)
        targets.forEach((c, i) => {
            c.timeZones = [...new Set(rows.map(r => r[`c${i}`]).filter((v): v is string => typeof v === "string").map(TimeZoneSuffixOf).filter((z): z is string => z !== null))]
        })
    }

    /**
     * Guess of the header row count of CSV / TSV (e-Stat statistics tables: row 1 is the symbol and row 2 the item name). Uses the same GuessSheetLayout as xlsx
     * and returns only when the header spans 2 or more rows from row 1. To avoid mistaking the first data row for a continuation of the header, it requires the first cell of the header's 2nd row to be empty
     * and the first cell of the row after the header to have a value (data rows of a CSV usually have the first column filled). The range and skipped rows are not guessed.
     */
    private async suggestTextHeaderRows(path: string, format: string): Promise<number | null> {
        try {
            const opts = ["header = false", "all_varchar = true", "null_padding = true", ...(format === "tsv" ? ["delim = '\\t'"] : [])]
            const head = await DuckDBRows(`SELECT * FROM read_csv(${[DuckDBLiteral(path), ...opts, ...CSV_LINE_OPTIONS].join(", ")}) LIMIT ${TEXT_PROBE_ROWS}`)
            const rows = head.map(r => Object.values(r).map(v => v === null || v === undefined ? null : String(v)))
            const guess = GuessSheetLayout(rows)
            if (!guess || guess.headerRow !== 1 || guess.headerRows < 2) { return null }
            const blank = (v: string | null | undefined) => v === null || v === undefined || v.trim() === ""
            return blank(rows[1]?.[0]) && !blank(rows[guess.headerRows]?.[0]) ? guess.headerRows : null
        } catch (e) {
            console.warn("IMPORT_TEXT_HEADER_ROWS", e)
            return null
        }
    }

    /**
     * Guess of the header and range of xlsx: from the first XLSX_PROBE_ROWS rows, guesses the header position, row count (second level of merged cells),
     * the end of the data (before empty rows and note rows) and the rows to skip (total rows and note rows among the data) with GuessSheetLayout of shared.
     * If the data does not end within the head rows, counts from the header to the last non-empty row. Not guessed if the header is row 1, one row, and nothing is skipped.
     */
    private async suggestXlsxRange(path: string, sheet: string[]): Promise<Pick<PreviewProbe, "suggestedRange" | "suggestedHeaderRow" | "suggestedHeaderRows" | "suggestedExcludeRows">> {
        const none = { suggestedRange: null, suggestedHeaderRow: null, suggestedHeaderRows: null, suggestedExcludeRows: [] }
        try {
            const probe = await DuckDBRows(`SELECT * FROM read_xlsx(${[DuckDBLiteral(path), ...sheet, `range = '${XLSX_PROBE_RANGE}'`, "header = false", "all_varchar = true", "stop_at_empty = false"].join(", ")})`)
            const rows = probe.map(r => Object.values(r).map(v => v === null || v === undefined ? null : String(v)))
            const guess = GuessSheetLayout(rows)
            if (!guess) { return none }
            let end = guess.dataEndRow
            if (end === null) {
                const h = guess.headerRow
                const [{ n }] = await DuckDBRows<{ n: number }>(`SELECT count(*) AS n FROM read_xlsx(${[DuckDBLiteral(path), ...sheet, `range = 'A${h}:${guess.lastColumn}1048576'`, "header = false", "all_varchar = true", "stop_at_empty = true"].join(", ")})`)
                end = h - 1 + Math.max(guess.headerRows + 1, Number(n))
            }
            return {
                suggestedRange: `A${guess.headerRow}:${guess.lastColumn}${end}`,
                suggestedHeaderRow: guess.headerRow,
                suggestedHeaderRows: guess.headerRows,
                suggestedExcludeRows: guess.excludeRows,
            }
        } catch (e) {
            console.warn("IMPORT_XLSX_RANGE", e)
            return none
        }
    }

    /**
     * Head cells of a table (no header, all strings; rows x cols from column A, row 1; only CSV / TSV / xlsx, otherwise null).
     * Sent in AI assist so that title rows, multi-row headers and notes can be read. The original layout regardless of the way of reading (range and header row count).
     */
    rawCells(options: PreviewOptions, rows: number, cols: number): Promise<(string | null)[][] | null> {
        return this.serial(async () => {
            let relation: string
            if (["csv", "tsv"].includes(options.format)) {
                const text = await this.prepareText(options, EMPTY_PROBE())
                relation = `read_csv(${[DuckDBLiteral(text.path), "header = false", "all_varchar = true", "null_padding = true", ...(options.format === "tsv" ? ["delim = '\\t'"] : []), ...CSV_LINE_OPTIONS].join(", ")})`
            } else if (options.format === "xlsx") {
                const path = this.prepared.get("xlsx")
                if (!path) { return null }
                const sheet = options.sheet ? [`sheet = ${DuckDBLiteral(options.sheet)}`] : []
                relation = `read_xlsx(${[DuckDBLiteral(path), ...sheet, `range = 'A1:${ColumnLetter(cols - 1)}${rows}'`, "header = false", "all_varchar = true", "stop_at_empty = false"].join(", ")})`
            } else {
                return null
            }
            const found = await DuckDBRows(`SELECT * FROM ${relation} LIMIT ${Math.trunc(rows)}`)
            const out = found.map(r => Object.values(r).slice(0, cols).map(v => v === null || v === undefined ? null : String(v)))
            // Drop empty columns on the right and empty rows at the bottom
            const filledTo = (r: (string | null)[]) => r.reduce((acc, v, j) => v !== null && v.trim() !== "" ? j + 1 : acc, 0)
            const width = Math.max(0, ...out.map(filledTo))
            const height = out.reduce((acc, r, i) => filledTo(r) > 0 ? i + 1 : acc, 0)
            return out.slice(0, height).map(r => r.slice(0, width))
        })
    }

    /**
     * Grid rows (strings for display; geometry is "type - number of points"). normalize is the normalization per column (source column name) and shows the applied value
     * (same macros as the server; shows something close to the imported value). dateFormats are the date formats per column (applied after normalization; same order as read.ts).
     */
    gridRows(limit = PREVIEW_GRID_ROWS, normalize: Map<string, ImportColumnNormalizer[]> = new Map(), dateFormats: Map<string, CompiledDateFormat> = new Map()): Promise<unknown[][]> {
        return this.serial(() => this.gridRowsNow(limit, normalize, dateFormats))
    }

    private async gridRowsNow(limit: number, normalize: Map<string, ImportColumnNormalizer[]>, dateFormats: Map<string, CompiledDateFormat>): Promise<unknown[][]> {
        if (!this.result) { return [] }
        const exprs = this.result.columns.map(c => {
            const e = DuckDBIdent(c.name)
            return c.geometry
                ? `CASE WHEN ${e} IS NULL THEN NULL ELSE CAST(ST_GeometryType(${e}) AS VARCHAR) || ' · ' || ST_NPoints(${e}) || ' pt' END`
                : (v => dateFormats.get(c.name)?.sql(v) ?? v)(NormalizeExpr(e, normalize.get(c.name)) ?? `CAST(${e} AS VARCHAR)`)
        })
        if (!exprs.length) { return [] }
        if (this.result.columns.some(c => c.geometry)) { await LoadDuckDBExtension("spatial") }
        if ([...normalize.values()].some(n => n.length > 0)) { await ensureNormalizeMacros() }
        if (dateFormats.size) { await ensureDateFormatMacros() }
        const rows = await DuckDBRows(`SELECT ${exprs.map((e, i) => `${e} AS c${i}`).join(", ")} FROM ${this.shown} ORDER BY ${ROW_COLUMN} LIMIT ${limit}`)
        return rows.map(r => this.result!.columns.map((_c, i) => r[`c${i}`] ?? null))
    }

    /** One row (for the map popup). Values are strings for display. */
    row(index: number): Promise<[string, string | null][]> {
        return this.serial(() => this.rowNow(index))
    }

    private async rowNow(index: number): Promise<[string, string | null][]> {
        if (!this.result) { return [] }
        const cols = this.result.columns.filter(c => !c.geometry)
        if (!cols.length) { return [] }
        const rows = await DuckDBRows(`SELECT ${cols.map((c, i) => `CAST(${DuckDBIdent(c.name)} AS VARCHAR) AS c${i}`).join(", ")} FROM ${this.shown} WHERE ${ROW_COLUMN} = ${Math.trunc(index)}`)
        const r = rows[0]
        return r ? cols.map((c, i) => [c.name, (r[`c${i}`] as string | null) ?? null]) : []
    }

    /**
     * GeoJSON for the map (converted to EPSG:4326). geometry is built with the same expression as the Plan's geometry method (same as the server's read.ts).
     * The feature id and properties.row are the row number of the temp table.
     */
    features(geometry: PreviewGeometry): Promise<PreviewFeatures> {
        return this.serial(() => this.featuresNow(geometry))
    }

    private featuresNow(geometry: PreviewGeometry): Promise<PreviewFeatures> {
        return this.featuresOf(geometry, this.shown, this.result)
    }

    /**
     * Tries reading with way of reading options (preview of a per-file SQL): it does not touch the temp table being shown or the screen's stage; it reads into another temp table
     * and returns the columns and the first limit rows (strings for display; geometry is "type - number of points"). An SQL error is a PreviewError (invalid_transform).
     */
    tryRead(options: PreviewOptions, limit = PREVIEW_TRY_ROWS): Promise<{ columns: PreviewColumn[], rows: (string | null)[][] }> {
        return this.serial(() => this.tryReadNow(options, limit))
    }

    private async tryReadNow(options: PreviewOptions, limit: number): Promise<{ columns: PreviewColumn[], rows: (string | null)[][] }> {
        this.setStage(null)
        const table = `${this.table}_try`
        try {
            const result = await this.readInto(options, table, false)
            const exprs = result.columns.map(c => {
                const e = DuckDBIdent(c.name)
                return c.geometry ? `CASE WHEN ${e} IS NULL THEN NULL ELSE CAST(ST_GeometryType(${e}) AS VARCHAR) || ' · ' || ST_NPoints(${e}) || ' pt' END` : `CAST(${e} AS VARCHAR)`
            })
            if (!exprs.length) { return { columns: result.columns, rows: [] } }
            if (result.columns.some(c => c.geometry)) { await LoadDuckDBExtension("spatial") }
            const rows = await DuckDBRows(`SELECT ${exprs.map((e, i) => `${e} AS c${i}`).join(", ")} FROM ${table} ORDER BY ${ROW_COLUMN} LIMIT ${Math.max(1, Math.trunc(limit))}`)
            return { columns: result.columns, rows: rows.map(r => result.columns.map((_c, i) => (r[`c${i}`] as string | null) ?? null)) }
        } finally {
            await DuckDBRows(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined)
        }
    }

    /**
     * Features of other inputs of a list for the map (overlaid in the map dialog). Does not touch the temp table being shown or the screen's stage;
     * reads into another temp table to build features, and cleans up what was added for reading (temp tables, expanded files; to avoid filling memory with a zip of many inputs).
     * For native without an SRID entered, the file's value. If there is none, null (the position is undecided, so it cannot be overlaid).
     */
    overlayFeatures(options: PreviewOptions, geometry: PreviewGeometry): Promise<PreviewFeatures | null> {
        return this.serial(() => this.overlayFeaturesNow(options, geometry))
    }

    private async overlayFeaturesNow(options: PreviewOptions, geometry: PreviewGeometry): Promise<PreviewFeatures | null> {
        // Do not leave the stage of an earlier queued re-read (do not show "Opening file" during this read)
        this.setStage(null)
        // Use the head rows loaded by preread (read and keep if missing; reused when that input is shown and for the whole-table grid)
        const { table, result } = await this.cachedRead(options, false)
        try {
            const fileSrid = result.columns.find(c => c.geometry)?.srid
                ?? (result.probe.layers.find(l => l.name === options.layer) ?? result.probe.layers[0])?.srid ?? null
            const g = geometry.type === "native" && !geometry.srid ? { ...geometry, srid: fileSrid } : geometry
            if (g.type === "none" || !g.srid) { return null }
            return await this.featuresOf(g, table, result)
        } finally {
            await this.trimCache([table])
        }
    }

    /**
     * Whole-table grid: stacks the head rows of the reading parts of the merged files, aligned by column name (same as import).
     * Rows are taken evenly per file (up to limit in total), in file order and reading order. Values are strings for display (same as gridRows; normalization and date formats per column name).
     * Files that could not be read are skipped. columns are the columns in order of appearance (the type of the first file for the same name).
     */
    tableGridRows(parts: PreviewOptions[], limit: number, normalize: Map<string, ImportColumnNormalizer[]> = new Map(), dateFormats: Map<string, CompiledDateFormat> = new Map()): Promise<{ columns: PreviewColumn[], rows: unknown[][], total: number }> {
        return this.serial(async () => {
            const reads: { table: string, result: PreviewResult }[] = []
            for (const options of parts) {
                const read = await this.cachedRead(options, false).catch(e => { console.warn("IMPORT_TABLE_GRID", options.entry ?? options.layer, e); return null })
                if (read) { reads.push(read) }
            }
            await this.trimCache(reads.map(r => r.table))
            const columns: PreviewColumn[] = []
            for (const c of reads.flatMap(r => r.result.columns)) { if (!columns.some(x => x.name === c.name)) { columns.push(c) } }
            const total = reads.reduce((n, r) => n + r.result.rowCount, 0)
            if (!columns.length || !reads.length) { return { columns, rows: [], total } }
            if (columns.some(c => c.geometry)) { await LoadDuckDBExtension("spatial") }
            if ([...normalize.values()].some(n => n.length > 0)) { await ensureNormalizeMacros() }
            if (dateFormats.size) { await ensureDateFormatMacros() }
            const each = Math.max(1, Math.ceil(limit / reads.length))
            const selects = reads.map(({ table, result }, p) => {
                const exprs = columns.map(col => {
                    const c = result.columns.find(x => x.name === col.name)
                    if (!c) { return "NULL::VARCHAR" }
                    const e = DuckDBIdent(c.name)
                    return c.geometry
                        ? `CASE WHEN ${e} IS NULL THEN NULL ELSE CAST(ST_GeometryType(${e}) AS VARCHAR) || ' · ' || ST_NPoints(${e}) || ' pt' END`
                        : (v => dateFormats.get(c.name)?.sql(v) ?? v)(NormalizeExpr(e, normalize.get(c.name)) ?? `CAST(${e} AS VARCHAR)`)
                })
                return `(SELECT ${p} AS kz_part, ${ROW_COLUMN}${exprs.map((e, i) => `, CAST(${e} AS VARCHAR) AS c${i}`).join("")} FROM ${table} ORDER BY ${ROW_COLUMN} LIMIT ${each})`
            })
            const rows = await DuckDBRows(`SELECT * FROM (${selects.join(" UNION ALL ")}) ORDER BY kz_part, ${ROW_COLUMN} LIMIT ${Math.trunc(limit)}`)
            return { columns, rows: rows.map(r => columns.map((_c, i) => r[`c${i}`] ?? null)), total }
        })
    }

    /**
     * Address sample: from the head rows of the reading parts of the merged files, the values of columns sources joined per row (the address for geocode;
     * empty values are skipped; same as the server's concat_ws), taken evenly per file up to limit. Files that could not be read and files without the columns are skipped.
     */
    tableJoinedValues(parts: PreviewOptions[], sources: string[], limit: number): Promise<string[]> {
        return this.serial(async () => {
            const reads: { table: string, result: PreviewResult }[] = []
            for (const options of parts) {
                const read = await this.cachedRead(options, false).catch(e => { console.warn("IMPORT_TABLE_VALUES", options.entry ?? options.layer, e); return null })
                if (read && sources.some(c => read.result.columns.some(x => x.name === c))) { reads.push(read) }
            }
            await this.trimCache(reads.map(r => r.table))
            if (!reads.length) { return [] }
            const each = Math.max(1, Math.ceil(limit / reads.length))
            const selects = reads.map(({ table, result }, p) => {
                const parts = sources.map(c => result.columns.some(x => x.name === c) ? `COALESCE(CAST(${DuckDBIdent(c)} AS VARCHAR), '')` : "''")
                return `(SELECT ${p} AS kz_part, ${ROW_COLUMN}, v FROM (SELECT ${ROW_COLUMN}, concat(${parts.join(", ")}) AS v FROM ${table}) WHERE v <> '' ORDER BY ${ROW_COLUMN} LIMIT ${each})`
            })
            const rows = await DuckDBRows<{ v: string }>(`SELECT v FROM (${selects.join(" UNION ALL ")}) ORDER BY kz_part, ${ROW_COLUMN} LIMIT ${Math.trunc(limit)}`)
            return rows.map(r => String(r.v))
        })
    }

    private async featuresOf(geometry: PreviewGeometry, table: string, result: PreviewResult | null): Promise<PreviewFeatures> {
        if (!result || geometry.type === "none") { return { fc: emptyFc(), invalid: 0, total: 0 } }
        // spatial is not loaded when reading CSV / xlsx
        await LoadDuckDBExtension("spatial")
        let expr: string
        if (geometry.type === "native") {
            const col = result.columns.find(c => c.geometry)
            if (!col) { return { fc: emptyFc(), invalid: 0, total: result.rowCount } }
            // A type with a CRS (GEOMETRY('EPSG:6677')) is stripped before passing to ST_Transform
            expr = `CAST(${DuckDBIdent(col.name)} AS GEOMETRY)`
        } else if (geometry.type === "xy") {
            expr = XyGeometryExpr(DuckDBIdent(geometry.x), DuckDBIdent(geometry.y))
        } else if (geometry.type === "grid") {
            const grid = GridOf(geometry.grid)
            if (!grid) { return { fc: emptyFc(), invalid: 0, total: result.rowCount } }
            await ensureGridMacros()
            expr = ApplySqlTemplate(grid.sql, DuckDBIdent(geometry.source))
        } else {
            expr = this.stringExpr(geometry.type, geometry.source, result)
        }
        const srid = geometry.srid
        const to4326 = !srid || srid === 4326 ? "g" : `ST_Transform(g, 'EPSG:${Math.trunc(srid)}', 'EPSG:4326', always_xy := true)`
        // Shapes that jump 180 degrees or more across the antimeridian are cut at +-180 with the same macro as import and then drawn (before cutting they look like a band covering the globe the other way round).
        // WASM DuckDB (1.5.4) cannot bind a lambda variable passed to a macro that contains a lambda (same shape as AntimeridianCutSql of the API),
        // so only rows wider than 180 degrees have their parts unnested into columns before being passed to the macro, then collected again per row.
        await ensureAntimeridianMacros()
        const select = (e: string) => DuckDBRows<{ r: number, j: string | null }>(`
            WITH kz_src AS MATERIALIZED (SELECT ${ROW_COLUMN} AS r, ${e} AS w FROM (SELECT ${ROW_COLUMN}, ${expr} AS g FROM ${table})),
            kz_cut AS (
                SELECT r, ST_Collect(list(c)) AS w FROM (
                    SELECT r, unnest(CASE WHEN kz_am_needs(pg) THEN COALESCE(kz_am_cut(pg), [pg]) ELSE [pg] END) AS c
                    FROM (SELECT r, struct_extract(unnest(ST_Dump(w)), 'geom') AS pg FROM kz_src WHERE ST_XMax(w) - ST_XMin(w) > 180))
                GROUP BY r)
            SELECT kz_src.r, ST_AsGeoJSON(COALESCE(kz_cut.w, kz_src.w)) AS j
            FROM kz_src LEFT JOIN kz_cut USING (r)
            ORDER BY kz_src.r`)
        let rows: { r: number, j: string | null }[]
        let approx = false
        try {
            rows = await select(to4326)
        } catch (e) {
            // For a CRS WASM PROJ cannot convert, if the values are lat/lon (a geographic CRS), output them as they are; otherwise fail as before
            if (to4326 === "g" || !await this.inDegrees(expr, table)) { throw e }
            console.warn("IMPORT_FEATURES_APPROX", srid, e)
            rows = await select("g")
            approx = true
        }
        const features: PreviewFeatures["fc"]["features"] = []
        let invalid = 0
        for (const { r, j } of rows) {
            const g = j ? JSON.parse(j) as { type: string, coordinates?: unknown } : null
            if (!g) { invalid++; continue }
            features.push({ type: "Feature", id: r, properties: { row: r }, geometry: g })
        }
        return { fc: { type: "FeatureCollection", features }, invalid, total: rows.length, ...(approx ? { approx } : {}) }
    }

    /**
     * Whether the extent of the geometry expression fits lat/lon (whether a CRS that cannot be converted may be shown on the map as is).
     * Data written with longitude past 180 (170 to 190, crossing the antimeridian) is also treated as degrees when the width is within 360 and it is within 0 to 360.
     */
    private async inDegrees(expr: string, table = this.shown): Promise<boolean> {
        const [b] = await DuckDBRows<{ x0: number | null, y0: number | null, x1: number | null, y1: number | null }>(`
            SELECT min(ST_XMin(g)) AS x0, min(ST_YMin(g)) AS y0, max(ST_XMax(g)) AS x1, max(ST_YMax(g)) AS y1
            FROM (SELECT ${expr} AS g FROM ${table})`)
        return !!b && [b.x0, b.y0, b.x1, b.y1].every(v => v !== null && Number.isFinite(v))
            && b.x0! >= -180 && b.x1! <= 360 && b.x1! - b.x0! <= 360 && b.y0! >= -90 && b.y1! <= 90
    }

    /** Geometry expression for string (or BLOB) columns (same as the server's read.ts) */
    private stringExpr(type: "wkt" | "wkb" | "geojson", source: string, result = this.result) {
        const col = result?.columns.find(c => c.name === source)
        return StringGeometryExpr(type, DuckDBIdent(source), col?.duckType ?? "VARCHAR")
    }

    /**
     * Guess of the geometry, and the prefecture of address columns (a hint for SRID scoring). Looks at the values of the first GUESS_ROWS rows.
     * When the file has geometry, guess is null (native is used).
     */
    inspect(): Promise<PreviewInspection> {
        return this.serial(() => this.inspectNow())
    }

    private async inspectNow(): Promise<PreviewInspection> {
        this.setStage("inspecting")
        const cols = (this.result?.columns ?? []).filter(c => !c.geometry)
        if (!cols.length) { return { guess: null, subdivisions: new Map(), values: new Map(), addressColumn: null } }
        // BLOB is turned into hex (CAST AS VARCHAR outputs printable bytes as is, so it cannot be used to detect WKB)
        const exprs = cols.map((c, i) => `${c.duckType === "BLOB" ? `hex(${DuckDBIdent(c.name)})` : `CAST(${DuckDBIdent(c.name)} AS VARCHAR)`} AS c${i}`)
        const rows = await DuckDBRows(`SELECT ${exprs.join(", ")} FROM ${this.shown} ORDER BY ${ROW_COLUMN} LIMIT ${GUESS_ROWS}`)
        const columns = cols.map((c, i) => ({ name: c.name, duckType: c.duckType, values: rows.map(r => (r[`c${i}`] as string | null) ?? null) }))
        const subdivisions = new Map<string, number>()
        let addressColumn: string | null = null
        for (const c of columns) {
            if (c.duckType !== "VARCHAR" || !LooksLikeAddress(c.values)) { continue }
            addressColumn ??= c.name
            for (const [p, n] of CountSubdivisions(c.values)) { subdivisions.set(p, (subdivisions.get(p) ?? 0) + n) }
        }
        // Settings for reading as number or date (full-width, thousands separators, minus-sign symbols, Japanese calendar)
        const values = new Map<string, ValueGuess>()
        for (const c of columns) {
            const g = GuessValueNormalize(c.name, c.duckType, c.values, { fromText: this.fromText })
            if (g) { values.set(c.name, g) }
        }
        const native = this.result?.columns.some(c => c.geometry)
        return { guess: native ? null : GuessGeometry(columns), subdivisions, values, addressColumn }
    }

    /**
     * Scores SRID candidates. Converts the source points (up to SRID_SAMPLE_POINTS from the head; the centroid for lines and polygons) to 4326 for each candidate.
     * ghosts are the points of the top candidates (excluding ones that differ only in datum) converted to 4326 (drawn faintly on the map for comparison).
     */
    sridCandidates(geometry: SridSource, context: SridCandidatesContext): Promise<PreviewCandidates> {
        return this.serial(() => this.sridCandidatesNow(geometry, context))
    }

    private async sridCandidatesNow(geometry: SridSource, { addressColumn, locate, ...context }: SridCandidatesContext): Promise<PreviewCandidates> {
        this.setStage("srid")
        const empty: PreviewCandidates = { ranking: { ranked: [], ambiguous: true, estimated: false }, ghosts: emptyGhosts(), points: 0 }
        if (!this.result) { return empty }
        await LoadDuckDBExtension("spatial")
        let xy: [string, string]
        if (geometry.type === "xy") {
            xy = [`TRY_CAST(${DuckDBIdent(geometry.x)} AS DOUBLE)`, `TRY_CAST(${DuckDBIdent(geometry.y)} AS DOUBLE)`]
        } else {
            const g = geometry.type === "native"
                ? (() => { const col = this.result!.columns.find(c => c.geometry); return col ? `CAST(${DuckDBIdent(col.name)} AS GEOMETRY)` : "NULL::GEOMETRY" })()
                : this.stringExpr(geometry.type, geometry.source)
            xy = [`ST_X(ST_Centroid(${g}))`, `ST_Y(ST_Centroid(${g}))`]
        }
        const points = `${this.table}_pts`
        const address = addressColumn && this.result.columns.some(c => c.name === addressColumn) ? `CAST(${DuckDBIdent(addressColumn)} AS VARCHAR)` : "NULL::VARCHAR"
        await DuckDBRows(`CREATE OR REPLACE TEMP TABLE ${points} AS
            SELECT x, y, address FROM (SELECT ${xy[0]} AS x, ${xy[1]} AS y, ${address} AS address FROM ${this.shown} ORDER BY ${ROW_COLUMN})
            WHERE isfinite(x) AND isfinite(y) LIMIT ${SRID_SAMPLE_POINTS}`)
        try {
            const sample = await DuckDBRows<{ x: number, y: number }>(`SELECT x, y FROM ${points}`)
            if (!sample.length) { return empty }
            const stats = await this.sridStatsOf(points)
            const scoring = { degreeValues: IsDegreeValues(sample), ...context, nearby: nearbyBoxes(context.nearby), fixedAxes: geometry.type !== "xy" }
            let ranking = ScoreSridCandidates(stats, scoring)
            if (locate && addressColumn) {
                // Whether points read with the top candidates fall in the address municipality. If it cannot be looked up, the first scoring stays.
                const municipality = await this.municipalityRatios(points, ranking, locate).catch(e => { console.warn("IMPORT_LOCATE", e); return null })
                if (municipality?.size) { ranking = ScoreSridCandidates(stats, { ...scoring, municipality }) }
            }
            const ghosts = emptyGhosts()
            for (const c of ranking.ranked.filter(r => !r.variantOf).slice(0, GHOST_CANDIDATES + 1)) {
                const g = toWgs84Sql(c)
                const rows = await DuckDBRows<{ lon: number, lat: number }>(`SELECT ST_X(g) AS lon, ST_Y(g) AS lat FROM (SELECT TRY(${g}) AS g FROM ${points}) WHERE g IS NOT NULL`)
                const key = SridCandidateKey(c)
                for (const r of rows) {
                    if (Number.isFinite(r.lon) && Number.isFinite(r.lat) && Math.abs(r.lat) <= 90) {
                        ghosts.features.push({ type: "Feature", properties: { candidate: key }, geometry: { type: "Point", coordinates: [r.lon, r.lat] } })
                    }
                }
            }
            return { ranking, ghosts, points: sample.length }
        } finally {
            await DuckDBRows(`DROP TABLE IF EXISTS ${points}`).catch(() => undefined)
        }
    }

    /**
     * For each top candidate (representatives only, LOCATE_CANDIDATES), converts the points with addresses (LOCATE_POINTS points) to 4326 and looks up the municipalities they fall in, in one call.
     * Returns candidate (SridCandidateKey) -> ratio that fell in the address municipality.
     */
    private async municipalityRatios(points: string, ranking: SridRanking, locate: LocateMunicipalities): Promise<Map<string, number>> {
        const bases = ranking.ranked.filter(c => !c.variantOf && c.inRegion > 0).slice(0, LOCATE_CANDIDATES)
        const asked: { key: string, address: string }[] = []
        const coords: [number, number][] = []
        for (const c of bases) {
            const rows = await DuckDBRows<{ lon: number, lat: number, address: string }>(`
                SELECT ST_X(g) AS lon, ST_Y(g) AS lat, address
                FROM (SELECT TRY(${toWgs84Sql(c)}) AS g, address FROM ${points} WHERE address IS NOT NULL AND trim(address) <> '')
                WHERE g IS NOT NULL LIMIT ${LOCATE_POINTS}`)
            for (const r of rows) {
                if (!Number.isFinite(r.lon) || !Number.isFinite(r.lat) || Math.abs(r.lat) > 90) { continue }
                asked.push({ key: SridCandidateKey(c), address: r.address })
                coords.push([r.lon, r.lat])
            }
        }
        if (!coords.length) { return new Map() }
        const located = await locate(coords)
        // If no candidate's points can be looked up, the reference data does not cover the area (no material), so it is not counted as a miss
        // (otherwise every candidate would be "not in the address municipality"; if even one can be looked up, points that cannot, such as at sea, stay misses).
        if (located.every(m => !m)) { return new Map() }
        const counts = new Map<string, { n: number, hit: number }>()
        asked.forEach((a, i) => {
            const e = counts.get(a.key) ?? { n: 0, hit: 0 }
            e.n++
            const m = located[i]
            if (m && AddressInMunicipality(a.address, m)) { e.hit++ }
            counts.set(a.key, e)
        })
        return new Map([...counts].map(([k, e]) => [k, e.hit / e.n]))
    }

    /**
     * Puts a table sample (GET /tables/:uid/sample; the screen for adding geometry later) into a temp table.
     * All values are strings (PG text representation) and geometry columns are made from WKT.
     */
    loadSample(sample: TableSample): Promise<PreviewResult> {
        return this.serial(() => this.loadSampleNow(sample))
    }

    private async loadSampleNow(sample: TableSample): Promise<PreviewResult> {
        await GetDuckDB()
        if (sample.columns.some(c => c.geometry)) { await LoadDuckDBExtension("spatial") }
        // read_json needs the json extension (not distributed by us), so VALUES is used (all values are string literals)
        const raw = `${this.table}_raw`
        const names = sample.columns.map((_c, i) => `c${i}`)
        await DuckDBRows(`CREATE OR REPLACE TEMP TABLE ${raw} (kz_row BIGINT${names.map(n => `, ${n} VARCHAR`).join("")})`)
        for (let start = 0; start < sample.values.length; start += SAMPLE_INSERT_ROWS) {
            const chunk = sample.values.slice(start, start + SAMPLE_INSERT_ROWS)
            await DuckDBRows(`INSERT INTO ${raw} VALUES ${chunk.map((r, k) =>
                `(${start + k}${r.map(v => `, ${v === null ? "NULL" : DuckDBLiteral(v)}`).join("")})`).join(", ")}`)
        }
        const exprs = sample.columns.map((c, i) => c.geometry
            ? `TRY(ST_GeomFromText(c${i})) AS ${DuckDBIdent(c.name)}`
            : `c${i} AS ${DuckDBIdent(c.name)}`)
        await DuckDBRows(`CREATE OR REPLACE TEMP TABLE ${this.table} AS
            SELECT kz_row AS ${ROW_COLUMN}${exprs.map(e => `, ${e}`).join("")} FROM ${raw}`)
        await DuckDBRows(`DROP TABLE IF EXISTS ${raw}`)
        this.shown = this.table
        const columns = sample.columns.map((c): PreviewColumn => ({
            name: c.name,
            duckType: c.geometry ? "GEOMETRY" : "VARCHAR",
            inferred: PG_NUMERIC_TYPES.some(t => c.type.startsWith(t)) ? "double precision" : "text",
            geometry: !!c.geometry,
            srid: c.geometry?.srid || null,
        }))
        this.result = { probe: EMPTY_PROBE(), columns, rowCount: sample.values.length, truncated: false, headOnly: false, headerParts: null }
        return this.result
    }

    /** Removes the registered files and temp tables */
    close(): Promise<void> {
        return this.serial(() => this.closeNow())
    }

    private async closeNow() {
        const names = this.registered
        this.registered = []
        this.prepared.clear()
        this.sizes.clear()
        this.result = null
        const tables = [...new Set([this.table, this.shown, ...[...this.cache.values()].map(c => c.table)])]
        this.cache.clear()
        this.cacheAlias.clear()
        this.autoEncoding.clear()
        this.autoEntry = null
        this.shown = this.table
        await DropDuckDBFiles(names)
        for (const t of tables) { await DuckDBRows(`DROP TABLE IF EXISTS ${t}`).catch(() => undefined) }
    }
}

/** How the geometry is built for the map (among the Plan's geometry, those selectable on the screen) */
export type PreviewGeometry =
    | { type: "none" }
    | { type: "native", srid: number | null }
    | { type: "xy", x: string, y: string, srid: number | null }
    | { type: "wkt" | "wkb" | "geojson", source: string, srid: number | null }
    /** Code of a region pack grid (Standard Grid Square etc.; the SRID is the grid's) */
    | { type: "grid", source: string, grid: string, srid: number }

/** How the source coordinates are taken for scoring SRID candidates (the SRID does not matter) */
export type SridSource =
    | { type: "native" }
    | { type: "xy", x: string, y: string }
    | { type: "wkt" | "wkb" | "geojson", source: string }

export interface PreviewInspection {
    guess: GeometryGuess | null
    /** Number of kinds of address-like columns (prefecture, etc.) */
    subdivisions: Map<string, number>
    /** Guess of settings for reading string columns as number or date (column name -> type and normalization) */
    values: Map<string, ValueGuess>
    /** Address-like column (the first one; in SRID scoring it checks whether converted points fall in the address municipality) */
    addressColumn: string | null
}

/** Material for scoring SRID candidates (passed by use_geometry_assist.ts) */
export interface SridCandidatesContext {
    hints: SridHints
    subdivisions: Map<string, number>
    namedLonLat: boolean
    /** Address columns and a function that looks up the municipality a point falls in (only when the reference data can be read) */
    addressColumn?: string | null
    locate?: LocateMunicipalities
    /** Extents of other files in the same import (one lon/lat box; east gets +360 when crossing the antimeridian; passed to SridScoringContext.nearby via nearbyBoxes) */
    nearby?: [number, number, number, number][]
    /** The axis order is fixed by the file (not xy columns; SridScoringContext.fixedAxes) */
    fixedAxes?: boolean
}

/** List of single boxes (the shape of FitBoundsOf) -> nearby for scoring (a list of 1 or 2 boxes) */
const nearbyBoxes = (nearby: readonly [number, number, number, number][] | undefined): LonLatBoxes[] | undefined =>
    nearby?.flatMap(b => { const boxes = SplitBBox(b); return boxes ? [boxes] : [] })

/** Points of the other candidates (properties.candidate is SridCandidateKey) */
export type GhostFeatures = { type: "FeatureCollection", features: { type: "Feature", properties: { candidate: string }, geometry: { type: "Point", coordinates: [number, number] } }[] }

export interface PreviewCandidates {
    ranking: SridRanking
    ghosts: GhostFeatures
    /** Number of points used for scoring */
    points: number
}

const emptyGhosts = (): GhostFeatures => ({ type: "FeatureCollection", features: [] })

/** PG numeric types (the guessed type of sample columns; only used to right-align in the grid) */
const PG_NUMERIC_TYPES = ["smallint", "integer", "bigint", "real", "double precision", "numeric"]

export interface PreviewFeatures {
    fc: { type: "FeatureCollection", features: { type: "Feature", id: number, properties: { row: number }, geometry: { type: string, coordinates?: unknown } }[] }
    /** Rows whose geometry could not be built (empty coordinates, non-numeric, broken WKT, cannot be converted) */
    invalid: number
    total: number
    /**
     * The CRS cannot be converted to 4326 by browser DuckDB-WASM (a dynamic CRS such as ITRF94 = EPSG:8994 gives "Unimplemented"),
     * but the values fit lat/lon, so they were shown as is (an approximation for checking on the map; the server converts when importing)
     */
    approx?: boolean
}

const emptyFc = (): PreviewFeatures["fc"] => ({ type: "FeatureCollection", features: [] })
