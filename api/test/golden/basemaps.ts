// Golden test for basemap purposes and definition checks (no DB).
// - Per-purpose defaults (purpose_defaults of GET /system/map): given, not given, an id not selectable for that purpose, an unknown id
// - Overrides of built-ins (only id + uses and label; other keys are ignored with a warning)
// - Shape checks of definitions written in app.yaml (URLs other than http(s) or starting with /, raster tiles, zoom order, unknown purposes, etc. are dropped with a warning)
// - Save-time checks (MapConfigErrors, CheckAppConfig): things GET /system/map drops with a warning are rejected when saving
// - Resolution of map brightness (tone) and highlight colors (colors): four-level priority (override -> definition -> map.colors[tone] -> built-in) per key;
//   items of the wrong shape are dropped with a warning and the next level is used; rejected at save time
// Runs with regions: [] and only the core built-ins (the 5 OpenFreeMap styles, osm, osm_dark, s2cloudless_2016), so the result is the same with or without a pack.
//
//   cd api && npx tsx test/golden/basemaps.ts

import "ansuko/plugins/prototype"
import _ from "ansuko"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "basemaps.golden.json")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }

// Collect warnings (the same one must be emitted only once)
const warn = console.warn
const warnings: string[] = []
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }

const { ResolveMapSettings } = await import("../../src/service/system")
const { CheckAppConfig } = await import("../../src/manager/setup/app")
const { BUILTIN_BASEMAPS, DEFAULT_MAP_COLORS, MapConfigErrors } = await import("kazamap-shared/types/map")

const resolve = (map: Record<string, unknown> | undefined) => ResolveMapSettings({ regions: [], ...map ? { map } : {} } as never)
const brief = (s: ReturnType<typeof resolve>) => ({
    basemaps: s.basemaps.map(b => _.pick(b, ["id", "label", "uses", "tone"])),
    default_basemap: s.default_basemap,
    default_dark_basemap: s.default_dark_basemap,
    purpose_defaults: s.purpose_defaults,
})
const result: Record<string, unknown> = {}

// ------------------------------------------------------------------ 1. Not specified: every purpose equals the global default

{
    const s = resolve(undefined)
    result["1 not specified"] = brief(s)
    // The default is the first one with tone dark = openfreemap_dark (OpenFreeMap leads the built-in order)
    check("1 every purpose uses openfreemap_dark for both light and dark", Object.values(s.purpose_defaults).every(d => d.light === "openfreemap_dark" && d.dark === "openfreemap_dark"))
    check("1 the overall default is openfreemap_dark for light too (not switched by theme)", s.default_basemap === "openfreemap_dark" && s.default_dark_basemap === "openfreemap_dark")
}

// ------------------------------------------------------------------ 2. Definitions restricted by purpose and per-purpose defaults

const purposeMap = {
    basemaps: [
        // Override of a built-in. tiles cannot be overridden, so it is ignored with a warning
        { id: "osm", uses: ["view", "edit"], label: { ja_JP: "OSM（標準）" }, tiles: ["https://example.com/{z}/{x}/{y}.png"] },
        "osm_dark",
        // Unknown purpose (future): warned and only that value is removed
        { id: "photo", label: { ja_JP: "航空写真" }, type: "raster", tiles: ["https://tiles.example.com/photo/{z}/{x}/{y}.jpg"], attribution: "example", uses: ["import", "edit", "future"] },
        // Same-origin path style, unknown key (color): warned and dropped
        { id: "vector", label: { en_US: "Vector" }, type: "style", url: "/styles/vector.json", color: "red" },
    ],
    default_basemap: "osm",
    purpose_defaults: {
        view: { light: "photo" },               // not selectable in view -> the global default (osm)
        import: { light: "photo" },             // photo for import (osm is not offered in import)
        edit: { light: "gsi_unknown", dark: "photo" }, // unknown id -> the global default (osm). A non-dark one may be given for dark too
        other: { light: "osm" },                // unknown purpose: warned and ignored
    },
}
{
    const s = resolve(purposeMap)
    resolve(purposeMap) // the second call does not warn (it is called on every GET /system/map)
    result["2 default per purpose"] = brief(s)
    const pd = s.purpose_defaults
    check("2 view: skips photo, which cannot be chosen, and uses osm", pd.view.light === "osm" && pd.view.dark === "osm_dark")
    check("2 import: photo, and dark of what can be chosen (osm_dark)", pd.import.light === "photo" && pd.import.dark === "osm_dark")
    check("2 edit: skips the unknown id and uses osm; dark is the specified photo", pd.edit.light === "osm" && pd.edit.dark === "photo")
    const osm = s.basemaps.find(b => b.id === "osm")
    check("2 override: only uses and label change", _.isEqual(osm?.uses, ["view", "edit"]) && osm?.label.ja_JP === "OSM（標準）" && osm?.tiles?.[0] === "https://tile.openstreetmap.org/{z}/{x}/{y}.png")
    check("2 only unknown purpose values are removed", _.isEqual(s.basemaps.find(b => b.id === "photo")?.uses, ["import", "edit"]))
    check("2 unknown keys are dropped", !!s.basemaps.find(b => b.id === "vector") && !("color" in s.basemaps.find(b => b.id === "vector")!))
}

// ------------------------------------------------------------------ 3. Nothing selectable for a purpose; the global default is not selectable for it

{
    const s = resolve({
        basemaps: [
            { id: "photo", label: { ja_JP: "航空写真" }, type: "raster", tiles: ["https://tiles.example.com/{z}/{x}/{y}.jpg"], attribution: "example", uses: ["import"] },
            { id: "hidden", label: { ja_JP: "隠す" }, type: "raster", tiles: ["https://tiles.example.com/h/{z}/{x}/{y}.png"], attribution: "example", uses: [] },
        ],
        default_basemap: "photo",
    })
    result["3 nothing can be chosen for a purpose"] = brief(s)
    check("3 import is photo", s.purpose_defaults.import.light === "photo" && s.purpose_defaults.import.dark === "photo")
    check("3 view and edit are null", [s.purpose_defaults.view, s.purpose_defaults.edit].every(d => d.light === null && d.dark === null))
}

// ------------------------------------------------------------------ 4. Definitions of the wrong shape (warned and dropped)

{
    const raster = { label: { ja_JP: "x" }, type: "raster", attribution: "x" }
    const s = resolve({
        basemaps: [
            { ...raster, id: "js_url", tiles: ["javascript:alert(1)"] },
            { ...raster, id: "protocol_relative", tiles: ["//evil.example.com/{z}/{x}/{y}.png"] },
            { ...raster, id: "no_tiles" },
            { ...raster, id: "zoom", tiles: ["https://a.example.com/{z}/{x}/{y}.png"], minzoom: 10, maxzoom: 5 },
            { ...raster, id: "no_label", label: {}, tiles: ["https://a.example.com/{z}/{x}/{y}.png"] },
            { ...raster, id: "bad_uses", tiles: ["https://a.example.com/{z}/{x}/{y}.png"], uses: "view" },
            { ...raster, id: " spaced", tiles: ["https://a.example.com/{z}/{x}/{y}.png"] },
            { id: "style_no_url", label: { ja_JP: "x" }, type: "style" },
            { id: "unknown_type", label: { ja_JP: "x" }, type: "vector", url: "https://a.example.com/style.json" },
            42,
            { label: { ja_JP: "id が無い" } },
            { ...raster, id: "ok", tiles: ["https://a.example.com/{z}/{x}/{y}.png"], scheme: "tms", tileSize: 512, minzoom: 2, maxzoom: 18 },
            { ...raster, id: "ok", tiles: ["https://b.example.com/{z}/{x}/{y}.png"] }, // second one with the same id
            { id: "osm", uses: ["edit"], label: "OSM" }, // built-in: only the label of the wrong shape is ignored; uses is applied
        ],
    })
    result["4 definitions with a wrong shape"] = brief(s)
    check("4 only ok and osm pass", _.isEqual(s.basemaps.map(b => b.id), ["ok", "osm"]))
    check("4 for the same id, the first one wins", s.basemaps[0].tiles?.[0] === "https://a.example.com/{z}/{x}/{y}.png" && s.basemaps[0].scheme === "tms")
    check("4 only the label with a wrong shape stays built-in", _.isEqual(s.basemaps[1].uses, ["edit"]) && s.basemaps[1].label.en_US === "OpenStreetMap")
}

// ------------------------------------------------------------------ 5. Save-time checks (rejected = an error explanation is returned)

{
    const raster = { label: { ja_JP: "x" }, type: "raster", attribution: "x", tiles: ["https://a.example.com/{z}/{x}/{y}.png"] }
    const builtins = ["osm", "osm_dark"]
    const errorsOf = (map: unknown) => MapConfigErrors(map, builtins)
    const cases: Record<string, unknown> = {
        "not specified": undefined,
        "built-in id, definition, override, unknown id": { basemaps: ["osm", { ...raster, id: "mine" }, { id: "osm_dark", uses: ["view"] }, "gone", { id: "gone_overlay", uses: ["edit"] }] },
        "javascript: URL": { basemaps: [{ ...raster, id: "js", tiles: ["javascript:alert(1)"] }] },
        "unknown key in a definition": { basemaps: [{ ...raster, id: "typo", tileszie: 256 }] },
        "unknown purpose": { basemaps: [{ ...raster, id: "uses", uses: ["view", "print"] }] },
        "definition with the same id as a built-in": { basemaps: [{ ...raster, id: "osm" }] },
        "same id": { basemaps: ["osm", "osm", { ...raster, id: "a" }, { ...raster, id: "a" }] },
        "override with a wrong shape": { basemaps: [{ id: "osm", uses: "view", label: "OSM" }] },
        "not an array": { basemaps: "osm" },
        "shape of purpose_defaults": { purpose_defaults: { view: { light: "osm", dark: 1 }, print: { light: "osm" }, edit: "osm" } },
        "unknown id in purpose_defaults passes": { purpose_defaults: { import: { light: "nothing" } } },
    }
    result["5 save validation"] = Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, errorsOf(v)]))
    check("5 passing cases", [cases["not specified"], cases["built-in id, definition, override, unknown id"], cases["unknown id in purpose_defaults passes"]].every(v => !errorsOf(v).length))
    check("5 rejected cases", Object.entries(cases).filter(([k]) => !["not specified", "built-in id, definition, override, unknown id", "unknown id in purpose_defaults passes"].includes(k)).every(([, v]) => errorsOf(v).length > 0))
    const app = { cors: false, tile_server_endpoint: "/tiles", regions: [] }
    const error = console.error
    console.error = () => {}
    const checked = {
        ok: await CheckAppConfig({ ...app, map: cases["built-in id, definition, override, unknown id"] } as never),
        bad: await CheckAppConfig({ ...app, map: cases["javascript: URL"] } as never),
    }
    console.error = error
    result["5 CheckAppConfig"] = checked
    check("5 CheckAppConfig gives invalid_parameter", checked.ok === true && checked.bad === "invalid_parameter")
    // GET /system/map: an id unknown to the override shape is dropped with the same warning as an unknown id
    const s = resolve({ basemaps: ["osm", { id: "gone_overlay", uses: ["edit"] }] })
    check("5 an unknown id in override shape is dropped", _.isEqual(s.basemaps.map(b => b.id), ["osm"]))
}

// ------------------------------------------------------------------ 6. Resolving tone and colors

{
    const raster = { type: "raster", attribution: "x", tiles: ["https://a.example.com/{z}/{x}/{y}.png"] }
    const colorsMap = {
        basemaps: [
            // Level 1: override of a built-in (tone can be changed too). If only active is written, the rest is the imagery defaults
            { id: "osm", tone: "imagery", colors: { active: "#112233" } },
            // Level 1 wins over level 3 (map.colors.dark). An item of the wrong shape (rgba) is warned and the next level is used
            { id: "osm_dark", colors: { halo: "#0A0A0A", active: "rgba(255,0,0,1)" } },
            "s2cloudless_2016",
            // Level 2: colors of the definition. A short palette, a named color and an unknown key are warned and dropped, then filled from the next level (map.colors.dark -> built-in)
            { ...raster, id: "night", label: { ja_JP: "夜" }, tone: "dark", colors: { active: "#ABCDEF", palette: ["#FF0000"], halo: "red", fill_opacity: 0.6, glow: "#FFFFFF" } },
            // Unknown tone: warned and treated as light (the whole definition is not dropped)
            { ...raster, id: "sepia", label: { ja_JP: "セピア" }, tone: "sepia" },
            // A definition without tone is light
            { ...raster, id: "plain", label: { ja_JP: "無地" } },
        ],
        colors: {
            dark: { halo: "#000000", palette: ["#111111", "#222222"] },
            imagery: { fill_opacity: 0.5, palette: ["#123456"] }, // palette has only one color, so it is dropped
            sepia: { active: "#000000" },                         // unknown tone group: warned and ignored
        },
    }
    const s = resolve(colorsMap)
    resolve(colorsMap) // the second call does not warn
    result["6 tone and colors"] = s.basemaps.map(b => _.pick(b, ["id", "tone", "colors"]))
    const of = (id: string) => s.basemaps.find(b => b.id === id)!
    check("6 all have the 4 items", s.basemaps.every(b => ["active", "palette", "halo", "fill_opacity"].every(k => k in b.colors)))
    check("6 tone and colors of an override (the rest is the photo default + map.colors.imagery)", of("osm").tone === "imagery" && _.isEqual(of("osm").colors,
        { ...DEFAULT_MAP_COLORS.imagery, fill_opacity: 0.5, active: "#112233" }))
    check("6 override > map.colors; an active with a wrong shape falls back to the built-in", _.isEqual(of("osm_dark").colors,
        { ...DEFAULT_MAP_COLORS.dark, palette: ["#111111", "#222222"], halo: "#0A0A0A" }))
    check("6 built-in photo", of("s2cloudless_2016").tone === "imagery" && of("s2cloudless_2016").colors.halo === DEFAULT_MAP_COLORS.imagery.halo)
    check("6 definition colors > map.colors; an item with a wrong shape falls to the next level", _.isEqual(of("night").colors,
        { active: "#ABCDEF", palette: ["#111111", "#222222"], halo: "#000000", fill_opacity: 0.6 }))
    check("6 unknown or unwritten tone is light", of("sepia").tone === "light" && of("plain").tone === "light" && _.isEqual(of("plain").colors, DEFAULT_MAP_COLORS.light))
    check("6 the dark default is the first with tone dark (osm was replaced by a photo)", s.default_dark_basemap === "osm_dark")
    check("6 resolved values are not written back to built-in definitions (response only)", BUILTIN_BASEMAPS.every(b => !("colors" in b)) && !("tone" in BUILTIN_BASEMAPS.find(b => b.id === "osm")!))

    // Save-time checks
    const builtins = ["osm", "osm_dark"]
    const cases: Record<string, unknown> = {
        "passing": {
            basemaps: [{ id: "osm", tone: "imagery", colors: { active: "#112233", palette: ["#000000", "#ffffff"], halo: "#FFFFFF", fill_opacity: 0 } },
                { ...raster, id: "night", label: { ja_JP: "夜" }, tone: "dark", colors: { fill_opacity: 1 } }, { id: "gone", tone: "light" }],
            colors: { dark: { halo: "#000000" }, light: {}, imagery: { palette: Array(10).fill("#123456") } },
        },
        "override tone": { basemaps: [{ id: "osm", tone: "night" }] },
        "override colors": { basemaps: [{ id: "osm", colors: { active: "rgba(0,0,0,1)", palette: ["#000000"], halo: "white", fill_opacity: 1.5, glow: "#000000" } }] },
        "colors is not an object": { basemaps: [{ id: "osm", colors: "#000000" }] },
        "definition tone": { basemaps: [{ ...raster, id: "a", label: { ja_JP: "a" }, tone: true }] },
        "definition colors": { basemaps: [{ ...raster, id: "a", label: { ja_JP: "a" }, colors: { palette: Array(11).fill("#000000"), active: "#12345" } }] },
        "shape of map.colors": { colors: { dark: { halo: "#00000g" }, sepia: {}, imagery: "#000000" } },
        "map.colors is an array": { colors: [] },
    }
    result["6 save validation"] = Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, MapConfigErrors(v, builtins)]))
    check("6 save validation: passing", !MapConfigErrors(cases["passing"], builtins).length)
    check("6 save validation: rejected", Object.entries(cases).filter(([k]) => k !== "passing").every(([, v]) => MapConfigErrors(v, builtins).length > 0))
}

// 7. Hiding: { id, hidden: true } in map.basemaps is left out of the list. The save check requires hidden to be a boolean. How WithBasemapHidden writes it.
{
    const { WithBasemapHidden, HiddenBasemapIds } = await import("kazamap-shared/types/map")
    const builtins = BUILTIN_BASEMAPS.map(b => b.id)
    result["7 hide: list"] = brief(resolve({ basemaps: ["osm", { id: "osm_dark", hidden: true }] })).basemaps.map(b => b.id)
    check("7 hide: hidden is not in the list", JSON.stringify(result["7 hide: list"]) === JSON.stringify(["osm"]))
    result["7 hide: save validation"] = {
        ok: MapConfigErrors({ basemaps: ["osm", { id: "zz_blank", hidden: true }, { id: "osm_dark", hidden: false, uses: ["view"] }] }, builtins),
        ng: MapConfigErrors({ basemaps: [{ id: "osm_dark", hidden: "yes" }] }, builtins),
    }
    check("7 hide: save validation", !(result["7 hide: save validation"] as { ok: string[] }).ok.length && (result["7 hide: save validation"] as { ng: string[] }).ng.length === 1)
    const hidden = WithBasemapHidden(["osm", { id: "osm_dark", uses: ["view"] }], "osm_dark", true)
    const shownAgain = WithBasemapHidden(hidden, "osm_dark", false)
    const added = WithBasemapHidden(["osm"], "zz_blank", true)
    const removed = WithBasemapHidden(added, "zz_blank", false)
    result["7 hide: notation"] = { hidden, shownAgain, added, removed, ids: HiddenBasemapIds(added) }
    check("7 hide: notation", JSON.stringify(shownAgain) === JSON.stringify(["osm", { id: "osm_dark", uses: ["view"] }])
        && JSON.stringify(removed) === JSON.stringify(["osm"]) && JSON.stringify(HiddenBasemapIds(added)) === JSON.stringify(["zz_blank"]))
}

console.warn = warn
result["warnings (the same one only once)"] = warnings
check("warnings are once each", warnings.length === new Set(warnings).size)

if (failures.length) {
    console.error("[GOLDEN] check failed:", failures)
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
