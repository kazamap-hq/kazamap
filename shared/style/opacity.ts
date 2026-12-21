// Multiplies a layer's opacity on the map (maps.layers[].opacity) into the sublayers' `*-opacity`.
// It is applied only at draw time (display side) and is not put into the saved style (same idea as drawing highlights as a separate layer).
//
// - The properties multiplied are the spec's paint properties ending in `-opacity` (fill-opacity, circle-stroke-opacity, text-opacity and so on).
//   No hand-written table (new types are picked up from the spec). hillshade has no opacity property, so it cannot be multiplied.
//   The layer-wide `*-layer-opacity` (fill-layer-opacity, line-layer-opacity; style-spec 25 and later) is excluded (it would be multiplied twice with `*-opacity`;
//   Mapbox and tile-server's raster renderer (maplibre-native) do not have it).
// - If a property is not written, the spec default is multiplied.
// - `zoom` can only be placed in the outermost interpolate / step (the body of let counts as outermost), so wrapping from outside would break it.
//   For a zoom interpolate / step, the opacity is multiplied into each stop's output; other expressions are wrapped as ["*", expression, opacity].
//   An expression that uses zoom in any other form (inside coalesce, for example) is not multiplied and gets a console.warn.

import { IsLayerType, StyleProperties } from "./names"
import type { StyleLayerType } from "./types"

/** `*-opacity` per type (official spec name and default) */
const opacityProps = new Map<StyleLayerType, { spec: string, default: number }[]>()
const opacityPropsOf = (type: StyleLayerType) => {
    let props = opacityProps.get(type)
    if (!props) {
        props = StyleProperties(type)
            .filter(p => p.box === "paint" && !p.transition && p.spec.endsWith("-opacity") && !p.spec.endsWith("-layer-opacity"))
            .map(p => ({ spec: p.spec, default: typeof p.def.default === "number" ? p.def.default : 1 }))
        opacityProps.set(type, props)
    }
    return props
}

const isZoom = (v: unknown) => Array.isArray(v) && v.length === 1 && v[0] === "zoom"

/** Whether the expression has ["zoom"] (literals are not looked into) */
const usesZoom = (v: unknown): boolean =>
    Array.isArray(v) && v[0] !== "literal" && (isZoom(v) || v.some(usesZoom))

/** Multiplies into a value (undefined if it cannot be multiplied) */
const scale = (value: unknown, k: number): unknown => {
    if (typeof value === "number") return value * k
    if (!Array.isArray(value)) return undefined
    const [op] = value
    // ["interpolate", interpolation, ["zoom"], z0, v0, z1, v1, ...]: outputs start at the 4th element, every other one
    if (op === "interpolate" && isZoom(value[2])) {
        const out = value.map((v, i) => i >= 4 && i % 2 === 0 ? scale(v, k) : v)
        return out.includes(undefined) ? undefined : out
    }
    // ["step", ["zoom"], v0, z1, v1, ...]: outputs start at the 2nd element, every other one
    if (op === "step" && isZoom(value[1])) {
        const out = value.map((v, i) => i >= 2 && i % 2 === 0 ? scale(v, k) : v)
        return out.includes(undefined) ? undefined : out
    }
    // ["let", name, value, ..., body]: the zoom stop can be placed outermost in the body
    if (op === "let" && usesZoom(value.at(-1))) {
        const body = scale(value.at(-1), k)
        return body === undefined ? undefined : [...value.slice(0, -1), body]
    }
    if (usesZoom(value)) return undefined
    return ["*", value, k]
}

/**
 * Returns the sublayers of MapLibre format (the output of ToMaplibreLayers) with opacity (0 to 1) multiplied into their `*-opacity` (the original is not changed).
 * Returned as is when it is 1.
 */
export const ApplyOpacity = <L extends { type: string, id?: string, paint?: object }>(layers: readonly L[], opacity: number): L[] => {
    if (opacity >= 1) return [...layers]
    const k = Math.max(0, opacity)
    return layers.map(layer => {
        if (!IsLayerType(layer.type)) return layer
        const props = opacityPropsOf(layer.type)
        if (props.length === 0) return layer
        const paint: Record<string, unknown> = { ...layer.paint }
        for (const p of props) {
            const value = scale(paint[p.spec] ?? p.default, k)
            if (value === undefined) {
                console.warn(`[style] layer ${String(layer.id)}: cannot apply opacity to ${p.spec}:`, paint[p.spec])
                continue
            }
            paint[p.spec] = value
        }
        return { ...layer, paint }
    })
}
