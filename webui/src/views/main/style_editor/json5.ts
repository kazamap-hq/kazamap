import { type ValueNode, parse } from "@humanwhocodes/momoa"

// JSON5 for the style editor: used by the JSON tab (json_tab.tsx) and the small JSON field (JsonInput in inputs.tsx).
// Reading uses momoa (a JSON5 parser with positions). Writing removes the quotes around keys from a JSON string.

/** Keys that can be written without quotes (JS identifiers; keys of the kazamap format are camelCase, so none are quoted). */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** JSON string -> JSON5 with key quotes removed (string values and expressions are not touched). */
export const unquoteKeys = (json: string) => {
    const keys: { start: number, end: number, name: string }[] = []
    const walk = (node: ValueNode) => {
        if (node.type === "Object") {
            for (const m of node.members) {
                if (m.name.type === "String" && IDENTIFIER.test(m.name.value)) {
                    keys.push({ start: m.name.loc.start.offset, end: m.name.loc.end.offset, name: m.name.value })
                }
                walk(m.value)
            }
        } else if (node.type === "Array") {
            node.elements.forEach(e => walk(e.value))
        }
    }
    walk(parse(json).body)
    // Replace from the back (so that earlier positions do not shift)
    return keys.reduceRight((text, k) => text.slice(0, k.start) + k.name + text.slice(k.end), json)
}

/** Parses a JSON5 tree. A syntax error is a momoa Error (offset is a UTF-16 position). */
export const parseJson5 = (text: string) => parse(text, { mode: "json5" }).body

/** Whether it is a momoa syntax error. */
export const isJson5SyntaxError = (e: unknown): e is Error & { offset: number } =>
    e instanceof Error && typeof (e as { offset?: unknown }).offset === "number"
