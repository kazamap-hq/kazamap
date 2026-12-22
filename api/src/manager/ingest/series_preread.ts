import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"
import { Inflate, unzipSync } from "fflate"
import { PreviewEncodings } from "kazamap-shared/ingest/encoding"
import {
    DescribedColumnOf, PREREAD_FORMATS, PrereadCoreOf, type PrereadCore, type PrereadDescriber, PrereadCsvDescribeSql, PrereadHeaderOnlyShapefile,
    PrereadSeriesFileOf, PrereadShapefileDescribeSql, PrereadTaskOf,
} from "kazamap-shared/ingest/preread_facts"
import { PrereadBudgetError, RunPrereadTask, type PrereadEntry, type PrereadRunOptions } from "kazamap-shared/ingest/preread_task"
import type { SeriesFile } from "kazamap-shared/ingest/series"
import { ClassifyZipInputs, ReadZipDirectoryAt, ZipDirectoryError, ZipEntryDataStart, type ZipEntry, type ZipInput } from "kazamap-shared/ingest/zip"
import type { ImportTableFormat } from "kazamap-shared/types/import"
import { CSV_LINE_OPTIONS, OpenIngestDuckDB } from "./duckdb"
import { IngestError } from "./error"
import { UnzipLimit } from "./source"

// Server preread: reads each file inside a fetched zip the same way as the screen's preread (webui import/preread.ts; shared preread_task.ts and
// preread_facts.ts) and builds the material for sorting (SeriesFile for GroupImportSeries).
// The whole-scenario scheduled run uses it to apply the same sorting and column matching as the screen on every run.
// It reads only what sorting needs (shape, columns, the SRID of .prj / crs, whether the encoding is decided); it does not count rows or score coordinate systems.
//
// Runs in a child process (worker/ingest_child.ts), like the server preview and the import read (a native GDAL crash does not take down the api).
// DuckDB uses the same sandbox as imports (nothing outside the work directory can be read or written). Does not touch the DB, Redis or settings.
//
// SECURITY (opening untrusted zips on the server):
// - The zip is not unpacked (paths inside it are never used as file write targets). Only the directory (ReadZipDirectoryAt) and entry positions are used,
//   and the head of each entry is inflated in memory.
// - The inflated amount is limited to UnzipLimit (the same as imports) in total over all files. Past it, archive_too_large stops everything.
// - The compressed bytes handed to inflate at once are DEFLATE_CHUNK (64KB; deflate can grow about 1000x at once, so the peak is about 64MB).
// - What is handed to DuckDB is only small files written under fixed names in the work directory (a header-only Shapefile, the first 1MB of a CSV).
// - An entry whose compressed size in the directory runs past the end of the file is not read (both in entryOf and in preread_task.ts).
// - The number of zip entries is not limited (this is a child process, so only the child dies if the heap grows; DoS is handled upstream).
// When changing: keep every size limit above, and never use a path from inside the zip as a write target.

/** Compressed bytes handed to inflate at once (smaller than the screen's 1MB, to lower the peak of one inflate for highly compressed data) */
const DEFLATE_CHUNK = 64 * 1024

/** Parent -> child */
export interface ChildSeriesPrereadInput {
    type: "series_preread"
    /** The fetched file (inside the work directory). A zip is read per file inside it */
    sourcePath: string
    /** The original file name (tells whether it is a zip by extension; for a non-zip, the name of the input) */
    filename: string
    /** Format when it is not a zip (decided by the caller). For a zip, decided per file inside with ClassifyZipInputs */
    format: ImportTableFormat | null
    /** Work directory of this request (the parent removes it when done) */
    workDir: string
    /** Size limit of the imported file (setting). The unzip limit is UnzipLimit in source.ts */
    maxExtractBytes: number
    memoryLimit?: string
}

/** Preread result per input. status: done = read (core is null for formats that are not read) / failed = could not be read */
export interface SeriesPrereadInput extends ZipInput {
    status: "done" | "failed"
    core: PrereadCore | null
    /** Why it could not be read (for developers) */
    error: string | null
}

/** Child -> parent */
export interface ChildSeriesPrereadResult {
    inputs: SeriesPrereadInput[]
    /** The material for sorting (data inputs; the same order and construction as seriesFilesOf in the screen's steps.ts) */
    files: SeriesFile[]
}

/** Progress (number of data inputs read and the number of data inputs) */
export interface SeriesPrereadProgress {
    done: number
    total: number
}

const literal = (s: string) => {
    if (s.includes("\0")) { throw new IngestError("read_failed", "NUL in a name") }
    return `'${s.replaceAll("'", "''")}'`
}

const extOf = (name: string) => /\.([^./]*)$/.exec(name)?.[1]?.toLowerCase() ?? ""

const runOptions = (budget: { remaining: number }): PrereadRunOptions => ({
    inflate: onChunk => {
        const inflate = new Inflate(chunk => onChunk(chunk))
        return { push: (data, final) => inflate.push(data, final) }
    },
    // fflate does not inflate beyond the size in the directory (a false size is cut). preread_task.ts counts the size against the budget
    unzipKml: (kmz, filter) => unzipSync(kmz, { filter: f => filter(f.name, f.originalSize) }),
    count: false,
    budget,
    deflateChunk: DEFLATE_CHUNK,
})

/** Reads with native DuckDB (the same files and SQL as the screen's ImportPreview.shapefileSchema and csvColumns; written under fixed names in the work directory) */
const nativeDescriber = (workDir: string, memoryLimit: string | undefined) => {
    let opened: ReturnType<typeof OpenIngestDuckDB> | null = null
    let seq = 0
    let failed = false
    // A DuckDB that cannot be opened (no extension etc.) is an environment problem, so it stops the whole preread with read_failed
    // instead of being a per-input "cannot read" (so Shapefiles and CSVs do not all look like broken files)
    const connection = async () => {
        opened ??= OpenIngestDuckDB({ tempDir: path.join(workDir, "duckdb_tmp"), allowedDirectories: [workDir], memoryLimit })
        try {
            return (await opened).connection
        } catch (e) {
            throw new IngestError("read_failed", `DuckDB could not be opened: ${(e as Error)?.message ?? e}`)
        }
    }
    const run = async (sql: string) => {
        const conn = await connection()
        return await conn.runAndReadAll(sql).catch(e => { failed = true; throw e })
    }
    const describe = async (sql: string) => (await run(sql)).getRowObjectsJS()
        .map(r => DescribedColumnOf({ column_name: String(r.column_name), column_type: String(r.column_type) }))
    const describer: PrereadDescriber = {
        shapefileSchema: async (shpHeader, dbfHeader, prj, encoding) => {
            const dir = path.join(workDir, `pre${++seq}`)
            try {
                mkdirSync(dir)
                const { files, renames } = PrereadHeaderOnlyShapefile(shpHeader, dbfHeader, prj, encoding)
                for (const f of files) { writeFileSync(path.join(dir, `x.${f.ext}`), f.data) }
                const columns = await describe(PrereadShapefileDescribeSql(literal(path.join(dir, "x.shp")), renames))
                return { srid: columns.find(c => c.geometry)?.srid ?? null, columns }
            } catch (e) {
                if (e instanceof IngestError) { throw e }
                console.warn("[series_preread]", "shapefile", (e as Error)?.message ?? e)
                return null
            } finally {
                rmSync(dir, { recursive: true, force: true })
            }
        },
        csvColumns: async (text, format) => {
            const file = path.join(workDir, `pre${++seq}.${format === "tsv" ? "tsv" : "csv"}`)
            try {
                writeFileSync(file, text)
                return await describe(PrereadCsvDescribeSql(literal(file), format, CSV_LINE_OPTIONS))
            } catch (e) {
                if (e instanceof IngestError) { throw e }
                console.warn("[series_preread]", "csv", (e as Error)?.message ?? e)
                return null
            } finally {
                rmSync(file, { force: true })
            }
        },
    }
    /**
     * Closes it (does nothing if it was never opened; cleanup must not replace the preread result or error).
     * Left open after a failed read (see WithIngestDuckDB in duckdb.ts)
     */
    const close = async () => {
        if (!opened || failed) { return }
        try {
            const { instance, connection: conn } = await opened
            conn.closeSync()
            instance.closeSync()
        } catch (e) {
            console.warn("[series_preread]", "close", (e as Error)?.message ?? e)
        }
    }
    return { describer, close }
}

/**
 * Prereads the fetched file and builds the material for sorting. Inputs are read one at a time (the screen runs Workers side by side, but the server keeps the memory peak low).
 * An input that cannot be read becomes failed and the run continues (the same as the screen; in sorting it is a file with unknown contents). Past the unpack limit, archive_too_large stops everything
 */
export const RunSeriesPreread = async (input: ChildSeriesPrereadInput, onProgress: (p: SeriesPrereadProgress) => void = () => undefined): Promise<ChildSeriesPrereadResult> => {
    const fh = await open(input.sourcePath, "r")
    const { describer, close } = nativeDescriber(input.workDir, input.memoryLimit)
    try {
        const size = (await fh.stat()).size
        const readAt = async (position: number, length: number) => {
            const buf = Buffer.alloc(Math.max(0, Math.min(length, size - position)))
            const { bytesRead } = await fh.read(buf, 0, buf.length, position)
            return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead)
        }
        const zip = extOf(input.filename) === "zip"
        let entries: (ZipEntry & { path: string })[] = []
        let inputs: ZipInput[]
        if (zip) {
            try {
                entries = (await ReadZipDirectoryAt(readAt, size)).flatMap(e => e.path === null ? [] : [{ ...e, path: e.path }])
            } catch (e) {
                throw e instanceof ZipDirectoryError ? new IngestError("read_failed", e.message) : e
            }
            inputs = ClassifyZipInputs(entries.map(e => e.path))
        } else {
            if (!input.format) { throw new IngestError("invalid_request", "format is required for a file that is not a zip") }
            inputs = [{ input: input.filename, kind: "data", format: input.format, entries: [input.filename] }]
        }
        const byPath = new Map(entries.map(e => [e.path, e]))
        const entryOf = async (p: string | undefined): Promise<PrereadEntry | null> => {
            const e = p ? byPath.get(p) : undefined
            if (!e) { return null }
            const start = await ZipEntryDataStart(readAt, e)
            // An entry whose compressed size in the directory runs past the end of the file (a false size) is not read (that input fails; preread_task.ts also stops it when reading)
            if (start + e.compressedSize > size) { throw new Error(`zip entry runs past the end of the file: ${e.path}`) }
            return { start, compressedSize: e.compressedSize, size: e.size, method: e.method }
        }
        const budget = { remaining: UnzipLimit(input.sourcePath, input.maxExtractBytes) }
        const options = runOptions(budget)
        const encodings = PreviewEncodings()
        const total = inputs.filter(i => i.kind === "data").length
        let done = 0
        onProgress({ done, total })
        const results: SeriesPrereadInput[] = []
        for (const i of inputs) {
            if (i.kind !== "data") { results.push({ ...i, status: "done", core: null, error: null }); continue }
            if (!i.format || !PREREAD_FORMATS.includes(i.format as ImportTableFormat)) {
                // Formats the preread does not read (the screen does not read them either; in sorting they are files with unknown contents)
                results.push({ ...i, status: "done", core: null, error: null })
            } else {
                try {
                    const task = await PrereadTaskOf(i, zip, entryOf, encodings)
                    const read = await RunPrereadTask({ readAt, size }, task, options)
                    const core = await PrereadCoreOf(i, read, describer)
                    // A .txt that is not table text (a readme etc.) turned out to be so after reading, so it becomes non-GIS (the same as the screen)
                    if (!core) {
                        results.push({ ...i, kind: "not_gis", format: null, status: "done", core: null, error: null })
                    } else {
                        results.push({ ...i, status: core.core.problem ? "failed" : "done", core: core.core, error: core.core.problem })
                    }
                } catch (e) {
                    if (e instanceof PrereadBudgetError) { throw new IngestError("archive_too_large") }
                    if (e instanceof IngestError) { throw e }
                    results.push({ ...i, status: "failed", core: null, error: (e as Error)?.message ?? String(e) })
                }
            }
            onProgress({ done: ++done, total })
        }
        const files = results.filter(r => r.kind === "data").map(r => PrereadSeriesFileOf(r.input, r.format ?? "", r.status === "done" ? r.core : null))
        return { inputs: results, files }
    } finally {
        try { await close() } finally { await fh.close() }
    }
}
