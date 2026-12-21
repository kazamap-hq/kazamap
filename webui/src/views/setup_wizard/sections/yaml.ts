import _ from "ansuko"
import * as yaml from "js-yaml"
import type { AnyObject } from "kazamap-shared/types"

// YAML tab of a section and the all-in-one YAML. The draft is an object, so comments are not kept.
// The schema is the same JSON_SCHEMA with which the API reads and writes the yaml of CONFIG_DIR (shared/helpers/config.ts)

export interface YamlError {
    /** not_object (the top level is not an object), or the reason of js-yaml */
    reason: string
    /** Position in the value (UTF-16 offset; start of CodeEditorRangeMarker) */
    position: number
    /** 0-based line (only when known) */
    line?: number
}

export type YamlParseResult = { value: AnyObject, error?: undefined } | { value?: undefined, error: YamlError }

/**
 * With secretNote, adds a note comment above a stored secret marker ({ $secret: <original path> }; shared/setup/secrets.ts).
 * The marker looks like "$ is a variable and the right side is where the value goes", which is easy to rewrite wrongly, so the reason and an example are shown where the YAML tab is being read.
 * js-yaml cannot write comments, so the line after "<key>:" in the dumped text gets the note at the marker (it is a comment when read back, so it is dropped)
 */
export const DumpYaml = (value: AnyObject, secretNote?: (key: string) => string[]): string => {
    const text = yaml.dump(value, { schema: yaml.JSON_SCHEMA, noRefs: true, lineWidth: -1 })
    if (!secretNote) { return text }
    const lines = text.split("\n")
    return lines.flatMap((line, i) => {
        const key = line.match(/^(\s*)(?:- )?(['"]?)([^'":#\s][^'":]*)\2:$/)
        const mark = /^\s*['"]?\$secret['"]?: /.test(lines[i + 1] ?? "")
        return key && mark ? [...secretNote(key[3]).map(c => `${key[1]}# ${c}`), line] : [line]
    }).join("\n")
}

/** Returns only what could be read as an object. Empty (comments only) gives {} (js-yaml v5 throws for an empty document) */
export const ParseYaml = (text: string): YamlParseResult => {
    try {
        const value = yaml.load(text, { schema: yaml.JSON_SCHEMA })
        if (_.isNil(value)) { return { value: {} } }
        if (!_.isPlainObject(value)) { return { error: { reason: "not_object", position: 0, line: 0 } } }
        return { value: value as AnyObject }
    } catch (e) {
        if (!(e instanceof yaml.YAMLException)) { throw e }
        if (/input is empty/i.test(e.reason)) { return { value: {} } }
        return { error: { reason: e.reason, position: e.mark?.position ?? 0, line: e.mark?.line } }
    }
}
