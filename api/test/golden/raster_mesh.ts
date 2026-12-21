// Golden test for turning rasters into data (raster -> table import).
//
// - Plan validation (table kind "raster", cog) and shared rules (grid aligned to the mesh, how auto collects)
// - POST /imports -> GDAL extracts bands -> mean / sum / mode write pixels of the mesh-aligned grid as rows; polygonize splits polygons by world grid square
//   -> written to PG as a table import (including properties.split in tables_info). COG plus table, or table only
// - Expected row count (cols x rows of WorldMeshRasterGrid) vs actual rows: meshes with only NoData produce no row
// - Failures (polygonize of a non-integer band, missing band, destination check) and re-import (replace)
//
// Needs GDAL (gdal_translate / gdalwarp / gdal_polygonize.py), so run it inside the api container (GDAL 3.6):
//   docker exec -e GOLDEN_SUPERUSER_URL=postgres://kazamap:kazamap_init@db:5432/kazamap_golden \
//     -e GOLDEN_REDIS_URL=redis://redis-app:6379/15 kazamap-dev-api-1 npx tsx test/golden/raster_mesh.ts
// Fixtures are built from formulas inside the test (no binaries committed, same as rasters.ts). They have the same shapes as the
// rasters used for manual checks (4-value classification, UTM continuous values with NoData holes).

import "ansuko/plugins/prototype"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "raster_mesh.golden.json")

setupConfig({ import: { max_upload_bytes: 4 * 1024 * 1024, concurrency: 1 }, cog_endpoint: "/cogs" })
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-ingest-"))
process.env.RASTER_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-raster-"))

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { ParseImportPlan } = await import("kazamap-shared/types/import")
const { StartIngest } = await import("@src/worker/ingest")
const { GetIngestQueue, CloseIngestQueue } = await import("@src/manager/ingest/queue")
const { SourceBounds } = await import("@src/manager/ingest/raster")
const { ReadGdalInfo } = await import("@src/manager/raster/gdal")
const { RasterTableGrid, ResolveRasterTableMethod } = await import("kazamap-shared/ingest/raster")
const { WorldMeshBounds, WorldMeshCode, WorldMeshRasterGrid } = await import("kazamap-shared/plugin/global/world_mesh")

const WRITER = "golden_writer"
const READER = "golden_reader"
const SCHEMA = "golden_rm"

type User = { uid: string, role: string, pgRole: string | null }
const WRITER_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: WRITER }
const READER_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: READER }

// ------------------------------------------------------------------ fixtures (EHdr written from formulas, converted to GeoTIFF by GDAL)

const FIX = mkdtempSync(path.join(tmpdir(), "kazamap-golden-raster-mesh-fix-"))
const fix = (name: string) => path.join(FIX, name)

/** Writes values (row-major) as a GeoTIFF. ullr is the upper-left and lower-right corners. */
const makeTiff = (name: string, cols: number, rows: number, values: number[], o: { type: "Byte" | "Float32", srs: string, ullr: number[], nodata: number }) => {
    const bytes = o.type === "Byte" ? Buffer.from(Uint8Array.from(values)) : Buffer.from(Float32Array.from(values).buffer)
    writeFileSync(fix(`${name}.bil`), bytes)
    writeFileSync(fix(`${name}.hdr`), [
        "BYTEORDER I", "LAYOUT BIL", `NROWS ${rows}`, `NCOLS ${cols}`, "NBANDS 1",
        `NBITS ${o.type === "Byte" ? 8 : 32}`, ...(o.type === "Float32" ? ["PIXELTYPE FLOAT"] : []), "",
    ].join("\n"))
    execFileSync("gdal_translate", ["-q", "-of", "GTiff", "-a_srs", o.srs, "-a_ullr", ...o.ullr.map(String), "-a_nodata", String(o.nodata),
        fix(`${name}.bil`), fix(`${name}.tif`)], { stdio: ["ignore", "ignore", "pipe"] })
}

// A. Continuous 4326 values aligned exactly with 3rd-order meshes: pixels are 15 s x 10 s (1 mesh = 3 x 3 pixels), 12 x 9 meshes. Value is row * 36 + col.
//    Mesh (2, 1) (2 east, 1 from north) is NoData in all 9 pixels; mesh (5, 4) is NoData only in its top-left pixel
const A_COLS = 36
const A_ROWS = 27
const A_WEST = 139.75
const A_NORTH = 35.70
const A_DX = 15 / 3600
const A_DY = 10 / 3600
const aNodata = (r: number, c: number) => (Math.floor(c / 3) === 2 && Math.floor(r / 3) === 1) || (r === 12 && c === 15)
const aValue = (r: number, c: number) => r * A_COLS + c
makeTiff("aligned", A_COLS, A_ROWS, Array.from({ length: A_COLS * A_ROWS }, (_v, k) => {
    const r = Math.floor(k / A_COLS)
    const c = k % A_COLS
    return aNodata(r, c) ? -9999 : aValue(r, c)
}), { type: "Float32", srs: "EPSG:4326", ullr: [A_WEST, A_NORTH, A_WEST + A_COLS * A_DX, A_NORTH - A_ROWS * A_DY], nodata: -9999 })

// E. Continuous values crossing the antimeridian (Float32, EPSG:3832 PDC Mercator (central meridian 150 deg), 120 x 60). Longitude 179.5 to 180.5 (179.5 W), latitude 51 to 51.5, value 7 everywhere
{
    const R = 6378137
    const mx = (lon: number) => R * (lon - 150) * Math.PI / 180
    const my = (lat: number) => R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))
    makeTiff("crossing_3832", 120, 60, Array.from({ length: 120 * 60 }, () => 7),
        { type: "Float32", srs: "EPSG:3832", ullr: [mx(179.5), my(51.5), mx(180.5), my(51)], nodata: -9999 })
}

/** Expected answers per mesh of A (mean, sum; no mesh is NoData only). */
const aExpected = () => {
    const out: Record<string, { mean: number, sum: number }> = {}
    for (let bj = 0; bj < A_ROWS / 3; bj++) {
        for (let bi = 0; bi < A_COLS / 3; bi++) {
            const vs: number[] = []
            for (let r = bj * 3; r < bj * 3 + 3; r++) {
                for (let c = bi * 3; c < bi * 3 + 3; c++) { if (!aNodata(r, c)) { vs.push(aValue(r, c)) } }
            }
            if (vs.length === 0) { continue }
            const code = WorldMeshCode(A_WEST + (bi * 3 + 1.5) * A_DX, A_NORTH - (bj * 3 + 1.5) * A_DY, 3)!
            const sum = vs.reduce((a, b) => a + b, 0)
            out[code] = { mean: sum / vs.length, sum }
        }
    }
    return out
}

// B. Classification (Byte, 4326, 2 arcsec, 200 x 200). Values combine bands 1-4; the top-left 5 x 5 pixels are NoData (0)
const B_N = 200
const B_PX = 2 / 3600
const bValue = (r: number, c: number) => r < 5 && c < 5 ? 0 : 1 + ((Math.floor(c / 37) + Math.floor(r / 23) * 3) % 4)
makeTiff("class", B_N, B_N, Array.from({ length: B_N * B_N }, (_v, k) => bValue(Math.floor(k / B_N), k % B_N)),
    { type: "Byte", srs: "EPSG:4326", ullr: [139.70, 35.70, 139.70 + B_N * B_PX, 35.70 - B_N * B_PX], nodata: 0 })

// C. Continuous (Float32, EPSG:32654, 30 m, 300 x 300). Value is 100 + 0.5 col + 0.25 row; NoData hole of 20 x 20 pixels (600 m)
const C_N = 300
const cHole = (r: number, c: number) => r >= 100 && r < 120 && c >= 150 && c < 170
makeTiff("cont_utm", C_N, C_N, Array.from({ length: C_N * C_N }, (_v, k) => {
    const r = Math.floor(k / C_N)
    const c = k % C_N
    return cHole(r, c) ? -9999 : 100 + 0.5 * c + 0.25 * r
}), { type: "Float32", srs: "EPSG:32654", ullr: [380000, 3950000, 389000, 3941000], nodata: -9999 })

// D. RGBA with alpha (Byte, 4326, 4 x 3 third-order meshes, 1 mesh = 3 x 3 pixels). Every band is 5; the west half (2 meshes) has alpha 0
{
    const cols = 12
    const rows = 9
    const px = Array.from({ length: rows * cols }, (_v, k) => k % cols)
    writeFileSync(fix("rgba.bil"), Buffer.from([...[0, 1, 2].flatMap(() => px.map(() => 5)), ...px.map(c => c < 6 ? 0 : 255)]))
    writeFileSync(fix("rgba.hdr"), ["BYTEORDER I", "LAYOUT BSQ", `NROWS ${rows}`, `NCOLS ${cols}`, "NBANDS 4", "NBITS 8", ""].join("\n"))
    execFileSync("gdal_translate", ["-q", "-of", "GTiff", "-colorinterp", "red,green,blue,alpha", "-a_srs", "EPSG:4326",
        "-a_ullr", String(A_WEST), String(A_NORTH), String(A_WEST + cols * A_DX), String(A_NORTH - rows * A_DY), fix("rgba.bil"), fix("rgba.tif")], { stdio: ["ignore", "ignore", "pipe"] })
}

const read = (name: string) => readFileSync(fix(name))

// ------------------------------------------------------------------ calls

type Part = { name: string, value?: string, filename?: string, content?: Buffer }

const multipart = (parts: Part[]) => {
    const boundary = "----kazamapgolden" + Math.random().toString(16).slice(2)
    const chunks: Buffer[] = []
    for (const p of parts) {
        const disposition = p.filename !== undefined
            ? `form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: application/octet-stream`
            : `form-data; name="${p.name}"`
        chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n\r\n`), p.content ?? Buffer.from(p.value ?? ""), Buffer.from("\r\n"))
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`))
    return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` }
}

const call = async (method: string, user: User, routePath: string[] = [], event: Record<string, unknown> = {}) => {
    const def = Services.imports[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data: {}, queryString: {} }, { headers: {}, ...event, userInfo: { user } })
    return { status: res.statusCode ?? 200, body: res.body as any }
}

const rasterPlan = (filename: string, table: Record<string, unknown> | null, patch: Record<string, unknown> = {}) => ({
    version: 1,
    kind: "raster",
    format: "geotiff",
    source: { type: "upload", filename },
    // name is not needed when no COG is built
    ...(patch.cog === false ? {} : { name: filename }),
    ...(table ? { table: { ...table, target: { schema: SCHEMA, ...(table.target as object) } } } : {}),
    ...patch,
})

const post = (user: User, plan: unknown, filename: string) => {
    const { body, contentType } = multipart([
        { name: "plan", value: JSON.stringify(plan) },
        { name: "file", filename, content: read(filename) },
    ])
    const stream = Readable.from([body])
    return call("post_index", user, [], {
        headers: { "content-type": contentType, "content-length": String(body.length) },
        pipe: stream.pipe.bind(stream),
        unpipe: stream.unpipe.bind(stream),
        resume: stream.resume.bind(stream),
    })
}

const settle = async (uid: string) => {
    for (let i = 0; i < 1200; i++) {
        const r = (await call("get_index", WRITER_USER, [uid])).body.rows[0]
        if (["succeeded", "failed", "canceled"].includes(r.status)) { return r }
        await new Promise(res => setTimeout(res, 50))
    }
    throw new Error(`import did not finish: ${uid}`)
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const round = (n: number, d = 6) => Math.round(n * 10 ** d) / 10 ** d

/** Imports; returns a summary of the table contents on success, the reason on failure. */
const ingest = async (plan: Record<string, any>, filename: string, user: User = WRITER_USER, fullPlan = false) => {
    const res = await post(user, plan, filename)
    if (res.status !== 202) { return { status: res.status, reason: res.body?.reason ?? null } }
    const done = await settle(res.body.rows[0].import_id)
    if (done.status !== "succeeded") {
        return { status: done.status, reason: done.error?.reason ?? null, ...(done.error?.message ? { message: done.error.message } : {}) }
    }
    const t = (plan.table as any).target.table as string
    const info = (await admin.query(`
        SELECT properties::jsonb -> 'split' AS split FROM (
            SELECT DISTINCT ON (uid) * FROM ${SYSTEM_SCHEMA}.tables_info WHERE table_schema = $1 AND table_name = $2 ORDER BY uid, created_at DESC, id DESC
        ) t WHERE deleted_at IS NULL`, [SCHEMA, t])).rows
    const columns = (await admin.query(`
        SELECT column_name, data_type, udt_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`, [SCHEMA, t])).rows
    return {
        status: done.status,
        target: { schema: done.target_schema, table: done.target_table },
        row_count: done.row_count,
        has_table: !!done.table_uid,
        has_raster: !!done.raster_uid,
        summary: done.summary && {
            columns: done.summary.columns, geometry: done.summary.geometry, null_geometry_rows: done.summary.null_geometry_rows,
            // The rebuilt Plan only checks format, geometry, split and transform presence (the whole Plan is covered by mean in 03); expected vs actual rows are checked too
            raster_table: done.summary.raster_table && {
                method: done.summary.raster_table.method, estimated_rows: done.summary.raster_table.estimated_rows, rows: done.summary.raster_table.rows,
                plan: fullPlan ? done.summary.raster_table.plan : { format: done.summary.raster_table.plan.format, geometry: done.summary.raster_table.plan.geometry, split: done.summary.raster_table.plan.split ?? null, transform: !!done.summary.raster_table.plan.transform },
            },
        },
        table_columns: columns.map(c => `${c.column_name} ${c.data_type === "USER-DEFINED" ? c.udt_name : c.data_type}`),
        "properties.split": info.map(r => r.split),
    }
}

/** Table rows (code, value, geometry extent). */
const rowsOf = async (table: string, code = "world_mesh", value = "value") =>
    (await admin.query(`
        SELECT ${code} AS code, ${value}::float8 AS value, ST_XMin(geom) AS x0, ST_YMin(geom) AS y0, ST_XMax(geom) AS x1, ST_YMax(geom) AS y1,
               ST_Area(geom) AS area, ST_SRID(geom) AS srid, GeometryType(geom) AS type
        FROM ${SCHEMA}.${table}`)).rows as { code: string, value: number, x0: number, y0: number, x1: number, y1: number, area: number, srid: number, type: string }[]

/** Whether the geometry is exactly the mesh extent (mean / sum / mode) or inside it (polygonize). */
const shapeCheck = (rows: Awaited<ReturnType<typeof rowsOf>>, exact: boolean) => {
    let bad = 0
    for (const r of rows) {
        const b = WorldMeshBounds(r.code)
        const eps = 1e-9
        if (!b) { bad++; continue }
        const inside = r.x0 >= b.minX - eps && r.y0 >= b.minY - eps && r.x1 <= b.maxX + eps && r.y1 <= b.maxY + eps
        const same = Math.abs(r.x0 - b.minX) < eps && Math.abs(r.y0 - b.minY) < eps && Math.abs(r.x1 - b.maxX) < eps && Math.abs(r.y1 - b.maxY) < eps
        if (exact ? !same : !inside) { bad++ }
    }
    return bad
}

/** Expected row count (source extent converted to 4326, fed to WorldMeshRasterGrid). */
const estimateOf = async (filename: string, level: 1 | 2 | 3 | 4 | 5 | 6) => {
    const signal = new AbortController().signal
    const info = await ReadGdalInfo(fix(filename), ["GTiff"], FIX, signal)
    const bounds = await SourceBounds(info, info.coordinateSystem!.wkt!, FIX, signal)
    return RasterTableGrid(bounds, level)!.reduce((n, g) => n + g.cols * g.rows, 0)
}

try {
    await admin.query(resetSql([WRITER, READER, "golden_owner"]))
    await admin.query(`
        DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
        CREATE SCHEMA ${SCHEMA} AUTHORIZATION golden_owner;
        GRANT USAGE, CREATE ON SCHEMA ${SCHEMA} TO ${WRITER};
        GRANT USAGE ON SCHEMA ${SCHEMA} TO ${READER};
        GRANT ${WRITER}, ${READER} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
        CREATE TABLE ${SCHEMA}.exists_t (id int);
        TRUNCATE ${SYSTEM_SCHEMA}.imports; TRUNCATE ${SYSTEM_SCHEMA}.rasters;`)
    await GetIngestQueue().obliterate({ force: true })
    await StartIngest()

    // ---- 1. Plan ----
    const validate = (p: unknown) => {
        const r = ParseImportPlan(p)
        return r.ok ? { ok: true, plan: r.plan } : { ok: false, issues: r.issues.map(i => ({ path: i.path, reason: i.reason ?? i.code })) }
    }
    result["01 Plan"] = {
        "table (defaults: auto, band 1, columns world_mesh / value / src_no, 256 vertices, COG also created)": validate(rasterPlan("a.tif", { level: 3, target: { table: "t" } })),
        "table only (cog: false), polygonize": validate(rasterPlan("a.tif", { level: 2, method: "polygonize", max_vertices: 64, target: { table: "t" } }, { cog: false })),
        "rejected: cog: false without a table": validate(rasterPlan("a.tif", null, { cog: false })),
        "rejected: level 7": validate(rasterPlan("a.tif", { level: 7, target: { table: "t" } })),
        "rejected: unknown aggregation method": validate(rasterPlan("a.tif", { level: 3, method: "median", target: { table: "t" } })),
        "rejected: the value column is geom (overlaps the geometry column)": validate(rasterPlan("a.tif", { level: 3, value_column: "geom", target: { table: "t" } })),
        "rejected: the code column starts with kz_": validate(rasterPlan("a.tif", { level: 3, code_column: "kz_mesh", target: { table: "t" } })),
        "rejected: with polygonize, the number column overlaps the value column": validate(rasterPlan("a.tif", { level: 3, method: "polygonize", part_column: "value", target: { table: "t" } })),
        "with mean, the number column is not checked (not used)": validate(rasterPlan("a.tif", { level: 3, method: "mean", part_column: "value", target: { table: "t" } })).ok,
        "rejected: a schema name that cannot be created": validate(rasterPlan("a.tif", { level: 3, target: { schema: "pg_x", table: "t", create_schema: true } })),
        "with cog: false, name is not needed": validate(rasterPlan("a.tif", { level: 3, target: { table: "t" } }, { cog: false })).ok,
        "rejected: a COG is created but there is no name": validate({ ...rasterPlan("a.tif", { level: 3, target: { table: "t" } }), name: undefined }),
    }

    // ---- 2. shared rules ----
    result["02 rules"] = {
        "grid aligned to the mesh": {
            "A (aligns exactly to level 3)": WorldMeshRasterGrid([A_WEST, A_NORTH - A_ROWS * A_DY, A_WEST + A_COLS * A_DX, A_NORTH], 3),
            "rounded outward (level 3)": WorldMeshRasterGrid([139.701, 35.601, 139.709, 35.609], 3),
            "crossing the equator and the prime meridian (level 1)": WorldMeshRasterGrid([-0.5, -0.5, 0.5, 0.5], 1),
            "around 100 degrees in the south-west (level 2)": WorldMeshRasterGrid([-100.2, -33.4, -99.9, -33.3], 2),
            "stopped at the edge of the world (level 1)": WorldMeshRasterGrid([179.5, 89.5, 181, 91], 1),
            "width 0 gives null": WorldMeshRasterGrid([139.7, 35.6, 139.7, 35.7], 3),
            "level 7 gives null": WorldMeshRasterGrid([139.7, 35.6, 139.8, 35.7], 7 as 6),
            "expanded by one mesh outward (RasterTableGrid; A is 14 x 11)": RasterTableGrid([[A_WEST, A_NORTH - A_ROWS * A_DY, A_WEST + A_COLS * A_DX, A_NORTH]], 3),
            "stopped at the edge of the world even when expanded": RasterTableGrid([[179.5, 89.5, 180, 90]], 1),
            "a range crossing the antimeridian is handled per box (stops at +-180 even when expanded)": RasterTableGrid([[179.5, 51, 180, 52], [-180, 51, -179.5, 52]], 1),
        },
        "aggregation with auto": {
            "Byte (classification)": ResolveRasterTableMethod("auto", { type: "Byte", palette: false }),
            "Int16": ResolveRasterTableMethod("auto", { type: "Int16", palette: false }),
            "palette": ResolveRasterTableMethod("auto", { type: "Byte", palette: true }),
            "Float32": ResolveRasterTableMethod("auto", { type: "Float32", palette: false }),
            "a specified value is used as is": ResolveRasterTableMethod("sum", { type: "Byte", palette: false }),
        },
    }

    // ---- 3. mean / sum: raster exactly aligned to the mesh (A). Values equal the mean / sum of the mesh's pixels; NoData-only meshes produce no row ----
    const expected = aExpected()
    const valueCheck = (rows: Awaited<ReturnType<typeof rowsOf>>, key: "mean" | "sum") => ({
        "codes without an expected answer": rows.filter(r => !expected[r.code]).length,
        "rows with different values": rows.filter(r => expected[r.code] && Math.abs(r.value - expected[r.code][key]) > 1e-6).length,
        "codes in the expected answer but not in the rows": Object.keys(expected).filter(c => !rows.some(r => r.code === c)).length,
    })
    {
        const mean = await ingest(rasterPlan("aligned.tif", { level: 3, target: { table: "a_mean" } }, { cog: false }), "aligned.tif", WRITER_USER, true)
        const rows = await rowsOf("a_mean")
        const partial = WorldMeshCode(A_WEST + 16.5 * A_DX, A_NORTH - 13.5 * A_DY, 3)!
        result["03 mean and sum (aligned raster)"] = {
            "mean (auto; mean because it is Float32)": mean,
            "mean rows": {
                "row count": rows.length,
                "estimate (expanded by one mesh, 14 x 11)": await estimateOf("aligned.tif", 3),
                "duplicate codes": rows.length - new Set(rows.map(r => r.code)).size,
                "rows whose shape differs from the mesh": shapeCheck(rows, true),
                "SRID and type": [...new Set(rows.map(r => `${r.srid} ${r.type}`))],
                ...valueCheck(rows, "mean"),
                "mesh with one NoData pixel (mean of 8 pixels)": { code: partial, value: rows.find(r => r.code === partial)?.value, expected: expected[partial]?.mean },
            },
        }
        const sum = await ingest(rasterPlan("aligned.tif", { level: 3, method: "sum", value_column: "total", code_column: "mesh", target: { table: "a_sum" } }, { cog: false }), "aligned.tif")
        const sumRows = await rowsOf("a_sum", "mesh", "total")
        Object.assign(result["03 mean and sum (aligned raster)"] as object, {
            "sum (renaming the columns)": sum,
            "sum rows": { "row count": sumRows.length, ...valueCheck(sumRows, "sum") },
        })
    }

    // ---- 4. classification (B): polygonize and mode. Builds both COG and table ----
    {
        const poly = await ingest(rasterPlan("class.tif", { level: 2, method: "polygonize", max_vertices: 32, target: { table: "b_poly" } }), "class.tif")
        const rows = await rowsOf("b_poly")
        const byValue = (await admin.query(`
            SELECT value, count(*)::int AS n, count(DISTINCT src_no)::int AS polygons, sum(ST_Area(geom)) AS area, max(ST_NPoints(geom))::int AS max_points
            FROM ${SCHEMA}.b_poly GROUP BY value ORDER BY value`)).rows
        const pixelArea = B_PX * B_PX
        // ST_Union per source polygon (src_no) restores a single area (it was only cut at mesh borders)
        const rejoined = (await admin.query(`
            SELECT count(*)::int AS n, count(*) FILTER (WHERE GeometryType(g) <> 'POLYGON')::int AS not_polygon
            FROM (SELECT ST_Union(geom) AS g FROM ${SCHEMA}.b_poly GROUP BY src_no) u`)).rows[0]
        result["04 classification (polygonize and mode)"] = {
            "polygonize (level 2, 32 vertices; COG too)": poly,
            "polygonize rows": {
                "meshes": [...new Set(rows.map(r => r.code))].sort(),
                "rows that stick out of the mesh": shapeCheck(rows, false),
                "per value (area is the number of pixels)": byValue.map(r => ({ value: r.value, rows: r.n, polygons: r.polygons, pixels: round(r.area / pixelArea, 3), max_points: r.max_points })),
                "number of pixels excluding NoData": B_N * B_N - 25,
                "total area (number of pixels)": round(rows.reduce((a, r) => a + r.area, 0) / pixelArea, 3),
                "shapes merged per src_no": rejoined,
            },
        }
        const mode = await ingest(rasterPlan("class.tif", { level: 3, target: { table: "b_mode" } }, { cog: false }), "class.tif")
        const modeRows = await rowsOf("b_mode")
        Object.assign(result["04 classification (polygonize and mode)"] as object, {
            "mode (auto; mode because it is Byte; level 3)": mode,
            "mode rows": {
                "row count": modeRows.length,
                "estimate (the extra mesh expanded outward is NaN and gives no row)": await estimateOf("class.tif", 3),
                "values": [...new Set(modeRows.map(r => r.value))].sort(),
                "rows whose shape differs from the mesh": shapeCheck(modeRows, true),
            },
        })
    }

    // ---- 5. continuous (C, UTM): rebuilt in 4326 and put on the mesh. The hole only drops rows at fine levels ----
    {
        const out: Record<string, unknown> = {}
        for (const level of [3, 6] as const) {
            const table = `c_mean_${level}`
            const done = await ingest(rasterPlan("cont_utm.tif", { level, target: { table } }, { cog: false }), "cont_utm.tif")
            const rows = await rowsOf(table)
            const values = rows.map(r => r.value)
            out[`level ${level}`] = {
                status: done.status,
                "properties.split": (done as any)["properties.split"],
                "row count": rows.length,
                "estimate": await estimateOf("cont_utm.tif", level),
                "duplicate codes": rows.length - new Set(rows.map(r => r.code)).size,
                "code digits": [...new Set(rows.map(r => r.code.length))],
                "rows whose shape differs from the mesh": shapeCheck(rows, true),
                "within the value range": values.every(v => v >= 100 && v <= 100 + 0.5 * 299 + 0.25 * 299),
            }
        }
        result["05 continuous values (UTM)"] = out
    }

    // ---- 6. failures and re-import ----
    result["06 failures and re-import"] = {
        "failure: polygonize of a decimal band": await ingest(rasterPlan("aligned.tif", { level: 3, method: "polygonize", target: { table: "f1" } }, { cog: false }), "aligned.tif"),
        "failure: a band that does not exist": await ingest(rasterPlan("aligned.tif", { level: 3, band: 2, target: { table: "f2" } }, { cog: false }), "aligned.tif"),
        "rejected at intake: the table already exists (if_exists: error)": await ingest(rasterPlan("aligned.tif", { level: 3, target: { table: "exists_t" } }), "aligned.tif"),
        "rejected at intake: a role that cannot write": await ingest(rasterPlan("aligned.tif", { level: 3, target: { table: "f3" } }), "aligned.tif", READER_USER),
        "re-import (replace the mean table with mode)": await ingest(rasterPlan("aligned.tif", { level: 3, method: "mode", target: { table: "a_mean", if_exists: "replace" } }, { cog: false }), "aligned.tif"),
    }

    // ---- 7. pixels made transparent by alpha are not values ----
    {
        const mean = await ingest(rasterPlan("rgba.tif", { level: 3, target: { table: "d_rgba" } }, { cog: false }), "rgba.tif")
        const poly = await ingest(rasterPlan("rgba.tif", { level: 3, method: "polygonize", target: { table: "d_rgba_poly" } }, { cog: false }), "rgba.tif")
        const rows = await rowsOf("d_rgba")
        const polyRows = await rowsOf("d_rgba_poly")
        result["07 alpha"] = {
            "mean": { status: mean.status, "row count (2 x 3 meshes in the east half)": rows.length, "values": [...new Set(rows.map(r => r.value))] },
            "polygonize": { status: poly.status, "westernmost longitude (east half only)": round(Math.min(...polyRows.map(r => r.x0))), "total area (number of pixels)": round(polyRows.reduce((a, r) => a + r.area, 0) / (A_DX * A_DY), 3) },
        }
    }

    // ---- 8. when the table fails, the COG placed earlier is removed from the registry ----
    // Create a table with the same name after acceptance and before writing (possible during COG conversion / polygonize; same as race_exists in imports.ts)
    {
        const liveRasters = async () => {
            const def = Services.rasters.get_index as [Function, unknown]
            return ((await def[0]({ path: [], data: {}, queryString: {} }, { headers: {}, userInfo: { user: WRITER_USER } })).body as any).rows.length as number
        }
        const before = await liveRasters()
        const filesBefore = readdirSync(process.env.RASTER_DIR!).length
        const res = await post(WRITER_USER, rasterPlan("class.tif", { level: 3, method: "polygonize", target: { table: "race_t" } }), "class.tif")
        await admin.query(`CREATE TABLE ${SCHEMA}.race_t (id int)`)
        const done = await settle(res.body.rows[0].import_id)
        result["08 COG when the table fails"] = {
            "intake": res.status,
            "import (the table was created before writing)": { status: done.status, reason: done.error?.reason ?? null, raster_uid: done.raster_uid ?? null },
            "COGs in the ledger do not increase": (await liveRasters()) - before,
            "files in the storage do not increase either": readdirSync(process.env.RASTER_DIR!).length - filesBefore,
        }
    }

    // ---- 9. raster crossing the antimeridian (E): the grid is the east-end and west-end boxes; both sides have mesh rows, and it is not a world-wide band grid ----
    {
        const done = await ingest(rasterPlan("crossing_3832.tif", { level: 2, target: { table: "e_crossing" } }, { cog: false }), "crossing_3832.tif")
        const rows = await rowsOf("e_crossing")
        result["09 crossing the antimeridian (3832)"] = {
            status: done.status,
            // The source covers 179.5 E to 179.5 W (8 columns) x latitude 51.19-51.69 (7 rows) of meshes. Because of gdaltransform error, the west edge of the convex hull is slightly
            // short of 179.5 (179.4999999964), so the 7 rows of the outer west column (179.375-179.5) that contain the edge pixel also remain (unrelated to the antimeridian).
            // The convex hull is built with longitudes shifted to 0-360 for ranges that cross it
            "row count (8 columns x 7 rows plus 7 rows in the column outside the west)": rows.length,
            "estimate (sum of the grids per box)": await estimateOf("crossing_3832.tif", 2),
            "rows in the eastern hemisphere": rows.filter(r => r.x0 >= 0).length,
            "rows in the western hemisphere": rows.filter(r => r.x1 <= 0).length,
            "longitude range": { east_side_west: round(Math.min(...rows.filter(r => r.x0 >= 0).map(r => r.x0))), west_side_east: round(Math.max(...rows.filter(r => r.x1 <= 0).map(r => r.x1))) },
            "duplicate codes": rows.length - new Set(rows.map(r => r.code)).size,
            "rows whose shape differs from the mesh": shapeCheck(rows, true),
            "values": [...new Set(rows.map(r => round(r.value, 6)))],
        }
    }
} finally {
    await CloseIngestQueue().catch(e => console.error("[GOLDEN] queue close failed", e))
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; TRUNCATE ${SYSTEM_SCHEMA}.imports; TRUNCATE ${SYSTEM_SCHEMA}.rasters;`).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
