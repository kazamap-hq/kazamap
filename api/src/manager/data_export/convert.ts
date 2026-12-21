import { createReadStream, createWriteStream, mkdirSync, rmSync } from "node:fs"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import type { DuckDBConnection } from "@duckdb/node-api"
import {
    DATA_EXPORT_CELL_LIMIT_FORMATS, DATA_EXPORT_TABLE_FORMATS, DATA_EXPORT_WGS84_FORMATS, DataExportCoordinates, DataExportEncoding, DataExportFormat, DataExportLocale,
    DataExportSplitLayout, DataExportWarnings,
} from "kazamap-shared/types/data_export"
import { CSV_LINE_OPTIONS, OpenIngestDuckDB } from "@src/manager/ingest/duckdb"
import { CountCp932Unmappable, EncodeCp932, TranscodeFileToCp932 } from "./cp932"
import type { ExportColumn } from "./pg_read"
import { WriteXlsxParts } from "./zip"

// Second stage of a data export: writes the CSV read from PG into the requested format with DuckDB (spatial = GDAL, excel). Runs in a
// child process (worker/ingest_child.ts).
// Does not touch the DB, Redis or settings (same boundary as the import child). DuckDB can only read and write inside this export's temp
// directory (the sandbox in duckdb.ts). Formats the bundled GDAL cannot write (CP932 Shapefile, MapInfo, SpatiaLite, GPX, DXF) are
// written as a GPKG, and the parent finishes them with ogr2ogr (finish.ts).
//
// SECURITY (SQL construction): column names (from user tables: column names and display names) become DuckDB identifiers through ident(),
// and file paths become string literals through literal(). Paths are only ones the parent created under the temp directory (a fixed name,
// or a table name that went through SanitizeExportName). Values never enter the SQL (they are read from the CSV). Coordinate systems
// become string literals through literal() ("EPSG:6677", or the srtext of spatial_ref_sys in the user's DB; see pg_read.ts). SRIDs are
// inlined only as numbers, after checking that they are integers.

type ShapeKind = "point" | "line" | "polygon"

/** Parent -> child. */
export interface ChildExportInput {
    type: "export"
    workDir: string
    /** The CSV read from PG (headers c1, c2, ...; FORCE_QUOTE separates NULL from the empty string). */
    csvFile: string
    columns: ExportColumn[]
    format: DataExportFormat
    /** Number of rows in the CSV (used to split xlsx sheets). */
    rowCount: number
    /** Coordinate system of the geometry column (srs in pg_read.ts; null if unknown or no geometry is written). */
    srs: string | null
    /** Coordinate system to write (options.srid; the original one when omitted). */
    targetSrid: number | null
    /** The CSV ends with a per-row SRID column (sridColumn in pg_read.ts; for query results whose SRID is not fixed by the type). The child decides coordinate systems from the CSV. */
    sridColumn: boolean
    /** Coordinate systems of per-row SRIDs that cannot be written as "EPSG:<SRID>" (srsBySrid in pg_read.ts). */
    srsBySrid: Record<string, string>
    locale: DataExportLocale
    encoding: DataExportEncoding
    coordinates: DataExportCoordinates | null
    /** How to split into points, lines and polygons (FileGDB). */
    splitLayout: DataExportSplitLayout
    /** Name inside the file (GeoPackage layer name, Shapefile file name, ...). Already sanitized by the parent. */
    baseName: string
    /** Directory for the files written in the format (the parent zips them, or uses a single file as it is). */
    filesDir: string
    /** Directory for the GPKG files handed to ogr2ogr. */
    ogrDir: string
    memoryLimit?: string
}

/** A GPKG handed to ogr2ogr (a file name inside ogrDir). kind is the kind when split into points, lines and polygons; multiPoint tells whether points were made multi-points. */
export interface ExportIntermediate {
    file: string
    kind: ShapeKind | null
    multiPoint: boolean
}

/** Child -> parent. */
export interface ChildExportResult {
    warnings: Omit<DataExportWarnings, "dropped_geometry_columns" | "renamed_columns">
    intermediates: ExportIntermediate[]
}

/** Maximum characters in an Excel cell. */
const CELL_MAX_CHARS = 32767
/** Maximum rows in one xlsx sheet (excluding the header row). */
const XLSX_SHEET_ROWS = 1048575
/** Digits Excel can hold exactly (numbers over 15 digits become text cells). */
const EXCEL_DIGITS = 15

const literal = (s: string) => `'${s.replaceAll("'", "''")}'`
const ident = (s: string) => `"${s.replaceAll("\"", "\"\"")}"`

/** Replaces characters that cannot be used in a name inside the file (path separators, control characters, ...) with _. Returns "export" if nothing is left. */
export const SanitizeExportName = (name: string): string => {
    const s = name.normalize("NFC").replace(/[^\p{L}\p{N}_-]/gu, "_").replace(/^[_-]+/, "").slice(0, 60)
    return s || "export"
}

/** Maximum column name length of dBASE (Shapefile .dbf), in bytes. */
const DBF_NAME_BYTES = 10
/** Maximum column name length of MapInfo, in characters. */
const TAB_NAME_CHARS = 31
/** Formats where column names become XML element names or attributes. */
const XML_NAME_FORMATS: DataExportFormat[] = ["gpx", "kml", "gml"]
/** Rough length limit for XML names (there is no real rule; overly long column names are cut). */
const XML_NAME_CHARS = 200
/** Keeps only characters usable in an XML name (: is not used because it means a namespace). The first character must be a letter or _. */
const xmlName = (s: string) => {
    const name = s.replace(/[^\p{L}\p{N}_.-]/gu, "_")
    return /^[\p{L}_]/u.test(name) ? name : `_${name}`
}

/**
 * Fits headers to the column name rules of the format. Returns the changed headers in renamed (duplicates get "_2", ...).
 * - Shapefile: cut at a character boundary to fit 10 bytes (in the file's encoding). GDAL would cut by bytes, which breaks Japanese
 *   column names in the middle of a UTF-8 character.
 * - MapInfo (UTF-8): only alphanumerics and _. GDAL 3.6 has no UTF-8 charset and writes Neutral, so it would turn Japanese column names
 *   into broken bytes. If no alphanumerics are left, column_<number>.
 * - GPX, KML, GML: only characters usable in an XML name (letters, digits, _, -, .), with _ prepended unless the first character is a
 *   letter or _. GDAL puts column names into element names and attributes as they are, so a name containing < or " would produce broken
 *   XML and could inject other elements.
 */
export const FitExportHeaders = (columns: ExportColumn[], format: DataExportFormat, encoding: DataExportEncoding): { columns: ExportColumn[], renamed: { from: string, to: string }[] } => {
    const asciiTab = format === "tab" && encoding === "utf8"
    const xml = XML_NAME_FORMATS.includes(format)
    if (format !== "shp" && !asciiTab && !xml) { return { columns, renamed: [] } }
    const bytes = (s: string) => encoding === "cp932" ? EncodeCp932(s).bytes.length : Buffer.byteLength(s)
    const fit = (s: string, max: number) => {
        if (asciiTab || xml) { return [...s].slice(0, max).join("") }
        let out = ""
        for (const ch of s) {
            if (bytes(out + ch) > max) { break }
            out += ch
        }
        return out
    }
    const max = asciiTab ? TAB_NAME_CHARS : xml ? XML_NAME_CHARS : DBF_NAME_BYTES
    const used = new Set<string>()
    const renamed: { from: string, to: string }[] = []
    let n = 0
    const fitted = columns.map(c => {
        if (c.geometry) { return c }
        n++
        const from = c.headers[0]
        const ascii = from.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "")
        const base = xml ? xmlName(from) : !asciiTab ? from : /[A-Za-z0-9]/.test(ascii) ? ascii : `column_${n}`
        let to = fit(base, max)
        for (let i = 2; used.has(to.toLowerCase()); i++) { to = `${fit(base, max - String(i).length - 1)}_${i}` }
        used.add(to.toLowerCase())
        if (to !== from) { renamed.push({ from, to }) }
        return { ...c, headers: [to] }
    })
    return { columns: fitted, renamed }
}

/** Offset at the end of a timestamptz text (+09, +05:30, -03:00:00). */
const TZ_OFFSET_RE = "[+-]\\d{2}(:\\d{2}){0,2}$"
const NUMERIC_RE = /^numeric\((\d+),(\d+)\)$/

/** Groups of formats that map types the same way. */
type CastFamily = "text" | "spreadsheet" | "parquet" | "json" | "gdal"
const castFamily = (format: DataExportFormat): CastFamily =>
    ["csv", "tsv"].includes(format) ? "text"
        : DATA_EXPORT_CELL_LIMIT_FORMATS.includes(format) ? "spreadsheet"
            : ["parquet", "geoparquet"].includes(format) ? "parquet"
                : format === "json" ? "json" : "gdal"

/**
 * Expression that casts a CSV string (all_varchar) to the type that suits the format.
 * - CSV and TSV keep PG's notation (only booleans become true / false; dates and times use the DateStyle ISO notation).
 * - xlsx and ODS use cell dates for dates and times (timestamptz is the wall-clock time of the PG session's TimeZone, with the offset removed).
 * - Parquet uses a timestamp type for timestamptz (held in UTC); json / jsonb become JSON.
 * - JSON uses typed numbers, booleans and dates; timestamptz keeps its text (the offset is kept); json / jsonb become nested JSON.
 * - Geospatial formats use GDAL dates for dates and datetimes. Shapefile datetimes (dBASE has no time), times and timestamptz stay
 *   strings (the offset is kept).
 * - Numbers: a numeric with a fixed precision becomes DECIMAL (up to 38 digits); a numeric without one is a string for text formats and DOUBLE otherwise.
 * Values that cannot be represented (infinity, dates before the common era, ...) become NULL through TRY_CAST (numbers count as
 * invalid_values). For xlsx and ODS, values Excel cannot represent (dates before 1900 or after 9999, NaN, infinity) also become NULL.
 */
export const ExportCastExpr = (column: ExportColumn, ref: string, format: DataExportFormat): string => {
    const expr = castExpr(column, ref, format)
    if (castFamily(format) !== "spreadsheet" || !expr.startsWith("TRY_CAST(")) { return expr }
    if (/ AS (DATE|TIMESTAMP)\)$/.test(expr)) { return `TRY_CAST(CASE WHEN year(${expr}) BETWEEN 1900 AND 9999 THEN ${expr} END AS ${/ AS (DATE|TIMESTAMP)\)$/.exec(expr)![1]})` }
    if (/ AS (FLOAT|DOUBLE)\)$/.test(expr)) { return `TRY_CAST(CASE WHEN isfinite(${expr}) THEN ${expr} END AS ${/ AS (FLOAT|DOUBLE)\)$/.exec(expr)![1]})` }
    return expr
}

const castExpr = (column: ExportColumn, ref: string, format: DataExportFormat): string => {
    const t = column.pgType
    const family = castFamily(format)
    if (column.geometry) { return `ST_GeomFromHEXWKB(substr(${ref}, 3))` }
    if (t === "boolean") { return `CASE ${ref} WHEN 't' THEN true WHEN 'f' THEN false END` }
    if (family === "text") { return ref }
    if (t === "smallint" || t === "integer") { return `TRY_CAST(${ref} AS INTEGER)` }
    if (t === "bigint") { return `TRY_CAST(${ref} AS BIGINT)` }
    if (t === "real") { return `TRY_CAST(${ref} AS FLOAT)` }
    if (t === "double precision" || t === "numeric") { return `TRY_CAST(${ref} AS DOUBLE)` }
    const numeric = NUMERIC_RE.exec(t)
    if (numeric) { return Number(numeric[1]) <= 38 ? `TRY_CAST(${ref} AS DECIMAL(${Number(numeric[1])}, ${Number(numeric[2])}))` : `TRY_CAST(${ref} AS DOUBLE)` }
    if (t === "date") { return `TRY_CAST(${ref} AS DATE)` }
    if ((t === "json" || t === "jsonb") && (family === "parquet" || family === "json")) { return `TRY_CAST(${ref} AS JSON)` }
    if (/^timestamp(\(\d\))? without time zone$/.test(t)) {
        return format === "shp" ? ref : `TRY_CAST(${ref} AS TIMESTAMP)`
    }
    if (/^timestamp(\(\d\))? with time zone$/.test(t)) {
        if (family === "spreadsheet") { return `TRY_CAST(regexp_replace(${ref}, '${TZ_OFFSET_RE}', '') AS TIMESTAMP)` }
        return family === "parquet" ? `TRY_CAST(${ref} AS TIMESTAMPTZ)` : ref
    }
    if (/^time(\(\d\))? without time zone$/.test(t)) {
        return family === "spreadsheet" || family === "parquet" ? `TRY_CAST(${ref} AS TIME)` : ref
    }
    return ref
}

/** Expression that reads the CSV (everything as strings; an unquoted empty value is NULL and "" is the empty string). */
const readCsvSql = (input: ChildExportInput) => {
    const columns = [...input.columns, ...input.sridColumn ? [null] : []].map((_c, i) => `${literal(`c${i + 1}`)}: 'VARCHAR'`).join(", ")
    return `read_csv(${literal(input.csvFile)}, header = true, all_varchar = true, allow_quoted_nulls = false, delim = ',', quote = '"', escape = '"', `
        + `columns = {${columns}}, ${CSV_LINE_OPTIONS.join(", ")})`
}

const refOf = (i: number) => ident(`c${i + 1}`)
const geometryIndex = (input: ChildExportInput) => input.columns.findIndex(c => c.geometry)
/** The original geometry (before the coordinate system is changed). */
const geometryRef = (input: ChildExportInput) => {
    const i = geometryIndex(input)
    return i < 0 ? null : `ST_GeomFromHEXWKB(substr(${refOf(i)}, 3))`
}

/** Coordinate systems found through the per-row SRIDs (input.sridColumn), most rows first. RunExportConvert reads the CSV first to decide them. */
interface RowSources {
    sources: { srid: number, srs: string }[]
    /** There are rows with SRID 0. */
    unknown: boolean
}

/**
 * Coordinate system plan: formats fixed to 4326 and latlon coordinates use 4326; others use options.srid or stay as the original.
 * If the original coordinate system is unknown, the geometry is written unchanged without a coordinate system (unknown_srid).
 * Per-row SRIDs (query results) are transformed per SRID. If no target coordinate system is set, everything is aligned to the most
 * common SRID (mixed_srid). Rows with SRID 0 are not transformed.
 */
const crsPlan = (input: ChildExportInput, rows: RowSources | null = null) => {
    const wgs84 = DATA_EXPORT_WGS84_FORMATS.includes(input.format) || input.coordinates === "latlon"
    const target = wgs84 ? "EPSG:4326" : input.targetSrid && Number.isInteger(input.targetSrid) && input.targetSrid > 0 ? `EPSG:${input.targetSrid}` : null
    const transformFrom = (source: string, to: string) => (e: string) => `ST_Transform(${e}, ${literal(source)}, ${literal(to)}, always_xy := true)`
    if (input.sridColumn) {
        const out = rows?.sources.length ? target ?? rows.sources[0].srs : null
        const branches = out ? rows!.sources.filter(s => s.srs !== out) : []
        const ref = refOf(input.columns.length)
        const transform = branches.length
            ? (e: string) => `CASE TRY_CAST(${ref} AS INTEGER) ${branches.map(s => `WHEN ${Math.trunc(s.srid)} THEN ${transformFrom(s.srs, out!)(e)}`).join(" ")} ELSE ${e} END`
            : (e: string) => e
        return { transform, out }
    }
    const source = input.srs
    const transform = source && target && target !== source ? transformFrom(source, target) : (e: string) => e
    const out = source ? target ?? source : null
    return { transform, out }
}

/** Counts the per-row SRIDs (input.sridColumn), only for rows that have a geometry. */
const scanRowSources = async (conn: DuckDBConnection, input: ChildExportInput): Promise<RowSources | null> => {
    const i = geometryIndex(input)
    if (!input.sridColumn || i < 0) { return null }
    const rows = (await conn.runAndReadAll(`SELECT TRY_CAST(${refOf(input.columns.length)} AS INTEGER) AS s, count(*)::BIGINT AS n FROM ${readCsvSql(input)}
        WHERE ${refOf(i)} IS NOT NULL GROUP BY 1 ORDER BY n DESC, s`)).getRowObjectsJS()
    const srids = rows.map(r => Number(r.s ?? 0))
    return {
        sources: srids.filter(s => Number.isInteger(s) && s > 0).map(s => ({ srid: s, srs: input.srsBySrid[String(s)] ?? `EPSG:${s}` })),
        unknown: srids.some(s => !(s > 0)),
    }
}

/** GDAL's SRS option. KML gets OGC:CRS84 (lon/lat order): with EPSG:4326 GDAL reads the axes as lat/lon and swaps them. */
const gdalSrsOption = (srs: string | null, format: DataExportFormat) =>
    !srs ? "" : `, SRS ${literal(format === "kml" && srs === "EPSG:4326" ? "OGC:CRS84" : srs)}`

/** Whether this is a text column (one that is not cast to the format's type). */
const isTextColumn = (c: ExportColumn, i: number, input: ChildExportInput) => !c.geometry && ExportCastExpr(c, refOf(i), input.format) === refOf(i)

/** Whether the column can hold numbers over 15 digits (xlsx). */
const isWideNumber = (c: ExportColumn) => c.pgType === "bigint" || c.pgType === "numeric" || NUMERIC_RE.test(c.pgType)

/** Significant digits of a number (digits excluding the sign, the decimal point and leading or trailing zeros). */
const significantDigits = (ref: string) =>
    `length(regexp_replace(regexp_replace(${ref}, '[^0-9]', '', 'g'), '^0+|0+$', '', 'g'))`

/** Expressions for the coordinate columns of tabular formats. latlon yields two. */
const coordinateExprs = (g: string, coordinates: DataExportCoordinates, format: DataExportFormat): string[] => {
    if (coordinates === "latlon") {
        const point = `ST_GeometryType(${g})::VARCHAR = 'POINT'`
        return [`CASE WHEN ${point} THEN ST_Y(${g}) END`, `CASE WHEN ${point} THEN ST_X(${g}) END`]
    }
    if (coordinates === "wkt") { return [`ST_AsText(${g})`] }
    if (coordinates === "wkb") { return [`ST_AsHEXWKB(${g})`] }
    return [format === "json" ? `ST_AsGeoJSON(${g})::JSON` : `ST_AsGeoJSON(${g})`]
}

/** Counts before writing: invalid_values, columns with numbers over 15 digits, the cell limit, and rows that are not points for latlon (reads the CSV once). */
const scanStats = async (conn: DuckDBConnection, input: ChildExportInput, rows: RowSources | null) => {
    const aggs: { key: string, sql: string }[] = []
    const spreadsheet = DATA_EXPORT_CELL_LIMIT_FORMATS.includes(input.format)
    const { transform } = crsPlan(input, rows)
    input.columns.forEach((c, i) => {
        const ref = refOf(i)
        const expr = ExportCastExpr(c, ref, input.format)
        if (c.geometry) {
            if (!input.coordinates) { return }
            const g = transform(expr)
            if (input.coordinates === "latlon") {
                aggs.push({ key: "non_point", sql: `count(*) FILTER (WHERE ${ref} IS NOT NULL AND ST_GeometryType(${expr})::VARCHAR <> 'POINT')` })
            } else if (spreadsheet) {
                aggs.push({ key: "emptied", sql: `count(*) FILTER (WHERE length(${coordinateExprs(g, input.coordinates, input.format)[0]}) > ${CELL_MAX_CHARS})` })
            }
            return
        }
        if (expr.startsWith("TRY_CAST(")) {
            aggs.push({ key: "invalid", sql: `count(*) FILTER (WHERE ${ref} IS NOT NULL AND (${expr}) IS NULL)` })
        }
        if (input.format === "xlsx" && isWideNumber(c)) {
            aggs.push({ key: `wide:${i}`, sql: `coalesce(bool_or(${significantDigits(ref)} > ${EXCEL_DIGITS}), false)` })
        }
        if (spreadsheet && isTextColumn(c, i, input)) {
            aggs.push({ key: "truncated", sql: `count(*) FILTER (WHERE length(${ref}) > ${CELL_MAX_CHARS})` })
        }
        if (input.format === "gpx" && isTextColumn(c, i, input)) {
            aggs.push({ key: "prefixed", sql: `count(*) FILTER (WHERE starts_with(${ref}, '<'))` })
        }
    })
    const stats = { invalid: 0, nonPoint: 0, emptied: 0, truncated: 0, prefixed: 0, wide: new Set<number>() }
    if (!aggs.length) { return stats }
    const row = (await conn.runAndReadAll(`SELECT ${aggs.map((a, i) => `${a.sql} AS ${ident(`a${i}`)}`).join(", ")} FROM ${readCsvSql(input)}`)).getRowObjectsJS()[0] ?? {}
    aggs.forEach((a, i) => {
        const v = row[`a${i}`]
        if (a.key.startsWith("wide:")) {
            if (v === true) { stats.wide.add(Number(a.key.slice(5))) }
            return
        }
        const n = Number(v ?? 0)
        if (a.key === "invalid") { stats.invalid += n }
        else if (a.key === "non_point") { stats.nonPoint += n }
        else if (a.key === "emptied") { stats.emptied += n }
        else if (a.key === "truncated") { stats.truncated += n }
        else if (a.key === "prefixed") { stats.prefixed += n }
    })
    return stats
}

interface SelectOptions {
    /** Replaces the geometry expression (ST_Multi and the like; applied after the coordinate system transform). */
    geometryExpr?: (g: string) => string
    where?: string
    /** Write only the geometry (DXF). */
    geometryOnly?: boolean
    /** Columns written as text cells in xlsx (numbers over 15 digits). */
    textColumns?: Set<number>
    limit?: { count: number, offset: number }
    /** Per-row SRIDs (scanRowSources). */
    rows?: RowSources | null
}

/** The SELECT that is written. */
const selectRowsSql = (input: ChildExportInput, options: SelectOptions = {}) => {
    const { transform, out } = crsPlan(input, options.rows)
    const tableFormat = DATA_EXPORT_TABLE_FORMATS.includes(input.format)
    const spreadsheet = DATA_EXPORT_CELL_LIMIT_FORMATS.includes(input.format)
    const exprs = input.columns.flatMap((c, i) => {
        const ref = refOf(i)
        const expr = ExportCastExpr(c, ref, input.format)
        if (c.geometry) {
            const g = transform(expr)
            if (tableFormat) {
                if (!input.coordinates) { return [] }
                return coordinateExprs(g, input.coordinates, input.format).map((e, k) => {
                    const cell = spreadsheet && input.coordinates !== "latlon" ? `CASE WHEN length(${e}) > ${CELL_MAX_CHARS} THEN NULL ELSE ${e} END` : e
                    return `${cell} AS ${ident(c.headers[k])}`
                })
            }
            let geom = options.geometryExpr ? options.geometryExpr(g) : g
            // For GeoParquet, giving the GEOMETRY type a coordinate system puts crs in the geo metadata (without it, readers assume CRS84).
            if (input.format === "geoparquet" && out && /^[A-Z]+:\d+$/.test(out)) { geom = `(${geom})::GEOMETRY(${literal(out)})` }
            return [`${geom} AS ${ident(c.headers[0])}`]
        }
        if (options.geometryOnly) { return [] }
        if (options.textColumns?.has(i)) { return [`${ref} AS ${ident(c.headers[0])}`] }
        if (spreadsheet && isTextColumn(c, i, input)) { return [`left(${ref}, ${CELL_MAX_CHARS}) AS ${ident(c.headers[0])}`] }
        // GPX: GDAL embeds values starting with < as XML (it fails on broken XML), so a leading space is added to keep them as text.
        if (input.format === "gpx" && isTextColumn(c, i, input)) { return [`CASE WHEN starts_with(${ref}, '<') THEN ' ' || ${ref} ELSE ${ref} END AS ${ident(c.headers[0])}`] }
        return [`${expr} AS ${ident(c.headers[0])}`]
    })
    return `SELECT ${exprs.join(", ")} FROM ${readCsvSql(input)}`
        + (options.where ? ` WHERE ${options.where}` : "")
        + (options.limit ? ` LIMIT ${Math.trunc(options.limit.count)} OFFSET ${Math.trunc(options.limit.offset)}` : "")
}

/** Copies with a BOM at the start (CSV and TSV are written as UTF-8 with a BOM). */
const withBom = async (src: string, dst: string) => {
    const out = createWriteStream(dst)
    out.write(Buffer.from([0xef, 0xbb, 0xbf]))
    await pipeline(createReadStream(src), out)
}

const SHAPE_KINDS: Record<ShapeKind, string[]> = {
    point: ["POINT", "MULTIPOINT"],
    line: ["LINESTRING", "MULTILINESTRING"],
    polygon: ["POLYGON", "MULTIPOLYGON"],
}

/**
 * Decides which kinds to write separately from the row counts per geometry kind. Kinds not in kinds (GeometryCollection, polygons for
 * GPX, ...) are dropped and counted. Rows without a geometry go into the first kind (includeNull) or are dropped and counted.
 */
const splitByKind = async (conn: DuckDBConnection, input: ChildExportInput, kinds: Partial<Record<ShapeKind, string[]>>, includeNull: boolean) => {
    const g = geometryRef(input)!
    const stats = (await conn.runAndReadAll(`SELECT ST_GeometryType(${g})::VARCHAR AS t, count(*)::BIGINT AS n FROM ${readCsvSql(input)} GROUP BY 1`)).getRowObjectsJS()
        .map(r => ({ type: r.t === null ? null : String(r.t), n: Number(r.n) }))
    const present = (Object.keys(kinds) as ShapeKind[]).filter(k => stats.some(s => s.type && kinds[k]!.includes(s.type)))
    const known = Object.values(kinds).flat()
    const skipped = stats.filter(s => s.type ? !known.includes(s.type) : !includeNull).reduce((sum, s) => sum + s.n, 0)
    const parts: { kind: ShapeKind | null, where: string, multiPoint: boolean }[] = present.map((kind, i) => ({
        kind,
        where: `ST_GeometryType(${g})::VARCHAR IN (${kinds[kind]!.map(literal).join(", ")})${includeNull && i === 0 ? ` OR ${g} IS NULL` : ""}`,
        // Point Shapefile and FileGDB cannot mix points and multi-points. If there is any multi-point, all become multi-points.
        multiPoint: kind === "point" && stats.some(s => s.type === "MULTIPOINT"),
    }))
    // If there is no kind at all (only rows without a geometry), those rows go into one file.
    if (!parts.length && includeNull) { parts.push({ kind: null, where: `${g} IS NULL`, multiPoint: false }) }
    return { parts, skipped, split: present.length > 1 ? present : null }
}

const SHP_KINDS = SHAPE_KINDS
const GPX_KINDS: Partial<Record<ShapeKind, string[]>> = { point: ["POINT"], line: ["LINESTRING", "MULTILINESTRING"] }

/** GDAL GEOMETRY_TYPE per kind for Shapefile and FileGDB (lines and polygons are made multi). */
const geometryType = (kind: ShapeKind, multiPoint: boolean) => kind === "point" ? (multiPoint ? "MULTIPOINT" : "POINT") : kind === "line" ? "MULTILINESTRING" : "MULTIPOLYGON"
const toType = (kind: ShapeKind, multiPoint: boolean) => kind === "point" && !multiPoint ? undefined : (e: string) => `ST_Multi(${e})`

/** The main writer. Returns the warnings counted by the child and the GPKG files handed to ogr2ogr. */
const writeFormat = async (conn: DuckDBConnection, input: ChildExportInput, conv: string): Promise<ChildExportResult> => {
    const rows = await scanRowSources(conn, input)
    const { out } = crsPlan(input, rows)
    const srs = gdalSrsOption(out, input.format)
    const selectSql = (options: SelectOptions = {}) => selectRowsSql(input, { ...options, rows })
    const base = input.baseName
    const file = (ext: string) => path.join(input.filesDir, `${base}.${ext}`)
    const gdal = async (sql: string, target: string, driver: string, extra = "") =>
        conn.run(`COPY (${sql}) TO ${literal(target)} (FORMAT GDAL, DRIVER ${literal(driver)}${srs}${extra})`)
    const intermediate = async (sql: string, name: string, kind: ShapeKind | null = null, multiPoint = false): Promise<ExportIntermediate> => {
        await gdal(sql, path.join(input.ogrDir, `${name}.gpkg`), "GPKG")
        return { file: `${name}.gpkg`, kind, multiPoint }
    }
    const stats = await scanStats(conn, input, rows)
    const warnings: ChildExportResult["warnings"] = {
        ...(rows && rows.sources.length + (rows.unknown ? 1 : 0) > 1 ? { mixed_srid: [...rows.sources.map(s => s.srid), ...rows.unknown ? [0] : []] } : {}),
        ...(rows && !rows.sources.length ? { unknown_srid: true } : {}),
        ...(stats.invalid ? { invalid_values: stats.invalid } : {}),
        ...(stats.nonPoint ? { non_point_rows: stats.nonPoint } : {}),
        ...(stats.emptied ? { emptied_cells: stats.emptied } : {}),
        ...(stats.truncated ? { truncated_cells: stats.truncated } : {}),
        ...(stats.prefixed ? { prefixed_values: stats.prefixed } : {}),
        ...(stats.wide.size ? { text_number_columns: [...stats.wide].map(i => input.columns[i].headers[0]) } : {}),
    }
    const intermediates: ExportIntermediate[] = []
    const cp932 = input.encoding === "cp932"

    switch (input.format) {
        case "csv":
        case "tsv": {
            const tmp = path.join(conv, "data.txt")
            await conn.run(`COPY (${selectSql()}) TO ${literal(tmp)} (FORMAT csv, HEADER true, DELIM ${literal(input.format === "tsv" ? "\t" : ",")})`)
            if (cp932) {
                const unmappable = await TranscodeFileToCp932(tmp, file(input.format))
                if (unmappable) { warnings.unmappable_chars = unmappable }
            } else {
                await withBom(tmp, file(input.format))
            }
            break
        }
        case "xlsx": {
            // Past the row limit, each chunk is written to its own xlsx, then merged into the sheets of one file.
            const sheets = Math.max(1, Math.ceil(input.rowCount / XLSX_SHEET_ROWS))
            const parts: string[] = []
            for (let k = 0; k < sheets; k++) {
                const part = path.join(conv, `part${k + 1}.xlsx`)
                const limit = sheets > 1 ? { count: XLSX_SHEET_ROWS, offset: k * XLSX_SHEET_ROWS } : undefined
                await conn.run(`COPY (${selectSql({ textColumns: stats.wide, limit })}) TO ${literal(part)} (FORMAT xlsx, HEADER true)`)
                parts.push(part)
            }
            const replaced = await WriteXlsxParts(parts, file("xlsx"), input.locale)
            if (!replaced) { console.warn("[DataExport]", "xlsx date formats were not found in styles.xml (the excel extension may have changed)") }
            if (sheets > 1) { warnings.sheets = sheets }
            break
        }
        case "ods":
            await gdal(selectSql(), file("ods"), "ODS")
            break
        case "parquet":
        case "geoparquet":
            if (input.format === "geoparquet" && out && !/^[A-Z]+:\d+$/.test(out)) { warnings.unknown_srid = true }
            await conn.run(`COPY (${selectSql()}) TO ${literal(file("parquet"))} (FORMAT parquet)`)
            break
        case "json":
            await conn.run(`COPY (${selectSql()}) TO ${literal(file("json"))} (FORMAT json, ARRAY true)`)
            break
        case "geojson":
            await gdal(selectSql(), file("geojson"), "GeoJSON")
            break
        case "geojsonseq":
            await gdal(selectSql(), file("geojsonl"), "GeoJSONSeq")
            break
        case "gpkg":
            await gdal(selectSql(), file("gpkg"), "GPKG")
            break
        case "fgb":
            await gdal(selectSql(), file("fgb"), "FlatGeobuf")
            break
        case "kml":
            await gdal(selectSql(), file("kml"), "KML")
            break
        case "gml":
            // Do not create a .xsd next to it (one file only; readers infer the types from the content).
            await gdal(selectSql(), file("gml"), "GML", ", DATASET_CREATION_OPTIONS 'XSISCHEMA=OFF'")
            break
        case "pgdump": {
            // Do not drop an existing table of the same name at the destination (no DROP TABLE), do not lowercase column names, and keep the geometry column name
            // (it goes into a GDAL creation option string, so only when it consists of letters, digits and _; otherwise GDAL's default wkb_geometry).
            const geometryName = input.columns.find(c => c.geometry)?.headers[0]
            const named = geometryName && /^[\p{L}\p{N}_]+$/u.test(geometryName) ? `, ${literal(`GEOMETRY_NAME=${geometryName}`)}` : ""
            await gdal(selectSql(), file("sql"), "PGDUMP", `, LAYER_CREATION_OPTIONS ('DROP_TABLE=OFF', 'LAUNDER=NO'${named})`)
            break
        }
        case "shp":
        case "filegdb": {
            const { parts, skipped, split } = await splitByKind(conn, input, SHP_KINDS, true)
            if (split) { warnings.geometry_split = split }
            if (skipped) { warnings.skipped_rows = skipped }
            for (const part of parts) {
                const name = `${base}${split && part.kind ? `_${part.kind}` : ""}`
                const sql = selectSql({ where: part.where, ...(part.kind ? { geometryExpr: toType(part.kind, part.multiPoint) } : {}) })
                if (input.format === "filegdb" && split && input.splitLayout === "layers") {
                    // Feature classes per kind in one .gdb (DuckDB cannot add to an existing .gdb, so ogr2ogr writes it from the GPKG; see finish.ts).
                    intermediates.push(await intermediate(sql, name, part.kind, part.multiPoint))
                } else if (input.format === "filegdb") {
                    await gdal(sql, path.join(input.filesDir, `${name}.gdb`), "OpenFileGDB", `, GEOMETRY_TYPE ${literal(part.kind ? geometryType(part.kind, part.multiPoint) : "POINT")}`)
                } else if (cp932) {
                    // The bundled GDAL has no iconv and cannot write CP932, so ogr2ogr writes it from the GPKG.
                    intermediates.push(await intermediate(sql, name, part.kind, part.multiPoint))
                } else {
                    await gdal(sql, path.join(input.filesDir, `${name}.shp`), "ESRI Shapefile", ", LAYER_CREATION_OPTIONS 'ENCODING=UTF-8'")
                }
            }
            break
        }
        case "gpx": {
            // Points go to wpt and lines to trk (polygons, multi-points and rows without a geometry cannot be written, so they are dropped and counted). finish.ts merges them into one GPX.
            const { parts, skipped } = await splitByKind(conn, input, GPX_KINDS, false)
            if (skipped) { warnings.skipped_rows = skipped }
            if (!parts.length) { throw new Error("no points or lines to write as GPX") }
            for (const part of parts) {
                intermediates.push(await intermediate(selectSql({ where: part.where, ...(part.kind === "line" ? { geometryExpr: (e: string) => `ST_Multi(${e})` } : {}) }), `${base}_${part.kind}`, part.kind))
            }
            break
        }
        case "dxf": {
            // Only the geometry and Layer (attribute columns cannot be written). Rows without a geometry cannot be written, so they are dropped and counted.
            if (input.columns.some(c => !c.geometry)) { warnings.attributes_dropped = true }
            const g = geometryRef(input)!
            const nulls = Number((await conn.runAndReadAll(`SELECT count(*)::BIGINT AS n FROM ${readCsvSql(input)} WHERE ${g} IS NULL`)).getRowObjectsJS()[0]?.n ?? 0)
            if (nulls) { warnings.skipped_rows = nulls }
            intermediates.push(await intermediate(selectSql({ geometryOnly: true, where: `${g} IS NOT NULL` }), base))
            break
        }
        case "tab":
        case "spatialite":
            intermediates.push(await intermediate(selectSql(), base))
            break
        default:
            throw new Error(`unsupported format: ${input.format satisfies never}`)
    }
    // For formats ogr2ogr writes as CP932, count unrepresentable characters first (ogr2ogr turns them into "?" but does not report a count).
    if (cp932 && ["shp", "tab"].includes(input.format)) {
        const unmappable = await CountCp932Unmappable(input.csvFile)
        if (unmappable) { warnings.unmappable_chars = unmappable }
    }
    return { warnings, intermediates }
}

/** Child process entry: CSV -> the format (filesDir), or a GPKG handed to ogr2ogr (ogrDir). */
export const RunExportConvert = async (input: ChildExportInput): Promise<ChildExportResult> => {
    const conv = path.join(input.workDir, "conv")
    for (const dir of [conv, input.filesDir, input.ogrDir]) { mkdirSync(dir, { recursive: true }) }
    const { instance, connection } = await OpenIngestDuckDB({
        tempDir: path.join(input.workDir, "duckdb_tmp"),
        allowedDirectories: [input.workDir],
        memoryLimit: input.memoryLimit,
    })
    try {
        return await writeFormat(connection, input, conv)
    } finally {
        connection.closeSync()
        instance.closeSync()
        rmSync(conv, { recursive: true, force: true })
    }
}
