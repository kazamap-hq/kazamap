// How to read property expressions (fixed | zoom | data: here, zoom and data). Kept in one place so that the web UI style editor (style_editor/expressions.ts) and
// the representative color (RampColor in color.ts, used for map_layers.color when the api saves) read them the same way.
// Only typical forms get a dedicated UI:
// - Zoom: ["interpolate", ["linear"] | ["exponential", base], ["zoom"], z1, v1, ...]
// - Data: ["step", input, v0, b1, v1, ...] / ["interpolate", ["linear"], input, b1, v1, ...] / ["match", input, l1, v1, ..., fallback]
//   The input is ["get", column], ["to-number", ["get", column]] (numeric columns are strings in tiles) or ["to-string", ["get", column]] (match labels).
//   step and interpolate wrapped as ["case", ["==", ["get", column], null], no-value, <step / interpolate>] are read too (features whose value is NULL).
// - Every output is a fixed value (string or number). Expressions that do not fit are not read (null).

import _ from "ansuko"

/** Fixed value (what the UI can edit as an expression output) */
export type RampLiteral = string | number
export const IsRampLiteral = (v: unknown): v is RampLiteral => typeof v === "string" || (typeof v === "number" && Number.isFinite(v))

export type Interpolation = { type: "linear" } | { type: "exponential", base: number }
export type DataInput = "get" | "to-number" | "to-string"

/** Zoom mode: interpolates stops (zoom -> value) */
export interface ZoomRamp {
    interpolation: Interpolation
    stops: [number, RampLiteral][]
}

/** Data mode */
export type DataRamp =
    | { shape: "step", column: string, input: DataInput, base: RampLiteral, stops: [number, RampLiteral][], missing: RampLiteral | null }
    | { shape: "interpolate", column: string, input: DataInput, stops: [number, RampLiteral][], missing: RampLiteral | null }
    | { shape: "match", column: string, input: DataInput, cases: [RampLiteral, RampLiteral][], fallback: RampLiteral }

const parseInterpolation = (v: unknown): Interpolation | null => {
    if (!Array.isArray(v)) { return null }
    if (v.length === 1 && v[0] === "linear") { return { type: "linear" } }
    if (v.length === 2 && v[0] === "exponential" && typeof v[1] === "number") { return { type: "exponential", base: v[1] } }
    return null
}

/** List of stops (inputs are ascending numbers, outputs are fixed values) */
const parseStops = (rest: unknown[]): [number, RampLiteral][] | null => {
    if (rest.length === 0 || rest.length % 2 !== 0) { return null }
    const stops = _.chunk(rest, 2) as [unknown, unknown][]
    if (!stops.every(([i, o]) => typeof i === "number" && IsRampLiteral(o))) { return null }
    if (!stops.every(([i], k) => k === 0 || (i as number) > (stops[k - 1][0] as number))) { return null }
    return stops as [number, RampLiteral][]
}

const parseInput = (v: unknown): { column: string, input: DataInput } | null => {
    if (!Array.isArray(v)) { return null }
    if (v.length === 2 && v[0] === "get" && typeof v[1] === "string") { return { column: v[1], input: "get" } }
    if (v.length === 2 && (v[0] === "to-number" || v[0] === "to-string")) {
        const inner = parseInput(v[1])
        return inner?.input === "get" ? { column: inner.column, input: v[0] } : null
    }
    return null
}

export const ParseZoom = (v: unknown): ZoomRamp | null => {
    if (!Array.isArray(v) || v[0] !== "interpolate" || !_.isEqual(v[2], ["zoom"])) { return null }
    const interpolation = parseInterpolation(v[1])
    const stops = parseStops(v.slice(3))
    return interpolation && stops ? { interpolation, stops } : null
}

/** Column of the branch for NULL values (["==", ["get", column], null]) */
const missingColumnOf = (v: unknown): string | null => {
    if (!Array.isArray(v) || v.length !== 3 || v[0] !== "==" || v[2] !== null) { return null }
    const input = parseInput(v[1])
    return input?.input === "get" ? input.column : null
}

export const ParseData = (v: unknown): DataRamp | null => {
    if (!Array.isArray(v)) { return null }
    if (v[0] === "case") {
        // ["case", ["==", ["get", column], null], no-value, <step / interpolate of the same column>]
        const column = v.length === 4 ? missingColumnOf(v[1]) : null
        const inner = column !== null && IsRampLiteral(v[2]) ? ParseData(v[3]) : null
        return inner && inner.shape !== "match" && inner.missing === null && inner.column === column ? { ...inner, missing: v[2] as RampLiteral } : null
    }
    if (v[0] === "step") {
        const input = parseInput(v[1])
        if (!input || !IsRampLiteral(v[2])) { return null }
        const stops = v.length === 3 ? [] : parseStops(v.slice(3))
        return stops ? { shape: "step", ...input, base: v[2], stops, missing: null } : null
    }
    if (v[0] === "interpolate") {
        const input = parseInput(v[2])
        if (!input || parseInterpolation(v[1])?.type !== "linear") { return null }
        const stops = parseStops(v.slice(3))
        return stops ? { shape: "interpolate", ...input, stops, missing: null } : null
    }
    if (v[0] === "match") {
        const input = parseInput(v[1])
        const body = v.slice(2)
        if (!input || body.length < 3 || body.length % 2 !== 1) { return null }
        const fallback = body.at(-1)
        const cases = _.chunk(body.slice(0, -1), 2) as [unknown, unknown][]
        if (!IsRampLiteral(fallback) || !cases.every(([l, o]) => IsRampLiteral(l) && IsRampLiteral(o))) { return null }
        return { shape: "match", ...input, cases: cases as [RampLiteral, RampLiteral][], fallback }
    }
    return null
}
