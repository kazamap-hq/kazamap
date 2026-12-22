// Golden test for fonts added at run time (manager/fonts.ts and /system/fonts in service/system.ts).
//
// - What goes in: <fontstack>/<range>.pbf and a license zip. The id is custom_<first 8 digits of sha256>; Regular comes first; the display name is the input -> kazamap-font.json -> the first fontstack
// - kazamap-font.json: id, display name, the fontstacks to include with their order, license, version. A fontstack not written is not included
// - Rejected: zip slip (.. and absolute paths), deep nesting, disallowed names, a fontstack starting with ., no 0-255.pbf, empty, not a zip, limits on the number and size of pbf files,
//   a falsified listing size, the shape of kazamap-font.json, the same id, the same fontstack (inside the image or in another added font), no storage location
// - After a failure, nothing is left in storage (work directories, a half-written fontstack)
// - It is appended at the end of fonts in GET /system/map (ResolveMapSettings) and removed on delete; fonts inside the image cannot be deleted
// - Endpoints (/system/fonts): Content-Type, an oversized Content-Length, list, delete
//
//   cd api && npx tsx test/golden/fonts.ts
//
// No DB or Redis (storage is a temp directory).

import { mkdtempSync, readdirSync, rmSync, existsSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { writeFile } from "node:fs/promises"
import { zipSync, type Zippable } from "fflate"
import { compareGolden, packGoldenPath, RunService, setupConfig } from "./common"

setupConfig({})
const STORE = mkdtempSync(path.join(tmpdir(), "kazamap-golden-fonts-"))
process.env.FONT_STORE_DIR = STORE

const { DiscardSetupFonts, FontInstallFailure, InstallFontPack, InstallSetupFonts, InstalledFonts, ListFonts, NewSetupFontStage, ReadSetupFontUploads, RemoveInstalledFont, SweepFontStoreTemp } = await import("@src/manager/fonts")
const { ResolveMapSettings, default: SystemService } = await import("@src/service/system")
const { default: SetupService } = await import("@src/service/setup")

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = packGoldenPath(path.join(HERE, "fonts.golden.json"))
const WORK = mkdtempSync(path.join(tmpdir(), "kazamap-golden-fonts-zip-"))

// The zip holds local time, and the id is a hash of the zip: a local date keeps the id the same in every time zone
const MTIME = new Date(1980, 0, 1, 9, 0, 0)
const pbf = (n: number) => new Uint8Array(n).fill(7)
const zipOf = (files: Record<string, Uint8Array | string>): Uint8Array =>
    zipSync(Object.fromEntries(Object.entries(files).map(([name, data]) =>
        [name, [typeof data === "string" ? new TextEncoder().encode(data) : data, { mtime: MTIME }]])) as Zippable)

/** Rewrites the uncompressed size of the first entry in the central directory (a falsified listing) */
const lieSize = (zip: Uint8Array, size: number): Uint8Array => {
    const out = zip.slice()
    const v = new DataView(out.buffer)
    for (let i = 0; i + 4 <= out.length; i++) {
        if (v.getUint32(i, true) === 0x02014b50) { v.setUint32(i + 24, size, true); break }
    }
    return out
}

/** Rewrites the compressed size of the first entry in the central directory (a falsified amount to read before extracting) */
const lieCompressed = (zip: Uint8Array, size: number): Uint8Array => {
    const out = zip.slice()
    const v = new DataView(out.buffer)
    for (let i = 0; i + 4 <= out.length; i++) {
        if (v.getUint32(i, true) === 0x02014b50) { v.setUint32(i + 20, size, true); break }
    }
    return out
}

let n = 0
const install = async (zip: Uint8Array | string, label?: string) => {
    const file = path.join(WORK, `${++n}.zip`)
    await writeFile(file, zip)
    try {
        const m = await InstallFontPack(file, { label, uid: "GOLD-ADMIN" })
        return { ok: true, id: m.id, label: m.label, fonts: m.fonts, bytes: m.bytes, license: m.license, version: m.version, installed_by: m.installed_by }
    } catch (e) {
        if (e instanceof FontInstallFailure) { return { ok: false, reason: e.reason, message: e.message } }
        throw e
    }
}

/** The contents of storage (directories end with /; the manifest and fontstack files) */
const storeTree = (): string[] => {
    const walk = (dir: string, prefix: string): string[] => readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
        .flatMap(d => d.isDirectory() ? [`${prefix}${d.name}/`, ...walk(path.join(dir, d.name), `${prefix}${d.name}/`)] : [`${prefix}${d.name}`])
    return walk(STORE, "")
}

const base = {
    "Test Sans Bold/0-255.pbf": pbf(10),
    "Test Sans Regular/0-255.pbf": pbf(20),
    "Test Sans Regular/256-511.pbf": pbf(30),
    "LICENSE.txt": "Test license",
}

const result: Record<string, unknown> = {}

result.installs = {
    ok: await install(zipOf(base)),
    ok_label_input: await install(zipOf({ "Label Sans Regular/0-255.pbf": pbf(5), "Label Sans Regular/LICENSE": "own license" }), "Label Sans (input)"),
    ok_info: await install(zipOf({
        "kazamap-font.json": JSON.stringify({ id: "info_font", label: { ja_JP: "情報つき", en_US: "With info" }, fonts: ["Info Sans Bold"], license: "OFL-1.1", version: "1.0", source: "ignored" }),
        "Info Sans Regular/0-255.pbf": pbf(5),
        "Info Sans Bold/0-255.pbf": pbf(6),
        "__MACOSX/._x": "junk",
        "Info Sans Bold/.DS_Store": "junk",
    })),
    conflict_same_zip: await install(zipOf(base)),
    conflict_fontstack_added: await install(zipOf({ "Test Sans Regular/0-255.pbf": pbf(1) })),
    conflict_fontstack_image: await install(zipOf({ "Noto Sans Regular/0-255.pbf": pbf(1) })),
    conflict_id_image: await install(zipOf({ "kazamap-font.json": JSON.stringify({ id: "noto_sans" }), "Other Sans/0-255.pbf": pbf(1) })),
    zip_slip_parent: await install(zipOf({ "../evil/0-255.pbf": pbf(1), "A/0-255.pbf": pbf(1) })),
    zip_slip_absolute: await install(zipOf({ "/etc/0-255.pbf": pbf(1) })),
    deep_path: await install(zipOf({ "A/B/0-255.pbf": pbf(1) })),
    html_in_fontstack: await install(zipOf({ "A/0-255.pbf": pbf(1), "A/index.html": "<script>x</script>" })),
    pbf_js: await install(zipOf({ "A/0-255.pbf": pbf(1), "A/0-255.pbf.js": "x" })),
    root_file: await install(zipOf({ "A/0-255.pbf": pbf(1), "readme.md": "x" })),
    dot_fontstack: await install(zipOf({ ".installed/0-255.pbf": pbf(1) })),
    no_0_255: await install(zipOf({ "A/256-511.pbf": pbf(1) })),
    empty_zip: await install(zipOf({})),
    not_zip: await install("this is not a zip"),
    too_many_pbf: await install(zipOf(Object.fromEntries(Array.from({ length: 257 }, (_v, i) => [`A/${i * 256}-${i * 256 + 255}.pbf`, pbf(1)])))),
    pbf_too_large: await install(zipOf({ "A/0-255.pbf": pbf(4 * 1024 * 1024 + 1) })),
    // The number of entries in the listing (up to 10,000). Even Mac junk that would be skipped is counted (it stops at the EOCD count before reading the listing)
    too_many_entries: await install(zipOf({ "A/0-255.pbf": pbf(1), ...Object.fromEntries(Array.from({ length: 10_000 }, (_v, i) => [`__MACOSX/._${i}`, "x"])) })),
    trailing_space_fontstack: await install(zipOf({ "A /0-255.pbf": pbf(1) })),
    info_trailing_space_font: await install(zipOf({ "kazamap-font.json": JSON.stringify({ fonts: ["A "] }), "A/0-255.pbf": pbf(1) })),
    lying_size: await install(lieSize(zipOf({ "A/0-255.pbf": pbf(100000) }), 10)),
    lying_compressed_size: await install(lieCompressed(zipOf({ "A/0-255.pbf": pbf(100) }), 500 * 1024 * 1024)),
    info_not_json: await install(zipOf({ "kazamap-font.json": "{", "A/0-255.pbf": pbf(1) })),
    info_bad_id: await install(zipOf({ "kazamap-font.json": JSON.stringify({ id: "../x" }), "A/0-255.pbf": pbf(1) })),
    info_fonts_missing: await install(zipOf({ "kazamap-font.json": JSON.stringify({ fonts: ["B"] }), "A/0-255.pbf": pbf(1) })),
}
result.store_after_installs = storeTree()
result.map_fonts = ResolveMapSettings({}).fonts.map(f => ({ id: f.id, fonts: f.fonts }))
result.list = ListFonts().map(f => ({ id: f.id, origin: f.origin, fonts: f.fonts, bytes: f.bytes, license: f.license, version: f.version, installed_at: f.installed_at ? "<TIME>" : null }))

result.removes = {
    added: await RemoveInstalledFont("info_font"),
    again: await RemoveInstalledFont("info_font"),
    image: await RemoveInstalledFont("noto_sans"),
    bad_id: await RemoveInstalledFont("../x"),
}
result.store_after_removes = storeTree()
result.installed_after_removes = InstalledFonts().map(f => f.id)

// Endpoint (/system/fonts)
const service = SystemService()
const event = (body: Uint8Array | string, headers: Record<string, string>) =>
    Object.assign(Readable.from([Buffer.from(body)]), { headers, userInfo: { user: { uid: "GOLD-ADMIN", role: "admin" } } })
// ResponseJson makes rows an array
const row = (r: { body?: any }) => Array.isArray(r.body?.rows) ? r.body.rows[0] : r.body?.rows
const pick = (r: { statusCode?: number, body?: any }) => ({ status: r.statusCode ?? 200, reason: r.body?.reason ?? null, id: row(r)?.id ?? null })
const zipBody = zipOf({ "Api Sans Regular/0-255.pbf": pbf(3) })
result.service = {
    wrong_type: pick(await RunService(service.post_fonts, { queryString: {} }, event(zipBody, { "content-type": "multipart/form-data; boundary=x" }))),
    too_large_length: pick(await RunService(service.post_fonts, { queryString: {} }, event(zipBody, { "content-type": "application/zip", "content-length": String(600 * 1024 * 1024) }))),
    upload: pick(await RunService(service.post_fonts, { queryString: { label: "Api Sans" } }, event(zipBody, { "content-type": "application/zip" }))),
    upload_bad: pick(await RunService(service.post_fonts, { queryString: {} }, event(zipOf({ "../x/0-255.pbf": pbf(1) }), { "content-type": "application/octet-stream" }))),
    list: row(await RunService(service.get_fonts, {}, event("", {})))?.fonts?.map((f: { id: string, origin: string }) => `${f.origin}:${f.id}`) ?? null,
    delete_missing: pick(await RunService(service.delete_fonts, { path: ["nope"] }, event("", {}))),
}
const apiId = (result.service as { upload: { id: string | null } }).upload.id
result.service = { ...(result.service as object), delete_upload: pick(await RunService(service.delete_fonts, { path: [apiId ?? ""] }, event("", {}))) }
result.store_after_service = storeTree()

// Setup staging: read the token, install (success, a broken zip, an unknown token), nothing is left in staging after installing or discarding, and old staging is cleaned up
const { utimesSync } = await import("node:fs")
const stageOk = await NewSetupFontStage()
await writeFile(stageOk.file, zipOf({ "Setup Sans Regular/0-255.pbf": pbf(4) }))
const stageBad = await NewSetupFontStage()
await writeFile(stageBad.file, zipOf({ "../x/0-255.pbf": pbf(1) }))
const stageDrop = await NewSetupFontStage()
await writeFile(stageDrop.file, zipOf({ "Drop Sans/0-255.pbf": pbf(1) }))
const tokenShape = (t: string) => /^[0-9a-f]{32}$/.test(t)
let keepAliveTicks = 0
result.setup = {
    token_shape: [stageOk.token, stageBad.token, stageDrop.token].every(tokenShape),
    stage_inside_tmp: path.dirname(stageOk.file) === path.join(STORE, ".tmp"),
    read_uploads: ReadSetupFontUploads([
        { token: stageOk.token, label: "  Setup  " },
        { token: stageOk.token },
        { token: "../../etc/passwd" },
        { token: "ABCDEF0123456789abcdef0123456789" },
        "x",
        { token: stageBad.token, label: "" },
    ]).map(u => ({ token: u.token === stageOk.token ? "<OK>" : u.token === stageBad.token ? "<BAD>" : u.token, label: u.label ?? null })),
    read_not_array: ReadSetupFontUploads({ token: stageOk.token }),
    read_max: ReadSetupFontUploads(Array.from({ length: 20 }, (_v, i) => ({ token: i.toString(16).padStart(32, "0") }))).length,
    installs: (await InstallSetupFonts([{ token: stageOk.token, label: "Setup" }, { token: stageBad.token }, { token: "0".repeat(32) }], { keepAlive: { tick: () => { keepAliveTicks++ }, everyMs: 1 } }))
        .map(r => ({ token: r.token === stageOk.token ? "<OK>" : r.token === stageBad.token ? "<BAD>" : r.token, id: r.id ? "<ID>" : null, fonts: r.fonts, reason: r.reason })),
}
// While installing, keepAlive.tick is called, and stops when done (the comment lines of POST /setup's SSE)
{
    const ticksAtEnd = keepAliveTicks
    await new Promise(r => setTimeout(r, 30))
    result.setup_keep_alive = { ticked: ticksAtEnd > 0, stopped: keepAliveTicks === ticksAtEnd }
}
await DiscardSetupFonts([stageDrop.token, "../x"])
// Staging from 25 hours ago is removed the next time staging is created
const stageOld = await NewSetupFontStage()
await writeFile(stageOld.file, "old")
const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
utimesSync(stageOld.file, old, old)
const stageNew = await NewSetupFontStage()
await writeFile(stageNew.file, "new")
result.setup_tmp_after = readdirSync(path.join(STORE, ".tmp")).map(n => n === path.basename(stageOld.file) ? "<OLD>" : n === path.basename(stageNew.file) ? "<NEW>" : n).sort()
await DiscardSetupFonts([stageNew.token])
// Cleaning leftover .tmp (at startup and right after setup finishes): work is removed only if older than 1 hour; staging is all removed if setupDone. Names of a different shape are not touched
{
    const { mkdirSync } = await import("node:fs")
    const tmp = path.join(STORE, ".tmp")
    const hours = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000)
    mkdirSync(path.join(tmp, "install-00000000000000aa", "X"), { recursive: true })
    utimesSync(path.join(tmp, "install-00000000000000aa"), hours(2), hours(2))
    writeFileSync(path.join(tmp, "upload-00000000000000bb"), "old")
    utimesSync(path.join(tmp, "upload-00000000000000bb"), hours(2), hours(2))
    writeFileSync(path.join(tmp, "upload-00000000000000cc"), "fresh")
    writeFileSync(path.join(tmp, `setup-${"c".repeat(32)}.zip`), "fresh")
    writeFileSync(path.join(tmp, "keep.txt"), "other")
    utimesSync(path.join(tmp, "keep.txt"), hours(48), hours(48))
    await SweepFontStoreTemp({ setupDone: false })
    const unconfigured = readdirSync(tmp).sort()
    await SweepFontStoreTemp({ setupDone: true })
    result.sweep_tmp = { unconfigured, configured: readdirSync(tmp).sort() }
    for (const name of readdirSync(tmp)) { rmSync(path.join(tmp, name), { recursive: true, force: true }) }
}
// Even if the manifest cache is stale, install and delete re-read the manifest (so a font installed just before is not missed and its pbf not deleted, on storage with coarse modification times)
{
    const { statSync: statOf, utimesSync: setTimes } = await import("node:fs")
    const dir = path.join(STORE, ".installed")
    // Make the modification time exactly on the second before building the cache, and restore the same time after installing (the same as installing twice within one second on storage with 1-second granularity)
    const coarse = new Date(Math.floor(statOf(dir).mtimeMs / 1000) * 1000)
    setTimes(dir, coarse, coarse)
    InstalledFonts()
    const first = await install(zipOf({ "kazamap-font.json": JSON.stringify({ id: "stale_a" }), "Stale Sans/0-255.pbf": pbf(11) }))
    setTimes(dir, coarse, coarse)
    const second = await install(zipOf({ "kazamap-font.json": JSON.stringify({ id: "stale_b" }), "Stale Sans/0-255.pbf": pbf(22) }))
    const kept = statOf(path.join(STORE, "Stale Sans", "0-255.pbf")).size
    setTimes(dir, coarse, coarse)
    const removed = await RemoveInstalledFont("stale_a")
    result.stale_cache = { first: first.ok, second: { ok: second.ok, reason: (second as { reason?: string }).reason ?? null }, kept_pbf_bytes: kept, removed, dir_left: existsSync(path.join(STORE, "Stale Sans")) }
}
const setupInstalled = InstalledFonts().find(f => f.fonts.includes("Setup Sans Regular"))
result.setup_installed = setupInstalled ? { label: setupInstalled.label, fonts: setupInstalled.fonts } : null
if (setupInstalled) { await RemoveInstalledFont(setupInstalled.id) }
result.store_after_setup = storeTree()

// The setup endpoint (/setup/fonts): open to guests only while unconfigured (no redis.yaml in CONFIG_DIR = unconfigured). It stages and returns a token, and does not put anything in the distributed location
const setup = SetupService()
const guest = (body: Uint8Array | string, headers: Record<string, string>) => Object.assign(Readable.from([Buffer.from(body)]), { headers, userInfo: {} })
const setupUpload = await RunService(setup.post_fonts, {}, guest(zipBody, { "content-type": "application/zip" }))
const setupToken: string | null = row(setupUpload)?.token ?? null
result.setup_service = {
    get_unconfigured: { status: (await RunService(setup.get_fonts, {}, guest("", {}))).statusCode ?? 200, available: row(await RunService(setup.get_fonts, {}, guest("", {})))?.available ?? null },
    upload: { status: setupUpload.statusCode ?? 200, token: setupToken && /^[0-9a-f]{32}$/.test(setupToken) ? "<TOKEN>" : setupToken, bytes: row(setupUpload)?.bytes === zipBody.length },
    wrong_type: pick(await RunService(setup.post_fonts, {}, guest(zipBody, { "content-type": "text/plain" }))),
    too_large_length: pick(await RunService(setup.post_fonts, {}, guest(zipBody, { "content-type": "application/zip", "content-length": String(600 * 1024 * 1024) }))),
    staged_not_served: storeTree().filter(n => !n.startsWith(".tmp/") && n !== ".tmp/"),
}
await DiscardSetupFonts(setupToken ? [setupToken] : [])
// Setup finished while receiving (redis.yaml is placed when the body starts being read): 409, and nothing is left in staging
const finishDuringUpload = Object.assign(Readable.from((function* () {
    writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), "host: localhost\n")
    yield Buffer.from(zipBody)
})()), { headers: { "content-type": "application/zip" }, userInfo: {} })
result.setup_finished_during_upload = {
    status: (await RunService(setup.post_fonts, {}, finishDuringUpload)).statusCode ?? 200,
    tmp_left: storeTree().filter(n => n.startsWith(".tmp/setup-")),
}
result.setup_service_configured = {
    get: (await RunService(setup.get_fonts, {}, guest("", {}))).statusCode ?? 200,
    post: (await RunService(setup.post_fonts, {}, guest(zipBody, { "content-type": "application/zip" }))).statusCode ?? 200,
}
result.store_after_setup_service = storeTree()

// No storage location (no FONT_STORE_DIR)
delete process.env.FONT_STORE_DIR
result.store_unavailable = await install(zipOf(base))
result.setup_store_unavailable = await NewSetupFontStage().then(() => "staged", e => e instanceof FontInstallFailure ? e.reason : String(e))
result.setup_install_store_unavailable = (await InstallSetupFonts([{ token: "0".repeat(32) }])).map(r => r.reason)
result.map_fonts_without_store = ResolveMapSettings({}).fonts.map(f => f.id)

rmSync(WORK, { recursive: true, force: true })
rmSync(STORE, { recursive: true, force: true })
if (existsSync(STORE)) { throw new Error("store not removed") }
compareGolden(GOLDEN_PATH, result)
process.exit(0)
