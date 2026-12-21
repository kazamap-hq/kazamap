// Format and type rules for using DuckDB in imports. Shared by the API (@duckdb/node-api) and the web UI (DuckDB-WASM).
// Must not depend on Node APIs.
// The "guessed type" shown in the web UI preview and the column type the server really creates follow the same rules, so they live here.

import type { ImportColumnType, ImportTableFormat } from "../types/import"
import { Grids, TableReaderOf, TableReaders } from "../plugin/registry"
import { DATE_FORMAT_MACROS_SQL } from "./date_format"
import { NormalizeMacrosSql } from "./normalize"

/**
 * DuckDB macros used by imports (TEMP; normalization and the grids of region packs, such as the Standard Grid Square). Run once after opening a connection
 * (CREATE OR REPLACE, so running it repeatedly is fine). The grid macros use spatial functions such as ST_MakeEnvelope, so load spatial first.
 */
export const IngestMacrosSql = (): string[] => [...NormalizeMacrosSql(), ...DATE_FORMAT_MACROS_SQL, ...GridMacrosSql()]

/** Macros of the region pack grids */
export const GridMacrosSql = (): string[] => Grids().flatMap(g => g.macros)

/**
 * Formats read with GDAL (ST_Read). The set may change, so check it with includes. The table readers of region packs
 * (such as Basic Map Information (Kiban Chizu Joho), jp.fgd) are read with GDAL too, using the file the reader puts next to the data (.gfs),
 * and the driver and open options of the reader.
 */
export const GDAL_FORMATS: ImportTableFormat[] = [
    "geojson", "topojson", "shapefile", "gpkg", "kml", "kmz", "gpx", "flatgeobuf", "gml", "dxf", "filegdb",
    ...TableReaders().map(r => r.id as ImportTableFormat),
]

/**
 * GDAL drivers ST_Read may use per format. GDAL picks a driver by content, not by extension, so without this restriction
 * a file named .gml whose content is VRT would be opened by another driver (VRT opens files at paths written inside it).
 * KMZ is read by extracting one KML inside (source.ts). ST_Read_Meta takes no allowed_drivers, so the returned driver name is checked against this table.
 */
export const GDAL_FORMAT_DRIVERS: Partial<Record<ImportTableFormat, string[]>> = {
    geojson: ["GeoJSON"],
    topojson: ["TopoJSON"],
    shapefile: ["ESRI Shapefile"],
    gpkg: ["GPKG"],
    kml: ["KML"],
    kmz: ["KML"],
    gpx: ["GPX"],
    flatgeobuf: ["FlatGeobuf"],
    gml: ["GML"],
    dxf: ["DXF"],
    filegdb: ["OpenFileGDB"],
}

/** GDAL drivers of a format (for a region pack reader, gdal.drivers of its definition) */
export const GdalDriversOf = (format: ImportTableFormat): string[] | undefined => GDAL_FORMAT_DRIVERS[format] ?? TableReaderOf(format)?.gdal.drivers

/**
 * GDAL open options per format (open_options of ST_Read). Core formats have none now; they come from the reader definition of a region pack
 * (gdal.openOptions), e.g. Basic Map Information (Kiban Chizu Joho): swap lat/lon axis order and do not output gml_id.
 */
const gdalOpenOptionsOf = (format: ImportTableFormat): string[] | undefined => TableReaderOf(format)?.gdal.openOptions

/**
 * Arguments allowed_drivers and open_options of ST_Read (constants only, so they can be written into the SQL). Empty if the format is not a GDAL one.
 * SECURITY (SQL): driver names and open options of region pack readers are embedded as string literals (' is escaped).
 */
export const GdalReadArgs = (format: ImportTableFormat) => {
    const list = (values: string[]) => `[${values.map(d => `'${d.replaceAll("'", "''")}'`).join(", ")}]`
    const drivers = GdalDriversOf(format)
    const options = gdalOpenOptionsOf(format)
    return [
        ...(drivers ? [`allowed_drivers = ${list(drivers)}`] : []),
        ...(options ? [`open_options = ${list(options)}`] : []),
    ].join(", ")
}

/**
 * Path passed to ST_Read_Meta. For FileGDB (a .gdb directory) ST_Read_Meta cannot open the directory and returns an empty list
 * (spatial 1.5.6; ST_Read can open it), so the table files (*.gdbtable) are passed with a glob and read as one layer per file.
 */
export const GdalMetaPath = (format: ImportTableFormat, path: string) => format === "filegdb" ? `${path}/*.gdbtable` : path

/** Whether the layer is a user layer (names starting with GDB_ in FileGDB are system tables; ST_Read hides them by default too) */
export const IsGdalUserLayer = (format: ImportTableFormat, name: string) => !(format === "filegdb" && /^GDB_/i.test(name))

/** GDAL FID. Not imported unless the Plan names the column (in a Shapefile it is a 0-based row number and means nothing) */
export const GDAL_FID_COLUMN = "OGC_FID"

export const IsGeometryType = (duckType: string) => duckType.startsWith("GEOMETRY")

/**
 * Whether the source value is already a date or time type (xlsx date cells, Parquet DATE, ...). The column date_format is not applied to such a column:
 * the source value is used as it is (turning it into text first would require the patterns to list yyyy-MM-dd to match).
 */
export const IsDateTimeDuckType = (duckType: string) => ["date", "timestamp", "timestamptz", "time"].includes(InferImportType(duckType))

/** Formats where the import (read.ts) reads columns with a specified type as text. For these, the source value of a date_format column does not become a date type (the screen preview guesses types, so the screen check uses this) */
export const TYPED_COLUMNS_AS_TEXT_FORMATS: ImportTableFormat[] = ["csv", "tsv"]

/** Screen check: whether the source value is read as a date/time type in the import (so no pattern is applied). Must give the same result as IsDateTimeDuckType in read.ts */
export const SourceKeepsDateTimeType = (format: ImportTableFormat, duckType: string) => !TYPED_COLUMNS_AS_TEXT_FORMATS.includes(format) && IsDateTimeDuckType(duckType)

/** DuckDB type to the PG type after import (for columns whose type the Plan does not set; null means guess) */
export const InferImportType = (duckType: string): ImportColumnType => {
    if (duckType === "BOOLEAN") { return "boolean" }
    if (["TINYINT", "SMALLINT", "INTEGER", "UTINYINT", "USMALLINT"].includes(duckType)) { return "integer" }
    if (["BIGINT", "UINTEGER"].includes(duckType)) { return "bigint" }
    if (["UBIGINT", "HUGEINT", "UHUGEINT"].includes(duckType) || duckType.startsWith("DECIMAL")) { return "numeric" }
    if (["FLOAT", "DOUBLE"].includes(duckType)) { return "double precision" }
    if (duckType === "DATE") { return "date" }
    if (["TIMESTAMP", "TIMESTAMP_S", "TIMESTAMP_MS", "TIMESTAMP_NS"].includes(duckType)) { return "timestamp" }
    if (duckType === "TIMESTAMP WITH TIME ZONE") { return "timestamptz" }
    if (duckType === "TIME") { return "time" }
    if (duckType === "BLOB") { return "bytea" }
    if (duckType === "JSON" || /\[\d*\]$/.test(duckType) || /^(STRUCT|MAP|UNION)\(/.test(duckType)) { return "jsonb" }
    // VARCHAR, UUID, INTERVAL, ENUM, other geometry columns, ...
    return "text"
}

/** GEOMETRY('EPSG:6677') to 6677. null if there is no CRS or it is not EPSG */
export const SridOfGeometryType = (duckType: string): number | null => {
    const m = /^GEOMETRY\('([^']*)'\)$/.exec(duckType)
    if (!m) { return null }
    if (["OGC:CRS84", "EPSG:4326"].includes(m[1])) { return 4326 }
    const epsg = /^EPSG:(\d+)$/.exec(m[1])
    return epsg ? Number(epsg[1]) : null
}

/**
 * Extension to format (decided by the file name only). .json may be GeoJSON, so the side that looks at the contents (web UI) reads it as geojson.
 * .zip is taken as a Shapefile (whether it holds a .shp). KMZ and FileGDB (a zipped .gdb) cannot be told without looking inside.
 */
const EXTENSION_FORMATS: Record<string, ImportTableFormat> = {
    csv: "csv",
    txt: "csv",
    // US ACS per-table files (acsdt5y2024-b01003.dat; | separated, the separator is detected by DuckDB read_csv)
    dat: "csv",
    tsv: "tsv",
    tab: "tsv",
    xlsx: "xlsx",
    json: "json",
    ndjson: "json",
    jsonl: "json",
    parquet: "parquet",
    geoparquet: "geoparquet",
    geojson: "geojson",
    topojson: "topojson",
    zip: "shapefile",
    gpkg: "gpkg",
    kml: "kml",
    kmz: "kmz",
    gpx: "gpx",
    fgb: "flatgeobuf",
    gml: "gml",
    dxf: "dxf",
}

/** Guesses the format from the file name extension. null if unknown */
export const DetectImportFormat = (filename: string): ImportTableFormat | null => {
    const ext = /\.([^./\\]+)$/.exec(filename)?.[1]?.toLowerCase()
    return ext ? EXTENSION_FORMATS[ext] ?? null : null
}

/**
 * Geometry recipe to DuckDB expression (the server read.ts and the web UI preview use the same expression). col is the column quoted as an identifier.
 * Values that cannot be built (empty, not a number, broken WKT, ...) become NULL: the import itself does not fail.
 */
export const XyGeometryExpr = (x: string, y: string) => `ST_Point(TRY_CAST(${x} AS DOUBLE), TRY_CAST(${y} AS DOUBLE))`

/**
 * Geometry of a string (or BLOB) column. The SRID= of EWKT and the SRID of EWKB are discarded (the SRID is the Plan's value).
 * wkb is used as is for a BLOB, and for a string it is hex (a leading \x is removed; the text form of a PG bytea).
 */
export const StringGeometryExpr = (type: "wkt" | "wkb" | "geojson", col: string, duckType: string) => {
    const text = `CAST(${col} AS VARCHAR)`
    if (type === "wkt") { return `TRY(ST_GeomFromText(${text}))` }
    if (type === "geojson") { return `TRY(ST_GeomFromGeoJSON(${text}))` }
    return duckType === "BLOB"
        ? `TRY(ST_GeomFromWKB(${col}))`
        : `TRY(ST_GeomFromHEXWKB(regexp_replace(trim(${text}), '^\\\\x', '')))`
}
