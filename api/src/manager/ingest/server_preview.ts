import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ImportServerInspection, ImportTableFormat } from "kazamap-shared/types/import"
import { GdalReadArgs } from "kazamap-shared/ingest/duckdb_types"
import { TableReaderOf } from "kazamap-shared/plugin/registry"
import type { TableReaderDef } from "kazamap-shared/plugin/types"
import { OpenIngestDuckDB } from "./duckdb"
import { IngestError } from "./error"
import { CheckGdalLayer, GdalLayers } from "./read"
import { PrepareReaderTable, PrepareServerPreviewSource, ReaderArchiveClasses, ServerPreviewEntries, UnzipLimit } from "./source"

// Server preview: reads formats the browser (DuckDB-WASM) cannot read (FileGDB, Basic Map Information (Kiban Chizu Joho) from region packs) from the uploaded file (tus),
// and returns the list of layers and the first rows (GeoParquet). The browser shows them as a parquet preview (grid, map, SRID and column settings work as they are).
//
// Runs in a child process (worker/ingest_child.ts), like the import read (a native GDAL crash does not take down the api).
// DuckDB uses the same sandbox as imports (nothing outside the preview work directory can be read or written). Does not touch the DB, Redis or settings

/** Parent -> child */
export interface ChildPreviewInput {
    type: "preview"
    /** inspect: the targets inside a zip and the list of layers / rows: that plus writing the first rows to outFile (parquet) */
    action: "inspect" | "rows"
    format: ImportTableFormat
    /** The uploaded file (the tus data file). Only Node reads it (to unpack a zip); it is not given to DuckDB */
    sourcePath: string
    entry?: string
    layer?: string
    /** Work directory for unpacked files (per uploaded file; the unpacking of the same entry is reused) */
    workDir: string
    outFile: string
    rowLimit: number
    /** Size limit of the uploaded file (setting). The unzip limit is UnzipLimit in source.ts */
    maxExtractBytes: number
    memoryLimit?: string
}

/** Child -> parent */
export interface ChildPreviewResult {
    inspection: ImportServerInspection
    /** For rows, the number of rows written */
    rows: number | null
}

/** Marker that unpacking finished (its contents are the path given to DuckDB, relative to the work directory) */
const READY_FILE = ".ready"
/** Where the reader's bundled zips (the item zips of Basic Map Information (Kiban Chizu Joho)) are kept, reused for the class list and the per-class unpacking (inside the per-upload work directory) */
const bundleDir = (input: ChildPreviewInput) => path.join(input.workDir, "reader_bundles")

/** A DuckDB string literal (bind parameters cannot be used inside COPY; the values are only paths in the work directory and layer names checked against the list) */
const literal = (s: string) => {
    if (s.includes("\0")) { throw new IngestError("read_failed", "NUL in a name") }
    return `'${s.replaceAll("'", "''")}'`
}

/**
 * Prepares the directory where the target (format and entry) is unpacked. A previous unpacking is reused (a big FileGDB is not unpacked every time it is opened).
 * The parent runs previews of the same uploaded file one at a time, so races are not considered here
 */
const prepare = async (input: ChildPreviewInput, entry: string): Promise<string> => {
    // Region pack readers (Basic Map Information (Kiban Chizu Joho)) unpack per class (layer)
    const reader = TableReaderOf(input.format)
    const key = createHash("sha256").update(`${input.format}\0${entry}\0${reader ? input.layer ?? "" : ""}`).digest("hex").slice(0, 16)
    const dir = path.join(input.workDir, `src_${key}`)
    const ready = path.join(dir, READY_FILE)
    if (existsSync(ready)) {
        return path.join(dir, readFileSync(ready, "utf8"))
    }
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    // What to unpack is decided the same way as imports (the Plan's entry). For reader formats, only the first mesh of the class (a .gfs is also written)
    const signal = new AbortController().signal
    const prepared = reader
        ? (await PrepareReaderTable(reader, input.layer, input.sourcePath, dir, UnzipLimit(input.sourcePath, input.maxExtractBytes), signal, true, bundleDir(input)))[0]
        : await PrepareServerPreviewSource(input.format, input.sourcePath, input.entry, dir, input.maxExtractBytes, signal)
    writeFileSync(ready, path.relative(dir, prepared))
    return prepared
}

/**
 * Region pack readers (Basic Map Information (Kiban Chizu Joho)): the list of layers is the classes (from the file names in the zip; a bundled zip is unpacked and its inner list read,
 * and reused for the per-class unpacking). The first rows come from unpacking the first mesh file of the class (layer; the first one if absent),
 * writing a .gfs, and reading it (one class per file, so layer is not passed)
 */
const previewReader = async (reader: TableReaderDef, input: ChildPreviewInput, entry: string): Promise<ChildPreviewResult> => {
    const listed = await ReaderArchiveClasses(reader, input.sourcePath, UnzipLimit(input.sourcePath, input.maxExtractBytes), new AbortController().signal, bundleDir(input))
    const classes = listed.map(c => c.name)
    const inspection: ImportServerInspection = { entries: [], entry, layers: listed.map(c => ({ name: c.name, srid: null, feature_count: null, file_count: c.files })) }
    if (input.action === "inspect") { return { inspection, rows: null } }
    const layer = input.layer ?? classes[0]
    if (!layer || !classes.includes(layer)) { throw new IngestError("layer_not_found", classes.map(c => reader.classLabel(c, "")).join(", ") || undefined) }
    const file = await prepare({ ...input, layer }, entry)
    const { instance, connection } = await OpenIngestDuckDB({
        tempDir: path.join(input.workDir, "duckdb_tmp"),
        allowedDirectories: [input.workDir],
        memoryLimit: input.memoryLimit,
    })
    try {
        const read = `ST_Read(${[literal(file), GdalReadArgs(input.format)].join(", ")})`
        await connection.run(`COPY (SELECT * FROM ${read} LIMIT ${Math.max(1, Math.floor(input.rowLimit))}) TO ${literal(input.outFile)} (FORMAT parquet)`)
        const counted = (await connection.runAndReadAll(`SELECT count(*)::INTEGER AS n FROM read_parquet(${literal(input.outFile)})`)).getRowObjectsJS()
        return { inspection, rows: Number(counted[0]?.n ?? 0) }
    } finally {
        connection.closeSync()
        instance.closeSync()
    }
}

export const RunServerPreview = async (input: ChildPreviewInput): Promise<ChildPreviewResult> => {
    const { entries, entry } = await ServerPreviewEntries(input.format, input.sourcePath, input.entry)
    // When the target cannot be decided (two or more .gdb with no choice, or the chosen one is missing), only the candidates are returned so the user can choose
    if (entry === null) {
        if (input.action === "rows") { throw new IngestError(input.entry ? "entry_not_found" : "ambiguous_entry", entries.join(", ") || undefined) }
        return { inspection: { entries, entry: null, layers: [] }, rows: null }
    }
    const reader = TableReaderOf(input.format)
    if (reader) { return previewReader(reader, input, entry) }
    const file = await prepare(input, entry)
    const { instance, connection } = await OpenIngestDuckDB({
        tempDir: path.join(input.workDir, "duckdb_tmp"),
        allowedDirectories: [input.workDir],
        memoryLimit: input.memoryLimit,
    })
    try {
        const layers = await GdalLayers(connection, file, input.format)
        const inspection: ImportServerInspection = { entries, entry, layers }
        if (input.action === "inspect") {
            return { inspection, rows: null }
        }
        if (input.layer) {
            // Passing a layer name that does not exist to ST_Read kills the whole process (CheckGdalLayer in read.ts)
            await CheckGdalLayer(connection, file, input.layer, input.format)
        }
        const drivers = GdalReadArgs(input.format)
        const read = `ST_Read(${[literal(file), drivers, ...(input.layer ? [`layer = ${literal(input.layer)}`] : [])].filter(Boolean).join(", ")})`
        // The geometry stays GEOMETRY('EPSG:xxxx') in the GeoParquet crs, and the type is kept in the browser's read_parquet too (confirmed)
        await connection.run(`COPY (SELECT * FROM ${read} LIMIT ${Math.max(1, Math.floor(input.rowLimit))}) TO ${literal(input.outFile)} (FORMAT parquet)`)
        const counted = (await connection.runAndReadAll(`SELECT count(*)::INTEGER AS n FROM read_parquet(${literal(input.outFile)})`)).getRowObjectsJS()
        return { inspection, rows: Number(counted[0]?.n ?? 0) }
    } finally {
        connection.closeSync()
        instance.closeSync()
    }
}
