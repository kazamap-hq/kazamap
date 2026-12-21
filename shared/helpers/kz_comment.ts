import type { TableColumnDisplaySource, TableDisplayGroupSource, TableDisplayNameSource } from "../types/tables"

// The kz[...] notation in comments on tables, schemas and columns, and how display names and groups are decided.
// Shared by the API (GET /tables, GET /tables/:uid) and the web UI (placeholder in the info tab).
// Display names, groups and descriptions are only shown on screen; they are never used in SQL or identifiers

/** Start of kz[. kz is lowercase only */
const KZ_OPEN = "kz["

export interface KzComment {
    /** The group in kz[...]. null if absent */
    group: string | null
    /** The name in kz[...]. null if absent */
    name: string | null
    /** The rest after removing kz[...] (trimmed). null if empty */
    description: string | null
}

const orNull = (s: string | null | undefined): string | null => {
    const t = s?.trim()
    return t ? t : null
}

/**
 * The contents of the first kz[...] and the rest with it removed. inner is null if there is no kz[...].
 * Nested [ ] inside are included in the contents when balanced (kz[hoge[a]fuga] -> hoge[a]fuga).
 * If the kz[ has no matching ], it ends at the first ] (names with an unbalanced [ keep working as before)
 */
const splitKz = (comment: string | null): { inner: string | null, rest: string | null } => {
    if (!comment) { return { inner: null, rest: null } }
    const start = comment.indexOf(KZ_OPEN)
    const from = start + KZ_OPEN.length
    let end = -1
    if (start >= 0) {
        let depth = 1
        for (let i = from; i < comment.length; i++) {
            if (comment[i] === "[") { depth++ }
            else if (comment[i] === "]" && --depth === 0) { end = i; break }
        }
        if (end < 0) { end = comment.indexOf("]", from) }
    }
    if (end < 0) { return { inner: null, rest: orNull(comment) } }
    return { inner: comment.slice(from, end), rest: orNull(comment.slice(0, start) + comment.slice(end + 1)) }
}

/**
 * Parses a table comment. The contents are split at the first ",": group before, name after (no "," means the whole is the name).
 * Empty parts are null. A comment without kz[...] is description only
 */
export const ParseKzComment = (comment: string | null): KzComment => {
    const { inner, rest } = splitKz(comment)
    if (inner === null) { return { group: null, name: null, description: rest } }
    const comma = inner.indexOf(",")
    return comma < 0
        ? { group: null, name: orNull(inner), description: rest }
        : { group: orNull(inner.slice(0, comma)), name: orNull(inner.slice(comma + 1)), description: rest }
}

/** Extracts only the group from a schema comment (before "," if any, otherwise the whole) */
export const ParseKzSchemaGroup = (comment: string | null): string | null => {
    const { inner } = splitKz(comment)
    if (inner === null) { return null }
    const comma = inner.indexOf(",")
    return orNull(comma < 0 ? inner : inner.slice(0, comma))
}

/** Parses a column comment. The whole contents are the name (may contain ","; there is no group) */
export const ParseKzColumnComment = (comment: string | null): { name: string | null, description: string | null } => {
    const { inner, rest } = splitKz(comment)
    return { name: orNull(inner), description: rest }
}

export interface TableDisplay {
    /** Display name. null if none (the screen shows the table name) */
    display_name: string | null
    display_name_source: TableDisplayNameSource
    /** Group. null if none (no group) */
    display_group: string | null
    display_group_source: TableDisplayGroupSource
    /** The table comment with kz[...] removed. null if none */
    description: string | null
}

/** String value of properties (label, group). null if not a string or empty */
const stringProp = (properties: Record<string, unknown> | null | undefined, key: string): string | null => {
    const v = properties?.[key]
    return typeof v === "string" ? orNull(v) : null
}

/**
 * Decides a table's display name and group.
 * Display name: kazamap's label -> the name in the table comment. Group: kazamap's group -> the group in the table comment -> the group in the schema comment
 */
export const ResolveTableDisplay = (row: {
    properties: Record<string, unknown> | null
    comment: string | null
    schema_comment: string | null
}): TableDisplay => {
    const parsed = ParseKzComment(row.comment)
    const label = stringProp(row.properties, "label")
    const group = stringProp(row.properties, "group")
    const schemaGroup = ParseKzSchemaGroup(row.schema_comment)
    return {
        display_name: label ?? parsed.name,
        display_name_source: label ? "label" : parsed.name ? "comment" : null,
        display_group: group ?? parsed.group ?? schemaGroup,
        display_group_source: group ? "label" : parsed.group ? "comment" : schemaGroup ? "schema" : null,
        description: parsed.description,
    }
}

/**
 * properties.column_labels (column name -> alias). Ignores values of the wrong shape.
 * Column names are user-chosen, so this returns an object without a prototype (a column named constructor or __proto__ must not hit Object's own properties)
 */
export const ColumnLabelsOf = (properties: Record<string, unknown> | null | undefined): Record<string, string> => {
    const out: Record<string, string> = Object.create(null)
    const v = properties?.column_labels
    if (!v || typeof v !== "object" || Array.isArray(v)) { return out }
    for (const [k, label] of Object.entries(v as Record<string, unknown>)) {
        if (typeof label === "string" && label.trim()) { out[k] = label }
    }
    return out
}

/** Decides a column's display name (the API side): kazamap's alias -> kz[name] in the column comment. Scenarios are looked up in the web UI */
export const ResolveColumnDisplay = (name: string, comment: string | null, labels: Record<string, string>): {
    display_name: string | null
    display_name_source: TableColumnDisplaySource
    description: string | null
} => {
    const parsed = ParseKzColumnComment(comment)
    const label = Object.hasOwn(labels, name) ? orNull(labels[name]) : null
    return {
        display_name: label ?? parsed.name,
        display_name_source: label ? "label" : parsed.name ? "comment" : null,
        description: parsed.description,
    }
}
