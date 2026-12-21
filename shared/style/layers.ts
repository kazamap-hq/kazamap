// The kazamap style format: normalization, conversion to MapLibre format, and validation.
//
// - NormalizeLayer: accepts MapLibre format, kazamap format, or a mix, and returns kazamap format.
//   Old-form filters and functions use the official convertFilter / convertFunction. Keys are camelCase (spec names and the older kebab-case keys are read too; see names.ts).
//   Writing the same property in two or more ways is an error even if the values are the same.
//   enum values are aligned to the spec values (camelCase "topLeft" is read too).
// - ToMaplibreLayers: produces maplibre LayerSpecification[] (paint and layout are sorted by the spec's layout_* and paint_*).
// - ValidateLayers: converts, runs the official validateStyleMin, and returns errors with positions mapped back to kazamap keys (fonts are checked in fonts.ts).
//
// Key order follows the spec (layer-level keys -> visibility -> layout -> paint), so there is one normal form.
// Keys not in the spec are not errors. They stay in the kazamap format (so values come back when type is switched and switched back),
// and ToMaplibreLayers does not emit them but reports them with console.warn (enough to find out in developer tools why something "has no effect").
// Keys inside paint / layout are looked up regardless of the box (line-cap written in paint is put into layout).

import _ from "ansuko"
import { convertFilter, convertFunction, expression, isFunction, validateStyleMin } from "@maplibre/maplibre-gl-style-spec"
import type { FilterSpecification, SourceSpecification, StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import { ROOT_KEYS, FindStyleProperty, IsLayerType, KazaKeyOf, LayerTypeOf, NormalizeEnumValue, RootKeyOf, RootSpecNameOf, StyleProperties } from "./names"
import type { StyleProperty } from "./names"
import { FontIssues } from "./fonts"
import { StyleError } from "./types"
import type { KazaLayer, LayerSpecification, StyleIssue, StyleLayerType } from "./types"

type Raw = Record<string, unknown>

const VISIBILITY: Record<string, boolean> = { visible: true, none: false }

/** "visible" / "none" -> boolean. Booleans and expressions (global-state) are left as is. */
const toKazaVisibility = (v: unknown) => typeof v === "string" && v in VISIBILITY ? VISIBILITY[v] : v
const toSpecVisibility = (v: unknown) => v === true ? "visible" : v === false ? "none" : v

/** Turns an old-form function ({ stops: [...] }) into an expression (left as is if it cannot be converted; ValidateLayers reports it). enum values become spec values. */
const convertValue = (prop: StyleProperty, value: unknown) => {
    if (prop.transition) return value
    if (!isFunction(value)) return NormalizeEnumValue(prop, value)
    try {
        return convertFunction(value, prop.def)
    } catch {
        return value
    }
}

/** Turns an old-form filter (["==", "class", "road"]) into an expression */
const convertLegacyFilter = (filter: unknown) => {
    if (!Array.isArray(filter) || expression.isExpressionFilter(filter)) return filter
    try {
        return convertFilter(filter as FilterSpecification)
    } catch {
        return filter
    }
}

/** Turns one layer into kazamap format. Problems are added to issues (undefined if type cannot be decided). */
const normalize = (input: unknown, index: number, issues: StyleIssue[]): Raw | undefined => {
    const issue = (code: StyleIssue["code"], path: StyleIssue["path"], message: string) => issues.push({ layer: index, path, code, message })
    if (!_.isPlainObject(input)) {
        issue("invalid", [], "layer must be an object")
        return undefined
    }
    const raw = input as Raw
    // type is read in camelCase ("fillExtrusion") too. Only one key may carry type ("type" is the same in the spec and kazamap)
    const type = LayerTypeOf(raw.type)
    if (type === undefined) {
        issue("missing_type", ["type"], "missing required property \"type\"")
        return undefined
    }
    if (!IsLayerType(type)) {
        issue("unknown_type", ["type"], `unknown layer type ${JSON.stringify(type)}`)
        return undefined
    }

    const values = new Map<string, unknown>()
    /** kazamap key -> how it was written in the input (for duplicate messages) */
    const written = new Map<string, string>()
    const put = (key: string, value: unknown, from: string) => {
        if (written.has(key)) {
            issue("duplicate", [key], `"${written.get(key)}" and "${from}" are the same property`)
            return
        }
        written.set(key, from)
        values.set(key, value)
    }
    const putProperty = (name: string, value: unknown, from: string) => {
        if (name === "visibility") return put("visibility", toKazaVisibility(value), from)
        const prop = FindStyleProperty(type, name)
        if (prop) put(prop.key, convertValue(prop, value), from)
        else put(name, value, from)
    }

    for (const [k, v] of Object.entries(raw)) {
        if (v === undefined) continue
        if (k === "paint" || k === "layout") {
            if (!_.isPlainObject(v)) {
                issue("invalid", [k], `${k} must be an object`)
                continue
            }
            for (const [pk, pv] of Object.entries(v as Raw)) {
                if (pv !== undefined) putProperty(pk, pv, `${k}.${pk}`)
            }
        } else if (k === "filter") {
            put(k, convertLegacyFilter(v), k)
        } else if (k === "type") {
            put(k, type, k)
        } else if (RootKeyOf(k)) {
            put(RootKeyOf(k)!, v, k)
        } else {
            putProperty(k, v, k)
        }
    }

    // Aligned to spec order. Keys not in the spec go last, in input order
    const known = [...ROOT_KEYS, "visibility", ...StyleProperties(type).map(p => p.key)]
    const out: Raw = {}
    for (const k of known) if (values.has(k)) out[k] = values.get(k)
    for (const [k, v] of values) if (!known.includes(k)) out[k] = v
    return out
}

/**
 * Accepts MapLibre format, kazamap format, or a mix, and returns kazamap format.
 * StyleError if type is missing or not in the spec, or the same property is written in two or more ways.
 */
export const NormalizeLayer = (input: unknown, index = 0): KazaLayer => {
    const issues: StyleIssue[] = []
    const layer = normalize(input, index, issues)
    if (!layer || issues.length > 0) throw new StyleError(issues)
    return layer as KazaLayer
}

export interface ToMaplibreOptions {
    /** id put in source (not put in background) */
    sourceId: string
    /** source-layer (layer_id for tile-server layers; omit for a geojson source). If omitted, what the layer has is used. */
    sourceLayer?: string
}

/** Normalized layer -> maplibre LayerSpecification. Keys not in the spec are not emitted and are added to ignored. */
const emit = (layer: Raw, options: ToMaplibreOptions, ignored: string[] = []): LayerSpecification => {
    const type = layer.type as StyleLayerType
    const out: Raw = {}
    const layout: Raw = {}
    const paint: Raw = {}
    for (const k of ROOT_KEYS) {
        const spec = RootSpecNameOf(k)!
        if (k === "source" || k === "sourceLayer") {
            if (type === "background") continue
            const value = k === "source" ? options.sourceId : options.sourceLayer ?? layer[k]
            if (value !== undefined) out[spec] = value
        } else if (layer[k] !== undefined) {
            out[spec] = layer[k]
        }
    }
    const props = StyleProperties(type)
    for (const p of props) {
        if (layer[p.key] !== undefined) (p.box === "layout" ? layout : paint)[p.spec] = layer[p.key]
    }
    // visibility goes last (the spec's layout_* is nearly last too; only fill-extrusion moved to the front in style-spec 27, but the normal form puts it last)
    if (layer.visibility !== undefined) layout.visibility = toSpecVisibility(layer.visibility)
    if (!_.isEmpty(layout)) out.layout = layout
    if (!_.isEmpty(paint)) out.paint = paint
    const known = [...ROOT_KEYS, "visibility", ...props.map(p => p.key)]
    for (const k of Object.keys(layer)) if (!known.includes(k)) ignored.push(k)
    return out as unknown as LayerSpecification
}

/**
 * Layers in kazamap format (MapLibre format or a mix is fine) -> maplibre LayerSpecification[].
 * source / source-layer come from options (the sublayers of a saved layer draw that layer's tiles). StyleError if normalization fails.
 */
export const ToMaplibreLayers = (layers: readonly unknown[], options: ToMaplibreOptions): LayerSpecification[] => {
    const issues: StyleIssue[] = []
    const normalized = layers.map((l, i) => normalize(l, i, issues))
    if (issues.length > 0) throw new StyleError(issues)
    return normalized.map((l, i) => {
        const ignored: string[] = []
        const out = emit(l!, options, ignored)
        if (ignored.length > 0) console.warn(`[style] layers[${i}] (id: ${String(l!.id)}, type: ${String(l!.type)}): ignored properties not in the spec:`, ignored)
        return out
    })
}

// ------------------------------------------------------------------ Validation

/** Temporary source for validation (validateStyleMin also checks the combination of a layer's type and its source's type) */
const VALIDATION_SOURCES: Record<string, SourceSpecification> = {
    "kazamap:vector": { type: "vector", tiles: ["http://localhost/{z}/{x}/{y}.pbf"] },
    "kazamap:raster": { type: "raster", tiles: ["http://localhost/{z}/{x}/{y}.png"] },
    "kazamap:dem": { type: "raster-dem", tiles: ["http://localhost/{z}/{x}/{y}.png"] },
}
const validationSourceOf = (type: StyleLayerType): ToMaplibreOptions =>
    type === "raster" ? { sourceId: "kazamap:raster" }
        : ["hillshade", "color-relief"].includes(type) ? { sourceId: "kazamap:dem" }
            // kazamap layers use tile-server vector tiles (things that need a geojson source, like line-gradient, become errors)
            : { sourceId: "kazamap:vector", sourceLayer: "kazamap" }

/** "layers[0].paint.line-width[3]: ..." -> layer position, position in kazamap keys, and message */
const SPEC_ERROR = /^layers\[(\d+)\]((?:\.[^.[\]:\s]+|\[\d+\])*): ([\s\S]*)$/

const issueFromSpec = (message: string, types: StyleLayerType[], indexes: number[]): StyleIssue => {
    const m = SPEC_ERROR.exec(message)
    if (!m) return { layer: -1, path: [], code: "spec", message }
    const at = Number(m[1])
    const segments = [...m[2].matchAll(/\.([^.[\]]+)|\[(\d+)\]/g)].map(s => s[1] ?? Number(s[2]))
    let path: (string | number)[] = segments
    if (["paint", "layout"].includes(segments[0] as string) && typeof segments[1] === "string") {
        path = [KazaKeyOf(types[at], segments[1]) ?? segments[1], ...segments.slice(2)]
    } else if (typeof segments[0] === "string" && RootKeyOf(segments[0])) {
        path = [RootKeyOf(segments[0])!, ...segments.slice(1)]
    }
    return { layer: indexes[at] ?? -1, path, code: "spec", message: m[3] }
}

export interface ValidateOptions {
    /** Served fonts (font stack names; GET /system/map fonts). If passed, text-font is checked (fonts.ts). */
    fonts?: readonly string[]
}

/**
 * Validates layers in kazamap format (MapLibre format or a mix is fine). An empty array if there are no problems.
 * Returns normalization problems (duplicates, type), validateStyleMin errors (positions mapped back to kazamap keys), and fonts (when options.fonts is passed).
 * Keys not in the spec are not problems (ToMaplibreLayers drops them with console.warn).
 */
export const ValidateLayers = (layers: readonly unknown[], options: ValidateOptions = {}): StyleIssue[] => {
    const issues: StyleIssue[] = []
    const emitted: LayerSpecification[] = []
    const types: StyleLayerType[] = []
    const indexes: number[] = []
    layers.forEach((input, i) => {
        const layer = normalize(input, i, issues)
        if (!layer) return
        const type = layer.type as StyleLayerType
        if (type === "symbol" && options.fonts) { issues.push(...FontIssues(layer.textFont, i, options.fonts)) }
        emitted.push(emit(layer, validationSourceOf(type)))
        types.push(type)
        indexes.push(i)
    })
    const style: StyleSpecification = { version: 8, sources: VALIDATION_SOURCES, layers: emitted }
    for (const e of validateStyleMin(style)) issues.push(issueFromSpec(e.message, types, indexes))
    return _.sortBy(issues, i => i.layer)
}
