import { type LayerSpecification, isExpression } from "@maplibre/maplibre-gl-style-spec"
import _ from "ansuko"
import type { StyleIssue } from "./types"

// Validation of label fonts (text-font).
// - Glyphs are served as static files, so font stacks cannot be combined: ["A", "B"] requests the pbf for "A,B" and gets 404, and MapLibre
//   silently falls back to browser fonts. text-font may name exactly one served font.
// - Checked: fixed values and literal lists inside expressions (["step", ["zoom"], ["literal", ["A"]], ...]). The output of a text-font
//   expression must be a literal (the spec validation rejects get and others), so looking at literals covers every font.
// - At render time ResolveTextFont replaces missing or unserved fonts with the default font (the spec default, Open Sans, is not served).

/** Spec name of the property (ResolveTextFont works on maplibre LayerSpecification). */
const TEXT_FONT = "text-font"
/** Key in the kazamap style (used as the issue path). */
const TEXT_FONT_KEY = "textFont"

/** Collects font lists (a fixed value, or literal lists inside expressions). Whether it is an expression is decided by the spec's isExpression (operator name). */
const fontListsOf = (value: unknown): unknown[][] => {
    if (!Array.isArray(value)) { return [] }
    if (!isExpression(value)) { return [value] }
    if (value[0] === "literal") { return Array.isArray(value[1]) ? [value[1]] : [] }
    return value.slice(1).flatMap(fontListsOf)
}

/** Issues for text-font. fonts are the served font stack names. The path is ["textFont"]. */
export const FontIssues = (value: unknown, layer: number, fonts: readonly string[]): StyleIssue[] => {
    if (value === undefined) { return [] }
    return fontListsOf(value).flatMap((list): StyleIssue[] => {
        if (list.length !== 1) {
            return [{ layer, path: [TEXT_FONT_KEY], code: "font", message: `text-font must name exactly one font (font stacks are not combined): ${JSON.stringify(list)}` }]
        }
        return fonts.includes(list[0] as string) ? []
            : [{ layer, path: [TEXT_FONT_KEY], code: "font", message: `font "${String(list[0])}" is not served. Available: ${fonts.join(", ") || "(none)"}` }]
    })
}

/**
 * Aligns text-font of symbol layers passed to rendering with the served fonts (returns a maplibre LayerSpecification; other layer types are returned as is).
 * If unset, the default font is used; a fixed value that is not served is replaced by the default font with a console.warn. Expressions are left as is (ValidateLayers checks them).
 */
export const ResolveTextFont = <L extends LayerSpecification>(layer: L, fonts: readonly string[], defaultFont: string | null): L => {
    if (layer.type !== "symbol" || !defaultFont) { return layer }
    const value = layer.layout?.[TEXT_FONT]
    if (value !== undefined && (isExpression(value) || FontIssues(value, 0, fonts).length === 0)) { return layer }
    if (value !== undefined) { console.warn(`[style] layer ${layer.id}: text-font ${JSON.stringify(value)} is not served. Using "${defaultFont}"`) }
    return { ...layer, layout: { ..._.omit(layer.layout ?? {}, [TEXT_FONT]), [TEXT_FONT]: [defaultFont] } }
}
