// Golden test for the api that builds blank basemaps from masters. Run with a synthetic pack and a fake tile-server (a child HTTP server).
// - List and state (GeneratedBasemapStates): before building, building, after building, estimates, reasons it cannot be built
// - Build: set the row to building (409 if already building) -> fetch the source boundaries (a file endpoint for closed networks) -> send the body to tile-server -> poll the state and record when done
// - tile-server rejecting, failing to build, or a stalled build in progress (stale heartbeat) gives error (the distributed version stays as is)
// - The DB connection changes while tiles are watched: the job stops without writing to the new DB; when only the user or password changed it goes on
// - Whether it is stale (definition, master, detail) and the mark in GET /system/map
// - style (GET /system/basemaps/:id/style.json): the source "kazamap" URL, replacing names with ?locale=, 404 if not built,
//   and in strict mode with map.basemap_style_guest: false, guests get 401
//
//   cd api && npx tsx test/golden/generated_basemaps.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; needs the generated_basemaps table from migrate, run npm run golden:bootstrap)

import { createServer, type IncomingMessage } from "node:http"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import yaml from "js-yaml"
import pg from "pg"
import { compareGolden, resetSql, RunService, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "generated_basemaps.golden.json")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-gb-ingest-"))
setupConfig({ tile_server_endpoint: "/tiles" })
const configDir = process.env.CONFIG_DIR!

// ------------------------------------------------------------------ Fake tile-server

type FakeMode = "ok" | "error" | "reject" | "flaky" | "running" | "gone"
let mode: FakeMode = "ok"
let polls = 0
const requests: { method: string, path: string, auth: boolean, body: unknown }[] = []
const readBody = (req: IncomingMessage) => new Promise<string>(resolve => { let s = ""; req.on("data", c => { s += c }); req.on("end", () => resolve(s)) })
const server = createServer(async (req, res) => {
    const body = await readBody(req)
    requests.push({ method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization === "Bearer golden-key", body: body ? JSON.parse(body) : null })
    const json = (status: number, v: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)) }
    if (req.method === "POST" && req.url === "/basemaps/zd_blank/build") {
        if (mode === "reject") { return json(409, { reason: "basemap_source_unreadable", message: "x" }) }
        polls = 0
        return json(200, { rows: [{ basemap_id: "zd_blank", job_uid: "job1", status: "building" }] })
    }
    if (req.method === "GET" && req.url === "/basemaps/zd_blank/jobs/job1") {
        polls++
        // Always building, with no job (rows nobody is watching are polled when state is read)
        if (mode === "running") { return json(200, { rows: [{ job_uid: "job1", status: "building", tiles_total: 10, tiles_done: 7 }] }) }
        if (mode === "gone") { return json(404, { reason: "not_found" }) }
        // While tile-server is restarting (one poll fails)
        if (mode === "flaky" && polls === 2) { return json(503, { reason: "setup_required" }) }
        if (polls === 1) { return json(200, { rows: [{ job_uid: "job1", status: "building", tiles_total: 10, tiles_done: 4 }] }) }
        if (mode === "error") { return json(200, { rows: [{ job_uid: "job1", status: "error", error_message: "boom" }] }) }
        return json(200, { rows: [{ job_uid: "job1", status: "active", tile_url: "/basemaps/zd_blank/latest.pmtiles", tile_count: 10, bytes: 2048, tiles_done: 10, tiles_total: 10 }] })
    }
    json(404, { reason: "not_found" })
})
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-key"

const su = new pg.Client({ connectionString: SUPERUSER_URL })
await su.connect()
await su.query(resetSql(["golden_gb_r1"]))
const TABLES = ["region_masters", "region_master_versions", "region_master_details", "region_master_detail_versions", "generated_basemaps"].map(t => `${SYSTEM_SCHEMA}.${t}`).join(", ")
await su.query(`TRUNCATE ${TABLES}`)

const registry = await import("kazamap-shared/plugin/registry")
const gb = await import("../../src/manager/generated_basemaps")
const { ResolveMapSettings } = await import("../../src/service/system")
const SystemService = (await import("../../src/service/system")).default
const { Close, Reload } = await import("kazamap-shared/helpers/db")
const configHelper = await import("kazamap-shared/helpers/config")
const { MasterToday } = await import("../../src/manager/region_masters")

// ------------------------------------------------------------------ Synthetic pack (state 01 = counties 01001, 01002)

const dataRoot = mkdtempSync(path.join(tmpdir(), "kazamap-golden-gb-"))
const files = mkdtempSync(path.join(tmpdir(), "kazamap-golden-gb-files-"))
const label = (s: string) => ({ en_US: s })
const twkb = async (box: [number, number, number, number]) =>
    (await su.query("SELECT pg_catalog.encode(public.ST_AsTWKB(public.ST_Multi(public.ST_MakeEnvelope($1, $2, $3, $4, 4326)), 6), 'base64') AS g", box)).rows[0].g as string
const masterRows = [
    { level: "state", code: "01", name: { en_US: "A", ja_JP: "エー" }, geometry: await twkb([0, 0, 2, 1]) },
    { level: "county", code: "01001", parent: "01", name: label("A1"), geometry: await twkb([0, 0, 1, 1]) },
    { level: "county", code: "01002", parent: "01", name: label("A2"), geometry: await twkb([1, 0, 2, 1]) },
]
const packDir = path.join(dataRoot, "zd")
mkdirSync(path.join(packDir, "data", "masters"), { recursive: true })
mkdirSync(path.join(packDir, "data", "basemaps"), { recursive: true })
writeFileSync(path.join(packDir, "data", "masters", "zd.jsonl"), masterRows.map(r => JSON.stringify(r)).join("\n") + "\n")
const STYLE = {
    version: 8,
    sources: { kazamap: { type: "vector" } },
    layers: [
        { id: "bg", type: "background", paint: { "background-color": "#ffffff" } },
        { id: "county", type: "line", source: "kazamap", "source-layer": "county", paint: { "line-color": "#888888" } },
        { id: "label", type: "symbol", source: "kazamap", "source-layer": "label", layout: { "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] } },
    ],
}
writeFileSync(path.join(packDir, "data", "basemaps", "zd_blank.json"), JSON.stringify(STYLE))
// variants (the same PMTiles with another style; only the background color differs)
writeFileSync(path.join(packDir, "data", "basemaps", "zd_blank_dark.json"), JSON.stringify({ ...STYLE, layers: [{ ...STYLE.layers[0], paint: { "background-color": "#202226" } }, ...STYLE.layers.slice(1)] }))
const poly = (code: string, ring: [number, number][]) => ({ type: "Feature", properties: { GEOID: code }, geometry: { type: "Polygon", coordinates: [[...ring, ring[0]]] } })
writeFileSync(path.join(files, "zd_county.geojson"), JSON.stringify({
    type: "FeatureCollection",
    features: [poly("01001", [[0, 0], [1, 0], [1, 0.5], [1, 1], [0, 1]]), poly("01002", [[1, 0], [2, 0], [2, 1], [1.5, 1], [1, 1]])],
}))
const FILES = { "zd.county": [path.join(files, "zd_county.geojson")] }

const zdPack = {
    manifest: { id: "zd", apiVersion: 1, version: "0.0.1", name: label("zd"), license: "Apache-2.0", recommended: { locale: "en_US" } },
    dir: packDir,
    pack: {
        masters: [{
            id: "zd.area", label: label("area"), levels: [{ id: "state", label: label("state") }, { id: "county", label: label("county") }],
            file: "data/masters/zd.jsonl", source: { name: label("zd"), license: "CC0", attribution: "zd", asOf: "2020-01-01" },
        }],
        references: [{ id: "zd.county", label: label("county"), use: "boundary", columns: { code: "geoid", geometry: "geom" } }],
        scenarioGroups: [{ id: "zd.g", label: label("g") }],
        scenarios: [{
            id: "zd.county", group: "zd.g", title: label("county"), publisher: label("x"), version: "2026", homepage: "https://example.com/", licenseClass: "open", license: "x", attribution: "x",
            acquire: { hosts: ["example.com"], approxBytes: 1_000_000, files: [{ url: "https://example.com/tiger/zd_county.geojson", entry: "zd_county.geojson" }] },
            plan: { format: "geojson", columns: [{ source: "GEOID", name: "geoid", type: "text" }], geometry: { type: "native", column: "geom", srid: 4326 }, defaultTable: "zd_county", fileImportable: true },
            provides: { reference: "zd.county" },
        }],
        generatedBasemaps: [{
            id: "zd_blank", label: { en_US: "Blank", ja_JP: "白地図" }, attribution: "zd / TIGER", tone: "light", uses: ["view"], style: "data/basemaps/zd_blank.json",
            layers: [
                { id: "county", master: "zd.area", level: "county", kind: "polygon", detail: { scenario: "zd.county" } },
                { id: "label", master: "zd.area", level: ["state", "county"], kind: "point", asOf: "2021-01-01" },
            ],
            variants: [{ id: "zd_blank_dark", label: { en_US: "Blank (dark)", ja_JP: "白地図（ダーク）" }, tone: "dark", style: "data/basemaps/zd_blank_dark.json" }],
        }],
    },
}
const loaded = registry.UsePluginModules([zdPack] as never)
check("pack loads", !loaded.failures.length)
if (loaded.failures.length) { console.error(loaded.failures) }
registry.UseActiveRegions(() => null)

// ------------------------------------------------------------------ Helpers

/** What to look at in the state (times and seconds are excluded) */
const states = async () => (await gb.GeneratedBasemapStates()).map(s => ({
    id: s.id, pack: s.pack, label: s.label,
    built: s.built && { ...s.built, built_at: typeof s.built.built_at, origin: s.built.origin && { ...s.built.origin, built_at: typeof s.built.origin.built_at } },
    build: s.build && {
        ...s.build, started_at: typeof s.build.started_at, updated_at: typeof s.build.updated_at,
        progress: s.build.progress && { ...s.build.progress, ...s.build.progress.step_started_at ? { step_started_at: typeof s.build.progress.step_started_at } : {} },
    },
    estimate: { details: s.estimate.details_seconds > 0, details_force: s.estimate.details_force_seconds >= s.estimate.details_seconds, tiles: s.estimate.tiles_seconds === null ? null : s.estimate.tiles_seconds >= 0 },
    blocked: s.blocked,
}))
const reasonOf = async (f: () => Promise<unknown>) => { try { await f(); return "ok" } catch (e) { return `${(e as { reason?: string }).reason} ${(e as { statusCode?: number }).statusCode}` } }
const build = async () => {
    requests.length = 0
    const claimed = await reasonOf(() => gb.ClaimGeneratedBasemapBuild("zd_blank"))
    if (claimed !== "ok") { return { claimed } }
    await gb.ProcessGeneratedBasemapBuild("zd_blank", AbortSignal.timeout(120_000), FILES)
    // The point in time of a layer with no asOf is "today", so replace it with a marker
    const today = MasterToday("zd.area")
    const body = (b: unknown) => JSON.parse(JSON.stringify(b).replaceAll(`"day":"${today}"`, '"day":"(today)"'))
    return { claimed, requests: requests.map(r => ({ ...r, body: r.method === "POST" ? body(r.body) : undefined })) }
}
/** Progress (times only by type) */
const progresses = async (ids?: string[]) => (await gb.GeneratedBasemapProgresses(ids)).map(p => ({ ...p, started_at: typeof p.started_at, updated_at: typeof p.updated_at }))
const serviceCall = (def: unknown, params: Record<string, unknown>) =>
    RunService(def, params, { userInfo: { user: { uid: null, role: "admin" } } }).then(r => ({ status: r.statusCode ?? 200, body: typeof r.body === "string" ? JSON.parse(r.body) : r.body }))
const styleCall = (id: string, query: Record<string, string>, event: unknown = {}) =>
    RunService(SystemService().get_basemaps, { path: [id, "style.json"], queryString: query }, event).then(r => ({ status: r.statusCode ?? 200, body: typeof r.body === "string" ? JSON.parse(r.body) : r.body }))

// ------------------------------------------------------------------ Before building

result.states_before = await states()
result.not_found = await reasonOf(() => gb.ClaimGeneratedBasemapBuild("zz_none"))
result.style_before = (await styleCall("zd_blank", {})).status
result.style_variant_before = (await styleCall("zd_blank_dark", {})).status
result.map_before = ResolveMapSettings({}, await gb.GeneratedBasemapDefinitions()).basemaps.some(b => b.id === "zd_blank")

// ------------------------------------------------------------------ Build

result.claim_twice = await (async () => {
    await gb.ClaimGeneratedBasemapBuild("zd_blank")
    const second = await reasonOf(() => gb.ClaimGeneratedBasemapBuild("zd_blank"))
    const during = (await states())[0].build
    // The header's job (only ones being built)
    const jobs = await progresses()
    await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_status = NULL`)
    return { second, during, jobs }
})()
result.build_first = await build()
// When the api restarts mid-build and BullMQ runs the same job again: in the tile stage, if tile-server's job is still building,
// keep watching without asking again (no POST) and finish building
result.resume_tiles = await (async () => {
    await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_status = 'building', build_stage = 'tiles', tile_job_uid = 'job1',
        build_progress = '{"tiles_done": 3, "tiles_total": 10, "step_started_at": "2026-11-11T00:00:00.000Z"}'::jsonb, build_started_at = pg_catalog.clock_timestamp(),
        updated_at = pg_catalog.clock_timestamp() WHERE basemap_id = 'zd_blank'`)
    requests.length = 0
    polls = 0
    await gb.ProcessGeneratedBasemapBuild("zd_blank", AbortSignal.timeout(120_000), FILES)
    const row = (await su.query(`SELECT build_status, tile_job_uid, tile_url FROM ${SYSTEM_SCHEMA}.generated_basemaps WHERE basemap_id = 'zd_blank'`)).rows[0]
    return { requests: requests.map(r => `${r.method} ${r.path}`), row }
})()
// Even if one poll fails while watching (tile-server restarted), it is not a failure; poll again and finish building
result.poll_flaky = await (async () => {
    await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_status = 'building', build_stage = 'tiles', tile_job_uid = 'job1',
        build_progress = '{"tiles_done": 3, "tiles_total": 10, "step_started_at": "2026-11-11T00:00:00.000Z"}'::jsonb, build_started_at = pg_catalog.clock_timestamp(),
        updated_at = pg_catalog.clock_timestamp() WHERE basemap_id = 'zd_blank'`)
    requests.length = 0
    polls = 0
    mode = "flaky"
    try {
        await gb.ProcessGeneratedBasemapBuild("zd_blank", AbortSignal.timeout(120_000), FILES)
    } finally {
        mode = "ok"
    }
    const row = (await su.query(`SELECT build_status, build_error, tile_url FROM ${SYSTEM_SCHEMA}.generated_basemaps WHERE basemap_id = 'zd_blank'`)).rows[0]
    return { requests: requests.map(r => `${r.method} ${r.path}`), row }
})()
check("a failed poll is retried", (result.poll_flaky as { row: { tile_url: string | null } }).row.tile_url === "/basemaps/zd_blank/latest.pmtiles")
// The DB connection is replaced (ReloadDb after a switch) between two polls. The connection used here is the same one, so an unchanged row means the job wrote nothing
result.db_switched = await (async () => {
    const run = async (opts: { sameTarget?: boolean }) => {
        await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_status = 'building', build_stage = 'tiles', tile_job_uid = 'job1', tile_url = NULL,
            build_progress = '{"tiles_done": 3, "tiles_total": 10, "step_started_at": "2026-11-11T00:00:00.000Z"}'::jsonb, build_started_at = pg_catalog.clock_timestamp(),
            updated_at = pg_catalog.clock_timestamp() WHERE basemap_id = 'zd_blank'`)
        polls = 0
        const job = gb.ProcessGeneratedBasemapBuild("zd_blank", AbortSignal.timeout(120_000), FILES)
        while (polls < 1) { await new Promise(resolve => setTimeout(resolve, 10)) }
        await Reload(opts)
        await job
        return (await su.query(`SELECT build_status, build_error, build_progress->>'tiles_done' AS tiles_done, tile_url FROM ${SYSTEM_SCHEMA}.generated_basemaps WHERE basemap_id = 'zd_blank'`)).rows[0]
    }
    return { other_db: await run({}), only_user_or_password: await run({ sameTarget: true }) }
})()
// The remaining-time estimate: divide the remainder by the speed of the last 5 minutes (the fast first half drops out after 5 minutes). Null until a minute has accumulated and when there is no progress
result.tiles_eta = (() => {
    const samples: import("../../src/manager/generated_basemaps").TileSample[] = []
    const min = 60_000
    const at = (m: number, done: number) => gb.TilesEtaSeconds(samples, { at: m * min, done }, 1_000_000)
    return {
        start: at(0, 0),
        half_minute: at(0.5, 500_000),
        fast_first_minute: at(1, 600_000),
        slower: [2, 3, 4, 5, 6, 7].map(m => at(m, 600_000 + (m - 1) * 10_000)),
        window: samples.length,
        stalled: gb.TilesEtaSeconds([{ at: 0, done: 5 }], { at: 2 * min, done: 5 }, 10),
    }
})()
// Key points of progress (when split per value, the overall ratio = finished rounds + half of the current round; simplification uses zoom; the stage start is as is)
result.detail_progress = (() => {
    const labels = [{ ja_JP: "北海道" }, { ja_JP: "青森県" }, null, { ja_JP: "沖縄県" }]
    const at = "2026-11-11T00:00:00.000Z"
    const p = (x: object) => gb.DetailProgress({ scenario: "zd.part", index: 1, total: 2, ...x } as never, at)
    return {
        downloading: p({ stage: "downloading", chunk: { index: 1, labels }, import: { stage: "downloading", processed_rows: null, total_rows: null, processed_bytes: 50, total_bytes: 100 } }),
        reading: p({ stage: "reading", chunk: { index: 3, labels }, import: { stage: "reading", processed_rows: 10, total_rows: 10 } }),
        reading_unknown: p({ stage: "reading", chunk: { index: 0, labels }, import: { stage: "reading", processed_rows: null, total_rows: null } }),
        single: p({ stage: "downloading", chunk: { index: 0, labels: [null] }, import: { stage: "downloading", processed_rows: null, total_rows: null, processed_bytes: 30, total_bytes: 100 } }),
        simplifying: p({ stage: "simplifying", group: "zd.area/county", step: { done: 1, total: 3 } }),
        simplified: p({ stage: "simplifying", group: "zd.area/county", step: { done: 3, total: 3 } }),
    }
})()
// When building finishes it is done; an id with no definition is error (the setup apply screen); the job is empty
result.progress_done = await progresses(["zd_blank", "zz_none"])
result.jobs_after = await progresses()
result.details_rows = Number((await su.query(`SELECT pg_catalog.count(*) AS n FROM ${SYSTEM_SCHEMA}.region_master_details`)).rows[0].n)
result.states_built = await states()
const built = (result.states_built as { built: { stale: string[] } | null }[])[0].built
check("built and current", !!built && built.stale.length === 0)

// GET /system/map: only finished ones, with marks
const mapItem = ResolveMapSettings({}, await gb.GeneratedBasemapDefinitions()).basemaps.find(b => b.id === "zd_blank")
result.map_item = mapItem
check("map lists the generated basemap", mapItem?.url === "/api/system/basemaps/zd_blank/style.json" && mapItem.generated?.stale === false)
// variants get the same mark with another id; tone is the variants' (uses is not inherited)
const variantItem = ResolveMapSettings({}, await gb.GeneratedBasemapDefinitions()).basemaps.find(b => b.id === "zd_blank_dark")
result.map_variant = variantItem
check("map lists the variant", variantItem?.url === "/api/system/basemaps/zd_blank_dark/style.json" && variantItem.tone === "dark" && !variantItem.uses && variantItem.generated?.stale === false)
// Even if it is not in the map.basemaps order (setup writes the built-in ids), it is appended at the end. If the order lists it, that position is used
{
    const ids = (basemaps: unknown[]) => ResolveMapSettings({ map: { basemaps } } as never, defs).basemaps.map(b => b.id)
    const defs = await gb.GeneratedBasemapDefinitions()
    result.map_listed_only = ids(["osm"])
    result.map_listed_with = ids(["zd_blank_dark", "osm"])
    // { id, hidden: true } is not added
    result.map_listed_hidden = ids(["osm", { id: "zd_blank_dark", hidden: true }])
    check("hidden generated basemaps are not appended", JSON.stringify(result.map_listed_hidden) === JSON.stringify(["osm", "zd_blank"]))
    check("generated basemaps are appended to an explicit map.basemaps",
        JSON.stringify(result.map_listed_only) === JSON.stringify(["osm", "zd_blank", "zd_blank_dark"]) && JSON.stringify(result.map_listed_with) === JSON.stringify(["zd_blank_dark", "osm", "zd_blank"]))
}

// style: the URL and name replacement
result.style_ja = await styleCall("zd_blank", { locale: "ja_JP" })
result.style_bad_locale = (await styleCall("zd_blank", { locale: "../x" })).body?.layers?.[2]?.layout?.["text-field"]
result.style_wrong_path = (await RunService(SystemService().get_basemaps, { path: ["zd_blank", "x.json"] }, {})).statusCode
result.style_unknown = (await styleCall("zz_none", {})).status
// The style of variants: points at the parent's PMTiles; the template is the variants'
const variantStyle = await styleCall("zd_blank_dark", { locale: "ja_JP" })
result.style_variant = { status: variantStyle.status, background: variantStyle.body?.layers?.[0]?.paint, source: variantStyle.body?.sources?.kazamap }
check("variant style uses the parent's PMTiles", variantStyle.body?.sources?.kazamap?.url === (result.style_ja as { body: { sources: { kazamap: { url: string } } } }).body.sources.kazamap.url)

// Closed in strict mode (not looked at in simple mode)
const writeYaml = (file: string, f: (v: Record<string, unknown>) => Record<string, unknown>) => {
    const p = path.join(configDir, file)
    const v = yaml.load(readFileSync(p, "utf8")) as Record<string, unknown>
    writeFileSync(p, yaml.dump(f(v)))
    configHelper.Get(file.replace(/\.yaml$/, ""), true)
}
writeYaml("app.yaml", v => ({ ...v, map: { basemap_style_guest: false } }))
result.closed_simple = (await styleCall("zd_blank", {})).status
// Strict mode rewrites the already loaded db settings (same as tables_strict)
const dbConfig = configHelper.Get("db") as Record<string, unknown>
dbConfig.sql_mode = "strict"
result.closed_strict_guest = (await styleCall("zd_blank", {})).status
result.closed_strict_user = (await styleCall("zd_blank", {}, { userInfo: { user: { role: "user", uid: "u1" } } })).status
delete dbConfig.sql_mode
writeYaml("app.yaml", v => ({ ...v, map: {} }))

// ------------------------------------------------------------------ Stale

const setBuiltWith = (sql: string) => su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET built_with = ${sql}`)
const original = (await su.query(`SELECT built_with FROM ${SYSTEM_SCHEMA}.generated_basemaps`)).rows[0].built_with
result.built_with_keys = { keys: Object.keys(original), masters: Object.keys(original.masters), details: original.details, days: Object.keys(original.days) }
await setBuiltWith(`pg_catalog.jsonb_set(built_with, '{definition}', '"x"')`)
result.stale_definition = (await states())[0].built?.stale
await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET built_with = $1::jsonb`, [JSON.stringify({ ...original, masters: { "zd.area": { ...original.masters["zd.area"], sha256: "old" } }, details: { "zd.county": "2025" } })])
result.stale_master_detail = (await states())[0].built?.stale
result.map_stale = ResolveMapSettings({}, await gb.GeneratedBasemapDefinitions()).basemaps.find(b => b.id === "zd_blank")?.generated
result.map_stale_variant = ResolveMapSettings({}, await gb.GeneratedBasemapDefinitions()).basemaps.find(b => b.id === "zd_blank_dark")?.generated
await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET built_with = $1::jsonb`, [JSON.stringify(original)])
// The stale record: when the inputs are the same, use the record's stale_reasons. If the master copy changes, recompute
result.stale_restored = (await states())[0].built?.stale
await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET stale_reasons = '["days"]'::jsonb`)
result.stale_cached = (await states())[0].built?.stale
// Replacing a master is detected on the GET /system/map side (states re-copies from files with EnsureRegionMasters)
const mapStale = async () => ResolveMapSettings({}, await gb.GeneratedBasemapDefinitions()).basemaps.find(b => b.id === "zd_blank")?.generated?.stale
const masterSha = (await su.query(`SELECT sha256 FROM ${SYSTEM_SCHEMA}.region_master_versions WHERE master_id = 'zd.area'`)).rows[0].sha256
await su.query(`UPDATE ${SYSTEM_SCHEMA}.region_master_versions SET sha256 = 'replaced' WHERE master_id = 'zd.area'`)
result.stale_master_replaced = await mapStale()
await su.query(`UPDATE ${SYSTEM_SCHEMA}.region_master_versions SET sha256 = $1 WHERE master_id = 'zd.area'`, [masterSha])
result.stale_master_back = await mapStale()

// ------------------------------------------------------------------ Cannot be built

mode = "error"
result.build_error = await build()
result.states_error = (await states())[0]
mode = "reject"
result.build_reject = await build()
result.states_reject = (await states())[0].build
mode = "ok"
// A stalled build in progress
await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_status = 'building', build_error = NULL, build_started_at = pg_catalog.clock_timestamp(),
    updated_at = pg_catalog.clock_timestamp() - interval '6 minutes'`)
result.states_lost = (await states())[0].build
check("served version is kept", (await states())[0].built?.tile_count === 10)

// For a tile-stage row nobody is watching (the api's heartbeat is stale and it was marked lost), reading the state polls tile-server's job once and continues
// (the host slept and the clock jumped, or the job being watched is gone). Redis settings do not exist yet, so no watching job is queued
const tilesRow = async (status: string, error: string | null, m: FakeMode) => {
    await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_status = $1, build_error = $2, build_stage = 'tiles', tile_job_uid = 'job1',
        build_progress = '{"tiles_done": 3, "tiles_total": 10, "step_started_at": "2026-11-11T00:00:00.000Z"}'::jsonb, build_started_at = pg_catalog.clock_timestamp(),
        updated_at = pg_catalog.clock_timestamp() - interval '6 minutes' WHERE basemap_id = 'zd_blank'`, [status, error])
    requests.length = 0
    polls = 1
    mode = m
    try {
        const s = (await states())[0]
        const row = (await su.query(`SELECT build_status, build_error, tile_job_uid, tile_url, tiles_elapsed_ms > 0 AS elapsed FROM ${SYSTEM_SCHEMA}.generated_basemaps WHERE basemap_id = 'zd_blank'`)).rows[0]
        return { build: s.build, built: !!s.built, row, requests: requests.map(r => `${r.method} ${r.path}`) }
    } finally {
        mode = "ok"
    }
}
result.unwatched_running = await tilesRow("building", null, "running")
check("an unwatched build still running on the tile-server stays building", (result.unwatched_running as { row: { build_status: string } }).row.build_status === "building")
result.lost_revived = await tilesRow("error", "lost: the build stopped without finishing", "running")
check("a lost build still running on the tile-server is revived", (result.lost_revived as { row: { build_status: string } }).row.build_status === "building")
result.lost_finished = await tilesRow("error", "lost: the build stopped without finishing", "ok")
check("a lost build finished on the tile-server is recorded", (result.lost_finished as { row: { tile_url: string | null, build_status: string | null } }).row.build_status === null)
result.lost_gone = await tilesRow("error", "lost: the build stopped without finishing", "gone")
result.lost_tile_error = await tilesRow("error", "lost: the build stopped without finishing", "error")
result.unwatched_gone = await tilesRow("building", null, "gone")
await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_status = NULL, build_error = NULL, build_stage = NULL, build_progress = NULL, tile_job_uid = NULL, build_started_at = NULL`)

// ------------------------------------------------------------------ Finished entries of the header's job frame

// Finished ones (success, failure) are shown until each admin clears them. With no row, only those that finished after the user was created are shown (an admin added later does not see them)
const OLD_ADMIN = "GBJO-BOLD-ADMN-0001", NEW_ADMIN = "GBJO-BNEW-ADMN-0002"
await su.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, created_at, role, provider, subject) VALUES
    ($1, pg_catalog.clock_timestamp() - interval '2 hours', 'admin', 'golden', 'old'), ($2, pg_catalog.clock_timestamp(), 'admin', 'golden', 'new')`, [OLD_ADMIN, NEW_ADMIN])
const jobsCall = (def: unknown, uid: string, data?: unknown) =>
    RunService(def, data === undefined ? {} : { data }, { userInfo: { user: { uid, role: "admin" } } })
        .then(r => ({ status: r.statusCode ?? 200, body: typeof r.body === "string" ? JSON.parse(r.body) : r.body }))
const jobsOf = async (uid: string) => ((await jobsCall(SystemService().get_jobs, uid)).body.rows[0].jobs as { key: string, status: string, error: string | null, finished_at: string | null }[])
    .map(j => ({ key: j.key, status: j.status, error: j.error, finished_at: typeof j.finished_at }))
await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_finished_at = pg_catalog.clock_timestamp() - interval '1 hour'`)
result.jobs_done = { old: await jobsOf(OLD_ADMIN), new: await jobsOf(NEW_ADMIN), no_user: (await serviceCall(SystemService().get_jobs, {})).body.rows[0].jobs }
await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_status = 'error', build_error = 'tile_build_failed: x', build_finished_at = pg_catalog.clock_timestamp()`)
result.jobs_error = { old: await jobsOf(OLD_ADMIN), new: await jobsOf(NEW_ADMIN) }
result.jobs_clear = {
    bad_body: (await jobsCall(SystemService().post_jobs, OLD_ADMIN, { clear: "x" })).status,
    // An unknown key is not recorded
    cleared: (await jobsCall(SystemService().post_jobs, OLD_ADMIN, { clear: ["generated_basemap:zd_blank", "zz:none"] })).body.rows[0].jobs,
    after: { old: await jobsOf(OLD_ADMIN), new: await jobsOf(NEW_ADMIN) },
    rows: (await su.query(`SELECT user_uid, job_key FROM ${SYSTEM_SCHEMA}.system_job_clears ORDER BY 1, 2`)).rows,
}
// If it finishes again after clearing, it is shown again
await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_status = NULL, build_error = NULL, build_finished_at = pg_catalog.clock_timestamp() + interval '1 second'`)
result.jobs_again = await jobsOf(OLD_ADMIN)
check("finished jobs show until cleared", (result.jobs_clear as { after: { old: unknown[] } }).after.old.length === 0 && (result.jobs_again as unknown[]).length === 1)
await su.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid IN ($1, $2)`, [OLD_ADMIN, NEW_ADMIN])
await su.query(`TRUNCATE ${SYSTEM_SCHEMA}.system_job_clears`)
await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET build_finished_at = NULL`)

// ------------------------------------------------------------------ Files for closed networks

// The names of the needed files and where to get them (per scenario)
// The api's environment memory varies by machine, so keep only whether a number is present
result.detail_files = JSON.parse(JSON.stringify(await serviceCall(SystemService().get_generated_basemaps, { path: ["detail_files"] }),
    (k, v) => k === "bytes" && typeof v === "number" ? "<number>" : v))
result.detail_files_bad_path = (await serviceCall(SystemService().get_generated_basemaps, { path: ["x"] })).status
// A scenario not used, a file not placed, and a body of the wrong shape (returned before moving the file). Without Redis settings it would be 503 first, so
// only the settings are written (it returns before this point, so it does not connect)
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: "127.0.0.1", port: 1, db: 15 }))
configHelper.Get("redis", true)
result.uploads_unknown_scenario = await reasonOf(() => gb.StartGeneratedBasemapBuild("zd_blank", { uploads: { "zz.none": ["x"] } }))
result.uploads_not_found = await reasonOf(() => gb.StartGeneratedBasemapBuild("zd_blank", { uploads: { "zd.county": ["not-an-upload"] } }))
result.uploads_bad_body = (await serviceCall(SystemService().post_generated_basemaps, { path: ["zd_blank", "build"], data: { uploads: "x" } })).status
result.jobs_end = (await serviceCall(SystemService().get_jobs, {})).body

// ------------------------------------------------------------------ End

await su.query(`TRUNCATE ${TABLES}`)
await su.end()
await Close()
server.close()

result.failures = failures
compareGolden(GOLDEN_PATH, result)
if (failures.length) {
    console.error("[GOLDEN] failures", failures)
    process.exit(1)
}
process.exit(0)
