import { DuckDBRows, GetDuckDB, LoadDuckDBExtension } from "@_manager/duckdb"
import { unzipSync } from "fflate"
import { type GeoTIFFImage, fromArrayBuffer, fromBlob } from "geotiff"
import {
    MeshGridOf, MeshGridOffset, ParseWorldFile, type RasterBandKind, WORLD_FILE_IMAGE_EXTENSIONS, WorldFileCorners,
} from "kazamap-shared/ingest/raster"
import {
    IsDegreeValues, SridCandidates, ScoreSridCandidates, SridCandidateKey, type SridHints, type SridStats, SridStatsSql, ToSridStats,
} from "kazamap-shared/ingest/srid"
import { RasterReaderOf, RasterReaders, TableReaders } from "kazamap-shared/plugin/registry"
import type { RasterReaderDef, ReaderDef } from "kazamap-shared/plugin/types"
import type { ImportRasterFormat } from "kazamap-shared/types/import"
import { ImagePrjOf, ReadZipDirectoryAt, WorldFileOf } from "kazamap-shared/ingest/zip"
import { GHOST_CANDIDATES, type PreviewCandidates, listZip } from "./preview"

// Preview for raster import. DuckDB cannot read rasters, so a GeoTIFF is read with geotiff.js and a PNG / JPEG in the browser.
// - Position: the four corners come from the GeoTIFF tags (or the world file in the zip if there are none) and are converted to 4326 with DuckDB's ST_Transform to place them on the map
// - When the CRS is unknown (an image with a world file, a GeoTIFF without a CRS), the four corners and the center (5 points) are scored for SRID the same way as tables,
//   and the candidates are switched on the map and chosen (reusing CandidateList)
// Same rules as the server (api/src/manager/ingest/raster.ts): one image in a zip (or entry), and the world file has the same name
// Raster readers of region packs (the DEM of Basic Map Information (Kiban Chizu Joho)): entry is the kind (DEM5A, etc.). All meshes are read to get the extent, and a
// reduced image is drawn in gray (same ordering as the server; MeshGridOf in shared/ingest/raster.ts)

/** Long side of the preview image */
const PREVIEW_PX = 1024
/** If only overviews larger than this (in pixels) exist, no image preview is shown (the browser would have to read the whole) */
const PREVIEW_MAX_PIXELS = 40_000_000

const extOf = (name: string) => /\.([^./]*)$/.exec(name)?.[1]?.toLowerCase() ?? ""

/** List of reader kinds (from the file names, in name order) */
const readerClasses = (reader: ReaderDef, names: string[]) =>
    [...new Set(names.map(reader.classOfName).filter((c): c is string => c !== null))].sort()

/** Whether it is the reader's extension (.xml) */
const isReaderFile = (reader: ReaderDef, name: string) => reader.extensions.some(ext => name.toLowerCase().endsWith(ext.toLowerCase()))

export type RasterDetection =
    | { kind: "raster", format: ImportRasterFormat, entries: string[] }
        /** Table import (a Shapefile zip, etc.) */
    | { kind: "table" }
        /** An image with a world file that is not in a zip */
    | { kind: "needs_zip" }

/**
  * Whether it is a raster (when a file is chosen). .tif / .tiff is a GeoTIFF; a zip is decided by its contents:
  * .shp means a table, an image with a world file means an image with a world file, a GeoTIFF means a GeoTIFF.
  * A zip is read whole for the list (same as the Shapefile preview; partial reading of large zips is not done)
 */
export const DetectRaster = async (file: File): Promise<RasterDetection> => {
    const ext = extOf(file.name)
    if (["tif", "tiff"].includes(ext)) { return { kind: "raster", format: "geotiff", entries: [] } }
        // One file of a region pack's raster reader (the GML of the DEM of Basic Map Information (Kiban Chizu Joho))
    const readers = RasterReaders().filter(r => isReaderFile(r, file.name))
    if (readers.length > 0) {
        const head = await file.slice(0, 4096).text()
        const reader = readers.find(r => r.detectHead(head))
        return reader ? { kind: "raster", format: reader.id as ImportRasterFormat, entries: [] } : { kind: "table" }
    }
    if (["png", "jpg", "jpeg"].includes(ext)) { return { kind: "needs_zip" } }
    if (ext !== "zip") { return { kind: "table" } }
    let names: string[]
    try {
        names = listZip(new Uint8Array(await file.arrayBuffer())).filter(n => !n.endsWith("/"))
    } catch {
        return { kind: "table" }
    }
    if (names.some(n => extOf(n) === "shp")) { return { kind: "table" } }
        // Region pack readers (Basic Map Information (Kiban Chizu Joho)): if there is only a raster kind (DEM), it is a raster; if there is a table kind (basic items), it is a table
        // (a raster can still be imported separately with DetectReaderRaster)
    const table = TableReaders().find(r => r.detectArchive(names))
    const raster = RasterReaders().find(r => r.detectArchive(names))
    if (table) {
        return readerClasses(table, names).length === 0 && raster
            ? { kind: "raster", format: raster.id as ImportRasterFormat, entries: readerClasses(raster, names) }
            : { kind: "table" }
    }
    if (raster) { return { kind: "raster", format: raster.id as ImportRasterFormat, entries: readerClasses(raster, names) } }
    const withWorld = names.filter(n => WORLD_FILE_IMAGE_EXTENSIONS.includes(extOf(n)) && !!WorldFileOf(names, n))
    if (withWorld.length > 0 && !withWorld.every(n => ["tif", "tiff"].includes(extOf(n)))) {
        return { kind: "raster", format: "image_world_file", entries: names.filter(n => WORLD_FILE_IMAGE_EXTENSIONS.includes(extOf(n))) }
    }
    const tiffs = names.filter(n => ["tif", "tiff"].includes(extOf(n)))
    if (tiffs.length > 0) { return { kind: "raster", format: "geotiff", entries: tiffs } }
    return { kind: "table" }
}

/**
  * Check for importing as a raster when a zip in a reader's table format (basic items of Basic Map Information (Kiban Chizu Joho)) also contains a raster kind (DEM) (null if not).
  * Only the file list at the end of the zip is read
 */
export const DetectReaderRaster = async (file: File): Promise<Extract<RasterDetection, { kind: "raster" }> | null> => {
    if (extOf(file.name) !== "zip") { return null }
    const readAt = async (position: number, length: number) => new Uint8Array(await file.slice(position, position + length).arrayBuffer())
    const names = (await ReadZipDirectoryAt(readAt, file.size).catch(() => [])).map(e => e.name)
    for (const reader of RasterReaders()) {
        const classes = readerClasses(reader, names)
        if (classes.length > 0) { return { kind: "raster", format: reader.id as ImportRasterFormat, entries: classes } }
    }
    return null
}

export interface RasterProbe {
    width: number
    height: number
    bands: RasterBandKind[]
        /** EPSG of the GeoTIFF tag (null if absent or user-defined) */
    epsg: number | null
        /** Has a CRS (GeoTIFF tag). If false, the user chooses the SRID, same as an image with a world file */
    hasCrs: boolean
        /** Four corners (in the source CRS: upper left, upper right, lower right, lower left). null if there is no position information */
    corners: [number, number][] | null
        /** The world file has rotation (the map preview places by the four corners, so rotation shows too, but a note is shown to be safe) */
    rotated: boolean
        /** Preview image (data URL; null if too large to read) */
    image: string | null
        /** The image and world file in a zip (source.entry / world_file of the Plan) */
    entry: string | null
    worldFile: string | null
        /** Strings used as SRID hints (file name, contents of .prj) */
    hintTexts: string[]
}

/** SampleFormat and BitsPerSample of a GeoTIFF -> GDAL type name */
const gdalType = (format: number, bits: number) => {
    if (format === 3) { return bits === 64 ? "Float64" : "Float32" }
    const signed = format === 2
    if (bits <= 8) { return signed ? "Int8" : "Byte" }
    return `${signed ? "Int" : "UInt"}${bits}`
}

/** Pixel array (RGB / RGBA / single band) -> canvas -> data URL */
const toDataUrl = (width: number, height: number, fill: (rgba: Uint8ClampedArray) => void) => {
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")!
    const img = ctx.createImageData(width, height)
    fill(img.data)
    ctx.putImageData(img, 0, 0)
    return canvas.toDataURL("image/png")
}

const previewSize = (w: number, h: number) => {
    const s = Math.min(1, PREVIEW_PX / Math.max(w, h))
    return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) }
}

/** Preview image of a GeoTIFF. If there are overviews, reads from the smaller ones. A single band is shown in gray by value range (nodata is transparent) */
const tiffImage = async (images: GeoTIFFImage[]): Promise<string | null> => {
    const base = images[0]
    const target = previewSize(base.getWidth(), base.getHeight())
        // The smallest one that is at least the target size
    const source = [...images].sort((a, b) => a.getWidth() - b.getWidth()).find(i => i.getWidth() >= target.width) ?? base
    if (source.getWidth() * source.getHeight() > PREVIEW_MAX_PIXELS) { return null }
    const photometric = Number(base.getFileDirectory().getValue("PhotometricInterpretation"))
    const samples = base.getSamplesPerPixel()
        // geotiff.js turns RGB, palette (3), YCbCr, etc. into RGB
    if (samples >= 3 || photometric === 3) {
        const rgb = await source.readRGB({ ...target, interleave: true, enableAlpha: true }) as unknown as Uint8Array & { width: number }
        const step = rgb.length / (target.width * target.height)
        return toDataUrl(target.width, target.height, out => {
            for (let i = 0, o = 0; o < out.length; i += step, o += 4) {
                out[o] = rgb[i]; out[o + 1] = rgb[i + 1]; out[o + 2] = rgb[i + 2]; out[o + 3] = step === 4 ? rgb[i + 3] : 255
            }
        })
    }
    const nodata = base.getGDALNoData()
    const raster = (await source.readRasters({ ...target, samples: [0], interleave: true })) as unknown as ArrayLike<number>
    let min = Infinity
    let max = -Infinity
    for (let i = 0; i < raster.length; i++) {
        const v = raster[i]
        if (v === nodata || !Number.isFinite(v)) { continue }
        if (v < min) { min = v }
        if (v > max) { max = v }
    }
    const span = max > min ? max - min : 1
    return toDataUrl(target.width, target.height, out => {
        for (let i = 0; i < raster.length; i++) {
            const v = raster[i]
            const hole = v === nodata || !Number.isFinite(v)
            const g = hole ? 0 : Math.round((v - min) / span * 255)
            out.set([g, g, g, hole ? 0 : 255], i * 4)
        }
    })
}

/** Reads a PNG / JPEG in the browser and shrinks it */
const bitmapImage = async (bytes: Uint8Array, ext: string): Promise<{ image: string, width: number, height: number }> => {
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: ext === "png" ? "image/png" : "image/jpeg" }))
    try {
        const size = previewSize(bitmap.width, bitmap.height)
        const canvas = document.createElement("canvas")
        canvas.width = size.width
        canvas.height = size.height
        canvas.getContext("2d")!.drawImage(bitmap, 0, 0, size.width, size.height)
        return { image: canvas.toDataURL("image/png"), width: bitmap.width, height: bitmap.height }
    } finally {
        bitmap.close()
    }
}

const probeTiff = async (tiffSource: Promise<Awaited<ReturnType<typeof fromBlob>>>) => {
    const tiff = await tiffSource
    const count = await tiff.getImageCount()
    const images: GeoTIFFImage[] = []
    for (let i = 0; i < count; i++) { images.push(await tiff.getImage(i)) }
    const base = images[0]
    const width = base.getWidth()
    const height = base.getHeight()
    const keys = base.getGeoKeys() ?? {}
    const code = Number(keys.ProjectedCSTypeGeoKey ?? keys.GeographicTypeGeoKey)
        // 32767 is user-defined (not an EPSG code)
    const epsg = Number.isInteger(code) && code > 0 && code !== 32767 ? code : null
    let corners: [number, number][] | null = null
    try {
        const [ox, oy] = base.getOrigin()
        const [rx, ry] = base.getResolution()
        corners = [[ox, oy], [ox + width * rx, oy], [ox + width * rx, oy + height * ry], [ox, oy + height * ry]]
    } catch {
                // No position tag (the world file fills it in)
    }
    const photometric = Number(base.getFileDirectory().getValue("PhotometricInterpretation"))
    const bands: RasterBandKind[] = Array.from({ length: base.getSamplesPerPixel() }, (_v, i) => ({
        type: gdalType(base.getSampleFormat(i), base.getBitsPerSample(i)),
        palette: photometric === 3,
    }))
    return { images, width, height, epsg, hasCrs: epsg !== null || Object.keys(keys).some(k => /CSTypeGeoKey|GeogCitationGeoKey|ProjectedCitation/.test(k)), corners, bands }
}

/** Contents of the reader's raster files (those of kind cls; also a zip inside a zip) */
const readerFiles = (reader: RasterReaderDef, data: Uint8Array, cls: string): string[] => {
    const decoder = new TextDecoder()
    const files = unzipSync(data, { filter: f => reader.classOfName(f.name) === cls })
    return Object.keys(files).sort().flatMap(name => name.toLowerCase().endsWith(".zip")
        ? Object.values(unzipSync(files[name], { filter: f => isReaderFile(reader, f.name) })).map(b => decoder.decode(b))
        : [decoder.decode(files[name])])
}

/**
  * Raster of a reader (the DEM of Basic Map Information (Kiban Chizu Joho)): the extent where the meshes are laid out, and a reduced image (gray by value range; no value is transparent).
  * For each pixel of the reduced size, the image takes the nearest point in the grid (the whole grid is not held in memory)
 */
const probeReaderRaster = (reader: RasterReaderDef, texts: string[], entry: string | null, hintTexts: string[]): RasterProbe => {
    const nodata = reader.nodata
    const meshes = texts.map(reader.parse)
    const grid = MeshGridOf(meshes)
    const east = grid.west + grid.cols * grid.dx
    const south = grid.north - grid.rows * grid.dy
    let image: string | null = null
    if (grid.cols * grid.rows <= PREVIEW_MAX_PIXELS) {
        const size = previewSize(grid.cols, grid.rows)
        const sampled = new Float32Array(size.width * size.height).fill(nodata)
        let min = Infinity
        let max = -Infinity
        for (const m of meshes) {
            const { col, row } = MeshGridOffset(grid, m)
            for (let ty = 0; ty < size.height; ty++) {
                const gy = Math.floor((ty + 0.5) * grid.rows / size.height) - row
                if (gy < 0 || gy >= m.rows) { continue }
                for (let tx = 0; tx < size.width; tx++) {
                    const gx = Math.floor((tx + 0.5) * grid.cols / size.width) - col
                    if (gx < 0 || gx >= m.cols) { continue }
                    const v = m.values[gy * m.cols + gx]
                    if (v === nodata) { continue }
                    sampled[ty * size.width + tx] = v
                    if (v < min) { min = v }
                    if (v > max) { max = v }
                }
            }
        }
        const span = max > min ? max - min : 1
        image = toDataUrl(size.width, size.height, out => {
            for (let i = 0; i < sampled.length; i++) {
                const v = sampled[i]
                const hole = v === nodata
                const g = hole ? 0 : Math.round((v - min) / span * 255)
                out.set([g, g, g, hole ? 0 : 255], i * 4)
            }
        })
    }
    return {
        width: grid.cols,
        height: grid.rows,
        bands: [{ type: "Float32", palette: false }],
        epsg: grid.srid,
        hasCrs: grid.srid !== null,
        corners: [[grid.west, grid.north], [east, grid.north], [east, south], [grid.west, south]],
        rotated: false,
        image,
        entry,
        worldFile: null,
        hintTexts,
    }
}

/** Reads a file and returns the extent, bands and preview image */
export const ProbeRaster = async (file: File, detection: Extract<RasterDetection, { kind: "raster" }>, entry: string | null): Promise<RasterProbe> => {
    const hintTexts = [file.name]
    const reader = RasterReaderOf(detection.format)
    if (reader) {
        if (extOf(file.name) !== "zip") { return probeReaderRaster(reader, [await file.text()], null, hintTexts) }
        const cls = entry ?? reader.defaultClass(detection.entries)
        if (!cls) { throw new RasterPreviewError("ambiguous_entry") }
        return probeReaderRaster(reader, readerFiles(reader, new Uint8Array(await file.arrayBuffer()), cls), cls, hintTexts)
    }
    if (extOf(file.name) !== "zip") {
        const t = await probeTiff(fromBlob(file))
        return { ...t, rotated: false, image: await tiffImage(t.images), entry: null, worldFile: null, hintTexts }
    }
    const data = new Uint8Array(await file.arrayBuffer())
    const names = listZip(data).filter(n => !n.endsWith("/"))
    const images = detection.entries
    const image = entry ?? (images.length === 1 ? images[0] : null)
    if (!image) { throw new RasterPreviewError("ambiguous_entry") }
    const world = WorldFileOf(names, image)
    const prj = ImagePrjOf(names, image)
    const wanted = new Set([image, world, prj].filter((n): n is string => !!n))
    const files = unzipSync(data, { filter: f => wanted.has(f.name) })
    const worldFile = world ? ParseWorldFile(new TextDecoder().decode(files[world])) : null
    if (prj) { hintTexts.push(new TextDecoder().decode(files[prj])) }
    const ext = extOf(image)
    if (["tif", "tiff"].includes(ext)) {
        const bytes = files[image]
        const t = await probeTiff(fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer))
        const corners = t.corners ?? (worldFile ? WorldFileCorners(worldFile, t.width, t.height) : null)
        return { ...t, corners, rotated: !!worldFile && !t.corners && (worldFile.b !== 0 || worldFile.d !== 0), image: await tiffImage(t.images), entry: image, worldFile: world, hintTexts }
    }
    if (!worldFile) { throw new RasterPreviewError("world_file_not_found") }
    const decoded = await bitmapImage(files[image], ext)
    return {
        width: decoded.width,
        height: decoded.height,
                // An image read in the browser is RGB (GDAL reads the palette of a PNG as Palette, but the preview does not distinguish it)
        bands: [{ type: "Byte", palette: false }, { type: "Byte", palette: false }, { type: "Byte", palette: false }],
        epsg: null,
        hasCrs: false,
        corners: WorldFileCorners(worldFile, decoded.width, decoded.height),
        rotated: worldFile.b !== 0 || worldFile.d !== 0,
        image: decoded.image,
        entry: image,
        worldFile: world,
        hintTexts,
    }
}

export type RasterPreviewErrorReason = "ambiguous_entry" | "world_file_not_found"
export class RasterPreviewError extends Error {
    reason: RasterPreviewErrorReason
    constructor(reason: RasterPreviewErrorReason) {
        super(reason)
        this.reason = reason
    }
}

/** Converts a point (in the source CRS) to 4326 (DuckDB's ST_Transform; same as the table import preview). null if it cannot be converted */
export const ToLonLat = async (points: [number, number][], srid: number): Promise<[number, number][] | null> => {
    if (srid === 4326) { return points }
    await GetDuckDB()
    await LoadDuckDBExtension("spatial")
    const values = points.map((p, i) => `(${i}, ${Number(p[0])}, ${Number(p[1])})`).join(", ")
    const rows = await DuckDBRows<{ i: number, lon: number | null, lat: number | null }>(`
        SELECT i, ST_X(g) AS lon, ST_Y(g) AS lat FROM (
            SELECT i, TRY(ST_Transform(ST_Point(x, y), 'EPSG:${Math.trunc(srid)}', 'EPSG:4326', always_xy := true)) AS g
            FROM (VALUES ${values}) AS t(i, x, y)
        ) ORDER BY i`)
    const out = rows.map(r => [Number(r.lon), Number(r.lat)] as [number, number])
    return out.length === points.length && out.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[1]) <= 90) ? out : null
}

const POINTS_TABLE = "kz_raster_corners"

/**
  * SRID candidates when the CRS is unknown (the four corners and the center, 5 points, scored the same way as tables; shared/ingest/srid.ts).
  * The image orientation is fixed (X is east), so CandidateList does not offer axis-swap candidates.
  * ghosts are the four corners of the top candidates (gray points on the map)
 */
export const RasterSridCandidates = async (corners: [number, number][], hints: SridHints): Promise<PreviewCandidates> => {
    await GetDuckDB()
    await LoadDuckDBExtension("spatial")
    const center: [number, number] = [corners.reduce((s, p) => s + p[0], 0) / 4, corners.reduce((s, p) => s + p[1], 0) / 4]
    const points = [...corners, center]
    await DuckDBRows(`CREATE OR REPLACE TEMP TABLE ${POINTS_TABLE} AS SELECT * FROM (VALUES ${points.map(p => `(${Number(p[0])}::DOUBLE, ${Number(p[1])}::DOUBLE)`).join(", ")}) AS t(x, y)`)
    try {
        const stats = new Map<string, SridStats>()
        for (const c of SridCandidates()) {
            stats.set(SridCandidateKey(c), ToSridStats((await DuckDBRows(SridStatsSql(POINTS_TABLE, c)))[0]))
        }
        const ranking = ScoreSridCandidates(stats, {
            degreeValues: IsDegreeValues(points.map(([x, y]) => ({ x, y }))), hints, subdivisions: new Map(), namedLonLat: false,
        })
        const ghosts: PreviewCandidates["ghosts"] = { type: "FeatureCollection", features: [] }
        for (const c of ranking.ranked.filter(r => !r.variantOf && !r.swap).slice(0, GHOST_CANDIDATES + 1)) {
            for (const p of await ToLonLat(points, c.srid) ?? []) {
                ghosts.features.push({ type: "Feature", properties: { candidate: SridCandidateKey(c) }, geometry: { type: "Point", coordinates: p } })
            }
        }
        return { ranking, ghosts, points: points.length }
    } finally {
        await DuckDBRows(`DROP TABLE IF EXISTS ${POINTS_TABLE}`).catch(() => undefined)
    }
}
