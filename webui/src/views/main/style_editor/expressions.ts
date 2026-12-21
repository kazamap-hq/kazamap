import _ from "ansuko"
import { useLocaleKey } from "@_src/locales/helper"
import { type DataInput, type DataRamp, type GeomKind, type Interpolation, type KazaLayer, ParseData, ParseZoom, type RampLiteral, type ZoomRamp } from "kazamap-shared/style"
import { IMPORT_SYSTEM_COLUMN_PREFIX } from "kazamap-shared/types/import"
import { LAYER_NO_CATEGORY_COLUMN_KINDS, LAYER_NUMERIC_COLUMN_KINDS, type LayerColumn, type LayerStatsResult } from "kazamap-shared/types/layers"

// The three modes of a property (fixed | zoom | data) and conversion between modes and expressions. The legend is also built from here.
// A dedicated UI is used only for the typical forms:
// - zoom: ["interpolate", ["linear"] | ["exponential", base], ["zoom"], z1, v1, ...]
// - data: ["step", input, v0, b1, v1, ...] / ["interpolate", ["linear"], input, b1, v1, ...] / ["match", input, l1, v1, ..., other]
//   The input is ["get", column], ["to-number", ["get", column]] (numeric columns are strings in tiles) or ["to-string", ["get", column]] (match labels).
//   step and interpolate fail to evaluate for features whose value is NULL and fall back to the spec default (black, etc.), so when built from statistics they are wrapped as
//   ["case", ["==", ["get", column], null], no-value, <step / interpolate>] (aligned with the "other" of match).
// - Every output is only a fixed value (string or number). Expressions that do not fit are edited with the "expression" chip and the JSON field.

// Parsing (parseZoom, parseData and the types) is shared with the representative color (RampColor in shared; shared/style/ramp.ts).
type Literal = RampLiteral
export type { DataInput, DataRamp, Interpolation, ZoomRamp }
export const parseZoom = ParseZoom
export const parseData = ParseData

export type PropertyMode = "fixed" | "zoom" | "data" | "expression"

const interpolationExpr = (i: Interpolation) => i.type === "linear" ? ["linear"] : ["exponential", i.base]
const inputExpr = (column: string, input: DataInput) => input === "get" ? ["get", column] : [input, ["get", column]]

export const zoomExpression = (r: ZoomRamp): unknown => ["interpolate", interpolationExpr(r.interpolation), ["zoom"], ...r.stops.flat()]

export const dataExpression = (r: DataRamp): unknown => {
    const input = inputExpr(r.column, r.input)
    if (r.shape === "match") { return ["match", input, ...r.cases.flat(), r.fallback] }
    const body = r.shape === "step"
        ? ["step", input, r.base, ...r.stops.flat()]
        : ["interpolate", ["linear"], input, ...r.stops.flat()]
    return r.missing === null ? body : ["case", ["==", ["get", r.column], null], r.missing, body]
}

/** Mode of a value (fixed unless it is an expression; an expression that does not fit is expression). */
export const modeOf = (value: unknown): PropertyMode =>
    !Array.isArray(value) ? "fixed" : parseZoom(value) ? "zoom" : parseData(value) ? "data" : "expression"

/** Value used when going from an expression back to fixed (the first output). */
export const firstOutput = (value: unknown): Literal | undefined => {
    const zoom = parseZoom(value)
    if (zoom) { return zoom.stops[0]?.[1] }
    const data = parseData(value)
    if (!data) { return undefined }
    return data.shape === "step" ? data.base : data.shape === "match" ? data.cases[0]?.[1] ?? data.fallback : data.stops[0]?.[1]
}

/** Value at a zoom stop (interpolated; colors are not interpolated, so the value of the previous stop). */
export const valueAtZoom = (r: ZoomRamp, zoom: number): Literal => {
    const after = r.stops.findIndex(([z]) => z >= zoom)
    if (after <= 0) { return r.stops[after === 0 ? 0 : r.stops.length - 1][1] }
    const [z0, v0] = r.stops[after - 1]
    const [z1, v1] = r.stops[after]
    if (typeof v0 !== "number" || typeof v1 !== "number") { return v0 }
    const t = r.interpolation.type === "linear" || r.interpolation.base === 1
        ? (zoom - z0) / (z1 - z0)
        : (r.interpolation.base ** (zoom - z0) - 1) / (r.interpolation.base ** (z1 - z0) - 1)
    return v0 + (v1 - v0) * t
}

// ------------------------------------------------------------------ Building from statistics (statistics response -> expression)

/** How to read a column value in an expression: steps use a number (numeric is a string in tiles, hence to-number); categories follow the type of the match labels. */
export const breaksInputOf = (column: LayerColumn): DataInput => column.kind === "decimal" ? "to-number" : "get"
/**
 * match labels: integer columns use number labels (the api also returns numbers). Strings and numeric (strings in tiles) stay strings.
 * boolean comes as true/false, so it is compared as a string (a boolean cannot be a label). float is not used for categories (isCategoryColumn),
 * but it keeps to-string so that expressions built earlier can still be read.
 */
export const matchInputOf = (column: LayerColumn): DataInput => ["float", "boolean"].includes(column.kind) ? "to-string" : "get"

export const isNumericColumn = (column: LayerColumn) => LAYER_NUMERIC_COLUMN_KINDS.includes(column.kind)
/** Columns chosen by default: columns that kazamap adds (UIDs such as kz_uid, and version columns) are excluded. They can still be chosen. */
export const defaultableColumns = (columns: readonly LayerColumn[]) => columns.filter(c => !c.name.toLowerCase().startsWith(IMPORT_SYSTEM_COLUMN_PREFIX))
/** Columns that can be categories (unique) (float cannot be compared by value equality; LAYER_NO_CATEGORY_COLUMN_KINDS). */
export const isCategoryColumn = (column: LayerColumn) => !LAYER_NO_CATEGORY_COLUMN_KINDS.includes(column.kind)

/**
 * Builds an expression from statistics (POST /layers/:uid/stats). outputs(n) gives the outputs for n steps / n categories (a palette for colors, an equal division of the range for numbers).
 * fallback is the "other" of categories and the "no value" (NULL features) of steps and smooth. With continuous, boundaries are interpolated (interpolate, with outputs at the minimum, the boundaries and the maximum) instead of step.
 */
export const rampFromStats = (
    stats: LayerStatsResult, column: LayerColumn, outputs: (n: number) => Literal[], { continuous = false, fallback }: { continuous?: boolean, fallback: Literal },
): DataRamp | null => {
    if (stats.method === "unique") {
        const values = stats.values ?? []
        if (values.length === 0) { return null }
        const out = outputs(values.length)
        return { shape: "match", column: column.name, input: matchInputOf(column), cases: values.map((v, i) => [v.value, out[i]]), fallback }
    }
    if (stats.min === null || stats.max === null) { return null }
    // Boundaries are rounded to 4 significant digits (statistics boundaries come out like 9017510899344.627, which is long in input fields and legends).
    // 3 digits made the value just below a boundary jump to the upper step too noticeably, so 4 digits are used.
    // Boundaries that become equal after rounding are merged into one (the input of step / interpolate must be ascending).
    const breaks = _.uniq((stats.breaks ?? []).map(roundBreak))
    const input = breaksInputOf(column)
    if (continuous) {
        const points = _.uniq([stats.min, ...breaks, stats.max].map(roundBreak))
        const out = outputs(points.length)
        return { shape: "interpolate", column: column.name, input, stops: points.map((p, i) => [p, out[i]]), missing: fallback }
    }
    const out = outputs(breaks.length + 1)
    return { shape: "step", column: column.name, input, base: out[0], stops: breaks.map((b, i) => [b, out[i + 1]]), missing: fallback }
}

/** Rounds a boundary (4 significant digits). */
const BREAK_DIGITS = 4
const roundBreak = (n: number) => Number(n.toPrecision(BREAK_DIGITS))

/** n equal divisions from from to to (from if n = 1). */
export const numberRange = (from: number, to: number, n: number) =>
    n <= 1 ? [from] : _.range(0, n).map(i => Math.round((from + (to - from) * i / (n - 1)) * 1000) / 1000)

// ------------------------------------------------------------------ Legend

/** Source of the legend: a sublayer whose color property (color of the kazamap format) is in data mode (one that fits the shape of the data). */
export interface LegendSource {
    /** Type of the sublayer (the shape of the sample: fill is a square, line is a line, circle is a circle). */
    type: string
    ramp: DataRamp
}

/** Types that can make a legend (painted by a color key; heatmap is excluded because heatmap-color is density) and their shapes. */
const LEGEND_KINDS: Record<string, GeomKind> = { "fill": "polygon", "fill-extrusion": "polygon", "line": "line", "circle": "point" }

/**
 * Finds the legend source from the sublayers of the kazamap format (only displayed ones whose output is a color string; hand-written complex expressions are not used).
 * kind is decided from the layer's geom_type (any if unknown). Takes the frontmost of the sublayers of that shape (any goes in the order polygon, line, point).
 * Uses the same choice as the legend symbol (LegendSymbolOf), so that for polygon-only data, changing only the color of a detail polygon does not pick the color of a leading point sublayer.
 * If nothing can be made from sublayers of that shape, it falls back to other shapes (for when geom_type differs from the actual data).
 */
export const LegendOf = (layers: readonly KazaLayer[], kind: GeomKind = "any"): LegendSource | null => {
    const candidates = ([...layers].reverse() as Record<string, unknown>[]).flatMap(l => {
        if (l.visibility === false || typeof l.type !== "string" || !(l.type in LEGEND_KINDS)) { return [] }
        const ramp = parseData(l.color)
        if (!ramp) { return [] }
        const outputs = ramp.shape === "step" ? [ramp.base, ...ramp.stops.map(s => s[1]), ...(ramp.missing === null ? [] : [ramp.missing])]
            : ramp.shape === "match" ? [...ramp.cases.map(c => c[1]), ramp.fallback]
                : [...ramp.stops.map(s => s[1]), ...(ramp.missing === null ? [] : [ramp.missing])]
        return outputs.every(o => typeof o === "string") ? [{ type: l.type, ramp }] : []
    })
    const order: GeomKind[] = kind === "any" ? ["polygon", "line", "point"] : [kind]
    const found = order.map(k => candidates.find(c => LEGEND_KINDS[c.type] === k)).find(c => !!c) ?? candidates[0]
    return found ? { type: LEGEND_KINDS[found.type] === "polygon" ? "fill" : found.type, ramp: found.ramp } : null
}

/**
 * Number for legends and step headings (100,000 or more in a short form such as 9.02T or 902K, 100 or more with separators, small numbers with 3 significant digits).
 * locale is the screen language (BCP 47). Omitted, it falls back to the browser language and an English screen could show the Japanese unit man (10,000), so screens should use useFormatNumber.
 */
export const formatNumber = (n: number, locale?: string) =>
    Math.abs(n) >= 100_000 ? n.toLocaleString(locale, { notation: "compact", maximumSignificantDigits: 3 })
        : Math.abs(n) >= 100 ? Math.round(n).toLocaleString(locale)
            : n.toLocaleString(locale, { maximumSignificantDigits: 3 })

/** formatNumber in the screen language. */
export const useFormatNumber = () => {
    const locale = useLocaleKey().replace("_", "-")
    return (n: number) => formatNumber(n, locale)
}

/**
 * Text of a number input (large and small numbers use exponent notation when it is shorter: a boundary of 697000000000000 becomes 6.97e+14).
 * type="number" fields can read exponent notation too.
 */
export const numberText = (v: number) => {
    const s = String(v)
    const e = v.toExponential()
    return s.length > 10 && e.length < s.length ? e : s
}
