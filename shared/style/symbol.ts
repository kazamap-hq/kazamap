// Summary of the legend symbol. To draw the same symbol in a layer row's marker, the map list marker (symbols of GET /maps) and the legend on the map,
// only "which shape in which color" is taken from the kazamap style each time (no image is kept).
// - Shape: points are a filled circle with an edge; lines are a segment (width, dash); polygons are a square with an edge (fill density).
// - Color: categories (match) use the top 3 colors; steps (step, interpolate) use shades (thinned to 5 if there are more); others use 1 color.
// - If an expression cannot be read, use as much as could be read (for a zoom expression, the first stop; for other expressions, the first color inside); if there is nothing, 1 representative color (RepresentativeColor).
// Expressions are read the same way as ParseData and ParseZoom (ramp.ts). Drawing is done by the web UI (views/main/legend_symbol.tsx).

import { Color } from "@maplibre/maplibre-gl-style-spec"
import { FirstColor, RepresentativeColor } from "./color"
import type { GeomKind } from "./initial"
import { ParseData, ParseZoom } from "./ramp"

export type LegendSymbolKind = "point" | "line" | "polygon"

export interface LegendSymbol {
    kind: LegendSymbolKind
    /** Fill color (line color for lines). One or more CSS color strings. */
    colors: string[]
    /** How colors are divided (single has one color) */
    scheme: "single" | "categories" | "steps"
    /** Edge color (around points, polygon outline). Null if none. */
    stroke: string | null
    /** Whether the line (outline for polygons) is dashed */
    dashed: boolean
    /** 0 to 1. Fill density for polygons; opacity for lines and points. */
    opacity: number
    /** Line width (px; lines only, null otherwise) */
    width: number | null
}

/** Upper limit of colors shown for categories and of steps shown for graduated colors */
const MAX_CATEGORIES = 3
const MAX_STEPS = 5

const KIND_OF_TYPE: Record<string, LegendSymbolKind> = { "fill": "polygon", "fill-extrusion": "polygon", "line": "line", "circle": "point" }

type Sub = Record<string, unknown> & { type: string }

const isColor = (v: unknown): v is string => typeof v === "string" && !!Color.parse(v)

/** If there are more than n, thins out at even intervals keeping both ends */
const sample = <T>(values: T[], n: number): T[] =>
    values.length <= n ? values : Array.from({ length: n }, (_, i) => values[Math.round(i * (values.length - 1) / (n - 1))])

/** Color property -> colors and how they are divided (null if unreadable) */
const colorsOf = (value: unknown): Pick<LegendSymbol, "colors" | "scheme"> | null => {
    if (isColor(value)) { return { colors: [value], scheme: "single" } }
    const ramp = ParseData(value)
    if (ramp) {
        // The color for no value (missing, or the fallback of match) is not used
        const outputs = ramp.shape === "match" ? ramp.cases.map(c => c[1])
            : ramp.shape === "step" ? [ramp.base, ...ramp.stops.map(s => s[1])]
                : ramp.stops.map(s => s[1])
        const colors = outputs.filter(isColor)
        if (colors.length >= 2) {
            return ramp.shape === "match"
                ? { colors: colors.slice(0, MAX_CATEGORIES), scheme: "categories" }
                : { colors: sample(colors, MAX_STEPS), scheme: "steps" }
        }
        if (colors.length === 1) { return { colors, scheme: "single" } }
    }
    const zoom = ParseZoom(value)
    const first = zoom ? zoom.stops.find(s => isColor(s[1]))?.[1] : undefined
    const c = isColor(first) ? first : FirstColor(value)
    return c ? { colors: [c], scheme: "single" } : null
}

/** Number property (a fixed number, or the first stop of a zoom expression; other expressions cannot be read, so null) */
const numberOf = (value: unknown): number | null => {
    if (typeof value === "number" && Number.isFinite(value)) { return value }
    const first = ParseZoom(value)?.stops[0]?.[1]
    return typeof first === "number" ? first : null
}

const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1)

const hasDash = (sub: Sub | undefined) => !!sub && sub.dasharray !== undefined && sub.dasharray !== null
    && !(Array.isArray(sub.dasharray) && sub.dasharray.length === 0)

/**
 * Builds the legend symbol from kazamap-format sublayers (later ones are drawn in front). kind is the kind decided from the layer's geom_type (GeomKindOf; omit or any if unknown).
 * If kind is point, line or polygon, the source is the frontmost visible sublayer of that shape; for any or omitted, it is searched in the order polygon, line, point.
 * If there is no sublayer of a shape, 1 representative color (heatmap, text only and so on). Null if there is no color at all (callers fall back to a picture of the kind).
 */
export const LegendSymbolOf = (layers: readonly unknown[], kind: GeomKind = "any"): LegendSymbol | null => {
    const shown = (layers.filter(l => !!l && typeof l === "object") as Sub[])
        .filter(l => l.visibility !== false && typeof l.type === "string")
        .toReversed()
    const topOf = (k: LegendSymbolKind) => shown.find(l => KIND_OF_TYPE[l.type] === k)
    const order: LegendSymbolKind[] = kind === "any" ? ["polygon", "line", "point"] : [kind]
    const symbolKind = order.find(k => topOf(k)) ?? (kind === "polygon" && topOf("line") ? "polygon" : undefined)

    if (!symbolKind) {
        const color = RepresentativeColor(layers)
        return color ? { kind: kind === "any" ? "point" : kind, colors: [color], scheme: "single", stroke: null, dashed: false, opacity: 1, width: kind === "line" ? 2 : null } : null
    }
    // A polygon layer drawn only with an outline line: a square with no fill
    const main = topOf(symbolKind) ?? topOf("line")!
    const outlineOnly = symbolKind === "polygon" && KIND_OF_TYPE[main.type] === "line"
    const color = colorsOf(main.color) ?? (() => { const c = RepresentativeColor(layers); return c ? { colors: [c], scheme: "single" as const } : null })()
    if (!color) { return null }

    if (symbolKind === "line") {
        return { kind: "line", ...color, stroke: null, dashed: hasDash(main), opacity: clamp01(numberOf(main.opacity) ?? 1), width: numberOf(main.width) ?? 1 }
    }
    if (symbolKind === "point") {
        const strokeWidth = numberOf(main.strokeWidth)
        const stroke = strokeWidth === 0 ? null : colorsOf(main.strokeColor)?.colors[0] ?? null
        return { kind: "point", ...color, stroke, dashed: false, opacity: clamp01(numberOf(main.opacity) ?? 1), width: null }
    }
    // Polygon: the outline is a line sublayer in front of the fill (the fill's outlineColor if none)
    const outline = outlineOnly ? main : shown.find(l => l.type === "line")
    const stroke = outline ? colorsOf(outline.color)?.colors[0] ?? null : isColor(main.outlineColor) ? main.outlineColor : null
    return {
        kind: "polygon",
        ...color,
        stroke,
        dashed: hasDash(outline),
        opacity: outlineOnly ? 0 : clamp01(numberOf(main.opacity) ?? 1),
        width: null,
    }
}
