import { FindStyleProperty, LAYER_TYPES, isExpression, RootSpecNameOf, StyleProperties, type StyleIssue, type StyleLayerType, type StyleProperty, latest } from "kazamap-shared/style"
import { readStorage, writeStorage } from "../pane_layout"

// Chooses the input component of a property from the spec (no per-property form is written by hand).
// Only a short list that puts commonly used ones first (FEATURED) and the layer types that can be added (ADDABLE_TYPES) are held by hand (UI convenience).

/** Default width of the drawer (px). It can be changed by dragging the left edge and is remembered in localStorage (double click returns it to the default). */
export const STYLE_EDITOR_WIDTH = 360
export const STYLE_EDITOR_MIN_WIDTH = 280
export const STYLE_EDITOR_MAX_WIDTH = 800
const STYLE_EDITOR_WIDTH_KEY = "kazamap:main:style_editor_width"

/** Remembered drawer width (the default if none or broken). */
export const readStyleEditorWidth = () => {
    const v = Number(readStorage(STYLE_EDITOR_WIDTH_KEY))
    return Number.isFinite(v) && v > 0 ? Math.min(Math.max(Math.round(v), STYLE_EDITOR_MIN_WIDTH), STYLE_EDITOR_MAX_WIDTH) : STYLE_EDITOR_WIDTH
}
export const writeStyleEditorWidth = (width: number) => writeStorage(STYLE_EDITOR_WIDTH_KEY, String(width))

/**
 * Spec type -> input component
 * - color: a picker with alpha; number: an input (plus a slider if the spec has a range); enum: choices; boolean: a switch
 * - string: an input (formatted and resolvedImage can be written as strings too); numbers: a list of numbers (line-dasharray, translate, etc.)
 * - json: everything else (padding, colorArray, variableAnchorOffsetCollection, string lists, transition, etc.). A small JSON field
 */
export type InputKind = "color" | "number" | "enum" | "boolean" | "string" | "numbers" | "json"

export const inputKindOf = (def: { type?: string, value?: string } | undefined): InputKind => {
    switch (def?.type) {
        case "color":
        case "number":
        case "enum":
        case "boolean":
            return def.type
        case "string":
        case "formatted":
        case "resolvedImage":
            return "string"
        case "array":
            return def.value === "number" ? "numbers" : "json"
        default:
            return "json"
    }
}

/** Spec description (shown on hover; English as in the spec). */
export const docOf = (def: { doc?: string } | undefined) => def?.doc ?? ""

/** Commonly used ones first (kazamap-format keys; those not in the spec are dropped on load). */
const FEATURED_KEYS: Partial<Record<StyleLayerType, string[]>> = {
    fill: ["color", "opacity", "outlineColor"],
    line: ["color", "width", "opacity", "dasharray"],
    circle: ["color", "radius", "opacity", "strokeColor", "strokeWidth"],
    "fill-extrusion": ["color", "height", "base", "opacity"],
    heatmap: ["radius", "weight", "intensity", "opacity"],
    symbol: ["textField", "textFont", "textSize", "textColor", "textHaloColor", "textHaloWidth"],
    background: ["color", "opacity"],
    raster: ["opacity"],
    hillshade: ["exaggeration", "shadowColor", "highlightColor"],
}

/** Properties shown for editing (`<name>-transition` is edited in the JSON tab). */
const editable = (type: StyleLayerType) => StyleProperties(type).filter(p => !p.transition)

/**
 * Property order: main (commonly used ones plus ones that have a value; commonly used first, others in spec order) and others (the rest, in spec order).
 */
export const propertyGroups = (type: StyleLayerType, layer: Record<string, unknown>): { main: StyleProperty[], others: StyleProperty[] } => {
    const featured = (FEATURED_KEYS[type] ?? []).map(k => FindStyleProperty(type, k)).filter((p): p is StyleProperty => !!p && !p.transition)
    const featuredKeys = featured.map(p => p.key)
    const rest = editable(type).filter(p => !featuredKeys.includes(p.key))
    return {
        main: [...featured, ...rest.filter(p => layer[p.key] !== undefined)],
        others: rest.filter(p => layer[p.key] === undefined),
    }
}

/** Upper limit of zoom (the maximum of maxzoom in the spec; the scale of the zoom mode). */
export const ZOOM_MAX: number = latest.layer.maxzoom.maximum

/** Range to display (minZoom / maxZoom / filter directly under the layer; kazamap-format keys; defined by the names in the spec of latest.layer). */
export const RANGE_KEYS = ["minZoom", "maxZoom", "filter"] as const
export type RangeKey = (typeof RANGE_KEYS)[number]
export const rangeSpecName = (key: RangeKey): string => RootSpecNameOf(key)!
export const rangeDef = (key: RangeKey) => (latest.layer as Record<string, { type?: string, minimum?: number, maximum?: number, doc?: string }>)[rangeSpecName(key)]

/**
 * Layer types that can be added with "+ Other": those the tile-server vector tiles can draw (raster, hillshade and color-relief need a raster source).
 * background is not offered because it paints the whole map. symbol adds the same thing as "+ Label" (no icon sprite is distributed).
 */
const NOT_ADDABLE: StyleLayerType[] = ["raster", "hillshade", "color-relief", "background"]
export const ADDABLE_TYPES = LAYER_TYPES.filter(t => !NOT_ADDABLE.includes(t))

/** Problems of sublayer index that are for key (without key, those tied to no property). */
export const issuesAt = (issues: readonly StyleIssue[], index: number, key?: string) =>
    issues.filter(i => i.layer === index && (key === undefined ? true : i.path[0] === key))

// ------------------------------------------------------------------ Labels (whether to show with the components of label_inputs.tsx)

/** Column reference of text-field (["get", column]; ["to-string", ["get", column]] is read too). */
export const columnOf = (value: unknown): string | null => {
    const get = Array.isArray(value) && value[0] === "to-string" ? value[1] : value
    return Array.isArray(get) && get[0] === "get" && get.length === 2 && typeof get[1] === "string" ? get[1] : null
}

/** Fixed font (["Noto Sans Regular"]). Expressions and lists of two or more are not handled by the components. */
export const fontOf = (value: unknown): string | null =>
    Array.isArray(value) && value.length === 1 && typeof value[0] === "string" && !isExpression(value) ? value[0] : null

/** Whether to show this row with the label components (decided by the official spec name and the value). */
export const labelInputOf = (spec: string, value: unknown): "text-field" | "text-font" | null => {
    if (spec === "text-field" && (value === undefined || typeof value === "string" || columnOf(value) !== null)) { return "text-field" }
    if (spec === "text-font" && (value === undefined || fontOf(value) !== null)) { return "text-font" }
    return null
}
