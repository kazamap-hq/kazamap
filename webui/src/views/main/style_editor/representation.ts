import { FindStyleProperty, type KazaLayer, NormalizeLayer, RampColor, RepresentativeColor, type StyleLayerType } from "kazamap-shared/style"
import type { Draft } from "immer"
import { type GeomKind, initialStyle } from "../layer/default_layers"
import { modeOf, parseData } from "./expressions"
import { type ClassifyMeta, type SubLayer, classifyOf, withClassify } from "./state"

// Representation: reads from the sublayer list whether the style is single color, steps, categories or heatmap, and switches between them.
// Neither the kazamap format nor metadata is extended. It reads only the color of the main sublayer (same id and type as the initial style) and the note of the split (kazamap:classify).
// Sublayers added (labels, + Other) are not looked at and are kept. Ones whose id was changed, whose colors differ, or that use expressions are "custom" (null).

export type Representation = "single" | "breaks" | "categories" | "heatmap"
export const REPRESENTATIONS: Representation[] = ["single", "breaks", "categories", "heatmap"]
/** Kinds that can show a heatmap (those that include points). */
export const HEATMAP_KINDS: GeomKind[] = ["point", "any"]

/** The polygon fill of a data-driven style is made darker than the single-color initial style (0.25) so that color differences are visible. Changed only while it is still the initial value. */
const SINGLE_FILL_OPACITY = 0.25
const CLASSIFIED_FILL_OPACITY = 0.7

/** Position of the main sublayer (same id and type as the initial style; for the polygon fill, a fill-extrusion with the same id made by extruding by height is also read as main). */
export const mainIndexes = (layers: readonly SubLayer[], kind: GeomKind): number[] => {
    const initial = initialStyle(kind, "#000000")
    const shape = [...initial.map(l => `${l.type}:${l.id}`), ...initial.filter(l => l.type === "fill").map(l => `${EXTRUSION}:${l.id}`)]
    return layers.flatMap((l, i) => shape.includes(`${l.type}:${l.id}`) ? [i] : [])
}

/** Current representation (null if none fits = custom). */
export const representationOf = (layers: readonly SubLayer[], kind: GeomKind): Representation | null => {
    if (layers.length > 0 && layers.every(l => l.type === "heatmap" || l.type === "symbol") && layers.some(l => l.type === "heatmap")) { return "heatmap" }
    const mains = mainIndexes(layers, kind).map(i => layers[i])
    if (mains.length === 0) { return null }
    const colors = mains.map(l => l.color)
    // Single color only when the colors are uniform (a shape where only the outline was changed in detail would be overwritten by changing the polygon color, so it is custom)
    if (colors.every(c => modeOf(c) === "fixed" && typeof c === "string")) { return new Set(colors).size === 1 ? "single" : null }
    const ramps = colors.map(parseData)
    const first = ramps[0]
    if (!first || !ramps.every(r => r && r.column === first.column && (r.shape === "match") === (first.shape === "match"))) { return null }
    return first.shape === "match" ? "categories" : "breaks"
}

// Height: an axis separate from the representation (single color, steps, categories). Replaces the main polygon sublayer (fill) with a fill-extrusion of the same id
// extruded by the height column (the color expression and the remembered split stay as they are). The outline is not removed but set to visibility: false, and shown again when returning to flat.
// Neither the kazamap format nor metadata is extended (like the representation, it is read from the sublayer list and the shape of expressions).

const EXTRUSION = "fill-extrusion"
/** Kinds that can be extruded by height (those that include polygons). */
export const HEIGHT_KINDS: GeomKind[] = ["polygon", "any"]
/** Default height (m) of features without a height column value (NULL, or below 0 such as -9999 in PLATEAU). */
export const DEFAULT_FALLBACK_HEIGHT = 3
/** Opacity when extruded (changed only while the polygon fill still has its initial value; a pale fill does not look three-dimensional). */
const EXTRUDED_OPACITY = 0.9

/**
 * Height expression: the column value (numeric columns are strings in tiles, hence to-number). NULL and below 0 give the default height.
 * to-number turns NULL into 0, so values are first moved to -1 with coalesce and then compared.
 */
export const heightExpression = (column: string, fallback: number): unknown =>
    ["case", ["<", ["to-number", ["coalesce", ["get", column], -1]], 0], fallback, ["to-number", ["get", column]]]

/** Reads the column and default height from a height expression (only the form of heightExpression; other expressions and fixed values give null). */
export const parseHeight = (v: unknown): { column: string, fallback: number } | null => {
    const s = (x: unknown) => JSON.stringify(x)
    if (!Array.isArray(v) || v.length !== 4 || v[0] !== "case" || typeof v[2] !== "number") { return null }
    const get = Array.isArray(v[3]) && v[3][0] === "to-number" && Array.isArray(v[3][1]) && v[3][1][0] === "get" ? v[3][1] : null
    const column = get && typeof get[1] === "string" && get.length === 2 ? get[1] : null
    if (column === null || s(v) !== s(heightExpression(column, v[2]))) { return null }
    return { column, fallback: v[2] }
}

/** Position of the main polygon sublayer (fill, or the extruded fill-extrusion). */
const mainFillIndexes = (layers: readonly SubLayer[], kind: GeomKind) => mainIndexes(layers, kind).filter(i => ["fill", EXTRUSION].includes(layers[i].type))
/** Position of the outline (the line of the main sublayers that belongs to the polygon's outline pair). */
const outlineIndexes = (layers: readonly SubLayer[], kind: GeomKind) => mainIndexes(layers, kind).filter(i => layers[i].id === "outline")

/** Current height (null if not extruded. For a fill-extrusion with a different expression form, column is null = a shape made in detail). */
export const heightOf = (layers: readonly SubLayer[], kind: GeomKind): { column: string | null, fallback: number } | null => {
    const extruded = mainFillIndexes(layers, kind).map(i => layers[i]).find(l => l.type === EXTRUSION)
    if (!extruded) { return null }
    const parsed = parseHeight(extruded.height)
    return parsed ?? { column: null, fallback: DEFAULT_FALLBACK_HEIGHT }
}

/** Properties that only fill has and that exist on the layer (they are dropped on extrusion; when returning to flat they are restored from the list before extrusion). */
export const fillOnlyKeys = (layer: Record<string, unknown> | undefined): string[] =>
    layer?.type === "fill" ? Object.keys(layer).filter(key => FindStyleProperty("fill", key) && !FindStyleProperty(EXTRUSION, key)) : []

/** Whether it is flat (there is a main polygon and none is extruded). The condition for looking for the list before extrusion in the history when returning to flat. */
export const isFlat = (layers: readonly SubLayer[], kind: GeomKind): boolean => {
    const fills = mainFillIndexes(layers, kind)
    return fills.length > 0 && fills.every(i => layers[i].type === "fill")
}

/** Keys kept when changing the type: those directly under the layer (id, filter, metadata, etc., which are properties of neither type) and the properties that exist in the new type. */
const keepKeys = (layer: Draft<SubLayer>, from: StyleLayerType, to: StyleLayerType) => {
    for (const key of Object.keys(layer)) {
        if (["id", "type"].includes(key)) { continue }
        if (FindStyleProperty(from, key) && !FindStyleProperty(to, key)) { delete layer[key] }
    }
}

/** Sets a value (removes it if undefined). */
const assign = (layer: Draft<SubLayer>, key: string, value: unknown) => {
    if (value === undefined) { delete layer[key] } else { layer[key] = value as Draft<unknown> }
}

/**
 * Sets the height (passed to edit). With column null it returns to flat.
 * The polygon fill opacity is made denser on extrusion if it still has its initial value (single color 0.25, data-driven 0.7), and restored on returning to flat (hand-changed values are not touched).
 * On returning to flat, if the list before extrusion (before; looked up from the undo history or the saved list with findPast in state.ts) exists,
 * the fill-only properties dropped on extrusion (outlineColor, etc.) are restored, and those changed by extrusion (opacity 0.9, hidden outline) are put back to that value
 * (so that a hand-set 0.9 or an outline the user had hidden is not confused with them).
 * Without before (after saving while extruded and reopening), dropped properties cannot be restored, and opacity and outline are inferred from the initial values.
 */
export const setHeight = (kind: GeomKind, column: string | null, fallback: number = DEFAULT_FALLBACK_HEIGHT, before: readonly SubLayer[] | null = null) =>
    (draft: Draft<SubLayer[]>) => {
        const layers = draft as SubLayer[]
        const previous = (layer: SubLayer, type: string) => before?.find(l => l.id === layer.id && l.type === type)
        for (const i of mainFillIndexes(layers, kind)) {
            const layer = draft[i]
            if (column !== null) {
                if (layer.type === "fill") {
                    keepKeys(layer, "fill", EXTRUSION)
                    layer.type = EXTRUSION
                    if ([SINGLE_FILL_OPACITY, CLASSIFIED_FILL_OPACITY].includes(layer.opacity as number)) { layer.opacity = EXTRUDED_OPACITY }
                }
                layer.height = heightExpression(column, fallback) as Draft<unknown>
            } else if (layer.type === EXTRUSION) {
                keepKeys(layer, EXTRUSION, "fill")
                layer.type = "fill"
                const prev = previous(layer, "fill")
                for (const key of fillOnlyKeys(prev)) {
                    if (!(key in layer)) { layer[key] = structuredClone(prev![key]) as Draft<unknown> }
                }
                if (layer.opacity === EXTRUDED_OPACITY) {
                    // If the previous value is the initial value, use the initial value of the current representation (single color and data-driven may have been switched while extruded)
                    const initial = !prev || [SINGLE_FILL_OPACITY, CLASSIFIED_FILL_OPACITY].includes(prev.opacity as number)
                    assign(layer, "opacity", initial ? (classifyOf(layer, "color") ? CLASSIFIED_FILL_OPACITY : SINGLE_FILL_OPACITY) : prev.opacity)
                }
            }
        }
        for (const i of outlineIndexes(layers, kind)) {
            const outline = draft[i]
            if (column !== null) {
                outline.visibility = false
            } else if (outline.visibility === false) {
                // If still hidden, return to the previous visibility (outlines the user showed by hand while extruded are not touched)
                assign(outline, "visibility", previous(outline, outline.type)?.visibility)
            }
        }
    }

/** Main sublayers (empty if none). */
export const mainLayers = (layers: readonly SubLayer[], kind: GeomKind): SubLayer[] => mainIndexes(layers, kind).map(i => layers[i])

/** Color used when returning to single color (the color of the main sublayer, the color of a step, or the representative color, in that order; otherwise the passed color). */
export const singleColorOf = (layers: readonly SubLayer[], kind: GeomKind, fallback: string): string => {
    const mains = mainLayers(layers, kind)
    const fixed = mains.map(l => l.color).find((c): c is string => typeof c === "string")
    return fixed ?? mains.map(l => RampColor(l.color)).find(c => c !== null) ?? RepresentativeColor(mains as unknown as KazaLayer[]) ?? fallback
}

/** Matches the polygon fill opacity to the representation if it still has its initial value (hand-changed values are not touched). */
const fitFillOpacity = (layer: Draft<SubLayer>, classified: boolean) => {
    if (layer.type !== "fill") { return }
    const [from, to] = classified ? [SINGLE_FILL_OPACITY, CLASSIFIED_FILL_OPACITY] : [CLASSIFIED_FILL_OPACITY, SINGLE_FILL_OPACITY]
    if (layer.opacity === from) { layer.opacity = to }
}

/**
 * Replaces the color of the main sublayer (passed to edit). Other properties and added sublayers are kept.
 * With classify, the split is remembered too (steps, categories). Without it, it is removed (single color).
 */
export const setMainColor = (kind: GeomKind, color: unknown, classify?: ClassifyMeta) => (draft: Draft<SubLayer[]>) => {
    for (const i of mainIndexes(draft as SubLayer[], kind)) {
        const layer = draft[i]
        layer.color = color as Draft<unknown>
        withClassify(layer, "color", classify)
        fitFillOpacity(layer, !!classify)
    }
}

/** Set to rebuild when the main sublayer is missing (custom with a changed id, or heatmap). The color starts as a single color (steps and categories are painted afterwards with the split). */
export const freshLayers = (kind: GeomKind, color: string): SubLayer[] => initialStyle(kind, color) as unknown as SubLayer[]

/** Heatmap set (points only; any is narrowed to points with geometry-type). */
export const heatmapLayers = (kind: GeomKind): SubLayer[] => [NormalizeLayer({
    id: "heatmap",
    type: "heatmap",
    ...(kind === "any" ? { filter: ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]] } : {}),
    paint: { "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 0, 2, 14, 24], "heatmap-opacity": 0.8 },
}, 0) as unknown as SubLayer]

/** The current expression and remembered split passed to the steps / categories form (from the first main sublayer). */
export const mainClassify = (layers: readonly SubLayer[], kind: GeomKind) => {
    const first = mainLayers(layers, kind)[0]
    return first ? { value: first.color, ramp: parseData(first.color), saved: classifyOf(first, "color") } : { value: undefined, ramp: null, saved: undefined }
}
