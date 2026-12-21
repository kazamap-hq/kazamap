// Original names kept by imports. When an import renames a column or table, the original name is written as an alias to the properties
// of tables_info (column_labels and label). Nothing is written to the user's own database.
// The API write.ts writes them, and the web UI and MCP choose them with columns[].label of the Plan. Must not depend on Node APIs.

import { TableReaderOf } from "../plugin/registry"
import { IsImportSystemSource, type ImportTablePlan } from "../types/import"
import { TABLE_LABEL_MAX_LENGTH } from "../types/tables"

/** Trims whitespace and clips to TABLE_LABEL_MAX_LENGTH (never in the middle of a surrogate pair). null if empty */
export const ToImportLabel = (name: string): string | null => {
    const text = name.trim()
    if (!text) { return null }
    if (text.length <= TABLE_LABEL_MAX_LENGTH) { return text }
    const cut = text.slice(0, TABLE_LABEL_MAX_LENGTH)
    return (/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut).trim() || null
}

/**
 * Form used to compare aliases: NFKC, runs of whitespace become one, surrounding whitespace removed, and clipped to 128 characters like the aliases
 * an import writes. null if empty.
 */
export const ImportAliasKey = (name: string): string | null => ToImportLabel(name.normalize("NFKC").replace(/\s+/g, " "))

/**
 * When writing to an existing table, matches the column names of the file to destination columns by reverse lookup of the display name
 * (the alias, or kz[name] in the column comment; display_name of GET /tables/:uid). Returns source column name to matched destination column name.
 * incoming: the columns being imported (name is the current name; fixed means the name was set by hand or by AI and is not matched).
 * A column whose name equals a destination column uses that column (a name match wins).
 * No match is made when one name hits two columns, two columns hit one column, or the target is already used by a column matched by name.
 * dest must not contain kazamap columns or geometry columns (the caller removes them).
 */
export const MatchImportAliases = (
    incoming: { source: string, name: string, fixed?: boolean }[],
    dest: { name: string, display_name?: string | null }[],
): Map<string, string> => {
    const destNames = new Set(dest.map(c => c.name))
    const used = new Set(incoming.filter(c => destNames.has(c.name)).map(c => c.name))
    // Display name form to destination columns (columns already matched by name are excluded)
    const byKey = new Map<string, string[]>()
    for (const c of dest) {
        const key = c.display_name ? ImportAliasKey(c.display_name) : null
        if (key && !used.has(c.name)) { byKey.set(key, [...byKey.get(key) ?? [], c.name]) }
    }
    const hits = incoming.flatMap(c => {
        if (c.fixed || destNames.has(c.name)) { return [] }
        const found = byKey.get(ImportAliasKey(c.source) ?? "")
        return found?.length === 1 ? [[c.source, found[0]] as const] : []
    })
    const out = new Map<string, string>()
    for (const [source, name] of hits) {
        if (hits.filter(h => h[1] === name).length === 1) { out.set(source, name) }
    }
    return out
}

/** Column names usable as glossary translations (English snake_case, the same form the AI is asked to return; kz_ columns are excluded) */
const GLOSSARY_NAME = /^[a-z][a-z0-9_]{0,62}$/
/** Minimum length of the shorter side when matching by containment (so that a 1-character alias does not hit almost every name) */
const GLOSSARY_CONTAIN_MIN = 2

/**
 * Glossary attached to the import AI assist: pairs of the display name of a column in existing tables (alias, or kz[name] in the column comment;
 * the caller resolves it) and the column name, limited to display names equal to, containing, or contained in a column name of the file
 * (compared as ImportAliasKey forms in lowercase; containment needs the shorter side to be at least 2 characters).
 * Excluded: columns whose name is not English snake_case, kz_ columns, and columns whose display name equals the column name.
 * When one display name has several column names, the order of preference is: the one in the destination schema, then the one used by more tables, then column name order.
 * Result order: equal to a file column name first, then more columns using that display name, then display name order, up to max pairs.
 * label is returned in the ImportAliasKey form.
 * SECURITY (data exposure): pass only tables the user can read, so aliases of unreadable tables are never sent.
 */
export const BuildImportGlossary = (
    names: string[],
    tables: { schema: string, columns: { name: string, display_name: string | null }[] }[],
    schema: string | null,
    max: number,
): { label: string, name: string }[] => {
    const keyOf = (s: string) => ImportAliasKey(s)?.toLowerCase() ?? null
    const fileKeys = [...new Set(names.map(keyOf).filter((k): k is string => !!k))]
    if (!fileKeys.length) { return [] }
    /** Display name form to the display name (the first one), plus per column name the count and whether it is in the destination schema */
    const byKey = new Map<string, { label: string, exact: boolean, names: Map<string, { count: number, inSchema: boolean }> }>()
    for (const t of tables) {
        for (const c of t.columns) {
            if (!c.display_name || !GLOSSARY_NAME.test(c.name) || c.name.startsWith("kz_")) { continue }
            const label = ImportAliasKey(c.display_name)
            const key = label?.toLowerCase()
            if (!label || !key || key === c.name) { continue }
            let entry = byKey.get(key)
            if (!entry) {
                const exact = fileKeys.includes(key)
                const near = exact || fileKeys.some(f => Math.min(f.length, key.length) >= GLOSSARY_CONTAIN_MIN && (f.includes(key) || key.includes(f)))
                if (!near) { continue }
                entry = { label, exact, names: new Map() }
                byKey.set(key, entry)
            }
            const n = entry.names.get(c.name) ?? { count: 0, inSchema: false }
            entry.names.set(c.name, { count: n.count + 1, inSchema: n.inSchema || t.schema === schema })
        }
    }
    const picked = [...byKey.values()].map(e => {
        const [name] = [...e.names].sort(([a, x], [b, y]) => Number(y.inSchema) - Number(x.inSchema) || y.count - x.count || (a < b ? -1 : a > b ? 1 : 0))[0]
        return { label: e.label, name, exact: e.exact, count: [...e.names.values()].reduce((a, x) => a + x.count, 0) }
    })
    picked.sort((a, b) => Number(b.exact) - Number(a.exact) || b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
    return picked.slice(0, max).map(({ label, name }) => ({ label, name }))
}

/**
 * Aliases of columns written by an import (column name to alias). Looks at label of columns: a string is used, null means do not write,
 * and when omitted the source (the original column name) is used if source and name differ. Columns not imported and kazamap columns (kz_uid, ...) are excluded.
 * A Plan without columns does not rename columns (column_case and the src_ prefix for kz_ names are fixed rules, so they are not kept).
 */
export const ImportColumnLabels = (plan: Pick<ImportTablePlan, "columns">): Record<string, string> => {
    const out: Record<string, string> = Object.create(null)
    for (const c of plan.columns ?? []) {
        if (!c.include || IsImportSystemSource(c.source) || c.label === null) { continue }
        const label = c.label ?? (c.source !== c.name ? ToImportLabel(c.source) : null)
        if (label) { out[c.name] = label }
    }
    return out
}

const stemOf = (path: string) => (path.split(/[\\/]/).filter(Boolean).pop() ?? path).replace(/\.[^.]*$/, "")

/** Characters that run together into one word (if the common prefix ends in the middle of a word, that word is dropped): digits, Latin letters */
const WORD_RUNS = [/[0-9]/, /[A-Za-z]/]
const SEPARATORS_RE = /[\s_-]+$/

/**
 * Common prefix of names (for example "trees_2025" and "trees_2026" give "trees"). If it ends in the middle of a word (a run of digits or Latin letters),
 * that word is dropped, and trailing separators (_, -, whitespace) are removed.
 */
const commonPrefixOf = (names: string[]) => {
    let prefix = names[0] ?? ""
    for (const n of names.slice(1)) {
        let i = 0
        while (i < prefix.length && i < n.length && prefix[i] === n[i]) { i++ }
        prefix = prefix.slice(0, i)
    }
    const end = prefix.length
    const cut = names.some(n => n.length > end) ? WORD_RUNS.find(re => re.test(prefix[end - 1] ?? "") && names.some(n => re.test(n[end] ?? ""))) : undefined
    if (cut) {
        let i = end
        while (i > 0 && cut.test(prefix[i - 1])) { i-- }
        prefix = prefix.slice(0, i)
    }
    return prefix.replace(SEPARATORS_RE, "")
}

/**
 * Original name of an import (a candidate for the table display name): the common prefix if several inputs are combined (entries, layers),
 * the name itself for a single entry or layer, otherwise the file name (the last path segment for a URL), without the extension.
 * null for open data scenarios (they have an attribution), formats read by region pack readers (named by kind), and URL services that are not files.
 */
const sourceNameOf = (plan: Pick<ImportTablePlan, "source" | "format">): string | null => {
    const s = plan.source
    if (s.type === "scenario" || TableReaderOf(plan.format)) { return null }
    if (s.entries?.length) { return commonPrefixOf(s.entries.map(stemOf)) }
    if (s.layers?.length) { return commonPrefixOf(s.layers) }
    if (s.entry) { return stemOf(s.entry) }
    if (s.layer) { return s.layer }
    if (s.type === "upload") { return stemOf(s.filename) }
    if (s.service !== "file") { return null }
    try {
        return stemOf(decodeURIComponent(new URL(s.url).pathname))
    } catch {
        return null
    }
}

/**
 * Display name of the table written by an import (properties.label): a string target.label is used, and null means do not write
 * (the "keep the original name" option on the screen is off). When omitted, the original name is used if the table name differs from the original
 * name (file name) and from the sheet name.
 */
export const ImportTableLabel = (plan: Pick<ImportTablePlan, "source" | "format" | "target" | "sheet">): string | null => {
    if (plan.target.label !== undefined) { return plan.target.label }
    const name = sourceNameOf(plan)
    const label = name ? ToImportLabel(name) : null
    if (!label || label === plan.target.table || plan.target.table === plan.sheet) { return null }
    return label
}
