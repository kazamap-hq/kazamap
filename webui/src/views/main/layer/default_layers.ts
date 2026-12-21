import type { ExpressionSpecification } from "maplibre-gl"
import {
    type DefaultLayerOptions, type GeomKind, DEFAULT_FILL_OPACITY, IsGeometryType, LAYER_SIZES, LINE_TYPES, POINT_TYPES, POLYGON_TYPES,
} from "kazamap-shared/style"
import type { UserLayerSpec } from "../map/utils"

// Default style. Re-exported from map_utils.ts.
// Only pure functions live here (the api's golden test, test/golden/style.ts, reads this directly to check the round trip with kazamap format)
// - initialStyle: the saved initial style (kazamap format; shared InitialStyle). It has no highlight (kazamap does not overwrite the user's style)
// - highlightLayers: highlight layers the display overlays on top (MapLibre format; not saved). Opacity switches between 0 and 1 by feature-state
// The two together look almost the same as the old defaultLayers (which embedded highlights in paint)
// (only polygon fill blends a little, since the highlight color is laid over the normal color)

// The initial style (initialStyle), geometry kind (geomKind) and default values live in shared/style/initial.ts (the api also uses them for raster styles)
export {
    type DefaultLayerOptions, type GeomKind, type InitialStyleOptions, DEFAULT_FILL_OPACITY, POINT_STROKE_COLOR,
    GeomKindOf as geomKind, InitialStyle as initialStyle,
} from "kazamap-shared/style"

/** Highlight colors. Selected and hovered rows (hover; the list in grids and popups) use different colors */
export interface HighlightColors {
    selected: string
    hover: string
}

/** Options of highlightLayers */
export interface HighlightOptions extends DefaultLayerOptions {
    /** Polygons are extruded (there is a fill-extrusion). Highlights of flat polygons (fill, outline) stick to the ground and do not fit a 3D shape, so they are not output (colors are changed with highlightExtrusions) */
    extruded?: boolean
}

const state = (name: string): ExpressionSpecification => ["boolean", ["feature-state", name], false]

/**
 * Highlight of extruded polygons (fill-extrusion). fill-extrusion-opacity does not accept feature-state, so instead of overlaying a highlight layer,
 * the layer's color expression is wrapped with feature-state (display only; the saved style is unchanged).
 * Colors that change with zoom (zoom expressions) cannot go inside case, so they are not wrapped (no highlight appears)
 */
export const highlightExtrusions = (specs: readonly UserLayerSpec[], colors: HighlightColors): UserLayerSpec[] => specs.map(l => {
    if (l.type !== "fill-extrusion") { return l }
    const base = l.paint?.["fill-extrusion-color"] ?? "#000000"
    // Look at the ["zoom"] form (["get", "zoom"] of a column named "zoom" is wrapped)
    if (JSON.stringify(base).includes('["zoom"]')) { return l }
    const color = ["case", state("selected"), colors.selected, state("hover"), colors.hover, base] as ExpressionSpecification
    return { ...l, paint: { ...l.paint, "fill-extrusion-color": color } }
})

/** Prefix of the highlight layer ids (excluded from feature click and cursor hit testing) */
export const HIGHLIGHT_LAYER_PREFIX = "kazamap:hl:"
export const isHighlightLayer = (id: string) => id.includes(HIGHLIGHT_LAYER_PREFIX)

/**
 * Highlight of selected and hovered features (the selected color if both). Laid over the saved style.
 * Uses the same source; features without feature-state are drawn with opacity 0. sourceLayer is for tiles (a geojson source has none)
 */
export const highlightLayers = (kind: GeomKind, sourceLayer: string | undefined, colors: HighlightColors, options: HighlightOptions = {}): UserLayerSpec[] => {
    const opacity = options.opacity ?? 1
    const fillOpacity = (options.fillOpacity ?? DEFAULT_FILL_OPACITY) * opacity
    const sl = sourceLayer ? { "source-layer": sourceLayer } : {}
    const color = ["case", state("selected"), colors.selected, colors.hover] as ExpressionSpecification
    const shown = (value: number): ExpressionSpecification => ["case", ["any", state("selected"), state("hover")], value, 0]
    const any = kind === "any"
    const only = (types: string[]) => any ? { filter: IsGeometryType(types) } : {}
    const id = (name: string) => `${HIGHLIGHT_LAYER_PREFIX}${name}`
    const layers: UserLayerSpec[] = []
    if ((kind === "polygon" || any) && !options.extruded) {
        layers.push(
            { id: id("fill"), type: "fill", ...sl, ...only(POLYGON_TYPES), paint: { "fill-color": color, "fill-opacity": shown(fillOpacity) } },
            { id: id("outline"), type: "line", ...sl, ...only(POLYGON_TYPES), paint: { "line-color": color, "line-width": LAYER_SIZES.outline.highlight, "line-opacity": shown(opacity) } },
        )
    }
    if (kind === "line" || any) {
        layers.push({ id: id("line"), type: "line", ...sl, ...only(LINE_TYPES), paint: { "line-color": color, "line-width": LAYER_SIZES.line.highlight, "line-opacity": shown(opacity) } })
    }
    if (kind === "point" || any) {
        layers.push({ id: id("circle"), type: "circle", ...sl, ...only(POINT_TYPES), paint: { "circle-color": color, "circle-radius": LAYER_SIZES.circle.highlight, "circle-stroke-color": "#fff", "circle-stroke-width": 1, "circle-opacity": shown(opacity), "circle-stroke-opacity": shown(opacity) } })
    }
    return layers
}
