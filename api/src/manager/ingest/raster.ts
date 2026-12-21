import { existsSync, renameSync } from "node:fs"
import path from "node:path"
import {
    OverviewResampling, ResolveRasterResampling, WORLD_FILE_IMAGE_EXTENSIONS, ZoomOfResolution,
} from "kazamap-shared/ingest/raster"
import { ImportRasterPlan } from "kazamap-shared/types/import"
import { RasterBand } from "kazamap-shared/types/raster"
import { GenerateUids } from "kazamap-shared/uid"
import { BoxesOfPoints, type LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { ConvertToCog, GdalInfo, ReadGdalInfo, TransformToLonLat } from "@src/manager/raster/gdal"
import { GetRasterStorage } from "@src/manager/raster/storage"
import { DeleteRaster, InsertRaster } from "@src/manager/raster/store"
import { IngestError } from "./error"
import { TableIngestRunner, type IngestResult, type IngestRunner } from "./runner"
import { PrepareRasterTable } from "./raster_table"
import { RasterReaderOf } from "kazamap-shared/plugin/registry"
import { RunGridRasterInChild } from "./child"
import { WorldFileOf } from "kazamap-shared/ingest/zip"
import { ExtractZip, NormalizeZipEntry, ReadZipDirectory, UnzipLimit } from "./source"
import { GetImportConfig, ImportTempDir, SourceMaxBytes } from "./store"
import { FetchUrlSources } from "./url_fetch"
import { FetchScenarioSources } from "./scenario_fetch"
import { ImportSourceMetaOfPlan } from "./write"

// Raster imports:
//   preprocess (from a zip, extract only the image and world file) -> gdalinfo (coordinate system, bands) -> gdal_translate to an
//   EPSG:3857 COG -> put it in storage (storage.ts) -> record it in the registry (kazamap_meta.rasters)
// The user's database is not touched (imported rasters belong to kazamap), so there is no switch to pg_role and no GuardTransaction.
// GDAL runs as commands (separate processes), so no child process is forked as for table imports.
// The DEM of Basic Map Information (Kiban Chizu Joho) cannot be read by GDAL, so preprocessing first lays its grid squares out as one
// EHdr file (raw float32 data + .hdr) and then follows the same flow (the GML is parsed in a child process, grid_raster.ts).
// To turn a raster into data (the Plan's table), a table of values aggregated by world grid square is also created in the user's
// database, in addition to the COG (or instead of it with cog: false). raster_table.ts rebuilds a table import Plan and passes it to
// TableIngestRunner, which switches to pg_role to write.
// Order: build the COG and the table's file (GDAL) -> put the COG in storage and the registry -> write the table (COMMIT).
// If the table fails, the COG is removed from the registry: deleting from the registry only adds a version and can be undone,
// while the table's COMMIT cannot, so it comes last.

/** Extension -> input driver (only drivers in RASTER_INPUT_DRIVERS of gdal.ts) */
const DRIVER_OF_EXTENSION: Record<string, string> = { tif: "GTiff", tiff: "GTiff", png: "PNG", jpg: "JPEG", jpeg: "JPEG" }

const extOf = (name: string) => path.extname(name).slice(1).toLowerCase()

interface PreparedRaster {
    /** The file passed to GDAL */
    path: string
    drivers: string[]
    /** Coordinate system found while preprocessing (the Kiban Chizu Joho DEM has no CRS in the file, so this replaces the Plan's srid) */
    srid?: number | null
}

/**
 * Region pack raster readers (e.g. the Kiban Chizu Joho DEM): lays the grid squares out as one EHdr file. Parsing runs in a child
 * process (grid_raster.ts) so the API's event loop is not blocked
 */
const prepareGridRaster = async (plan: ImportRasterPlan, sourcePath: string, workDir: string, maxBytes: number, signal: AbortSignal, timeoutMs?: number): Promise<PreparedRaster> => {
    const entry = plan.source.type === "upload" || plan.source.type === "url" ? plan.source.entry : undefined
    const res = await RunGridRasterInChild({ type: "grid_raster", format: plan.format, ...(entry ? { entry } : {}), sourcePath, workDir, maxSourceBytes: maxBytes }, signal, timeoutMs)
    return { path: res.path, drivers: ["EHdr"], srid: res.srid }
}

/**
 * Decides the input file.
 * - geotiff: .tif / .tiff as is. From a zip, extracts the GeoTIFF inside (and its world file, if any)
 * - image_world_file: the image and world file in a zip. The world file is renamed to .wld with the image's name (GDAL looks for .wld for any image)
 * - region pack raster readers (jp.fgd_dem): lays the grid squares out as EHdr (child process; stopped after timeoutMs)
 */
export const PrepareRasterSource = async (plan: ImportRasterPlan, sourcePath: string, workDir: string, maxBytes: number, signal: AbortSignal, timeoutMs?: number): Promise<PreparedRaster> => {
    if (RasterReaderOf(plan.format)) { return prepareGridRaster(plan, sourcePath, workDir, maxBytes, signal, timeoutMs) }
    const ext = extOf(sourcePath)
    if (ext !== "zip") {
        if (plan.format !== "geotiff" || DRIVER_OF_EXTENSION[ext] !== "GTiff") {
            // An image with a world file is two files, so it must come as a zip
            throw new IngestError("unsupported_source", plan.format === "geotiff" ? "geotiff must be .tif / .tiff or a zip" : "image with world file must be uploaded as a zip")
        }
        return { path: sourcePath, drivers: ["GTiff"] }
    }
    const listed = (await ReadZipDirectory(sourcePath)).filter(e => e.path !== null)
    const imageExts = plan.format === "geotiff" ? ["tif", "tiff"] : WORLD_FILE_IMAGE_EXTENSIONS
    const images = listed.filter(e => imageExts.includes(extOf(e.path!)))
    const entry = plan.source.type === "upload" || plan.source.type === "url" ? plan.source.entry : undefined
    const image = entry ? images.find(e => e.path === NormalizeZipEntry(entry)) : images.length === 1 ? images[0] : undefined
    if (!image) {
        throw new IngestError(entry || images.length === 0 ? "entry_not_found" : "ambiguous_entry", images.map(e => e.path).join(", ") || undefined)
    }
    const wanted = plan.world_file ? NormalizeZipEntry(plan.world_file) : null
    const world = wanted
        ? listed.find(e => e.path === wanted)
        : (p => listed.find(e => e.path === p))(WorldFileOf(listed.map(e => e.path!), image.path!))
    if (plan.format === "image_world_file" && !world) {
        throw new IngestError("world_file_not_found", wanted ?? undefined)
    }
    const parts = world ? [image, world] : [image]
    const expected = parts.reduce((sum, e) => sum + e.size, 0)
    const limit = UnzipLimit(sourcePath, maxBytes)
    if (expected > limit) {
        throw new IngestError("archive_too_large", `${expected} bytes > ${limit} bytes`)
    }
    const dir = path.join(workDir, "unzipped")
    await ExtractZip(sourcePath, dir, limit, signal, parts)
    // Do not use the names inside the zip (non-ASCII, spaces, ...): use our own names, to keep GDAL arguments and sidecar lookup simple
    const imagePath = path.join(dir, `image.${extOf(image.path!)}`)
    renameSync(path.join(dir, image.path!), imagePath)
    if (world) {
        renameSync(path.join(dir, world.path!), path.join(dir, "image.wld"))
    }
    return { path: imagePath, drivers: [DRIVER_OF_EXTENSION[extOf(image.path!)]] }
}

const finite = (v: unknown): number | null => {
    const n = typeof v === "string" ? Number(v) : v
    return typeof n === "number" && Number.isFinite(n) ? n : null
}

/**
 * Source extent in 4326 (one or two boxes). The corners and edge midpoints are transformed from the source coordinate system and
 * enclosed by the narrower longitude arc (two boxes when crossing the antimeridian).
 * The converted COG's extent is not used: it grows to GoogleMapsCompatible tile boundaries (tens of km at low zoom)
 */
export const SourceBounds = async (info: GdalInfo, srs: string, workDir: string, signal: AbortSignal): Promise<LonLatBoxes> => {
    const c = info.cornerCoordinates
    if (!c) { throw new IngestError("unsupported_raster", "no corner coordinates") }
    const mid = (a: number[], b: number[]): [number, number] => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
    const points: [number, number][] = [
        [c.upperLeft[0], c.upperLeft[1]], [c.upperRight[0], c.upperRight[1]], [c.lowerRight[0], c.lowerRight[1]], [c.lowerLeft[0], c.lowerLeft[1]],
        mid(c.upperLeft, c.upperRight), mid(c.upperRight, c.lowerRight), mid(c.lowerRight, c.lowerLeft), mid(c.lowerLeft, c.upperLeft),
    ]
    const lonlat = (await TransformToLonLat(points, srs, workDir, signal)).filter((p): p is [number, number] => p !== null)
    const boxes = BoxesOfPoints(lonlat)
    if (!boxes) { throw new IngestError("unsupported_raster", "cannot transform the extent to EPSG:4326") }
    return boxes
}

/** Points per edge when taking the source footprint (4326) */
const FOOTPRINT_EDGE_POINTS = 16

/**
 * Source footprint as 4326 points. Each of the 4 edges is split into FOOTPRINT_EDGE_POINTS points, transformed from the source
 * coordinate system (to catch the bulge of projected edges). Used when turning a raster into data, to drop grid squares that do not
 * overlap the inside of the source. Points that cannot be transformed are dropped
 */
export const SourceFootprint = async (info: GdalInfo, srs: string, workDir: string, signal: AbortSignal): Promise<[number, number][]> => {
    const c = info.cornerCoordinates
    if (!c) { throw new IngestError("unsupported_raster", "no corner coordinates") }
    const corners = [c.upperLeft, c.upperRight, c.lowerRight, c.lowerLeft]
    const points: [number, number][] = corners.flatMap((a, k) => {
        const b = corners[(k + 1) % 4]
        return Array.from({ length: FOOTPRINT_EDGE_POINTS }, (_v, i): [number, number] =>
            [a[0] + (b[0] - a[0]) * i / FOOTPRINT_EDGE_POINTS, a[1] + (b[1] - a[1]) * i / FOOTPRINT_EDGE_POINTS])
    })
    return (await TransformToLonLat(points, srs, workDir, signal)).filter((p): p is [number, number] => p !== null)
}

/** Builds the registry values from the converted COG's gdalinfo (the extent comes from SourceBounds) */
export const DescribeCog = (info: GdalInfo) => {
    if (!info.geoTransform) {
        throw new IngestError("convert_failed", "converted COG has no geotransform")
    }
    const bands: RasterBand[] = info.bands
        .filter(b => b.colorInterpretation !== "Alpha")
        .map(b => ({
            type: b.type,
            nodata: finite(b.noDataValue),
            min: finite(b.minimum),
            max: finite(b.maximum),
            color_interp: b.colorInterpretation ?? null,
        }))
    const maxZoom = ZoomOfResolution(Math.abs(info.geoTransform[1]))
    return {
        width: info.size[0],
        height: info.size[1],
        bands,
        alpha: bands.length < info.bands.length,
        max_zoom: maxZoom,
        min_zoom: Math.max(0, maxZoom - (info.bands[0]?.overviews?.length ?? 0)),
    }
}

/** Raster imports (DefaultIngestRunner in runner.ts dispatches by kind) */
export const RasterIngestRunner: IngestRunner = async ({ row, sourcePaths, signal, progress }) => {
    // A raster has exactly one uploaded file (two or more are rejected as invalid_request when the import is accepted)
    let sourcePath: string | null = sourcePaths.length === 1 ? sourcePaths[0] : null
    const plan = row.plan
    if (plan.kind !== "raster") {
        throw new IngestError("unsupported_kind")
    }
    const workDir = ImportTempDir(row.uid)
    // Open data scenarios (e.g. WorldPop): the source name is the name of the fetched file (the template's entry)
    let scenarioFile: string | null = null
    if (plan.source.type === "url") {
        // URL imports (only services that serve one file)
        sourcePath = (await FetchUrlSources(plan, workDir, { signal, progress: p => { progress(p).catch(() => undefined) } }))[0]?.path ?? null
    } else if (plan.source.type === "scenario") {
        // Fetched the same way as table scenarios (only the scenario's fixed URLs, safe_fetch.ts). A raster scenario has one file (checked on registration)
        const config = GetImportConfig()
        const [fetched] = await FetchScenarioSources(plan, workDir, {
            maxBytes: config.max_upload_bytes, signal, progress: p => { progress(p).catch(() => undefined) }, denyHosts: config.url.deny_hosts,
        })
        sourcePath = fetched?.path ?? null
        scenarioFile = fetched ? path.basename(fetched.entry) : null
    }
    if (!sourcePath || !existsSync(sourcePath)) {
        throw new IngestError("missing_file")
    }
    const stage = (s: "preparing" | "reading" | "converting" | "writing") =>
        progress({ stage: s, processed_rows: null, total_rows: null }).catch(() => undefined)

    await stage("preparing")
    // The time limit applies to preprocessing the Kiban Chizu Joho DEM (child process). Same import.read_timeout_sec as table reads
    const input = await PrepareRasterSource(plan, sourcePath, workDir, SourceMaxBytes(plan), signal, GetImportConfig().read_timeout_ms)

    await stage("reading")
    const info = await ReadGdalInfo(input.path, input.drivers, workDir, signal)
    if (!info.geoTransform) {
        // No georeferencing (an image without a world file, a GeoTIFF without tags). Rasters with only GCPs are not handled yet
        throw new IngestError(plan.format === "image_world_file" ? "world_file_not_found" : "unknown_srid", "no georeferencing")
    }
    const fileEpsg = finite(info.stac?.["proj:epsg"])
    const hasCrs = !!info.coordinateSystem?.wkt
    // The Plan's srid -> the one found while preprocessing (Kiban Chizu Joho DEM) -> the file's CRS
    const srid = plan.srid ?? input.srid ?? null
    if (!srid && !hasCrs) {
        throw new IngestError("unknown_srid")
    }
    const bounds = await SourceBounds(info, srid ? `EPSG:${srid}` : info.coordinateSystem!.wkt!, workDir, signal)
    const resampling = ResolveRasterResampling(plan.resampling, info.bands.map(b => ({ type: b.type, palette: !!b.colorTable })))

    await stage("converting")
    const cogPath = path.join(workDir, "cog.tif")
    let described: ReturnType<typeof DescribeCog> | null = null
    if (plan.cog) {
        await ConvertToCog(input.path, cogPath, {
            drivers: input.drivers,
            srid,
            resampling,
            overviewResampling: OverviewResampling(resampling),
        }, workDir, signal)
        described = DescribeCog(await ReadGdalInfo(cogPath, ["GTiff"], workDir, signal, true))
        signal.throwIfAborted()
    }

    // Turning into data: GDAL builds the file for the table import (the DB is not touched yet)
    const made = plan.table
        ? await PrepareRasterTable(plan, input, info, srid, bounds,
            await SourceFootprint(info, srid ? `EPSG:${srid}` : info.coordinateSystem!.wkt!, workDir, signal), workDir, signal)
        : null
    signal.throwIfAborted()

    let raster: { uid: string, remove: () => Promise<void> } | null = null
    if (described) {
        await stage("writing")
        const [uid, generation] = GenerateUids(2)
        const storage = GetRasterStorage()
        let size: number
        try {
            size = await storage.put(cogPath, uid, generation)
        } catch (e) {
            throw new IngestError("storage_failed", (e as Error)?.message?.replaceAll(workDir, "<temp>"))
        }
        try {
            await InsertRaster({
                uid,
                // With a COG, the Plan validation requires name
                name: plan.name!,
                import_uid: row.uid,
                source_name: plan.source.type === "upload" ? plan.source.filename : plan.source.type === "url" ? plan.source.url : scenarioFile,
                source_srid: srid ?? fileEpsg,
                bounds: bounds.flat(),
                ...described,
                resampling,
                file_generation: generation,
                file_size: size,
                created_user_uid: row.created_user_uid,
                properties: (source => source ? { source } : null)(ImportSourceMetaOfPlan(plan)),
            })
        } catch (e) {
            // If the registry write fails, do not keep the file either (CleanupRasters removes it if one is left)
            await storage.remove(uid).catch(() => undefined)
            throw e
        }
        raster = {
            uid,
            remove: async () => {
                await DeleteRaster(uid, row.created_user_uid).catch(e => console.warn("[Ingest]", "failed to roll back the raster", uid, e))
                await storage.remove(uid).catch(() => undefined)
            },
        }
    }
    if (!made) {
        return { row_count: null, table_uid: null, raster_uid: raster?.uid ?? null, summary: null }
    }

    // Runs as a table import (which also reports the progress stages). On failure, the COG put earlier is removed from the registry
    // (the registry keeps the deleted version). If the table data is already committed (written_not_registered: only the tables_info
    // registration failed), the table exists, so the COG is kept too
    let table: IngestResult
    try {
        table = await TableIngestRunner({ row: { ...row, plan: made.plan }, sourcePaths: [made.file], signal, progress }, { splitMeta: made.splitMeta })
    } catch (e) {
        if (!(e instanceof IngestError && e.reason === "written_not_registered")) {
            await raster?.remove()
        }
        throw e
    }
    return {
        row_count: table.row_count,
        table_uid: table.table_uid,
        raster_uid: raster?.uid ?? null,
        // The rebuilt Plan, and the estimated and actual row counts
        summary: table.summary && {
            ...table.summary,
            raster_table: { method: made.method, plan: made.plan, estimated_rows: made.estimatedRows, rows: table.row_count },
        },
    }
}
