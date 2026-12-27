// Golden test for putting ready-made blank basemaps in place and describing the served one (api side; the tile-server side is in tile_basemaps.ts).
// The whole path runs: the service functions, the BullMQ job, the fetch rules (only the transport is replaced, nothing goes outside) and a fake tile-server that
// checks the received file with the tile-server's own CheckBasemapPmtiles.
// - prebuilt: redirects of github.com releases, retry, wrong sha256 / size / basemap, a redirect to another host, import.scenario_fetch: false
// - files: uploads of another user, a description that cannot be used (the uploads stay), the accepted pair
// - setup: which values of generated_basemaps are read, and that the stage is import from the moment the request is accepted
// - what is recorded: the inputs of the package (staleness), origin; the previous version stays after a failure
// - package: the description of an imported version keeps its origin; import -> package -> import gives the same package
//
//   cd api && npx tsx test/golden/basemap_import.ts
//
// Uses the golden DB and Redis (GOLDEN_SUPERUSER_URL, GOLDEN_REDIS_URL).

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import _ from "ansuko"
import yaml from "js-yaml"
import pg from "pg"
import type { BasemapPackage } from "kazamap-shared/types/basemap_package"
import { CheckBasemapPmtiles } from "../../../tile-server/src/manager/basemap_check"
import { META, gz, pmtiles } from "./basemap_fixture"
import { compareGolden, RunService, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig, TEST_USER_UID } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } }
const result: Record<string, unknown> = {}
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")

const TEMP_ROOT = mkdtempSync(path.join(tmpdir(), "kazamap-golden-bi-"))
process.env.INGEST_TEMP_DIR = TEMP_ROOT
setupConfig({ tile_server_endpoint: "/tiles" })
const configDir = process.env.CONFIG_DIR!
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0) }))

// ------------------------------------------------------------------ Fake tile-server: keeps the last accepted file

let served: { info: Record<string, unknown>, sha256: string } | null = null
let tileMode: "ok" | "running" = "ok"
let puts = 0
const server = createServer(async (req, res) => {
    const json = (status: number, v: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)) }
    if (req.headers.authorization !== "Bearer golden-key") { return json(401, {}) }
    if (req.method === "GET" && req.url === "/basemaps/zd_blank/info") { return served ? json(200, { rows: [served.info] }) : json(404, { reason: "not_found" }) }
    if (req.method !== "PUT" || req.url !== "/basemaps/zd_blank/file" || req.headers["content-type"] !== "application/vnd.pmtiles") { return json(404, { reason: "not_found" }) }
    puts++
    const chunks: Buffer[] = []
    for await (const c of req) { chunks.push(c as Buffer) }
    if (tileMode === "running") { return json(409, { reason: "basemap_build_running", message: "x" }) }
    const body = Buffer.concat(chunks)
    const expected = JSON.parse(Buffer.from(String(req.headers["x-basemap-file"]), "base64url").toString("utf8"))
    const file = path.join(TEMP_ROOT, "received.pmtiles")
    writeFileSync(file, body)
    const reason = await CheckBasemapPmtiles(file, { ...expected, basemap_id: "zd_blank" })
    if (reason) { return json(422, { reason: "basemap_file_invalid", message: reason }) }
    served = { info: expected, sha256: sha(body) }
    json(200, { rows: [{ job_uid: "job1", status: "active", tile_url: "/basemaps/zd_blank/latest.pmtiles", tile_count: expected.tile_count, bytes: expected.bytes }] })
})
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-key"

const su = new pg.Client({ connectionString: SUPERUSER_URL })
await su.connect()
const TABLES = ["region_masters", "region_master_versions", "generated_basemaps"].map(t => `${SYSTEM_SCHEMA}.${t}`).join(", ")
await su.query(`TRUNCATE ${TABLES}`)

const registry = await import("kazamap-shared/plugin/registry")
const { SetFetchTransport } = await import("../../src/manager/ingest/safe_fetch")
const { SetScenarioFetchRetryDelays } = await import("../../src/manager/ingest/scenario_fetch")
const { UploadDir } = await import("../../src/manager/ingest/upload")
const { CloseGeneratedBasemapQueue, GeneratedBasemapStates, ReadSetupGeneratedBasemaps } = await import("../../src/manager/generated_basemaps")
const SystemService = (await import("../../src/service/system")).default()
const { Close } = await import("kazamap-shared/helpers/db")
const configHelper = await import("kazamap-shared/helpers/config")

// ------------------------------------------------------------------ Two ready-made versions and the pack

const URL_V1 = "https://github.com/zd/basemaps/releases/download/v1/zd_blank.json"
const LAYER_DEFS = [{ id: "state", master: "zd.area", level: "state", kind: "polygon" }, { id: "label", master: "zd.area", level: "state", kind: "point" }]
const makePackage = (tiles: number, change: Partial<BasemapPackage> = {}, metadata: object = { ...META, name: "zd_blank" }) => {
    const file = pmtiles({ tiles, metadata: gz(metadata) })
    const pkg: BasemapPackage = {
        format: "kazamap-basemap", version: 1, basemap_id: "zd_blank", file: "zd_blank-1.pmtiles", sha256: sha(file), bytes: file.length, tile_count: tiles, min_zoom: 0, max_zoom: 14,
        layers: ["state", "label"],
        built_with: { definition: sha(JSON.stringify(LAYER_DEFS)), masters: { "zd.area": { sha256: sha("an older master"), as_of: "2025-01-01" } }, details: {}, days: { state: "2026-01-01", label: "2026-01-01" } },
        built_at: "2026-01-02T03:04:05.000Z", attribution: "zd", generator: { kazamap: "0.0.9", pack: { id: "zd", version: "0.0.1" } },
        ...change,
    }
    return { file, pkg, text: JSON.stringify(pkg) }
}
const v1 = makePackage(1)
const v2 = makePackage(2, { built_at: "2026-02-02T00:00:00.000Z" })

const packDir = path.join(TEMP_ROOT, "zd")
mkdirSync(path.join(packDir, "data", "masters"), { recursive: true })
mkdirSync(path.join(packDir, "data", "basemaps"), { recursive: true })
const twkb = (await su.query("SELECT pg_catalog.encode(public.ST_AsTWKB(public.ST_Multi(public.ST_MakeEnvelope(0, 0, 1, 1, 4326)), 6), 'base64') AS g")).rows[0].g as string
writeFileSync(path.join(packDir, "data", "masters", "zd.jsonl"), JSON.stringify({ level: "state", code: "01", name: { en_US: "A" }, geometry: twkb }) + "\n")
writeFileSync(path.join(packDir, "data", "basemaps", "zd_blank.json"), JSON.stringify({ version: 8, sources: { kazamap: { type: "vector" } }, layers: [{ id: "s", type: "line", source: "kazamap", "source-layer": "state" }] }))
const usePack = (prebuilt: object | null) => {
    const label = { en_US: "zd" }
    const loaded = registry.UsePluginModules([{
        manifest: { id: "zd", apiVersion: 1, version: "0.0.2", name: label, license: "Apache-2.0", recommended: { locale: "en_US" } },
        dir: packDir,
        pack: {
            masters: [{ id: "zd.area", label, levels: [{ id: "state", label }], file: "data/masters/zd.jsonl", source: { name: label, license: "CC0", attribution: "zd", asOf: "2026-01-01" } }],
            generatedBasemaps: [{ id: "zd_blank", label, attribution: "zd now", tone: "light", uses: ["view"], style: "data/basemaps/zd_blank.json", layers: LAYER_DEFS, ...prebuilt ? { prebuilt } : {} }],
        },
    }] as never)
    if (loaded.failures.length) { console.error(loaded.failures); throw new Error("the pack does not load") }
    registry.UseActiveRegions(() => null)
}
const prebuiltOf = (v: typeof v1, change: object = {}) => ({ url: URL_V1, sha256: sha(v.text), bytes: v.file.length, ...change })

// ------------------------------------------------------------------ Transport (path -> answers in order; the last one repeats)

type Answer = { status: number, body?: Buffer | string, location?: string }
let answers: Record<string, Answer[]> = {}
let fetched: string[] = []
SetFetchTransport(async url => {
    fetched.push(`${url.host}${url.pathname}`)
    const list = answers[`${url.host}${url.pathname}`] ?? [{ status: 404 }]
    const a = list.length > 1 ? list.shift()! : list[0]
    return new Response(a.body === undefined ? null : new Uint8Array(Buffer.from(a.body)), { status: a.status, headers: a.location ? { location: a.location } : {} })
})
SetScenarioFetchRetryDelays([1, 1])
/** The way github.com serves release files: a redirect to another host */
const release = (v: { file: Buffer, text: string }, assets = "release-assets.githubusercontent.com"): Record<string, Answer[]> => ({
    "github.com/zd/basemaps/releases/download/v1/zd_blank.json": [{ status: 302, location: `https://${assets}/a` }],
    "github.com/zd/basemaps/releases/download/v1/zd_blank-1.pmtiles": [{ status: 302, location: `https://${assets}/b` }],
    [`${assets}/a`]: [{ status: 200, body: v.text }],
    [`${assets}/b`]: [{ status: 200, body: v.file }],
})

// ------------------------------------------------------------------ Helpers

const event = { userInfo: { user: { uid: TEST_USER_UID, role: "admin" } } }
const call = async (def: unknown, params: Record<string, unknown>) => {
    const r = await RunService(def, params, event)
    const body = typeof r.body === "string" ? JSON.parse(r.body) : r.body
    return { status: r.statusCode ?? 200, body }
}
const row = async () => (await su.query(`SELECT build_status, build_stage, build_error, tile_url, tile_count, built_with, origin, tiles_elapsed_ms, build_finished_at FROM ${SYSTEM_SCHEMA}.generated_basemaps WHERE basemap_id = 'zd_blank'`)).rows[0]
/** Requests an import and waits for its job. The answer is returned as it is when it was not accepted. */
const doImport = async (data: unknown) => {
    fetched = []
    const r = await call(SystemService.post_generated_basemaps, { path: ["zd_blank", "import"], data })
    if (r.status !== 202) { return { status: r.status, reason: r.body?.reason ?? null, message: r.body?.message ?? null } }
    check("the stage of an accepted import is import", (await row()).build_stage === "import")
    for (let i = 0; i < 200; i++) {
        const now = await row()
        if (now.build_status !== "building") { return { status: r.status, build_status: now.build_status, build_error: now.build_error, tile_count: now.tile_count, fetched } }
        await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error("the import did not finish")
}
const state = async () => {
    const s = (await GeneratedBasemapStates())[0]
    return { built: s.built && { ...s.built, built_at: typeof s.built.built_at }, build: s.build && _.pick(s.build, ["status", "stage", "error"]), prebuilt: s.prebuilt, tiles_seconds: s.estimate.tiles_seconds }
}
let uploadCount = 0
/** Places a finished upload in the tus storage */
const upload = (name: string, body: Buffer | string, uid = TEST_USER_UID): string => {
    const id = `GOLD-BIMP-FILE-${String(++uploadCount).padStart(4, "0")}`
    mkdirSync(UploadDir(), { recursive: true })
    const data = Buffer.from(body)
    writeFileSync(path.join(UploadDir(), id), data)
    writeFileSync(path.join(UploadDir(), `${id}.json`), JSON.stringify({ id, size: data.length, offset: 0, metadata: { filename: name, kz_user: uid } }))
    return id
}
const files = (v: { file: Buffer | string, text: string }, uid?: string) => ({ description: upload("zd_blank.json", v.text, uid), pmtiles: upload("zd_blank.pmtiles", v.file, uid) })
const packageOf = async () => call(SystemService.get_generated_basemaps, { path: ["zd_blank", "package"] })
/** What is left in the temporary directories */
const leftovers = () => ["generated_basemap_downloads", "generated_basemap_uploads"].flatMap(d => existsSync(path.join(TEMP_ROOT, d)) ? readdirSync(path.join(TEMP_ROOT, d)) : [])

try {
    // ------------------------------------------------------------------ Requests that are not accepted
    usePack(null)
    result["package before anything is built"] = _.pick((await packageOf()).body, ["reason"])
    result["no ready-made version in the pack"] = { ...await doImport({ source: "prebuilt" }), state: await state() }
    usePack(prebuiltOf(v1))
    result["request shape"] = {
        none: (await doImport(undefined)).status,
        unknown_source: (await doImport({ source: "url", url: "https://example.com/" })).status,
        prebuilt_with_uploads: (await doImport({ source: "prebuilt", uploads: {} })).status,
        files_without_uploads: (await doImport({ source: "files" })).status,
        ids_not_strings: (await doImport({ source: "files", uploads: { description: ["a"], pmtiles: "b" } })).status,
        unknown_basemap: (await call(SystemService.post_generated_basemaps, { path: ["zz_none", "import"], data: { source: "prebuilt" } })).status,
        unknown_action: (await call(SystemService.post_generated_basemaps, { path: ["zd_blank", "drop"], data: {} })).status,
    }
    const writeApp = (change: object) => {
        const p = path.join(configDir, "app.yaml")
        writeFileSync(p, yaml.dump({ ...yaml.load(readFileSync(p, "utf8")) as object, ...change }))
        configHelper.Get("app", true)
    }
    writeApp({ import: { scenario_fetch: false } })
    result["downloads turned off"] = { ...await doImport({ source: "prebuilt" }), prebuilt: (await state()).prebuilt }
    writeApp({ import: {} })
    result["generated_basemaps of the setup request"] = {
        "both forms": ReadSetupGeneratedBasemaps(["a", { id: "b", source: "prebuilt" }]),
        "the first of the same id": ReadSetupGeneratedBasemaps([{ id: "a", source: "prebuilt" }, "a"]),
        "other shapes are left out": ReadSetupGeneratedBasemaps([null, 1, ["a"], {}, { id: "a" }, { id: "a", source: "url" }, { id: 1, source: "prebuilt" }]),
        "not a list": [undefined, null, "a", { id: "a", source: "prebuilt" }].map(ReadSetupGeneratedBasemaps),
        "at most": ReadSetupGeneratedBasemaps(Array.from({ length: 30 }, (_v, i) => `b${i}`)).length,
    }

    // ------------------------------------------------------------------ Downloads
    answers = release(v1)
    answers["release-assets.githubusercontent.com/b"].unshift({ status: 503 })
    result["prebuilt"] = await doImport({ source: "prebuilt" })
    check("the downloaded file is the one served", served?.sha256 === v1.pkg.sha256)
    result["prebuilt: recorded"] = { row: _.omit(await row(), ["build_finished_at"]), state: await state() }

    const failing = async (v: typeof v1, a: Record<string, Answer[]>, prebuilt: object = {}) => {
        usePack(prebuiltOf(v, prebuilt))
        answers = a
        const before = puts
        return { ...await doImport({ source: "prebuilt" }), sent: puts - before }
    }
    const wrongId = makePackage(2, { basemap_id: "zz_blank" })
    const withAttribution = makePackage(2, {}, { ...META, name: "zd_blank", attribution: "<img src=x onerror=alert(1)>" })
    result["prebuilt: failures"] = {
        "description changed at the source": await failing(v2, release({ ...v2, text: `${v2.text} ` })),
        "size differs from the pack": await failing(v2, release(v2), { bytes: v2.file.length + 1 }),
        "description of another basemap": await failing(wrongId, release(wrongId)),
        "PMTiles changed at the source": await failing(v2, release({ ...v2, file: v1.file })),
        "PMTiles longer than described": await failing(v2, release({ ...v2, file: Buffer.concat([v2.file, Buffer.alloc(10)]) })),
        "metadata the tile-server does not accept": await failing(withAttribution, release(withAttribution)),
        "redirect to a host that is not allowed": await failing(v2, release(v2, "evil.example.com")),
        "not found": await failing(v2, {}),
    }
    tileMode = "running"
    result["prebuilt: the tile-server is building"] = await failing(v2, release(v2))
    tileMode = "ok"
    const afterFailures = await row()
    check("the previous version stays after failures", served?.sha256 === v1.pkg.sha256 && Number(afterFailures.tile_count) === 1 && _.isEqual(afterFailures.origin.built_at, v1.pkg.built_at))
    result["after failures"] = await state()

    // ------------------------------------------------------------------ Handed-over files
    const others = files(v2, "GOLD-TEST-USER-0002")
    const mismatched = files({ ...v2, file: v1.file.subarray(1) })
    const notJson = files({ ...v2, text: "{" })
    result["files: not accepted"] = {
        "uploads of another user": await doImport({ source: "files", uploads: others }),
        "size differs": await doImport({ source: "files", uploads: mismatched }),
        "not a description": await doImport({ source: "files", uploads: notJson }),
        "the same upload twice": await doImport({ source: "files", uploads: { description: notJson.description, pmtiles: notJson.description } }),
        "the uploads stay": [...Object.values(mismatched), ...Object.values(notJson)].every(id => existsSync(path.join(UploadDir(), id))),
    }
    const pair = files(v2)
    // The time the last build took stays as the estimate of the next one
    await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET tiles_elapsed_ms = 5000`)
    result["files"] = await doImport({ source: "files", uploads: pair })
    check("the handed-over file is the one served", served?.sha256 === v2.pkg.sha256)
    result["files: recorded"] = { origin: (await row()).origin, tiles_seconds: (await state()).tiles_seconds, "the uploads are gone": Object.values(pair).every(id => !existsSync(path.join(UploadDir(), id))) }

    // ------------------------------------------------------------------ Description of the served version
    const exported = await packageOf()
    result["package"] = { status: exported.status, ...exported.body?.rows?.[0], package: _.omit(exported.body?.rows?.[0]?.package, ["sha256"]) }
    const again = { file: v2.file, text: JSON.stringify(exported.body?.rows?.[0]?.package) }
    result["package: imported again"] = (await doImport({ source: "files", uploads: files(again) })).build_status
    check("the package is the same after another round", _.isEqual((await packageOf()).body, exported.body))
    // Built here: the origin is this kazamap. A version recorded before origins were kept is described as built here
    await su.query(`UPDATE ${SYSTEM_SCHEMA}.generated_basemaps SET origin = NULL`)
    const old = (await packageOf()).body?.rows?.[0]?.package as BasemapPackage | undefined
    result["package: without an origin"] = { generator: old?.generator, "built_at is that of the record": old?.built_at !== v2.pkg.built_at }
    served = { ...served!, info: { ...served!.info, tile_count: 99 } }
    result["package: the tile-server serves something else"] = await packageOf().then(r => ({ status: r.status, reason: r.body?.reason }))
    served = null
    result["package: the tile-server serves nothing"] = await packageOf().then(r => ({ status: r.status, reason: r.body?.reason }))

    result["left in the temporary directories"] = leftovers()
} finally {
    SetFetchTransport(null)
    SetScenarioFetchRetryDelays(null)
    await su.query(`TRUNCATE ${TABLES}`)
    await su.end()
    await CloseGeneratedBasemapQueue()
    await Close()
    server.close()
}

result.failures = failures
compareGolden(path.join(HERE, "basemap_import.golden.json"), result)
if (failures.length) { console.error("[GOLDEN] failures", failures) }
process.exit(failures.length ? 1 : process.exitCode ?? 0)
