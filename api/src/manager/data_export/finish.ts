import { readFileSync, renameSync } from "node:fs"
import path from "node:path"
import type { DataExportFormat, DataExportWarnings } from "kazamap-shared/types/data_export"
import { RunOgr2Ogr } from "@src/manager/raster/gdal"
import type { ChildExportInput, ChildExportResult, ExportIntermediate } from "./convert"
import { ListZipEntries, ZipFiles } from "./zip"

// Third stage of a data export (in the worker's parent process): turns the GPKG written by the child into the requested format with
// ogr2ogr, checks whether column names were changed, and packs the result into one file (zip). ogr2ogr runs as a separate process so that
// a cancel (signal) can stop it; started inside the child process it would survive even when the child is killed with SIGKILL.
//
// SECURITY (ogr2ogr arguments): no shell is involved (execFile). The only input is the GPKG the child wrote in the temp directory (user
// files are never opened), and output paths are only names inside the temp directory that went through SanitizeExportName (never
// starting with "-"). User-controlled values (column names, values, coordinate systems) are never put in the arguments: column names
// live inside the GPKG and ogr2ogr copies them as they are. The environment is restricted the same way as raster/gdal.ts.

/** Formats that are packed into a zip (they consist of several files). */
const ZIP_FORMATS: DataExportFormat[] = ["shp", "tab", "filegdb"]

/** ogr2ogr -nlt per geometry kind for Shapefile and FileGDB (same as geometryType in convert.ts). */
const nlt = (item: ExportIntermediate) =>
    item.kind === "point" ? (item.multiPoint ? "MULTIPOINT" : "POINT") : item.kind === "line" ? "MULTILINESTRING" : item.kind === "polygon" ? "MULTIPOLYGON" : null

/** Converts to the requested format with ogr2ogr. */
const runOgr = async (input: ChildExportInput, items: ExportIntermediate[], signal: AbortSignal) => {
    const src = (item: ExportIntermediate) => path.join(input.ogrDir, item.file)
    const dst = (name: string) => path.join(input.filesDir, name)
    const base = input.baseName
    const run = (args: string[]) => RunOgr2Ogr(args, input.workDir, signal)
    const cp932 = input.encoding === "cp932"
    switch (input.format) {
        case "shp":
            for (const item of items) {
                const type = nlt(item)
                await run(["-f", "ESRI Shapefile", "-lco", `ENCODING=${cp932 ? "CP932" : "UTF-8"}`, ...(type ? ["-nlt", type] : []),
                    dst(`${path.basename(item.file, ".gpkg")}.shp`), src(item)])
            }
            return
        case "filegdb":
            // Feature classes of each kind are added to one .gdb (split_layout = layers).
            for (const [i, item] of items.entries()) {
                const type = nlt(item)
                // ID and geometry column names are OBJECTID and SHAPE, the same as a .gdb written by DuckDB (split_layout = files, one kind); ogr2ogr copies fid and geom from the GPKG.
                await run([...(i === 0 ? ["-f", "OpenFileGDB"] : ["-update"]), ...(type ? ["-nlt", type] : []), "-lco", "FID=OBJECTID", "-lco", "GEOMETRY_NAME=SHAPE",
                    "-nln", path.basename(item.file, ".gpkg"),
                    dst(`${base}.gdb`), src(item)])
            }
            return
        case "tab":
            // GDAL 3.6 has no charset for MapInfo UTF-8, so the file is Neutral (no declaration).
            await run(["-f", "MapInfo File", ...(cp932 ? ["-lco", "ENCODING=CP932"] : []), dst(`${base}.tab`), src(items[0])])
            return
        case "spatialite":
            await run(["-f", "SQLite", "-dsco", "SPATIALITE=YES", dst(`${base}.sqlite`), src(items[0])])
            return
        case "dxf":
            // One entity per part: the GDAL of the api image (3.6) cannot write a MultiPoint, and one such row would fail the whole export.
            await run(["-f", "DXF", "-explodecollections", dst(`${base}.dxf`), src(items[0])])
            return
        case "gpx": {
            // Build a GPKG with points as waypoints and lines as tracks, then convert it to one GPX (layers cannot be added to a GPX afterwards).
            const merged = path.join(input.ogrDir, "gpx_layers.gpkg")
            for (const [i, item] of items.entries()) {
                const layer = item.kind === "point" ? ["-nlt", "POINT", "-nln", "waypoints"] : ["-nlt", "MULTILINESTRING", "-nln", "tracks"]
                await run([...(i === 0 ? ["-f", "GPKG"] : ["-update"]), ...layer, merged, src(item)])
            }
            await run(["-f", "GPX", "-dsco", "GPX_USE_EXTENSIONS=YES", dst(`${base}.gpx`), merged])
            return
        }
        default:
            throw new Error(`no ogr2ogr step for ${input.format}`)
    }
}

/** Column names of a MapInfo (.tab) file (the first word of each of the N lines after "Fields N"). */
const tabFieldNames = (file: string, encoding: string): string[] => {
    const lines = new TextDecoder(encoding).decode(readFileSync(file)).split(/\r?\n/)
    const at = lines.findIndex(l => /^\s*Fields\s+\d+/.test(l))
    if (at < 0) { return [] }
    const count = Number(/\d+/.exec(lines[at])![0])
    return lines.slice(at + 1, at + 1 + count).map(l => l.trim().split(/\s+/)[0] ?? "")
}

/**
 * Column names that GDAL changed to fit MapInfo's rules (31 characters, forbidden characters). Shapefile names are already fitted earlier by
 * FitExportHeaders in convert.ts. Compared with the headers by position.
 */
const renamedTabColumns = (input: ChildExportInput): DataExportWarnings["renamed_columns"] => {
    const written = tabFieldNames(path.join(input.filesDir, `${input.baseName}.tab`), input.encoding === "cp932" ? "shift_jis" : "utf-8")
    const expected = input.columns.filter(c => !c.geometry).map(c => c.headers[0])
    if (written.length !== expected.length) { return undefined }
    const renamed = expected.flatMap((from, i) => from !== written[i] ? [{ from, to: written[i] }] : [])
    return renamed.length ? renamed : undefined
}

/**
 * ogr2ogr -> column name check -> outFile (a zip or a single file). The parent has already created outFile's directory.
 * Returns the columns whose names were changed (tab only).
 */
export const FinishExport = async (input: ChildExportInput, result: ChildExportResult, outFile: string, signal: AbortSignal): Promise<Pick<DataExportWarnings, "renamed_columns">> => {
    if (result.intermediates.length) { await runOgr(input, result.intermediates, signal) }
    signal.throwIfAborted()
    const renamed = input.format === "tab" ? renamedTabColumns(input) : undefined
    const entries = ListZipEntries(input.filesDir)
    if (ZIP_FORMATS.includes(input.format)) {
        await ZipFiles(entries, outFile)
    } else {
        if (entries.length !== 1) { throw new Error(`expected one file for ${input.format}, got ${entries.length}`) }
        renameSync(entries[0].path, outFile)
    }
    return renamed ? { renamed_columns: renamed } : {}
}
