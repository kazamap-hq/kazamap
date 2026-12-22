// The export source: layers or a map -> a complete MapLibre style plus warnings.
// maplibre-json emits it as is. Other targets (mapbox-json etc.) take it as input (nothing is built directly from the kazamap format).
//
// - Ordering and opacity are the same as on screen (ArrangeMapLayers, ApplyOpacity). Emphasis (selection, hover) is not included (it belongs to display)
// - Source ids are `kz-<first 4 characters of the uid>` and layer ids are `kz-<same>-<sublayer type>` (the second of the same type is `-fill-2`).
//   If prefixes collide within one style, only the colliding ones get more characters (the "-" of a uid is not counted). uid and name go into metadata
// - Tile URLs are absolute (no kzt:// is added; ?v= is kept). glyphs are kazamap's (or the basemap's if there are none);
//   fonts that are not served are replaced with the default font with a warning (basemap labels too)
// - pmtiles:// and cog:// are kept or dropped by the reader (web, native). Either way the user is always told. URLs not reachable from outside get a warning
// - The zoomed-out overview levels are added with the same heatmap as on screen if ExportOptions.overview is set (the source id of a level is `<source id>-ov<n>`)
// - Finally the style goes through the spec's validateStyleMin; if it fails, the result becomes spec warnings

import { type LayerSpecification, type SourceSpecification, type StyleSpecification, isExpression, validateStyleMin } from "@maplibre/maplibre-gl-style-spec"
import { SafeAttribution } from "../../helpers/attribution"
import { FontIssues } from "../fonts"
import { SplitPolygonLabels } from "../labels"
import { ToMaplibreLayers, ValidateLayers } from "../layers"
import { ApplyOpacity } from "../opacity"
import { OverviewHeatmapOf, StyleMinzoom } from "../overview"
import { StyleError } from "../types"
import { ArrangeMapLayers } from "./arrange"
import { BasemapStyleOf } from "./basemap"
import type { ExportBasemap, ExportIssue, ExportLayer, ExportOptions, ExportResult, ExportTarget } from "./types"
import { type CustomProtocol, ResolveUrl, SplitProtocol, UnreachableOrigin } from "./urls"

/** Prefix of source and layer ids, and the initial length taken from the uid */
const ID_PREFIX = "kz-"
const UID_PREFIX_MIN = 4
const TEXT_FONT = "text-font"

/** Keys in the style metadata (clues for importing again) */
export const EXPORT_META_KEY = "kazamap:export"
export const LAYER_META_KEY = "kazamap:layer"

/** How to register pmtiles:// / cog:// for the web (written in the warning) */
const PROTOCOL_SETUP: Record<CustomProtocol, string> = {
    pmtiles: `import { Protocol } from "pmtiles"; maplibregl.addProtocol("pmtiles", new Protocol().tile)`,
    cog: `import { cogProtocol } from "@geomatico/maplibre-cog-protocol"; maplibregl.addProtocol("cog", cogProtocol)`,
}
/** The MapLibre Native versions that can read pmtiles:// */
const NATIVE_PMTILES_SINCE = "MapLibre Native Android 11.8.0 / iOS 6.10.0"

/**
 * The start of a uid (from 4 characters, excluding "-"). Characters are added only where the start collides with another layer's uid or the id clashes with a basemap id
 */
const uidPrefixes = (uids: readonly string[], taken: (id: string) => boolean): string[] => {
    const keys = uids.map(u => u.replace(/-/g, ""))
    return keys.map((key, i) => {
        for (let n = UID_PREFIX_MIN; n < key.length; n++) {
            const p = key.slice(0, n)
            if (!keys.some((other, j) => j !== i && other.startsWith(p)) && !taken(`${ID_PREFIX}${p}`)) { return p }
        }
        return key
    })
}

/** Aligns text-font with the fonts that are served (same as ResolveTextFont, but returns what was replaced and problems in expressions instead of logging to the console) */
const resolveFont = (layer: LayerSpecification, fonts: ExportOptions["fonts"]): { layer: LayerSpecification, replaced?: unknown, defaulted?: true, expression?: true } => {
    if (layer.type !== "symbol" || !fonts.fallback) { return { layer } }
    const value = layer.layout?.[TEXT_FONT]
    if (value !== undefined && isExpression(value)) {
        return FontIssues(value, 0, fonts.served).length > 0 ? { layer, expression: true } : { layer }
    }
    if (value !== undefined && FontIssues(value, 0, fonts.served).length === 0) { return { layer } }
    return {
        layer: { ...layer, layout: { ...layer.layout, [TEXT_FONT]: [fonts.fallback] } },
        // Also report ones with no font written. A symbol that draws no text (no text-field) is not reported
        ...(value !== undefined ? { replaced: value } : layer.layout?.["text-field"] !== undefined ? { defaulted: true as const } : {}),
    }
}

/** URLs in a source (url, tiles, geojson data, image url) */
const sourceUrls = (source: SourceSpecification): string[] => {
    const s = source as { url?: unknown, tiles?: unknown, data?: unknown }
    return [
        ...(typeof s.url === "string" ? [s.url] : []),
        ...(Array.isArray(s.tiles) ? s.tiles.filter((t): t is string => typeof t === "string") : []),
        ...(source.type === "geojson" && typeof s.data === "string" ? [s.data] : []),
    ]
}

/** Makes URLs in a source absolute */
const resolveSource = (source: SourceSpecification, base: string): SourceSpecification => {
    const s = { ...source } as Record<string, unknown>
    if (typeof s.url === "string") { s.url = ResolveUrl(s.url, base) }
    if (Array.isArray(s.tiles)) { s.tiles = s.tiles.map(t => typeof t === "string" ? ResolveUrl(t, base) : t) }
    if (source.type === "geojson" && typeof s.data === "string") { s.data = ResolveUrl(s.data, base) }
    return s as unknown as SourceSpecification
}

const resolveSprite = (sprite: StyleSpecification["sprite"], base: string): StyleSpecification["sprite"] =>
    typeof sprite === "string" ? ResolveUrl(sprite, base) : sprite?.map(s => ({ ...s, url: ResolveUrl(s.url, base) }))

const spriteUrls = (sprite: StyleSpecification["sprite"]): string[] =>
    typeof sprite === "string" ? [sprite] : sprite?.map(s => s.url) ?? []

/** The basemap part (URLs are made absolute from the style's URL; if the style cannot be read, only the background is used, with a warning) */
const basemapPart = (basemap: ExportBasemap, origin: string, issues: ExportIssue[]) => {
    const { definition, style, background } = basemap
    if (definition.type === "style" && !style) {
        issues.push({
            level: "warning", code: "basemap_unavailable", params: { basemap: definition.id },
            message: `basemap "${definition.id}": its style JSON is not available. Only the background is exported`,
        })
    }
    const part = BasemapStyleOf(definition, style, background)
    const base = definition.type === "style" && definition.url ? ResolveUrl(definition.url, origin) : origin
    return {
        sources: Object.fromEntries(Object.entries(part.sources).map(([id, s]) => [id, resolveSource(s, base)])),
        layers: part.layers,
        glyphs: part.glyphs ? ResolveUrl(part.glyphs, base) : undefined,
        sprite: part.sprite ? resolveSprite(part.sprite, base) : undefined,
    }
}

/**
 * The source and layers of one exported layer (null with a warning if it cannot be converted). With withOverview, for a layer that has overview levels the level sources (`<source id>-ov<n>`) and
 * heatmap layers (`<source id>-ov<n>-heatmap`) are added below the real one, and the real one starts from the zoom above them (same OverviewHeatmapOf as on screen)
 */
const layerPart = (
    layer: ExportLayer, opacity: number, prefix: string, origin: string, fonts: ExportOptions["fonts"], issues: ExportIssue[], withOverview: boolean,
) => {
    const sourceId = `${ID_PREFIX}${prefix}`
    let specs: LayerSpecification[]
    try {
        specs = ApplyOpacity(ToMaplibreLayers(layer.style, { sourceId, sourceLayer: layer.source_layer }), opacity)
    } catch (e) {
        if (!(e instanceof StyleError)) { throw e }
        issues.push({
            level: "warning", code: "layer_invalid", layer_uid: layer.uid, params: { name: layer.name },
            message: `layer "${layer.name}" (${layer.uid}): its style cannot be converted and was left out: ${e.message}`,
        })
        return null
    }
    // Overview levels (aligned to the style's smallest minzoom; if the real layer starts at or above the upper level's maxzoom, the level is not drawn)
    const heat = layer.overview?.levels.length
        ? OverviewHeatmapOf(layer.overview.levels, layer.overview.color, { opacity, styleMinzoom: StyleMinzoom(specs) })
        : null
    if (heat) {
        issues.push(withOverview
            ? {
                level: "info", code: "overview_included", layer_uid: layer.uid, params: { name: layer.name, from: heat.realFrom },
                message: `layer "${layer.name}" (${layer.uid}): zoomed-out views are drawn as a heatmap of its overview levels (kazamap's tile-server); the features start at z${heat.realFrom}. If the overview is turned off in kazamap, zoomed-out views will be empty`,
            }
            : {
                level: "info", code: "overview_left_out", layer_uid: layer.uid, params: { name: layer.name },
                message: `layer "${layer.name}" (${layer.uid}): exported without its overview levels. Zoomed-out views load the features' tiles, which can be heavy`,
            })
    }
    const overview = withOverview && heat ? heat : null
    const overviewSources: Record<string, SourceSpecification> = {}
    const overviewLayers: LayerSpecification[] = (overview?.levels ?? []).map(({ level, source, layer: heatmap }) => {
        const n = layer.overview!.levels.indexOf(level)
        const id = `${sourceId}-ov${n}`
        overviewSources[id] = { type: "vector", tiles: [ResolveUrl(level.tile_url, origin)], ...source, ...(layer.attribution ? { attribution: SafeAttribution(layer.attribution) } : {}) }
        return { ...heatmap, id: `${id}-heatmap`, source: id, metadata: { [LAYER_META_KEY]: { uid: layer.uid, name: layer.name, overview: n } } } as LayerSpecification
    })
    const counts = new Map<string, number>()
    const layers = specs.map((spec, i) => {
        const n = (counts.get(spec.type) ?? 0) + 1
        counts.set(spec.type, n)
        const id = `${sourceId}-${spec.type}${n > 1 ? `-${n}` : ""}`
        // If a level was exported, the real layer starts from the zoom above the level (same as fromZoom on screen)
        const raised = overview !== null && (spec.minzoom ?? 0) < overview.realFrom
        const shown = raised ? { ...spec, minzoom: overview.realFrom } : spec
        // raised_minzoom: what pasting the style back needs to undo it (paste.ts)
        const meta = {
            uid: layer.uid, name: layer.name, sublayer: i, sublayer_id: spec.id,
            ...(raised ? { raised_minzoom: { from: spec.minzoom ?? null, to: overview.realFrom } } : {}),
        }
        const font = resolveFont({ ...shown, id, metadata: { [LAYER_META_KEY]: meta } } as LayerSpecification, fonts)
        if (font.replaced !== undefined) {
            issues.push({
                level: "warning", code: "font_replaced", layer_uid: layer.uid, sublayer: i, layer_id: id, path: ["layout", TEXT_FONT],
                params: { name: layer.name, font: JSON.stringify(font.replaced), fallback: fonts.fallback! },
                message: `layer "${layer.name}" sublayer ${i}: font ${JSON.stringify(font.replaced)} is not served. Replaced with "${fonts.fallback}"`,
            })
        }
        if (font.defaulted) {
            issues.push({
                level: "info", code: "font_defaulted", layer_uid: layer.uid, sublayer: i, layer_id: id, path: ["layout", TEXT_FONT],
                params: { name: layer.name, fallback: fonts.fallback! },
                message: `layer "${layer.name}" sublayer ${i}: no text-font. Set to "${fonts.fallback}"`,
            })
        }
        if (font.expression) {
            issues.push({
                level: "warning", code: "font_expression", layer_uid: layer.uid, sublayer: i, layer_id: id, path: ["layout", TEXT_FONT],
                params: { name: layer.name },
                message: `layer "${layer.name}" sublayer ${i}: text-font expression names fonts that are not served. Left as is`,
            })
        }
        return font.layer
    })
    // A PMTiles export (pmtiles://<URL>) is one file, so it uses url instead of tiles (same endpoint as TileJSON)
    const tileUrl = ResolveUrl(layer.tile_url, origin)
    const source: SourceSpecification = {
        type: "vector",
        ...(SplitProtocol(layer.tile_url).protocol === "pmtiles" ? { url: tileUrl } : { tiles: [tileUrl] }),
        ...(layer.attribution ? { attribution: SafeAttribution(layer.attribution) } : {}),
    }
    // Polygon labels are placed with tile-server's points (`<source-layer>:label`; only when a point layer exists. The id is `<id>:label`)
    const placed = layer.label_source_layer ? SplitPolygonLabels(layers, layer.label_source_layer) : layers
    return { sources: { [sourceId]: source, ...overviewSources }, layers: [...overviewLayers, ...placed] }
}

/** Aligns basemap label fonts (warnings for the same font are merged into one) */
const resolveBasemapFonts = (layers: LayerSpecification[], fonts: ExportOptions["fonts"], issues: ExportIssue[]): LayerSpecification[] => {
    const replaced = new Map<string, number>()
    let expressions = 0
    let defaulted = 0
    const out = layers.map(l => {
        const font = resolveFont(l, fonts)
        if (font.replaced !== undefined) {
            const key = JSON.stringify(font.replaced)
            replaced.set(key, (replaced.get(key) ?? 0) + 1)
        }
        if (font.expression) { expressions++ }
        if (font.defaulted) { defaulted++ }
        return font.layer
    })
    for (const [font, count] of replaced) {
        issues.push({
            level: "warning", code: "font_replaced", path: ["layout", TEXT_FONT], params: { font, fallback: fonts.fallback!, count },
            message: `basemap: font ${font} is not served by kazamap's glyphs (${count} layers). Replaced with "${fonts.fallback}"`,
        })
    }
    if (defaulted > 0) {
        issues.push({
            level: "info", code: "font_defaulted", path: ["layout", TEXT_FONT], params: { fallback: fonts.fallback!, count: defaulted },
            message: `basemap: ${defaulted} layers have no text-font. Set to "${fonts.fallback}"`,
        })
    }
    if (expressions > 0) {
        issues.push({
            level: "warning", code: "font_expression", path: ["layout", TEXT_FONT], params: { count: expressions },
            message: `basemap: ${expressions} layers use text-font expressions naming fonts that are not served. Left as is`,
        })
    }
    return out
}

/** Keeps or drops pmtiles:// / cog:// according to the reader (Mapbox drops both). Even kept ones are always reported */
const applyProtocols = (style: StyleSpecification, platform: ExportOptions["platform"], issues: ExportIssue[]): StyleSpecification => {
    const kept = new Map<CustomProtocol, string[]>()
    const dropped = new Set<string>()
    for (const [id, source] of Object.entries(style.sources)) {
        const protocol = sourceUrls(source).map(u => SplitProtocol(u).protocol).find(p => p !== null)
        if (!protocol) { continue }
        if (platform === "mapbox" || (platform === "native" && protocol === "cog")) {
            dropped.add(id)
            const layers = style.layers.filter(l => "source" in l && l.source === id).map(l => l.id)
            const reader = platform === "mapbox" ? "Mapbox" : "MapLibre Native"
            issues.push({
                level: "warning", code: "protocol_dropped", source_id: id, params: { protocol, source: id, layers: layers.join(", ") },
                message: `source "${id}" uses ${protocol}://, which ${reader} cannot read. The source and its layers (${layers.join(", ") || "none"}) were left out`,
            })
            continue
        }
        kept.set(protocol, [...kept.get(protocol) ?? [], id])
    }
    for (const [protocol, ids] of kept) {
        const message = platform === "web"
            ? `sources ${ids.join(", ")} use ${protocol}://. Register the protocol before loading the style: ${PROTOCOL_SETUP[protocol]}`
            : `sources ${ids.join(", ")} use ${protocol}:// as is (readable from ${NATIVE_PMTILES_SINCE})`
        issues.push({ level: "info", code: "protocol_kept", params: { protocol, sources: ids.join(", ") }, message })
    }
    if (dropped.size === 0) { return style }
    return {
        ...style,
        sources: Object.fromEntries(Object.entries(style.sources).filter(([id]) => !dropped.has(id))),
        layers: style.layers.filter(l => !("source" in l && dropped.has(l.source))),
    }
}

/** URLs not reachable from outside (one per origin) */
const unreachableIssues = (style: StyleSpecification): ExportIssue[] => {
    const urls = [
        ...(style.glyphs ? [style.glyphs] : []),
        ...spriteUrls(style.sprite),
        ...Object.values(style.sources).flatMap(sourceUrls),
    ]
    const found = new Map<string, string>()
    for (const url of urls) {
        const origin = UnreachableOrigin(url)
        if (origin && !found.has(origin)) { found.set(origin, url) }
    }
    return [...found].map(([origin, url]) => ({
        level: "warning", code: "unreachable_url", params: { origin, url },
        message: `${origin} is not reachable from other machines (localhost, a private address or an internal host name): ${url}`,
    }))
}

/**
 * Layers or map -> a complete MapLibre style plus warnings (the export source). Pass saved items (drafts are not exported; the caller ensures it)
 */
export const BuildMaplibreStyle = (target: ExportTarget, options: ExportOptions): ExportResult<StyleSpecification> => {
    const issues: ExportIssue[] = []
    const { origin, fonts } = options

    // Layers to draw (bottom first)
    let placed: { layer: ExportLayer, opacity: number }[]
    if (target.kind === "layer") {
        // A layer that cannot be drawn on a map is still exported (with a warning) when exporting a single layer, since it can be drawn once the table is back. For a map it is left out, as on screen
        placed = [{ layer: target.layer, opacity: 1 }]
        if (!target.layer.drawable) {
            issues.push({
                level: "warning", code: "layer_undrawable", layer_uid: target.layer.uid, params: { name: target.layer.name },
                message: `layer "${target.layer.name}" (${target.layer.uid}): its table is gone or not visible. Exported as is, but no tiles are served now`,
            })
        }
    } else {
        const byUid = new Map(target.layers.map(l => [l.uid, l]))
        // The style for this map only. If it no longer validates, the layer's own style is used (as on screen)
        const layerOf = (i: (typeof target.items)[number]): ExportLayer | undefined => {
            const layer = byUid.get(i.uid)
            if (!layer || !i.style) { return layer }
            if (ValidateLayers(i.style.style.layers, { fonts: fonts.served }).length === 0) { return { ...layer, style: i.style.style.layers } }
            issues.push({
                level: "warning", code: "map_style_invalid", layer_uid: layer.uid, params: { name: layer.name },
                message: `layer "${layer.name}" (${layer.uid}): the style for this map no longer validates. Exported with the layer's style`,
            })
            return layer
        }
        const arranged = ArrangeMapLayers(target.items, layerOf, l => l.drawable)
        placed = arranged.placed
        for (const s of arranged.skipped) {
            const name = byUid.get(s.uid)?.name
            issues.push(s.reason === "missing"
                ? { level: "warning", code: "layer_missing", layer_uid: s.uid, message: `layer ${s.uid} is deleted or not visible to you. Left out` }
                : {
                    level: "warning", code: "layer_undrawable", layer_uid: s.uid, params: { name: name ?? "" },
                    message: `layer "${name}" (${s.uid}): its table is gone or not visible. Left out`,
                })
        }
    }

    const base = options.basemap ? basemapPart(options.basemap, origin, issues) : { sources: {}, layers: [] as LayerSpecification[], glyphs: undefined, sprite: undefined }
    const glyphs = options.glyphs ? ResolveUrl(options.glyphs, origin) : base.glyphs
    // Fonts of basemap labels are aligned only when they are drawn with kazamap's glyphs (with the basemap's own glyphs, the basemap's fonts can be read)
    const baseLayers = options.glyphs ? resolveBasemapFonts(base.layers, fonts, issues) : base.layers

    const taken = (id: string) => id in base.sources || base.layers.some(l => l.id === id || l.id.startsWith(`${id}-`))
    const prefixes = uidPrefixes(placed.map(p => p.layer.uid), taken)
    const parts = placed.flatMap(({ layer, opacity }, i) => {
        const part = layerPart(layer, opacity, prefixes[i], origin, fonts, issues, options.overview === true)
        return part ? [part] : []
    })

    const exportMeta = {
        kind: target.kind,
        version: options.meta.version,
        exported_at: options.meta.exported_at,
        ...(target.kind === "map" ? { map: { uid: target.uid, name: target.name } } : {}),
    }
    const view = target.kind === "map" ? target.view : null
    let style: StyleSpecification = {
        version: 8,
        name: target.kind === "map" ? target.name : target.layer.name,
        metadata: { [EXPORT_META_KEY]: exportMeta },
        ...(view ? { center: view.center, zoom: view.zoom, bearing: view.bearing, pitch: view.pitch } : {}),
        ...(glyphs ? { glyphs } : {}),
        ...(base.sprite ? { sprite: base.sprite } : {}),
        sources: Object.assign({ ...base.sources }, ...parts.map(p => p.sources)),
        layers: [...baseLayers, ...parts.flatMap(p => p.layers)],
    }
    style = applyProtocols(style, options.platform, issues)
    issues.push(...unreachableIssues(style))
    for (const e of validateStyleMin(style)) {
        issues.push({ level: "warning", code: "spec", message: e.message })
    }
    return { output: style, issues }
}
