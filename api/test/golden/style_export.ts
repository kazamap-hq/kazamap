// Golden test for style export (shared/style/export). Does not touch the DB.
//
// - 01 per layer: id (kz-<first 4 chars of uid>, kz-...-<type>), absolute tile URL (keep ?v=, no kzt://), metadata, passes validateStyleMin
// - 02 per map: reverse order, hidden ones are dropped, invisible / unexportable layers are dropped with a warning, opacity, view, same as the webui ordering (ArrangeMapLayers)
// - 03 id: a number from the second layer of the same type; characters are added only when uid prefixes collide; also added when colliding with a basemap id
// - 04 fonts: an undistributed font becomes the default font with a warning; one inside an expression is kept with a warning; with none written, the default font (noted as info)
// - 05 basemap: raster (background + raster), style (relative URLs made absolute from the style URL, label fonts aligned into one warning); an unreadable style is the background only
// - 06 custom protocols: web keeps pmtiles:// and cog:// and notes how to register them; native keeps pmtiles:// with a note and drops cog://
// - 07 URLs unreachable from outside: one per origin; the table of IsUnreachableHost
// - 08 layers whose style cannot be converted are dropped with a warning; per layer, layers that cannot be shown on the map are also exported with a warning
// - 09 exporting the webui initial style (initialStyle of default_layers.ts) passes validateStyleMin
// - 10 mapbox-json: a style without anything MapLibre-only is unchanged (no warning) and passes validation against the Mapbox spec (13.28.0)
// - 11 mapbox-json: drops MapLibre-only things (color-relief, global-state, font-faces, etc.) with a warning and fixes differences in notation (mapbox_table.ts; sky is approximated by fog; filter is dropped)
// - 12 mapbox-json: drops both pmtiles:// and cog://
// - 13 mapbox-json: the webui initial style passes the Mapbox validation without warnings
// - 14 mapbox-json: value positions (match labels, stops) are not treated as operators; expressions that read geometry also read the feature; viewport-glyph inside an expression
// - 15 PMTiles export as the tile source (pmtiles://<URL> goes into the source url; web keeps it with a note; mapbox drops it)
// - 16 Flutter / React Native code samples (code.ts): reading the embedded JSON back equals the exported style; ' is \u0027 (so it does not close Dart ''');
//   MapLibre family is native (keeps pmtiles://); Mapbox family is mapbox-json with a token placeholder; the view is only for per-map export (omitting is selectable);
//   newlines in names in comments; separate files; languages without a translation use English (language pack translations are checked in the pack repository)
// - 17 CartoCSS (cartocss.ts): the names, types, enums and expressions of the mapping table are checked against mapnik-reference (3.0.22, 4.2.0); filter -> selector;
//   zoom (carto z = MapLibre z+1; integer zoom stops); data expressions (match, step, linear interpolate, color stops, NULL, compared values follow the column type);
//   what is dropped and what is fixed; .mml (table SQL is the columns carried in the tile and a WHERE literal, query SQL, search_path, srid, the srs for the Mapnik version);
//   comment language (language pack translation); fill-extrusion approximated by building; the webui initial style
// - 18 stages of the zoomed-out simplified display: with ExportOptions.overview, the stage source and heatmap are added under the real data and the real data starts from z9; a note when not exported;
//   no stage when the style minzoom is at or above the upper stage's maxzoom; the lower stage is dropped when in between; per-map opacity also applies to the heatmap; passes Mapbox validation
//
// - 19 pasting an exported style back (paste.ts): only kazamap's layers, without the basemap and the stages; split polygon labels are one again; saved ids come back unless they clash;
//   a layer that cannot be put in kazamap format is written as it is in JSON5
//
//   cd api && npx tsx test/golden/style_export.ts

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { NormalizeLayer, validateStyleMin, type StyleSpecification } from "kazamap-shared/style"
import type { KazaLayer } from "kazamap-shared/style"
import {
    type CartoProject, type CodeSdk, type ExportLayer, type ExportOptions, type ExportResult, type MapboxStyle, type MapnikVersion,
    ArrangeMapLayers, BuildCartoCss, BuildCodeSample, BuildMapboxStyle, BuildMaplibreStyle, CARTO_TABLE, CODE_SDKS, CODE_TEXTS, CodeTextsFor, IsUnreachableHost,
    MAPNIK_VERSIONS, PickExportedLayers, ResolveUrl, ToKazamapJson5, ToMapboxStyle, UnreachableOrigin,
} from "kazamap-shared/style/export"
import type { BasemapDefinition } from "kazamap-shared/types/map"
import { initialStyle } from "../../../webui/src/views/main/layer/default_layers"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
// The Mapbox spec is ISC 13.28.0 (devDependencies; 14.x has its own license, so it is not used)
const mapboxSpec = createRequire(import.meta.url)("@mapbox/mapbox-gl-style-spec") as { validate: (style: unknown) => { message: string }[] }
// The reference for the CartoCSS specification (Unlicense; has reference.json of 3.0.22 and 4.2.0)
const mapnikReference = (version: MapnikVersion) =>
    createRequire(import.meta.url)(`@mapnik/mapnik-reference/${version}/reference.json`) as { symbolizers: Record<string, Record<string, { css?: string, type: unknown, expression?: boolean }>> }
const GOLDEN_PATH = path.join(HERE, "style_export.golden.json")

const result: Record<string, unknown> = {}
const failures: string[] = []
const check = (label: string, ok: boolean) => {
    if (!ok) failures.push(label)
    return ok
}

const ORIGIN = "https://kazamap.example.com"
const OPTIONS: ExportOptions = {
    origin: ORIGIN,
    glyphs: "/fonts/{fontstack}/{range}.pbf",
    fonts: { served: ["Noto Sans Regular", "Noto Sans CJK JP Regular"], fallback: "Noto Sans CJK JP Regular" },
    platform: "web",
    meta: { version: "0.0.0-test", exported_at: "2026-10-21T00:00:00.000Z" },
}

const layerOf = (uid: string, name: string, style: KazaLayer[], extra: Partial<ExportLayer> = {}): ExportLayer => ({
    uid, name, tile_url: `/tiles/${uid}/{z}/{x}/{y}.pbf?v=3`, source_layer: uid, style, drawable: true, ...extra,
})

const LINE: KazaLayer[] = [{ id: "line", type: "line", color: "#d32f2f", width: 2 }]
const POLY: KazaLayer[] = [
    { id: "fill", type: "fill", color: "#1976d2", opacity: 0.6 },
    { id: "outline", type: "line", color: "#0d47a1", width: ["interpolate", ["linear"], ["zoom"], 5, 0.5, 12, 2] },
]

/** The shape kept in golden (issues list only code, level and position; message is held separately). */
const summary = (r: ExportResult<StyleSpecification>) => ({
    style: r.output,
    issues: r.issues.map(i => _.omitBy({ ...i }, v => v === undefined)),
})
const specOk = (r: ExportResult<StyleSpecification>) => validateStyleMin(r.output).length === 0 && !r.issues.some(i => i.code === "spec")
const codes = (r: ExportResult<StyleSpecification>) => r.issues.map(i => i.code)

// ------------------------------------------------------------------ 01 per layer

{
    const r = BuildMaplibreStyle({ kind: "layer", layer: layerOf("ABCD-EFGH-JKLM-NPRT", "Roads", LINE) }, OPTIONS)
    check("01 passes the spec", specOk(r))
    check("01 source id", Object.keys(r.output.sources).join() === "kz-ABCD")
    check("01 layer id", r.output.layers.map(l => l.id).join() === "kz-ABCD-line")
    check("01 tile URL is absolute and keeps ?v=", _.isEqual((r.output.sources["kz-ABCD"] as any).tiles, [`${ORIGIN}/tiles/ABCD-EFGH-JKLM-NPRT/{z}/{x}/{y}.pbf?v=3`]))
    check("01 glyphs is absolute and keeps {fontstack}", r.output.glyphs === `${ORIGIN}/fonts/{fontstack}/{range}.pbf`)
    check("01 view is not included", r.output.center === undefined)
    check("01 no warnings", r.issues.length === 0)
    result["01 per layer"] = summary(r)
}

// ------------------------------------------------------------------ 02 per map

{
    const layers = [
        layerOf("AAAA-1111-1111-1111", "Top", LINE),
        layerOf("BBBB-1111-1111-1111", "Hidden", LINE),
        layerOf("CCCC-1111-1111-1111", "Source gone", LINE, { drawable: false }),
        layerOf("DDDD-1111-1111-1111", "Bottom (translucent)", POLY),
    ]
    const items = [
        { uid: "AAAA-1111-1111-1111", visible: true, opacity: 1 },
        { uid: "BBBB-1111-1111-1111", visible: false, opacity: 1 },
        { uid: "CCCC-1111-1111-1111", visible: true, opacity: 1 },
        { uid: "EEEE-1111-1111-1111", visible: true, opacity: 1 },
        { uid: "DDDD-1111-1111-1111", visible: true, opacity: 0.5 },
    ]
    const view = { center: [139.7, 35.68] as [number, number], zoom: 11.5, bearing: 10, pitch: 30 }
    const r = BuildMaplibreStyle({ kind: "map", uid: "MAP1-0000-0000-0000", name: "Test map", items, layers, view }, OPTIONS)
    check("02 passes the spec", specOk(r))
    check("02 bottom to top (reverse of the list order)", r.output.layers.map(l => l.id).join() === "kz-DDDD-fill,kz-DDDD-line,kz-AAAA-line")
    check("02 opacity is multiplied", (r.output.layers[0] as any).paint["fill-opacity"] === 0.3)
    check("02 opacity of a zoom stop", _.isEqual((r.output.layers[1] as any).paint["line-opacity"], 0.5))
    check("02 view", r.output.zoom === 11.5 && r.output.pitch === 30 && _.isEqual(r.output.center, [139.7, 35.68]))
    check("02 warnings for removed items (in list order)", _.isEqual(codes(r), ["layer_undrawable", "layer_missing"]))
    // The same function as the webui ordering (webui passes Layer, export passes ExportLayer; how to pull is per item)
    const byUid = new Map(layers.map(l => [l.uid, l]))
    const arranged = ArrangeMapLayers(items, i => byUid.get(i.uid), l => l.drawable)
    check("02 ArrangeMapLayers", _.isEqual(arranged.placed.map(p => [p.layer.uid, p.opacity]), [["DDDD-1111-1111-1111", 0.5], ["AAAA-1111-1111-1111", 1]]))
    result["02 per map"] = summary(r)
    result["02 ArrangeMapLayers"] = { placed: arranged.placed.map(p => p.layer.uid), skipped: arranged.skipped }

    // This map's own style: when it passes it replaces the layer's style; when it fails the layer's style is used and map_style_invalid
    const own = { type: "kazamap" as const, style: { version: 1 as const, layers: [{ id: "own", type: "line", color: "#ff0000", width: 3 }] as KazaLayer[] } }
    const broken = { type: "kazamap" as const, style: { version: 1 as const, layers: [{ id: "own", type: "line", width: "wide" }] as unknown as KazaLayer[] } }
    const styled = BuildMaplibreStyle({ kind: "map", uid: "MAP1-0000-0000-0000", name: "Test map", view: null, layers, items: [
        { uid: "AAAA-1111-1111-1111", visible: true, opacity: 1, style: own },
        { uid: "DDDD-1111-1111-1111", visible: true, opacity: 1, style: broken },
    ] }, OPTIONS)
    check("02 drawn with the style for this map only", styled.output.layers.map(l => l.id).join() === "kz-DDDD-fill,kz-DDDD-line,kz-AAAA-line"
        && (styled.output.layers[2] as any).paint["line-color"] === "#ff0000")
    check("02 what no longer fits is reported using the layer style", _.isEqual(codes(styled), ["map_style_invalid"]) && styled.issues[0].layer_uid === "DDDD-1111-1111-1111")
    result["02 style for this map only"] = summary(styled)
}

// ------------------------------------------------------------------ 03 id

{
    const items = ["ABCD-EFGH-1111-1111", "ABCD-EFJK-1111-1111", "ABCD-XXXX-1111-1111", "WXYZ-1111-1111-1111", "KZKZ-1111-1111-1111"]
        .map(uid => ({ uid, visible: true, opacity: 1 }))
    const layers = items.map(i => layerOf(i.uid, i.uid, i.uid.startsWith("WXYZ") ? [...POLY, { id: "fill2", type: "fill", color: "#000" }, { id: "line2", type: "line", color: "#000" }] : LINE))
    // A basemap layer id that starts with kz-KZKZ- (collides with the first 4 characters)
    const basemapStyle: StyleSpecification = {
        version: 8, sources: {}, layers: [{ id: "kz-KZKZ-line", type: "background", paint: { "background-color": "#fff" } }],
    }
    const r = BuildMaplibreStyle(
        { kind: "map", uid: "MAP2-0000-0000-0000", name: "id", items, layers, view: null },
        { ...OPTIONS, basemap: { definition: { id: "b", label: { en_US: "b" }, type: "style", url: "https://basemap.example.com/style.json" }, style: basemapStyle, background: "#fff" } },
    )
    check("03 passes the spec", specOk(r))
    const ids = r.output.layers.map(l => l.id)
    check("03 only those with overlapping prefixes get extra characters", _.isEqual(Object.keys(r.output.sources), ["kz-KZKZ1", "kz-WXYZ", "kz-ABCDX", "kz-ABCDEFJ", "kz-ABCDEFG"]))
    check("03 numbering starts from the second of the same type", ids.includes("kz-WXYZ-fill-2") && ids.includes("kz-WXYZ-line-2"))
    check("03 ids do not collide", _.uniq(ids).length === ids.length)
    result["03 id"] = { sources: Object.keys(r.output.sources), layers: ids, metadata: r.output.layers.map(l => l.metadata) }
}

// ------------------------------------------------------------------ 04 fonts

{
    const style: KazaLayer[] = [
        { id: "served", type: "symbol", textField: ["get", "name"], textFont: ["Noto Sans Regular"] },
        { id: "unserved", type: "symbol", textField: ["get", "name"], textFont: ["Open Sans Bold"] },
        { id: "combined", type: "symbol", textField: ["get", "name"], textFont: ["Noto Sans Regular", "Noto Sans CJK JP Regular"] },
        { id: "unset", type: "symbol", textField: ["get", "name"] },
        { id: "expression", type: "symbol", textField: ["get", "name"], textFont: ["step", ["zoom"], ["literal", ["Noto Sans Regular"]], 10, ["literal", ["Roboto Medium"]]] },
    ]
    const r = BuildMaplibreStyle({ kind: "layer", layer: layerOf("FONT-1111-1111-1111", "Labels", style) }, OPTIONS)
    check("04 passes the spec", specOk(r))
    const fonts = r.output.layers.map(l => (l as any).layout?.["text-font"])
    check("04 served fonts are kept", _.isEqual(fonts[0], ["Noto Sans Regular"]))
    check("04 fonts not served, or two together, become the default font", _.isEqual(fonts[1], ["Noto Sans CJK JP Regular"]) && _.isEqual(fonts[2], ["Noto Sans CJK JP Regular"]))
    check("04 default font when not written", _.isEqual(fonts[3], ["Noto Sans CJK JP Regular"]))
    check("04 expressions are kept", Array.isArray(fonts[4]) && fonts[4][0] === "step")
    check("04 warnings (not written is info)", _.isEqual(r.issues.map(i => [i.level, i.code]), [["warning", "font_replaced"], ["warning", "font_replaced"], ["info", "font_defaulted"], ["warning", "font_expression"]]))
    result["04 fonts"] = { fonts, issues: summary(r).issues }
}

// ------------------------------------------------------------------ 05 basemap

{
    const raster: BasemapDefinition = { id: "osm", label: { en_US: "OSM" }, type: "raster", tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], maxzoom: 19, attribution: "© OSM" }
    const r1 = BuildMaplibreStyle({ kind: "layer", layer: layerOf("RAST-1111-1111-1111", "r", LINE) }, { ...OPTIONS, basemap: { definition: raster, style: null, background: "#fafafa" } })
    check("05 raster: passes the spec", specOk(r1))
    check("05 raster: order of background, raster, layers", r1.output.layers.map(l => l.id).join() === "kazamap:background,kazamap:basemap,kz-RAST-line")

    // style basemap: relative URLs from the style URL; label fonts (undistributed ones) become the default font (the same font is one warning)
    const external: StyleSpecification = {
        version: 8,
        glyphs: "glyphs/{fontstack}/{range}.pbf",
        sprite: "/sprite/std",
        sources: {
            v: { type: "vector", tiles: ["tiles/{z}/{x}/{y}.pbf"], attribution: "basemap" },
        },
        layers: [
            { id: "bg", type: "background", paint: { "background-color": "#eee" } },
            { id: "road", type: "line", source: "v", "source-layer": "road" },
            { id: "label1", type: "symbol", source: "v", "source-layer": "label", layout: { "text-field": ["get", "name"], "text-font": ["NotoSansJP-Regular"] } },
            { id: "label2", type: "symbol", source: "v", "source-layer": "label", layout: { "text-field": ["get", "name"], "text-font": ["NotoSansJP-Regular"] } },
        ],
    }
    const def: BasemapDefinition = { id: "std", label: { en_US: "std" }, type: "style", url: "https://maps.example.com/styles/std/style.json" }
    const r2 = BuildMaplibreStyle({ kind: "layer", layer: layerOf("STYL-1111-1111-1111", "s", LINE) }, { ...OPTIONS, basemap: { definition: def, style: external, background: "#fff" } })
    check("05 style: passes the spec", specOk(r2))
    check("05 style: tiles come from the style URL", _.isEqual((r2.output.sources.v as any).tiles, ["https://maps.example.com/styles/std/tiles/{z}/{x}/{y}.pbf"]))
    check("05 style: sprite comes from the origin of the style URL", r2.output.sprite === "https://maps.example.com/sprite/std")
    check("05 style: glyphs are kazamap's", r2.output.glyphs === `${ORIGIN}/fonts/{fontstack}/{range}.pbf`)
    check("05 style: one font warning", _.isEqual(codes(r2), ["font_replaced"]) && r2.issues[0].params?.count === 2)
    // Without kazamap glyphs the basemap glyphs stay (fonts are not aligned)
    const r3 = BuildMaplibreStyle({ kind: "layer", layer: layerOf("STYL-1111-1111-1111", "s", LINE) }, { ...OPTIONS, glyphs: null, basemap: { definition: def, style: external, background: "#fff" } })
    check("05 style: basemap glyphs when kazamap has none", r3.output.glyphs === "https://maps.example.com/styles/std/glyphs/{fontstack}/{range}.pbf" && r3.issues.length === 0)
    // An unreadable style is the background only
    const r4 = BuildMaplibreStyle({ kind: "layer", layer: layerOf("STYL-1111-1111-1111", "s", LINE) }, { ...OPTIONS, basemap: { definition: def, style: null, background: "#123456" } })
    check("05 style cannot be read: background only", r4.output.layers.map(l => l.id).join() === "kazamap:background,kz-STYL-line" && _.isEqual(codes(r4), ["basemap_unavailable"]))
    result["05 basemap"] = { raster: summary(r1), style: summary(r2), basemap_glyphs: r3.output.glyphs, unavailable: summary(r4).issues }
}

// ------------------------------------------------------------------ 06 custom protocols

{
    const external: StyleSpecification = {
        version: 8,
        sources: {
            pm: { type: "vector", url: "pmtiles://https://maps.example.com/std.pmtiles" },
            cog: { type: "raster", tiles: ["cog:///cogs/R1/1.tif"], tileSize: 256 },
        },
        layers: [
            { id: "pm-fill", type: "fill", source: "pm", "source-layer": "water" },
            { id: "cog-raster", type: "raster", source: "cog" },
        ],
    }
    const basemap = { definition: { id: "p", label: { en_US: "p" }, type: "style", url: "https://maps.example.com/style.json" } satisfies BasemapDefinition, style: external, background: "#fff" }
    const web = BuildMaplibreStyle({ kind: "layer", layer: layerOf("PROT-1111-1111-1111", "p", LINE) }, { ...OPTIONS, basemap })
    check("06 web: passes the spec", specOk(web))
    check("06 web: keeps both", "pm" in web.output.sources && "cog" in web.output.sources)
    check("06 web: relative URLs inside cog:// become absolute too", _.isEqual((web.output.sources.cog as any).tiles, ["cog://https://maps.example.com/cogs/R1/1.tif"]))
    check("06 web: reports what was kept", _.isEqual(web.issues.map(i => [i.level, i.code, i.params?.protocol]), [["info", "protocol_kept", "pmtiles"], ["info", "protocol_kept", "cog"]]))
    const native = BuildMaplibreStyle({ kind: "layer", layer: layerOf("PROT-1111-1111-1111", "p", LINE) }, { ...OPTIONS, basemap, platform: "native" })
    check("06 native: passes the spec", specOk(native))
    check("06 native: cog:// is dropped with its source and layer", !("cog" in native.output.sources) && !native.output.layers.some(l => l.id === "cog-raster"))
    check("06 native: reports what was dropped and kept", _.isEqual(native.issues.map(i => [i.level, i.code]), [["warning", "protocol_dropped"], ["info", "protocol_kept"]]))
    result["06 custom protocols"] = { web: web.issues, native: native.issues }
}

// ------------------------------------------------------------------ 07 URLs unreachable from outside

{
    const r = BuildMaplibreStyle({ kind: "layer", layer: layerOf("HOST-1111-1111-1111", "h", LINE) }, { ...OPTIONS, origin: "http://localhost:5173" })
    check("07 localhost is reported once per origin", _.isEqual(codes(r), ["unreachable_url"]) && r.issues[0].params?.origin === "http://localhost:5173")
    const hosts = [
        "localhost", "kazamap.localhost", "nas.local", "db.internal", "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.10",
        "169.254.169.254", "100.64.0.1", "[::1]", "[fd00::1]", "[fe80::1]", "tile",
        // Trailing dot, IPv6 that maps IPv4 (also the URL hostname form)
        "localhost.", "[::ffff:127.0.0.1]", new URL("http://[::ffff:192.168.0.1]/").hostname,
        "172.32.0.1", "8.8.8.8", "kazamap.example.com", "[2001:db8::1]", "kazamap.example.com.", new URL("http://[::ffff:8.8.8.8]/").hostname,
    ]
    const table = Object.fromEntries(hosts.map(h => [h, IsUnreachableHost(h)]))
    check("07 unreachable", hosts.slice(0, 18).every(h => table[h]))
    check("07 reachable", hosts.slice(18).every(h => !table[h]))
    check("07 non-http(s) is not checked", UnreachableOrigin("mapbox://styles/x") === null && UnreachableOrigin("pmtiles://http://127.0.0.1/a.pmtiles") === "http://127.0.0.1")
    check("07 ResolveUrl keeps {}", ResolveUrl("/a/{z}/{x}/{y}.pbf?v=1", "http://h:1") === "http://h:1/a/{z}/{x}/{y}.pbf?v=1")
    check("07 ResolveUrl does not restore the original %7B...%7D", ResolveUrl("/a/{z}/%7Bname%7D/{x}/{y}.pbf?q=%7Bx%7D", "http://h:1") === "http://h:1/a/{z}/%7Bname%7D/{x}/{y}.pbf?q=%7Bx%7D")
    result["07 URLs unreachable from outside"] = { issues: summary(r).issues, hosts: table }
}

// ------------------------------------------------------------------ 08 styles that cannot be converted

{
    const broken = [{ id: "x", type: "no-such-type" }] as unknown as KazaLayer[]
    const r = BuildMaplibreStyle({ kind: "layer", layer: layerOf("BRKN-1111-1111-1111", "Broken", broken) }, OPTIONS)
    check("08 removed with a warning", r.output.layers.length === 0 && _.isEqual(codes(r), ["layer_invalid"]))
    result["08 style that cannot be converted"] = summary(r).issues
    const gone = BuildMaplibreStyle({ kind: "layer", layer: layerOf("GONE-1111-1111-1111", "Source gone", LINE, { drawable: false }) }, OPTIONS)
    check("08 an undrawable layer in per-layer export is exported with a warning", specOk(gone) && gone.output.layers.map(l => l.id).join() === "kz-GONE-line" && _.isEqual(codes(gone), ["layer_undrawable"]))
    result["08 undrawable layer in per-layer export"] = summary(gone).issues
}

// ------------------------------------------------------------------ 09 webui initial style

{
    const kinds = ["point", "line", "polygon", "any"] as const
    const out: Record<string, unknown> = {}
    for (const kind of kinds) {
        const r = BuildMaplibreStyle({ kind: "layer", layer: layerOf("INIT-1111-1111-1111", kind, initialStyle(kind, "#1976d2")) }, OPTIONS)
        check(`09 ${kind}: passes the spec`, specOk(r))
        out[kind] = { layers: r.output.layers.map(l => l.id), issues: codes(r) }
    }
    result["09 initial styles of the webui"] = out
}

// ------------------------------------------------------------------ 10 mapbox-json: unchanged things

const mapboxErrors = (style: MapboxStyle) => mapboxSpec.validate(style).map(e => e.message)
const mapboxCodes = (r: ExportResult<MapboxStyle>) => r.issues.map(i => i.code)

{
    const layers = [layerOf("AAAA-1111-1111-1111", "Top", LINE), layerOf("DDDD-1111-1111-1111", "Bottom", POLY)]
    const items = [{ uid: "AAAA-1111-1111-1111", visible: true, opacity: 1 }, { uid: "DDDD-1111-1111-1111", visible: true, opacity: 0.5 }]
    const view = { center: [139.7, 35.68] as [number, number], zoom: 11.5, bearing: 0, pitch: 0 }
    const target = { kind: "map" as const, uid: "MAP3-0000-0000-0000", name: "mapbox", items, layers, view }
    const maplibre = BuildMaplibreStyle(target, OPTIONS)
    const r = BuildMapboxStyle(target, OPTIONS)
    check("10 unchanged", _.isEqual(r.output, maplibre.output))
    check("10 no warnings", r.issues.length === 0)
    check("10 passes Mapbox validation", mapboxErrors(r.output).length === 0)
    result["10 mapbox-json: unchanged parts"] = { layers: r.output.layers.map(l => l.id), mapbox_errors: mapboxErrors(r.output) }
}

// ------------------------------------------------------------------ 11 mapbox-json: MapLibre-only things

{
    const src = { type: "vector", tiles: ["https://t.example.com/{z}/{x}/{y}.pbf"] } as const
    const style = {
        version: 8,
        centerAltitude: 100,
        roll: 10,
        state: { mode: { default: "day" } },
        "font-faces": { "Noto Sans Regular": "https://f.example.com/noto.ttf" },
        sky: { "sky-color": "#88c", "fog-color": "#ccc", "atmosphere-blend": 0.5 },
        projection: { type: "globe" },
        sprite: [{ id: "default", url: "https://s.example.com/a" }, { id: "extra", url: "https://s.example.com/b" }],
        glyphs: "https://g.example.com/{fontstack}/{range}.pbf",
        sources: {
            v: src,
            mlt: { type: "vector", tiles: ["https://t.example.com/mlt/{z}/{x}/{y}"], encoding: "mlt" },
            mvt: { type: "vector", tiles: ["https://t.example.com/mvt/{z}/{x}/{y}"], encoding: "mvt" },
            dem: { type: "raster-dem", tiles: ["https://t.example.com/dem/{z}/{x}/{y}.png"], encoding: "custom", redFactor: 1, greenFactor: 1, blueFactor: 1, baseShift: 0 },
            dem2: { type: "raster-dem", tiles: ["https://t.example.com/dem2/{z}/{x}/{y}.png"] },
            r: { type: "raster", tiles: ["https://t.example.com/r/{z}/{x}/{y}.png"], tileSize: 256 },
        },
        layers: [
            { id: "relief", type: "color-relief", source: "dem2", paint: { "color-relief-color": ["interpolate", ["linear"], ["elevation"], 0, "#000", 1000, "#fff"] } },
            { id: "state-paint", type: "fill", source: "v", "source-layer": "a", paint: { "fill-color": ["case", ["==", ["global-state", "mode"], "day"], "#fff", "#000"], "fill-opacity": 0.5 } },
            { id: "state-filter", type: "fill", source: "v", "source-layer": "a", filter: ["==", ["global-state", "mode"], "day"] },
            { id: "lines", type: "line", source: "v", "source-layer": "a", layout: { "line-miter-limit": ["get", "m"], "line-round-limit": 1.05 } },
            {
                id: "labels", type: "symbol", source: "v", "source-layer": "a",
                layout: {
                    "text-field": ["get", "name"], "text-overlap": "always", "icon-overlap": "cooperative", "icon-allow-overlap": true,
                    "icon-padding": [1, 2, 3, 4], "text-rotation-alignment": "viewport-glyph",
                    "text-variable-anchor-offset": ["literal", ["top", [0, 1], "bottom", [0, -1]]],
                },
            },
            { id: "labels2", type: "symbol", source: "v", "source-layer": "a", layout: { "text-field": ["join", ["literal", ["a", "b"]], ", "], "icon-padding": [2] } },
            { id: "raster", type: "raster", source: "r", paint: { resampling: "nearest" } },
            { id: "shade", type: "hillshade", source: "dem2", paint: { "hillshade-method": "multidirectional", "hillshade-illumination-direction": [270, 315], "hillshade-illumination-altitude": [30, 30], "hillshade-shadow-color": ["#000"], "hillshade-highlight-color": "#fff", resampling: "nearest" } },
            { id: "mlt-fill", type: "fill", source: "mlt", "source-layer": "a" },
            { id: "dem-shade", type: "hillshade", source: "dem" },
        ],
    } as unknown as StyleSpecification
    // The validation of a sprite array iterates with for...in, so it also sees ansuko's prototype (methods added to arrays). Only the validation gets a single URL
    check("11 the input passes the MapLibre spec", validateStyleMin({ ...style, sprite: "https://s.example.com/a" }).length === 0)
    const r = ToMapboxStyle(style)
    const out = r.output
    const layer = (id: string) => out.layers.find(l => l.id === id) as any
    check("11 top-level keys are dropped", ["centerAltitude", "roll", "state", "font-faces", "sky"].every(k => !(k in out)))
    check("11 sky is approximated by fog", _.isEqual(out.fog, { color: "#ccc", "high-color": "#88c" }))
    check("11 projection is { name }", _.isEqual(out.projection, { name: "globe" }))
    check("11 sprite is the URL of default", out.sprite === "https://s.example.com/a")
    check("11 mlt and custom sources are dropped (and their layers)", !("mlt" in out.sources) && !("dem" in out.sources) && !layer("mlt-fill") && !layer("dem-shade"))
    check("11 mvt only loses encoding", _.isEqual(out.sources.mvt, { type: "vector", tiles: ["https://t.example.com/mvt/{z}/{x}/{y}"] }))
    check("11 color-relief is dropped", !layer("relief"))
    check("11 global-state properties are dropped", layer("state-paint").paint["fill-color"] === undefined && layer("state-paint").paint["fill-opacity"] === 0.5)
    check("11 a global-state filter drops only the filter", layer("state-filter") && !("filter" in layer("state-filter")))
    check("11 line-miter-limit reading a feature is dropped; a constant is kept", layer("lines").layout["line-miter-limit"] === undefined && layer("lines").layout["line-round-limit"] === 1.05)
    const labels = layer("labels").layout
    check("11 *-overlap → *-allow-overlap", labels["text-allow-overlap"] === true && labels["icon-allow-overlap"] === false && !("text-overlap" in labels) && !("icon-overlap" in labels))
    check("11 icon-padding is a number (the larger one)", labels["icon-padding"] === 4 && layer("labels2").layout["icon-padding"] === 2)
    check("11 viewport-glyph → viewport", labels["text-rotation-alignment"] === "viewport")
    check("11 text-variable-anchor-offset is dropped", !("text-variable-anchor-offset" in labels))
    check("11 a join text-field is dropped", layer("labels2").layout["text-field"] === undefined)
    check("11 raster resampling -> raster-resampling", _.isEqual(layer("raster").paint, { "raster-resampling": "nearest" }))
    check("11 hillshade: arrays use the first element; method etc. are dropped", _.isEqual(layer("shade").paint, { "hillshade-illumination-direction": 270, "hillshade-shadow-color": "#000", "hillshade-highlight-color": "#fff" }))
    const errors = mapboxErrors(out)
    check("11 passes Mapbox validation", errors.length === 0)
    check("11 the input style is not changed", (style.layers[4] as any).layout["text-overlap"] === "always")
    result["11 mapbox-json: things only MapLibre has"] = {
        style: out,
        issues: r.issues.map(i => _.omitBy({ ...i }, v => v === undefined)),
        mapbox_errors: errors,
    }
}

// ------------------------------------------------------------------ 12 mapbox-json: custom protocols

{
    const external: StyleSpecification = {
        version: 8,
        sources: {
            pm: { type: "vector", url: "pmtiles://https://maps.example.com/std.pmtiles" },
            cog: { type: "raster", tiles: ["cog:///cogs/R1/1.tif"], tileSize: 256 },
        },
        layers: [
            { id: "pm-fill", type: "fill", source: "pm", "source-layer": "water" },
            { id: "cog-raster", type: "raster", source: "cog" },
        ],
    }
    const basemap = { definition: { id: "p", label: { en_US: "p" }, type: "style", url: "https://maps.example.com/style.json" } satisfies BasemapDefinition, style: external, background: "#fff" }
    const r = BuildMapboxStyle({ kind: "layer", layer: layerOf("PROT-1111-1111-1111", "p", LINE) }, { ...OPTIONS, basemap })
    check("12 both are dropped", _.isEqual(Object.keys(r.output.sources), ["kz-PROT"]) && r.output.layers.map(l => l.id).join() === "kz-PROT-line")
    check("12 reports the drop", _.isEqual(r.issues.map(i => [i.level, i.code, i.params?.protocol]), [["warning", "protocol_dropped", "pmtiles"], ["warning", "protocol_dropped", "cog"]]))
    check("12 passes Mapbox validation", mapboxErrors(r.output).length === 0)
    result["12 mapbox-json: custom protocols"] = r.issues.map(i => _.omitBy({ ...i }, v => v === undefined))
}

// ------------------------------------------------------------------ 13 mapbox-json: webui initial style

{
    const out: Record<string, unknown> = {}
    for (const kind of ["point", "line", "polygon", "any"] as const) {
        const r = BuildMapboxStyle({ kind: "layer", layer: layerOf("INIT-1111-1111-1111", kind, initialStyle(kind, "#1976d2")) }, OPTIONS)
        check(`13 ${kind}: no mapbox warnings`, !mapboxCodes(r).some(c => c.startsWith("mapbox_")))
        check(`13 ${kind}: passes Mapbox validation`, mapboxErrors(r.output).length === 0)
        out[kind] = { issues: mapboxCodes(r), mapbox_errors: mapboxErrors(r.output) }
    }
    result["13 mapbox-json: initial styles of the webui"] = out
}

// ------------------------------------------------------------------ 14 mapbox-json: value positions and inside expressions

{
    const polygon = { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }
    const style = {
        version: 8,
        glyphs: "https://g.example.com/{fontstack}/{range}.pbf",
        sources: { v: { type: "vector", tiles: ["https://t.example.com/{z}/{x}/{y}.pbf"] } },
        layers: [
            // A match label and "join" in the stops of an old-style function are not operators (the layer / property is not dropped)
            { id: "label-join", type: "line", source: "v", "source-layer": "a", filter: ["match", ["get", "class"], ["join", "road"], true, false], paint: { "line-color": { property: "kind", type: "categorical", stops: [["join", "#f00"]] } } },
            // within that reads geometry also reads the feature (a constant property is dropped); an expression only of zoom is kept
            { id: "within", type: "line", source: "v", "source-layer": "a", layout: { "line-join": "miter", "line-miter-limit": ["case", ["within", polygon], 3, 2], "line-round-limit": ["interpolate", ["linear"], ["zoom"], 0, 1, 10, 2] } },
            // viewport-glyph inside an expression also becomes viewport
            { id: "glyph-step", type: "symbol", source: "v", "source-layer": "a", layout: { "text-field": "x", "text-rotation-alignment": ["step", ["zoom"], "map", 10, "viewport-glyph"] } },
        ],
    } as unknown as StyleSpecification
    check("14 the input passes the MapLibre spec", validateStyleMin(style).length === 0)
    const r = ToMapboxStyle(style)
    const layer = (id: string) => r.output.layers.find(l => l.id === id) as any
    check("14 a match label or a stops join does not drop the layer", !!layer("label-join") && _.isEqual(layer("label-join").filter, style.layers[0].filter) && layer("label-join").paint["line-color"] !== undefined)
    check("14 line-miter-limit in within is dropped; line-round-limit with zoom is kept", layer("within").layout["line-miter-limit"] === undefined && Array.isArray(layer("within").layout["line-round-limit"]))
    check("14 viewport-glyph inside an expression -> viewport", _.isEqual(layer("glyph-step").layout["text-rotation-alignment"], ["step", ["zoom"], "map", 10, "viewport"]))
    const errors = mapboxErrors(r.output)
    check("14 passes Mapbox validation", errors.length === 0)
    result["14 mapbox-json: value positions and inside expressions"] = {
        layers: r.output.layers,
        issues: r.issues.map(i => _.omitBy({ ...i }, v => v === undefined)),
        mapbox_errors: errors,
    }
}

// ------------------------------------------------------------------ 15 PMTiles export as the tile source

{
    const layer = layerOf("PMTL-1111-1111-1111", "Baked", LINE, { tile_url: "pmtiles:///pmtiles/PMTL/1.pmtiles" })
    const web = BuildMaplibreStyle({ kind: "layer", layer }, OPTIONS)
    check("15 web: passes the spec", specOk(web))
    check("15 web: absolute pmtiles:// in url", _.isEqual(web.output.sources["kz-PMTL"], { type: "vector", url: `pmtiles://${ORIGIN}/pmtiles/PMTL/1.pmtiles` }))
    check("15 web: reports what was kept", _.isEqual(codes(web), ["protocol_kept"]))
    const mapbox = BuildMapboxStyle({ kind: "layer", layer }, OPTIONS)
    check("15 mapbox: dropped with source and layer", Object.keys(mapbox.output.sources).length === 0 && mapbox.output.layers.length === 0)
    result["15 using the PMTiles export as the tile source"] = { web: summary(web), mapbox: mapbox.issues.map(i => _.omitBy({ ...i }, v => v === undefined)) }
}

// ------------------------------------------------------------------ 16 Flutter / React Native code samples

{
    // A ' and a newline in the name (embedding and comment check). PMTiles layers (MapLibre Native keeps them, Mapbox drops them)
    const quoted: KazaLayer[] = [{ id: "label", type: "symbol", textField: ["get", "name"] }, ...LINE]
    const layers = [
        layerOf("CODE-1111-1111-1111", "it's '''\nkazamap", quoted),
        layerOf("PMTL-1111-1111-1111", "Baked", POLY, { tile_url: "pmtiles:///pmtiles/PMTL/1.pmtiles" }),
    ]
    const items = layers.map(l => ({ uid: l.uid, visible: true, opacity: 1 }))
    const view = { center: [139.7, 35.68] as [number, number], zoom: 11.5, bearing: 10, pitch: 30 }
    const map = { kind: "map" as const, uid: "MAPC-0000-0000-0000", name: "Code sample map\nline 2", items, layers, view }
    const single = { kind: "layer" as const, layer: layers[0] }
    const { platform: _platform, ...options } = OPTIONS
    /** The embedded JSON (Dart r'''...''' ; TSX from after = up to the blank line). */
    const embedded = (code: string, language: "dart" | "tsx") => language === "dart"
        ? code.slice(code.indexOf("r'''\n") + 5, code.indexOf("\n''';"))
        : code.slice(code.indexOf(" = {\n") + 3, code.indexOf("\n\nexport const"))
    /** The widget / component part (checks the view). */
    const body = (code: string, language: "dart" | "tsx") => code.slice(code.indexOf(language === "dart" ? "class KazamapMap" : "export const KazamapMap"))
    const out: Record<string, unknown> = {}
    for (const sdk of Object.keys(CODE_SDKS) as CodeSdk[]) {
        const info = CODE_SDKS[sdk]
        const r = BuildCodeSample(sdk, map, options)
        const code = r.output.code
        const expected = info.platform === "mapbox"
            ? BuildMapboxStyle(map, options)
            : BuildMaplibreStyle(map, { ...options, platform: "native" })
        const json = embedded(code, info.language)
        check(`16 ${sdk}: the embedded JSON reads back as the same style`, _.isEqual(JSON.parse(json), expected.output) && r.output.style === null)
        check(`16 ${sdk}: the warnings are those of the embedded style`, _.isEqual(r.issues, expected.issues))
        check(`16 ${sdk}: pmtiles:// is kept for MapLibre Native and dropped for Mapbox`, info.platform === "mapbox"
            ? !json.includes("pmtiles://") && r.issues.some(i => i.code === "protocol_dropped")
            : json.includes("pmtiles://") && r.issues.some(i => i.code === "protocol_kept"))
        check(`16 ${sdk}: no ' in the embedded JSON`, !json.includes("'"))
        check(`16 ${sdk}: a newline in the name becomes a space in the comment`, code.startsWith("// kazamap style export: Code sample map line 2\n"))
        check(`16 ${sdk}: the verified version`, code.includes(`${info.package} ${info.version}`))
        check(`16 ${sdk}: the token is a placeholder (Mapbox only)`, code.includes("<YOUR_MAPBOX_ACCESS_TOKEN>") === (info.platform === "mapbox"))
        check(`16 ${sdk}: view`, body(code, info.language).includes("139.7") && body(code, info.language).includes("11.5"))
        if (info.platform === "mapbox") {
            check(`16 ${sdk}: passes Mapbox validation`, mapboxErrors(JSON.parse(json)).length === 0)
        }
        // Separate files. Languages without a translation use the core English comments (language pack translations are checked in the pack repository, e.g. style_export_jp.ts)
        const file = BuildCodeSample(sdk, map, options, { styleFile: true, locale: "fr_FR" }).output
        check(`16 ${sdk}: the JSON in a separate file is the same style`, !!file.style && _.isEqual(JSON.parse(file.style.json), expected.output))
        check(`16 ${sdk}: not embedded in the code when in a separate file`, !file.code.includes("\"version\": 8") && file.code.includes("kazamap_style.json"))
        check(`16 ${sdk}: a language without a translation gets English comments`, file.code.startsWith("// kazamap style export: Code sample map line 2\n"))
        // Do not write the view (per-layer export has no view in the style)
        const noCamera = BuildCodeSample(sdk, map, options, { camera: false }).output.code
        check(`16 ${sdk}: can choose not to write the view`, !body(noCamera, info.language).includes("139.7"))
        const one = BuildCodeSample(sdk, single, options).output.code
        check(`16 ${sdk}: per-layer export does not write the view`, !/zoom|Camera\b/i.test(body(one, info.language)))
        out[sdk] = {
            map: code.split("\n").filter((_l, i, a) => !(i > 12 && i < a.length - 26)),
            map_file: file.code.split("\n"),
            map_no_camera: body(noCamera, info.language).split("\n"),
            layer: one.split("\n").filter((_l, i, a) => i < 6 || i >= a.length - 12),
        }
    }
    // Languages without a translation use English (that the language pack translations cover every key is checked in the pack repository)
    check("16 a language without a translation uses English", _.isEqual(CodeTextsFor("fr_FR"), CODE_TEXTS) && _.isEqual(CodeTextsFor(null), CODE_TEXTS))
    result["16 code samples for Flutter and React Native"] = out
}

// ------------------------------------------------------------------ 17 CartoCSS

{
    const carto = { mapnik: "3.0.22" as MapnikVersion, steps: 5 }
    const out: Record<string, unknown> = {}
    /** The shape kept in golden (.mss is a list of lines; issues exclude message). */
    const cartoSummary = (r: ExportResult<CartoProject>) => ({
        mss: r.output.mss.split("\n"),
        issues: r.issues.map(i => _.omitBy({ ...i, message: undefined }, v => v === undefined)),
    })
    const cartoOf = (style: KazaLayer[], extra: Partial<ExportLayer> = {}, options: Partial<typeof carto> = {}) =>
        BuildCartoCss({ kind: "layer", layer: layerOf("CRTO-1111-1111-1111", "carto", style, extra) }, OPTIONS, { ...carto, ...options })
    /** "name: value;" inside .mss (including inside nested blocks). */
    const declarations = (mss: string) => [...mss.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([a-z-]+): ([^;{}]+);/g)].map(m => ({ css: m[1], value: m[2].trim() }))
    const allMss: string[] = []

    // 17-1 check the mapping table against reference.json (name, type, whether it accepts expressions). Enum values that appear in .mss are also checked afterwards against all outputs
    const TYPE_OF: Record<string, (t: unknown) => boolean> = {
        color: t => t === "color", float: t => t === "float", unsigned: t => t === "unsigned", boolean: t => t === "boolean",
        keyword: t => Array.isArray(t), numbers: t => t === "numbers", functions: t => t === "functions", fonts: t => t === "string",
    }
    const references = Object.fromEntries(MAPNIK_VERSIONS.map(v => {
        const props = Object.values(mapnikReference(v).symbolizers).flatMap(s => Object.values(s)).filter(p => p.css)
        return [v, new Map(props.map(p => [p.css!, p]))]
    }))
    const table: Record<string, string[]> = {}
    for (const v of MAPNIK_VERSIONS) {
        const ref = references[v]
        const problems: string[] = []
        for (const [type, rule] of Object.entries(CARTO_TABLE.layers)) {
            for (const p of rule!.properties) {
                const r = ref.get(p.css)
                if (!r) { problems.push(`${type}.${p.css}: not in reference`); continue }
                if (!TYPE_OF[p.type](r.type)) { problems.push(`${type}.${p.css}: ${p.type} ≠ ${JSON.stringify(r.type)}`) }
                // Properties written as a linear expression ([column] * a + b) must accept expressions
                if ((p.linear ?? (!p.convert && p.type === "float")) && !r.expression) { problems.push(`${type}.${p.css}: no expression`) }
            }
            for (const css of Object.keys(rule!.constants ?? {})) {
                if (!ref.get(css)) { problems.push(`${type}.${css}: not in reference`) }
            }
        }
        if (!ref.get("text-name")?.expression) { problems.push("text-name: no expression") }
        check(`17-1 ${v}: the mapping table is in reference`, problems.length === 0)
        table[v] = problems
    }
    out["17-1 mapping table and reference"] = table

    // 17-2 filter -> selector
    const FILTERS: Record<string, unknown> = {
        eq: ["==", ["get", "kind"], "a'b"],
        ne_number: ["!=", ["get", "n"], 1.5],
        swapped: ["<", 10, ["get", "n"]],
        to_number: [">=", ["to-number", ["get", "n"]], 3],
        all_any_not: ["all", ["==", ["get", "a"], 1], ["any", ["!", [">", ["get", "b"], 2]], ["!", ["has", "c"]]]],
        not_any: ["!", ["any", ["==", ["get", "a"], 1], ["==", ["get", "a"], 2]]],
        in: ["in", ["get", "kind"], ["literal", ["x", "y"]]],
        not_in: ["!", ["in", ["get", "kind"], ["literal", ["x", "y"]]]],
        match: ["match", ["get", "kind"], ["x", "y"], true, false],
        match_default_true: ["match", ["get", "kind"], "z", false, true],
        geometry_type: ["==", ["geometry-type"], "Polygon"],
        legacy: ["all", ["==", "kind", "x"], ["in", "n", 1, 2], ["!has", "c"], ["==", "$type", "Polygon"]],
        quoted_keys: ["all", ["==", ["get", "種別"], "駅"], ["==", ["get", "zoom"], 3], ["==", ["get", "a b"], true], ["==", ["get", "x"], null]],
        clause_dropped: ["all", ["==", ["get", "a"], 1], ["within", { type: "Polygon", coordinates: [] }]],
        whole_dropped: ["any", ["==", ["get", "a"], 1], ["within", { type: "Polygon", coordinates: [] }]],
        double_quote: ["==", ["get", "a"], "say \"hi\""],
        never: false,
    }
    const filters: Record<string, unknown> = {}
    for (const [name, filter] of Object.entries(FILTERS)) {
        const r = cartoOf([{ id: "fill", type: "fill", color: "#123456", filter } as KazaLayer])
        const selectors = r.output.mss.split("\n").filter(l => l.startsWith("#"))
        filters[name] = { selectors, issues: r.issues.map(i => i.code) }
        allMss.push(r.output.mss)
    }
    const sel = (name: string) => (filters[name] as { selectors: string[] }).selectors
    check("17-2 strings are \"...\" (' is kept as is)", sel("eq")[0] === `#kz-CRTO::fill[kind = "a'b"] {`)
    check("17-2 value <op> column is flipped", sel("swapped")[0] === "#kz-CRTO::fill[n > 10] {")
    check("17-2 all / any / ! become a list of selectors", sel("all_any_not").length === 2 && sel("all_any_not")[1].includes("[c = null]") && sel("all_any_not")[0].includes("[b <= 2]"))
    check("17-2 !(any) is an AND of !=", sel("not_any")[0] === "#kz-CRTO::fill[a != 1][a != 2] {")
    check("17-2 in and match (boolean)", sel("in").length === 2 && _.isEqual(sel("in"), sel("match")) && sel("not_in")[0].includes("[kind != \"x\"][kind != \"y\"]"))
    check("17-2 a match whose default is true uses != ", sel("match_default_true")[0] === "#kz-CRTO::fill[kind != \"z\"] {")
    check("17-2 geometry-type", sel("geometry_type")[0] === "#kz-CRTO::fill[\"mapnik::geometry_type\" = polygon] {")
    check("17-2 old-style filters are read too", sel("legacy").length === 2 && sel("legacy")[0].includes("[\"mapnik::geometry_type\" = polygon]"))
    check("17-2 non-alphanumeric columns and zoom are \"...\"", sel("quoted_keys")[0] === "#kz-CRTO::fill[\"種別\" = \"駅\"][\"zoom\" = 3][\"a b\" = true][x = null] {")
    check("17-2 only the conditions that cannot be written are dropped from the outermost all", sel("clause_dropped")[0] === "#kz-CRTO::fill[a = 1] {" && (filters.clause_dropped as { issues: string[] }).issues.includes("cartocss_dropped"))
    check("17-2 a condition that cannot be written inside any drops the whole filter", sel("whole_dropped")[0] === "#kz-CRTO::fill {")
    check("17-2 values containing \" cannot be written (carto 1.2.0)", sel("double_quote")[0] === "#kz-CRTO::fill {")
    check("17-2 an always-false filter removes the layer", sel("never").length === 0)
    out["17-2 filter"] = filters

    // 17-3 zoom: minzoom / maxzoom (z+1); zoom expressions become integer zoom stops
    {
        const r = cartoOf([
            { id: "line", type: "line", color: "#000", width: ["interpolate", ["linear"], ["zoom"], 10, 1, 13, 4], minzoom: 9, maxzoom: 15 },
            { id: "step", type: "line", color: ["step", ["zoom"], "#000", 12, "#f00"], minzoom: 8.5 },
        ])
        const mss = r.output.mss
        check("17-3 minzoom / maxzoom use z+1 (maxzoom is exclusive)", mss.includes("#kz-CRTO::line[zoom >= 10][zoom <= 15] {"))
        check("17-3 a zoom interpolate becomes integer zoom stops (unconditional below, open above)", mss.includes("  line-width: 1;") && mss.includes("[zoom = 12] { line-width: 2; }") && mss.includes("[zoom >= 14] { line-width: 4; }"))
        check("17-3 zoom step", mss.includes("[zoom >= 13] { line-color: #ff0000; }"))
        check("17-3 a fractional minzoom is rounded up with a warning", mss.includes("#kz-CRTO::line-2[zoom >= 10] {") && r.issues.some(i => i.code === "cartocss_approximated" && i.path?.[0] === "minzoom"))
        allMss.push(mss)
        out["17-3 zoom"] = cartoSummary(r)
    }

    // 17-4 data expressions (also reads ones wrapped by map opacity)
    {
        const layer = layerOf("DATA-1111-1111-1111", "Data", [
            { id: "match", type: "circle", color: ["match", ["to-string", ["get", "kind"]], "1", "#e41a1c", "x", "#377eb8", "#999999"], radius: 4 },
            { id: "step", type: "fill", color: ["step", ["get", "pop"], "#eeeeee", 10, "#cccccc", 100, "#333333"] },
            { id: "interp", type: "line", width: ["interpolate", ["linear"], ["to-number", ["get", "pop"]], 0, 1, 100, 11], color: ["interpolate", ["linear"], ["get", "pop"], 0, "#000000", 100, "#ffffff"] },
            { id: "missing", type: "fill", opacity: ["case", ["==", ["get", "pop"], null], 0.1, ["step", ["get", "pop"], 0.5, 10, 0.9]] },
        ])
        const map = { kind: "map" as const, uid: "MAPD", name: "Map", items: [{ uid: layer.uid, visible: true, opacity: 0.5 }], layers: [layer], view: null }
        const r = BuildCartoCss(map, OPTIONS, { ...carto, steps: 2 })
        const mss = r.output.mss
        check("17-4 match: the default is unconditional; numeric to-string labels are compared as numbers", mss.includes("  marker-fill: #999999;") && mss.includes("[kind = 1] { marker-fill: #e41a1c; }") && mss.includes("[kind = \"x\"] { marker-fill: #377eb8; }"))
        check("17-4 step: non-overlapping ranges", mss.includes("[pop >= 10][pop < 100] { polygon-fill: #cccccc; }") && mss.includes("[pop >= 100] { polygon-fill: #333333; }"))
        check("17-4 a numeric interpolate becomes a linear expression", mss.includes("[pop >= 0][pop < 100] { line-width: [pop] * 0.1 + 1;"))
        check("17-4 a color interpolate becomes steps", mss.includes("[pop >= 0][pop < 50] {") && mss.includes("line-color: #404040;") && r.issues.some(i => i.code === "cartocss_approximated"))
        check("17-4 NULL branch and map opacity (["*", expression, 0.5])", mss.includes("[pop = null] { polygon-opacity: 0.05; }") && mss.includes("[pop >= 10] { polygon-opacity: 0.45; }"))
        allMss.push(mss)
        out["17-4 data expressions"] = cartoSummary(r)
    }

    // 17-4b compared values follow the column type. When the type is unknown, only the to-string label is inferred
    {
        const style: KazaLayer[] = [
            { id: "bool", type: "circle", color: ["match", ["to-string", ["get", "open"]], "true", "#00ff00", "#ff0000"] },
            { id: "decimal", type: "circle", color: ["match", ["get", "rate"], "1.50", "#0000ff", "#999999"] },
            { id: "code", type: "circle", color: ["match", ["get", "code"], "01", "#111111", "1", "#222222", "#999999"] },
            { id: "filter", type: "circle", color: "#000", filter: ["all", ["==", ["get", "rate"], "2.0"], ["==", ["get", "code"], 1]] },
        ]
        const data = { kind: "query" as const, sql: "SELECT 1", geom_column: "geom", srid: 4326, search_path: null }
        const typed = cartoOf(style, { data: { ...data, columns: { open: "boolean", rate: "decimal", code: "string" } } }).output.mss
        const guessed = cartoOf(style, { data }).output.mss
        check("17-4b when the type is known: boolean is a boolean, numeric is a number, string columns are strings", typed.includes("[open = true] { marker-fill: #00ff00; }") && typed.includes("[rate = 1.50] { marker-fill: #0000ff; }")
            && typed.includes("[code = \"01\"] { marker-fill: #111111; }") && typed.includes("[code = \"1\"] { marker-fill: #222222; }")
            && typed.includes("#kz-CRTO::circle-4[rate = 2.0][code = \"1\"] {"))
        check("17-4b when the type is unknown, only to-string labels are inferred", guessed.includes("[open = true]") && guessed.includes("[rate = \"1.50\"]") && guessed.includes("[code = \"01\"]"))
        allMss.push(typed, guessed)
        out["17-4b column types"] = { typed: typed.split("\n"), guessed: guessed.split("\n") }
    }

    // 17-5 dropped things
    {
        const r = cartoOf([
            { id: "ext", type: "fill-extrusion", color: "#000", height: 10 },
            { id: "heat", type: "heatmap" },
            { id: "icon", type: "symbol", iconImage: "marker" },
            { id: "literal", type: "symbol", textField: "fixed text" },
            { id: "zoomtext", type: "symbol", textField: ["step", ["zoom"], ["get", "a"], 10, ["get", "b"]] },
            { id: "circle", type: "circle", color: "#000", blur: 1 },
            { id: "line", type: "line", color: "#000", gapWidth: 2, width: ["interpolate", ["linear"], ["zoom"], 5, ["get", "w"], 10, 2] },
            { id: "coalesce", type: "line", color: ["coalesce", ["get", "c"], "#000"] },
            { id: "hidden", type: "line", color: "#000", visibility: "none" },
        ])
        const dropped = r.issues.filter(i => i.code === "cartocss_dropped").map(i => `${i.layer_id} ${i.path?.join(".") ?? i.params?.type}`)
        check("17-5 whole layer types are dropped", ["kz-CRTO-heatmap heatmap", "kz-CRTO-symbol text-field", "kz-CRTO-symbol-2 text-field", "kz-CRTO-symbol-3 text-field"].every(d => dropped.includes(d)))
        check("17-5 properties are dropped (zoom and data expressions, and unreadable data expressions too)", ["kz-CRTO-circle circle-blur", "kz-CRTO-line line-gap-width", "kz-CRTO-line line-width", "kz-CRTO-line-2 line-color"].every(d => dropped.includes(d)))
        check("17-5 what was dropped is kept in a comment", r.output.mss.includes("/* Dropped circle-blur: 1 */"))
        check("17-5 visibility: none is info", r.issues.some(i => i.layer_id === "kz-CRTO-line-3" && i.level === "info"))
        allMss.push(r.output.mss)
        out["17-5 dropped things"] = { dropped, ...cartoSummary(r) }
    }

    // 17-6 fixed things
    {
        const r = cartoOf([
            { id: "fill", type: "fill", color: "#123456", outlineColor: "#000000", translate: [2, -3] },
            { id: "line", type: "line", color: "#000", width: 2, dasharray: [3, 1], offset: 4, cap: "round" },
            { id: "circle", type: "circle", radius: 6, color: "rgba(255, 0, 0, 0.5)" },
            {
                id: "label", type: "symbol", textField: ["concat", ["get", "name"], " (", ["to-string", ["get", "ref"]], ")"], textFont: ["Noto Sans Regular"], textSize: 10,
                textAnchor: "bottom-left", textOffset: [0.5, -1], textMaxWidth: 8, textLetterSpacing: 0.1, textPadding: 4,
            },
            { id: "along", type: "symbol", textField: "{name} {ref}", placement: "line" },
        ])
        const mss = r.output.mss
        check("17-6 fill-outline-color is a 1px line (warning)", mss.includes("  line-color: #000000;\n  line-width: 1;") && r.issues.some(i => i.code === "cartocss_approximated" && i.path?.[0] === "fill-outline-color"))
        check("17-6 translate", mss.includes("polygon-geometry-transform: translate(2, -3);"))
        check("17-6 dashes are multiples of the line width -> px; line-offset has the opposite sign", mss.includes("line-dasharray: 6, 2;") && mss.includes("line-offset: -4;"))
        check("17-6 radius -> diameter, rgba", mss.includes("marker-width: 12;") && mss.includes("marker-fill: rgba(255, 0, 0, 0.5);"))
        check("17-6 concat in text-field", mss.includes(`text-name: [name] + " (" + [ref] + ")";`))
        check("17-6 em -> px; text-anchor is reversed", mss.includes("text-dx: 5;") && mss.includes("text-dy: -10;") && mss.includes("text-wrap-width: 80;") && mss.includes("text-character-spacing: 1;")
            && mss.includes("text-horizontal-alignment: right;") && mss.includes("text-vertical-alignment: top;"))
        check("17-6 text along a line uses text-spacing and does not wrap; old-style {column}", mss.includes(`text-name: [name] + " " + [ref];`) && mss.includes("text-placement: line;") && mss.includes("text-spacing: 250;"))
        allMss.push(mss)
        out["17-6 things that are fixed"] = cartoSummary(r)
    }

    // 17-7 .mml: table (WHERE is a literal), query (trailing ; removed), search_path, srid, missing data origin, Mapnik version
    {
        const table = layerOf("TABL-1111-1111-1111", "Table", LINE, {
            data: {
                kind: "table", schema: "public", table: "Mesh 500", geom_column: "geom", srid: 6668,
                filter: [{ column: "pref", op: "eq", value: "Oka'yama" }, { column: "name", op: "contains", value: "a_b\\c%" }, { column: "x", op: "is_null" }],
                columns: { pref: "string", name: "string", "人口": "integer" },
            },
        })
        const query = layerOf("QURY-1111-1111-1111", "Query", POLY, { data: { kind: "query", sql: "SELECT * FROM stations;\n", geom_column: "geom", srid: null, search_path: ["app", "public"] } })
        const none = layerOf("NONE-1111-1111-1111", "No source", LINE)
        const layers = [table, query, none]
        const map = {
            kind: "map" as const, uid: "MAPM", name: "Map", items: layers.map(l => ({ uid: l.uid, visible: true, opacity: 1 })), layers,
            view: { center: [133.93, 34.66] as [number, number], zoom: 11.6, bearing: 0, pitch: 0 },
        }
        const versions: Record<string, unknown> = {}
        for (const mapnik of MAPNIK_VERSIONS) {
            const r = BuildCartoCss(map, OPTIONS, { ...carto, mapnik })
            const mml = r.output.mml as { srs: string, center: number[], Stylesheet: string[], Layer: { id: string, srs?: string, Datasource?: { table: string } }[] }
            const notes = r.issues.filter(i => i.code === "cartocss_note").map(i => `${i.level} ${i.params?.kind}`)
            check(`17-7 ${mapnik}: bottom to top (reverse of the map order)`, mml.Layer.map(l => l.id).join() === "kz-NONE,kz-QURY,kz-TABL")
            check(`17-7 ${mapnik}: srs`, mapnik === "3.0.22"
                ? mml.srs.startsWith("+proj=merc") && mml.Layer[2].srs === "+init=epsg:6668"
                : mml.srs === "epsg:3857" && mml.Layer[2].srs === "epsg:6668")
            check(`17-7 ${mapnik}: notes`, _.isEqual(notes.sort(), [
                "info connection", "info search_path", "warning no_data", "warning raw_sql", "warning srid", ...(mapnik === "3.0.22" ? ["info srs_init"] : ["info mapnik_api"]),
            ].sort()))
            versions[mapnik] = { mml, notes }
        }
        const r = BuildCartoCss(map, OPTIONS, carto)
        const mml = r.output.mml as { center: number[], Stylesheet: string[], Layer: { Datasource?: { table: string } }[] }
        check("17-7 the table WHERE uses literals (the same fragment as ROWS_FILTER_SQL)", mml.Layer[2].Datasource?.table === [
            "(",
            "SELECT t.geom, t.pref, t.name, t.\"人口\" FROM public.\"Mesh 500\" AS t",
            "WHERE t.pref = 'Oka''yama' AND t.name::text ILIKE '%' || replace(replace(replace(E'a_b\\\\c%'::text, E'\\\\', E'\\\\\\\\'), '%', E'\\\\%'), '_', E'\\\\_') || '%' AND t.x IS NULL",
            ") AS data",
        ].join("\n"))
        check("17-7 the query SQL loses the trailing ;", mml.Layer[1].Datasource?.table === "(\nSELECT * FROM stations\n) AS data")
        // When columns are unknown, a note says SELECT *
        const { columns: _columns, ...noColumns } = table.data as Extract<ExportLayer["data"], { kind: "table" }>
        const all = BuildCartoCss({ kind: "layer", layer: { ...table, data: noColumns } }, OPTIONS, carto)
        check("17-7 SELECT * when the columns are unknown", ((all.output.mml as { Layer: { Datasource: { table: string } }[] }).Layer[0].Datasource.table.startsWith("(\nSELECT * FROM"))
            && all.issues.some(i => i.code === "cartocss_note" && i.params?.kind === "select_all"))
        check("17-7 a layer without a source has no Datasource", mml.Layer[0].Datasource === undefined)
        check("17-7 center uses the carto zoom; Stylesheet", _.isEqual(mml.center, [133.93, 34.66, 13]) && _.isEqual(mml.Stylesheet, ["kazamap.mss"]))
        allMss.push(r.output.mss)
        out["17-7 .mml"] = versions
    }

    // 17-7b .mss comments use the language pack translation (translations are checked in the pack repository, e.g. style_export_jp.ts); languages without a translation use English; newlines in names become spaces
    {
        const style: KazaLayer[] = [{ id: "circle", type: "circle", color: "#000", blur: 1, filter: ["all", ["==", ["get", "a"], 1], ["within", { type: "Polygon", coordinates: [] }]] }]
        const layer = layerOf("LANG-1111-1111-1111", "Language\nline 2", style)
        const of = (locale: string | null) => BuildCartoCss({ kind: "layer", layer }, OPTIONS, { ...carto, locale }).output.mss
        check("17-7b a language without a translation uses English", of("fr_FR") === of(null) && of(null).includes("/* Dropped circle-blur: 1 */") && of(null).includes("Language line 2"))
        out["17-7b language of comments"] = { en: of(null).split("\n") }
    }

    // 17-9 fill-extrusion approximated by building: height m -> px per zoom (divided by the ground resolution at the map center latitude), capped at 200px
    {
        const layer = layerOf("BLDG-1111-1111-1111", "Buildings", [
            { id: "fixed", type: "fill-extrusion", color: "#888888", height: 10, base: 2, minzoom: 14 },
            { id: "data", type: "fill-extrusion", color: "#888888", height: ["to-number", ["get", "height"]], minzoom: 15, maxzoom: 17 },
            { id: "zoom", type: "fill-extrusion", color: "#888888", height: ["interpolate", ["linear"], ["zoom"], 15, 0, 16, 20], minzoom: 15, maxzoom: 17 },
            { id: "composite", type: "fill-extrusion", color: "#888888", height: ["interpolate", ["linear"], ["zoom"], 15, 0, 16, ["get", "h"]] },
        ])
        const map = { kind: "map" as const, uid: "MAPB", name: "Buildings", items: [{ uid: layer.uid, visible: true, opacity: 1 }], layers: [layer], view: { center: [135, 60] as [number, number], zoom: 15, bearing: 0, pitch: 45 } }
        const r = BuildCartoCss(map, OPTIONS, carto)
        const mss = r.output.mss
        // Latitude 60 degrees, ground resolution at carto z16 is 156543.03 / 2^16 x cos 60 = about 1.194 m/px -> 10 m = about 8.373 px
        check("17-9 a fixed height is px per zoom (divided by the latitude factor)", mss.includes("building-fill: #888888;") && mss.includes("[zoom = 16] { building-height: 8.37290531; }"))
        check("17-9 a column height is [column] * factor", mss.includes("building-height: [height] * 0.837290531;") && mss.includes("[zoom = 17] { building-height: [height] * 1.674581062; }"))
        check("17-9 height from a zoom expression", mss.includes("[zoom = 17] { building-height: 33.49162124; }"))
        check("17-9 zoom and data expressions and base are dropped", r.issues.some(i => i.code === "cartocss_dropped" && i.layer_id === "kz-BLDG-fill-extrusion-4")
            && r.issues.some(i => i.code === "cartocss_dropped" && i.path?.[0] === "fill-extrusion-base"))
        check("17-9 approximation warnings (over the limit; a column height also gets a limit warning)", r.issues.filter(i => i.code === "cartocss_approximated" && i.path?.[0] === "fill-extrusion-height").length === 5)
        check("17-9 heights stop at 200px (columns via selectors)", mss.includes("[zoom >= 21] { building-height: 200; }") && mss.includes("[zoom = 17][height > 119.4328567] { building-height: 200; }")
            && !/building-height: (\d{4,}|[3-9]\d\d|2\d[1-9]|20[1-9])/.test(mss))
        allMss.push(mss)
        out["17-9 fill-extrusion"] = cartoSummary(r)
    }

    // 17-10 additional cases
    {
        // Compared values are not rounded (IDs of 11 or more digits, integer labels above 2^53); stop points are not rounded either
        const big = cartoOf([
            { id: "eq", type: "fill", color: "#000", filter: ["==", ["get", "pop"], 12345678901] },
            { id: "label", type: "circle", color: ["match", ["get", "code"], "12345678901234567890", "#ff0000", "#999999"] },
            { id: "step", type: "circle", color: ["step", ["get", "pop"], "#000000", 12345678901, "#ffffff"] },
            { id: "small", type: "fill", color: "#000", filter: ["<", ["get", "v"], 1e-7] },
        ], { data: { kind: "query", sql: "SELECT 1", geom_column: "geom", srid: 4326, search_path: null, columns: { pop: "integer", code: "decimal", v: "float" } } })
        const mss = big.output.mss
        check("17-10 R-1 compared values, labels and stops are not rounded", mss.includes("[pop = 12345678901]") && mss.includes("[code = 12345678901234567890]")
            && mss.includes("[pop >= 12345678901]") && mss.includes("[v < 0.0000001]"))
        allMss.push(mss)
        // Newlines become \n; & < > and newlines are escaped; a column name containing ] cannot be written
        const text = cartoOf([
            { id: "lines", type: "symbol", textField: ["concat", ["get", "name"], "\n", ["get", "pop"]] },
            { id: "amp", type: "fill", color: "#000", filter: ["==", ["get", "name"], "A&B"] },
            { id: "lt", type: "fill", color: "#000", filter: ["==", ["get", "a<b"], 1] },
            { id: "nl", type: "fill", color: "#000", filter: ["==", ["get", "a\nb"], 1] },
        ] as KazaLayer[])
        check("17-10 R-2 a newline is \\n", text.output.mss.includes("text-name: [name] + \"\\n\" + [pop];"))
        check("17-10 R-3 column names with & < > or a newline drop the whole filter", text.issues.filter(i => i.code === "cartocss_dropped" && i.path?.[0] === "filter").length === 3
            && !/[&<>]/.test(text.output.mss.replace(/\/\*[\s\S]*?\*\//g, "")))
        allMss.push(text.output.mss)
        // A step / interpolate without a no-value case: a NULL feature behaves like MapLibre (default value; to-number is the 0 stop)
        const nul = cartoOf([
            { id: "get", type: "fill", color: ["step", ["get", "pop"], "#ff0000", 10, "#00ff00"] },
            { id: "num", type: "fill", color: ["step", ["to-number", ["get", "pop"]], "#ff0000", -1, "#00ff00"] },
            { id: "same", type: "line", width: ["step", ["get", "pop"], 1, 10, 2] },
        ])
        check("17-10 R-9 NULL is the default (get) or the 0 stop (to-number); not written when same as unconditional", nul.output.mss.includes("[pop = null] { polygon-fill: #000000; }")
            && nul.output.mss.includes("[pop = null] { polygon-fill: #00ff00; }") && !nul.output.mss.includes("[pop = null] { line-width"))
        allMss.push(nul.output.mss)
        // The old-style check is the spec's (["has", "$type"] is old style)
        const legacy = cartoOf([{ id: "fill", type: "fill", color: "#000", filter: ["has", "$type"] } as KazaLayer])
        check("17-10 R-8 [\"has\", \"$type\"] is read as old style", !legacy.output.mss.includes("$type"))
        // .mml: use the tile-server's SQL; unknown operators and binary operators without a value are dropped; !bbox! and ]]> are noted
        const query = cartoOf(LINE, { data: { kind: "query", sql: "SELECT * FROM a JOIN b USING (id)", tile_sql: "SELECT q.c1 AS \"id\", q.c2 AS \"geom\" FROM (\nSELECT * FROM a JOIN b USING (id)\n) AS q(c1, c2)", geom_column: "geom", srid: 4326, search_path: null } })
        const qtable = (query.output.mml as { Layer: { Datasource: { table: string } }[] }).Layer[0].Datasource.table
        check("17-10 R-4 a query uses the tile-server SQL", qtable.includes("AS q(c1, c2)") && !query.issues.some(i => i.params?.kind === "raw_sql"))
        const table = cartoOf(LINE, {
            data: {
                kind: "table", schema: "public", table: "t", geom_column: "geom", srid: 4326, columns: { a: "string" },
                filter: [{ column: "a", op: "near" as never, value: 1 }, { column: "a", op: "eq" }, { column: "a", op: "eq", value: "!bbox!" }, { column: "a", op: "ne", value: "x]]>y" }],
            },
        })
        // in (choose from a list of values): ARRAY[literal]; null is blank; empty is false; !bbox! inside a value is noted too; dropped when there are no values
        const inTable = cartoOf(LINE, {
            data: {
                kind: "table", schema: "public", table: "t", geom_column: "geom", srid: 4326, columns: { a: "string" },
                filter: [{ column: "a", op: "in", values: ["Oka'yama", null] }, { column: "b", op: "in", values: [] }, { column: "c", op: "in", values: ["!bbox!"] }, { column: "d", op: "in" },
                    { column: "e", op: "not_in", values: ["x", null] }, { column: "f", op: "not_in", values: ["y"] }, { column: "g", op: "not_in", values: [] }],
            },
        })
        const inSql = (inTable.output.mml as { Layer: { Datasource: { table: string } }[] }).Layer[0].Datasource.table
        check("17-10 in is an ARRAY literal; blank is IS NULL or empty string; empty is false", inSql.includes(
            "WHERE (t.a::text = ANY(ARRAY['Oka''yama']::pg_catalog.text[]) OR t.a IS NULL OR t.a::text = '') AND false AND (t.c::text = ANY(ARRAY['!bbox!']::pg_catalog.text[]))"
            + " AND (NOT (t.e IS NULL OR t.e::text = '') AND NOT (t.e::text = ANY(ARRAY['x']::pg_catalog.text[])))"
            + " AND (t.f IS NULL OR NOT (t.f::text = ANY(ARRAY['y']::pg_catalog.text[]))) AND true"))
        check("17-10 notes for in (no values, !bbox!)", _.isEqual(inTable.issues.filter(i => i.code === "cartocss_note").map(i => i.params?.kind).filter(k => k !== "connection" && k !== "srs_init").sort(), ["filter_removed", "mapnik_token"]))
        const kinds = table.issues.filter(i => i.code === "cartocss_note").map(i => i.params?.kind)
        check("17-10 R-5, R-6, R-3 notes for the SQL in .mml", _.isEqual(kinds.filter(k => k !== "connection" && k !== "srs_init").sort(), ["cdata_end", "filter_removed", "filter_removed", "mapnik_token"]))
        // With proj4, srs is that (in any version) and is not noted
        const proj4 = "+proj=tmerc +lat_0=36 +lon_0=133.5 +k=0.9999 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs"
        const withProj = MAPNIK_VERSIONS.map(mapnik => cartoOf(LINE, { data: { kind: "table", schema: "public", table: "t", geom_column: "geom", srid: 6673, filter: null, columns: { a: "string" }, proj4 } }, { mapnik }))
        check("17-10 F-1 srs is proj4 when proj4 exists (for both 3.0.22 and 4.2.0)", withProj.every(r => (r.output.mml as { Layer: { srs: string }[] }).Layer[0].srs === proj4 && !r.issues.some(i => i.params?.kind === "srs_init")))
        out["17-10 review cases"] = { big: mss.split("\n"), text: cartoSummary(text), null: nul.output.mss.split("\n"), query: qtable, table: { mml: table.output.mml, notes: kinds } }
    }

    // 17-8 webui initial style: nothing dropped
    {
        const kinds: Record<string, unknown> = {}
        for (const kind of ["point", "line", "polygon", "any"] as const) {
            const r = cartoOf(initialStyle(kind, "#1976d2"))
            check(`17-8 ${kind}: nothing dropped or approximated`, !r.issues.some(i => ["cartocss_dropped", "cartocss_approximated"].includes(i.code)))
            kinds[kind] = cartoSummary(r)
            allMss.push(r.output.mss)
        }
        out["17-8 initial styles of the webui"] = kinds
    }

    // Enum values that appear are in the reference enums, and names are in the reference (both versions)
    const unknown = new Set<string>()
    for (const mss of allMss) {
        for (const d of declarations(mss)) {
            for (const v of MAPNIK_VERSIONS) {
                const r = references[v].get(d.css)
                if (!r) { unknown.add(`${v} ${d.css}`); continue }
                if (Array.isArray(r.type) && !r.type.includes(d.value)) { unknown.add(`${v} ${d.css}: ${d.value}`) }
            }
        }
    }
    check("17 the names and enum values that appeared are in reference", unknown.size === 0)
    out["17 not in reference"] = [...unknown]
    result["17 CartoCSS"] = out
}

// ------------------------------------------------------------------ 18 stages of the zoomed-out simplified display

{
    const levels = [
        { tile_url: "/tiles/OVER-ov0/{z}/{x}/{y}.pbf?v=2", source_layer: "OVER-ov0", minzoom: 0, maxzoom: 7 },
        { tile_url: "/tiles/OVER-ov1/{z}/{x}/{y}.pbf?v=2", source_layer: "OVER-ov1", minzoom: 7, maxzoom: 10 },
    ]
    const overview = { levels, color: "#1976d2" }
    const layer = layerOf("OVER-1111-1111-1111", "Buildings", POLY, { overview })
    const out: Record<string, unknown> = {}

    // 18-1 export: the stage source (absolute URL; source maxzoom is the grid zoom) and heatmap go under the real data, the real data starts from z9; mapbox passes too
    const on = BuildMaplibreStyle({ kind: "layer", layer }, { ...OPTIONS, overview: true })
    check("18-1 passes the spec", specOk(on))
    check("18-1 source", Object.keys(on.output.sources).join() === "kz-OVER,kz-OVER-ov0,kz-OVER-ov1")
    check("18-1 source of a stage", _.isEqual(on.output.sources["kz-OVER-ov1"], { type: "vector", tiles: [`${ORIGIN}/tiles/OVER-ov1/{z}/{x}/{y}.pbf?v=2`], minzoom: 7, maxzoom: 9 }))
    check("18-1 order (stages at the bottom)", on.output.layers.map(l => l.id).join() === "kz-OVER-ov0-heatmap,kz-OVER-ov1-heatmap,kz-OVER-fill,kz-OVER-line")
    check("18-1 the real data starts at z9", on.output.layers.filter(l => l.type !== "heatmap").every(l => l.minzoom === 9))
    check("18-1 reported", _.isEqual(codes(on), ["overview_included"]))
    const mapboxOn = BuildMapboxStyle({ kind: "layer", layer }, { ...OPTIONS, overview: true })
    const mapboxErrors = mapboxSpec.validate(mapboxOn.output).map(e => e.message)
    check("18-1 mapbox: nothing dropped and passes validation", !mapboxOn.issues.some(i => i.code.startsWith("mapbox_")) && mapboxErrors.length === 0)
    out["18-1 export"] = summary(on)

    // 18-2 not exported (omitting is the same): real data only; noted
    const off = BuildMaplibreStyle({ kind: "layer", layer }, OPTIONS)
    check("18-2 only the real source", Object.keys(off.output.sources).join() === "kz-OVER")
    check("18-2 the minzoom of the real data is kept", off.output.layers.every(l => l.minzoom === undefined))
    check("18-2 reported", _.isEqual(codes(off), ["overview_left_out"]))
    out["18-2 not exported"] = summary(off)

    // 18-3 style minzoom: at or above the upper stage's maxzoom the stage is not drawn (and not noted); in between the lower stage is dropped and the heatmap starts from there
    const minzoomed = (z: number) => layerOf("OVER-1111-1111-1111", "Buildings", POLY.map(l => ({ ...l, minzoom: z })), { overview })
    const high = BuildMaplibreStyle({ kind: "layer", layer: minzoomed(12) }, { ...OPTIONS, overview: true })
    check("18-3 minzoom 12: no stages and no notice", Object.keys(high.output.sources).join() === "kz-OVER" && high.issues.length === 0)
    const mid = BuildMaplibreStyle({ kind: "layer", layer: minzoomed(8) }, { ...OPTIONS, overview: true })
    check("18-3 minzoom 8: only the upper stage; heatmap starts at z8", mid.output.layers.filter(l => l.type === "heatmap").map(l => `${l.id}@${l.minzoom}`).join() === "kz-OVER-ov1-heatmap@8")
    check("18-3 minzoom 8: the real data starts at z9", mid.output.layers.filter(l => l.type !== "heatmap").every(l => l.minzoom === 9))
    out["18-3 minzoom of the style"] = { high: summary(high), mid: summary(mid) }

    // 18-4 per-map opacity also applies to the heatmap (the upper stage goes 0.5 -> 0 at z9-10)
    const map = BuildMaplibreStyle({
        kind: "map", uid: "MAP0-1111-1111-1111", name: "Map", items: [{ uid: layer.uid, visible: true, opacity: 0.5 }], layers: [layer], view: null,
    }, { ...OPTIONS, overview: true })
    const heat = (id: string) => (map.output.layers.find(l => l.id === id) as any)?.paint?.["heatmap-opacity"]
    check("18-4 the lower stage is 0.5", heat("kz-OVER-ov0-heatmap") === 0.5)
    check("18-4 the upper stage goes 0.5 -> 0", _.isEqual(heat("kz-OVER-ov1-heatmap"), ["interpolate", ["linear"], ["zoom"], 9, 0.5, 10, 0]))
    out["18-4 per-map opacity"] = summary(map)
    result["18 simplified-at-low-zoom stages"] = out
}

// ------------------------------------------------------------------ 19 pasting an exported style back

{
    const layersOf = (style: { layers: unknown[] }) => PickExportedLayers(style.layers)?.map((p, i) => NormalizeLayer(p.layer, i))
    const readJson5 = (style: StyleSpecification) => _.parseJSON(ToKazamapJson5(style, { header: ["test"] })) as any as { layers: unknown[] }
    const basemap = {
        definition: { id: "base", type: "style", url: "https://base.example.com/style.json" } as unknown as BasemapDefinition,
        style: { version: 8, sources: { b: { type: "vector", url: "https://base.example.com/tiles.json" } }, layers: [
            { id: "bg", type: "background", paint: { "background-color": "#fff" } },
            { id: "road", type: "line", source: "b", "source-layer": "road" },
        ] } as StyleSpecification,
        background: "#ffffff",
    }
    const FONT = OPTIONS.fonts.fallback!
    const labeled: KazaLayer[] = [
        ...POLY,
        { id: "name", type: "symbol", filter: [">", ["get", "pop"], 10], textField: ["get", "name"], textFont: [FONT] },
    ]
    const expected = labeled.map((l, i) => NormalizeLayer(l, i))

    // 19-1 basemap and split labels: the saved style comes back, from both formats
    const layer = layerOf("PAST-1111-1111-1111", "Areas", labeled, { label_source_layer: "PAST-1111-1111-1111:label" })
    const exported = BuildMaplibreStyle({ kind: "layer", layer }, { ...OPTIONS, basemap })
    check("19-1 the export has the basemap and the split labels", exported.output.layers.some(l => l.id === "road") && exported.output.layers.some(l => l.id.endsWith(":label")))
    check("19-1 from MapLibre JSON", _.isEqual(layersOf(exported.output), expected))
    check("19-1 from kazamap JSON5", _.isEqual(layersOf(readJson5(exported.output)), expected))

    // 19-2 stages are left out, and the minzoom raised for them goes back (a saved minzoom of 9 would also cut the stages below z9); one edited after the export is kept
    const overview = { levels: [{ tile_url: "/tiles/PAST-ov0/{z}/{x}/{y}.pbf", source_layer: "PAST-ov0", minzoom: 0, maxzoom: 10 }], color: "#1976d2" }
    const zoomed: KazaLayer[] = [POLY[0], { ...POLY[1], minZoom: 4 } as KazaLayer, { ...POLY[1], id: "detail", minZoom: 12 } as KazaLayer]
    for (const [name, style] of [["no minzoom", POLY], ["own minzoom", zoomed]] as const) {
        const staged = BuildMaplibreStyle({ kind: "layer", layer: layerOf("PAST-1111-1111-1111", "Areas", style, { overview }) }, { ...OPTIONS, overview: true }).output
        const saved = style.map((l, i) => NormalizeLayer(l, i))
        check(`19-2 ${name}: exported from z9`, staged.layers.filter(l => l.type !== "heatmap").every(l => (l.minzoom ?? 0) >= 9))
        check(`19-2 ${name}: from MapLibre JSON`, _.isEqual(layersOf(staged), saved))
        check(`19-2 ${name}: from kazamap JSON5`, _.isEqual(layersOf(readJson5(staged)), saved))
        const edited = { layers: staged.layers.map(l => l.type === "heatmap" ? l : { ...l, minzoom: 11 }) }
        check(`19-2 ${name}: an edited minzoom is kept`, !!layersOf(edited)?.every(l => (l as any).minZoom === 11))
    }

    // 19-3 two layers with the same sublayer ids: the exported ids are kept
    const two = [layerOf("AAAA-1111-1111-1111", "A", LINE), layerOf("BBBB-1111-1111-1111", "B", LINE)]
    const map = BuildMaplibreStyle({ kind: "map", uid: "MAP0-1111-1111-1111", name: "Map", items: two.map(l => ({ uid: l.uid, visible: true, opacity: 1 })), layers: two, view: null }, OPTIONS)
    check("19-3 ids stay unique", new Set(layersOf(map.output)?.map(l => l.id)).size === 2)

    // 19-4 a style that is not from kazamap: nothing is picked (the caller takes every layer)
    check("19-4 not from kazamap", PickExportedLayers(basemap.style.layers) === null && PickExportedLayers([null, 1, { metadata: 1 }]) === null)

    // 19-5 a layer kazamap format cannot hold is written as it is
    const odd = { id: "odd", type: "no-such-type", paint: { "x-color": "#fff" } }
    check("19-5 written as it is", _.isEqual(readJson5({ version: 8, sources: {}, layers: [odd] } as any).layers, [odd]))
}

compareGolden(GOLDEN_PATH, result)
if (failures.length > 0) {
    console.error("[FAIL]", failures)
    process.exit(1)
}
console.info("[OK] style_export")
