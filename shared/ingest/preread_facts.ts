// Decides what is known about an input (shape, columns, coordinate system, encoding) from what the preread read (preread_task.ts).
// The web UI preread (on screen, DuckDB-WASM) and the API server preread (routing of scheduled imports, native DuckDB) share this file, so the same zip is
// routed the same way (GroupImportSeries): how to read, how to decide, and the SQL given to DuckDB are defined once here. The caller runs DuckDB (PrereadDescriber).
// Things only the screen uses (the 4326 range, scoring, the first rows shown, points for guessing location columns) stay in the web UI preread.ts.

import { DbfRenameSql, type DbfFieldRename, TranscodeDbf } from "./dbf"
import { GdalReadArgs, IsGeometryType, SridOfGeometryType } from "./duckdb_types"
import { type GeometryGuess, GuessGeometry } from "./geometry_guess"
import { IsUtf8, NormalizeEncoding } from "./encoding"
import {
    DbfFieldNames, type EncodingJudgement, type EncodingScore, type GeoJsonHead, JudgeEncoding, ParseDelimited, type PrereadShape, SniffDelimiter,
} from "./preread"
import type { PrereadEntry, PrereadShpResult, PrereadTask, PrereadTaskResult, PrereadTextResult } from "./preread_task"
import type { SeriesFile } from "./series"
import { IsDegreeValues, SRID_SAMPLE_POINTS } from "./srid"
import type { ZipInput } from "./zip"
import type { ImportTableFormat } from "../types/import"

/** Number of rows read from the head (value samples and the guess of location columns; same as GUESS_ROWS of the preview) */
export const PREREAD_SAMPLE_ROWS = 200
/** Number of points read from the head of a KML (PROBE_BBOX_ROWS of the web UI preview) */
export const PREREAD_BBOX_POINTS = 200
/** Formats the preread reads (others are not: FileGDB and region pack readers are read on the server, xlsx and GPKG are read by DuckDB in the preview) */
export const PREREAD_FORMATS: ImportTableFormat[] = ["shapefile", "csv", "tsv", "geojson", "kmz"]
/** Score gap for the LDID encoding: if it is within this gap of the 1st score, the LDID encoding is kept and treated as decided (the user is not asked to confirm) */
const LDID_SCORE_TOLERANCE = 0.05

const extOf = (name: string) => /\.([^./]*)$/.exec(name)?.[1]?.toLowerCase() ?? ""

/** Encoding (CSV, TSV, Shapefile). source: written in the .cpg, the LDID of the .dbf, or scoring of the contents */
export interface PrereadEncoding extends EncodingJudgement {
    source: "cpg" | "ldid" | "detected"
}

/** Decides the recommendation from the scores (a .cpg or LDID is recommended if present; an LDID that disagrees with the scoring of the contents is sent to the user for confirmation) */
export const PrereadEncodingOf = (scores: EncodingScore[], cpg: string | null, ldid: string | null): PrereadEncoding | null => {
    if (cpg) { return { encoding: cpg, confident: true, scores, source: "cpg" } }
    const judged = JudgeEncoding(scores)
    if (ldid) {
        const best = scores[0]?.score ?? 0
        const own = scores.find(s => s.encoding === ldid)?.score ?? 0
        return { encoding: ldid, confident: ldid === judged?.encoding || own >= best - LDID_SCORE_TOLERANCE, scores, source: "ldid" }
    }
    return judged ? { ...judged, source: "detected" } : null
}

/**
 * The inputs to read (passed to RunPrereadTask of preread_task.ts). entryOf maps a path inside a zip to its entry (the caller reads where the data starts; null if not a zip).
 * encodings are the encoding candidates (PreviewEncodings; the caller reads the region pack registry).
 */
export const PrereadTaskOf = async (
    input: ZipInput, zip: boolean, entryOf: (path: string | undefined) => Promise<PrereadEntry | null>, encodings: string[],
): Promise<PrereadTask> => {
    const entry = zip ? await entryOf(input.input) : null
    const partOf = (ext: string) => input.entries.find(p => extOf(p) === ext)
    switch (input.format) {
        case "shapefile":
            if (!entry) { throw new Error("shapefile must be in a zip") }
            return {
                kind: "shp",
                shp: entry,
                shx: await entryOf(partOf("shx")),
                dbf: await entryOf(partOf("dbf")),
                prj: await entryOf(partOf("prj")),
                cpg: await entryOf(partOf("cpg")),
                records: Math.max(SRID_SAMPLE_POINTS, PREREAD_SAMPLE_ROWS),
                encodings,
            }
        case "csv":
        case "tsv":
            return { kind: "text", entry, encodings }
        case "geojson":
            return { kind: "geojson", entry, features: Math.max(SRID_SAMPLE_POINTS, PREREAD_SAMPLE_ROWS) }
        case "kmz":
            return { kind: "kml", entry, kmz: extOf(input.input) === "kmz", points: PREREAD_BBOX_POINTS }
        default:
            throw new Error(`not prereadable: ${input.format}`)
    }
}

// ------------------------------------------------------------------ DuckDB (run by the caller)

/** Columns known from one row of DESCRIBE */
export interface PrereadDescribedColumn {
    name: string
    duckType: string
    geometry: boolean
    /** Coordinate system of the geometry column type (GEOMETRY('EPSG:6677')) */
    srid: number | null
}

export const DescribedColumnOf = (d: { column_name: string, column_type: string }): PrereadDescribedColumn => ({
    name: d.column_name,
    duckType: d.column_type,
    geometry: IsGeometryType(d.column_type),
    srid: IsGeometryType(d.column_type) ? SridOfGeometryType(d.column_type) : null,
})

/**
 * What is read with DuckDB (the web UI uses DuckDB-WASM in ImportPreview, the API uses native DuckDB in a child process). Both use the files and SQL made by the functions below.
 * null if it cannot be opened.
 */
export interface PrereadDescriber {
    /** Opens a header-only Shapefile (PrereadHeaderOnlyShapefile) and reads the coordinate system of the geometry type and the columns */
    shapefileSchema(shpHeader: Uint8Array, dbfHeader: Uint8Array | null, prj: string | null, encoding: string): Promise<{ srid: number | null, columns: PrereadDescribedColumn[] } | null>
    /** Columns of the head of a CSV or TSV (as UTF-8) (PrereadCsvDescribeSql) */
    csvColumns(text: Uint8Array, format: ImportTableFormat): Promise<PrereadDescribedColumn[] | null>
}

/**
 * A header-only Shapefile (.shp and .shx hold a 0-row header, .dbf only the field definitions, .prj as it is). It is read by the same GDAL in the same way as the full file,
 * so the SRID decision and the columns match those of the fully extracted file (header_only in golden preread). encoding is the encoding of the .dbf field names (rebuilt unless UTF-8).
 * The names are extensions (put as x.<extension> in the same directory).
 */
export const PrereadHeaderOnlyShapefile = (shpHeader: Uint8Array, dbfHeader: Uint8Array | null, prj: string | null, encoding: string) => {
    // Make the file length (a count of 16-bit words) that of the header only (50 words)
    const head = shpHeader.slice(0, 100)
    new DataView(head.buffer).setInt32(24, 50, false)
    const files: { ext: "shp" | "shx" | "dbf" | "cpg" | "prj", data: Uint8Array }[] = [{ ext: "shp", data: head }, { ext: "shx", data: head.slice() }]
    let renames: DbfFieldRename[] = []
    if (dbfHeader) {
        const dbf = new Uint8Array(dbfHeader.length + 1)
        dbf.set(dbfHeader)
        new DataView(dbf.buffer).setUint32(4, 0, true)
        dbf[dbf.length - 1] = 0x1a
        const transcoded = IsUtf8(encoding) ? null : TranscodeDbf(dbf, encoding)
        renames = transcoded?.renames ?? []
        files.push({ ext: "dbf", data: transcoded?.data ?? dbf }, { ext: "cpg", data: new TextEncoder().encode("UTF-8") })
    }
    if (prj !== null) { files.push({ ext: "prj", data: new TextEncoder().encode(prj) }) }
    return { files, renames }
}

/** SQL that reads the columns of a header-only Shapefile (shpLiteral is a string literal of the x.shp path) */
export const PrereadShapefileDescribeSql = (shpLiteral: string, renames: DbfFieldRename[]) =>
    `DESCRIBE SELECT * FROM ${DbfRenameSql(`ST_Read(${shpLiteral}, ${GdalReadArgs("shapefile")})`, renames)}`

/** SQL that reads the columns of the head of a CSV or TSV (the same read_csv guess as the preview and the import; lineOptions holds things like the one-line limit; the head is 1 MB, so the values do not matter) */
export const PrereadCsvDescribeSql = (pathLiteral: string, format: ImportTableFormat, lineOptions: readonly string[]) =>
    `DESCRIBE SELECT * FROM read_csv(${[pathLiteral, ...(format === "tsv" ? ["delim = '\\t'"] : []), ...lineOptions].join(", ")})`

// ------------------------------------------------------------------ What is known about an input

/** Coordinate system. source: the .prj (read by GDAL), the crs of GeoJSON, or fixed by the format (KML). Scoring (scored) is done by the web UI only */
export interface PrereadCoreSrid {
    srid: number | null
    source: "prj" | "crs" | "format" | null
}

/** What is known about an input, used by both routing (GroupImportSeries) and the screen */
export interface PrereadCore {
    shape: PrereadShape | null
    /** Columns (name and type. Shapefile: the DuckDB type. CSV: the read_csv guess of DuckDB, or from the head values if it cannot be read. GeoJSON: the value type) */
    columns: { name: string, type: string }[]
    encoding: PrereadEncoding | null
    srid: PrereadCoreSrid
    /** Why the header could be read but not opened (that input is failed) */
    problem: string | null
}

/** What is known about an input (core) and the intermediate results the screen uses to build the first rows and extent */
export type PrereadCoreResult =
    | { kind: "shp", core: PrereadCore, result: PrereadShpResult, schema: { srid: number | null, columns: PrereadDescribedColumn[] } | null, names: string[], encoding: string }
    | {
        kind: "text", core: PrereadCore, result: PrereadTextResult, delimiter: string, text: string,
        /** First rows (display strings, in the order of columns) */
        sample: (string | null)[][]
        /** Guess of location columns (an xy guess means point shape) */
        geometry: GeometryGuess | null
    }
    | { kind: "geojson", core: PrereadCore, head: GeoJsonHead, degrees: boolean }
    | { kind: "kml", core: PrereadCore }

/** Whether it reads as a number (in the guess of location columns, treated as DOUBLE instead of the DuckDB guess) */
const isNumberText = (v: string) => /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(v)

/** Decides what is known about an input from the read results. null for non-table text (such as a .txt whose delimiter is unknown); the caller treats it as non-GIS */
export const PrereadCoreOf = async (input: ZipInput, result: PrereadTaskResult, describer: PrereadDescriber): Promise<PrereadCoreResult | null> => {
    switch (result.kind) {
        case "shp": {
            const r = result
            if (!r.header || !r.shpHeaderBytes) { throw new Error("not a shapefile (.shp header)") }
            const cpg = r.cpgText ? NormalizeEncoding(r.cpgText) : null
            const encoding = r.dbf ? PrereadEncodingOf(r.scores, cpg, r.ldidEncoding) : null
            const enc = encoding?.encoding ?? "utf-8"
            const schema = await describer.shapefileSchema(r.shpHeaderBytes, r.dbfHeaderBytes, r.prjText, enc)
            const names = r.dbf ? DbfFieldNames(r.dbf, enc) : []
            const srid = schema?.srid ?? null
            return {
                kind: "shp", result: r, schema, names, encoding: enc,
                core: {
                    shape: r.header.shape,
                    // DuckDB columns (OGC_FID of GDAL, .dbf fields, geometry column). If it could not be opened, only the .dbf field names
                    columns: schema?.columns.map(c => ({ name: c.name, type: c.duckType })) ?? names.map(name => ({ name, type: "VARCHAR" })),
                    encoding,
                    srid: { srid, source: srid ? "prj" : null },
                    problem: schema ? null : "the shapefile could not be opened (header only)",
                },
            }
        }
        case "text": {
            const r = result
            const encoding = PrereadEncodingOf(r.scores, null, null)
            const text = new TextDecoder(encoding?.encoding ?? "utf-8").decode(r.head)
            // A .csv also gets its delimiter from the contents (European CSV with ; separators, same as the DuckDB guess). If undecided, a .csv uses ","
            const delimiter = input.format === "tsv" ? "\t" : SniffDelimiter(text) ?? (extOf(input.input) === "csv" ? "," : null)
            if (!delimiter) { return null }
            const rows = ParseDelimited(text, delimiter, PREREAD_SAMPLE_ROWS + 1)
            const [header = [], ...body] = rows
            // Column types are the DuckDB read_csv guess (same as the import and the preview). If the column count does not match the split (the header guess differs),
            // a rough guess from the head values is used (DOUBLE if it reads as a number)
            const described = await describer.csvColumns(new TextEncoder().encode(text), input.format === "tsv" ? "tsv" : "csv")
            const columns = described && described.length === header.length
                ? described.map(c => ({ name: c.name, type: c.duckType }))
                : header.map((name, j) => {
                    const values = body.map(row => row[j] ?? "").filter(v => v.trim() !== "")
                    return { name, type: values.length > 0 && values.every(isNumberText) ? "DOUBLE" : "VARCHAR" }
                })
            const sample = body.map(row => header.map((_h, j) => row[j] === undefined || row[j] === "" ? null : row[j]))
            const geometry = GuessGeometry(columns.map((c, j) => ({ name: c.name, duckType: c.type, values: sample.map(row => row[j]) })))
            return {
                kind: "text", result: r, delimiter, text, sample, geometry,
                core: { shape: geometry?.type === "xy" ? "point" : null, columns, encoding, srid: { srid: null, source: null }, problem: null },
            }
        }
        case "geojson": {
            const head = result.head
            if (!head) { throw new Error("no features array") }
            // Without crs 4326 is assumed (RFC 7946), but if the values are outside the lon/lat range it is not decided and left to scoring (old GeoJSON in projected coordinates)
            const degrees = head.points.length > 0 && IsDegreeValues(head.points)
            const srid = head.srid ?? (degrees || head.points.length === 0 ? 4326 : null)
            return {
                kind: "geojson", head, degrees,
                core: {
                    shape: head.shape,
                    columns: head.columns.map(c => ({ name: c.name, type: c.type === "number" ? "DOUBLE" : c.type === "boolean" ? "BOOLEAN" : "VARCHAR" })),
                    encoding: null,
                    srid: { srid, source: head.srid ? "crs" : srid ? "format" : null },
                    problem: null,
                },
            }
        }
        case "kml":
            return {
                kind: "kml",
                core: {
                    shape: result.head.shape,
                    columns: result.head.columns.map(name => ({ name, type: "VARCHAR" })),
                    encoding: null,
                    srid: { srid: 4326, source: "format" },
                    problem: null,
                },
            }
    }
}

/**
 * Material for routing (SeriesFile of GroupImportSeries). facts is what the preread learned about the input (null if it could not be read or the format is not read).
 * Files whose encoding is undecided are not grouped by their contents.
 */
export const PrereadSeriesFileOf = (
    path: string, format: string, facts: { shape: PrereadShape | null, columns: { name: string }[], srid: { srid: number | null }, encoding: EncodingJudgement | null } | null,
): SeriesFile => ({
    path, format, content: facts && { shape: facts.shape, columns: facts.columns.map(c => c.name), srid: facts.srid.srid },
    ...facts?.encoding && !facts.encoding.confident ? { doubtful: true } : {},
})
