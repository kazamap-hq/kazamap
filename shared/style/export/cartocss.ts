// Converts the export source (a MapLibre style) to CartoCSS: .mss (styles) and .mml (project: layers and PostGIS Datasources), plus warnings.
// This is a lossy approximation: whatever cannot be written is dropped with a warning.
//
// - One kazamap layer = one .mml layer (its id is the source id of the export source). Sublayers are ::attachment (drawing order is the order in the .mss)
// - Zoom: Mapnik (carto) zooms use 256px tiles, so MapLibre z is carto z+1. carto zooms are integers (0-25), so zoom expressions are
//   evaluated per integer zoom and runs of equal values are merged into [zoom >= a][zoom <= b] (reported as info)
// - filter: comparisons, all / any / !, has, in, match (boolean-returning) and geometry-type become selectors (any lists selectors).
//   What cannot be written: under an outermost all, only that condition is dropped; elsewhere the whole filter is dropped, with a warning (the layer is kept, as for Mapbox)
// - Data expressions (the shapes ParseData reads): match and step become selector lists; interpolate on a numeric property becomes a linear Mapnik expression;
//   colors and the like are split into `steps` bands between stops. Unreadable expressions and ones using both zoom and data are dropped with a warning
// - Values are evaluated with the spec's expression engine (color syntax, defaults and legacy functions match the spec)
// - The .mml Datasource is postgis (SQL subquery in table, geometry_field, srid). Connection settings are not written.
//   A table layer selects the columns carried in tiles (SELECT * if unknown) with the row-filter WHERE (the same ROWS_FILTER_SQL fragments as the API grid and layers, with literal values)
// - fill-extrusion is approximated with Mapnik building (height converted from m to px per zoom)
// - The basemap is not included. Tile URLs and glyphs are not used (data is read from PostGIS)

import {
    type FilterSpecification, type LayerSpecification, type StylePropertyExpression, type StylePropertySpecification, type StyleSpecification,
    Color, Padding, convertFilter, expression, latest, normalizePropertyExpression,
} from "@maplibre/maplibre-gl-style-spec"
import _ from "ansuko"
import { QuoteIdent, QuoteLiteral, QuoteQualified } from "../../helpers/pg_ident"
import { LAYER_NUMERIC_COLUMN_KINDS, type LayerColumnKind } from "../../types/layers"
import { ROWS_FILTER_OPS, ROWS_FILTER_SQL, ROWS_LIST_OPS, ROWS_UNARY_OPS, RowsListSql } from "../../types/tables"
import { ParseData } from "@kazamap/style"
import { CARTO_BUILDING_HEIGHT, CARTO_TABLE, CARTO_TEXT_FIELD, type CartoProperty, type CartoType, type MapnikVersion } from "./cartocss_table"
import { type CodeTextKey, CodeTextsFor, FillCodeText } from "./code"
import { BuildMaplibreStyle, EXPORT_META_KEY, LAYER_META_KEY } from "./maplibre"
import type { ExportIssue, ExportLayer, ExportLayerData, ExportOptions, ExportResult, ExportTarget } from "./types"

export interface CartoOptions {
    /** Target Mapnik version (changes how srs is written) */
    mapnik: MapnikVersion
    /** Number of bands between stops for data interpolate (colors and the like that cannot be a linear expression). Default 5 */
    steps: number
    /** Language of the .mss comments (used if a language pack has a translation; otherwise English) */
    locale?: string | null
}
export const CARTO_STEPS_DEFAULT = 5
export const CARTO_STEPS_MAX = 20

export interface CartoProject {
    /** The contents of the .mss */
    mss: string
    /** The .mml (emitted as JSON; Stylesheet is mss_file) */
    mml: Record<string, unknown>
    /** Name of the .mss that the .mml reads */
    mss_file: string
}

export const CARTO_MSS_FILE = "kazamap.mss"
/** In the .mml metadata: layer id -> kazamap layer (uid, name) */
const LAYERS_META_KEY = "kazamap:layers"

/** Maximum carto zoom (tree.Zoom.maxZoom in carto 1.2.0) */
const CARTO_MAX_ZOOM = 25
/** MapLibre z -> carto z (512px vs 256px tiles) */
const ZOOM_SHIFT = 1
/** Ground resolution (m/px) at the equator at carto z = 0 (256px tiles) */
const RESOLUTION_Z0 = 156543.03392804097
/** Maximum number of selectors from a filter (combinations of all and any that grow beyond it count as unwritable) */
const MAX_SELECTORS = 64
/** Maximum building-height in px (at high zooms 10 m becomes thousands of px, so it is capped) */
const BUILDING_MAX_PX = 200

const MERCATOR: Record<MapnikVersion, string> = {
    "3.0.22": "+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs +over",
    "4.2.0": "epsg:3857",
}
/**
 * The srs of a layer. The proj4 string (proj4text of spatial_ref_sys) if there is one (readable by any Mapnik version).
 * Otherwise +init=epsg: for 3.0.22 (Mapnik 3.1 with PROJ 6 or later cannot read it), epsg: for 4.2
 */
const layerSrs = (srid: number, version: MapnikVersion, proj4: string | undefined) =>
    proj4 ?? (version === "3.0.22" ? `+init=epsg:${srid}` : `epsg:${srid}`)

// ------------------------------------------------------------------ Writing values

/** A number (no exponent notation; digits are rounded) */
const num = (n: number): string => {
    const v = Number(n.toPrecision(10))
    const s = String(v)
    return s.includes("e") ? v.toFixed(20).replace(/\.?0+$/, "") : s
}

/**
 * A number to compare against (not rounded, no exponent notation: rounding an ID or code of 11 or more digits with num would match a different feature).
 * num is only for computed values (linear coefficients, band boundaries, px)
 */
const exactNum = (n: number): string => {
    const s = String(n)
    if (!s.includes("e")) { return s }
    if (Number.isInteger(n)) { return BigInt(n).toString() }
    const [m, e] = s.split("e")
    return n.toFixed(Math.min(100, (m.split(".")[1]?.length ?? 0) - Number(e)))
}

/** A numeric label (the written form of the number: going through Number would lose digits of integers beyond 2^53, so it is written as it was) */
class NumberText {
    readonly text: string
    constructor(text: string) { this.text = text }
}
const NUMBER_TEXT = /^-?(0|[1-9]\d*)(\.\d+)?$/

/**
 * A carto string (written with "..."; carto converts it to Mapnik's '...' and escapes ' inside as \'). Newlines become \n and \r (carto cannot read raw newlines).
 * " cannot be written: carto 1.2.0 turns it into &quot; and & < > into &amp; etc. (inside XML CDATA, so Mapnik does not turn them back)
 */
const cartoString = (s: string): string | null =>
    /["&<>]/.test(s) ? null : `"${s.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"`

/** Characters that cannot be written in a column name (same reason as cartoString; a newline or ] ends the column reference) */
const BAD_KEY = /["&<>\r\n\]]/

/** A column in a selector or expression (bare if only alphanumerics and _, otherwise "..."; zoom is quoted because it would be confused with the carto zoom) */
const cartoKey = (key: string): string | null =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && key !== "zoom" ? key : BAD_KEY.test(key) ? null : `"${key}"`

/** A column reference in a Mapnik expression (a name containing unwritable characters cannot be written) */
const fieldRef = (key: string): string | null => BAD_KEY.test(key) ? null : `[${key}]`

const colorOf = (v: unknown): string | null => {
    const c = v instanceof Color ? v : typeof v === "string" ? Color.parse(v) : undefined
    if (!c) { return null }
    const m = /^rgba\((\d+),(\d+),(\d+),([\d.]+)\)$/.exec(c.toString())
    if (!m) { return null }
    const [r, g, b] = [m[1], m[2], m[3]].map(Number)
    const a = Number(m[4])
    return a >= 1 ? `#${[r, g, b].map(x => x.toString(16).padStart(2, "0")).join("")}` : `rgba(${r}, ${g}, ${b}, ${num(a)})`
}

/** A Mapnik value (null if it cannot be written) */
const format = (v: unknown, type: CartoType): string | null => {
    switch (type) {
        case "color": return colorOf(v)
        case "float": return typeof v === "number" && Number.isFinite(v) ? num(v) : null
        case "unsigned": return typeof v === "number" && Number.isFinite(v) ? String(Math.max(0, Math.round(v))) : null
        case "boolean": return typeof v === "boolean" ? String(v) : null
        case "keyword": return typeof v === "string" && /^[a-z][a-z-]*$/.test(v) ? v : null
        case "numbers": return Array.isArray(v) && v.length > 0 && v.every(n => typeof n === "number") ? v.map(num).join(", ") : null
        case "functions": return typeof v === "string" ? v : null
        case "fonts": {
            if (!Array.isArray(v) || v.length === 0) { return null }
            const names = v.map(f => typeof f === "string" ? cartoString(f) : null)
            return names.every(n => n !== null) ? names.join(", ") : null
        }
    }
}

/** Puts text in a comment (newlines become spaces; the end-of-comment marker is broken up) */
const comment = (s: string) => `/* ${s.replace(/\s*\n\s*/g, " ").replaceAll("*/", "* /")} */`

// ------------------------------------------------------------------ filter -> selectors

type CompareOp = "=" | "!=" | ">" | ">=" | "<" | "<="
/** One selector condition (key already quoted, value as written) */
type Atom = string
/** An OR of ANDs of conditions ([] draws nothing; [[]] always) */
type Dnf = Atom[][]

const NEGATE: Record<CompareOp, CompareOp> = { "=": "!=", "!=": "=", ">": "<=", ">=": "<", "<": ">=", "<=": ">" }
const FLIP: Record<CompareOp, CompareOp> = { "=": "=", "!=": "!=", ">": "<", ">=": "<=", "<": ">", "<=": ">=" }
const COMPARE: Record<string, CompareOp> = { "==": "=", "!=": "!=", ">": ">", ">=": ">=", "<": "<", "<=": "<=" }

const GEOMETRY_KEY = "\"mapnik::geometry_type\""
const GEOMETRY_TYPES: Record<string, string> = {
    Point: "point", MultiPoint: "point", LineString: "linestring", MultiLineString: "linestring", Polygon: "polygon", MultiPolygon: "polygon",
}

/** Column types (names of columns carried in tiles -> kind; passed by the web UI from GET /layers/:uid/columns; types are unknown if absent) */
type Columns = Readonly<Record<string, LayerColumnKind>> | undefined

/** A column in an expression (["get", column], possibly wrapped in type conversions; input is the outermost conversion). ["geometry-type"] is GEOMETRY_KEY */
const fieldOf = (v: unknown, input?: string): { key: string, column?: string, input?: string, geometry?: true } | null => {
    if (!Array.isArray(v)) { return null }
    if (v.length === 1 && v[0] === "geometry-type") { return { key: GEOMETRY_KEY, geometry: true } }
    if (v.length === 2 && v[0] === "get" && typeof v[1] === "string") {
        const key = cartoKey(v[1])
        return key ? { key, column: v[1], input } : null
    }
    if (v.length === 2 && ["to-string", "to-number", "to-boolean", "number", "string"].includes(v[0] as string)) { return fieldOf(v[1], input ?? v[0] as string) }
    return null
}

/** Whether a string is the canonical form of a number (only canonical integers and decimals; "01" and "1.50" stay strings) */
const isCanonicalNumber = (s: string) => /^-?(0|[1-9]\d*)(\.\d*[1-9])?$/.test(s)

/**
 * Makes the compared value match the column type. Mapnik reads PostGIS types as they are, but in tiles (MVT) numeric becomes a string,
 * and style editing compares boolean and float columns as string labels via ["to-string", column] (matchInputOf).
 * If the type is known: numeric columns (integer, float, numeric) get numbers, boolean gets booleans, string columns get strings.
 * If unknown: only to-string labels get booleans and canonical numbers restored (style editing does not compare string columns through to-string)
 */
const typedValue = (v: unknown, kind: LayerColumnKind | undefined, input?: string): unknown => {
    if (v === null) { return v }
    // A numeric string is kept as written (not passed through Number)
    const asNumber = typeof v === "number" ? v
        : typeof v === "string" && NUMBER_TEXT.test(v) ? new NumberText(v)
            : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined
    const asBoolean = typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : undefined
    if (kind) {
        if (LAYER_NUMERIC_COLUMN_KINDS.includes(kind)) { return asNumber ?? v }
        if (kind === "boolean") { return asBoolean ?? v }
        return kind === "string" && typeof v !== "string" ? String(v) : v
    }
    if (input === "to-string" && typeof v === "string") { return asBoolean ?? (isCanonicalNumber(v) ? new NumberText(v) : v) }
    return v
}

const literalOf = (v: unknown): { ok: true, value: unknown } | { ok: false } => {
    if (Array.isArray(v)) { return v.length === 2 && v[0] === "literal" && !_.isObject(v[1]) ? { ok: true, value: v[1] } : { ok: false } }
    return v === null || ["string", "number", "boolean"].includes(typeof v) ? { ok: true, value: v } : { ok: false }
}

/** A selector value (number, boolean, null or string; null if it cannot be written) */
const selectorValue = (v: unknown, geometry?: true): string | null => {
    if (geometry) { return typeof v === "string" ? GEOMETRY_TYPES[v] ?? null : null }
    if (v === null) { return "null" }
    if (typeof v === "boolean") { return String(v) }
    if (v instanceof NumberText) { return v.text }
    if (typeof v === "number") { return Number.isFinite(v) ? exactNum(v) : null }
    return typeof v === "string" ? cartoString(v) : null
}

const atom = (key: string, op: CompareOp, value: string): Atom => `[${key} ${op} ${value}]`

const and = (parts: Dnf[]): Dnf | null => {
    let out: Dnf = [[]]
    for (const p of parts) {
        out = out.flatMap(a => p.map(b => [...a, ...b]))
        if (out.length > MAX_SELECTORS) { return null }
    }
    return out
}
const or = (parts: Dnf[]): Dnf | null => {
    const out = parts.flat()
    return out.length > MAX_SELECTORS ? null : out
}

/** Expression filter -> selectors (null if it cannot be written; negate is inside a !) */
const filterDnf = (f: unknown, columns: Columns, negate = false): Dnf | null => {
    if (typeof f === "boolean") { return f !== negate ? [[]] : [] }
    if (!Array.isArray(f)) { return null }
    const [op, ...args] = f as [string, ...unknown[]]
    const value = (field: NonNullable<ReturnType<typeof fieldOf>>, v: unknown) =>
        selectorValue(field.geometry ? v : typedValue(v, field.column ? columns?.[field.column] : undefined, field.input), field.geometry)
    const all = (xs: unknown[], neg: boolean) => {
        const parts = xs.map(x => filterDnf(x, columns, neg))
        return parts.every(p => p !== null) ? parts as Dnf[] : null
    }
    switch (op) {
        case "!": return args.length === 1 ? filterDnf(args[0], columns, !negate) : null
        case "all":
        case "any": {
            const parts = all(args, negate)
            if (!parts) { return null }
            return (op === "all") !== negate ? and(parts) : or(parts)
        }
        case "has": {
            const key = args.length === 1 && typeof args[0] === "string" ? cartoKey(args[0]) : null
            return key ? [[atom(key, negate ? "=" : "!=", "null")]] : null
        }
        case "in": {
            const field = fieldOf(args[0])
            const list = Array.isArray(args[1]) && args[1][0] === "literal" && Array.isArray(args[1][1]) ? args[1][1] as unknown[] : null
            if (!field || !list) { return null }
            const values = list.map(v => value(field, v))
            if (values.some(v => v === null)) { return null }
            return negate ? [values.map(v => atom(field.key, "!=", v!))] : values.map(v => [atom(field.key, "=", v!)])
        }
        case "match": {
            // A boolean-returning match (["match", column, label, true / false, ..., default])
            const field = fieldOf(args[0])
            const body = args.slice(1)
            if (!field || body.length < 3 || body.length % 2 !== 1 || !body.filter((_v, i) => i % 2 === 1 || i === body.length - 1).every(b => typeof b === "boolean")) { return null }
            const fallback = (body.at(-1) as boolean) !== negate
            const pairs = _.chunk(body.slice(0, -1), 2).flatMap(([labels, out]) =>
                (Array.isArray(labels) ? labels : [labels]).map(l => ({ value: value(field, l), out: (out as boolean) !== negate })))
            if (pairs.some(p => p.value === null)) { return null }
            // If the default is false: OR of the true labels; if true: AND of the false labels (!=)
            return fallback
                ? [pairs.filter(p => !p.out).map(p => atom(field.key, "!=", p.value!))]
                : pairs.filter(p => p.out).map(p => [atom(field.key, "=", p.value!)])
        }
        default: {
            const cmp = COMPARE[op]
            if (!cmp || args.length !== 2) { return null }
            // column <op> value, or value <op> column
            let field = fieldOf(args[0])
            let lit = literalOf(args[1])
            let o = cmp
            if (!field) {
                field = fieldOf(args[1])
                lit = literalOf(args[0])
                o = FLIP[cmp]
            }
            if (!field || !lit.ok) { return null }
            if (field.geometry && !["=", "!="].includes(o)) { return null }
            const written = value(field, lit.value)
            return written === null ? null : [[atom(field.key, negate ? NEGATE[o] : o, written)]]
        }
    }
}

/**
 * Layer filter -> selectors (OR list). Under an outermost all, only the unwritable conditions are dropped; otherwise the whole filter is (dropped holds the original expressions)
 */
const filterSelectors = (filter: FilterSpecification | undefined, columns: Columns): { dnf: Dnf, dropped: unknown[] } => {
    if (filter === undefined) { return { dnf: [[]], dropped: [] } }
    let expr: unknown = filter
    // A legacy filter (["==", "column", value] etc.) is converted to an expression first (the check is the spec's)
    if (!expression.isExpressionFilter(filter)) {
        try {
            expr = convertFilter(filter)
        } catch {
            return { dnf: [[]], dropped: [filter] }
        }
    }
    const whole = filterDnf(expr, columns)
    if (whole) { return { dnf: whole, dropped: [] } }
    if (Array.isArray(expr) && expr[0] === "all") {
        const parts = expr.slice(1).map(x => ({ x, dnf: filterDnf(x, columns) }))
        const kept = and(parts.flatMap(p => p.dnf ? [p.dnf] : []))
        if (kept) { return { dnf: kept, dropped: parts.filter(p => !p.dnf).map(p => p.x) } }
    }
    return { dnf: [[]], dropped: [filter] }
}

// ------------------------------------------------------------------ Property -> cases by value

/** One value and the condition (selectors) that uses it ([] is unconditional) */
interface Case {
    conds: string[]
    value: string
}

interface Prop {
    name: string
    spec: StylePropertySpecification
    /** The value as written (undefined if absent; the default is in spec.default) */
    value: unknown
    present: boolean
    /** The spec expression (null if unreadable) */
    expr: StylePropertyExpression | null
}

type Globals = Parameters<StylePropertyExpression["evaluate"]>[0]
type FeatureOf = Parameters<StylePropertyExpression["evaluate"]>[1]

const specOf = (type: string, name: string): StylePropertySpecification | undefined => {
    const all = latest as unknown as Record<string, Record<string, StylePropertySpecification> | undefined>
    return all[`paint_${type}`]?.[name] ?? all[`layout_${type}`]?.[name]
}

const propOf = (layer: LayerSpecification, name: string): Prop | null => {
    const spec = specOf(layer.type, name)
    if (!spec) { return null }
    const written = (layer as { paint?: Record<string, unknown> }).paint?.[name] ?? (layer as { layout?: Record<string, unknown> }).layout?.[name]
    const value = written ?? (spec as { default?: unknown }).default
    let expr: StylePropertyExpression | null = null
    if (value !== undefined) {
        try {
            expr = normalizePropertyExpression(value as never, `layers[${layer.id}].${name}`, spec)
        } catch {
            expr = null
        }
    }
    return { name, spec, value, present: written !== undefined, expr }
}

/** The inside of an opacity multiplication (ApplyOpacity's ["*", expr, k]) with the factor removed (to read the shape of a data expression; the removed factor is not evaluated) */
const unwrapScale = (v: unknown): unknown =>
    Array.isArray(v) && v[0] === "*" && v.length === 3 && typeof v[2] === "number" ? unwrapScale(v[1])
        : Array.isArray(v) && v[0] === "*" && v.length === 3 && typeof v[1] === "number" ? unwrapScale(v[2])
            : v

const GEOMETRY_OF: Record<string, 1 | 2 | 3> = { circle: 1, symbol: 1, line: 2, fill: 3 }

interface LayerContext {
    layer: LayerSpecification
    /** The carto zoom range (from the layer's minzoom / maxzoom) */
    zooms: [number, number]
    /** The zoom at which data expressions are evaluated (any value works for expressions that do not use zoom; an approximation if uses is a zoom expression) */
    refZoom: number
    /** The latitude for converting building height from m to px (the map center; the equator if absent) */
    refLat: number
    steps: number
    /** Column types (to make compared values match) */
    columns: Columns
    issue: (level: "info" | "warning", code: ExportIssue["code"], message: string, extra?: Partial<ExportIssue>) => void
    /** What was dropped (kept in the .mss comments) */
    notes: string[]
    /** Text of the comments */
    t: Record<CodeTextKey, string>
}

const drop = (ctx: LayerContext, prop: Prop, why: string) => {
    ctx.issue("warning", "cartocss_dropped", `${ctx.layer.id}: ${prop.name}: ${why}. Dropped`, { path: [prop.name] })
    ctx.notes.push(FillCodeText(ctx.t.carto_dropped, { property: prop.name, value: JSON.stringify(prop.value) }))
}

/**
 * One property (CartoProperty) -> cases by value. null if nothing is written (what was dropped goes to issues and notes)
 */
const casesOf = (rule: CartoProperty, ctx: LayerContext, warned: Set<string>): Case[] | null => {
    const main = propOf(ctx.layer, rule.from)
    if (!main || (!main.present && !rule.always) || main.value === undefined) { return null }
    if (!main.expr) {
        drop(ctx, main, "the expression cannot be read")
        return null
    }
    if (main.expr.kind === "composite") {
        drop(ctx, main, "expressions that use both zoom and feature values cannot be written in CartoCSS")
        return null
    }
    const uses = (rule.uses ?? []).map(n => propOf(ctx.layer, n)).filter((p): p is Prop => !!p?.expr)
    const geometry = GEOMETRY_OF[ctx.layer.type] ?? 1
    const evalProp = (p: Prop, zoom: number, properties: Record<string, unknown> = {}) =>
        p.expr!.evaluate({ zoom } as Globals, { type: geometry, properties } as FeatureOf)
    const approximated = (what: string) => {
        if (warned.has(what)) { return }
        warned.add(what)
        ctx.issue("warning", "cartocss_approximated", `${ctx.layer.id}: ${what}`, { path: [main.name] })
    }

    // Value -> Mapnik value (undefined: not written; null: cannot be written)
    const write = (value: unknown, usesValues: readonly unknown[]): string | undefined | null => {
        // padding type (text-padding) becomes a list of values
        const raw = value instanceof Padding ? value.values : value
        const v = rule.convert ? rule.convert(raw, usesValues) : raw
        return v === undefined ? undefined : v === null ? null : format(v, rule.type)
    }
    const usesAt = (zoom: number) => uses.map(u => {
        if (u.expr!.kind === "source" || u.expr!.kind === "composite") {
            approximated(`${rule.css}: ${u.name} uses feature values; its value without the feature was used`)
        }
        return evalProp(u, zoom)
    })
    const fail = () => {
        drop(ctx, main, `the value cannot be written as ${rule.css}`)
        return null
    }

    if (main.expr.kind === "source") {
        // A data expression (only the shapes ParseData reads). If uses is a zoom expression, approximate with the value at refZoom
        if (uses.some(u => u.expr!.kind === "camera")) { approximated(`${rule.css}: ${uses.map(u => u.name).join(", ")} at zoom ${ctx.refZoom} was used`) }
        const shape = ParseData(unwrapScale(main.value))
        if (!shape) {
            drop(ctx, main, "only match / step / linear interpolate on one column can be written as CartoCSS selectors")
            return null
        }
        const key = cartoKey(shape.column)
        if (!key) { return fail() }
        const usesValues = usesAt(ctx.refZoom)
        const at = (input: unknown) => write(evalProp(main, ctx.refZoom, input === undefined ? {} : { [shape.column]: input }), usesValues)
        const out: Case[] = []
        const push = (conds: string[], value: string | undefined | null) => {
            if (value === null) { return false }
            if (value !== undefined) { out.push({ conds, value }) }
            return true
        }
        // Stop values are written in the expression, so they are not rounded. Only boundaries made by splitting between stops use num
        const stopValues = new Set(shape.shape === "match" ? [] : shape.stops.map(([b]) => b))
        const bound = (b: number) => stopValues.has(b) ? exactNum(b) : num(b)
        const range = (lo: number, hi: number | null) => [atom(key, ">=", bound(lo)), ...(hi === null ? [] : [atom(key, "<", bound(hi))])]
        if (shape.shape === "match") {
            if (!push([], at(undefined))) { return fail() }
            for (const [label] of shape.cases) {
                // Compare labels according to the column type
                const value = selectorValue(typedValue(label, ctx.columns?.[shape.column], shape.input))
                if (value === null || !push([atom(key, "=", value)], at(label))) { return fail() }
            }
            return out
        }
        const stops = shape.stops
        if (shape.shape === "step") {
            if (!push([], at(stops.length > 0 ? stops[0][0] - 1 : 0))) { return fail() }
            for (const [k, [b]] of stops.entries()) {
                if (!push(range(b, stops[k + 1]?.[0] ?? null), at(b))) { return fail() }
            }
        } else {
            // interpolate: the first value below the lowest stop, the last value from the top stop up. In between, a linear expression or `steps` bands
            if (!push([], at(stops[0][0]))) { return fail() }
            const linear = rule.linear ?? (!rule.convert && rule.type === "float")
            for (let k = 0; k < stops.length - 1; k++) {
                const [lo, hi] = [stops[k][0], stops[k + 1][0]]
                if (linear) {
                    const y1 = Number(at(lo))
                    const y2 = Number(at(hi))
                    if (!Number.isFinite(y1) || !Number.isFinite(y2)) { return fail() }
                    const a = (y2 - y1) / (hi - lo)
                    const c = y1 - a * lo
                    const field = fieldRef(shape.column)
                    if (!field) { return fail() }
                    const value = a === 0 ? num(y1) : `${field} * ${num(a)}${c < 0 ? ` - ${num(-c)}` : ` + ${num(c)}`}`
                    out.push({ conds: range(lo, hi), value })
                    continue
                }
                approximated(`${rule.css}: data interpolate is split into ${ctx.steps} steps between stops`)
                for (let j = 0; j < ctx.steps; j++) {
                    const plo = lo + (hi - lo) * j / ctx.steps
                    const phi = lo + (hi - lo) * (j + 1) / ctx.steps
                    if (!push(range(plo, phi), at((plo + phi) / 2))) { return fail() }
                }
            }
            const last = stops.at(-1)![0]
            if (!push(range(last, null), at(last))) { return fail() }
        }
        // A feature whose value is NULL: the "missing" value if there is one. Otherwise MapLibre hits an evaluation error and uses the property default (the band for 0 with to-number),
        // while Mapnik uses the unconditional value, so write one only when they differ
        if (shape.missing !== null) {
            if (!push([atom(key, "=", "null")], at(null))) { return fail() }
        } else {
            // (null from ["get", column] is an evaluation error that the spec engine logs to the console, so the default is written directly)
            const missing = shape.input === "to-number" ? at(0) : write((main.spec as { default?: unknown }).default, usesValues)
            if (missing !== undefined && missing !== null && missing !== out.find(c => c.conds.length === 0)?.value) { out.push({ conds: [atom(key, "=", "null")], value: missing }) }
        }
        return out
    }

    // A zoom expression (camera) or a fixed value. If uses has a zoom expression, evaluate per zoom
    const zoomDependent = main.expr.kind === "camera" || uses.some(u => u.expr!.kind === "camera")
    if (!zoomDependent) {
        const value = write(evalProp(main, 0), usesAt(0))
        if (value === null) { return fail() }
        return value === undefined ? [] : [{ conds: [], value }]
    }
    // Evaluate per integer carto zoom and merge runs of equal values (the first range is unconditional; the lower end is already cut by the layer's minzoom)
    const [lo, hi] = ctx.zooms
    const values: (string | undefined)[] = []
    for (let z = lo; z <= hi; z++) {
        const zoom = Math.max(0, z - ZOOM_SHIFT)
        const value = write(evalProp(main, zoom), usesAt(zoom))
        if (value === null) { return fail() }
        values.push(value)
    }
    const out: Case[] = []
    let start = 0
    for (let i = 1; i <= values.length; i++) {
        if (i < values.length && values[i] === values[start]) { continue }
        const [a, b] = [lo + start, lo + i - 1]
        const value = values[start]
        if (value !== undefined) {
            const conds = start === 0 ? [] : a === b ? [`[zoom = ${a}]`] : [`[zoom >= ${a}]`, ...(b < hi ? [`[zoom <= ${b}]`] : [])]
            out.push({ conds, value })
        }
        start = i
    }
    if (out.length > 1 && !warned.has("zoom")) {
        warned.add("zoom")
        ctx.issue("info", "cartocss_converted", `${ctx.layer.id}: zoom expressions are written per integer zoom (carto zoom = MapLibre zoom + 1)`, { path: [main.name] })
    }
    return out
}

/**
 * fill-extrusion-height (m) -> building-height (px). Mapnik's building draws the oblique shape with a height in px (MapLibre uses pitch), so this is an approximation.
 * Per carto zoom, divides by the ground resolution (m/px) at the map center latitude. The height must be a fixed value, a zoom expression or ["get", column] (wrapped in to-number)
 */
const heightCases = (ctx: LayerContext): Case[] | null => {
    const prop = propOf(ctx.layer, CARTO_BUILDING_HEIGHT.from)
    if (!prop?.present) { return [] }
    if (!prop.expr) {
        drop(ctx, prop, "the expression cannot be read")
        return null
    }
    const field = prop.expr.kind === "source" ? fieldOf(prop.value) : null
    const ref = field?.column ? fieldRef(field.column) : null
    if (prop.expr.kind === "composite" || (prop.expr.kind === "source" && !ref)) {
        drop(ctx, prop, "only a fixed value, a zoom expression or [\"get\", column] can be written as building-height")
        return null
    }
    const cos = Math.cos(ctx.refLat * Math.PI / 180)
    const [lo, hi] = ctx.zooms
    const values: { value: string, k: number }[] = []
    let capped = !!ref
    for (let z = lo; z <= hi; z++) {
        const k = 2 ** z / (RESOLUTION_Z0 * cos)
        if (ref) {
            values.push({ value: `${ref} * ${num(k)}`, k })
            continue
        }
        const meters = prop.expr.evaluate({ zoom: Math.max(0, z - ZOOM_SHIFT) } as Globals)
        if (typeof meters !== "number") {
            drop(ctx, prop, "the value is not a number")
            return null
        }
        capped ||= meters * k > BUILDING_MAX_PX
        values.push({ value: num(Math.min(meters * k, BUILDING_MAX_PX)), k })
    }
    ctx.issue("warning", "cartocss_approximated", `${ctx.layer.id}: fill-extrusion-height (m) is drawn as building-height (px) per zoom, divided by the ground resolution at latitude ${num(ctx.refLat)}. Mapnik draws buildings in an oblique view`, {
        path: [CARTO_BUILDING_HEIGHT.from],
    })
    if (capped) {
        ctx.issue("warning", "cartocss_approximated", `${ctx.layer.id}: building-height is capped at ${BUILDING_MAX_PX}px (tall buildings at high zooms)`, {
            path: [CARTO_BUILDING_HEIGHT.from],
        })
    }
    // Merge runs of equal values (the first range is unconditional). For a column height, features taller than the column value that exceeds the cap (cap / factor m) get the cap
    // (Mapnik's min() cannot be read by carto 1.2.0, so a selector is used)
    const out: Case[] = []
    let start = 0
    for (let i = 1; i <= values.length; i++) {
        if (i < values.length && values[i].value === values[start].value) { continue }
        const [a, b] = [lo + start, lo + i - 1]
        const conds = start === 0 ? [] : a === b ? [`[zoom = ${a}]`] : [`[zoom >= ${a}]`, ...(b < hi ? [`[zoom <= ${b}]`] : [])]
        out.push({ conds, value: values[start].value })
        if (field && ref) { out.push({ conds: [...conds, atom(field.key, ">", num(BUILDING_MAX_PX / values[start].k))], value: String(BUILDING_MAX_PX) }) }
        start = i
    }
    return out
}

/** text-field -> text-name (a Mapnik expression. carto 1.2.0 cannot write a label of plain text that uses no column) */
const textNameOf = (value: unknown): string | null => {
    const parts: string[] = []
    let fields = 0
    const walk = (v: unknown): boolean => {
        if (typeof v === "string") {
            const s = cartoString(v)
            if (s === null) { return false }
            if (v !== "") { parts.push(s) }
            return true
        }
        if (typeof v === "number") { return walk(String(v)) }
        if (!Array.isArray(v)) { return false }
        const [op, ...args] = v as [string, ...unknown[]]
        if (op === "get" && args.length === 1 && typeof args[0] === "string") {
            const ref = fieldRef(args[0])
            if (!ref) { return false }
            parts.push(ref)
            fields++
            return true
        }
        if (op === "to-string" && args.length === 1) { return walk(args[0]) }
        if (op === "concat") { return args.every(walk) }
        // format: only the text parts (formatting options are dropped)
        if (op === "format") { return args.every(a => _.isPlainObject(a) || walk(a)) }
        return false
    }
    if (typeof value === "string") {
        // Legacy "{column}" interpolation
        const tokens = value.split(/(\{[^{}]+\})/).filter(s => s !== "")
        if (!tokens.every(t => /^\{[^{}]+\}$/.test(t) ? walk(["get", t.slice(1, -1)]) : walk(t))) { return null }
    } else if (!walk(value)) {
        return null
    }
    return fields > 0 ? parts.join(" + ") : null
}

// ------------------------------------------------------------------ The .mml Datasource

/** What to watch out for in the .mml SQL (the content of the warnings) */
type SqlProblem =
    | { kind: "filter_removed", column: string, op: string }
    | { kind: "mapnik_token", value: string }
    | { kind: "cdata_end" }
    | { kind: "raw_sql" }

/**
 * The SQL for the .mml table. A table layer lists the columns carried in tiles (those the exporting user can read) and the geometry column if column types were passed,
 * otherwise SELECT *. A query layer uses the same assembled SQL that is given to tile-server (renamed duplicate column names, geography -> geometry;
 * GET /layers/:uid/datasource), or the saved SQL as is if there is none (reported as raw_sql)
 */
const datasourceSql = (data: ExportLayerData): { sql: string, problems: SqlProblem[] } => {
    const problems: SqlProblem[] = []
    let sql: string
    if (data.kind === "query") {
        if (!data.tile_sql) { problems.push({ kind: "raw_sql" }) }
        sql = (data.tile_sql ?? data.sql).trim().replace(/;+\s*$/, "")
    } else {
        const columns = data.columns
            ? [data.geom_column, ...Object.keys(data.columns).filter(c => c !== data.geom_column)].map(c => `t.${QuoteIdent(c)}`).join(", ")
            : "*"
        const where = (data.filter ?? []).flatMap(f => {
            // Unknown operators and binary operators without a value are removed and reported (the API checks at save time, so this does not normally happen)
            const unary = ROWS_UNARY_OPS.includes(f.op)
            const list = ROWS_LIST_OPS.includes(f.op)
            if (!(ROWS_FILTER_OPS as readonly string[]).includes(f.op) || (list ? !Array.isArray(f.values) : !unary && _.isNil(f.value))) {
                problems.push({ kind: "filter_removed", column: f.column, op: String(f.op) })
                return []
            }
            // Mapnik's postgis replaces SQL tokens such as !bbox! even inside literals
            const token = [...(list ? f.values! : unary ? [] : [f.value])].map(v => /!\w+!/.exec(String(v ?? ""))).find(Boolean)
            if (token) { problems.push({ kind: "mapnik_token", value: token[0] }) }
            const c = `t.${QuoteIdent(f.column)}`
            if (list) {
                // in, not_in: the value is ARRAY[literals, ...]::text[], null is a blank (the same RowsListSql as the API's BuildRowsPlan)
                const texts = f.values!.filter((v): v is string => v !== null)
                return [RowsListSql(f.op, c, texts.length ? `ARRAY[${texts.map(QuoteLiteral).join(", ")}]::pg_catalog.text[]` : null, f.values!.includes(null))]
            }
            return [ROWS_FILTER_SQL[f.op](c, unary ? "" : QuoteLiteral(f.value!))]
        })
        sql = [`SELECT ${columns} FROM ${QuoteQualified(data.schema, data.table)} AS t`, ...(where.length ? [`WHERE ${where.join(" AND ")}`] : [])].join("\n")
    }
    // carto puts table in XML CDATA, so "]]>" would break the XML
    if (sql.includes("]]>")) { problems.push({ kind: "cdata_end" }) }
    return { sql, problems }
}

// ------------------------------------------------------------------ Assembly

/** The .mss block of one layer (one sublayer) (null if it cannot be written) */
const mssBlock = (layer: LayerSpecification, selector: string, ctx: LayerContext): string | null => {
    const issue = ctx.issue
    if ((layer.layout as { visibility?: string } | undefined)?.visibility === "none") {
        issue("info", "cartocss_dropped", `${layer.id}: visibility is none. Left out`, { params: { type: layer.type } })
        return null
    }
    const rule = CARTO_TABLE.layers[layer.type]
    if (!rule) {
        issue("warning", "cartocss_dropped", `${layer.id}: ${layer.type} layers cannot be written in CartoCSS. Left out`, { params: { type: layer.type } })
        return null
    }

    const warned = new Set<string>()
    const props: { css: string, cases: Case[] }[] = []
    const used = new Set<string>()
    if (layer.type === "symbol") {
        const field = propOf(layer, CARTO_TEXT_FIELD.from)
        const name = field?.present && field.expr?.kind !== "camera" && field.expr?.kind !== "composite" ? textNameOf(field.value) : null
        if (!name) {
            issue("warning", "cartocss_dropped", `${layer.id}: only text labels that use feature values can be written (no text-field, icons only, or a zoom expression / unsupported text-field). Left out`, {
                params: { type: layer.type }, path: [CARTO_TEXT_FIELD.from],
            })
            return null
        }
        props.push({ css: CARTO_TEXT_FIELD.css, cases: [{ conds: [], value: name }] })
        used.add(CARTO_TEXT_FIELD.from)
    }
    if (layer.type === "fill-extrusion") {
        used.add(CARTO_BUILDING_HEIGHT.from)
        const cases = heightCases(ctx)
        if (cases && cases.length > 0) { props.push({ css: CARTO_BUILDING_HEIGHT.css, cases }) }
    }
    for (const p of rule.properties) {
        used.add(p.from)
        const cases = casesOf(p, ctx, warned)
        if (!cases || cases.length === 0) { continue }
        props.push({ css: p.css, cases })
        if (p.note && propOf(layer, p.from)?.present && !warned.has(`note:${p.from}`)) {
            warned.add(`note:${p.from}`)
            issue(p.level ?? "info", p.level === "warning" ? "cartocss_approximated" : "cartocss_converted", `${layer.id}: ${p.note}`, { path: [p.from] })
        }
    }
    // Properties not in the table (but written) are dropped
    const written = [
        ...Object.keys((layer as { paint?: object }).paint ?? {}),
        ...Object.keys((layer as { layout?: object }).layout ?? {}),
    ]
    // icon-* on a symbol layer without an icon (icon-opacity is added by the map opacity) is not drawn, so it is dropped silently
    const noIcon = layer.type === "symbol" && !propOf(layer, "icon-image")?.present
    for (const name of written.filter(n => !used.has(n) && !CARTO_TABLE.silent.has(n) && !(noIcon && n.startsWith("icon-")))) {
        const prop = propOf(layer, name)
        if (prop) { drop(ctx, prop, "not available in CartoCSS") }
    }

    // Written in this order: unconditional values, constants, then blocks per condition (the same condition goes in one block)
    const lines = [
        ...props.flatMap(p => p.cases.filter(c => c.conds.length === 0).map(c => `  ${p.css}: ${c.value};`)),
        ...Object.entries(rule.constants ?? {}).map(([k, v]) => `  ${k}: ${v};`),
    ]
    const nested = new Map<string, string[]>()
    for (const p of props) {
        for (const c of p.cases.filter(c => c.conds.length > 0)) {
            const key = c.conds.join("")
            nested.set(key, [...nested.get(key) ?? [], `${p.css}: ${c.value};`])
        }
    }
    for (const [conds, body] of nested) { lines.push(`  ${conds} { ${body.join(" ")} }`) }
    return `${selector} {\n${[...ctx.notes.map(n => `  ${comment(n)}`), ...lines].join("\n")}\n}`
}

/**
 * Export source (a MapLibre style) -> CartoCSS (.mss, .mml) plus warnings. layers is used to look up where the data comes from (the .mml Datasource)
 */
export const ToCartoCss = (style: StyleSpecification, layers: ReadonlyMap<string, ExportLayer>, options: CartoOptions): ExportResult<CartoProject> => {
    const issues: ExportIssue[] = []
    const steps = Math.min(CARTO_STEPS_MAX, Math.max(1, Math.round(options.steps)))
    const refZoom = style.zoom ?? 0
    const refLat = style.center?.[1] ?? 0
    const t = CodeTextsFor(options.locale)
    const blocks: string[] = []
    const mmlLayers: Record<string, unknown>[] = []
    const fonts = new Set<string>()
    const layerMeta: Record<string, { uid: string | null, name: string | null }> = {}

    // One .mml layer per source (= per kazamap layer). The order is that of the export source's layers (bottom first)
    const sourceIds = _.uniq(style.layers.flatMap(l => "source" in l && typeof l.source === "string" ? [l.source] : []))
    for (const sourceId of sourceIds) {
        const specs = style.layers.filter(l => "source" in l && l.source === sourceId)
        const meta = (specs[0].metadata as Record<string, { uid?: string, name?: string }> | undefined)?.[LAYER_META_KEY]
        const layer = meta?.uid ? layers.get(meta.uid) : undefined
        const where = { layer_uid: meta?.uid, source_id: sourceId }
        const parts: string[] = []
        for (const spec of specs) {
            const sub = (spec.metadata as Record<string, { sublayer?: number }> | undefined)?.[LAYER_META_KEY]?.sublayer
            const ctx: LayerContext = {
                layer: spec,
                zooms: [
                    spec.minzoom !== undefined && spec.minzoom > 0 ? Math.ceil(spec.minzoom) + ZOOM_SHIFT : 0,
                    // maxzoom is exclusive (z < maxzoom), so carto's z - 1 < maxzoom
                    spec.maxzoom !== undefined ? Math.min(CARTO_MAX_ZOOM, Math.ceil(spec.maxzoom)) : CARTO_MAX_ZOOM,
                ],
                refZoom,
                refLat,
                steps,
                columns: layer?.data?.columns,
                t,
                notes: [],
                // Sublayer warnings use the layer id (the source id is only for .mml layer warnings)
                issue: (level, code, message, extra) => issues.push({
                    level, code, message, ...(meta?.uid ? { layer_uid: meta.uid } : {}), layer_id: spec.id, ...(sub !== undefined ? { sublayer: sub } : {}), ...extra,
                }),
            }
            if ([spec.minzoom, spec.maxzoom].some(z => z !== undefined && !Number.isInteger(z))) {
                ctx.issue("warning", "cartocss_approximated", `${spec.id}: minzoom / maxzoom are rounded to integer zooms`, { path: ["minzoom"] })
            }
            // Selector: #source::attachment[zoom][filter] (an OR of the filter lists selectors)
            const { dnf, dropped } = filterSelectors("filter" in spec ? spec.filter : undefined, ctx.columns)
            for (const f of dropped) {
                ctx.issue("warning", "cartocss_dropped", `${spec.id}: this filter condition cannot be written as CartoCSS selectors and was removed (more features are drawn): ${JSON.stringify(f)}`, {
                    path: ["filter"], params: { filter: JSON.stringify(f) },
                })
                ctx.notes.push(FillCodeText(t.carto_filter_removed, { filter: JSON.stringify(f) }))
            }
            if (dnf.length === 0) {
                ctx.issue("info", "cartocss_dropped", `${spec.id}: the filter never matches. Left out`, { path: ["filter"] })
                continue
            }
            const attachment = spec.id.startsWith(`${sourceId}-`) ? spec.id.slice(sourceId.length + 1) : spec.id
            const [zlo, zhi] = ctx.zooms
            const zoomSel = `${zlo > 0 ? `[zoom >= ${zlo}]` : ""}${zhi < CARTO_MAX_ZOOM ? `[zoom <= ${zhi}]` : ""}`
            // The same selector is merged (geometry-type Polygon and MultiPolygon are both polygon)
            const selector = _.uniq(dnf.map(conj => `#${sourceId}::${attachment}${zoomSel}${conj.join("")}`)).join(",\n")
            const block = mssBlock(spec, selector, ctx)
            if (!block) { continue }
            const name = meta?.name ?? sourceId
            parts.push(`${comment(FillCodeText(t.carto_sublayer, { name, n: String((sub ?? 0) + 1), id: spec.id }))}\n${block}`)
            const font = propOf(spec, "text-font")
            if (spec.type === "symbol" && font?.expr?.kind === "constant") {
                const v = font.expr.evaluate({ zoom: 0 } as Globals)
                if (Array.isArray(v)) { v.forEach(f => typeof f === "string" && fonts.add(f)) }
            }
        }
        if (parts.length === 0) { continue }
        blocks.push(...parts)

        // The .mml layer (with a Datasource if the data source is known)
        const data = layer?.data
        const mmlLayer: Record<string, unknown> = { id: sourceId, name: sourceId }
        if (!data) {
            issues.push({
                level: "warning", code: "cartocss_note", ...where, params: { kind: "no_data", name: layer?.name ?? sourceId },
                message: `${sourceId}: the data source of this layer is not known. Datasource was left out`,
            })
        } else {
            if (data.srid === null) {
                issues.push({
                    level: "warning", code: "cartocss_note", ...where, params: { kind: "srid", name: layer!.name },
                    message: `${sourceId}: the SRID of the geometry is not known. Set srs and srid yourself`,
                })
            } else {
                mmlLayer.srs = layerSrs(data.srid, options.mapnik, data.proj4)
                if (!data.proj4 && options.mapnik === "3.0.22") {
                    issues.push({
                        level: "info", code: "cartocss_note", ...where, params: { kind: "srs_init", name: layer!.name, srid: data.srid },
                        message: `${sourceId}: the proj4 definition of EPSG:${data.srid} is not known, so srs is +init=epsg:${data.srid}. Mapnik 3.1 (PROJ 6 or later) needs epsg:${data.srid} instead`,
                    })
                }
            }
            const { sql, problems } = datasourceSql(data)
            for (const p of problems) {
                const message = {
                    filter_removed: `${sourceId}: a row filter (${"column" in p ? `${p.column} ${p.op}` : ""}) cannot be written and was removed from the SQL (more features are drawn)`,
                    mapnik_token: `${sourceId}: a filter value contains ${"value" in p ? p.value : ""}, which Mapnik replaces even inside string literals`,
                    cdata_end: `${sourceId}: the SQL contains "]]>", which breaks the XML that carto writes. Edit the SQL by hand`,
                    raw_sql: `${sourceId}: the SQL as tile-server runs it is not known, so the saved SQL is written as is. Duplicate column names or a geography column may not work in Mapnik`,
                }[p.kind]
                issues.push({ level: "warning", code: "cartocss_note", ...where, params: { ...p, name: layer!.name }, message })
            }
            mmlLayer.Datasource = {
                type: "postgis",
                table: `(\n${sql}\n) AS data`,
                geometry_field: data.geom_column,
                ...(data.srid !== null ? { srid: data.srid } : {}),
            }
            if (data.kind === "table" && !data.columns) {
                issues.push({
                    level: "info", code: "cartocss_note", ...where, params: { kind: "select_all", name: layer!.name },
                    message: `${sourceId}: the columns of this layer are not known, so the SQL selects all columns (SELECT *). A role without access to some columns gets an error`,
                })
            }
            if (data.kind === "query" && data.search_path && data.search_path.length > 0) {
                issues.push({
                    level: "info", code: "cartocss_note", ...where, params: { kind: "search_path", name: layer!.name, search_path: data.search_path.join(", ") },
                    message: `${sourceId}: the SQL was written for search_path ${data.search_path.join(", ")}. Set the same search_path for the connecting role`,
                })
            }
        }
        mmlLayers.push(mmlLayer)
        // layer properties become Mapnik Layer attributes in carto, so kazamap's layer goes into the .mml metadata (id -> uid, name)
        layerMeta[sourceId] = { uid: meta?.uid ?? null, name: layer?.name ?? meta?.name ?? null }
    }

    if (mmlLayers.some(l => l.Datasource)) {
        issues.push({
            level: "info", code: "cartocss_note", params: { kind: "connection" },
            message: "Datasource has no connection settings. Add host, port, dbname, user and password (or set them in your tool)",
        })
    }
    if (fonts.size > 0) {
        issues.push({
            level: "info", code: "cartocss_note", params: { kind: "fonts", fonts: [...fonts].join(", ") },
            message: `Mapnik needs these fonts installed: ${[...fonts].join(", ")}`,
        })
    }
    if (options.mapnik !== "3.0.22") {
        issues.push({
            level: "info", code: "cartocss_note", params: { kind: "mapnik_api", version: options.mapnik },
            message: `carto 1.2.0 cannot compile for Mapnik ${options.mapnik} (its newest reference is 3.0.22). Use a renderer that reads CartoCSS for Mapnik ${options.mapnik}`,
        })
    }

    const exportMeta = (style.metadata as Record<string, unknown> | undefined)?.[EXPORT_META_KEY]
    const header = comment(FillCodeText(t.carto_title, { name: style.name ?? "kazamap", version: options.mapnik }))
    const mml: Record<string, unknown> = {
        name: style.name ?? "kazamap",
        srs: MERCATOR[options.mapnik],
        ...(style.center && style.zoom !== undefined ? { center: [style.center[0], style.center[1], Math.round(style.zoom) + ZOOM_SHIFT] } : {}),
        Stylesheet: [CARTO_MSS_FILE],
        Layer: mmlLayers,
        // carto does not write unknown keys to the XML
        metadata: { ...(exportMeta ? { [EXPORT_META_KEY]: exportMeta } : {}), [LAYERS_META_KEY]: layerMeta },
    }
    return { output: { mss: `${header}\n\n${blocks.join("\n\n")}\n`, mml, mss_file: CARTO_MSS_FILE }, issues }
}

/** Warnings that are irrelevant when reading from the export source (tile URLs and protocols are not used in CartoCSS) */
const IRRELEVANT: ExportIssue["code"][] = ["unreachable_url", "protocol_kept", "protocol_dropped"]

/**
 * Layer or map -> CartoCSS (builds the export source without a basemap, then converts)
 */
export const BuildCartoCss = (target: ExportTarget, options: ExportOptions, carto: CartoOptions): ExportResult<CartoProject> => {
    const base = BuildMaplibreStyle(target, { ...options, basemap: null, platform: "web" })
    const layers = new Map((target.kind === "layer" ? [target.layer] : target.layers).map(l => [l.uid, l]))
    const converted = ToCartoCss(base.output, layers, carto)
    return { output: converted.output, issues: [...base.issues.filter(i => !IRRELEVANT.includes(i.code)), ...converted.issues] }
}
