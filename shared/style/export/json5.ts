// An exported MapLibre style -> JSON5 text for people to read: everything outside layers stays in MapLibre's names, layers are in kazamap format,
// with comments (the caller's header, the warnings of the export, and which kazamap layer each group of layers comes from).
// Reading it back and converting layers to MapLibre format gives the same style

import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import { NormalizeLayer } from "../layers"
import { StyleError } from "../types"
import { LAYER_META_KEY } from "./maplibre"
import type { ExportIssue } from "./types"

/** Arrays and objects are written on one line up to this length (expressions stay readable) */
const INLINE_MAX = 100
const INDENT = "  "
const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/

/**
 * One line comment. SECURITY (comment injection): names of layers and maps come from users, so every JSON5 line terminator is replaced;
 * otherwise a name could end the comment and add keys to the document
 */
const comment = (text: string): string => `// ${text.replace(/[\r\n\u2028\u2029]+/g, " ")}`

const keyOf = (key: string): string => IDENTIFIER_RE.test(key) && key !== "__proto__" ? key : textOf(key)
/** A JSON string (U+2028 and U+2029 escaped: JSON5 allows them, but some readers warn) */
const textOf = (value: string): string => JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")

const entriesOf = (value: object): [string, unknown][] => Object.entries(value).filter(([, v]) => v !== undefined)

const inline = (value: unknown): string => {
    if (Array.isArray(value)) { return `[${value.map(inline).join(", ")}]` }
    if (value !== null && typeof value === "object") {
        const entries = entriesOf(value)
        return entries.length ? `{ ${entries.map(([k, v]) => `${keyOf(k)}: ${inline(v)}`).join(", ")} }` : "{}"
    }
    return typeof value === "string" ? textOf(value) : JSON.stringify(value) ?? "null"
}

const block = (value: unknown, indent: string): string => {
    const line = inline(value)
    if (value === null || typeof value !== "object" || line.length <= INLINE_MAX) { return line }
    const inner = indent + INDENT
    if (Array.isArray(value)) { return `[\n${value.map(v => `${inner}${block(v, inner)},\n`).join("")}${indent}]` }
    return `{\n${entriesOf(value).map(([k, v]) => `${inner}${keyOf(k)}: ${block(v, inner)},\n`).join("")}${indent}}`
}

/**
 * One layer in kazamap format. A basemap layer that cannot be put in it (a type or a duplicate the spec does not allow) is written as it is:
 * layers may be in either format, and the export already warns about it (spec)
 */
const kazaLayer = (layer: StyleSpecification["layers"][number], index: number): unknown => {
    try {
        return NormalizeLayer(layer, index)
    } catch (e) {
        if (e instanceof StyleError) { return layer }
        throw e
    }
}

/** Layers in groups, each with a comment saying where they come from */
const layersText = (layers: StyleSpecification["layers"]): string => {
    let last: string | undefined
    const lines = layers.flatMap((layer, i) => {
        const meta = (layer.metadata as Record<string, { uid?: string, name?: string } | undefined> | undefined)?.[LAYER_META_KEY]
        const group = meta?.uid ?? ""
        const heading = group === last ? [] : [comment(meta ? `${meta.name ?? ""} (${meta.uid})` : "Basemap")]
        last = group
        return [...heading, `${block(kazaLayer(layer, i), INDENT + INDENT)},`]
    })
    return lines.length ? `[\n${lines.map(l => `${INDENT}${INDENT}${l}\n`).join("")}${INDENT}]` : "[]"
}

/** header: lines written at the top as comments. issues: written below them */
export const ToKazamapJson5 = (style: StyleSpecification, { header = [], issues = [] }: { header?: readonly string[], issues?: readonly ExportIssue[] } = {}): string => [
    ...header.map(comment),
    ...issues.map(i => comment(`${i.level}: ${i.message}`)),
    "{",
    ...entriesOf(style).map(([k, v]) => `${INDENT}${keyOf(k)}: ${k === "layers" ? layersText(style.layers) : block(v, INDENT)},`),
    "}",
    "",
].join("\n")
