import { rmSync } from "node:fs"
import path from "node:path"
import { IMPORT_HINT_POINTS, ImportTableFormat, ImportUploadHint, ImportUploadHintsRequest, ParseImportPlan } from "kazamap-shared/types/import"
import { WithIngestDuckDB } from "./duckdb"
import { IngestError } from "./error"
import { ReadOutExtent, ReadSource, ToReadError } from "./read"
import { PrepareSource } from "./source"

// Supplementary hints for the upload step: reads a file that has been uploaded all the way through and returns the row count,
// the overall extent and points scattered over the whole file. The browser preread only reads the head, so the extent of CSV / GeoJSON
// and the points used to score coordinate systems are biased toward the head. This is only an aid: the result goes back to the browser
// as hints (no Plan is made, chosen values are not changed).
//
// Runs in a child process (worker/ingest_child.ts), like the server preview and the import read (a native GDAL crash does not take down the api).
// Reads the same way as an import (PrepareSource unpacks and converts the encoding, then ReadSource). Columns to import are not read (columns: []); only the geometry is built.
// DuckDB uses the same sandbox as imports (nothing outside the work directory can be read or written). Does not touch the DB, Redis or settings

/** Parent -> child */
export interface ChildHintsInput {
    type: "hints"
    format: ImportTableFormat
    /** The uploaded file (a hard link with an extension in the work directory). A zip is unpacked by Node before DuckDB gets it */
    sourcePath: string
    inputs: ImportUploadHintsRequest["inputs"]
    /** Work directory of this request (the parent removes it when done) */
    workDir: string
    /** Size limit of uploaded files (setting). The unzip limit is UnzipLimit in source.ts */
    maxExtractBytes: number
    memoryLimit?: string
}

/** Child -> parent */
export interface ChildHintsResult {
    hints: ImportUploadHint[]
}

/** Name of the geometry column (read only, not imported; there are no columns to import, so it may overlap a file column) */
const GEOM = "geom"

/** The Plan for reading one input (same way as an import; for a CSV with no known position only the count matters, so all columns are read) */
const planOf = (input: ChildHintsInput, h: ChildHintsInput["inputs"][number]) => {
    const text = ["csv", "tsv"].includes(input.format)
    const geometry = text
        // srid does not affect reading (no transform), so it is only a value that satisfies the type
        ? h.xy ? { type: "xy", x: h.xy.x, y: h.xy.y, srid: 4326, column: GEOM } : { type: "none" }
        : { type: "native", column: GEOM }
    const parsed = ParseImportPlan({
        version: 1, kind: "table", format: input.format,
        source: { type: "upload", filename: path.basename(input.sourcePath), ...(h.entry ? { entry: h.entry } : {}) },
        ...(h.encoding ? { encoding: h.encoding } : {}),
        target: { schema: "kz_hint", table: "hint" },
        geometry,
        ...(geometry.type === "none" ? {} : { columns: [] }),
    })
    if (!parsed.ok || parsed.plan.kind !== "table") {
        throw new IngestError("invalid_request", parsed.ok ? undefined : parsed.issues.map(i => i.path.join(".")).join(", "))
    }
    return parsed.plan
}

const hintOf = async (input: ChildHintsInput, h: ChildHintsInput["inputs"][number], index: number): Promise<ImportUploadHint> => {
    const plan = planOf(input, h)
    const prepared = await PrepareSource(plan, { path: input.sourcePath, ...(h.entry ? { entry: h.entry } : {}) }, input.workDir, {
        maxExtractBytes: input.maxExtractBytes, signal: new AbortController().signal, index: index + 1,
    })
    try {
        return await WithIngestDuckDB({
            tempDir: path.join(input.workDir, "duckdb_tmp"),
            allowedDirectories: [input.workDir],
            memoryLimit: input.memoryLimit,
        }, async connection => {
            let read
            try {
                read = await ReadSource(connection, plan, prepared.paths ?? [prepared.path], input.workDir)
            } catch (e) {
                // 0 rows is a hint with count 0 (an import stops with no_rows)
                if (e instanceof IngestError && e.reason === "no_rows") { return { entry: h.entry ?? null, rows: 0, bbox: null, points: [], srid: null } }
                throw e
            }
            const { bbox, points } = await ReadOutExtent(connection, IMPORT_HINT_POINTS)
            return { entry: h.entry ?? null, rows: read.rowCount, bbox, points, srid: plan.geometry.type === "native" && read.geometry?.srid ? read.geometry.srid : null }
        })
    } finally {
        // Unpacked files and re-encoded files are removed per input (so a zip with many inputs does not fill the disk)
        for (const p of [path.join(input.workDir, `unzipped_${index + 1}`), ...prepared.path.startsWith(path.join(input.workDir, "source_")) ? [prepared.path] : []]) {
            rmSync(p, { recursive: true, force: true })
        }
    }
}

/** Reads hints per input (an input that could not be read continues with error set) */
export const RunUploadHints = async (input: ChildHintsInput): Promise<ChildHintsResult> => {
    const hints: ImportUploadHint[] = []
    for (const [i, h] of input.inputs.entries()) {
        try {
            hints.push(await hintOf(input, h, i))
        } catch (e) {
            const err = e instanceof IngestError ? e : ToReadError(e, input.workDir)
            hints.push({ entry: h.entry ?? null, rows: null, bbox: null, points: [], srid: null, error: err.reason })
        }
    }
    return { hints }
}
