import path from "node:path"
import { ImportProgress } from "kazamap-shared/types/import"
import type { ChildEnvelope, ChildMessage, ChildReadInput, ChildReadResult } from "@src/manager/ingest/child"
import { UseActiveRegions } from "kazamap-shared/plugin/registry"
import { OpenIngestDuckDB } from "@src/manager/ingest/duckdb"
import { IngestError } from "@src/manager/ingest/error"
import { ReadSource, ToReadError, WriteCopyFile } from "@src/manager/ingest/read"
import { PrepareSource, PreparedSource, UploadSourceInputs } from "@src/manager/ingest/source"
import { ChildPreviewResult, RunServerPreview } from "@src/manager/ingest/server_preview"
import { ChildGridRasterResult, PrepareGridRaster } from "@src/manager/ingest/grid_raster"
import { ChildHintsResult, RunUploadHints } from "@src/manager/ingest/hints"
import { ChildSeriesPrereadResult, RunSeriesPreread, SeriesPrereadProgress } from "@src/manager/ingest/series_preread"
import { ChildExportResult, RunExportConvert } from "@src/manager/data_export/convert"

// Entry of the child process for reading imports (forked by RunReadInChild / RunPreviewInChild in manager/ingest/child.ts).
// Receives ChildReadInput once from the parent, then does preprocessing -> read and convert with DuckDB -> write COPY files, and exits.
// ChildPreviewInput (type = "preview") builds the layer list and first rows (parquet) of a placed file (server_preview.ts).
// ChildGridRasterInput (type = "grid_raster") lays out the grid squares of a region pack raster reader (the Basic Map Information DEM) into EHdr (grid_raster.ts).
// ChildHintsInput (type = "hints") reads a placed file fully and returns counts, extent and scattered points (hints.ts).
// ChildUploadInputsInput (type = "upload_inputs") checks whether the Plan input is in one of the zips of several placed files (source.ts).
// ChildExportInput (type = "export") writes the CSV of a data export into a format (manager/data_export/convert.ts).
// ChildSeriesPrereadInput (type = "series_preread") pre-reads fetched files to produce the material for sorting (series_preread.ts).
// It touches neither DB, Redis nor config. If native code crashes, only this process dies.

/** Interval for sending progress to the parent. */
const PROGRESS_INTERVAL_MS = 1000

const send = (msg: ChildMessage<ChildReadResult | ChildPreviewResult | ChildGridRasterResult | ChildHintsResult | ChildExportResult | ChildSeriesPrereadResult, ImportProgress | SeriesPrereadProgress>) => new Promise<void>(resolve => {
    if (!process.send) { resolve(); return }
    process.send(msg, undefined, undefined, () => resolve())
})

const run = async (input: ChildReadInput): Promise<ChildReadResult> => {
    const { plan, workDir } = input
    // The parent does SIGKILL, so cancel here is unused (only to match the API shape)
    const signal = new AbortController().signal
    const progress = (p: ImportProgress) => void send({ type: "progress", progress: p })

    progress({ stage: "preparing", processed_rows: null, total_rows: null })
    const prepared: PreparedSource[] = []
    for (const [index, source] of input.sources.entries()) {
        prepared.push(await PrepareSource(plan, source, workDir, { maxExtractBytes: input.maxExtractBytes, signal, index }))
    }

    progress({ stage: "reading", processed_rows: null, total_rows: null })
    // DuckDB can read and write only inside the temp directory of this import (the sandbox in duckdb.ts)
    const { instance, connection } = await OpenIngestDuckDB({
        tempDir: path.join(workDir, "duckdb_tmp"),
        allowedDirectories: [workDir],
        // Memory limit (import.memory_limit in app.yaml; the excess is written to tempDir)
        memoryLimit: input.memoryLimit,
    })
    try {
        // When one import source is several files (the per-mesh GML of Basic Map Information), line up the parts together
        const files = prepared.flatMap((p, i) => (p.paths ?? [p.path]).map(f => ({ path: f, part: input.sources[i].part, layer: input.sources[i].layer, label: input.sources[i].label })))
        const read = await ReadSource(connection, plan, files.map(f => f.path), workDir, files.map(f => f.part), input.columnTypes, files.map(f => ({ layer: f.layer, label: f.label })), { externalTarget: input.externalTarget, keepMultiColumns: input.keepMultiColumns })
        let last = 0
        await WriteCopyFile(read, input.copyFile, { tableMode: plan.table_mode, userUid: input.userUid, signal }, processed => {
            if (Date.now() - last >= PROGRESS_INTERVAL_MS) {
                last = Date.now()
                progress({ stage: "reading", processed_rows: processed, total_rows: read.rowCount })
            }
        })
        return {
            columns: read.columns,
            geometry: read.geometry,
            codeJoin: read.codeJoin,
            geocode: read.geocode,
            rowCount: read.rowCount,
            nullGeometryRows: read.nullGeometryRows,
            sourceUid: read.sourceUid,
            antimeridianCut: read.antimeridianCut,
            transcodedFrom: prepared.find(p => p.transcodedFrom)?.transcodedFrom ?? null,
            truncatedValues: prepared.reduce((sum, p) => sum + p.truncatedValues, 0),
        }
    } finally {
        connection.closeSync()
        instance.closeSync()
    }
}

process.once("message", (input: ChildEnvelope) => {
    // Use only the same region packs as the parent
    UseActiveRegions(() => input.regions)
    const task = input.type === "preview" ? RunServerPreview(input) : input.type === "grid_raster" ? PrepareGridRaster(input, new AbortController().signal)
        : input.type === "hints" ? RunUploadHints(input)
        : input.type === "upload_inputs" ? UploadSourceInputs(input.plan, input.paths).then(s => ({ inputs: s.length }))
        : input.type === "export" ? RunExportConvert(input)
        : input.type === "series_preread" ? RunSeriesPreread(input, progress => void send({ type: "progress", progress }))
        : run(input)
    task
        .then(result => send({ type: "done", result }))
        .catch(e => {
            const err = e instanceof IngestError ? e : ToReadError(e, input.workDir)
            return send({ type: "error", reason: err.reason, ...(err.message !== err.reason ? { message: err.message } : {}) })
        })
        .finally(() => process.exit(0))
})
