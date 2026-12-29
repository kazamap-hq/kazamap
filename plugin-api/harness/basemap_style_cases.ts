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
    { name: "s1 ordinary style (https inside pmtiles, fonts)", json: style(), ok: true, urls: ["https://tiles.example.org/x/x.pmtiles/{z}/{x}/{y}", "https://fonts.example.org/glyphs/{fontstack}/{range}.pbf"] },
    { name: "s2 GeoJSON in the same pack", json: src({ type: "geojson", data: `/basemaps/${SAMPLE_ID}/land.geojson` }), ok: true },
    { name: "s3 inline GeoJSON", json: src({ type: "geojson", data: { type: "FeatureCollection", features: [] } }), ok: true },
    { name: "s4 TileJSON url, sprite array, port, query", json: style({ sources: { v: { type: "raster", url: "https://a.example.org:8443/tiles.json?key=x" } }, sprite: [{ id: "a", url: "https://a.example.org/sprite" }] }), ok: true },
    { name: "s5 GeoJSON file", file: "land.geojson", json: { type: "FeatureCollection", features: [] }, ok: true },
    // Fetch targets
    { name: "s6 http tiles", json: src({ type: "vector", tiles: ["http://tiles.example.org/{z}/{x}/{y}.pbf"] }), ok: false },
    { name: "s7 http inside pmtiles", json: src({ type: "vector", tiles: ["pmtiles://http://tiles.example.org/x.pmtiles/{z}/{x}/{y}"] }), ok: false },
    { name: "s8 IP address (metadata)", json: src({ type: "vector", url: "https://169.254.169.254/latest/meta-data" }), ok: false },
    { name: "s9 localhost", json: src({ type: "vector", url: "https://localhost/x.json" }), ok: false },
    { name: "s10 // without a scheme", json: src({ type: "vector", url: "//evil.example.com/x.json" }), ok: false },
    { name: "s11 relative path", json: src({ type: "vector", url: "../x.json" }), ok: false },
    { name: "s12 api on the same origin", json: src({ type: "geojson", data: "/api/tables/1/rows" }), ok: false },
    { name: "s13 another pack's file", json: src({ type: "geojson", data: "/basemaps/yy/land.geojson" }), ok: false },
    { name: "s14 file not in data/styles", json: src({ type: "geojson", data: `/basemaps/${SAMPLE_ID}/missing.geojson` }), ok: false },
    { name: "s42 in data/styles, but a name the check does not cover (.html, not copied)", json: src({ type: "geojson", data: `/basemaps/${SAMPLE_ID}/x.html` }), files: [...FILES, "x.html"], ok: false },
    { name: "s15 escapes with ..", json: src({ type: "geojson", data: `/basemaps/${SAMPLE_ID}/../../api/x` }), ok: false },
    { name: "s16 mapbox:", json: src({ type: "vector", url: "mapbox://mapbox.streets" }), ok: false },
    { name: "s17 quote", json: src({ type: "vector", url: "https://a.example.org/x\"y" }), ok: false },
    { name: "s18 space", json: src({ type: "vector", url: "https://a.example.org/x y" }), ok: false },
    { name: "s19 tiles are not strings", json: src({ type: "vector", tiles: [{ url: "https://a.example.org/" }] }), ok: false },
    { name: "s20 image source", json: src({ type: "image", url: "https://a.example.org/x.png", coordinates: [] }), ok: false },
    { name: "s21 video source", json: src({ type: "video", urls: ["https://a.example.org/x.mp4"], coordinates: [] }), ok: false },
    { name: "s22 http glyphs", json: style({ glyphs: "http://fonts.example.org/{fontstack}/{range}.pbf" }), ok: false },
    { name: "s23 glyphs without {range}", json: style({ glyphs: "https://fonts.example.org/{fontstack}/0-255.pbf" }), ok: false },
    { name: "s24 data: sprite", json: style({ sprite: "data:application/json,{}" }), ok: false },
    // Inside expressions, unknown fields
    { name: "s25 http in an expression", json: layer({ "text-field": ["concat", "http://evil.example.com/", ["get", "a"]] }), ok: false },
    { name: "s26 javascript: in an expression", json: layer({ "text-field": "javascript:alert(1)" }), ok: false },
    { name: "s27 https in an expression (passes by the same rule)", json: layer({ "text-field": "https://a.example.org/" }), ok: true },
    { name: "s28 // in metadata", json: style({ metadata: { link: "//evil.example.com/" } }), ok: false },
    { name: "s29 key that looks like a URL", json: style({ metadata: { "https://evil.example.com/": 1 } }), ok: false },
    { name: "s30 unknown top-level key", json: style({ terrain: { source: "v" } }), ok: false },
    { name: "s31 version is 7", json: style({ version: 7 }), ok: false },
    { name: "s32 no layers", json: style({ layers: undefined }), ok: false },
    // Name, size, kind
    { name: "s33 .. in the name", file: "../x.json", json: style(), ok: false },
    { name: "s34 uppercase in the name", file: "Base.json", json: style(), ok: false },
    { name: "s35 .html", file: "x.html", json: style(), ok: false },
    { name: "s36 .svg", file: "x.svg", json: style(), ok: false },
    { name: "s37 starts with .", file: ".json", json: style(), ok: false },
    { name: "s38 style too large", json: style(), bytes: STYLE_FILE_MAX_BYTES.json + 1, ok: false },
    { name: "s39 GeoJSON too large", file: "land.geojson", json: { type: "FeatureCollection", features: [] }, bytes: STYLE_FILE_MAX_BYTES.geojson + 1, ok: false },
    { name: "s40 not GeoJSON (TopoJSON)", file: "land.geojson", json: { type: "Topology" }, ok: false },
    { name: "s41 array", json: [style()], ok: false },
]
// Styles (generated) of the packs given as arguments pass as they are
for (const dir of process.argv.slice(2)) {
    const id = String((JSON.parse(readFileSync(path.join(dir, "kazamap-plugin.json"), "utf8")) as { id?: unknown }).id)
    const styles = path.join(dir, "data/styles")
    const files = existsSync(styles) ? readdirSync(styles).sort() : []
    if (!files.length) { console.warn("[BASEMAP_STYLES]", `${dir}: no files in data/styles`) }
    for (const name of files) {
        CASES.push({ name: `${id} ${name}`, pack: id, file: name, json: JSON.parse(readFileSync(path.join(styles, name), "utf8")), bytes: statSync(path.join(styles, name)).size, files, ok: true })
    }
}

const failures: string[] = []
for (const c of CASES) {
    const file = c.file ?? "base.json"
    const r = CheckBasemapStyleFile(c.pack ?? SAMPLE_ID, file, c.bytes ?? JSON.stringify(c.json).length, c.json, c.files ?? [...FILES, file])
    if ((r.error === null) !== c.ok) { failures.push(`${c.name}: expected ${c.ok ? "pass" : "fail"}, ${r.error === null ? "passed" : `failed (${r.error})`}`) }
    if (c.urls && JSON.stringify(r.urls) !== JSON.stringify(c.urls)) { failures.push(`${c.name}: urls ${JSON.stringify(r.urls)}`) }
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
    if (JSON.stringify(got) !== JSON.stringify(want)) { failures.push(`gen.mjs --styles-out: copied ${JSON.stringify(got)} (expected ${JSON.stringify(want)})\n${log}`) }
} catch (e) {
    failures.push(`cannot run gen.mjs --styles-out: ${(e as Error).message.split("\n").slice(0, 5).join(" ")}`)
} finally {
    rmSync(root, { recursive: true, force: true })
}

for (const f of failures) { console.error("[BASEMAP_STYLES] NG", f) }
console.log(`[BASEMAP_STYLES] ${CASES.length} styles, 1 gen.mjs run, NG ${failures.length}`)
process.exit(failures.length ? 1 : 0)
