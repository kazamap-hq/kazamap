import _ from "ansuko"
import {
    ColumnFiltersOf,
    TABLE_COLUMN_FILTER_KINDS,
    TABLE_GROUP_MAX_LENGTH,
    TABLE_KEY_COLUMNS_MAX,
    TABLE_LABEL_MAX_LENGTH,
    TABLE_OVERVIEW_SETTINGS,
    TABLE_TAGS_MAX,
    TABLE_TAG_MAX_LENGTH,
    TableColumn,
    TableMetaErrorReason,
    TableMetaUpdate,
    TableOverviewSetting,
    TableType,
} from "kazamap-shared/types/tables"
import { ColumnLabelsOf } from "kazamap-shared/helpers/kz_comment"

// Editing of table metadata in tables_info (properties / tags / is_hidden).
// tables_info is an append-only log, so there is no UPDATE: the live row is copied and a row with only the user-set values changed is inserted.

/** Invalid request body (400). Permissions and conflicts are checked in the service. */
export class TableMetaError extends Error {
    constructor(public readonly reason: TableMetaErrorReason) {
        super(reason)
    }
}

/** Fields the body can change. base_updated_at is for optimistic locking. */
const UPDATE_KEYS = ["key_columns", "is_hidden", "tags", "overview", "label", "group", "column_labels", "column_filters"] as const
const BODY_KEYS = ["base_updated_at", ...UPDATE_KEYS]

/** table_type values that accept key_columns (views have no ctid; MVIEWs use ctid). */
const KEY_COLUMNS_TABLE_TYPES: TableType[] = ["view"]

/** Edit target (a META_TARGET_SQL row). */
export interface MetaTarget {
    uid: string
    table_type: TableType
    columns: TableColumn[] | null
    properties: Record<string, unknown> | null
    tags: string[] | null
    is_hidden: boolean | null
    updated_at: Date
    role_can_edit_meta: boolean
}

/** Values to insert (ResolveMetaUpdate returns null when nothing changes). */
export interface MetaValues {
    properties: Record<string, unknown> | null
    tags: string[] | null
    is_hidden: boolean
}

/**
 * Whether the effective role (v.effective_role) is in any of write_roles (checked the same way as read_roles).
 * 'PUBLIC' matches anyone, and superuser is always true. Roles are matched against pg_roles and passed by oid, so a role dropped
 * after the scan does not raise an error. v is a VISIBLE_TABLES_SQL row (visibility, i.e. schema USAGE, is already checked there).
 */
// SECURITY (authorization): write_roles is a snapshot from the scan. If the table still exists, the current catalog must also allow
// writing (any of INSERT / UPDATE / DELETE, including column-level INSERT / UPDATE). Otherwise, after a REVOKE, tags, hidden
// and key_columns could be changed until the next scan. If the table is gone, the snapshot is used.
// When changing: keep both the oid and the name check, as in VISIBLE_TABLES_SQL.
export const META_EDITABLE_SQL = `(
    COALESCE((SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = v.effective_role), false)
    OR (
        EXISTS (
            SELECT 1
            FROM pg_catalog.unnest(v.write_roles) r(name)
            LEFT JOIN pg_catalog.pg_roles pr ON pr.rolname = r.name
            WHERE (r.name = 'PUBLIC' AND pr.oid IS NULL) OR COALESCE(pg_catalog.pg_has_role(v.effective_role, pr.oid, 'USAGE'), false)
        )
        -- Checks both the same oid (renamed) and the same name (recreated), as VISIBLE_TABLES_SQL does
        AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
            WHERE (c.oid = v.table_oid OR (c.relname = v.table_name::name AND cn.nspname = v.table_schema::name))
              AND NOT pg_catalog.has_table_privilege(v.effective_role::name, c.oid, 'INSERT, UPDATE, DELETE')
              AND NOT pg_catalog.has_any_column_privilege(v.effective_role::name, c.oid, 'INSERT, UPDATE')
        )
    )
)`

/**
 * Appends one row. $1 = uid, $2 = base_updated_at, $3 = editing user's uid, $4 = properties (json), $5 = tags, $6 = is_hidden
 *
 * SECURITY (writes to tables_info):
 * - Copies from the latest row of the base table (DISTINCT ON), not the live MVIEW. Reading tables_info_live in the same statement
 *   makes the REFRESH of the refresh_mview trigger fired by the INSERT fail with "being used by active queries" (same as the scan).
 * - 0 rows (-> 409 conflict) if the latest row is deleted or does not match base_updated_at.
 *   updated_at round-trips through JSON truncated to ms, so it is compared in ms (node-pg's Date drops sub-ms precision).
 * - created_at is always later than the source row (live picks the latest row by MAX(created_at)). current_timestamp, the
 *   transaction start time, could be older than the source row for a transaction that started before waiting on a lock.
 * - Only properties / tags / is_hidden / created_user_uid change. Structure (columns / ACL / structure_hash etc.) is copied as is.
 * When changing: never take ACL or structure values from the request.
 */
export const META_INSERT_SQL = `
INSERT INTO $T{tables_info} (
    uid, structure_hash, created_at, deleted_at, created_user_uid, properties, tags, type, table_type, table_schema, table_name,
    table_oid, columns, primary_columns, geom_columns, is_writable, has_live, live_uid, is_hidden, read_roles, write_roles, status,
    comment, schema_comment
)
SELECT uid, structure_hash, GREATEST(clock_timestamp(), t.created_at + interval '1 microsecond'), NULL, $3::text,
       $4::json, $5::text[], type, table_type, table_schema, table_name,
       table_oid, columns, primary_columns, geom_columns, is_writable, has_live, live_uid, $6::boolean, read_roles, write_roles, status,
       comment, schema_comment
FROM (
    SELECT DISTINCT ON (uid) *
    FROM $T{tables_info}
    WHERE uid = $1
    ORDER BY uid, created_at DESC, id DESC
) t
WHERE t.deleted_at IS NULL
  AND date_trunc('milliseconds', t.created_at) = date_trunc('milliseconds', $2::timestamptz)
RETURNING uid
`

const sameMillis = (a: Date, b: Date) => Math.trunc(a.getTime()) === Math.trunc(b.getTime())

/** Whether the live updated_at equals base_updated_at (compared in ms). */
export const IsSameBase = (target: MetaTarget, base: string) => sameMillis(new Date(target.updated_at), new Date(base))

/**
 * Validates and normalizes tags (shared by tables and layers): an array of strings, trimmed and deduplicated. Returns undefined
 * for empty, too long or too many tags (the caller answers invalid_tags), and null for no tags (same as a newly scanned table).
 */
export const NormalizeTags = (value: unknown): string[] | null | undefined => {
    if (!Array.isArray(value) || value.some(v => !_.isString(v))) { return undefined }
    const tags = _.uniq((value as string[]).map(v => v.trim()))
    if (tags.some(t => !t || t.length > TABLE_TAG_MAX_LENGTH) || tags.length > TABLE_TAGS_MAX) { return undefined }
    return _.isEmpty(tags) ? null : tags
}

const parseTags = (value: unknown): string[] | null => {
    const tags = NormalizeTags(value)
    if (tags === undefined) { throw new TableMetaError("invalid_tags") }
    return tags
}

/** Overview display per zoom ("on", "off", null = automatic). */
const parseOverview = (value: unknown): TableOverviewSetting | null => {
    if (value === null) { return null }
    if (!TABLE_OVERVIEW_SETTINGS.includes(value as TableOverviewSetting)) { throw new TableMetaError("invalid_overview") }
    return value as TableOverviewSetting
}

/**
 * Display name and group. Trimmed; empty or null gives null (the key is removed, falling back to the value from the comment).
 * Non-string non-null values and values that are too long raise the reason error.
 */
const parseDisplayText = (value: unknown, max: number, reason: TableMetaErrorReason): string | null => {
    if (value === null) { return null }
    if (!_.isString(value)) { throw new TableMetaError(reason) }
    const text = value.trim()
    if (text.length > max) { throw new TableMetaError(reason) }
    return text || null
}

/**
 * Column display names. Merged per key into the current names; an empty or null value removes the key.
 * Only column names in columns (as of the scan, the current version) are accepted. Old keys not in the current columns
 * (left after a column rename) are dropped here. Returns null when no names remain. Collected into a prototype-less object,
 * so a column named __proto__ cannot turn the assignment into a prototype change.
 */
const parseColumnLabels = (target: MetaTarget, value: unknown): Record<string, string> | null => {
    if (!_.isPlainObject(value)) { throw new TableMetaError("invalid_column_labels") }
    const names = (target.columns ?? []).map(c => c.name)
    const merged = ColumnLabelsOf(target.properties)
    for (const name of Object.keys(merged)) {
        if (!names.includes(name)) { delete merged[name] }
    }
    for (const [name, label] of Object.entries(value as Record<string, unknown>)) {
        if (!names.includes(name)) { throw new TableMetaError("invalid_column_labels") }
        const text = parseDisplayText(label, TABLE_LABEL_MAX_LENGTH, "invalid_column_labels")
        if (text) {
            merged[name] = text
        } else {
            delete merged[name]
        }
    }
    return _.isEmpty(merged) ? null : merged
}

/**
 * Column filter kinds (properties.column_filters). Like column_labels, merged per key into the current value; null removes the key.
 * Only column names in columns (current version) are accepted. Returns null when none remain.
 */
const parseColumnFilters = (target: MetaTarget, value: unknown): Record<string, string> | null => {
    if (!_.isPlainObject(value)) { throw new TableMetaError("invalid_column_filters") }
    const names = (target.columns ?? []).map(c => c.name)
    const merged: Record<string, string> = ColumnFiltersOf(target.properties)
    for (const name of Object.keys(merged)) {
        if (!names.includes(name)) { delete merged[name] }
    }
    for (const [name, kind] of Object.entries(value as Record<string, unknown>)) {
        if (!names.includes(name)) { throw new TableMetaError("invalid_column_filters") }
        if (kind === null) {
            delete merged[name]
        } else if ((TABLE_COLUMN_FILTER_KINDS as unknown[]).includes(kind)) {
            merged[name] = kind as string
        } else {
            throw new TableMetaError("invalid_column_filters")
        }
    }
    return _.isEmpty(merged) ? null : merged
}

/** Sets key in properties to value (null removes the key). Stays null if properties was null and the result is empty. */
const withProperty = (target: MetaTarget, properties: Record<string, unknown> | null, key: string, value: unknown) => {
    const rest = _.omit(properties ?? {}, [key]) as Record<string, unknown>
    const merged = value !== null ? { ...rest, [key]: value } : rest
    return _.isEmpty(merged) && target.properties === null ? null : merged
}

const parseKeyColumns = (target: MetaTarget, value: unknown): string[] | null => {
    if (!KEY_COLUMNS_TABLE_TYPES.includes(target.table_type)) {
        throw new TableMetaError("key_columns_not_view")
    }
    if (value === null) {
        return null
    }
    if (!Array.isArray(value) || _.isEmpty(value) || value.length > TABLE_KEY_COLUMNS_MAX || value.some(v => !_.isString(v))) {
        throw new TableMetaError("invalid_key_columns")
    }
    const names = (target.columns ?? []).map(c => c.name)
    const keys = value as string[]
    // Only column names in columns (as of the scan). The rows API uses key_columns under the same condition.
    if (_.uniq(keys).length !== keys.length || keys.some(k => !names.includes(k))) {
        throw new TableMetaError("invalid_key_columns")
    }
    return keys
}

/**
 * Validates the body and returns the values to insert, or null when nothing changes (so the log does not grow).
 * Throws TableMetaError for invalid input.
 */
export const ResolveMetaUpdate = (target: MetaTarget, body: unknown): { base: string; values: MetaValues | null } => {
    if (!_.isPlainObject(body)) {
        throw new TableMetaError("invalid_body")
    }
    const input = body as Partial<Record<keyof TableMetaUpdate, unknown>>
    const keys = Object.keys(input)
    if (keys.some(k => !BODY_KEYS.includes(k)) || !UPDATE_KEYS.some(k => keys.includes(k))) {
        throw new TableMetaError("invalid_body")
    }
    if (!_.isString(input.base_updated_at) || Number.isNaN(new Date(input.base_updated_at).getTime())) {
        throw new TableMetaError("invalid_body")
    }
    if ("is_hidden" in input && !_.isBoolean(input.is_hidden)) {
        throw new TableMetaError("invalid_body")
    }

    const current: MetaValues = {
        properties: target.properties,
        tags: _.isEmpty(target.tags) ? null : target.tags,
        is_hidden: target.is_hidden === true,
    }
    const next: MetaValues = { ...current }
    if ("tags" in input) {
        next.tags = parseTags(input.tags)
    }
    if ("is_hidden" in input) {
        next.is_hidden = input.is_hidden as boolean
    }
    if ("key_columns" in input) {
        const keyColumns = parseKeyColumns(target, input.key_columns)
        // Other keys in properties are kept. Clearing removes the key_columns key.
        const rest = _.omit(target.properties ?? {}, ["key_columns"]) as Record<string, unknown>
        const merged = keyColumns ? { ...rest, key_columns: keyColumns } : rest
        next.properties = _.isEmpty(merged) && target.properties === null ? null : merged
    }
    if ("overview" in input) {
        // Overview display per zoom. Back to automatic (null) removes the key. If sent with key_columns, applied on top of that result.
        const overview = parseOverview(input.overview)
        const rest = _.omit(next.properties ?? {}, ["overview"]) as Record<string, unknown>
        const merged = overview ? { ...rest, overview } : rest
        next.properties = _.isEmpty(merged) && target.properties === null ? null : merged
    }
    if ("label" in input) {
        next.properties = withProperty(target, next.properties, "label", parseDisplayText(input.label, TABLE_LABEL_MAX_LENGTH, "invalid_label"))
    }
    if ("group" in input) {
        next.properties = withProperty(target, next.properties, "group", parseDisplayText(input.group, TABLE_GROUP_MAX_LENGTH, "invalid_group"))
    }
    if ("column_labels" in input) {
        next.properties = withProperty(target, next.properties, "column_labels", parseColumnLabels(target, input.column_labels))
    }
    if ("column_filters" in input) {
        next.properties = withProperty(target, next.properties, "column_filters", parseColumnFilters(target, input.column_filters))
    }
    return {
        base: input.base_updated_at,
        values: _.isEqual(next, current) ? null : next,
    }
}
