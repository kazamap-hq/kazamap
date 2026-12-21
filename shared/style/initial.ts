import type { ExpressionSpecification, LayerSpecification } from "@maplibre/maplibre-gl-style-spec"
import { NormalizeLayer } from "./layers"
import type { KazaLayer } from "./types"

// Default styles. The api uses them to build the raster style of layers without a style. Highlighting (highlightLayers in the web UI) belongs to the display side, so it stays in the web UI.

/** geom_type (PointZ, MultiPolygon, Geometry and so on) -> kind of default style */
export type GeomKind = "point" | "line" | "polygon" | "any"
export const GeomKindOf = (geomType: string): GeomKind => {
    const base = geomType.replace(/^multi/i, "").replace(/z?m?$/i, "").toLowerCase()
    return base === "point" ? "point" : base === "linestring" ? "line" : base === "polygon" ? "polygon" : "any"
}

export const IsGeometryType = (types: string[]): ExpressionSpecification => ["in", ["geometry-type"], ["literal", types]]
export const POLYGON_TYPES = ["Polygon", "MultiPolygon"]
export const LINE_TYPES = ["LineString", "MultiLineString"]
export const POINT_TYPES = ["Point", "MultiPoint"]

export interface DefaultLayerOptions {
    /** Overall opacity (0 to 1; default 1). Lets features underneath show through for layers drawn over others to compare (overlay). */
    opacity?: number
    /** Fill opacity of polygons (default 0.25). Multiplied with opacity. */
    fillOpacity?: number
}

/** Options of InitialStyle */
export interface InitialStyleOptions extends DefaultLayerOptions {
    /** Line color (lines, polygon outlines, around points; default: same as color for lines and outlines, white around points). Lets the simple-map color switch give fill and line different colors. */
    stroke?: string
    /** Opacity inside points (default 1). Multiplied with opacity. Changed by the polygon transparency of the simple map (polygons use fillOpacity). */
    circleOpacity?: number
}

/** Default fill opacity of polygons */
export const DEFAULT_FILL_OPACITY = 0.25
/** Default color around points */
export const POINT_STROKE_COLOR = "#ffffff"

/** Normal width and size, and width and size when highlighted */
export const LAYER_SIZES = {
    outline: { base: 1.25, highlight: 3 },
    line: { base: 2, highlight: 4 },
    circle: { base: 4, highlight: 7 },
}

type LayerSpec = Omit<LayerSpecification, "source"> & { source?: string }

/**
 * Initial style per geometry type (Point -> circle, Line -> line, Polygon -> fill + outline line, any -> three kinds with a geometry-type filter).
 * Colors are fixed values such as hex (a saved style does not change when the theme changes later; lines, outlines and around points use options.stroke if given). Returns the kazamap format (the normal form of NormalizeLayer).
 */
export const InitialStyle = (kind: GeomKind, color: string, options: InitialStyleOptions = {}): KazaLayer[] => {
    const stroke = options.stroke ?? color
    const opacity = options.opacity ?? 1
    const fillOpacity = (options.fillOpacity ?? DEFAULT_FILL_OPACITY) * opacity
    const any = kind === "any"
    const only = (types: string[]) => any ? { filter: IsGeometryType(types) } : {}
    const layers: LayerSpec[] = []
    if (kind === "polygon" || any) {
        layers.push(
            { id: "fill", type: "fill", ...only(POLYGON_TYPES), paint: { "fill-color": color, "fill-opacity": fillOpacity } },
            { id: "outline", type: "line", ...only(POLYGON_TYPES), paint: { "line-color": stroke, "line-width": LAYER_SIZES.outline.base, "line-opacity": opacity } },
        )
    }
    if (kind === "line" || any) {
        layers.push({ id: "line", type: "line", ...only(LINE_TYPES), paint: { "line-color": stroke, "line-width": LAYER_SIZES.line.base, "line-opacity": opacity } })
    }
    if (kind === "point" || any) {
        layers.push({ id: "circle", type: "circle", ...only(POINT_TYPES), paint: { "circle-color": color, "circle-radius": LAYER_SIZES.circle.base, "circle-stroke-color": options.stroke ?? POINT_STROKE_COLOR, "circle-stroke-width": 1, "circle-opacity": (options.circleOpacity ?? 1) * opacity, "circle-stroke-opacity": opacity } })
    }
    // Name mapping (line-color -> color and so on) is left to shared/style
    return layers.map((l, i) => NormalizeLayer(l, i))
}
