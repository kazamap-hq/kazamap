// mapbox-json: export source (a MapLibre style) -> a Mapbox style plus warnings.
// The mapping table is mapbox_table.ts (hand-written). What Mapbox lacks is dropped with a warning; differently written things are converted (info if the meaning is the same, warning if only close).
// pmtiles:// and cog:// cannot be read by Mapbox, so they are dropped when the export source is built (platform: "mapbox").
// The access token is not written to the output (the user adds it)
import { type LayerSpecification, type SourceSpecification, type StyleSpecification, isExpression, latest, normalizePropertyExpression } from "@maplibre/maplibre-gl-style-spec"
import _ from "ansuko"
import { BuildMaplibreStyle, LAYER_META_KEY } from "./maplibre"
import { MAPBOX_TABLE, type MapboxRule } from "./mapbox_table"
import type { ExportIssue, ExportOptions, ExportResult, ExportTarget } from "./types"

/** A Mapbox style (projection, sprite and so on differ from MapLibre's types, so the shape is held loosely) */
export interface MapboxStyle {
    version: 8
    sources: Record<string, unknown>
    layers: Record<string, unknown>[]
    [key: string]: unknown
}

const OPERATORS: ReadonlySet<string> = new Set(MAPBOX_TABLE.operators)

/**
 * Collects the operators in an expression. Value positions are not looked at (inside literal, non-expression arrays such as font lists, match labels, stops of legacy functions),
 * so a label such as "join" is not taken for an operator
 */
const operatorsOf = (value: unknown, out = new Set<string>()): Set<string> => {
    if (Array.isArray(value)) {
        if (!isExpression(value) || value[0] === "literal") { return out }
        const op = value[0] as string
        out.add(op)
        // match labels are every other element from index 2 (up to before the last default)
        value.forEach((v, i) => op === "match" && i >= 2 && i % 2 === 0 && i < value.length - 1 ? undefined : operatorsOf(v, out))
    } else if (value !== null && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) {
            if (k !== "stops") { operatorsOf(v, out) }
        }
    }
    return out
}

const unsupportedOperators = (value: unknown): string[] => [...operatorsOf(value)].filter(op => OPERATORS.has(op))
/** Whether an expression reads feature values or geometry (the spec's check: source and composite read features; legacy functions are detected the same way) */
const readsFeature = (value: unknown, type: string, section: Section, key: string): boolean => {
    const spec = (latest as unknown as Record<string, Record<string, unknown> | undefined>)[`${section}_${type}`]?.[key]
    try {
        return ["source", "composite"].includes(normalizePropertyExpression(value as never, `${section}.${key}`, spec as never).kind)
    } catch {
        // An unreadable expression would not pass in Mapbox either, so treat it as dropped
        return true
    }
}
const isLiteral = (value: unknown): boolean => !isExpression(value)

/** Replaces strings in an expression (also inside literal, since only value names are being fixed) */
const replaceString = (value: unknown, from: string, to: string): unknown =>
    value === from ? to : Array.isArray(value) ? value.map(v => replaceString(v, from, to)) : value

/** Position of a layer (the uid and sublayer in metadata for a kazamap layer) */
const where = (layer: LayerSpecification): Pick<ExportIssue, "layer_uid" | "sublayer" | "layer_id"> => {
    const meta = (layer.metadata as Record<string, { uid?: string, sublayer?: number }> | undefined)?.[LAYER_META_KEY]
    return { layer_id: layer.id, ...(meta ? { layer_uid: meta.uid, sublayer: meta.sublayer } : {}) }
}

type Section = "paint" | "layout"

/** How to convert one property (value: the converted value, undefined to drop; extra: what goes into other keys) */
interface Converted {
    value?: unknown
    extra?: Record<string, unknown>
    level?: "info" | "warning"
    note: string
}

const OVERLAP: Record<string, boolean> = { always: true, never: false }

/** How to convert properties marked convert (keys are the same as properties in mapbox_table.ts) */
const PROPERTY_CONVERTERS: Record<string, (value: unknown, section: Record<string, unknown>) => Converted> = {
    // *-overlap -> *-allow-overlap (*-allow-overlap is not used when *-overlap is present; cooperative has no close equivalent)
    "symbol.icon-overlap": (v) => overlap("icon", v),
    "symbol.text-overlap": (v) => overlap("text", v),
    // padding type ([top, right, bottom, left] etc.) -> number. If the 4 sides differ, the largest
    "symbol.icon-padding": (v) => {
        if (typeof v === "number") { return { value: v, note: "" } }
        if (!isLiteral(v) || !Array.isArray(v) || !v.every(n => typeof n === "number")) {
            return { note: "padding expressions cannot be written for Mapbox (number only, no feature values). Dropped" }
        }
        const max = Math.max(...v as number[])
        return new Set(v).size <= 1
            ? { value: max, level: "info", note: `[${v.join(", ")}] → ${max}` }
            : { value: max, level: "warning", note: `Mapbox takes one padding for all sides. [${v.join(", ")}] → ${max}` }
    },
    "symbol.text-rotation-alignment": (v) => {
        if (v === "viewport-glyph") { return { value: "viewport", level: "warning", note: "viewport-glyph is not in Mapbox. Replaced with viewport" } }
        // Also viewport-glyph inside an expression (such as a zoom step)
        const replaced = replaceString(v, "viewport-glyph", "viewport")
        return _.isEqual(replaced, v)
            ? { value: v, level: "info", note: "" }
            : { value: replaced, level: "warning", note: "viewport-glyph in the expression is not in Mapbox. Replaced with viewport" }
    },
    // raster resampling is an alias of raster-resampling (raster-resampling wins if both are written)
    "raster.resampling": (v, section) => section["raster-resampling"] !== undefined
        ? { note: "raster-resampling is also set. Dropped resampling", level: "info" }
        : { extra: { "raster-resampling": v }, level: "info", note: "resampling → raster-resampling" },
    // For multidirectional arrays, only the first (the first light source)
    "hillshade.hillshade-illumination-direction": (v) => firstOfArray(v),
    "hillshade.hillshade-shadow-color": (v) => firstOfArray(v),
    "hillshade.hillshade-highlight-color": (v) => firstOfArray(v),
}

const overlap = (kind: "icon" | "text", v: unknown): Converted => {
    const key = `${kind}-allow-overlap`
    if (typeof v === "string" && v in OVERLAP) { return { extra: { [key]: OVERLAP[v] }, level: "info", note: `${v} → ${key}: ${OVERLAP[v]}` } }
    if (v === "cooperative") { return { extra: { [key]: false }, level: "warning", note: `cooperative is not in Mapbox. ${key}: false` } }
    return { note: `${kind}-overlap expressions cannot be written as ${key}. Dropped (${key} is used as is)` }
}

const firstOfArray = (v: unknown): Converted => {
    if (!Array.isArray(v) || !isLiteral(v)) { return { value: v, level: "info", note: "" } }
    return v.length <= 1
        ? { value: v[0], level: "info", note: "one light source: the array was unwrapped" }
        : { value: v[0], level: "warning", note: `Mapbox has one light source. Only the first of ${v.length} was kept` }
}

/** Converts a layer's paint / layout (what was dropped or converted goes to issues) */
const convertSection = (layer: LayerSpecification, section: Section, issues: ExportIssue[]): Record<string, unknown> | undefined => {
    const values = (layer as Record<string, unknown>)[section] as Record<string, unknown> | undefined
    if (!values) { return undefined }
    const out: Record<string, unknown> = {}
    const extras: Record<string, unknown> = {}
    const push = (code: ExportIssue["code"], level: ExportIssue["level"], key: string, message: string) => issues.push({
        level, code, ...where(layer), path: [section, key], params: { property: key },
        message: `layer "${layer.id}" ${section}.${key}: ${message}`,
    })
    for (const [key, value] of Object.entries(values)) {
        const ops = unsupportedOperators(value)
        if (ops.length > 0) {
            push("mapbox_dropped", "warning", key, `uses ${ops.join(", ")}, which Mapbox does not have. Dropped`)
            continue
        }
        const rule: MapboxRule | undefined = (MAPBOX_TABLE.properties as Record<string, MapboxRule>)[`${layer.type}.${key}`]
        if (rule === "drop") {
            push("mapbox_dropped", "warning", key, "not in Mapbox. Dropped")
            continue
        }
        if (rule === "constant" && readsFeature(value, layer.type, section, key)) {
            push("mapbox_dropped", "warning", key, "Mapbox does not take feature values here. Dropped")
            continue
        }
        if (rule === "convert") {
            const c = PROPERTY_CONVERTERS[`${layer.type}.${key}`](value, values)
            if (c.value !== undefined) { out[key] = c.value }
            Object.assign(extras, c.extra)
            // Nothing to report if the value stayed the same (nothing was converted)
            if (c.note) {
                const code = c.level === "info" ? "mapbox_converted" : c.value === undefined && !c.extra ? "mapbox_dropped" : "mapbox_approximated"
                push(code, c.level === "info" ? "info" : "warning", key, c.note)
            }
            continue
        }
        out[key] = value
    }
    // *-overlap overrides *-allow-overlap (MapLibre), so extras win
    return { ...out, ...extras }
}

/** Converts a layer (null drops it) */
const convertLayer = (layer: LayerSpecification, droppedSources: ReadonlySet<string>, issues: ExportIssue[]): Record<string, unknown> | null => {
    if ((MAPBOX_TABLE.layerTypes as readonly string[]).includes(layer.type)) {
        issues.push({
            level: "warning", code: "mapbox_dropped", ...where(layer), params: { type: layer.type },
            message: `layer "${layer.id}": the ${layer.type} layer type is not in Mapbox. Dropped`,
        })
        return null
    }
    if ("source" in layer && droppedSources.has(layer.source)) { return null }
    if ("filter" in layer && layer.filter !== undefined) {
        const ops = unsupportedOperators(layer.filter)
        if (ops.length > 0) {
            // Drop only the filter (features that were not filtered are drawn too)
            issues.push({
                level: "warning", code: "mapbox_dropped", ...where(layer), path: ["filter"], params: { operators: ops.join(", ") },
                message: `layer "${layer.id}": the filter uses ${ops.join(", ")}, which Mapbox does not have. The filter was dropped (all features are drawn)`,
            })
            const { filter: _filter, ...rest } = layer
            layer = rest as LayerSpecification
        }
    }
    const paint = convertSection(layer, "paint", issues)
    const layout = convertSection(layer, "layout", issues)
    return {
        ...layer,
        ...(paint ? { paint } : {}),
        ...(layout ? { layout } : {}),
    }
}

/** Converts a source (null drops it) */
const convertSource = (id: string, source: SourceSpecification, issues: ExportIssue[]): Record<string, unknown> | null => {
    const s = { ...source } as Record<string, unknown>
    const drop = (message: string) => {
        issues.push({ level: "warning", code: "mapbox_dropped", source_id: id, params: { source: id }, message: `source "${id}": ${message}. The source and its layers were dropped` })
        return null
    }
    if (source.type === "vector" && s.encoding !== undefined) {
        if (s.encoding !== "mvt") { return drop(`${String(s.encoding)} encoding is not in Mapbox`) }
        delete s.encoding
    }
    if (source.type === "raster-dem" && s.encoding === "custom") { return drop("custom encoding is not in Mapbox") }
    for (const [key, rule] of Object.entries(MAPBOX_TABLE.sources)) {
        const [type, name] = key.split(".")
        if (rule === "drop" && source.type === type && s[name] !== undefined) {
            delete s[name]
            issues.push({ level: "warning", code: "mapbox_dropped", source_id: id, params: { source: id, property: name }, message: `source "${id}": ${name} is not in Mapbox. Dropped` })
        }
    }
    return s
}

/** Converts the top level of a style */
const convertRoot = (style: StyleSpecification, issues: ExportIssue[]): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...style }
    for (const [key, rule] of Object.entries(MAPBOX_TABLE.root)) {
        const value = out[key]
        if (value === undefined) { continue }
        if (rule === "drop") {
            delete out[key]
            issues.push({ level: "warning", code: "mapbox_dropped", path: [key], params: { property: key }, message: `${key} is not in Mapbox. Dropped` })
        }
    }
    // sprite: an array becomes one (the one with id default if present; images of other sprites ("<id>:<name>") can no longer be read)
    if (Array.isArray(out.sprite)) {
        const sprites = out.sprite as { id: string, url: string }[]
        const chosen = sprites.find(s => s.id === "default") ?? sprites[0]
        if (!chosen) {
            delete out.sprite
        } else {
            out.sprite = chosen.url
            const others = sprites.filter(s => s !== chosen).map(s => s.id)
            issues.push(others.length === 0 && chosen.id === "default"
                ? { level: "info", code: "mapbox_converted", path: ["sprite"], message: "sprite: the array of one sprite was written as a URL" }
                : {
                    level: "warning", code: "mapbox_approximated", path: ["sprite"], params: { sprite: chosen.id, dropped: others.join(", ") },
                    message: `sprite: Mapbox takes one sprite. Kept "${chosen.id}"${others.length ? `, dropped ${others.join(", ")}` : ""}; images named "<id>:<name>" will not be found`,
                })
        }
    }
    // sky -> fog (approximation): fog-color (or horizon-color if absent) -> color, sky-color -> high-color. Other mixes are not supported, so they are dropped
    if (out.sky !== undefined) {
        const sky = out.sky as Record<string, unknown>
        delete out.sky
        const usable = (key: string) => sky[key] !== undefined && unsupportedOperators(sky[key]).length === 0
        const colorKey = usable("fog-color") ? "fog-color" : usable("horizon-color") ? "horizon-color" : null
        const fog: Record<string, unknown> = {
            ...(colorKey ? { color: sky[colorKey] } : {}),
            ...(usable("sky-color") ? { "high-color": sky["sky-color"] } : {}),
        }
        const mapped = [...(colorKey ? [`${colorKey} → color`] : []), ...(fog["high-color"] !== undefined ? ["sky-color → high-color"] : [])]
        const dropped = Object.keys(sky).filter(k => k !== colorKey && !(k === "sky-color" && fog["high-color"] !== undefined))
        if (mapped.length > 0 && out.fog === undefined) { out.fog = fog }
        issues.push(mapped.length > 0
            ? {
                level: "warning", code: "mapbox_approximated", path: ["sky"], params: { mapped: mapped.join(", "), dropped: dropped.join(", ") },
                message: `sky is not in Mapbox. Written as fog (${mapped.join(", ")})${dropped.length ? `; dropped ${dropped.join(", ")}` : ""}`,
            }
            : { level: "warning", code: "mapbox_dropped", path: ["sky"], params: { property: "sky" }, message: "sky is not in Mapbox and has no colors to write as fog. Dropped" })
    }
    // projection: { type: "mercator" | "globe" } -> { name }. Expressions and other projections are dropped
    if (out.projection !== undefined) {
        const type = (out.projection as { type?: unknown }).type
        if (type === "mercator" || type === "globe") {
            out.projection = { name: type }
            issues.push({ level: "info", code: "mapbox_converted", path: ["projection"], message: `projection: { type: "${type}" } → { name: "${type}" }` })
        } else {
            delete out.projection
            issues.push({
                level: "warning", code: "mapbox_dropped", path: ["projection"], params: { projection: JSON.stringify(type) },
                message: `projection ${JSON.stringify(type)} cannot be written for Mapbox (mercator or globe only). Dropped`,
            })
        }
    }
    return out
}

/**
 * Export source (a MapLibre style) -> a Mapbox style. Sources with pmtiles:// / cog:// are dropped beforehand (BuildMapboxStyle)
 */
export const ToMapboxStyle = (style: StyleSpecification): ExportResult<MapboxStyle> => {
    const issues: ExportIssue[] = []
    const root = convertRoot(style, issues)
    const sources: Record<string, unknown> = {}
    const dropped = new Set<string>()
    for (const [id, source] of Object.entries(style.sources)) {
        const s = convertSource(id, source, issues)
        if (s) { sources[id] = s } else { dropped.add(id) }
    }
    const layers = style.layers.flatMap(l => {
        const c = convertLayer(l, dropped, issues)
        return c ? [c] : []
    })
    return { output: { ...root, version: 8, sources, layers }, issues }
}

/** Layer or map -> a Mapbox style plus warnings (builds the export source with platform: "mapbox", then converts) */
export const BuildMapboxStyle = (target: ExportTarget, options: Omit<ExportOptions, "platform">): ExportResult<MapboxStyle> => {
    const base = BuildMaplibreStyle(target, { ...options, platform: "mapbox" })
    const converted = ToMapboxStyle(base.output)
    return { output: converted.output, issues: [...base.issues, ...converted.issues] }
}
