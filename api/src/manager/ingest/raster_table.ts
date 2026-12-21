import { createReadStream, createWriteStream } from "node:fs"
import path from "node:path"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import _ from "ansuko"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { IsIntegerRasterType, RasterTableGrid, ResolveRasterTableMethod } from "kazamap-shared/ingest/raster"
import type { WorldMeshLevel } from "kazamap-shared/plugin/global/world_mesh"
import {
    IMPORT_PLAN_VERSION, ImportColumnType, ImportPlanInput, ImportRasterPlan, ImportRasterTable, ImportRasterTableMethod, ImportSplitMeta, ImportTablePlan, ParseImportPlan,
} from "kazamap-shared/types/import"
import { ExtractBand, GdalInfo, MeshWarpResampling, Polygonize, WarpToMeshGrid, WriteXyz } from "@src/manager/raster/gdal"
import { IngestError } from "./error"

// Turns a raster into table data. GDAL converts the raster to a vector or tabular file, which is then imported through a rebuilt
// table import Plan (reading, types, writing, tables_info and re-imports are the same as for table imports).
//
//   polygonize:        extract the band to a GeoTIFF -> gdal_polygonize.py turns areas of equal value into polygons (FlatGeobuf)
//                      -> the Plan's split divides them by world grid square (and by vertex count)
//   mean / sum / mode: extract the band to a GeoTIFF -> gdalwarp rebuilds it on a 4326 grid aligned to grid square edges
//                      (1 cell = 1 grid square) -> cells to CSV (center lon / lat and value) -> the transform looks up the grid code
//                      from each center point and drops NaN (NoData) and grid squares outside the source footprint
//                      -> the geometry is the grid. The grid is widened by one grid square on each side (RasterTableGrid)
//
// SECURITY (SQL, file input): only ExtractBand opens the user's file (input drivers limited with -if in gdal.ts). The rebuilt Plan is
// built only here, and the only value from the Plan in the transform SQL is a validated integer (level). Even so, the rebuilt Plan
// goes through the same validation as any Plan (ParseImportPlan). When changing: do not put other Plan values into the SQL text.

type Method = Exclude<ImportRasterTableMethod, "auto">

/** Files created in the import's temp directory. The names also go into the Plan's source.filename as format hints */
const BAND_FILE = "raster_band.tif"
const POLYGONS_FILE = "raster_polygons.fgb"
const GRID_FILE = "raster_mesh.tif"
const VALUES_FILE = "raster_mesh_values.csv"

/** Aggregation method -> gdalwarp -r */
const WARP_RESAMPLING: Record<Exclude<Method, "polygonize">, MeshWarpResampling> = { mean: "average", sum: "sum", mode: "mode" }

/** Value column type: integer for polygonize / mode of integer bands (bigint when it does not fit 32 bits), otherwise double precision */
const valueTypeOf = (method: Method, bandType: string): ImportColumnType => {
    if (!["polygonize", "mode"].includes(method) || !IsIntegerRasterType(bandType)) { return "double precision" }
    return ["UInt32", "Int64", "UInt64"].includes(bandType) ? "bigint" : "integer"
}

/**
 * Condition (the transform's WHERE) keeping only grid squares that overlap the inside of the convex hull of the source footprint
 * (points in 4326). Also called from the golden import tests. With the grid widened by one grid square, gdalwarp fills outer grid
 * squares with edge cell values when a source edge lies exactly on a grid square boundary (GDAL 3.6), so those are dropped.
 * Grid squares that only touch an edge are dropped too. Returns null (no condition) with fewer than 3 points.
 * SECURITY (SQL): the points are embedded in the SQL. They are numbers parsed from gdaltransform output, and only finite ones are kept.
 * When changing: keep that filter, or anything could reach the SQL text.
 * When the bounds cross the antimeridian (two boxes), the points and the compared grid squares are shifted to 0..360 longitude
 * (+360 for negative longitudes) so the hull does not become a band around the world. Only grid squares at the west end are shifted,
 * and they never overlap those at the east end.
 */
export const RasterFootprintSql = (points: [number, number][], bounds: LonLatBoxes = []) => {
    const crosses = bounds.length === 2
    const finite = points.filter(p => p.every(Number.isFinite)).map(([x, y]): [number, number] => [crosses && x < 0 ? x + 360 : x, y])
    if (finite.length < 3) { return null }
    const wkt = `MULTIPOINT(${finite.map(([x, y]) => `(${x} ${y})`).join(",")})`
    const cell = crosses
        ? "(CASE WHEN ST_XMin(kz_global_wm_polygon(wm_code)) < 0 THEN ST_Translate(kz_global_wm_polygon(wm_code), 360, 0) ELSE kz_global_wm_polygon(wm_code) END)"
        : "kz_global_wm_polygon(wm_code)"
    return {
        cte: `kz_footprint AS (SELECT ST_ConvexHull(ST_GeomFromText('${wkt}')) AS g)`,
        where: `ST_Intersects(kz_footprint.g, ${cell}) AND NOT ST_Touches(kz_footprint.g, ${cell})`,
    }
}

/** Appends src to dest without its first (header) line. For the second grid of WriteXyz; the header is the same X,Y,Z */
const appendWithoutHeader = async (src: string, dest: string, signal: AbortSignal): Promise<void> => {
    let header = true
    const dropHeader = new Transform({
        transform(chunk: Buffer, _enc, done) {
            if (!header) { return done(null, chunk) }
            const nl = chunk.indexOf(0x0a)
            if (nl < 0) { return done() }
            header = false
            done(null, chunk.subarray(nl + 1))
        },
    })
    await pipeline(createReadStream(src), dropHeader, createWriteStream(dest, { flags: "a" }), { signal })
}

/** Rebuilds a table import Plan and validates it (invalid_plan when it does not pass) */
const tablePlanOf = (table: ImportRasterTable, method: Method, valueType: ImportColumnType, footprint: [number, number][] = [], bounds: LonLatBoxes = []): ImportTablePlan => {
    const fp = RasterFootprintSql(footprint, bounds)
    const cells = `SELECT kz_global_wm_code_at(CAST("X" AS DOUBLE), CAST("Y" AS DOUBLE), ${Math.trunc(table.level)}) AS wm_code, CAST("Z" AS DOUBLE) AS wm_value
                    FROM source WHERE NOT isnan(CAST("Z" AS DOUBLE))`
    const input: ImportPlanInput = method === "polygonize"
        ? {
            version: IMPORT_PLAN_VERSION, kind: "table", format: "flatgeobuf",
            source: { type: "upload", filename: POLYGONS_FILE },
            columns: [{ source: "value", name: table.value_column, type: valueType }],
            geometry: { type: "native" },
            target: table.target,
            split: { level: table.level, max_vertices: table.max_vertices, code_column: table.code_column, part_column: table.part_column },
        }
        : {
            version: IMPORT_PLAN_VERSION, kind: "table", format: "csv",
            source: { type: "upload", filename: VALUES_FILE },
            header_rows: 1,
            // Cell centers are half a cell away from grid square edges, so the point -> code lookup does not depend on rounding direction. NoData is NaN
            transform: {
                sql: fp
                    ? `WITH kz_cells AS (${cells}), ${fp.cte}
                    SELECT wm_code, wm_value FROM kz_cells, kz_footprint WHERE ${fp.where}`
                    : cells,
            },
            columns: [
                { source: "wm_code", name: table.code_column, type: "text" },
                { source: "wm_value", name: table.value_column, type: valueType },
            ],
            geometry: { type: "grid", source: "wm_code", grid: "global.world_mesh" },
            target: table.target,
        }
    const parsed = ParseImportPlan(input)
    if (!parsed.ok || parsed.plan.kind !== "table") {
        throw new IngestError("invalid_plan", parsed.ok ? "not a table plan" : parsed.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "))
    }
    return parsed.plan
}

/**
 * Plan for the import target check (CheckImportTarget of POST /imports). Only target is read, so any aggregation method will do
 */
export const RasterTargetPlan = (plan: ImportRasterPlan): ImportTablePlan | null =>
    plan.table ? tablePlanOf(plan.table, "mean", "double precision") : null

export interface RasterTableSource {
    /** The rebuilt table import Plan */
    plan: ImportTablePlan
    /** The file read with that Plan */
    file: string
    /** properties.split of tables_info */
    splitMeta: ImportSplitMeta
    /** Aggregation method (auto resolved) */
    method: Method
    /** Estimated row count for mean / sum / mode: the cell count of the grid. NoData grid squares become no rows, so the actual count is lower. null for polygonize */
    estimatedRows: number | null
}

/**
 * Builds the file and Plan for a table import from a raster (the result of PrepareRasterSource and gdalinfo).
 * srid is the Plan's srid or the one found while preprocessing (the file's CRS when null). bounds is the source extent in 4326
 * (SourceBounds in raster.ts). footprint is the source footprint as 4326 points (SourceFootprint)
 */
export const PrepareRasterTable = async (
    plan: ImportRasterPlan, input: { path: string, drivers: string[] }, info: GdalInfo, srid: number | null,
    bounds: LonLatBoxes, footprint: [number, number][], workDir: string, signal: AbortSignal,
): Promise<RasterTableSource> => {
    const table = plan.table
    if (!table) { throw new IngestError("invalid_plan", "no table") }
    const b = info.bands[table.band - 1]
    if (!b) { throw new IngestError("invalid_plan", `band ${table.band} is not in the raster (${info.bands.length} bands)`) }
    const method = ResolveRasterTableMethod(table.method, { type: b.type, palette: !!b.colorTable })
    // gdal_polygonize.py writes integer values (fractions are truncated)
    if (method === "polygonize" && !IsIntegerRasterType(b.type)) {
        throw new IngestError("unsupported_raster", `polygonize needs an integer band (band ${table.band} is ${b.type})`)
    }
    const valueType = valueTypeOf(method, b.type)
    const band = path.join(workDir, BAND_FILE)
    await ExtractBand(input.path, band, { drivers: input.drivers, srid, band: table.band }, workDir, signal)
    const meta = { grid: "global.world_mesh", level: table.level, code_column: table.code_column, raster: { method, band: table.band } } as const

    if (method === "polygonize") {
        const file = path.join(workDir, POLYGONS_FILE)
        await Polygonize(band, file, workDir, signal)
        return {
            plan: tablePlanOf(table, method, valueType), file, method, estimatedRows: null,
            splitMeta: { ...meta, max_vertices: table.max_vertices, part_column: table.part_column },
        }
    }
    // An extent crossing the antimeridian is rebuilt as one grid per box (east end, west end) and the cell CSVs are joined into one (headers dropped from the second on)
    const grids = RasterTableGrid(bounds, table.level as WorldMeshLevel)
    if (!grids) { throw new IngestError("unsupported_raster", "the extent cannot be aligned to the world mesh") }
    const file = path.join(workDir, VALUES_FILE)
    for (const [i, grid] of grids.entries()) {
        const warped = path.join(workDir, i === 0 ? GRID_FILE : `${i}-${GRID_FILE}`)
        await WarpToMeshGrid(band, warped, grid, WARP_RESAMPLING[method], workDir, signal)
        if (i === 0) {
            await WriteXyz(warped, file, workDir, signal)
            continue
        }
        const part = path.join(workDir, `${i}-${VALUES_FILE}`)
        await WriteXyz(warped, part, workDir, signal)
        await appendWithoutHeader(part, file, signal)
    }
    return {
        plan: tablePlanOf(table, method, valueType, footprint, bounds), file, method, estimatedRows: _.sumBy(grids, g => g.cols * g.rows),
        splitMeta: { ...meta, max_vertices: null, part_column: null },
    }
}
