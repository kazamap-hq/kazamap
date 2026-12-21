// API types for data export. Shared by the API and the web UI, so this file must not depend on Node APIs.
//
// Validation here only checks the shape. Whether the table is visible and whether the filter columns are readable is checked by the API
// with the effective role (the final check is PG).

import { ParseLonLatBoxes, type LonLatBoxes } from "../helpers/lonlat_box"
import { UID_RE } from "../uid"
import { QUERY_SEARCH_PATH_MAX, QUERY_SQL_MAX_LENGTH } from "./queries"
import type { RowsFilter, RowsSortDir } from "./tables"

/**
 * Export formats. The set may grow or shrink, so check membership with includes.
 * Tabular: csv, tsv, xlsx, ods, parquet, json (array). Geospatial: geojson, geojsonseq (newline-delimited), shp (zip), gpkg, fgb (FlatGeobuf), geoparquet, kml, gml,
 * gpx, dxf, tab (MapInfo, zip), filegdb (zip), spatialite, pgdump (PostgreSQL SQL).
 */
export const DATA_EXPORT_FORMATS = [
    "csv", "tsv", "xlsx", "ods", "parquet", "json",
    "geojson", "geojsonseq", "shp", "gpkg", "fgb", "geoparquet", "kml", "gml", "gpx", "dxf", "tab", "filegdb", "spatialite", "pgdump",
] as const
export type DataExportFormat = (typeof DATA_EXPORT_FORMATS)[number]

/** Tabular formats (geometry columns are dropped by default; options.coordinates turns them into coordinate columns) */
export const DATA_EXPORT_TABLE_FORMATS: DataExportFormat[] = ["csv", "tsv", "xlsx", "ods", "parquet", "json"]

/** Formats always written in 4326. options.srid is not used. */
export const DATA_EXPORT_WGS84_FORMATS: DataExportFormat[] = ["geojson", "geojsonseq", "kml", "gpx"]

/** Formats where the character encoding (options.encoding) can be chosen */
export const DATA_EXPORT_ENCODING_FORMATS: DataExportFormat[] = ["csv", "tsv", "shp", "tab"]

/** Formats with a cell limit (32,767 characters): spreadsheet formats opened in Excel */
export const DATA_EXPORT_CELL_LIMIT_FORMATS: DataExportFormat[] = ["xlsx", "ods"]

/** File extensions (for the download name). Formats made of several files (Shapefile, MapInfo, FileGDB) are packed into a zip. */
export const DATA_EXPORT_EXTENSIONS: Record<DataExportFormat, string> = {
    csv: "csv",
    tsv: "tsv",
    xlsx: "xlsx",
    ods: "ods",
    parquet: "parquet",
    json: "json",
    geojson: "geojson",
    geojsonseq: "geojsonl",
    shp: "zip",
    gpkg: "gpkg",
    fgb: "fgb",
    geoparquet: "parquet",
    kml: "kml",
    gml: "gml",
    gpx: "gpx",
    dxf: "dxf",
    tab: "zip",
    filegdb: "zip",
    spatialite: "sqlite",
    pgdump: "sql",
}

/** Coordinate columns for tabular formats. latlon is two columns, latitude and longitude, for points (always 4326; empty for non-point rows). wkb is a hex string. */
export const DATA_EXPORT_COORDINATES = ["latlon", "wkt", "wkb", "geojson"] as const
export type DataExportCoordinates = (typeof DATA_EXPORT_COORDINATES)[number]

/** Header names. display is the display name (kazamap alias, then kz[name] in the column comment, then the column name). Default: display for tabular formats, name for geospatial formats. */
export const DATA_EXPORT_HEADERS = ["display", "name"] as const
export type DataExportHeader = (typeof DATA_EXPORT_HEADERS)[number]

/**
 * Layout when points, lines and polygons are split (FileGDB). layers: one .gdb with a feature class per kind (default). files: one .gdb per kind.
 * Shapefile always uses one file per kind.
 */
export const DATA_EXPORT_SPLIT_LAYOUTS = ["layers", "files"] as const
export type DataExportSplitLayout = (typeof DATA_EXPORT_SPLIT_LAYOUTS)[number]

/** Character encodings. Default is utf8 (CSV and TSV with a BOM). */
export const DATA_EXPORT_ENCODINGS = ["utf8", "cp932"] as const
export type DataExportEncoding = (typeof DATA_EXPORT_ENCODINGS)[number]

/**
 * Language that decides date formats and so on (ja_JP, en_US, ja). Formats and header translations come from the language pack's texts (xlsxDates, names);
 * a language without translations falls back to English. An old request with "ja" is still read as is.
 */
export type DataExportLocale = string
/** Shape of a language (ja, ja_JP, en-US). Other values are rejected. */
export const DATA_EXPORT_LOCALE_RE = /^[a-z]{2,3}(?:[_-][A-Za-z]{2})?$/

/**
 * Source of an export: a table, a query result, or a saved layer.
 * filter, sort and dir of a table have the same shape as the table view (GET /tables/:uid/rows) and give the same rows for the same conditions.
 * columns are the columns to export (those visible in the table, in this order). All readable columns when omitted.
 */
export interface DataExportTableSource {
    kind: "table"
    table_uid: string
    filter?: RowsFilter[]
    sort?: string | null
    dir?: RowsSortDir
    columns?: string[]
}

/**
 * A query result (the SQL of the query tab, all rows, not cut at the screen limit). sql is a single read-only statement. search_path is the list chosen in the query tab
 * (the connection default when omitted). Columns are all result columns, in the SQL's order.
 */
export interface DataExportQuerySource {
    kind: "query"
    sql: string
    search_path?: string[] | null
}

/**
 * A saved layer (table layer or query layer). Owner or admin only. Rows are read, as for tiles, with the owner role recorded on the layer
 * (so the export matches what is visible on the map). The geometry column is the layer's.
 */
export interface DataExportLayerSource {
    kind: "layer"
    layer_uid: string
}

export type DataExportSource = DataExportTableSource | DataExportQuerySource | DataExportLayerSource
export const DATA_EXPORT_SOURCE_KINDS: DataExportSource["kind"][] = ["table", "query", "layer"]

/** One region of the area filter: a level of a region master and a code (Japan: 2 digits for a prefecture, 5 digits for a municipality or ward) */
export interface DataExportRegion {
    level: string
    code: string
}

/**
 * Area filter. bbox is the map's current extent (one or two 4326 boxes; two when it crosses the antimeridian). region is regions of a region master (the union if several).
 * The shape of a region comes from reference data (boundaries such as N03) if readable, otherwise the simplified shape of the master (same order as code_join).
 * Only rows that intersect the shape are written.
 */
export type DataExportArea =
    | { kind: "bbox", boxes: LonLatBoxes }
    | { kind: "region", master: string, regions: DataExportRegion[] }

export interface DataExportOptions {
    /** Geometry column to write for geospatial formats and coordinate columns. The first geometry column when omitted (other geometry columns are dropped with a warning). */
    geometry_column?: string
    /** Language for date formats (xlsx) and the headers of coordinate columns (latitude, longitude). The system default language when omitted. */
    locale?: DataExportLocale
    /** For tabular formats, write geometry as coordinate columns. Dropped when omitted. */
    coordinates?: DataExportCoordinates
    /** Coordinate system to write (EPSG code). The source column's SRID when omitted. Not used for formats fixed to 4326 or for latlon coordinates. */
    srid?: number
    /** Header names. display for tabular formats and name for geospatial formats when omitted. */
    header?: DataExportHeader
    /** Character encoding (CSV, TSV, Shapefile, MapInfo). utf8 when omitted. */
    encoding?: DataExportEncoding
    /** Layout when points, lines and polygons are split (FileGDB only). layers when omitted. */
    split_layout?: DataExportSplitLayout
}

/** One item of GET /exports/regions: a region master usable for the area filter (from enabled packs) */
export interface DataExportRegionMaster {
    id: string
    /** Locale to name */
    label: Record<string, string>
    /** Levels (from the top) */
    levels: { id: string, label: Record<string, string> }[]
}

/** One item of GET /exports/regions/:master/:level: a region of the master valid today. labels are names joined with ancestors (locale to name); parents are ancestor codes (nearest first). */
export interface DataExportRegionValue {
    code: string
    labels: Record<string, string>
    parents: string[]
}

/** Counting phases per region: exists checks whether there is at least one row (0 or 1); count counts intersecting rows */
export const DATA_EXPORT_REGION_COUNT_PHASES = ["exists", "count"] as const
export type DataExportRegionCountPhase = typeof DATA_EXPORT_REGION_COUNT_PHASES[number]

/** Body of POST /exports/regions/:master/:level (counts intersecting rows per region, under the same conditions as the export source) */
export interface DataExportRegionCountRequest {
    source: DataExportSource
    /** Geometry column to compare (same as for exports when omitted: the layer's column, or the first geometry column) */
    geometry_column?: string
    phase: DataExportRegionCountPhase
}

/**
 * Response of POST /exports/regions/:master/:level (the last line of application/x-ndjson; earlier lines are empty, to keep an upstream proxy from cutting the connection while waiting).
 * counts has only regions with one or more rows (code to count; 1 for exists).
 */
export type DataExportRegionCountResult = { counts: Record<string, number> } | { reason: DataExportErrorReason, message?: string }

/** Body of POST /exports */
export interface DataExportRequest {
    source: DataExportSource
    /** Area filter (no filtering when omitted) */
    area?: DataExportArea
    format: DataExportFormat
    options?: DataExportOptions
}

/** Response of POST /exports (202) */
export interface DataExportAccepted {
    export_id: string
}

/** Status (same set as imports). Finished states are in DATA_EXPORT_FINISHED_STATUSES (check with includes). */
export type DataExportStatus = "queued" | "running" | "succeeded" | "failed" | "canceled"
export const DATA_EXPORT_FINISHED_STATUSES: DataExportStatus[] = ["succeeded", "failed", "canceled"]

export type DataExportErrorReason =
    | "invalid_request" | "export_forbidden" | "role_required" | "role_not_configured" | "rescan_required" | "table_not_found" | "layer_not_found"
    | "invalid_column" | "invalid_filter" | "invalid_sort" | "no_columns" | "no_geometry" | "invalid_area" | "permission_denied" | "query_failed"
    | "convert_failed" | "crashed" | "canceled" | "expired" | "already_finished" | "not_ready" | "master_not_loaded" | "internal_error"

export interface DataExportError {
    reason: DataExportErrorReason
    message?: string
}

/** Progress while running (kept only in job.progress in Redis) */
export interface DataExportProgress {
    stage: "reading" | "converting"
    /** Bytes read from PG (during reading; the total is not counted) */
    bytes: number | null
}

/**
 * Notices from an export (they do not stop it). Counts and names are omitted when 0 or empty.
 * - dropped_geometry_columns: dropped geometry columns (geometry in tabular formats, the second and later ones in geospatial formats, geography columns)
 * - unknown_srid: the SRID of the geometry column is unknown (0); written without a coordinate system
 * - geometry_split: Shapefile or FileGDB was split into points, lines and polygons; the kinds split
 * - skipped_rows: rows dropped because the shape does not fit the format (GeometryCollection in Shapefile, polygons in GPX, and so on)
 * - non_point_rows: rows where latlon coordinates left latitude and longitude empty because the geometry is not a point
 * - invalid_values: number of values emptied because they do not fit the format's type (infinity, dates before the common era, and so on)
 * - emptied_cells: number of coordinate columns emptied for exceeding the cell limit (32,767 characters)
 * - truncated_cells: number of cells whose text was cut at 32,767 characters
 * - text_number_columns: columns written as text cells because they hold numbers over 15 digits (xlsx)
 * - sheets: number of sheets split because the row limit (1,048,576 rows) was exceeded (xlsx)
 * - unmappable_chars: number of characters replaced with "?" because CP932 cannot represent them
 * - renamed_columns: columns renamed by the format's naming rules (such as 10 bytes in Shapefile), as source name to written name
 * - attributes_dropped: attribute columns dropped because the format (DXF) holds only the shape and "Layer"
 * - prefixed_values: number of GPX values starting with < that got a leading space (GDAL embeds them as XML, and broken XML would fail)
 * - mixed_srid: SRIDs of a query result's geometries differ (the SRIDs found; without a chosen coordinate system, they were aligned to the first SRID)
 */
export interface DataExportWarnings {
    dropped_geometry_columns?: string[]
    unknown_srid?: boolean
    geometry_split?: ("point" | "line" | "polygon")[]
    skipped_rows?: number
    non_point_rows?: number
    invalid_values?: number
    emptied_cells?: number
    truncated_cells?: number
    text_number_columns?: string[]
    sheets?: number
    unmappable_chars?: number
    renamed_columns?: { from: string, to: string }[]
    attributes_dropped?: boolean
    prefixed_values?: number
    mixed_srid?: number[]
}

/** One item of GET /exports and GET /exports/:uid */
export interface DataExportRecord {
    uid: string
    status: DataExportStatus
    request: DataExportRequest
    /** Source name (schema.table for a table, the layer's name for a layer; null for a query) */
    source_name: string | null
    format: DataExportFormat
    /** File name for the download */
    file_name: string | null
    file_size: number | null
    row_count: number | null
    warnings: DataExportWarnings | null
    error: DataExportError | null
    created_at: string
    updated_at: string
    started_at: string | null
    finished_at: string | null
    /** Deadline for downloading the file (succeeded only; data_export.ttl_hours) */
    expires_at: string | null
    progress: DataExportProgress | null
}

const FILTER_MAX = 20
/** Maximum number of regions in an area */
const REGIONS_MAX = 100
const COLUMNS_MAX = 1600
const NAME_MAX = 256
/** Maximum SRID in PostGIS (SRID_USR_MAX) */
const SRID_MAX = 998999

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Validates source (shape only). Returns a message on failure. */
const parseSource = (source: unknown): DataExportSource | string => {
    if (!isPlainObject(source) || !(DATA_EXPORT_SOURCE_KINDS as unknown[]).includes(source.kind)) { return "source.kind" }
    if (source.kind === "query") {
        if (typeof source.sql !== "string" || !source.sql.trim() || source.sql.length > QUERY_SQL_MAX_LENGTH) { return "source.sql" }
        const sp = source.search_path
        if (sp !== undefined && sp !== null && (!Array.isArray(sp) || sp.length > QUERY_SEARCH_PATH_MAX || !sp.every(s => typeof s === "string"))) {
            return "source.search_path"
        }
        return { kind: "query", sql: source.sql, ...(sp ? { search_path: sp as string[] } : {}) }
    }
    if (source.kind === "layer") {
        if (typeof source.layer_uid !== "string" || !UID_RE.test(source.layer_uid)) { return "source.layer_uid" }
        return { kind: "layer", layer_uid: source.layer_uid }
    }
    if (typeof source.table_uid !== "string" || !UID_RE.test(source.table_uid)) { return "source.table_uid" }
    if (source.filter !== undefined && (!Array.isArray(source.filter) || source.filter.length > FILTER_MAX)) { return "source.filter" }
    if (source.sort !== undefined && source.sort !== null && (typeof source.sort !== "string" || source.sort.length > NAME_MAX)) { return "source.sort" }
    if (source.dir !== undefined && !["asc", "desc"].includes(source.dir as string)) { return "source.dir" }
    if (source.columns !== undefined && (!Array.isArray(source.columns) || source.columns.length === 0 || source.columns.length > COLUMNS_MAX
        || !source.columns.every(c => typeof c === "string" && c.length > 0 && c.length <= NAME_MAX))) {
        return "source.columns"
    }
    return {
        kind: "table",
        table_uid: source.table_uid,
        ...(source.filter !== undefined ? { filter: source.filter as RowsFilter[] } : {}),
        ...(source.sort ? { sort: source.sort as string } : {}),
        ...(source.dir !== undefined ? { dir: source.dir as RowsSortDir } : {}),
        ...(source.columns !== undefined ? { columns: [...new Set(source.columns as string[])] } : {}),
    }
}

/** Validates area (shape only; the API checks that the master and regions exist). Returns a message on failure. */
const parseArea = (area: unknown): DataExportArea | string => {
    if (!isPlainObject(area)) { return "area" }
    if (area.kind === "bbox") {
        const boxes = ParseLonLatBoxes(area.boxes)
        return boxes ? { kind: "bbox", boxes } : "area.boxes"
    }
    if (area.kind !== "region") { return "area.kind" }
    if (typeof area.master !== "string" || !area.master || area.master.length > NAME_MAX) { return "area.master" }
    const regions = area.regions
    if (!Array.isArray(regions) || !regions.length || regions.length > REGIONS_MAX
        || !regions.every(r => isPlainObject(r) && typeof r.level === "string" && r.level.length > 0 && r.level.length <= NAME_MAX
            && typeof r.code === "string" && r.code.length > 0 && r.code.length <= NAME_MAX)) {
        return "area.regions"
    }
    const unique = new Map((regions as DataExportRegion[]).map(r => [`${r.level}\0${r.code}`, { level: r.level, code: r.code }]))
    return { kind: "region", master: area.master, regions: [...unique.values()] }
}

/**
 * Validates the body of POST /exports (shape only; the API matches column names and filter values against the columns readable with the effective role).
 * The shape of each filter is left to the same validation as the table view (BuildRowsPlan); here only that it is an array within the limit is checked.
 */
export const ParseDataExportRequest = (data: unknown): { ok: true, request: DataExportRequest } | { ok: false, message: string } => {
    if (!isPlainObject(data)) { return { ok: false, message: "body must be an object" } }
    const { source, format, options } = data
    if (!(DATA_EXPORT_FORMATS as readonly unknown[]).includes(format)) { return { ok: false, message: "format" } }
    const parsedSource = parseSource(source)
    if (typeof parsedSource === "string") { return { ok: false, message: parsedSource } }
    const parsedArea = data.area === undefined || data.area === null ? null : parseArea(data.area)
    if (typeof parsedArea === "string") { return { ok: false, message: parsedArea } }
    if (options !== undefined && !isPlainObject(options)) { return { ok: false, message: "options" } }
    const geometryColumn = options?.geometry_column
    if (geometryColumn !== undefined && (typeof geometryColumn !== "string" || !geometryColumn || geometryColumn.length > NAME_MAX)) {
        return { ok: false, message: "options.geometry_column" }
    }
    const locale = options?.locale
    if (locale !== undefined && (typeof locale !== "string" || !DATA_EXPORT_LOCALE_RE.test(locale))) { return { ok: false, message: "options.locale" } }
    const coordinates = options?.coordinates
    if (coordinates !== undefined && (!(DATA_EXPORT_COORDINATES as readonly unknown[]).includes(coordinates) || !DATA_EXPORT_TABLE_FORMATS.includes(format as DataExportFormat))) {
        return { ok: false, message: "options.coordinates" }
    }
    const srid = options?.srid
    if (srid !== undefined && (typeof srid !== "number" || !Number.isInteger(srid) || srid <= 0 || srid > SRID_MAX)) { return { ok: false, message: "options.srid" } }
    const header = options?.header
    if (header !== undefined && !(DATA_EXPORT_HEADERS as readonly unknown[]).includes(header)) { return { ok: false, message: "options.header" } }
    const encoding = options?.encoding
    if (encoding !== undefined && (!(DATA_EXPORT_ENCODINGS as readonly unknown[]).includes(encoding) || !DATA_EXPORT_ENCODING_FORMATS.includes(format as DataExportFormat))) {
        return { ok: false, message: "options.encoding" }
    }
    const splitLayout = options?.split_layout
    if (splitLayout !== undefined && (!(DATA_EXPORT_SPLIT_LAYOUTS as readonly unknown[]).includes(splitLayout) || format !== "filegdb")) {
        return { ok: false, message: "options.split_layout" }
    }
    const picked: DataExportOptions = {
        ...(geometryColumn !== undefined ? { geometry_column: geometryColumn } : {}),
        ...(locale !== undefined ? { locale: locale as DataExportLocale } : {}),
        ...(coordinates !== undefined ? { coordinates: coordinates as DataExportCoordinates } : {}),
        ...(srid !== undefined ? { srid } : {}),
        ...(header !== undefined ? { header: header as DataExportHeader } : {}),
        ...(encoding !== undefined ? { encoding: encoding as DataExportEncoding } : {}),
        ...(splitLayout !== undefined ? { split_layout: splitLayout as DataExportSplitLayout } : {}),
    }
    return {
        ok: true,
        request: {
            source: parsedSource,
            ...(parsedArea ? { area: parsedArea } : {}),
            format: format as DataExportFormat,
            ...(Object.keys(picked).length ? { options: picked } : {}),
        },
    }
}

/** Validates the body of POST /exports/regions/:master/:level (shape only; source uses the same validation as POST /exports) */
export const ParseDataExportRegionCountRequest = (data: unknown): { ok: true, request: DataExportRegionCountRequest } | { ok: false, message: string } => {
    if (!isPlainObject(data)) { return { ok: false, message: "body must be an object" } }
    const source = parseSource(data.source)
    if (typeof source === "string") { return { ok: false, message: source } }
    const geometryColumn = data.geometry_column
    if (geometryColumn !== undefined && (typeof geometryColumn !== "string" || !geometryColumn || geometryColumn.length > NAME_MAX)) {
        return { ok: false, message: "geometry_column" }
    }
    if (!(DATA_EXPORT_REGION_COUNT_PHASES as readonly unknown[]).includes(data.phase)) { return { ok: false, message: "phase" } }
    return {
        ok: true,
        request: { source, ...(geometryColumn !== undefined ? { geometry_column: geometryColumn } : {}), phase: data.phase as DataExportRegionCountPhase },
    }
}
