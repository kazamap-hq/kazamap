import { execFile } from "node:child_process"
import { IngestError } from "@src/manager/ingest/error"
import type { RasterResampling } from "kazamap-shared/ingest/raster"

// Runs GDAL commands (gdalinfo, gdal_translate, and others; the API image includes gdal-bin).
// DuckDB cannot read rasters, so GDAL is used for rasters only. Each command is a separate process, so GDAL crashing on a broken
// file does not take the API down (the same reason table imports fork a child process).
//
// SECURITY (untrusted files passed to GDAL):
// - The input driver is always restricted with -if (GTiff / PNG / JPEG). Otherwise a VRT (XML) file named .tif would be opened
//   as VRT and read any path written in it (/etc/passwd, /vsicurl/http://..., etc.). Verified with GDAL 3.6: with -if GTiff it stops
//   with "not recognized as a supported file format".
// - No shell (execFile with an argument array). Paths are only names we chose inside the import's temp directory (never starting with "-").
// - Only a minimal environment is passed. GDAL reads environment variables as settings, and must not see the API's (DB passwords, etc.).
// - GDAL_PAM_ENABLED=NO: .aux.xml files are neither read nor written (a .aux.xml in a zip cannot override metadata, and no files
//   are created next to the input).
// - CPL_VSIL_CURL_ALLOWED_EXTENSIONS: allows no extensions over /vsicurl/, as an extra guard.
// When changing: never call GDAL on a user file without -if, and never pass the API's environment through.

/** Input drivers accepted (GDAL short names). Checked with includes, as the set may change. */
/**
 * SECURITY (untrusted files): EHdr is only for files kazamap wrote itself (DEM from Basic Map Information (Kiban Chizu Joho), rebuilt).
 * User files are never opened as EHdr.
 */
export const RASTER_INPUT_DRIVERS = ["GTiff", "PNG", "JPEG", "EHdr"]

/** Time limit per command (long enough to convert large aerial photos). Cancellation is through the signal. */
const COMMAND_TIMEOUT_MS = 2 * 60 * 60 * 1000
/** Maximum output size of gdalinfo -json. */
const INFO_MAX_BUFFER = 32 * 1024 * 1024

const gdalEnv = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    // Passed through only when the PROJ / GDAL data locations are overridden (normally the build-time defaults).
    ...(process.env.PROJ_DATA ? { PROJ_DATA: process.env.PROJ_DATA } : {}),
    ...(process.env.PROJ_LIB ? { PROJ_LIB: process.env.PROJ_LIB } : {}),
    ...(process.env.GDAL_DATA ? { GDAL_DATA: process.env.GDAL_DATA } : {}),
    GDAL_PAM_ENABLED: "NO",
    GDAL_CACHEMAX: "256",
    CPL_VSIL_CURL_ALLOWED_EXTENSIONS: ".kazamap-disabled",
    CPL_DEBUG: "OFF",
})

/** First line of a GDAL error, with the temp directory path replaced by "<temp>" (server paths must not appear in API responses). */
const firstError = (stderr: string, workDir: string): string => {
    const lines = stderr.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    const line = lines.find(l => /^ERROR/.test(l)) ?? lines[0] ?? ""
    return line.replaceAll(workDir, "<temp>")
}

const run = (command: string, args: string[], signal: AbortSignal, maxBuffer = 1024 * 1024, input?: string): Promise<{ stdout: string, stderr: string }> =>
    new Promise((resolve, reject) => {
        const child = execFile(command, args, { env: gdalEnv(), signal, timeout: COMMAND_TIMEOUT_MS, maxBuffer, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
            if (error) {
                reject(Object.assign(error, { stdout, stderr }))
                return
            }
            resolve({ stdout, stderr })
        })
        if (input !== undefined) { child.stdin?.end(input) }
    })

/** The parts of gdalinfo -json that are used. */
export interface GdalInfo {
    driverShortName?: string
    size: [number, number]
    geoTransform?: number[]
    /** Corner coordinates (in the source CRS). */
    cornerCoordinates?: { upperLeft: number[], lowerLeft: number[], upperRight: number[], lowerRight: number[] }
    coordinateSystem?: { wkt?: string }
    stac?: { "proj:epsg"?: number | null }
    wgs84Extent?: { type: string, coordinates: number[][][] }
    bands: {
        band: number
        type: string
        colorInterpretation?: string
        noDataValue?: number | string
        minimum?: number
        maximum?: number
        colorTable?: unknown
        overviews?: unknown[]
    }[]
}

/**
 * Runs gdalinfo -json. Formats outside drivers fail with unsupported_raster.
 * stats: approximate statistics (-approx_stats; uses overviews when present, so it is fast on the converted COG).
 */
export const ReadGdalInfo = async (file: string, drivers: string[], workDir: string, signal: AbortSignal, stats = false): Promise<GdalInfo> => {
    const args = [...drivers.flatMap(d => ["-if", d]), "-json", "-nomd", "-norat", ...(stats ? ["-approx_stats"] : []), file]
    try {
        const { stdout } = await run("gdalinfo", args, signal, INFO_MAX_BUFFER)
        return JSON.parse(stdout) as GdalInfo
    } catch (e) {
        signal.throwIfAborted()
        throw toGdalError(e, workDir, "unsupported_raster")
    }
}

/** Options for the COG conversion. */
export interface CogOptions {
    drivers: string[]
    /** Overrides the source CRS (the plan's srid, for files whose CRS is missing or wrong). */
    srid: number | null
    resampling: RasterResampling
    overviewResampling: RasterResampling
}

/**
 * Converts to an EPSG:3857 COG (GoogleMapsCompatible tiling; maplibre-cog-protocol only reads 3857).
 * The COG driver's TILING_SCHEME also reprojects (WARP_RESAMPLING). RGB without nodata gets an alpha band outside the extent.
 * Uses lossless DEFLATE. JPEG / WEBP would be smaller for photos, but lossy values and mask handling are issues, so lossless for now.
 */
export const ConvertToCog = async (src: string, dest: string, options: CogOptions, workDir: string, signal: AbortSignal): Promise<void> => {
    const args = [
        "-q",
        ...options.drivers.flatMap(d => ["-if", d]),
        ...(options.srid ? ["-a_srs", `EPSG:${options.srid}`] : []),
        "-of", "COG",
        "-co", "TILING_SCHEME=GoogleMapsCompatible",
        "-co", "COMPRESS=DEFLATE",
        "-co", "PREDICTOR=YES",
        "-co", "BIGTIFF=IF_SAFER",
        "-co", `WARP_RESAMPLING=${options.resampling}`,
        "-co", `OVERVIEW_RESAMPLING=${options.overviewResampling}`,
        "-co", "NUM_THREADS=ALL_CPUS",
        src, dest,
    ]
    try {
        await run("gdal_translate", args, signal)
    } catch (e) {
        signal.throwIfAborted()
        throw toGdalError(e, workDir, "convert_failed")
    }
}

// Raster to data. SECURITY (untrusted files): only ExtractBand opens the user's file (restricted with -if). The later gdalwarp,
// gdal_translate and gdal_polygonize.py only open the GeoTIFF that ExtractBand wrote. gdal_polygonize.py has no -if, so a user file
// must never be passed to it directly.

/**
 * Writes a single-band GeoTIFF (srid is the plan's srid, overriding the file's CRS). The band's mask (NoData, alpha, internal mask)
 * is copied as the dataset mask (-mask mask,N), so pixels transparent through alpha are not turned into values.
 * Without -mask, gdalwarp ignores it.
 */
export const ExtractBand = async (src: string, dest: string, options: { drivers: string[], srid: number | null, band: number }, workDir: string, signal: AbortSignal): Promise<void> => {
    const args = [
        "-q",
        ...options.drivers.flatMap(d => ["-if", d]),
        ...(options.srid ? ["-a_srs", `EPSG:${options.srid}`] : []),
        "-b", String(Math.trunc(options.band)),
        "-mask", `mask,${Math.trunc(options.band)}`,
        "-of", "GTiff",
        "-co", "BIGTIFF=IF_SAFER",
        src, dest,
    ]
    try {
        await run("gdal_translate", args, signal)
    } catch (e) {
        signal.throwIfAborted()
        throw toGdalError(e, workDir, "convert_failed")
    }
}

/** How values are aggregated onto the grid squares (gdalwarp -r). */
export type MeshWarpResampling = "average" | "sum" | "mode"

/**
 * Resamples to an EPSG:4326 grid that splits extent into cols x rows pixels (shared WorldMeshRasterGrid; 1 pixel = 1 grid square).
 * Values are Float64 and NoData is NaN (source NoData is skipped when aggregating; pixels the source does not cover become NaN).
 * src is the GeoTIFF from ExtractBand.
 */
export const WarpToMeshGrid = async (
    src: string, dest: string, grid: { extent: [number, number, number, number], cols: number, rows: number }, resampling: MeshWarpResampling,
    workDir: string, signal: AbortSignal,
): Promise<void> => {
    const warp = (r: MeshWarpResampling, out: string) => run("gdalwarp", [
        "-q", "-overwrite",
        "-if", "GTiff",
        "-t_srs", "EPSG:4326",
        "-r", r,
        "-ot", "Float64",
        "-dstnodata", "nan",
        "-te", ...grid.extent.map(v => String(v)),
        "-ts", String(Math.trunc(grid.cols)), String(Math.trunc(grid.rows)),
        "-co", "BIGTIFF=IF_SAFER",
        "-wo", "NUM_THREADS=ALL_CPUS",
        src, out,
    ], signal)
    try {
        if (resampling !== "sum") {
            await warp(resampling, dest)
            return
        }
        // GDAL 3.6's sum sets grid squares with no valid pixel to 0 instead of NaN (even with -wo INIT_DEST=NO_DATA).
        // Squares whose average is NaN (no valid pixel) are set back to NaN. The gdal_calc.py expression is a fixed string and
        // its inputs are only files kazamap wrote.
        const sum = `${dest}.sum.tif`
        const mean = `${dest}.mean.tif`
        await warp("sum", sum)
        await warp("average", mean)
        await run("gdal_calc.py", [
            "--quiet", "--overwrite", "--hideNoData", "-A", sum, "-B", mean, "--calc=where(isnan(B), nan, A)",
            "--type=Float64", "--NoDataValue=nan", "--co=BIGTIFF=IF_SAFER", `--outfile=${dest}`,
        ], signal)
    } catch (e) {
        signal.throwIfAborted()
        throw toGdalError(e, workDir, "convert_failed")
    }
}

/**
 * Writes the pixels as CSV (header X,Y,Z; X and Y are pixel centers; values have 17 significant digits; NoData NaN is "nan").
 * src is the GeoTIFF from WarpToMeshGrid. Rows start from the north (gdal_translate's XYZ driver).
 */
export const WriteXyz = async (src: string, dest: string, workDir: string, signal: AbortSignal): Promise<void> => {
    const args = [
        "-q", "-if", "GTiff", "-of", "XYZ",
        "-co", "COLUMN_SEPARATOR=,", "-co", "ADD_HEADER_LINE=YES", "-co", "SIGNIFICANT_DIGITS=17",
        src, dest,
    ]
    try {
        await run("gdal_translate", args, signal)
    } catch (e) {
        signal.throwIfAborted()
        throw toGdalError(e, workDir, "convert_failed")
    }
}

/**
 * Turns connected areas of the same value into polygons (FlatGeobuf, layer raster, integer column value; NoData pixels are skipped).
 * src is the GeoTIFF from ExtractBand and must be an integer band: fractions would be truncated, so callers reject them.
 */
export const Polygonize = async (src: string, dest: string, workDir: string, signal: AbortSignal): Promise<void> => {
    try {
        await run("gdal_polygonize.py", ["-q", "-of", "FlatGeobuf", src, dest, "raster", "value"], signal)
    } catch (e) {
        signal.throwIfAborted()
        throw toGdalError(e, workDir, "convert_failed")
    }
}

/**
 * Transforms coordinates to EPSG:4326 in lon/lat order (gdaltransform; opens no file, so no -if is needed).
 * srs is "EPSG:6677" or WKT (when the file's CRS has no EPSG code). Points that cannot be transformed are null.
 */
export const TransformToLonLat = async (points: [number, number][], srs: string, workDir: string, signal: AbortSignal): Promise<([number, number] | null)[]> => {
    try {
        const { stdout } = await run("gdaltransform", ["-s_srs", srs, "-t_srs", "EPSG:4326", "-output_xy"], signal, 1024 * 1024,
            points.map(p => `${p[0]} ${p[1]}`).join("\n") + "\n")
        const lines = stdout.split(/\r?\n/).filter(l => l.trim() !== "")
        return points.map((_p, i) => {
            const [x, y] = (lines[i] ?? "").trim().split(/\s+/).map(Number)
            return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null
        })
    } catch (e) {
        signal.throwIfAborted()
        throw toGdalError(e, workDir, "unsupported_raster")
    }
}

const toGdalError = (e: unknown, workDir: string, reason: "unsupported_raster" | "convert_failed"): IngestError => {
    const err = e as NodeJS.ErrnoException & { stderr?: string, killed?: boolean }
    if (err?.code === "ENOENT") {
        // The command is missing (an image without gdal-bin, or a development machine).
        return new IngestError("internal_error", "GDAL (gdalinfo / gdal_translate / ogr2ogr) is not installed")
    }
    if (err?.killed) {
        return new IngestError("timeout", "GDAL took too long")
    }
    const message = firstError(err?.stderr ?? "", workDir) || (err?.message ?? String(e)).replaceAll(workDir, "<temp>")
    return new IngestError(reason, message)
}

/**
 * Runs ogr2ogr for data export, for formats DuckDB's bundled GDAL cannot write (CP932 Shapefile, MapInfo, SpatiaLite, GPX, DXF).
 * Copies from the GPKG the worker's child DuckDB process wrote. SECURITY (untrusted files): the input is only that GPKG, never a user file.
 * The arguments are built in a fixed form by manager/data_export/finish.ts.
 */
export const RunOgr2Ogr = async (args: string[], workDir: string, signal: AbortSignal): Promise<void> => {
    try {
        await run("ogr2ogr", ["-q", ...args], signal)
    } catch (e) {
        signal.throwIfAborted()
        throw toGdalError(e, workDir, "convert_failed")
    }
}
