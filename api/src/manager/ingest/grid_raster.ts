import { readFileSync, writeFileSync } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"
import { MeshGridOf, MeshGridOffset } from "kazamap-shared/ingest/raster"
import { RasterReaderOf } from "kazamap-shared/plugin/registry"
import { IngestError } from "./error"
import { ExtractReaderClass, IsZipFile, ReadZipDirectory, UnzipLimit } from "./source"

// Preprocessing for region pack raster readers (e.g. the DEM of Basic Map Information (Kiban Chizu Joho)): reads the grid square
// files with the reader and lays them out as one EHdr file. Parsing in JS is heavy (tens of seconds for hundreds of grid squares),
// so it runs in the same child process as table reads (RunGridRasterInChild in child.ts): it does not block the API's event loop,
// and a crafted file can only crash the child. Does not touch the DB, Redis or the config.

/** Parent -> child */
export interface ChildGridRasterInput {
    type: "grid_raster"
    /** Reader (the Plan's format, e.g. jp.fgd_dem) */
    format: string
    /** Class (source.entry). When omitted, the reader's default (the finest one) */
    entry?: string
    sourcePath: string
    workDir: string
    /** Size limit of the imported file (config). The unzip limit is UnzipLimit in source.ts */
    maxSourceBytes: number
}

/** Child -> parent: the file passed to GDAL (EHdr) and the coordinate system found while preprocessing */
export interface ChildGridRasterResult {
    path: string
    srid: number | null
}

/** Maximum cells of the laid-out grid (1 GB as float32) */
const GRID_MAX_CELLS = 250_000_000

/**
 * Extracts every grid square of the class and lays them out on one grid covering their bounding box, written as EHdr
 * (dem.bil and dem.hdr, little-endian float32; cells without a grid square get the reader's nodata).
 * Does not hold the whole grid in memory: each grid square is written at its own offset.
 * Errors thrown by the reader's parse / parseHeader (unreadable file) and grids that cannot be laid out (RasterGridError) become unsupported_raster
 */
export const PrepareGridRaster = async (input: ChildGridRasterInput, signal: AbortSignal): Promise<ChildGridRasterResult> => {
    const { sourcePath, workDir, entry } = input
    const reader = RasterReaderOf(input.format)
    if (!reader) { throw new IngestError("unsupported_format", input.format) }
    let target = ""
    if (await IsZipFile(sourcePath)) {
        const paths = (await ReadZipDirectory(sourcePath)).flatMap(e => e.path ?? [])
        const classes = [...new Set(paths.map(reader.classOfName).filter((c): c is string => c !== null))].sort()
        // Class names are case-insensitive (DEM5A, dem10b)
        target = (entry ? classes.find(c => c.toUpperCase() === entry.toUpperCase()) : reader.defaultClass(classes)) ?? entry ?? ""
        if (!classes.includes(target)) { throw new IngestError("entry_not_found", classes.join(", ") || undefined) }
    }
    const dir = path.join(workDir, "dem")
    const files = await ExtractReaderClass(reader, sourcePath, target, dir, UnzipLimit(sourcePath, input.maxSourceBytes), signal)
    const gridError = (e: unknown) => e instanceof IngestError ? e : new IngestError("unsupported_raster", e instanceof Error ? e.message : String(e))
    let grid
    try {
        grid = MeshGridOf(files.map(f => reader.parseHeader(readFileSync(f, "utf-8"))))
    } catch (e) {
        throw gridError(e)
    }
    if (grid.cols * grid.rows > GRID_MAX_CELLS) {
        throw new IngestError("archive_too_large", `${grid.cols} x ${grid.rows} cells`)
    }
    const bil = path.join(dir, "dem.bil")
    const fh = await open(bil, "w")
    try {
        // Cells without a grid square have no value
        const empty = Buffer.from(new Float32Array(grid.cols).fill(reader.nodata).buffer)
        for (let r = 0; r < grid.rows; r++) { await fh.write(empty, 0, empty.length, r * empty.length) }
        for (const file of files) {
            signal.throwIfAborted()
            let dem
            try {
                dem = reader.parse(readFileSync(file, "utf-8"))
            } catch (e) {
                throw gridError(e)
            }
            const { col, row } = MeshGridOffset(grid, dem)
            const bytes = Buffer.from(dem.values.buffer, dem.values.byteOffset, dem.values.byteLength)
            for (let r = 0; r < dem.rows; r++) {
                if (row + r < 0 || row + r >= grid.rows || col < 0 || col + dem.cols > grid.cols) { continue }
                await fh.write(bytes, r * dem.cols * 4, dem.cols * 4, ((row + r) * grid.cols + col) * 4)
            }
        }
    } finally {
        await fh.close()
    }
    // ULXMAP / ULYMAP are the center of the top-left cell
    writeFileSync(path.join(dir, "dem.hdr"), [
        "BYTEORDER I", "LAYOUT BIL", `NROWS ${grid.rows}`, `NCOLS ${grid.cols}`, "NBANDS 1", "NBITS 32", "PIXELTYPE FLOAT",
        `ULXMAP ${grid.west + grid.dx / 2}`, `ULYMAP ${grid.north - grid.dy / 2}`, `XDIM ${grid.dx}`, `YDIM ${grid.dy}`, `NODATA ${reader.nodata}`, "",
    ].join("\n"))
    return { path: bil, srid: grid.srid }
}
