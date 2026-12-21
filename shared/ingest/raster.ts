// Rules for raster imports that the API and the web UI share. Must not depend on Node APIs.

import type { ReaderGridHeader } from "../plugin/types"
import type { ImportRasterResampling, ImportRasterTableMethod } from "../types/import"
import { WorldMeshRasterGrid, type WorldMeshLevel } from "../plugin/global/world_mesh"
import type { LonLatBoxes } from "../helpers/lonlat_box"

export type RasterResampling = Exclude<ImportRasterResampling, "auto">

/** Band information used to choose resampling (built from gdalinfo -json bands or geotiff.js values) */
export interface RasterBandKind {
    /** GDAL type name (Byte / UInt16 / Int16 / UInt32 / Int32 / Float32 / Float64 ...) */
    type: string
    /** Has a color table (palette) */
    palette: boolean
}

/** Integer types (GDAL names). The set may change, so check it with includes */
const INTEGER_TYPES = ["Byte", "Int8", "UInt16", "Int16", "UInt32", "Int32", "UInt64", "Int64"]

/**
 * Resampling for auto. Classified values (land use classes and the like) must not be created by interpolation, so bands with a palette and single-band integers use nearest.
 * Others (RGB photos, floating-point DEMs, ...) use bilinear. The classified side is the safe side, for the same reason as EXACT of ST_ColorMap.
 */
export const ResolveRasterResampling = (requested: ImportRasterResampling, bands: RasterBandKind[]): RasterResampling => {
    if (requested !== "auto") { return requested }
    if (bands.some(b => b.palette)) { return "nearest" }
    if (bands.length === 1 && INTEGER_TYPES.includes(bands[0].type)) { return "nearest" }
    return "bilinear"
}

/** Whether the type is an integer (GDAL name) */
export const IsIntegerRasterType = (type: string) => INTEGER_TYPES.includes(type)

/**
 * How auto aggregates when a raster is turned into data: a band whose auto resampling alone would be nearest (palette, or integer = likely classified) uses
 * mode (the most frequent value per grid square), others use mean. sum and polygonize are chosen by the user.
 */
export const ResolveRasterTableMethod = (requested: ImportRasterTableMethod, band: RasterBandKind): Exclude<ImportRasterTableMethod, "auto"> =>
    requested !== "auto" ? requested : ResolveRasterResampling("auto", [band]) === "nearest" ? "mode" : "mean"

/**
 * Grid used when a raster becomes data (mean / sum / mode). The extent of the source data (4326; the narrower arc of the four corners and the edge midpoints) is
 * widened by one grid square so that the bulge of projected edges does not drop edge pixels (outer squares are NaN and make no rows).
 * An extent crossing the antimeridian gets a grid per box (an east-end box and a west-end box; widening stops at +-180, so they do not overlap).
 * The sum of cols x rows is the expected number of rows (an upper limit; the screen warning uses it too). null if no box can be aligned.
 */
export const RASTER_TABLE_GRID_MARGIN = 1
export const RasterTableGrid = (bounds: LonLatBoxes, level: WorldMeshLevel) => {
    const grids = bounds.map(b => WorldMeshRasterGrid(b, level, RASTER_TABLE_GRID_MARGIN)).filter(g => g !== null)
    return grids.length ? grids : null
}

/** Resampling for overviews (classified data stays nearest / mode, continuous values are averaged) */
export const OverviewResampling = (warp: RasterResampling): RasterResampling =>
    (["nearest", "mode"] as RasterResampling[]).includes(warp) ? warp : "average"

/** Size in meters of one pixel at zoom 0 of EPSG:3857 (256 px tiles) */
const Z0_RESOLUTION = 2 * Math.PI * 6378137 / 256

/** Pixel size (m) of a GoogleMapsCompatible COG to zoom */
export const ZoomOfResolution = (metersPerPixel: number): number =>
    Math.max(0, Math.round(Math.log2(Z0_RESOLUTION / metersPerPixel)))

/** Extensions of world files (GDAL looks for a file with the same name as the image). Lowercase */
export const WORLD_FILE_EXTENSIONS = ["wld", "tfw", "tifw", "jgw", "jpgw", "jpw", "pgw", "pngw", "gfw", "gifw"]

/** Image extensions that can be imported with a world file */
export const WORLD_FILE_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "tif", "tiff"]

/** The six values of a world file (A: x pixel size, D and B: rotation, E: y pixel size (usually negative), C and F: center of the upper-left pixel) */
export interface WorldFile {
    a: number
    d: number
    b: number
    e: number
    c: number
    f: number
}

/** Reads a world file (6 numeric lines; null if it cannot be read) */
export const ParseWorldFile = (text: string): WorldFile | null => {
    const values = text.split(/\r?\n/).map(l => l.trim()).filter(l => l !== "").slice(0, 6).map(Number)
    if (values.length < 6 || values.some(v => !Number.isFinite(v))) { return null }
    const [a, d, b, e, c, f] = values
    if (a === 0 || e === 0) { return null }
    return { a, d, b, e, c, f }
}

/** Four corners of the image (outer corners of the pixels) in the source coordinate system (upper left, upper right, lower right, lower left) */
export const WorldFileCorners = (w: WorldFile, width: number, height: number): [number, number][] => {
    const at = (col: number, row: number): [number, number] => [
        w.a * col + w.b * row + w.c - (w.a + w.b) / 2,
        w.d * col + w.e * row + w.f - (w.d + w.e) / 2,
    ]
    return [at(0, 0), at(width, 0), at(width, height), at(0, height)]
}

// ------------------------------------------------------------------ Laying out grid meshes into one sheet (rasters of region pack readers)
// Like the DEM of Basic Map Information (Kiban Chizu Joho), files that split a lon/lat rectangle into meshes are laid out as one grid and made into one COG.
// The server (grid_raster.ts of the API) and the web UI preview lay them out the same way.

/** Cases that cannot be laid out (pixel sizes or datums are mixed). The API turns this into unsupported_raster */
export class RasterGridError extends Error {}

/** A grid of several meshes laid out as one sheet (the origin is the upper left; dx / dy is one pixel in degrees) */
export interface MeshGrid {
    west: number
    north: number
    dx: number
    dy: number
    cols: number
    rows: number
    srid: number | null
}

/**
 * Grid that lays meshes (of the same kind) out as one sheet. Meshes with different pixel sizes or mixed datums are rejected.
 * The extent is the bounding box of the meshes (where there is no mesh, there is no value).
 */
export const MeshGridOf = (meshes: ReaderGridHeader[]): MeshGrid => {
    if (meshes.length === 0) { throw new RasterGridError("no DEM") }
    const dx = (meshes[0].east - meshes[0].west) / meshes[0].cols
    const dy = (meshes[0].north - meshes[0].south) / meshes[0].rows
    const near = (a: number, b: number) => Math.abs(a - b) <= Math.abs(b) * 1e-6
    for (const m of meshes) {
        if (!near((m.east - m.west) / m.cols, dx) || !near((m.north - m.south) / m.rows, dy)) { throw new RasterGridError("mixed resolution") }
        if (m.srid !== meshes[0].srid) { throw new RasterGridError("mixed datum") }
    }
    const west = Math.min(...meshes.map(m => m.west))
    const north = Math.max(...meshes.map(m => m.north))
    const east = Math.max(...meshes.map(m => m.east))
    const south = Math.min(...meshes.map(m => m.south))
    return { west, north, dx, dy, cols: Math.round((east - west) / dx), rows: Math.round((north - south) / dy), srid: meshes[0].srid }
}

/** Position (column, row) of the upper-left of a mesh within the grid */
export const MeshGridOffset = (grid: MeshGrid, mesh: ReaderGridHeader) => ({
    col: Math.round((mesh.west - grid.west) / grid.dx),
    row: Math.round((grid.north - mesh.north) / grid.dy),
})
