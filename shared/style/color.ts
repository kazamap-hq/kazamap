// Representative color of a layer (the color shown next to it in lists).

import { Color } from "@maplibre/maplibre-gl-style-spec"
import { IsLayerType, StyleProperties } from "./names"
import { ParseData } from "./ramp"

const isColor = (v: unknown): v is string => typeof v === "string" && !!Color.parse(v)

/** First color string found in a value (fixed value or expression); also used by symbol.ts for legend symbols. For an expression, items after the operator name are searched in order. */
export const FirstColor = (value: unknown): string | null => {
    if (typeof value === "string") return isColor(value) ? value : null
    if (!Array.isArray(value)) return null
    for (const v of value.slice(1)) {
        const c = FirstColor(v)
        if (c) return c
    }
    return null
}

/**
 * Color of a step in a data-driven (steps or categories) expression. For categories (match) it is the first step, for steps (step, interpolate)
 * the middle one; the no-value color (the no-value branch of ["case", ["==", ["get", column], null], ...], or the fallback of match) is never used.
 * Parsed with ParseData (ramp.ts), same as the web UI style editor. Null if value is not a data-driven expression.
 */
export const RampColor = (value: unknown): string | null => {
    const ramp = ParseData(value)
    if (!ramp) return null
    const outputs = ramp.shape === "match" ? ramp.cases.map(c => c[1])
        : ramp.shape === "step" ? [ramp.base, ...ramp.stops.map(s => s[1])]
        : ramp.stops.map(s => s[1])
    const pick = ramp.shape === "match" ? outputs[0] : outputs[Math.floor(outputs.length / 2)]
    return isColor(pick) ? pick : null
}

/**
 * Picks a representative color from the sublayers of a kazamap style. Goes from the bottom up through visible sublayers, looks at color properties
 * (spec type color, in spec order, so for fill: color before outline-color) and returns the first color found as is (a CSS color).
 * For a data-driven expression, the color of a step (RampColor; the gray of the no-value case is never representative); for other expressions, the first color in the expression.
 * Null if none is found (only heatmap, or no fixed color in the expression).
 */
export const RepresentativeColor = (layers: readonly unknown[]): string | null => {
    for (const layer of layers) {
        if (!layer || typeof layer !== "object") continue
        const l = layer as Record<string, unknown>
        if (!IsLayerType(l.type) || l.visibility === false) continue
        for (const p of StyleProperties(l.type)) {
            if (p.transition || p.def?.type !== "color") continue
            const c = RampColor(l[p.key]) ?? FirstColor(l[p.key])
            if (c) return c
        }
    }
    return null
}
