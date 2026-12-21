// Golden test for raster import.
//
// - shared rules (auto resampling, zoom, world file)
// - preprocessing (image and world file inside a zip)
// - POST /imports (kind: "raster") -> GDAL builds an EPSG:3857 COG -> storage (RASTER_DIR) -> registry (kazamap_meta.rasters)
// - failures (unknown coordinate system, missing world file, a .tif that is really a VRT)
// - GET / PUT / DELETE /rasters (everyone can see; only the creator and admin can change or delete) and file cleanup
// - open data raster scenario (WorldPop): fetch is replaced to auto-fetch -> COG, original file name and attribution in the registry (properties.source)
//
// Needs GDAL (gdal_translate / gdalinfo), so run it inside the api container (GDAL 3.6):
//   docker exec -e GOLDEN_SUPERUSER_URL=postgres://kazamap:kazamap_init@db:5432/kazamap_golden \
//     -e GOLDEN_REDIS_URL=redis://redis-app:6379/15 kazamap-dev-api-1 npx tsx test/golden/rasters.ts
// Fixtures are built with GDAL inside the test (no binaries committed).
//
// This file holds the setup and helpers (used by rasters.ts and by the raster golden in the pack repository).
// The Basic Map Information (Kiban Chizu Joho) DEM (jp.fgd_dem) is tested in the Japan pack at plugins/all_jp/test/golden/rasters_fgd_dem.ts

import "ansuko/plugins/prototype"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { zipSync } from "fflate"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))

setupConfig({ import: { max_upload_bytes: 4 * 1024 * 1024, concurrency: 1 }, cog_endpoint: "/cogs" })
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-ingest-"))
const RASTER_ROOT = mkdtempSync(path.join(tmpdir(), "kazamap-golden-raster-"))
process.env.RASTER_DIR = RASTER_ROOT

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { ParseImportPlan } = await import("kazamap-shared/types/import")
const { StartIngest } = await import("@src/worker/ingest")
const { GetIngestQueue, CloseIngestQueue } = await import("@src/manager/ingest/queue")
const { PrepareRasterSource } = await import("@src/manager/ingest/raster")
const { CleanupRasters } = await import("@src/manager/raster/gc")
const { GetRasterStorage } = await import("@src/manager/raster/storage")
const {
    OverviewResampling, ParseWorldFile, ResolveRasterResampling, WorldFileCorners, ZoomOfResolution,
} = await import("kazamap-shared/ingest/raster")
const { GenerateUids } = await import("kazamap-shared/uid")
const { SetFetchTransport } = await import("@src/manager/ingest/safe_fetch")
const { BuildScenarioRasterPlan } = await import("kazamap-shared/ingest/scenarios")
const { RasterScenarioOf } = await import("kazamap-shared/plugin/registry")

type User = { uid: string, role: string, pgRole: string | null }
const USER: User = { uid: TEST_USER_UID, role: "user", pgRole: null }
const OTHER: User = { uid: "GOLD-TEST-USER-0002", role: "user", pgRole: null }
const ADMIN: User = { uid: "GOLD-TEST-ADMN-0001", role: "admin", pgRole: null }

// ------------------------------------------------------------------ fixtures (built with GDAL)

const FIX = mkdtempSync(path.join(tmpdir(), "kazamap-golden-raster-fix-"))
const fix = (name: string) => path.join(FIX, name)
const gdal = (args: string[]) => execFileSync("gdal_translate", ["-q", ...args], { stdio: ["ignore", "ignore", "pipe"] })

// 64 x 48 RGB (PPM, the simplest form GDAL can read)
const W = 64
const H = 48
const ppm = Buffer.alloc(W * H * 3)
for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
        ppm.set([(x * 4) % 256, (y * 5) % 256, (x + y) % 4 === 0 ? 1 : 2], (y * W + x) * 3)
    }
}
writeFileSync(fix("img.ppm"), Buffer.concat([Buffer.from(`P6\n${W} ${H}\n255\n`), ppm]))
// Zone 9 (6677), near Tokyo Station, 10 m pixels
const ULLR_9KEI = ["-6000", "-35000", "-5360", "-35480"]
gdal(["-of", "GTiff", "-a_srs", "EPSG:6677", "-a_ullr", ...ULLR_9KEI, fix("img.ppm"), fix("tokyo_9kei.tif")])
// Single-band float (DEM, 4326, with nodata)
gdal(["-of", "GTiff", "-ot", "Float32", "-b", "1", "-scale", "0", "255", "0", "100", "-a_nodata", "-9999", "-a_srs", "EPSG:4326",
    "-a_ullr", "139.70", "35.70", "139.80", "35.65", fix("img.ppm"), fix("dem.tif")])
// Single-band integer (classification; auto becomes nearest)
gdal(["-of", "GTiff", "-b", "3", "-a_srs", "EPSG:6677", "-a_ullr", ...ULLR_9KEI, fix("img.ppm"), fix("landuse.tif")])
// Image without a coordinate system (position known only from the world file)
gdal(["-of", "JPEG", fix("img.ppm"), fix("photo.jpg")])
gdal(["-of", "PNG", fix("img.ppm"), fix("map.png")])
const WORLD = "10\n0\n0\n-10\n-5995\n-35005\n"

const zip = (files: Record<string, Uint8Array | string>) =>
    Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? Buffer.from(v) : v]))))
const read = (name: string) => readFileSync(fix(name))

// A file named .tif whose contents are VRT (XML that reads arbitrary files). It must be rejected with -if GTiff
const EVIL = `<VRTDataset rasterXSize="10" rasterYSize="10"><VRTRasterBand dataType="Byte" band="1"><SimpleSource><SourceFilename relativeToVRT="0">/etc/passwd</SourceFilename></SimpleSource></VRTRasterBand></VRTDataset>`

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

const call = async (service: "imports" | "rasters", method: string, user: User, routePath: string[] = [], event: Record<string, unknown> = {}, data: unknown = {}) => {
    const def = Services[service][method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data, queryString: {} }, { headers: {}, ...event, userInfo: { user } })
    return { status: res.statusCode ?? 200, body: res.body as any }
}

const rasterPlan = (filename: string, patch: Record<string, unknown> = {}) => ({
    version: 1,
    kind: "raster",
    format: "geotiff",
    source: { type: "upload", filename },
    name: filename,
    ...patch,
})

const post = (user: User, plan: unknown, filename: string, file: Buffer) => {
    const { body, contentType } = multipart([
        { name: "plan", value: JSON.stringify(plan) },
        { name: "file", filename, content: file },
    ])
    const stream = Readable.from([body])
    return call("imports", "post_index", user, [], {
        headers: { "content-type": contentType, "content-length": String(body.length) },
        pipe: stream.pipe.bind(stream),
        unpipe: stream.unpipe.bind(stream),
        resume: stream.resume.bind(stream),
    })
}

const postPlan = (user: User, plan: unknown) => {
    const { body, contentType } = multipart([{ name: "plan", value: JSON.stringify(plan) }])
    const stream = Readable.from([body])
    return call("imports", "post_index", user, [], {
        headers: { "content-type": contentType, "content-length": String(body.length) },
        pipe: stream.pipe.bind(stream),
        unpipe: stream.unpipe.bind(stream),
        resume: stream.resume.bind(stream),
    })
}

const settle = async (uid: string) => {
    for (let i = 0; i < 600; i++) {
        const r = (await call("imports", "get_index", USER, [uid])).body.rows[0]
        if (["succeeded", "failed", "canceled"].includes(r.status)) { return r }
        await new Promise(res => setTimeout(res, 50))
    }
    throw new Error(`import did not finish: ${uid}`)
}

// uids (raster, generation) become numbers in order of appearance
const names = new Map<string, string>()
const nameOf = (kind: string, uid: string | null) => {
    if (uid === null) { return null }
    if (!names.has(uid)) { names.set(uid, `<${kind}:${[...names.values()].filter(v => v.startsWith(`<${kind}:`)).length + 1}>`) }
    return names.get(uid)!
}
const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d

const shapeRecord = (r: any) => r && {
    ...r,
    uid: nameOf("raster", r.uid),
    cog_url: r.cog_url.replace(/^\/cogs\/([0-9A-Z-]{19})\/([0-9A-Z-]{19})\.tif$/, (_m: string, u: string, g: string) =>
        `/cogs/${nameOf("raster", u)}/${nameOf("generation", g)}.tif`),
    import_uid: !!r.import_uid,
    bounds: r.bounds.map((b: number[]) => b.map(n => round(n))),
    bands: r.bands.map((b: any) => ({ ...b, min: b.min === null ? null : round(b.min, 1), max: b.max === null ? null : round(b.max, 1) })),
    file_size: r.file_size > 0,
    created_at: !!r.created_at,
    updated_at: !!r.updated_at,
}

/** Imports; returns one registry record on success, the reason on failure (without file, only the plan: open data auto-fetch). */
const ingest = async (plan: unknown, filename: string, file: Buffer | null, user: User = USER) => {
    const res = file ? await post(user, plan, filename, file) : await postPlan(user, plan)
    if (res.status !== 202) { return { status: res.status, reason: res.body?.reason, detail: res.body?.detail } }
    const done = await settle(res.body.rows[0].import_id)
    if (done.status !== "succeeded") {
        return { status: done.status, reason: done.error?.reason ?? null, ...(done.error?.message ? { message: done.error.message } : {}) }
    }
    const raster = (await call("rasters", "get_index", user, [done.raster_uid])).body.rows[0]
    const file_exists = existsSync(path.join(RASTER_ROOT, raster.cog_url.replace(/^\/cogs\//, "")))
    return { status: done.status, target_schema: done.target_schema, table_uid: done.table_uid, summary: done.summary, file_exists, raster: shapeRecord(raster) }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

/** Setup (registry, queue, worker) -> body -> cleanup. */
export const WithRasters = async (body: () => Promise<void>) => {
    try {
        await admin.query(resetSql(["golden_reader"]))
        await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.imports; TRUNCATE ${SYSTEM_SCHEMA}.rasters;`)
        await GetIngestQueue().obliterate({ force: true })
        await StartIngest()
        await body()
    } finally {
        await CloseIngestQueue().catch(e => console.error("[GOLDEN] queue close failed", e))
        await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.imports; TRUNCATE ${SYSTEM_SCHEMA}.rasters;`).catch(() => undefined)
        await admin.end()
        await Close()
    }
}

export type { User }
export {
    HERE,
    redisUrl,
    RASTER_ROOT,
    Services,
    Close,
    ParseImportPlan,
    StartIngest,
    GetIngestQueue,
    CloseIngestQueue,
    PrepareRasterSource,
    CleanupRasters,
    GetRasterStorage,
    GenerateUids,
    SetFetchTransport,
    BuildScenarioRasterPlan,
    RasterScenarioOf,
    USER,
    OTHER,
    ADMIN,
    FIX,
    fix,
    gdal,
    W,
    H,
    ppm,
    ULLR_9KEI,
    WORLD,
    zip,
    read,
    EVIL,
    multipart,
    call,
    rasterPlan,
    post,
    postPlan,
    settle,
    names,
    nameOf,
    round,
    shapeRecord,
    ingest,
    admin,
    result,
    OverviewResampling,
    ParseWorldFile,
    ResolveRasterResampling,
    WorldFileCorners,
    ZoomOfResolution,
}
