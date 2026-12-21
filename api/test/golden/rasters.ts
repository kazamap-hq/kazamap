// Golden test for raster import. Setup, helpers and the description of contents are in rasters_setup.ts.
// The Basic Map Information (Kiban Chizu Joho) DEM (jp.fgd_dem) is tested in the Japan pack repository (plugins/all_jp/test/golden/rasters_fgd_dem.ts).
//
// Needs GDAL (gdal_translate / gdalinfo):
//   docker exec -e GOLDEN_SUPERUSER_URL=postgres://kazamap:kazamap_init@db:5432/kazamap_golden \
//     -e GOLDEN_REDIS_URL=redis://redis-app:6379/15 kazamap-dev-api-1 npx tsx test/golden/rasters.ts

import { existsSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { SYSTEM_SCHEMA, compareGolden } from "./common"
import {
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
    type User,
    WithRasters,
} from "./rasters_setup"

const GOLDEN_PATH = path.join(HERE, "rasters.golden.json")

await WithRasters(async () => {

    // ---- 1. shared rules ----
    const world = ParseWorldFile(WORLD)!
    result["01 rules"] = {
        "resampling (auto)": {
            "RGB Byte": ResolveRasterResampling("auto", [{ type: "Byte", palette: false }, { type: "Byte", palette: false }, { type: "Byte", palette: false }]),
            "single-band Byte (classification)": ResolveRasterResampling("auto", [{ type: "Byte", palette: false }]),
            "single-band Int16": ResolveRasterResampling("auto", [{ type: "Int16", palette: false }]),
            "palette": ResolveRasterResampling("auto", [{ type: "Byte", palette: true }]),
            "Float32 (DEM)": ResolveRasterResampling("auto", [{ type: "Float32", palette: false }]),
            "a specified value is used as is": ResolveRasterResampling("cubic", [{ type: "Byte", palette: true }]),
        },
        "overview": { nearest: OverviewResampling("nearest"), mode: OverviewResampling("mode"), bilinear: OverviewResampling("bilinear"), cubic: OverviewResampling("cubic") },
        "zoom": { "156543 m (z0)": ZoomOfResolution(156543.03392804097), "9.55 m": ZoomOfResolution(9.554628535647032), "0.3 m": ZoomOfResolution(0.3) },
        "world file": {
            "read": world,
            "four corners (shifted half a pixel from the center of the upper-left pixel)": WorldFileCorners(world, W, H),
            "only 5 lines": ParseWorldFile("10\n0\n0\n-10\n-5995\n"),
            "not numbers": ParseWorldFile("a\nb\nc\nd\ne\nf\n"),
            "pixel size is 0": ParseWorldFile("0\n0\n0\n-10\n1\n1\n"),
        },
    }

    // ---- 2. Plan ----
    const validate = (p: unknown) => {
        const r = ParseImportPlan(p)
        return r.ok ? { ok: true, plan: r.plan } : { ok: false, issues: r.issues.map(i => ({ path: i.path, code: i.code })) }
    }
    result["02 Plan"] = {
        "minimum (resampling is auto, srid is null)": validate(rasterPlan("a.tif")),
        "image with a world file": validate(rasterPlan("a.zip", { format: "image_world_file", srid: 6677, world_file: "a.jgw", resampling: "nearest" })),
        "rejected: the name is only whitespace": validate(rasterPlan("a.tif", { name: "   " })),
        "rejected: unknown resampling": validate(rasterPlan("a.tif", { resampling: "lanczos" })),
    }

    // ---- 3. preprocessing (image and world file inside a zip) ----
    const prepare = async (plan: unknown, filename: string, content: Buffer) => {
        const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-raster-prep-"))
        const src = path.join(dir, `source${path.extname(filename)}`)
        writeFileSync(src, content)
        try {
            const p = await PrepareRasterSource((ParseImportPlan(plan) as any).plan, src, dir, 4 * 1024 * 1024, new AbortController().signal)
            return { path: path.relative(dir, p.path), drivers: p.drivers, world_file: existsSync(path.join(path.dirname(p.path), "image.wld")) }
        } catch (e: any) {
            return { error: e.reason ?? e.message, ...(e.message && e.message !== e.reason ? { message: e.message } : {}) }
        }
    }
    const photoZip = zip({ "写真/photo.jpg": read("photo.jpg"), "写真/photo.jgw": WORLD })
    result["03 preprocessing"] = {
        "GeoTIFF as is": await prepare(rasterPlan("a.tif"), "a.tif", read("tokyo_9kei.tif")),
        "zip of a GeoTIFF (with .tfw)": await prepare(rasterPlan("a.zip"), "a.zip", zip({ "a.tif": read("tokyo_9kei.tif"), "a.tfw": WORLD })),
        "image + world file (inside a folder, Japanese name)": await prepare(rasterPlan("a.zip", { format: "image_world_file" }), "a.zip", photoZip),
        "specified world file name (.wld)": await prepare(rasterPlan("a.zip", { format: "image_world_file", world_file: "geo.wld" }), "a.zip", zip({ "map.png": read("map.png"), "geo.wld": WORLD })),
        "rejected: no world file": await prepare(rasterPlan("a.zip", { format: "image_world_file" }), "a.zip", zip({ "photo.jpg": read("photo.jpg") })),
        "rejected: two images": await prepare(rasterPlan("a.zip", { format: "image_world_file" }), "a.zip", zip({ "a.jpg": read("photo.jpg"), "b.png": read("map.png") })),
        "two images with entry specified": await prepare(rasterPlan("a.zip", { format: "image_world_file", source: { type: "upload", filename: "a.zip", entry: "b.png" } }), "a.zip", zip({ "a.jpg": read("photo.jpg"), "b.png": read("map.png"), "b.pgw": WORLD })),
        "rejected: no GeoTIFF in the zip": await prepare(rasterPlan("a.zip"), "a.zip", zip({ "a.jpg": read("photo.jpg") })),
        "rejected: an image with a world file is not zipped": await prepare(rasterPlan("a.jpg", { format: "image_world_file" }), "a.jpg", read("photo.jpg")),
    }

    // ---- 4. import ----
    result["04 import"] = {
        "GeoTIFF (zone 9, RGB) -> COG in 3857": await ingest(rasterPlan("tokyo_9kei.tif", { name: "Tokyo zone 9" }), "tokyo_9kei.tif", read("tokyo_9kei.tif")),
        "DEM (Float32, nodata; auto is bilinear)": await ingest(rasterPlan("dem.tif"), "dem.tif", read("dem.tif")),
        "classification (single-band Byte; auto is nearest)": await ingest(rasterPlan("landuse.tif"), "landuse.tif", read("landuse.tif")),
        "JPEG + world file (SRID specified)": await ingest(rasterPlan("photo.zip", { format: "image_world_file", srid: 6677 }), "photo.zip", photoZip),
        "failure: an image with a world file has no SRID (unknown_srid)": await ingest(rasterPlan("photo.zip", { format: "image_world_file" }), "photo.zip", photoZip),
        "failure: no world file": await ingest(rasterPlan("photo.zip", { format: "image_world_file", srid: 6677 }), "photo.zip", zip({ "photo.jpg": read("photo.jpg") })),
        "failure: a .tif whose content is a VRT (rejected with -if GTiff; /etc/passwd is not read)": await ingest(rasterPlan("evil.tif"), "evil.tif", Buffer.from(EVIL)),
        "failure: broken GeoTIFF": await ingest(rasterPlan("broken.tif"), "broken.tif", read("tokyo_9kei.tif").subarray(0, 200)),
        "only successful ones are recorded in the ledger": (await admin.query(`SELECT count(*)::int AS n FROM ${SYSTEM_SCHEMA}.rasters_live`)).rows[0].n,
    }

    // ---- 5. list, rename, delete ----
    const list = async (user: User) => ((await call("rasters", "get_index", user)).body.rows as any[]).map(r => ({ uid: nameOf("raster", r.uid), name: r.name, can_edit: r.can_edit }))
    const first = (await call("rasters", "get_index", USER)).body.rows.find((r: any) => r.name === "Tokyo zone 9")
    const put = async (user: User, uid: string, data: unknown) => {
        const res = await call("rasters", "put_index", user, [uid], {}, data)
        return res.status === 200 ? { status: 200, name: res.body.rows[0].name } : { status: res.status, reason: res.body?.reason ?? null }
    }
    const del = async (user: User, uid: string) => {
        const res = await call("rasters", "delete_index", user, [uid])
        return { status: res.status, ...(res.body?.reason ? { reason: res.body.reason } : {}) }
    }
    const firstFile = path.join(RASTER_ROOT, first.cog_url.replace(/^\/cogs\//, ""))
    result["05 list, change and delete"] = {
        "list (the creator)": await list(USER),
        "list (visible to others; they cannot change it)": await list(OTHER),
        "rename (the creator)": await put(USER, first.uid, { name: "  Tokyo Station zone 9 " }),
        "rejected: others cannot rename": await put(OTHER, first.uid, { name: "x" }),
        "rename (admin)": await put(ADMIN, first.uid, { name: "Tokyo Station" }),
        "rejected: the name is empty": await put(USER, first.uid, { name: "" }),
        "the renamed version is added to the ledger": (await admin.query(`SELECT name, created_user_uid = $2 AS created_by_user, updated_user_uid FROM ${SYSTEM_SCHEMA}.rasters WHERE uid = $1 ORDER BY created_at, id`, [first.uid, USER.uid])).rows,
        "rejected: others cannot delete": await del(OTHER, first.uid),
        "delete (the creator)": await del(USER, first.uid),
        "after deletion the file is gone too": existsSync(firstFile),
        "a deleted one gives 404": (await call("rasters", "get_index", USER, [first.uid])).status,
        "delete again": await del(USER, first.uid),
        "malformed uid": (await call("rasters", "get_index", USER, ["../etc"])).status,
    }

    // ---- 6. file cleanup ----
    const storage = GetRasterStorage()
    const [orphan, orphanGen, oldGen] = GenerateUids(3)
    const live = (await call("rasters", "get_index", USER)).body.rows[0]
    const liveUid: string = live.uid
    const tmpCog = path.join(FIX, "copy.tif")
    writeFileSync(tmpCog, "x")
    await storage.put(tmpCog, orphan, orphanGen)
    writeFileSync(tmpCog, "x")
    await storage.put(tmpCog, liveUid, oldGen)
    const before = Date.now()
    const recent = await CleanupRasters(before)
    // Pretend it was placed more than 1 hour ago
    const old = new Date(before - 2 * 60 * 60 * 1000)
    utimesSync(path.join(RASTER_ROOT, orphan), old, old)
    utimesSync(path.join(RASTER_ROOT, liveUid), old, old)
    const cleaned = await CleanupRasters(before)
    const name = (s: string) => s.split("/").map(p => p === orphan ? "<orphan>" : p === orphanGen ? "<orphan_gen>" : p === oldGen ? "<old_gen>" : nameOf("raster", p)).join("/")
    result["06 cleanup"] = {
        "files just placed are not removed": recent.removed.map(name),
        "files not in the ledger and old generations are removed": cleaned.removed.map(name).sort(),
        "the current generation stays": existsSync(path.join(RASTER_ROOT, live.cog_url.replace(/^\/cogs\//, ""))),
        "no directory for a uid not in the ledger": existsSync(path.join(RASTER_ROOT, orphan)),
    }

    // ---- 7. open data raster scenario (WorldPop) ----
    // fetch is replaced to return the DEM sample (Float32, 4326) as a WorldPop file (nothing goes out to the network)
    const fetched: string[] = []
    SetFetchTransport(async (input: URL) => {
        const url = String(input)
        fetched.push(url)
        return url.startsWith("https://data.worldpop.org/") ? new Response(new Uint8Array(read("dem.tif"))) : new Response("not found", { status: 404 })
    })
    const wp = RasterScenarioOf("global.worldpop.pop100m")!
    const wpPlan = (scopes: Record<string, string[]>, name = "WorldPop Kenya 2026") => BuildScenarioRasterPlan(wp, { source: { type: "scenario", scopes }, name })
    const wpDone = await ingest(wpPlan({ country: ["KEN"], year: ["2026"] }), "", null) as any
    const wpRow = wpDone.raster
        ? (await admin.query(`SELECT source_name, properties->'source' AS source FROM ${SYSTEM_SCHEMA}.rasters_live WHERE name = $1`, ["WorldPop Kenya 2026"])).rows[0]
        : null
    result["07 open data raster (WorldPop)"] = {
        "Plan": validate(wpPlan({ country: ["KEN"], year: ["2026"] })),
        "rejected: two countries": validate(wpPlan({ country: ["KEN", "AGO"], year: ["2026"] })),
        "rejected: no year": validate(wpPlan({ country: ["KEN"] })),
        "rejected: a table scenario with kind: raster": validate({ ...wpPlan({ country: ["KEN"], year: ["2026"] }), scenario: { id: "global.ne.admin0", version: "x" } }),
        "import (Kenya, 2026)": { ...wpDone, raster: wpDone.raster && { name: wpDone.raster.name, bands: wpDone.raster.bands, bounds: wpDone.raster.bounds } },
        "original file name and attribution in the ledger": wpRow && { source_name: wpRow.source_name, source: wpRow.source && { ...wpRow.source, imported_at: !!wpRow.source.imported_at } },
        "fetched URLs": fetched.splice(0),
    }
})

compareGolden(GOLDEN_PATH, result)
