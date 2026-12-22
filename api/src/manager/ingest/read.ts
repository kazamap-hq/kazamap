import { randomBytes } from "node:crypto"
import { createWriteStream } from "node:fs"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { DuckDBConnection } from "@duckdb/node-api"
import { GenerateUids, UID_RE } from "kazamap-shared/uid"
import { type LonLatBoxes, NarrowerBoxes } from "kazamap-shared/helpers/lonlat_box"
import {
    HasInputTransforms, IMPORT_COLUMNS, IMPORT_COLUMNS_MAX, IMPORT_TIME_ZONE_SUFFIX_RE, IMPORT_SOURCE_COLUMN, ImportColumn, ImportColumnType, ImportExcludeRow, InputReadPlan, InputTransformSql, IsImportSystemSource, IsImportUidSource, IsReservedImportColumn, ImportTableFormat, ImportTablePlan, IsValidPgIdentifier, RenameReservedImportColumn,
} from "kazamap-shared/types/import"
import {
    GDAL_FID_COLUMN, GDAL_FORMATS, GdalDriversOf, GdalReadArgs, GdalMetaPath, IngestMacrosSql, IsGdalUserLayer, InferImportType, IsDateTimeDuckType, IsGeometryType, SridOfGeometryType, StringGeometryExpr, XyGeometryExpr,
} from "kazamap-shared/ingest/duckdb_types"
import { CodeJoinKind } from "kazamap-shared/ingest/code_join"
import { DbfRenameSql } from "kazamap-shared/ingest/dbf"
import { LOOKUP_CODE_COLUMN, LOOKUP_NAME_COLUMN, LookupExpr, LookupKeyExpr } from "kazamap-shared/ingest/lookup"
import { GridOf } from "kazamap-shared/plugin/registry"
import { DescribeSrid } from "kazamap-shared/ingest/srid"
import { ApplySqlTemplate } from "kazamap-shared/plugin/types"
import { NormalizeExpr } from "kazamap-shared/ingest/normalize"
import { CompileDateFormat, DATE_FORMAT_ERROR_PREFIX, DateFormatBaseOf, DateFormatError, DateFormatPackContext, type DateFormatSpec } from "kazamap-shared/ingest/date_format"
import { ScenarioOf } from "kazamap-shared/plugin/registry"
import { ScenarioRowFilters } from "kazamap-shared/ingest/scenarios"
import { CombineHeaderRows, SheetLayoutRelationSql, UsesSheetLayout } from "kazamap-shared/ingest/sheet_layout"
import { CanonicalTransformSql, TransformError, TransformRelationSql } from "kazamap-shared/ingest/transform"
import { CsvLineOptionsFor } from "./duckdb"
import { IngestError } from "./error"
import { ShapefileRenames } from "./source"
import { CutAtAntimeridian, NumberRows, SplitByWorldMesh } from "./split"

// The "read and convert" part of an import. Reads with DuckDB as the Plan says and produces a form that PG can COPY as is.
//
//   1. DESCRIBE to learn the source columns and types (no data is read)
//   2. From the Plan's columns / geometry, decide the output columns (the PG type and the expression that turns it into a string PG can read)
//   3. CREATE TABLE kz_out AS SELECT <expressions> FROM <read>: the whole input is read once, here. Type conversion failures show up here
//      (so it fails before a PG transaction is opened). If it is big, DuckDB spills to temp_directory
//   4. Count rows, and the geometry type (Point / MultiPolygon ...) and dimension (Z / M)
//   5. Write kz_out to a COPY text-format file (WriteCopyFile; uids are added). The parent process's write.ts streams that file into PG
//
// This runs in a child process (worker/ingest_child.ts), so a native DuckDB / GDAL crash does not take down the api process.
// Must not touch the DB, Redis or settings
//
// SECURITY (building DuckDB SQL):
// - File paths, sheet names, ranges and layer names are passed as bind parameters (?)
// - Source column names (the file's contents = the user's data) are quoted as identifiers with "..." and " is doubled (ident).
//   Only the types of read_csv (a STRUCT literal) cannot be passed as a parameter, so it is quoted with '...' and ' is doubled (literal). Values with NUL are rejected
// - Column names built from multi-row headers and normalization (kz_ macros) also use ident for identifiers and only wrap the column expression
//   (SheetLayoutRelationSql in shared/ingest/sheet_layout.ts and NormalizeExpr in normalize.ts; the user's values are never embedded in SQL)
// - Date formats: a column's date_format is turned into an expression by CompileDateFormat in shared/ingest/date_format.ts.
//   The format the user wrote becomes a regex string, and fixed values and column names (the error() text for values that do not match) become string literals
//   (both double ' with lit; NUL is rejected by Plan validation). The value only wraps the column expression
// - The code table of value code -> name (lookups) goes into a temp table with INSERT bind parameters and is looked up with a correlated subquery (values are never embedded in SQL)
// - transform SQL (written by the user) passes the checks in shared/ingest/transform.ts, and only what is rebuilt from the AST is run as a subquery of the read
//   (never concatenated as a string)
// - Per-input transform (transform in source.input_reads): goes through the same check as the top-level transform (canonicalTransform) per input,
//   and becomes a subquery whose source is only that input's read (the UNION of that input's files) (unionInputs).
//   source points only at that input, so other inputs and files cannot be read syntactically. kz_source is added outside the SQL, so it is not visible and cannot be overwritten
// - Defense in depth: DuckDB cannot read or write outside the import's temp directory (allowed_directories in duckdb.ts,
//   enable_external_access = false, lock_configuration = true; HTTP, /vsicurl/ and ATTACH are also stopped)
// When changing: never put user data (names, values, transform text) into SQL except through ident, literal, bind parameters or the checked transform output.
export interface ReadColumn {
    /** Column name after import */
    name: string
    type: ImportColumnType
}

export interface ReadGeometry {
    /** Column name after import */
    column: string
    /** The PostGIS typmod type ("Point" / "MultiPolygonZ" / "Geometry" etc.) */
    geomType: string
    /** 0 is unknown (status in tables_info becomes unknown_srid) */
    srid: number
}

/** code_join: the parent (write.ts) builds the geometry by joining reference data inside PG. The last column of COPY is the original value (a string) */
export interface ReadCodeJoin {
    kind: CodeJoinKind
    /** Name of the geometry column after import */
    column: string
}

/**
 * geocode: the parent (write.ts) builds the point, accuracy and address columns inside PG by joining reference data (of the region pack's geocoder; ABR for Japan).
 * The last column of COPY is the address (the sources' columns joined in order)
 */
export interface ReadGeocode {
    /** The geocoder (id of the region pack's GeocoderDef; geometry.geocoder of the Plan) */
    geocoder: string
    /** Name of the geometry column after import */
    column: string
    /** Columns for accuracy and the matched address (null means not added) */
    levelColumn: string | null
    addressColumn: string | null
}

export interface ReadResult {
    columns: ReadColumn[]
    geometry: ReadGeometry | null
    codeJoin: ReadCodeJoin | null
    geocode: ReadGeocode | null
    rowCount: number
    /** Number of rows whose geometry could not be built (empty coordinates, not numbers, broken WKT; the import itself does not fail) */
    nullGeometryRows: number
    /** The file's kz_uid is used as the row's kz_uid (re-importing an exported file). The first value of rows is that */
    sourceUid: boolean
    /** Number of rows cut at +-180 where the geometry jumps 180 degrees or more over the antimeridian (lon/lat shapes only; the original row count when split) */
    antimeridianCut: number
    /**
     * Reads rows a few at a time. Values are strings in the order of columns (PG input form); the last is the geometry HEXWKB (when there is a geometry), or the original value of code_join / the address of geocode.
     * With sourceUid, the file's kz_uid comes first
     */
    rows: () => AsyncIterable<(string | null)[][]>
}

const OUT_TABLE = "kz_out"
/** Rows before dissolve (when a lon/lat shape is cut at the antimeridian) */
const DISSOLVE_SRC_TABLE = "kz_dissolve_src"
/** Temp tables of the code table of value code -> name (kz_lookup_0 ...) */
const LOOKUP_TABLE_PREFIX = "kz_lookup_"
/** Rows per INSERT statement when loading the code table */
const LOOKUP_INSERT_ROWS = 500

/** Loads the code table into a temp table (values are bind parameters) */
const loadLookup = async (conn: DuckDBConnection, table: string, values: Record<string, string>) => {
    await conn.run(`CREATE OR REPLACE TEMP TABLE ${table} (${LOOKUP_CODE_COLUMN} VARCHAR PRIMARY KEY, ${LOOKUP_NAME_COLUMN} VARCHAR)`)
    const entries = Object.entries(values)
    for (let i = 0; i < entries.length; i += LOOKUP_INSERT_ROWS) {
        const chunk = entries.slice(i, i + LOOKUP_INSERT_ROWS)
        await conn.run(`INSERT INTO ${table} VALUES ${chunk.map(() => "(?, ?)").join(", ")}`, chunk.flat())
    }
}
const GEOM_COLUMN = "kz_geom"
/** Column of the original value for code_join (only inside kz_out) */
const JOIN_COLUMN = "kz_join"
/** The file's kz_uid column inside kz_out (names starting with kz_ cannot be data columns, so it never overlaps) */
const UID_COLUMN = "kz_src_uid"
/**
 * Name of the column that holds the input's name (source_column) inside the read. It must not overlap the file's columns (a random per process. Even if a file
 * has a column named kz_source, that column is imported as src_kz_source and kz_source holds the input's name. With the same name, UNION ALL BY NAME fails with
 * "duplicate names", and with one input the file's value would have gone in). The table column name is IMPORT_SOURCE_COLUMN
 */
const SOURCE_LABEL_COLUMN = `kz_label_${randomBytes(8).toString("hex")}`

/** A DuckDB identifier */
const ident = (s: string) => {
    if (s.includes("\0")) { throw new IngestError("invalid_plan", "NUL in identifier") }
    return `"${s.replaceAll("\"", "\"\"")}"`
}
/** A DuckDB string literal (as in standard SQL, \ is not special) */
const literal = (s: string) => {
    if (s.includes("\0")) { throw new IngestError("invalid_plan", "NUL in literal") }
    return `'${s.replaceAll("'", "''")}'`
}

/**
 * The WHERE condition for the scenario's row scope (a whole-world Natural Earth file, narrowed by country). null when none.
 * It applies to the source columns (names as read), so it comes before transform and dissolve. The scope values are already validated in the Plan, but they go into SQL, so they are checked again here.
 * SECURITY (SQL): column names come from the scenario definition (SCENARIO_ROWS_COLUMN_RE) and go through ident; values, after the check (a fixed list or a pattern), go through literal
 */
const scenarioRowFilterSql = (plan: ImportTablePlan): string | null => {
    if (plan.source.type !== "scenario" || !plan.scenario) { return null }
    const scenario = ScenarioOf(plan.scenario.id)
    if (!scenario) { return null }
    let filters: ReturnType<typeof ScenarioRowFilters>
    try {
        filters = ScenarioRowFilters(scenario, plan.source.scopes)
    } catch (e) {
        throw new IngestError("invalid_plan", (e as Error).message)
    }
    return filters.length > 0 ? filters.map(f => `CAST(${ident(f.column)} AS VARCHAR) IN (${f.values.map(literal).join(", ")})`).join(" AND ") : null
}

/** PG type -> the type DuckDB converts to (for columns whose type is given in the Plan; numeric is left to PG) */
const DUCKDB_CAST: Partial<Record<ImportColumnType, string>> = {
    "integer": "INTEGER",
    "bigint": "BIGINT",
    "double precision": "DOUBLE",
    "boolean": "BOOLEAN",
    "date": "DATE",
    "timestamp": "TIMESTAMP",
    "timestamptz": "TIMESTAMPTZ",
    "time": "TIME",
}

/**
 * The value of a timestamptz column (expression e, DuckDB type). With timezone (the column's setting), strings without a time zone and timestamp / date values are read as local time there.
 * Strings that carry a time zone (IMPORT_TIME_ZONE_SUFFIX_RE) and values that are already timestamptz stay as they are (DuckDB's CAST AS TIMESTAMP
 * drops "+09" and keeps the wall-clock time, so strings are told apart row by row). Without timezone it behaves as before (the DuckDB session = the api process's time zone)
 */
const timestamptzExpr = (e: string, duckType: string, timezone: string | undefined): string => {
    if (!timezone || duckType === "TIMESTAMP WITH TIME ZONE") { return `CAST(${e} AS TIMESTAMPTZ)` }
    const local = `timezone(${literal(timezone)}, CAST(${e} AS TIMESTAMP))`
    if (duckType !== "VARCHAR") { return local }
    return `CASE WHEN regexp_matches(trim(${e}), ${literal(IMPORT_TIME_ZONE_SUFFIX_RE)}) THEN CAST(${e} AS TIMESTAMPTZ) ELSE ${local} END`
}

/**
 * The expression with the column's date_format applied (VARCHAR). A wrong format is already caught by Plan validation, but for example a scheduled import whose pack was removed after validation gives invalid_plan
 */
const dateFormatExpr = (e: string, name: string, spec: DateFormatSpec, type: ImportColumnType, timezone: string | undefined, now: Date): string => {
    try {
        return CompileDateFormat(spec, type, { base: DateFormatBaseOf(timezone, now), ...DateFormatPackContext() }).sql(e, name)
    } catch (err) {
        if (err instanceof DateFormatError) { throw new IngestError("invalid_plan", `${name}: ${err.message}`) }
        throw err
    }
}

/** The expression that turns a source column (expression e, DuckDB type) into a string readable as PG type type. timezone is the timestamptz column's setting (timestamptzExpr) */
const renderExpr = (e: string, duckType: string, type: ImportColumnType, timezone?: string): string => {
    switch (type) {
        case "text":
            return IsGeometryType(duckType) ? `ST_AsText(${e})` : `CAST(${e} AS VARCHAR)`
        case "numeric":
            return `CAST(${e} AS VARCHAR)`
        case "jsonb":
            if (duckType === "VARCHAR") { return `CAST(CAST(${e} AS JSON) AS VARCHAR)` }
            if (duckType === "JSON") { return `CAST(${e} AS VARCHAR)` }
            return `CAST(to_json(${e}) AS VARCHAR)`
        case "bytea":
            // PG bytea hex form (\x + hex). DuckDB's string form of BLOB (printable bytes as they are) cannot be read by PG
            if (duckType === "BLOB") { return `'\\x' || hex(${e})` }
            if (IsGeometryType(duckType)) { return `'\\x' || hex(ST_AsWKB(${e}))` }
            return `'\\x' || hex(CAST(${e} AS VARCHAR))`
        case "timestamptz":
            return `CAST(${timestamptzExpr(e, duckType, timezone)} AS VARCHAR)`
        default:
            return `CAST(CAST(${e} AS ${DUCKDB_CAST[type]}) AS VARCHAR)`
    }
}

/** Value of ST_GeometryType -> PostGIS typmod type name */
const POSTGIS_TYPES: Record<string, string> = {
    POINT: "Point",
    LINESTRING: "LineString",
    POLYGON: "Polygon",
    MULTIPOINT: "MultiPoint",
    MULTILINESTRING: "MultiLineString",
    MULTIPOLYGON: "MultiPolygon",
    GEOMETRYCOLLECTION: "GeometryCollection",
}

/** Multi type -> single type (when the whole is only one part) */
const SINGLE_OF: Record<string, string> = { MultiPoint: "Point", MultiLineString: "LineString", MultiPolygon: "Polygon" }

interface Reader {
    sql: string
    params: (string | boolean)[]
    gdal: boolean
    /** A read that builds the header (multi-row header etc.). sql includes the header rows, with header = false and everything read as strings */
    layout: SheetLayout | null
    /**
     * When there are several files and a read that builds the header, the read per file (header rows exist per file, so ReadSource builds the column names
     * per file and then UNIONs them; sql is empty). label is the name put in kz_source (only for source_column).
     * The number of header rows and the excluded rows are per file (source.input_reads). input and transform are the per-input transform (unionInputs)
     */
    layoutFiles?: { sql: string, params: (string | boolean)[], label: string | null, layout: SheetLayout, input: string | null, transform: string | null }[]
    /** The read with the per-input transform applied (per input; unionInputs). ReadSource first DESCRIBEs each one so an error becomes that input's invalid_transform */
    inputUnits?: InputUnit[]
}

/** The read of one input with its transform applied (to be placed in a FROM clause) */
interface InputUnit {
    input: string | null
    sql: string
    params: (string | boolean)[]
}

/** Number of header rows and excluded rows of a read that builds the header */
interface SheetLayout {
    headerRows: number
    excludeRows: readonly ImportExcludeRow[]
}

/**
 * For a read that builds the header or excludes rows (header_rows is 2 or more, or exclude_rows exists; shared/ingest/sheet_layout.ts), the number of header rows and the excluded rows.
 * 1 header row when unspecified. With force, this read is used even otherwise (when another input being combined uses it; all columns are aligned as strings)
 */
const layoutOf = (plan: ImportTablePlan, force = false): SheetLayout | null =>
    force || UsesSheetLayout(plan.header_rows, plan.exclude_rows) ? { headerRows: plan.header_rows ?? 1, excludeRows: plan.exclude_rows ?? [] } : null

/** The Plan per file (with that input's source.input_reads overlaid; in the same order as files) */
const filePlans = (plan: ImportTablePlan, files: string[], inputs: ReadInput[]) => files.map((_f, i) => InputReadPlan(plan, inputs[i]?.label))

/** Whether any file is read in the header-building way (if so, all files being combined are read that way) */
const anyLayout = (plan: ImportTablePlan, files: string[], inputs: ReadInput[]) => filePlans(plan, files, inputs).some(p => layoutOf(p))

/** Columns per file (only looked up when there are several files; fileColumns) */
interface FileColumns {
    names: Set<string>
    /** The first geometry column */
    geometry: string | null
    /** CRS of that column's type (EPSG:4612 of GEOMETRY('EPSG:4612'). If the type has none, the Plan's per-input SRID (geometry.input_srids); if neither, null) */
    crs: string | null
    /** crs is the Plan's per-input SRID (not in the type; it is attached to the type when reading) */
    assigned: boolean
}

/**
 * With several files, the column names and geometry column per file (undefined for one).
 * - CSV / TSV: if types (columns read as strings with a given type) names a column the file does not have, read_csv fails (when combining files whose columns differ,
 *   or using the types of an existing table on re-import)
 * - A geometry column with a different name (per class of Basic Map Information (Kiban Chizu Joho), per GPKG layer) is aligned to the first file's name before UNION ALL BY NAME
 */
const describeFiles = async (conn: DuckDBConnection, plan: ImportTablePlan, files: string[], inputs: ReadInput[], transforms: (string | null)[] = []): Promise<FileColumns[] | undefined> => {
    // With a per-input transform, look up even one file (the Plan's columns are names after the transform, so types must not name columns the file lacks)
    if ((files.length < 2 && !transforms.some(t => t)) || anyLayout(plan, files, inputs) || (plan.scenario && ScenarioOf(plan.scenario.id)?.plan.join)) { return undefined }
    const untyped = { ...plan, columns: undefined } as ImportTablePlan
    // One at a time: with Promise.all the first failure returned while the other queries were still running, and the caller then closed DuckDB
    // under them (SIGSEGV, or a child process that never exits). A connection runs one query at a time anyway
    const columns: FileColumns[] = []
    for (const [i, f] of files.entries()) {
        const r = buildFileReader(InputReadPlan(untyped, inputs[i]?.label), f, undefined, inputs[i]?.layer)
        const described = (await conn.runAndReadAll(`DESCRIBE SELECT * FROM ${r.sql}`, r.params)).getRowObjectsJS() as { column_name: string, column_type: string }[]
        const geometry = described.find(d => IsGeometryType(d.column_type))
        const typeCrs = geometry ? /^GEOMETRY\('([^']+)'\)$/.exec(geometry.column_type)?.[1] ?? null : null
        const inputSrid = plan.geometry.type === "native" && geometry && !typeCrs ? plan.geometry.input_srids?.[inputs[i]?.label ?? ""] : undefined
        columns.push({
            names: new Set(described.map(d => String(d.column_name))),
            geometry: geometry?.column_name ?? null,
            crs: typeCrs ?? (inputSrid ? `EPSG:${Math.trunc(inputSrid)}` : null),
            assigned: !typeCrs && !!inputSrid,
        })
    }
    return columns
}

/**
 * The expression that aligns the geometry column of the files being combined, per file, before UNION. null when nothing needs doing.
 * If the CRS in the types differ, UNION fails with "Cannot cast GEOMETRY with CRS ..." (Earth Map Japan zip: only roadl is JGD2000 and the others are ITRF94).
 * - The Plan has an SRID (takes priority over .prj): everything is read as that SRID, so only the CRS in the type is dropped
 * - The type has no CRS, and the Plan has a per-input SRID (input_srids) for the file: that CRS is attached to the type (later steps read the SRID from the type)
 * - The CRS are not aligned and the import transforms (transform_srid): each file is transformed from its own CRS (values that cannot be transformed become
 *   no geometry). The target CRS is attached to the type, so the later step (buildSelect) does not transform again
 * - The CRS are not aligned and there is no transform: mixing coordinate values as they are would be wrong, so mixed_crs (choose a transform, or split the table)
 * The CRS is embedded in SQL, so only the form "EPSG:4612" (a string from the file) is accepted. Other forms, or files with an unknown CRS mixed in, also give mixed_crs
 */
const unifyCrs = (plan: ImportTablePlan, fileColumns?: FileColumns[]): ((column: string, file: FileColumns) => string) | null => {
    const withGeometry = (fileColumns ?? []).filter(c => c.geometry)
    const all = [...new Set(withGeometry.map(c => c.crs))]
    if (all.length < 2 && !withGeometry.some(c => c.assigned)) { return null }
    const g = plan.geometry
    if (g.type !== "native" || g.srid) { return column => `CAST(${column} AS GEOMETRY)` }
    const typed = (column: string, file: FileColumns) => file.assigned ? `ST_SetCRS(CAST(${column} AS GEOMETRY), '${file.crs}')` : column
    if (all.length < 2) { return typed }
    const to = g.transform_srid
    if (!to || all.some(c => !c || !/^[A-Z]+:\d+$/.test(c))) { throw new IngestError("mixed_crs", all.map(c => c ?? "unknown").join(", ")) }
    const target = `EPSG:${Math.trunc(to)}`
    return (column, file) => file.crs === target
        ? typed(column, file)
        : `ST_SetCRS(TRY(ST_Transform(CAST(${column} AS GEOMETRY), '${file.crs}', '${target}', always_xy := true)), '${target}')`
}

/** The read per input (in the same order as files). layer is the GDAL layer (one of source.layers), label is the name put in kz_source */
export interface ReadInput {
    layer?: string
    label?: string
}

/**
 * The read (to be placed in a FROM clause). With several files (a zip per prefecture in a scenario; source.entries / source.layers), the columns are aligned
 * by name and UNIONed (UNION ALL BY NAME; missing columns are NULL. A read that builds the header is built per file by ReadSource first).
 * With source_column, kz_source (the input's name) is added per input
 */
const buildReader = (
    plan: ImportTablePlan, files: string[], parts: (string | undefined)[], rawNames?: Set<string>, inputs: ReadInput[] = [], fileColumns?: FileColumns[],
    transforms: (string | null)[] = [],
): Reader => {
    const join = plan.scenario ? ScenarioOf(plan.scenario.id)?.plan.join : undefined
    if (join) { return buildJoinReader(plan, files, parts, join) }
    const sourceColumn = !!plan.source_column
    // The per-input read (source.input_reads) is overlaid on the per-file Plan
    const plans = filePlans(plan, files, inputs)
    if (files.length === 1 && !sourceColumn && !transforms[0]) { return buildFileReader(plans[0], files[0], rawNames, inputs[0]?.layer) }
    if (files.length === 0) { throw new IngestError("missing_file") }
    // If any file is read in the header-building way, all files are read that way (the number of header rows and the excluded rows are per file)
    const layout = plans.some(p => layoutOf(p))
    const readers = files.map((f, i) => buildFileReader(plans[i], f, rawNames, inputs[i]?.layer, fileColumns?.[i].names, layout))
    // A header-building read (an e-Stat CSV per prefecture has a 2-row header): the column names come from each file's header rows,
    // so no UNION is built here (layoutRelation)
    if (layout) {
        return {
            sql: "", params: [], gdal: false, layout: readers[0].layout,
            layoutFiles: readers.map((r, i) => ({
                sql: r.sql, params: r.params, label: sourceColumn ? inputs[i]?.label ?? "" : null, layout: r.layout!, input: inputs[i]?.label ?? null, transform: transforms[i] ?? null,
            })),
        }
    }
    // Align the geometry column to the first file's name (not when that file has another column with the same name)
    const geometry = plan.geometry.type === "native" ? fileColumns?.find(c => c.geometry)?.geometry ?? null : null
    const unify = unifyCrs(plan, fileColumns)
    const star = (i: number) => {
        const own = fileColumns?.[i].geometry
        const replace = own && unify ? ` REPLACE (${unify(ident(own), fileColumns![i])} AS ${ident(own)})` : ""
        return geometry && own && own !== geometry && !fileColumns![i].names.has(geometry) ? `*${replace} RENAME (${ident(own)} AS ${ident(geometry)})` : `*${replace}`
    }
    return {
        ...unionInputs(readers.map((r, i) => ({
            select: star(i), from: r.sql, params: r.params, label: sourceColumn ? inputs[i]?.label ?? "" : null, input: inputs[i]?.label ?? null, transform: transforms[i] ?? null,
        }))),
        gdal: readers[0].gdal,
        layout: null,
    }
}

/**
 * UNIONs the per-file reads (SELECT columns and FROM) by column name (UNION ALL BY NAME; missing columns are NULL). With a label, it is added as the value of kz_source.
 * With a per-input transform (transform in source.input_reads), the files of that input (consecutive files of the same input; a mesh of
 * Basic Map Information (Kiban Chizu Joho) is one input with several files) are UNIONed first and the transform is applied to that, and kz_source is added outside it
 * (the user's SQL cannot see or overwrite it). The transform has passed canonicalTransform (it has no parameters), so the only ? are the read and the kz_source value
 */
const unionInputs = (items: { select: string, from: string, params: (string | boolean)[], label: string | null, input: string | null, transform: string | null }[]):
    Pick<Reader, "sql" | "params" | "inputUnits"> => {
    const selects: { sql: string, params: (string | boolean)[] }[] = []
    const inputUnits: InputUnit[] = []
    for (let i = 0; i < items.length;) {
        const it = items[i]
        if (!it.transform) {
            // The ? of the name comes before the ? of the reader
            selects.push(it.label === null
                ? { sql: `SELECT ${it.select} FROM ${it.from}`, params: it.params }
                : { sql: `SELECT ${it.select}, ? AS ${SOURCE_LABEL_COLUMN} FROM ${it.from}`, params: [it.label, ...it.params] })
            i++
            continue
        }
        let j = i + 1
        while (j < items.length && items[j].input === it.input && items[j].transform === it.transform) { j++ }
        const unit = items.slice(i, j)
        const relation = TransformRelationSql(`(${unit.map(u => `SELECT ${u.select} FROM ${u.from}`).join(" UNION ALL BY NAME ")}) AS kz_input`, it.transform)
        const params = unit.flatMap(u => u.params)
        inputUnits.push({ input: it.input, sql: relation, params })
        selects.push(it.label === null
            ? { sql: `SELECT * FROM ${relation}`, params }
            : { sql: `SELECT *, ? AS ${SOURCE_LABEL_COLUMN} FROM ${relation}`, params: [it.label, ...params] })
        i = j
    }
    return { sql: `(${selects.map(x => x.sql).join(" UNION ALL BY NAME ")}) AS kz_src`, params: selects.flatMap(x => x.params), inputUnits }
}

/**
 * The read that joins the body and the position reference (the ABR scenario). Both are header CSVs read entirely as strings (so the leading 0 of lg_code is kept),
 * bodies are UNIONed by column name and position references too, then LEFT JOINed on join.keys to add join.columns of the position reference.
 * NULLs in keys are treated as equal (municipality rows have no machiaza_id). Key and column names are constants of the scenario (quoted with ident).
 * A position reference can have several rows with the same key (a block split by a road has two representative points), so it is reduced to one row per key
 * before joining (join.columns are the coordinates of representative points, so averaged; this keeps the body rows from multiplying)
 */
const buildJoinReader = (plan: ImportTablePlan, files: string[], parts: (string | undefined)[], join: { keys: string[], columns: string[] }): Reader => {
    if (plan.format !== "csv") { throw new IngestError("unsupported_option", "joined scenario must be csv") }
    const bodies = files.filter((_f, i) => parts[i] !== "pos")
    const positions = files.filter((_f, i) => parts[i] === "pos")
    if (bodies.length === 0) { throw new IngestError("missing_file") }
    const union = (fs: string[]) => fs.map(f => `SELECT * FROM read_csv(?, header = true, all_varchar = true, ${CsvLineOptionsFor(f).join(", ")})`).join(" UNION ALL BY NAME ")
    const keys = join.keys.map(ident)
    const sql = positions.length === 0
        ? `(${union(bodies)}) AS kz_src`
        : `(SELECT kz_b.*, ${join.columns.map(c => `kz_p.${ident(c)}`).join(", ")}
            FROM (${union(bodies)}) AS kz_b
            LEFT JOIN (SELECT ${[...keys, ...join.columns.map(c => `CAST(avg(TRY_CAST(${ident(c)} AS DOUBLE)) AS VARCHAR) AS ${ident(c)}`)].join(", ")}
                FROM (${union(positions)}) GROUP BY ${keys.join(", ")}) AS kz_p
              ON ${keys.map(k => `kz_b.${k} IS NOT DISTINCT FROM kz_p.${k}`).join(" AND ")}) AS kz_src`
    return { sql, params: [...bodies, ...positions], gdal: false, layout: null }
}

/**
 * The read per format (a table function to place in a FROM clause).
 * With a transform, source in the Plan's columns is a column name of the transform's output, so the columns read as strings for CSV (types) are limited to
 * names that also exist in the original file (rawNames) (naming a column that is not there in types makes read_csv fail; without rawNames, none are specified)
 */
const buildFileReader = (plan: ImportTablePlan, file: string, rawNames?: Set<string>, inputLayer?: string, fileNames?: Set<string>, forceLayout = false): Reader => {
    const layout = layoutOf(plan, forceLayout)
    const header = layout ? false : plan.header_rows === undefined ? undefined : plan.header_rows === 1
    if (["csv", "tsv"].includes(plan.format)) {
        // Raise the line limit (a geometry WKB column exceeds the default 2MB; also for CSVs written by kazamap)
        const opts: string[] = [...CsvLineOptionsFor(file)]
        const params: (string | boolean)[] = [file]
        if (header !== undefined) { opts.push("header = ?"); params.push(header) }
        if (plan.format === "tsv") { opts.push("delim = ?"); params.push("\t") }
        if (layout) {
            // Header rows may have a different number of columns
            opts.push("all_varchar = true", "null_padding = true")
        } else {
            // Columns with a given type or normalization are read as strings and converted in renderExpr (so inference does not turn "01101" into 1101)
            // With several files, only columns that the file has (fileNames; a missing column becomes NULL with UNION ALL BY NAME)
            const typed = (plan.columns ?? []).filter(c => c.include && (c.type || c.normalize.length > 0) && (!plan.transform || rawNames?.has(c.source))
                && (!fileNames || fileNames.has(c.source)))
            if (typed.length > 0) {
                opts.push(`types = {${typed.map(c => `${literal(c.source)}: 'VARCHAR'`).join(", ")}}`)
            }
        }
        return { sql: `read_csv(?${opts.map(o => `, ${o}`).join("")})`, params, gdal: false, layout }
    }
    if (plan.format === "xlsx") {
        const opts: string[] = []
        const params: (string | boolean)[] = [file]
        if (plan.sheet) { opts.push("sheet = ?"); params.push(plan.sheet) }
        if (plan.range) { opts.push("range = ?"); params.push(plan.range) }
        if (header !== undefined) { opts.push("header = ?"); params.push(header) }
        if (layout) {
            opts.push("all_varchar = true")
            // If the end of the range is specified, do not stop at an empty row in the middle (empty rows are excluded)
            if (plan.range?.includes(":")) { opts.push("stop_at_empty = false") }
        } else {
            // read_xlsx infers types from the first data row only, and makes a column of empty cells DOUBLE. A string in a later row would make the read fail,
            // so a column of empty cells is read as a string (the type is converted by the Plan's columns; the web UI puts a numeric type by guessing from values)
            opts.push("empty_as_varchar = true")
        }
        return { sql: `read_xlsx(?${opts.map(o => `, ${o}`).join("")})`, params, gdal: false, layout }
    }
    if (plan.format === "json") {
        return { sql: "read_json_auto(?)", params: [file], gdal: false, layout: null }
    }
    if (["parquet", "geoparquet"].includes(plan.format)) {
        return { sql: "read_parquet(?)", params: [file], gdal: false, layout: null }
    }
    if (GDAL_FORMATS.includes(plan.format)) {
        // With source.layers, the layer per input
        const layer = inputLayer ?? ("layer" in plan.source ? plan.source.layer : undefined)
        // Only the drivers of the format (so another driver is not chosen from the contents; GdalDriversOf)
        const drivers = GdalReadArgs(plan.format)
        const read = layer ? `ST_Read(?, ${drivers}, layer = ?)` : `ST_Read(?, ${drivers})`
        // Shapefile: restores the original names of fields that were given temporary names when the .dbf was rebuilt (the table in source.ts; as is when there is none)
        const sql = plan.format === "shapefile" ? DbfRenameSql(read, ShapefileRenames(file)) : read
        return { sql, params: layer ? [file, layer] : [file], gdal: true, layout: null }
    }
    throw new IngestError("unsupported_format", plan.format)
}

/** A layer of a GDAL-format file (the user's; FileGDB's GDB_ layers excluded). srid only for EPSG */
export interface GdalLayer {
    name: string
    srid: number | null
    feature_count: number | null
}

/**
 * The list of layers of a GDAL-format file (ST_Read_Meta). ST_Read_Meta does not take allowed_drivers, so a file opened with a driver
 * other than the format's (the contents are VRT etc.) gives read_failed and is not read
 */
export const GdalLayers = async (conn: DuckDBConnection, file: string, format: ImportTableFormat): Promise<GdalLayer[]> => {
    const rows = (await conn.runAndReadAll(`
        SELECT m.driver_short_name AS driver, l.name, l.feature_count,
            l.geometry_fields[1].crs.auth_name AS auth_name, l.geometry_fields[1].crs.auth_code AS auth_code
        FROM (SELECT driver_short_name, unnest(layers) AS l FROM ST_Read_Meta(?)) m`, [GdalMetaPath(format, file)])).getRowObjectsJS()
    const unexpected = rows.find(r => !(GdalDriversOf(format) ?? []).includes(String(r.driver)))
    if (unexpected) {
        throw new IngestError("read_failed", `not a ${format} file (${String(unexpected.driver)})`)
    }
    return rows.filter(r => IsGdalUserLayer(format, String(r.name))).map(r => {
        const code = r.auth_name === "EPSG" ? Number(r.auth_code) : NaN
        return {
            name: String(r.name),
            srid: Number.isInteger(code) && code > 0 ? code : null,
            feature_count: r.feature_count === null || r.feature_count === undefined ? null : Number(r.feature_count),
        }
    })
}

/**
 * Checks that the layer exists. ST_Read of DuckDB spatial 1.5.6 kills the whole process when given a layer name that does not exist (SIGBUS; confirmed).
 * The layer name is decided by the Plan (the user), so only names in the ST_Read_Meta list are passed to ST_Read.
 * SECURITY (process safety): keep this check before every ST_Read with a user-given layer name
 */
export const CheckGdalLayer = async (conn: DuckDBConnection, file: string, layer: string, format: ImportTableFormat) => {
    const layers = (await GdalLayers(conn, file, format)).map(l => l.name)
    if (!layers.includes(layer)) {
        throw new IngestError("layer_not_found", layers.join(", "))
    }
}

/**
 * DuckDB error -> IngestError. The message is cut to the first paragraph (CSV inference details etc. are long),
 * and the path of the import's temp directory is replaced with "<temp>" (so the API response does not show the server's internal path)
 */
export const ToReadError = (e: unknown, workDir: string): IngestError => {
    if (e instanceof IngestError) { return e }
    const message = ((e as Error)?.message ?? String(e))
        .split(/\n\s*\n/)[0]
        .replaceAll(workDir, "<temp>")
        .trim()
    if (/invalid unicode/i.test(message)) { return new IngestError("invalid_encoding", message) }
    if (/^Conversion Error/i.test(message)) { return new IngestError("invalid_value", message) }
    // A value that matches none of the date_format patterns (unmatched is an error; the column name and the value are shown)
    const unmatched = message.indexOf(DATE_FORMAT_ERROR_PREFIX)
    if (unmatched >= 0) { return new IngestError("invalid_value", message.slice(unmatched)) }
    return new IngestError("read_failed", message)
}

/**
 * Turns a header-building read (reader.layout) into a subquery that reads the header rows, builds the column names, and reads skipping the header rows.
 * With several files (reader.layoutFiles), it builds per file and then UNIONs by column name (missing columns are NULL; the same as the UNION in buildReader)
 */
const layoutRelation = async (conn: DuckDBConnection, reader: Reader): Promise<Pick<Reader, "sql" | "params" | "inputUnits">> => {
    const one = async (sql: string, params: (string | boolean)[], layout: SheetLayout) => {
        const n = layout.headerRows
        const positional = (await conn.runAndReadAll(`DESCRIBE SELECT * FROM ${sql}`, params)).getRowObjectsJS().map(d => String(d.column_name))
        const headerRows = n > 0
            ? (await conn.runAndReadAll(`SELECT * FROM ${sql} LIMIT ${n}`, params)).getRowsJS().map(r => r.map(v => v === null ? null : String(v)))
            : []
        return SheetLayoutRelationSql(sql, positional, CombineHeaderRows(headerRows, positional.length), n, layout.excludeRows)
    }
    if (!reader.layoutFiles) { return { sql: await one(reader.sql, reader.params, reader.layout!), params: reader.params } }
    const items: Parameters<typeof unionInputs>[0] = []
    for (const f of reader.layoutFiles) {
        items.push({ select: "*", from: await one(f.sql, f.params, f.layout), params: f.params, label: f.label, input: f.input, transform: f.transform })
    }
    return unionInputs(items)
}

/**
 * Checks the per-input transforms and turns them into a form that may be run (in the same order as files; null for an input without one). The SQL of the same input is checked once.
 * The read that joins the body and the position reference (the ABR scenario) does not read per input, so it cannot be used (unsupported_option)
 */
const inputTransformsOf = async (conn: DuckDBConnection, plan: ImportTablePlan, files: string[], inputs: ReadInput[]): Promise<(string | null)[]> => {
    if (!HasInputTransforms(plan)) { return [] }
    if (plan.scenario && ScenarioOf(plan.scenario.id)?.plan.join) { throw new IngestError("unsupported_option", "input transform is not available for the joined scenario") }
    const canonical = new Map<string, string | null>()
    const out: (string | null)[] = []
    for (const [i] of files.entries()) {
        const label = inputs[i]?.label
        if (label === undefined) { out.push(null); continue }
        if (!canonical.has(label)) {
            const sql = InputTransformSql(plan, label)
            canonical.set(label, sql ? await canonicalTransform(conn, sql).catch(e => { throw inputTransformError(e, label) }) : null)
        }
        out.push(canonical.get(label) ?? null)
    }
    return out
}

/** Adds which input's SQL it was to invalid_transform of a per-input transform (so the screen can show which file's SQL) */
const inputTransformError = (e: unknown, input: string | null) =>
    e instanceof IngestError && e.reason === "invalid_transform" && input !== null ? new IngestError("invalid_transform", `${input}: ${e.message}`) : e

/** DuckDB errors about column or function names in a transform (treated as invalid_transform, a problem of the SQL, not of the file) */
const TRANSFORM_BIND_ERROR_RE = /^(Binder|Catalog|Parser) Error/i

/** Checks the transform SQL and turns it into a form that may be run (shared/ingest/transform.ts). invalid_transform if it does not pass */
const canonicalTransform = async (conn: DuckDBConnection, sql: string) => {
    try {
        return await CanonicalTransformSql(sql, async (query, param) => {
            const v = (await conn.runAndReadAll(query, [param])).getRowsJS()[0]?.[0]
            return v === null || v === undefined ? "" : String(v)
        })
    } catch (e) {
        if (e instanceof TransformError) { throw new IngestError("invalid_transform", e.message) }
        throw e
    }
}

/**
 * Column names when the Plan omits columns: the source names as they are (letters lowercased when column_case is lower). Names starting with kz_ are columns that kazamap adds,
 * so src_ is prefixed (the same as the initial column names of the import screen; if the prefixed name overlaps another column, checkNames gives invalid_column_name)
 */
const defaultColumnName = (plan: ImportTablePlan, source: string) =>
    RenameReservedImportColumn(plan.column_case === "lower" ? source.toLowerCase() : source)

/** Checks the output column names (when the Plan does not specify them the source names are used as they are, so this is the first place they can be found out) */
const checkNames = (plan: ImportTablePlan, columns: ReadColumn[], extraColumns: (string | null)[]) => {
    // The geometry column, and the accuracy and address columns of geocode (added inside PG)
    const seen = new Set<string>(extraColumns.filter((c): c is string => c !== null))
    const bad: string[] = []
    for (const c of columns) {
        // Names starting with kz_ are columns kazamap adds (including names used inside _live for append)
        if (!IsValidPgIdentifier(c.name) || IsReservedImportColumn(c.name) || seen.has(c.name)) {
            bad.push(c.name)
        }
        seen.add(c.name)
    }
    if (bad.length > 0) {
        throw new IngestError("invalid_column_name", bad.join(", "))
    }
    if (columns.length > IMPORT_COLUMNS_MAX) {
        throw new IngestError("too_many_columns", String(columns.length))
    }
}

/**
 * Re-import: puts the types of the existing table's columns into columns whose type the Plan does not specify. Columns with a given type are read as strings and
 * converted (buildFileReader), so a column of only "F" is not inferred as BOOLEAN by the CSV inference and put "false" into a text column.
 * For a CSV / TSV that omits columns, the column names are read first to build columns (source name = column name after import; the same as when omitted)
 */
const withExistingTypes = async (
    conn: DuckDBConnection, plan: ImportTablePlan, files: string[], parts: (string | undefined)[], columnTypes: Partial<Record<string, ImportColumnType>>, workDir: string,
    inputs: ReadInput[] = [],
): Promise<ImportTablePlan> => {
    if (Object.keys(columnTypes).length === 0) { return plan }
    const typed = (c: ImportColumn): ImportColumn => c.include && !c.type && columnTypes[c.name] ? { ...c, type: columnTypes[c.name]! } : c
    if (plan.columns) { return { ...plan, columns: plan.columns.map(typed) } }
    // With a transform (including per-input transforms), the source names and the imported names do not match (types are decided by ReadSource from the existing table's column types)
    if (!["csv", "tsv"].includes(plan.format) || anyLayout(plan, files, inputs) || plan.transform || HasInputTransforms(plan)) { return plan }
    const reader = buildReader(plan, files, parts, undefined, inputs)
    try {
        // The column of the input's name is a column kazamap adds (ReadSource adds it last)
        const names = (await conn.runAndReadAll(`DESCRIBE SELECT * FROM ${reader.sql}`, reader.params)).getRowObjectsJS().map(d => String(d.column_name)).filter(n => n !== SOURCE_LABEL_COLUMN)
        return { ...plan, columns: names.map(n => typed({ source: n, name: defaultColumnName(plan, n), type: null, include: true, normalize: [] })) }
    } catch (e) {
        throw ToReadError(e, workDir)
    }
}

/**
 * Reads as the Plan says and makes the converted result in kz_out. conn is the connection from OpenIngestDuckDB (made and thrown away per import).
 * sourcePath is the path PrepareSource returned, and workDir is the import's temp directory (removed from error messages)
 */
export const ReadSource = async (
    conn: DuckDBConnection, plan: ImportTablePlan, sourcePaths: string | string[], workDir: string, parts: (string | undefined)[] = [],
    columnTypes: Partial<Record<string, ImportColumnType>> = {}, inputs: ReadInput[] = [], opts: { externalTarget?: boolean, keepMultiColumns?: string[] } = {},
): Promise<ReadResult> => {
    const files = Array.isArray(sourcePaths) ? sourcePaths : [sourcePaths]
    plan = await withExistingTypes(conn, plan, files, parts, columnTypes, workDir, inputs)
    const layer = "layer" in plan.source ? plan.source.layer : undefined
    let fileColumns: FileColumns[] | undefined
    let transforms: (string | null)[]
    try {
        // Per-input transforms. The check is the same as the top-level transform (invalid_transform if it does not pass)
        transforms = await inputTransformsOf(conn, plan, files, inputs)
        // A missing layer becomes layer_not_found first (before looking up per-file columns)
        if (GDAL_FORMATS.includes(plan.format)) {
            for (const [i, f] of files.entries()) {
                const l = inputs[i]?.layer ?? layer
                if (l) { await CheckGdalLayer(conn, f, l, plan.format) }
            }
        }
        fileColumns = await describeFiles(conn, plan, files, inputs, transforms)
    } catch (e) {
        throw ToReadError(e, workDir)
    }
    let reader = buildReader(plan, files, parts, undefined, inputs, fileColumns, transforms)
    let described: { column_name: string, column_type: string }[]
    // Number of rows cut at +-180 over the antimeridian (those cut before dissolve plus those cut in kz_out)
    let antimeridianCut = 0
    try {
        // Macros for normalization and meshes
        for (const sql of IngestMacrosSql()) { await conn.run(sql) }
        if (reader.layout) {
            // Reads the header rows to build the column names, and replaces the reader with a subquery that reads skipping the header rows
            reader = { ...reader, ...await layoutRelation(conn, reader), layoutFiles: undefined }
        }
        // Per-input transforms are DESCRIBEd first per input. An error in a column or function name becomes invalid_transform of that input
        // (after combining, it could not be told apart from an error in the file of an input without a transform)
        for (const u of reader.inputUnits ?? []) {
            await conn.runAndReadAll(`DESCRIBE SELECT * FROM ${u.sql}`, u.params).catch(e => {
                const err = ToReadError(e, workDir)
                throw err.reason === "read_failed" && TRANSFORM_BIND_ERROR_RE.test(err.message) ? inputTransformError(new IngestError("invalid_transform", err.message), u.input) : err
            })
        }
        const rowFilter = scenarioRowFilterSql(plan)
        const scoped = (r: Reader): Reader => rowFilter ? { ...r, sql: `(SELECT * FROM ${r.sql} WHERE ${rowFilter}) AS kz_scoped` } : r
        reader = scoped(reader)
        if (plan.transform) {
            if (["csv", "tsv"].includes(plan.format) && !reader.layout && (plan.columns ?? []).some(c => c.include && (c.type || c.normalize.length > 0))) {
                // Columns with a given type that also exist in the original file are read as strings (so "01101" passed through by the transform does not become 1101).
                // The range filter is also applied to the rebuilt read (it was dropped when rebuilding)
                const raw = (await conn.runAndReadAll(`DESCRIBE SELECT * FROM ${reader.sql}`, reader.params)).getRowObjectsJS().map(d => String(d.column_name))
                reader = scoped(buildReader(plan, files, parts, new Set(raw), inputs, fileColumns, transforms))
            }
            reader.sql = TransformRelationSql(reader.sql, await canonicalTransform(conn, plan.transform.sql))
        }
        described = (await conn.runAndReadAll(`DESCRIBE SELECT * FROM ${reader.sql}`, reader.params)).getRowObjectsJS() as typeof described
        if (plan.dissolve) {
            // Combines rows: one row per value of by, geometries are ST_Union'ed into a Multi. Only broken polygons get ST_MakeValid before combining
            const geom = described.find(d => IsGeometryType(d.column_type))?.column_name
            if (!geom) { throw new IngestError("geometry_not_found") }
            const names = new Set(described.map(d => d.column_name))
            const missing = plan.dissolve.by.filter(b => !names.has(b))
            if (missing.length > 0) { throw new IngestError("column_not_found", missing.join(", ")) }
            const by = plan.dissolve.by.map(ident).join(", ")
            const g = ident(geom)
            // If the source is lon/lat, cut at +-180 over the antimeridian before combining (so shapes covering opposite sides are not combined).
            // The rows before combining go into a temp table to cut (the file is read once). Projected shapes are cut after the transform to 4326 (below)
            const dissolveSrid = plan.geometry.type === "native"
                ? plan.geometry.srid ?? SridOfGeometryType(described.find(d => d.column_name === geom)!.column_type) ?? 0 : 0
            if (dissolveSrid === 4326 || DescribeSrid(dissolveSrid)?.kind === "geographic") {
                await conn.run(`CREATE OR REPLACE TEMP TABLE ${DISSOLVE_SRC_TABLE} AS SELECT * FROM ${reader.sql}`, reader.params)
                antimeridianCut += await CutAtAntimeridian(conn, DISSOLVE_SRC_TABLE, g)
                reader = { ...reader, sql: DISSOLVE_SRC_TABLE, params: [] }
            }
            reader.sql = `(SELECT ${by}, ST_Multi(ST_Union_Agg(CASE WHEN ST_IsValid(${g}) THEN ${g} ELSE ST_MakeValid(${g}) END)) AS ${g} FROM ${reader.sql} GROUP BY ${by}) AS kz_dissolved`
            described = (await conn.runAndReadAll(`DESCRIBE SELECT * FROM ${reader.sql}`, reader.params)).getRowObjectsJS() as typeof described
        }
    } catch (e) {
        const err = ToReadError(e, workDir)
        // A wrong column or function name in the top-level transform is returned as a problem of the SQL, not of the file (per-input transforms were handled per input above)
        if (plan.transform && err.reason === "read_failed" && TRANSFORM_BIND_ERROR_RE.test(err.message)) {
            throw new IngestError("invalid_transform", err.message)
        }
        throw err
    }
    const sourceTypes = new Map(described.map(d => [d.column_name, d.column_type]))
    const sourceType = (name: string) => {
        const t = sourceTypes.get(name)
        if (t === undefined) { throw new IngestError("column_not_found", name) }
        return t
    }

    // Geometry
    const g = plan.geometry
    let geomExpr: string | null = null
    let geomColumn: string | null = null
    let nativeSource: string | null = null
    let joinExpr: string | null = null
    let codeJoin: ReadCodeJoin | null = null
    let geocode: ReadGeocode | null = null
    let srid = 0
    if (g.type === "native") {
        nativeSource = described.find(d => IsGeometryType(d.column_type))?.column_name ?? null
        if (!nativeSource) { throw new IngestError("geometry_not_found") }
        geomExpr = ident(nativeSource)
        srid = g.srid ?? SridOfGeometryType(sourceType(nativeSource)) ?? 0
        geomColumn = g.column
    } else if (g.type === "xy") {
        sourceType(g.x)
        sourceType(g.y)
        // Rows with empty or non-numeric coordinates get no geometry
        geomExpr = XyGeometryExpr(ident(g.x), ident(g.y))
        srid = g.srid
        geomColumn = g.column
    } else if (g.type === "wkt" || g.type === "wkb" || g.type === "geojson") {
        // Parsing strings (wkb is a BLOB or a hex string; a broken value gives no geometry)
        geomExpr = StringGeometryExpr(g.type, ident(g.source), sourceType(g.source))
        srid = g.srid
        geomColumn = g.column
    } else if (g.type === "grid") {
        // Region pack grid codes (Standard Grid Square etc.) -> polygons (values that are not grid codes give no geometry)
        sourceType(g.source)
        const grid = GridOf(g.grid)
        if (!grid) { throw new IngestError("invalid_plan", `grid "${g.grid}" is not in this build`) }
        geomExpr = ApplySqlTemplate(grid.sql, ident(g.source))
        srid = grid.srid
        geomColumn = g.column
    } else if (g.type === "code_join") {
        // The original value is passed as a string (the ".0" of a decimal type like "13101.0" is dropped; aligning it to the key happens inside PG)
        joinExpr = LookupKeyExpr(ident(g.source), sourceType(g.source))
        codeJoin = { kind: g.code, column: g.column }
    } else if (g.type === "geocode") {
        // The address columns are joined in order into one string (parsing and matching are done by the parent in PG against the reference data)
        g.sources.forEach(sourceType)
        joinExpr = `NULLIF(concat_ws('', ${g.sources.map(src => `CAST(${ident(src)} AS VARCHAR)`).join(", ")}), '')`
        geocode = { geocoder: g.geocoder, column: g.column, levelColumn: g.level_column, addressColumn: g.address_column }
    }
    // Transforms at import time (4326 only). Without a known source SRID it cannot transform. Values that cannot be transformed get no geometry
    const transformTo = "transform_srid" in g ? g.transform_srid : null
    if (geomExpr && transformTo && srid !== transformTo) {
        if (!(srid > 0)) { throw new IngestError("unknown_srid", "transform_srid needs the source SRID") }
        geomExpr = `TRY(ST_Transform(${geomExpr}, 'EPSG:${Math.trunc(srid)}', 'EPSG:${Math.trunc(transformTo)}', always_xy := true))`
        srid = transformTo
    }
    // Split by world grid square: the grid is lat/lon, so it is cut after converting to 4326
    if (geomExpr && plan.split && srid !== 4326) {
        if (!(srid > 0)) { throw new IngestError("unknown_srid", "split needs the source SRID") }
        geomExpr = `TRY(ST_Transform(${geomExpr}, 'EPSG:${Math.trunc(srid)}', 'EPSG:4326', always_xy := true))`
        srid = 4326
    }

    // Re-importing an exported file: if the file has a kz_uid column, it is not an imported column but is used as the row's kz_uid.
    // For a Plan that lists columns, only when that column is listed with include: true (if removed, new kz_uid values are assigned). In that case, the other columns
    // kazamap adds (kz_id, kz_created_at, ...) are not imported either (version ids and times are reassigned by kazamap).
    // Not used when the destination is an external table: kz_uid and the other kazamap columns are read as ordinary columns (with the src_ prefix)
    const uidSource = opts.externalTarget ? null : plan.columns
        ? plan.columns.find(c => c.include && IsImportUidSource(c.source))?.source ?? null
        : described.find(d => IsImportUidSource(d.column_name))?.column_name ?? null
    if (uidSource !== null) { sourceType(uidSource) }
    // Splitting turns one row into several, so the file's kz_uid cannot be used as the row's kz_uid (remove kz_uid from columns to assign new ones)
    if (uidSource !== null && plan.split) { throw new IngestError("invalid_plan", `split cannot keep the ${IMPORT_COLUMNS.uid} column of the source`) }
    const skipped = (source: string) => uidSource !== null && IsImportSystemSource(source)
    // Re-importing into an append table needs key columns or kz_uid (for a Plan that omits columns, this is the first place it can be found out; checkKeyColumns in shared)
    if (plan.table_mode === "append" && plan.target.if_exists !== "error" && !plan.key_columns && uidSource === null) {
        throw new IngestError("invalid_key", "key columns are required (the source has no kz_uid column)")
    }

    // Columns
    const selected = plan.columns
        ? plan.columns.filter(c => c.include && !skipped(c.source)).map(c => ({ source: c.source, name: c.name, type: c.type, normalize: c.normalize, timezone: c.timezone, date_format: c.date_format }))
        : described
            .filter(d => d.column_name !== nativeSource && d.column_name !== SOURCE_LABEL_COLUMN && !(reader.gdal && d.column_name === GDAL_FID_COLUMN))
            .filter(d => !skipped(d.column_name))
            .map(d => ({ source: d.column_name, name: defaultColumnName(plan, d.column_name), type: null, normalize: [], timezone: undefined, date_format: undefined }))
    // Type: the Plan's setting -> the type of the existing table's column (re-import; so inference per file does not change the type) -> inference
    const columns: ReadColumn[] = selected.map(c => ({ name: c.name, type: c.type ?? columnTypes[c.name] ?? InferImportType(sourceType(c.source)) }))
    // Columns for value code -> name (after the columns; type text)
    const lookups = plan.lookups ?? []
    for (const l of lookups) {
        sourceType(l.source)
        columns.push({ name: l.name, type: "text" })
    }
    checkNames(plan, columns, [
        geomColumn ?? codeJoin?.column ?? geocode?.column ?? null, geocode?.levelColumn ?? null, geocode?.addressColumn ?? null,
        plan.split?.code_column ?? null, plan.split?.part_column ?? null,
    ])

    // Columns with normalization convert the type from the normalized string. The date format comes after normalization and before the type conversion.
    // The base date is the time of the run (also for every scheduled import), as a date in the column's timezone (this process's if none)
    const now = new Date()
    const exprs = selected.map((c, i) => {
        const normalized = NormalizeExpr(ident(c.source), c.normalize)
        // A column whose source value is already a date or time type gets no format (IsDateTimeDuckType)
        const formatted = c.date_format && !IsDateTimeDuckType(sourceType(c.source)) ? dateFormatExpr(normalized ?? ident(c.source), c.name, c.date_format, columns[i].type, c.timezone, now) : null
        const sourceExpr = formatted ?? normalized ?? ident(c.source)
        return `${renderExpr(sourceExpr, formatted || normalized ? "VARCHAR" : sourceType(c.source), columns[i].type, c.timezone)} AS c${i}`
    })
    for (const [k, l] of lookups.entries()) {
        const table = `${LOOKUP_TABLE_PREFIX}${k}`
        await loadLookup(conn, table, l.values)
        exprs.push(`${LookupExpr(table, LookupKeyExpr(ident(l.source), sourceType(l.source)))} AS c${selected.length + k}`)
    }
    // The input's name (source_column): after the imported columns and lookups. It is a column kazamap adds, so it is added after checkNames
    if (plan.source_column) {
        if (columns.some(c => c.name === IMPORT_SOURCE_COLUMN)) { throw new IngestError("invalid_column_name", IMPORT_SOURCE_COLUMN) }
        columns.push({ name: IMPORT_SOURCE_COLUMN, type: "text" })
        exprs.push(`${ident(SOURCE_LABEL_COLUMN)} AS c${columns.length - 1}`)
    }
    if (geomExpr) { exprs.push(`${geomExpr} AS ${GEOM_COLUMN}`) }
    if (joinExpr) { exprs.push(`${joinExpr} AS ${JOIN_COLUMN}`) }
    if (exprs.length === 0) { throw new IngestError("no_columns") }
    if (uidSource !== null) { exprs.push(`TRIM(CAST(${ident(uidSource)} AS VARCHAR)) AS ${UID_COLUMN}`) }
    try {
        await conn.run(`CREATE TABLE ${OUT_TABLE} AS SELECT ${exprs.join(", ")} FROM ${reader.sql}`, reader.params)
        if (plan.split && geomExpr) {
            // The mesh code and original row number columns (last among the imported columns; kazamap adds them, so checkNames only saw the names above). Cutting at the antimeridian is also done inside
            antimeridianCut += (await SplitByWorldMesh(conn, OUT_TABLE, GEOM_COLUMN, columns.length, plan.split)).antimeridianCut
            columns.push({ name: plan.split.code_column, type: "text" }, { name: plan.split.part_column, type: "bigint" })
        } else if (plan.split) {
            // code_join, geocode: the shape is built inside PG, so splitting is also done by write.ts (PG). Here only the original row number (write.ts adds the mesh code column)
            await NumberRows(conn, OUT_TABLE, columns.length)
            columns.push({ name: plan.split.part_column, type: "bigint" })
        } else if (geomExpr && (srid === 4326 || DescribeSrid(srid)?.kind === "geographic")) {
            // Lon/lat shapes that jump 180 degrees or more are cut at +-180 (shapes imported in a projected CRS are not cut)
            antimeridianCut += await CutAtAntimeridian(conn, OUT_TABLE, GEOM_COLUMN)
        }
    } catch (e) {
        throw ToReadError(e, workDir)
    }
    if (uidSource !== null) {
        // kz_uid must have the UID shape and be unique within the file (matching is undecided otherwise, so the import stops; the same as key columns)
        const uids = (await conn.runAndReadAll(`
            SELECT count(*) FILTER (WHERE ${UID_COLUMN} IS NULL OR NOT regexp_full_match(${UID_COLUMN}, '${UID_RE.source}')) AS bad,
                   (SELECT ${UID_COLUMN} FROM ${OUT_TABLE} GROUP BY ${UID_COLUMN} HAVING count(*) > 1 ORDER BY ${UID_COLUMN} LIMIT 1) AS dup
            FROM ${OUT_TABLE}`)).getRowObjectsJS()[0] as { bad: bigint, dup: string | null }
        if (Number(uids.bad) > 0) { throw new IngestError("invalid_key", `${uids.bad} rows have an empty or malformed ${IMPORT_COLUMNS.uid}`) }
        if (uids.dup !== null) { throw new IngestError("invalid_key", `duplicate ${IMPORT_COLUMNS.uid}: ${uids.dup}`) }
    }

    const stats = (await conn.runAndReadAll(geomExpr ? `
        SELECT count(*) AS n,
               count(${GEOM_COLUMN}) AS with_geom,
               list(DISTINCT CAST(ST_GeometryType(${GEOM_COLUMN}) AS VARCHAR)) FILTER (WHERE ${GEOM_COLUMN} IS NOT NULL) AS types,
               COALESCE(bool_or(ST_HasZ(${GEOM_COLUMN})), false) AS z,
               COALESCE(bool_or(ST_HasM(${GEOM_COLUMN})), false) AS m,
               min(ST_NumGeometries(${GEOM_COLUMN})) AS min_parts,
               max(ST_NumGeometries(${GEOM_COLUMN})) AS max_parts,
               COALESCE(sum(ST_NPoints(${GEOM_COLUMN})), 0) AS points
        FROM ${OUT_TABLE}` : `SELECT count(*) AS n FROM ${OUT_TABLE}`)).getRowObjectsJS()[0] as {
        n: bigint, with_geom?: bigint, types?: string[] | null, z?: boolean, m?: boolean, min_parts?: number | null, max_parts?: number | null, points?: bigint | number
    }
    const rowCount = Number(stats.n)
    // A table with 0 rows is not made (a header-only CSV, or an xlsx whose title row was read as column names)
    if (rowCount === 0) {
        throw new IngestError("no_rows", plan.format === "xlsx" && !plan.range ? "set range / header_rows (the sheet may have a title row)" : undefined)
    }

    let geometry: ReadGeometry | null = null
    let hexExpr: string | null = null
    if (geomColumn) {
        const types = (stats.types ?? []).map(t => POSTGIS_TYPES[t] ?? "Geometry")
        // If only a single type and its Multi are mixed (Polygon and MultiPolygon etc.; rows cut at the antimeridian become Multi), align to Multi
        const multi = types.find(t => SINGLE_OF[t])
        const mixed = types.length === 2 && !!multi && types.includes(SINGLE_OF[multi])
        let base = types.length === 1 ? types[0] : mixed ? multi! : "Geometry"
        let single = mixed ? `ST_Multi(${GEOM_COLUMN})` : GEOM_COLUMN
        // If the whole is a Multi type with only one part, use the single type (a Shapefile's polygons all come as MultiPolygon, for example).
        // Reference data scenarios stay Multi (swapping would make column types differ; the result of dissolve is also promised to be Multi).
        // Also stay Multi when importing into an existing table's Multi column (re-import)
        if (SINGLE_OF[base] && !plan.scenario && !plan.dissolve && !opts.keepMultiColumns?.includes(geomColumn) && Number(stats.min_parts) === 1 && Number(stats.max_parts) === 1) {
            base = SINGLE_OF[base]
            // DuckDB spatial has no ST_GeometryN, so the first of ST_Dump (the thing itself, since it has one part)
            single = `ST_Dump(${GEOM_COLUMN})[1].geom`
        }
        // PostGIS typmod also fixes the dimension (a 2D geometry cannot go into a Z column). If any has Z / M, align them all (missing coordinates are 0)
        let forced = single
        if (stats.z && stats.m) { forced = `ST_Force4D(${single}, 0, 0)` }
        else if (stats.z) { forced = `ST_Force3DZ(${single}, 0)` }
        else if (stats.m) { forced = `ST_Force3DM(${single}, 0)` }
        geometry = { column: geomColumn, geomType: `${base}${stats.z ? "Z" : ""}${stats.m ? "M" : ""}`, srid }
        hexExpr = `ST_AsHEXWKB(${forced})`
    }

    const outColumns = [...(uidSource !== null ? [UID_COLUMN] : []), ...columns.map((_c, i) => `c${i}`), ...(hexExpr ? [hexExpr] : []), ...(joinExpr ? [JOIN_COLUMN] : [])]
    return {
        columns,
        geometry,
        codeJoin,
        geocode,
        rowCount,
        nullGeometryRows: geomColumn ? rowCount - Number(stats.with_geom ?? 0) : 0,
        sourceUid: uidSource !== null,
        antimeridianCut,
        rows: async function* () {
            const select = `SELECT ${outColumns.join(", ")} FROM ${OUT_TABLE}`
            // With many shapes that have many points, the hex WKB of one chunk (up to 2048 rows) exceeds memory_limit
            // (e.g. national forecast regions: 67 rows, 733 MB of WKB, about 1.5 GB as hex -> Out of Memory).
            // So it is fetched in rowid windows by the running total of points (a window may exceed the limit by one row). When small, one read as before
            const windows = hexExpr && Number(stats.points ?? 0) > STREAM_WINDOW_POINTS ? await rowWindows(conn) : null
            for (const w of windows ?? [null]) {
                const result = await conn.stream(w ? `${select} WHERE rowid BETWEEN ${w.lo} AND ${w.hi}` : select)
                for await (const rows of result.yieldRowsJs()) {
                    yield rows as (string | null)[][]
                }
            }
        },
    }
}

/** Number of points per window when splitting the output (rows) (about 64 MB of 2D WKB, about 128 MB as hex) */
const STREAM_WINDOW_POINTS = 4_000_000

/** Number of points per row of kz_out (only inside rowWindows) */
const POINTS_TABLE = "kz_points"

/**
 * Splits kz_out into rowid windows (inclusive at both ends) where the running total of points reaches STREAM_WINDOW_POINTS each.
 * The point counts are first put into another table (a window function directly over kz_out holds the geometry column too and exceeds memory_limit; confirmed on DuckDB 1.5.6)
 */
const rowWindows = async (conn: DuckDBConnection): Promise<{ lo: number, hi: number }[]> => {
    await conn.run(`CREATE OR REPLACE TEMP TABLE ${POINTS_TABLE} AS SELECT rowid AS r, COALESCE(ST_NPoints(${GEOM_COLUMN}), 0) AS p FROM ${OUT_TABLE}`)
    try {
        const rows = (await conn.runAndReadAll(`
            SELECT min(r) AS lo, max(r) AS hi
            FROM (SELECT r, sum(p) OVER (ORDER BY r) AS acc FROM ${POINTS_TABLE})
            GROUP BY acc // ${STREAM_WINDOW_POINTS} ORDER BY lo`)).getRowObjectsJS() as { lo: bigint, hi: bigint }[]
        return rows.map(r => ({ lo: Number(r.lo), hi: Number(r.hi) }))
    } finally {
        await conn.run(`DROP TABLE IF EXISTS ${POINTS_TABLE}`)
    }
}

/**
 * The overall extent of the geometries in the result ReadSource made (kz_out), and points chosen scattered over the whole (the hints of the upload step; hints.ts).
 * A point is the centroid of a line or polygon (the same as the browser's scoring, sridCandidates in preview.ts). Without geometry, the extent is null and the points are empty.
 * The extent stays in the source CRS. If the values are degrees, the narrower of the extent and the one with longitude shifted to 0-360 (crossing the antimeridian gives two boxes).
 * The shift is per shape box: if the east end is negative, +360; if the west end is 0 or more, as is; a shape crossing 0 is treated as the whole 0-360
 * (a shape joined into one over the antimeridian cannot be split and stays wide; an import cuts it at +-180). If not degrees, one box
 */
export const ReadOutExtent = async (conn: DuckDBConnection, maxPoints: number): Promise<{ bbox: LonLatBoxes | null, points: [number, number][] }> => {
    const g = GEOM_COLUMN
    const has = (await conn.runAndReadAll(`SELECT count(*)::INTEGER AS n FROM (DESCRIBE ${OUT_TABLE}) WHERE column_name = '${g}'`)).getRowObjectsJS()[0]
    if (!Number(has?.n)) { return { bbox: null, points: [] } }
    const box = (await conn.runAndReadAll(`
        SELECT min(x0) AS x0, min(y0) AS y0, max(x1) AS x1, max(y1) AS y1,
               min(CASE WHEN x1 < 0 THEN x0 + 360 WHEN x0 >= 0 THEN x0 ELSE 0 END) AS sx0,
               max(CASE WHEN x1 < 0 THEN x1 + 360 WHEN x0 >= 0 THEN x1 ELSE 360 END) AS sx1
        FROM (SELECT ST_XMin(${g}) AS x0, ST_YMin(${g}) AS y0, ST_XMax(${g}) AS x1, ST_YMax(${g}) AS y1
              FROM ${OUT_TABLE} WHERE ${g} IS NOT NULL AND NOT ST_IsEmpty(${g}))`)).getRowObjectsJS()[0] as Record<"x0" | "y0" | "x1" | "y1" | "sx0" | "sx1", number | null>
    const plain = [box.x0, box.y0, box.x1, box.y1]
    const bbox = plain.every(v => v !== null && Number.isFinite(v))
        ? NarrowerBoxes(plain as number[], [box.sx0, box.y0, box.sx1, box.y1] as number[]) ?? [plain as LonLatBoxes[number]]
        : null
    const points = (await conn.runAndReadAll(`
        SELECT ST_X(c) AS x, ST_Y(c) AS y FROM (
            SELECT ST_Centroid(${g}) AS c FROM (SELECT ${g} FROM ${OUT_TABLE} WHERE ${g} IS NOT NULL AND NOT ST_IsEmpty(${g}))
            USING SAMPLE reservoir(${Math.max(1, Math.floor(maxPoints))} ROWS) REPEATABLE (1)
        ) WHERE isfinite(ST_X(c)) AND isfinite(ST_Y(c))`)).getRowObjectsJS() as { x: number, y: number }[]
    return { bbox, points: points.map(p => [p.x, p.y]) }
}

const COPY_ESCAPES: Record<string, string> ={ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" }
/** Amount of text WriteCopyFile accumulates before writing (in characters) */
const COPY_FLUSH_CHARS = 16 * 1024 * 1024
/** One value in COPY text format (newline, tab and \ are escaped, so one record is always one line) */
const copyValue = (v: string | null) => v === null ? "\\N" : v.replace(/[\\\t\n\r]/g, c => COPY_ESCAPES[c])

/**
 * Writes kz_out to a file in PG COPY (text format). The column order is the same as copyColumns of BuildImportDdl in write.ts:
 * plain is kz_uid, data columns, geometry; append is kz_id, kz_uid, kz_created_user_uid, data columns, geometry.
 * uid / id are made with Node's CSPRNG (the table default expression calls gen_random_uuid() 16 times per row, which is slow).
 * With read.sourceUid, kz_uid is the file's (the first value of the row; ReadSource already checked its shape and uniqueness), and only the append kz_id is made
 */
export const WriteCopyFile = async (
    read: ReadResult,
    file: string,
    options: { tableMode: ImportTablePlan["table_mode"], userUid: string | null, signal: AbortSignal },
    onRows: (processed: number) => void,
): Promise<void> => {
    const append = options.tableMode === "append"
    const userUid = options.userUid === null ? "\\N" : copyValue(options.userUid)
    let processed = 0
    async function* lines() {
        for await (const rows of read.rows()) {
            // How many to make: per row, kz_uid (when the file's is not used) and the append kz_id
            const perRow = (read.sourceUid ? 0 : 1) + (append ? 1 : 0)
            const uids = perRow > 0 ? GenerateUids(rows.length * perRow) : []
            // With rows of big shapes, one string for the whole chunk would exceed the V8 string limit (about 512M characters), so it is emitted per accumulated amount
            let text = ""
            for (const [i, row] of rows.entries()) {
                const uid = read.sourceUid ? copyValue(row[0]) : uids[i * perRow + perRow - 1]
                const values = read.sourceUid ? row.slice(1) : row
                const head = append ? `${uids[i * perRow]}\t${uid}\t${userUid}` : uid
                text += head + (values.length > 0 ? "\t" + values.map(copyValue).join("\t") : "") + "\n"
                if (text.length >= COPY_FLUSH_CHARS) {
                    yield text
                    text = ""
                }
            }
            processed += rows.length
            onRows(processed)
            if (text) { yield text }
        }
    }
    await pipeline(Readable.from(lines()), createWriteStream(file), { signal: options.signal })
}
