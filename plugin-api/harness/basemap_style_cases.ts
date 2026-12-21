// Cases for region pack basemap styles (data/styles). The web UI serves files that pass the check from the same origin at
// /basemaps/<pack id>/, so name, kind and size are checked, as well as where the style fetches from (only https or files of the same pack).
// check.ts and gen.mjs (--styles-out) both use the same CheckBasemapStyleFile. That gen.mjs does not copy failures or non-regular files,
// and that it clears the previous contents, is checked by running it on a pack in a temp directory.
//
// With pack directories as arguments, also checks that those packs' data/styles files (generated) pass as they are.
//
//   cd api && npx tsx ../plugin-api/harness/basemap_style_cases.ts [<pack dir>...]
//   (npm run plugin:styles -- [<pack dir>...])
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CheckBasemapStyleFile, STYLE_FILE_MAX_BYTES } from "../index"

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** Pack id for the sample styles (files of the same pack under /basemaps/<id>/) */
const SAMPLE_ID = "xx"
const GEN = path.resolve(HERE, "../gen.mjs")

const FILES = ["base.json", "land.geojson"]
const style = (o: Record<string, unknown> = {}) => ({
    version: 8,
    sources: { v: { type: "vector", tiles: ["pmtiles://https://tiles.example.org/x/x.pmtiles/{z}/{x}/{y}"] } },
    glyphs: "https://fonts.example.org/glyphs/{fontstack}/{range}.pbf",
    layers: [{ id: "bg", type: "background", paint: { "background-color": "#fff" } }],
    ...o,
})
const src = (s: Record<string, unknown>) => style({ sources: { v: s } })
const layer = (paint: Record<string, unknown>) => style({ layers: [{ id: "x", type: "symbol", source: "v", "source-layer": "a", layout: paint }] })

const CASES: { name: string, pack?: string, file?: string, json: unknown, bytes?: number, files?: string[], ok: boolean, urls?: string[] }[] = [
    { name: "s1 ふつうのスタイル（pmtiles の中の https・書体）", json: style(), ok: true, urls: ["https://tiles.example.org/x/x.pmtiles/{z}/{x}/{y}", "https://fonts.example.org/glyphs/{fontstack}/{range}.pbf"] },
    { name: "s2 同じパックの GeoJSON", json: src({ type: "geojson", data: `/basemaps/${SAMPLE_ID}/land.geojson` }), ok: true },
    { name: "s3 その場の GeoJSON", json: src({ type: "geojson", data: { type: "FeatureCollection", features: [] } }), ok: true },
    { name: "s4 TileJSON の url・sprite の配列・ポート・クエリ", json: style({ sources: { v: { type: "raster", url: "https://a.example.org:8443/tiles.json?key=x" } }, sprite: [{ id: "a", url: "https://a.example.org/sprite" }] }), ok: true },
    { name: "s5 GeoJSON のファイル", file: "land.geojson", json: { type: "FeatureCollection", features: [] }, ok: true },
    // Fetch targets
    { name: "s6 http のタイル", json: src({ type: "vector", tiles: ["http://tiles.example.org/{z}/{x}/{y}.pbf"] }), ok: false },
    { name: "s7 pmtiles の中が http", json: src({ type: "vector", tiles: ["pmtiles://http://tiles.example.org/x.pmtiles/{z}/{x}/{y}"] }), ok: false },
    { name: "s8 IP アドレス（メタデータ）", json: src({ type: "vector", url: "https://169.254.169.254/latest/meta-data" }), ok: false },
    { name: "s9 localhost", json: src({ type: "vector", url: "https://localhost/x.json" }), ok: false },
    { name: "s10 スキームの無い //", json: src({ type: "vector", url: "//evil.example.com/x.json" }), ok: false },
    { name: "s11 相対パス", json: src({ type: "vector", url: "../x.json" }), ok: false },
    { name: "s12 同じオリジンの api", json: src({ type: "geojson", data: "/api/tables/1/rows" }), ok: false },
    { name: "s13 ほかのパックのファイル", json: src({ type: "geojson", data: "/basemaps/yy/land.geojson" }), ok: false },
    { name: "s14 data/styles に無いファイル", json: src({ type: "geojson", data: `/basemaps/${SAMPLE_ID}/missing.geojson` }), ok: false },
    { name: "s42 data/styles にあるが検査の対象でない名前（写さない .html）", json: src({ type: "geojson", data: `/basemaps/${SAMPLE_ID}/x.html` }), files: [...FILES, "x.html"], ok: false },
    { name: "s15 .. で出る", json: src({ type: "geojson", data: `/basemaps/${SAMPLE_ID}/../../api/x` }), ok: false },
    { name: "s16 mapbox:", json: src({ type: "vector", url: "mapbox://mapbox.streets" }), ok: false },
    { name: "s17 引用符", json: src({ type: "vector", url: "https://a.example.org/x\"y" }), ok: false },
    { name: "s18 空白", json: src({ type: "vector", url: "https://a.example.org/x y" }), ok: false },
    { name: "s19 タイルが文字列でない", json: src({ type: "vector", tiles: [{ url: "https://a.example.org/" }] }), ok: false },
    { name: "s20 image の source", json: src({ type: "image", url: "https://a.example.org/x.png", coordinates: [] }), ok: false },
    { name: "s21 video の source", json: src({ type: "video", urls: ["https://a.example.org/x.mp4"], coordinates: [] }), ok: false },
    { name: "s22 書体が http", json: style({ glyphs: "http://fonts.example.org/{fontstack}/{range}.pbf" }), ok: false },
    { name: "s23 書体に {range} が無い", json: style({ glyphs: "https://fonts.example.org/{fontstack}/0-255.pbf" }), ok: false },
    { name: "s24 sprite が data:", json: style({ sprite: "data:application/json,{}" }), ok: false },
    // Inside expressions, unknown fields
    { name: "s25 式の中の http", json: layer({ "text-field": ["concat", "http://evil.example.com/", ["get", "a"]] }), ok: false },
    { name: "s26 式の中の javascript:", json: layer({ "text-field": "javascript:alert(1)" }), ok: false },
    { name: "s27 式の中の https（同じ規則で通る）", json: layer({ "text-field": "https://a.example.org/" }), ok: true },
    { name: "s28 metadata の中の //", json: style({ metadata: { link: "//evil.example.com/" } }), ok: false },
    { name: "s29 URL に見えるキー", json: style({ metadata: { "https://evil.example.com/": 1 } }), ok: false },
    { name: "s30 知らない上の段のキー", json: style({ terrain: { source: "v" } }), ok: false },
    { name: "s31 version が 7", json: style({ version: 7 }), ok: false },
    { name: "s32 layers が無い", json: style({ layers: undefined }), ok: false },
    // Name, size, kind
    { name: "s33 名前に ..", file: "../x.json", json: style(), ok: false },
    { name: "s34 名前に大文字", file: "Base.json", json: style(), ok: false },
    { name: "s35 .html", file: "x.html", json: style(), ok: false },
    { name: "s36 .svg", file: "x.svg", json: style(), ok: false },
    { name: "s37 . で始まる", file: ".json", json: style(), ok: false },
    { name: "s38 スタイルが大きすぎる", json: style(), bytes: STYLE_FILE_MAX_BYTES.json + 1, ok: false },
    { name: "s39 GeoJSON が大きすぎる", file: "land.geojson", json: { type: "FeatureCollection", features: [] }, bytes: STYLE_FILE_MAX_BYTES.geojson + 1, ok: false },
    { name: "s40 GeoJSON でない（TopoJSON）", file: "land.geojson", json: { type: "Topology" }, ok: false },
    { name: "s41 配列", json: [style()], ok: false },
]
// Styles (generated) of the packs given as arguments pass as they are
for (const dir of process.argv.slice(2)) {
    const id = String((JSON.parse(readFileSync(path.join(dir, "kazamap-plugin.json"), "utf8")) as { id?: unknown }).id)
    const styles = path.join(dir, "data/styles")
    const files = existsSync(styles) ? readdirSync(styles).sort() : []
    if (!files.length) { console.warn("[BASEMAP_STYLES]", `${dir}: data/styles にファイルが無い`) }
    for (const name of files) {
        CASES.push({ name: `${id} ${name}`, pack: id, file: name, json: JSON.parse(readFileSync(path.join(styles, name), "utf8")), bytes: statSync(path.join(styles, name)).size, files, ok: true })
    }
}

const failures: string[] = []
for (const c of CASES) {
    const file = c.file ?? "base.json"
    const r = CheckBasemapStyleFile(c.pack ?? SAMPLE_ID, file, c.bytes ?? JSON.stringify(c.json).length, c.json, c.files ?? [...FILES, file])
    if ((r.error === null) !== c.ok) { failures.push(`${c.name}：期待 ${c.ok ? "通る" : "落ちる"}・${r.error === null ? "通った" : `落とした（${r.error}）`}`) }
    if (c.urls && JSON.stringify(r.urls) !== JSON.stringify(c.urls)) { failures.push(`${c.name}：urls ${JSON.stringify(r.urls)}`) }
}

// ---- gen.mjs --styles-out: copies only regular files that pass the check to <output>/<pack id>/, and clears the previous contents
const root = mkdtempSync(path.join(tmpdir(), "kz-styles-"))
try {
    const pack = path.join(root, "plugins/xx")
    mkdirSync(path.join(pack, "shared"), { recursive: true })
    mkdirSync(path.join(pack, "data/styles/sub"), { recursive: true })
    writeFileSync(path.join(pack, "kazamap-plugin.json"), JSON.stringify({ id: "xx", name: { en_US: "xx" }, version: "0.0.1", apiVersion: 1 }))
    writeFileSync(path.join(pack, "shared/index.ts"), "export default {}\n")
    const put = (name: string, v: unknown) => writeFileSync(path.join(pack, "data/styles", name), typeof v === "string" ? v : JSON.stringify(v))
    put("ok.json", style({ sources: { n: { type: "geojson", data: "/basemaps/xx/land.geojson" } } }))
    put("land.geojson", { type: "FeatureCollection", features: [] })
    put("bad.json", src({ type: "vector", url: "http://evil.example.com/x.json" }))
    put("broken.json", "{")
    put("x.html", "<script>alert(1)</script>")
    writeFileSync(path.join(pack, "data/styles/sub/inner.json"), JSON.stringify(style()))
    symlinkSync(path.join(pack, "data/styles/ok.json"), path.join(pack, "data/styles/link.json"))
    const out = path.join(root, "out")
    mkdirSync(path.join(out, "old"), { recursive: true })
    writeFileSync(path.join(out, "old/stale.json"), "{}")
    const log = execFileSync("node", [GEN, "--plugins", path.join(root, "plugins"), "--out", path.join(root, "shared/plugins.gen.ts"), "--styles-out", out], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    const all = (dir: string): string[] => existsSync(dir) ? readdirSync(dir).flatMap(n => statSync(path.join(dir, n)).isDirectory() ? all(path.join(dir, n)) : [path.relative(out, path.join(dir, n))]) : []
    const got = all(out).sort()
    const want = ["xx/land.geojson", "xx/ok.json"]
    if (JSON.stringify(got) !== JSON.stringify(want)) { failures.push(`gen.mjs --styles-out：写したもの ${JSON.stringify(got)}（期待 ${JSON.stringify(want)}）\n${log}`) }
} catch (e) {
    failures.push(`gen.mjs --styles-out を回せない：${(e as Error).message.split("\n").slice(0, 5).join(" ")}`)
} finally {
    rmSync(root, { recursive: true, force: true })
}

for (const f of failures) { console.error("[BASEMAP_STYLES] NG", f) }
console.log(`[BASEMAP_STYLES] スタイル ${CASES.length} 件・gen.mjs 1 件・NG ${failures.length}`)
process.exit(failures.length ? 1 : 0)
