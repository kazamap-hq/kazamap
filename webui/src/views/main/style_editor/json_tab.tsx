import { CodeEditor, type CodeEditorRangeMarker } from "@_components/code_editor"
import { type AnyNode, type ValueNode, evaluate } from "@humanwhocodes/momoa"
import { useStyleEditorLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, Button, Typography } from "@mui/material"
import _ from "ansuko"
import stringify from "json-stringify-pretty-compact"
import { IsLayerType, type KazaLayer, LayerTypeOf, NormalizeLayer, SpecNameOf, StyleError, type StyleIssue, StyleNamesOf } from "kazamap-shared/style"
import { PickExportedLayers } from "kazamap-shared/style/export"
import { useMemo, useState } from "react"
import { isJson5SyntaxError, parseJson5, unquoteKeys } from "./json5"
import type { StyleEditorStore } from "./state"

// JSON tab: edits the list of sublayers (kazamap format) directly in Monaco. Both display and loading use JSON5.
// - Keys are shown unquoted. The shape is { layers: [...] } (the same as layers of a style). Key order is NormalizeLayer's (spec order).
//   Short expressions are put on one line by json-stringify-pretty-compact, as the style-spec format does (format reorders keys by v8 names, which would push
//   minZoom / sourceLayer of the kazamap format to the back; reordering is left to NormalizeLayer, so format is not used).
// - On each input it is read with momoa (a JSON5 parser with positions), and if it can be normalized (NormalizeLayer) it goes into the state (UI tab and map).
//   JSON is readable as JSON5, so a MapLibre-format layer (paint / layout), a whole style or a single layer pasted in is accepted too.
//   From a style exported by kazamap, only its own layers are taken (PickExportedLayers). What a style document has besides the layers taken is told below the editor.
//   The typed text is not rewritten (the cursor would jump); "Format" rewrites it into the kazamap format.
// - Problems from syntax errors, normalization and validation (ValidateLayers) are mapped back to positions in the momoa tree and shown as markers.

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
    },
    editor: {
        flex: 1,
        minHeight: 0,
    },
    bar: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.75rem",
    },
} satisfies StyleSet

/** Text to show (what cannot be normalized, an intermediate state, is written as it is). */
const formatLayers = (layers: readonly KazaLayer[]) =>
    unquoteKeys(stringify({ layers: layers.map((l, i) => _.swallow(() => NormalizeLayer(l, i)) ?? l) }, { indent: 2 }))

/** Positions of the parsed list (the tree, the position of the list ([] or ["layers"]; null when a single layer was pasted), the elements taken, and where each was in the list). */
interface Located {
    tree: ValueNode
    base: (string | number)[] | null
    items: unknown[]
    at: number[]
}

/** A whole style was read: how many layers were taken, and the top-level keys that have no place in a layer's style */
interface StyleDocument {
    total: number
    exported: boolean
    unused: string[]
}

/** Top-level keys that are not worth telling (they do not change how the map looks) */
const SILENT_KEYS = ["layers", "version", "name", "metadata"]

type Read =
    | { kind: "syntax", offset: number, message: string }
    | { kind: "shape" }
    | ({ kind: "issues", issues: StyleIssue[] } & Located)
    | ({ kind: "ok", layers: KazaLayer[], document: StyleDocument | null } & Located)

/** Reads the input: an array, { layers } (a whole style too), or a single layer. */
const read = (text: string): Read => {
    let tree: ValueNode
    try {
        tree = parseJson5(text)
    } catch (e) {
        if (isJson5SyntaxError(e)) { return { kind: "syntax", offset: e.offset, message: e.message } }
        throw e
    }
    const value = evaluate(tree) as unknown
    const [listed, base]: [unknown[] | null, (string | number)[] | null] = Array.isArray(value) ? [value, []]
        : _.isPlainObject(value) && Array.isArray((value as { layers?: unknown }).layers) ? [(value as { layers: unknown[] }).layers, ["layers"]]
            : _.isPlainObject(value) && "type" in (value as object) ? [[value], null]
                : [null, null]
    if (!listed) { return { kind: "shape" } }
    // A whole style has sources ({ layers } alone is what this tab shows)
    const isDocument = _.isPlainObject(value) && "sources" in (value as object)
    const picked = isDocument ? PickExportedLayers(listed) : null
    const items = picked?.map(p => p.layer) ?? listed
    const at = picked?.map(p => p.index) ?? listed.map((_l, i) => i)
    const document = isDocument
        ? { total: listed.length, exported: !!picked, unused: Object.keys(value as object).filter(k => !SILENT_KEYS.includes(k)) }
        : null
    const issues: StyleIssue[] = []
    const layers: KazaLayer[] = []
    items.forEach((item, i) => {
        try {
            layers.push(NormalizeLayer(item, i))
        } catch (e) {
            if (e instanceof StyleError) { issues.push(...e.issues) } else { throw e }
        }
    })
    const located: Located = { tree, base, items, at }
    return issues.length ? { kind: "issues", issues, ...located } : { kind: "ok", layers, document, ...located }
}

/** The value node at a position (key name or element index), and for an object key the node of that name. The first one if the same key appears twice. */
const nodeAt = (tree: ValueNode, path: (string | number)[]): { node: ValueNode, key?: AnyNode } | undefined => {
    let node = tree
    let key: AnyNode | undefined
    for (const seg of path) {
        if (node.type === "Object" && typeof seg === "string") {
            const m = node.members.find(m => (m.name.type === "Identifier" ? m.name.name : m.name.value) === seg)
            if (!m) { return undefined }
            node = m.value
            key = m.name
        } else if (node.type === "Array" && typeof seg === "number" && seg < node.elements.length) {
            node = node.elements[seg].value
            key = undefined
        } else {
            return undefined
        }
    }
    return { node, key }
}

/**
 * Problem -> marker position. If not found by the kazamap-format key or the accepted spellings (official spec name, old kebab-case), look for the official name inside paint / layout (for MapLibre-format input),
 * and failing that, use the whole sublayer (or the first one)
 */
const markerOf = ({ tree, base, items, at }: Located, issue: StyleIssue): CodeEditorRangeMarker => {
    // When a single layer was pasted, that object is layers[0]
    const layerPath = base ? [...base, at[issue.layer] ?? issue.layer] : []
    const type = LayerTypeOf((items[issue.layer] as { type?: unknown } | undefined)?.type)
    const [key, ...rest] = issue.path
    const known = typeof key === "string" && IsLayerType(type)
    const spec = known ? SpecNameOf(type, key) : undefined
    // Directly under the layer, try the accepted spellings in order (camelCase, official spec name, old kebab-case key)
    const names = known ? StyleNamesOf(type, key) : [key]
    const candidates: (string | number)[][] = [
        ...names.map(n => [...layerPath, n, ...rest]),
        ...(spec ? [[...layerPath, "paint", spec, ...rest], [...layerPath, "layout", spec, ...rest]] : []),
        layerPath,
    ]
    const found = candidates.map(p => nodeAt(tree, p)).find(Boolean)
    const target = found?.node ?? tree
    // For an object value, mark the key position (do not draw a squiggle over the whole contents)
    const range = found?.key?.loc ?? (target.type === "Object" || target.type === "Array"
        ? { start: target.loc.start, end: { offset: target.loc.start.offset + 1 } } : target.loc)
    return { start: range.start.offset, end: range.end.offset, message: issue.message }
}

export const JsonTab = ({ store }: { store: StyleEditorStore }) => {
    const L = useStyleEditorLocale()
    const { layers, issues, edit } = store
    const [text, setText] = useState(() => formatLayers(layers))
    const result = useMemo(() => read(text), [text])
    // If it changed outside (undo, redo), rewrite only when it differs from the list the current text represents (fixed during render, not in an effect)
    const [seen, setSeen] = useState(layers)
    if (seen !== layers) {
        setSeen(layers)
        if (result.kind !== "ok" || !_.isEqual(result.layers, layers)) { setText(formatLayers(layers)) }
    }

    const onChange = (value: string) => {
        setText(value)
        const r = read(value)
        if (r.kind !== "ok" || _.isEqual(r.layers, layers)) { return }
        // Consecutive typing is merged into one change
        edit(() => r.layers as never, "json")
    }

    // If it cannot be normalized, its problems; otherwise the validation problems of the current state (the state was made from this input)
    const markers = useMemo<CodeEditorRangeMarker[]>(() =>
        result.kind === "syntax" ? [{ start: result.offset, end: result.offset + 1, message: result.message }]
            : result.kind === "issues" ? result.issues.map(i => markerOf(result, i))
                : result.kind === "ok" ? issues.map(i => markerOf(result, i))
                    : [], [result, issues])

    const notice = result.kind === "syntax" ? L.json_syntax
        : result.kind === "shape" ? L.json_not_layers
        : result.kind === "issues" ? (result.issues.length === 1 ? L.json_issues_one : L.json_issues).replace("{n}", String(result.issues.length))
            : null
    const document = result.kind === "ok" ? result.document : null
    const taken = document && result.kind === "ok" ? _.compact([
        (document.exported ? L.json_document_exported : L.json_document).replace("{n}", String(result.layers.length)).replace("{total}", String(document.total)),
        document.unused.length > 0 ? L.json_document_unused.replace("{keys}", document.unused.join(", ")) : null,
    ]).join("\n") : null

    return (
        <Box style={styles.root}>
            <Box style={styles.editor}>
                <CodeEditor value={text} onChange={onChange} language="json5" markers={markers} />
            </Box>
            <Box style={styles.bar} sx={{ borderTop: 1, borderColor: "divider" }}>
                <Typography variant="caption" sx={{ flex: 1, whiteSpace: "pre-line", color: notice ? "error.main" : "text.secondary" }}>
                    {notice ?? taken ?? L.json_hint}
                </Typography>
                <Button size="small" onClick={() => setText(formatLayers(layers))} sx={{ textTransform: "none", flexShrink: 0 }}>
                    {L.json_format}
                </Button>
            </Box>
        </Box>
    )
}
