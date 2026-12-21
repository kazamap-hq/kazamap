// Golden test for a build with no region pack at all (the core only). No DB.
// - Works with an empty registry: region resolution (KAZAMAP_DEFAULT_REGIONS=jp is ignored with a single warning even if left over), the list of import endpoints
//   (open data shows only the world-wide layer, Natural Earth)
// - Map: the OSM basemap, world-wide satellite imagery (Sentinel-2 cloudless 2016) and a Latin-centered font (Noto Sans). It does not break even if an app.yaml from the jp days (gsi_pale, noto_sans_cjk_jp) is left over
// - Compatibility: a Plan with jp IDs returns "a pack is required" (plugin_required). A layer with a Noto Sans CJK JP text-font
//   is shown with the default font, and saving gives 400 until the font is changed to a distributed one (same as when a font was removed before)
// - The core's generic guessing works (lat/lon from English column names, string geometry). Guessing with Japanese column names or ranges needs a pack
//
// Does nothing in a build with packs (run with gen --none first: cd api && npm run test:golden:core)
//
//   cd api && npm run test:golden:core

import "ansuko/plugins/prototype"
import _ from "ansuko"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { PLUGIN_MODULES } from "kazamap-shared/plugins.gen"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "core.golden.json")

if (PLUGIN_MODULES.length > 0) {
    console.info("[GOLDEN]", `skip core.ts: this build has packs (${PLUGIN_MODULES.map(m => (m.manifest as { id?: string }).id).join(", ")})`)
    process.exit(0)
}

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

// Collect warnings (each id is warned once)
const warn = console.warn
const warnings: string[] = []
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }

process.env.KAZAMAP_DEFAULT_REGIONS = "jp"
const { Packs, PackFailures, ResolveRegions, Normalizers, CodeKeys, Grids, Readers, Scenarios, ScenarioGroups, ColumnPresets, SridProviders } =
    await import("kazamap-shared/plugin/registry")
const { ResolveMapSettings } = await import("../../src/service/system")
const { ActiveRegions } = await import("../../src/manager/regions")
const { DefaultFontFor, ServedFonts } = await import("kazamap-shared/types/map")
const { ValidateLayers, ResolveTextFont } = await import("kazamap-shared/style")
const { ParseImportPlan, ImportPlanJsonSchema, ImportTableFormats, ImportColumnNormalizers } = await import("kazamap-shared/types/import")
const { SridOptions, SridCandidates, SridHintsFromText } = await import("kazamap-shared/ingest/srid")
const { FallbackEncoding } = await import("kazamap-shared/ingest/encoding")
const { IngestMacrosSql } = await import("kazamap-shared/ingest/duckdb_types")
const { GuessGeometry } = await import("kazamap-shared/ingest/geometry_guess")
const { ScenarioFetchHosts } = await import("kazamap-shared/ingest/scenarios")

// ------------------------------------------------------------------ 1. Registry and regions

result["1 registry"] = {
    packs: Packs().length,
    failures: PackFailures(),
    regions_default_jp: [ActiveRegions(null), ActiveRegions(null), ActiveRegions({ regions: ["jp", "us"] } as never)],
    resolve: ResolveRegions(["jp"], []),
    ingest: {
        normalizers: Normalizers().length, code_keys: CodeKeys().length, grids: Grids().length, readers: Readers().length,
        srid_providers: SridProviders().length,
    },
    scenarios: { scenarios: Scenarios().length, groups: ScenarioGroups().length, column_presets: ColumnPresets().length, fetch_hosts: ScenarioFetchHosts() },
}
check("1 no packs", Packs().length === 0 && PackFailures().length === 0)
check("1 regions not in the build are ignored", ActiveRegions(null).length === 0)

// ------------------------------------------------------------------ 2. Map (contents of GET /system/map)

const jpEra = {
    regions: ["jp"],
    map: { basemaps: ["osm", "gsi_pale", "osm_dark"], default_basemap: "gsi_pale", fonts: ["noto_sans", "noto_sans_cjk_jp"], default_font: "noto_sans_cjk_jp" },
}
const maps = { none: ResolveMapSettings(null), jp_era: ResolveMapSettings(jpEra as never) }
ResolveMapSettings(jpEra as never) // No warning the second time (it is called on every GET /system/map)
result["2 map"] = _.mapValues(maps, m => ({
    basemaps: m.basemaps.map(b => b.id),
    default_basemap: m.default_basemap,
    default_dark_basemap: m.default_dark_basemap,
    fonts: m.fonts.map(f => f.id),
    served: ServedFonts(m),
    default_font: m.default_font,
    default_font_for: { ja_JP: DefaultFontFor(m, "ja_JP"), en_US: DefaultFontFor(m, "en_US") },
}))
check("2 OpenFreeMap and OSM basemaps, world-wide satellite imagery", _.isEqual(maps.none.basemaps.map(b => b.id), ["openfreemap_positron", "openfreemap_liberty", "openfreemap_bright", "openfreemap_dark", "openfreemap_fiord", "osm", "osm_dark", "s2cloudless_2016"]) && maps.none.default_basemap === "openfreemap_dark")
check("2 Latin-centered fonts", _.isEqual(ServedFonts(maps.none), ["Noto Sans Regular", "Noto Sans Bold"]))
check("2 app.yaml from the jp era: gsi_pale and noto_sans_cjk_jp are dropped and the defaults are restored",
    maps.jp_era.default_basemap === "osm_dark" && maps.jp_era.default_font === null && DefaultFontFor(maps.jp_era, "ja_JP") === "Noto Sans Regular")

// ------------------------------------------------------------------ 3. Layer fonts (labels in Noto Sans CJK JP)

{
    const fonts = ServedFonts(maps.none)
    const fallback = DefaultFontFor(maps.none, "ja_JP")
    const cjk = { id: "label", type: "symbol", "text-field": ["get", "name"], "text-font": ["Noto Sans CJK JP Regular"] }
    const cjkZoom = { ...cjk, "text-font": ["step", ["zoom"], ["literal", ["Noto Sans CJK JP Regular"]], 10, ["literal", ["Noto Sans Bold"]]] }
    const maplibre = { id: "label", type: "symbol", source: "s", layout: { "text-field": "x", "text-font": ["Noto Sans CJK JP Bold"] } } as const
    const resolved = ResolveTextFont(maplibre as never, fonts, fallback) as { layout: Record<string, unknown> }
    result["3 fonts"] = {
        save_issues: ValidateLayers([cjk], { fonts }),
        save_issues_zoom: ValidateLayers([cjkZoom], { fonts }),
        // Display: a fixed value is replaced with the default font (expressions stay; the glyphs 404 and MapLibre draws with the browser font)
        display: resolved.layout["text-font"],
    }
    check("3 saving reports a font issue (400)", ValidateLayers([cjk], { fonts }).some(i => i.code === "font"))
    check("3 display uses the default font", _.isEqual(resolved.layout["text-font"], ["Noto Sans Regular"]))
}
console.warn = warn

// ------------------------------------------------------------------ 4. Plan (jp IDs need a pack; generic ones pass)

const plan = (patch: Record<string, unknown> = {}) => ({
    version: 1,
    kind: "table",
    format: "csv",
    source: { type: "upload", filename: "a.csv" },
    target: { schema: "s", table: "t" },
    geometry: { type: "none" },
    ...patch,
})
const parse = (p: unknown) => {
    const r = ParseImportPlan(p)
    return r.ok ? { ok: true } : { ok: false, issues: r.issues.map(i => ({ path: i.path.join("."), reason: i.reason ?? i.code })) }
}
const plans: Record<string, unknown> = {
    "CSV, lon/lat (4326)": parse(plan({ geometry: { type: "xy", x: "lon", y: "lat", srid: 4326 } })),
    "GeoJSON": parse(plan({ format: "geojson", source: { type: "upload", filename: "a.geojson" }, geometry: { type: "native" } })),
    "Shapefile (no .prj, encoding)": parse(plan({ format: "shapefile", source: { type: "upload", filename: "a.zip" }, encoding: "windows-1252", geometry: { type: "native", srid: 4326 } })),
    "normalize date_ja (old ID)": parse(plan({ columns: [{ source: "d", name: "d", type: "date", normalize: ["date_ja"] }] })),
    "normalize jp.date_ja": parse(plan({ columns: [{ source: "d", name: "d", type: "date", normalize: ["jp.date_ja"] }] })),
    "normalize number (core)": parse(plan({ columns: [{ source: "n", name: "n", type: "integer", normalize: ["number"] }] })),
    "geometry mesh (old)": parse(plan({ geometry: { type: "mesh", source: "m" } })),
    "geometry grid jp.mesh": parse(plan({ geometry: { type: "grid", grid: "jp.mesh", source: "m" } })),
    "code_join municipality (old ID)": parse(plan({ geometry: { type: "code_join", source: "c", code: "municipality" } })),
    "code_join jp.postal": parse(plan({ geometry: { type: "code_join", source: "c", code: "jp.postal" } })),
    "format fgd (old ID)": parse(plan({ format: "fgd", source: { type: "upload", filename: "a.zip", layer: "BldA" }, geometry: { type: "native" } })),
    "format jp.fgd": parse(plan({ format: "jp.fgd", source: { type: "upload", filename: "a.zip", layer: "BldA" }, geometry: { type: "native" } })),
    "raster fgd_dem (old ID)": parse({ version: 1, kind: "raster", format: "fgd_dem", name: "dem", source: { type: "upload", filename: "dem.zip" } }),
    "scenario jp.ksj.n03": parse(plan({ format: "shapefile", source: { type: "scenario", scopes: { pref: ["13"] } }, scenario: { id: "jp.ksj.n03", version: "2024" }, geometry: { type: "native" } })),
}
result["4 Plan"] = plans
check("4 generic plans pass", ["CSV, lon/lat (4326)", "GeoJSON", "Shapefile (no .prj, encoding)", "normalize number (core)"].every(k => (plans[k] as { ok: boolean }).ok))
// Old format IDs (fgd, fgd_dem) cannot be mapped to an alias without a pack, so they give unsupported_format (it cannot be told whether they belong to a pack)
const planReasons = (k: string) => (plans[k] as { issues?: { reason: string }[] }).issues?.map(i => i.reason) ?? []
check("4 jp IDs give plugin_required", Object.keys(plans).filter(k => /jp|old|scenario/.test(k))
    .every(k => planReasons(k).includes(/^(format|raster) fgd/.test(k) ? "unsupported_format" : "plugin_required")))

// jp IDs do not appear in the JSON Schema (given to the AI and MCP)
const schemaText = JSON.stringify(ImportPlanJsonSchema())
result["4 JSON Schema has no jp IDs"] = !/"jp\./.test(schemaText)
check("4 JSON Schema has no jp IDs", !/"jp\./.test(schemaText))

// ------------------------------------------------------------------ 5. Core import endpoints

result["5 import"] = {
    formats: ImportTableFormats(),
    normalizers: ImportColumnNormalizers(),
    srid_options: SridOptions(),
    srid_candidates: SridCandidates().map(c => `${c.srid}${c.swap ? ":swap" : ""}`),
    // Only an EPSG number can be read from the hint text ("zone 9" and "JGD2011" are jp words)
    srid_hints: { epsg: SridHintsFromText("EPSG:6677"), jp_words: SridHintsFromText("平面直角座標系第IX系（JGD2011）") },
    fallback_encoding: FallbackEncoding(),
    macros: IngestMacrosSql().map(sql => sql.match(/MACRO\s+(\w+)/i)?.[1] ?? sql.slice(0, 40)),
}
check("5 default encoding is windows-1252", FallbackEncoding() === "windows-1252")
check("5 SRIDs are only 4326 and 3857", _.isEqual([...SridOptions()].sort(), [3857, 4326]))

// ------------------------------------------------------------------ 6. Geometry guessing (the core's generic rules)

const V = (values: (string | number | null)[]) => values.map(v => v === null ? null : String(v))
const guesses = {
    lonlat_english: GuessGeometry([{ name: "latitude", duckType: "DOUBLE", values: V([35.6]) }, { name: "longitude", duckType: "DOUBLE", values: V([139.7]) }]),
    lonlat_short: GuessGeometry([{ name: "lat", duckType: "DOUBLE", values: V([40.7]) }, { name: "lng", duckType: "DOUBLE", values: V([-74.0]) }]),
    wkt: GuessGeometry([{ name: "wkt", duckType: "VARCHAR", values: V(["POINT(1 2)"]) }]),
    geojson: GuessGeometry([{ name: "g", duckType: "VARCHAR", values: V(['{"type":"Point","coordinates":[1,2]}']) }]),
    // What needs a pack: Japanese column names (coordinate column names are regional words), ranges (a region's bbox), grid square codes, municipality codes
    lonlat_japanese: GuessGeometry([{ name: "緯度", duckType: "DOUBLE", values: V([35.6]) }, { name: "経度", duckType: "DOUBLE", values: V([139.7]) }]),
    by_range: GuessGeometry([{ name: "a", duckType: "DOUBLE", values: V([35.6, 35.7]) }, { name: "b", duckType: "DOUBLE", values: V([139.7, 139.8]) }]),
    mesh_code: GuessGeometry([{ name: "mesh", duckType: "VARCHAR", values: V(["53394611", "53394612"]) }]),
    municipality_code: GuessGeometry([{ name: "code", duckType: "VARCHAR", values: V(["131016", "131024"]) }]),
}
result["6 geometry guessing"] = guesses
check("6 lon/lat with English column names", guesses.lonlat_english?.type === "xy" && guesses.lonlat_short?.type === "xy")
check("6 without packs, nothing is guessed from ranges, grids or codes", guesses.by_range === null && guesses.mesh_code === null && guesses.municipality_code === null)

result["warnings (once per id)"] = warnings
check("warnings are issued once per id", warnings.length === new Set(warnings).size)

if (failures.length) {
    console.error("[GOLDEN] check failed:", failures)
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
