// Small, reversible write tools (confirm: "two_step").
//
// The first call (without confirm) is a dry run: it changes nothing and returns what would change and how (current values, counts).
// The second call (confirm: true) runs it. The AI allows the second call after the user answers in the conversation; the tools add no
// button of their own (the in-app chat additionally asks for the user's button in strict mode, through beforeRun).
// Optimistic lock values (base_updated_at etc.) are returned by the dry run and passed back in the second call (if someone else
// changed the data after the dry run, the API returns 409).
// SECURITY (authorization): each only calls the usual API with the usual permissions. The dry-run diff is built on the tool side;
// the API has no dry-run mode.

import { AbsoluteViewUrl, ViewUrl } from "../../helpers/view_url"
import { ColumnLabelsOf } from "../../helpers/kz_comment"
import type { ImportRecord } from "../../types/import"
import { IMPORT_COLUMNS, IMPORT_FINISHED_STATUSES } from "../../types/import"
import { LAYER_NAME_MAX_LENGTH, type Layer, type LayerCreateRequest, type LayerDuplicateRequest } from "../../types/layers"
import type { MapSettings } from "../../types/map"
import { MAP_HIDDEN_LAYER_PREFIX, MAP_MAX_LAYERS, type MapCreateRequest, type MapDoc, type MapLayerItem, type MapUpdateRequest, type MapViewState } from "../../types/maps"
import { QUERY_SQL_MAX_LENGTH, type QueryLayer } from "../../types/queries"
import {
    ColumnFiltersOf, IsTruncatedCell, TABLE_COLUMN_FILTER_KINDS, TABLE_GROUP_MAX_LENGTH, TABLE_LABEL_MAX_LENGTH,
    type RowChanges, type TableColumnFilterKind, type RowChangesResult, type TableDetail, type TableRefreshStatus, type TableRowDetail, type TableRowGeom, type TablesScanResult,
} from "../../types/tables"
import { CallApi, CallApiFirst, PathSegment } from "./api_caller"
import { LimitCell } from "./limit"
import { StableJson } from "./stable_json"
import { AiToolFailure, type AiSchemaObject, type AiSchemaValue, type AiTool, type AiToolContext, type AiToolResult } from "./types"

/** Maximum rows edit_rows can change at once (inserts + updates + deletes). More would need a rows draft (not implemented yet) */
export const AI_EDIT_ROWS_MAX = 20

const url = (ctx: AiToolContext, path: string) => AbsoluteViewUrl(ctx.origin, path)
const badInput = (message: string) => new AiToolFailure(400, "invalid_input", message)

/** Property added to two_step tool input (RunAiTool takes it out as ctx.confirmed; it is not passed to the tool's run) */
export const CONFIRM_PROPERTY: AiSchemaValue = {
    type: "boolean",
    description: "Omit (or false) for a dry run that changes nothing and returns what would change. "
        + "true performs the change: only after you have shown the dry run to the user and they agreed.",
}

/** Preview token passed in two_step's second call (RunAiTool adds it to the dry-run result and checks it on the second call) */
export const PREVIEW_TOKEN_PROPERTY: AiSchemaValue = {
    type: "string",
    description: "The preview_token returned by the dry run. Required with confirm: true; the input must be the same as in that dry run.",
}

const twoStepSchema = (properties: Record<string, AiSchemaValue>, required: string[] = []): AiSchemaObject =>
    ({ type: "object", properties: { ...properties, confirm: CONFIRM_PROPERTY, preview_token: PREVIEW_TOKEN_PROPERTY }, ...(required.length ? { required } : {}) })

const DRY_RUN_NEXT = "Nothing was changed. Show this to the user; if they agree, call again with the same input, this preview_token and confirm: true."

/** Dry-run result (value carries dry_run: true and what to do next) */
const dryRun = <O extends object>(value: O, rest: Omit<AiToolResult<unknown>, "value"> = {}): AiToolResult<O & { dry_run: true, next: string }> =>
    ({ value: { dry_run: true, ...value, next: DRY_RUN_NEXT }, ...rest })

// ------------------------------------------------------------------ row edits

/** Cell value. value is the text form of the column type (PG casts it), is_null: true is NULL. Exactly one of them */
type CellInput = { column: string, value?: string, is_null?: boolean }
type EditRowsInput = {
    uid: string
    inserts?: { values: CellInput[] }[]
    updates?: { key: string[], set: CellInput[], old: CellInput[] }[]
    deletes?: { key: string[] }[]
}

const cellSchema: AiSchemaValue = {
    type: "object",
    properties: {
        column: { type: "string" },
        value: {
            type: "string",
            description: "The value as text; PostgreSQL casts it to the column type. For json/jsonb columns, JSON text. "
                + "For geometry columns, a GeoJSON geometry in EPSG:4326 as JSON text; in `old`, the `current_hash` from the dry run.",
        },
        is_null: { type: "boolean", description: "true for NULL (then omit value)." },
    },
    required: ["column"],
}
const keySchema: AiSchemaValue = {
    type: "array",
    description: "Values of the table's key columns (describe_table edit_key_columns), in that order, as text.",
    items: { type: "string" },
}

/**
 * Key columns that identify a row (same as the API's decideKey). kz_uid for an append table's _live (with append_edit; edits add
 * versions to the base), the primary key otherwise. _live has empty primary_columns, so without this _live could not be edited.
 * Empty for an append base table (with live_uid): editing it is not allowed because versions would be rewritten in place.
 */
export const EditKeyColumns = (t: TableDetail): string[] =>
    t.live_uid ? [] : t.append_edit ? [IMPORT_COLUMNS.uid] : t.primary_columns ?? []

/** Geometry hash (hash of GET /tables/:uid/rows/:key/geom/:column; md5 in hex). Passed in update's old */
const GEOM_HASH_RE = /^[0-9a-f]{32}$/

/**
 * Cell value for the API (json columns: a JSON value; geometry columns: a GeoJSON geometry in 4326, a hash in old; others: a string or null).
 * The API checks the geometry itself (type, vertex count, coordinates); geometries come as GeoJSON, as in row editing on screen.
 */
const cellValue = (column: string, c: CellInput, types: Map<string, string>, geom: boolean, asOld: boolean): unknown => {
    if (c.is_null === true) {
        if (c.value !== undefined) { throw badInput(`${column}: give either value or is_null, not both.`) }
        return null
    }
    if (c.value === undefined) { throw badInput(`${column}: value or is_null is required.`) }
    if (geom && asOld) {
        if (!GEOM_HASH_RE.test(c.value)) { throw badInput(`${column}: old of a geometry column is the current_hash from the dry run.`) }
        return c.value
    }
    if (geom) {
        let g: unknown
        try {
            g = JSON.parse(c.value)
        } catch {
            g = undefined
        }
        if (!g || typeof g !== "object" || Array.isArray(g) || typeof (g as { type?: unknown }).type !== "string") {
            throw badInput(`${column}: value must be a GeoJSON geometry (EPSG:4326) as JSON text.`)
        }
        return g
    }
    if (["json", "jsonb"].includes(types.get(column) ?? "")) {
        try {
            return JSON.parse(c.value)
        } catch {
            throw badInput(`${column}: value must be JSON text for a ${types.get(column)} column.`)
        }
    }
    return c.value
}

/** List of cells -> column name -> value. Unknown or duplicate columns are input errors. asOld is update's old (hashes for geometry columns) */
const cellsToRecord = (cells: CellInput[], detail: TableDetail, where: string, asOld = false): Record<string, unknown> => {
    const types = new Map((detail.columns ?? []).map(c => [c.name, c.type]))
    const geoms = (detail.geom_columns ?? []).map(g => g.name)
    const out: Record<string, unknown> = {}
    for (const c of cells) {
        if (!types.has(c.column)) { throw badInput(`${where}: unknown column ${c.column}.`) }
        if (Object.hasOwn(out, c.column)) { throw badInput(`${where}: column ${c.column} is given twice.`) }
        out[c.column] = cellValue(c.column, c, types, geoms.includes(c.column), asOld)
    }
    return out
}

/** Text for comparing the current value with old (API row values are numbers, booleans or JSON values; long strings are cut by the API and cannot be compared: null) */
const textOf = (v: unknown): string | null | undefined => {
    if (v === null || v === undefined) { return null }
    if (IsTruncatedCell(v)) { return undefined }
    if (typeof v === "string") { return v }
    if (typeof v === "number" || typeof v === "boolean") { return String(v) }
    return JSON.stringify(v)
}

/** New geometry shown to the AI (type and vertex count only; coordinates are long) */
const geomSummary = (g: unknown): unknown => {
    if (g === null) { return null }
    const count = (v: unknown): number => Array.isArray(v) ? (typeof v[0] === "number" ? 1 : v.reduce((n: number, x) => n + count(x), 0)) : 0
    return { geometry: (g as { type: string }).type, points: count((g as { coordinates?: unknown }).coordinates) }
}

const sameText = (current: unknown, old: unknown): boolean | null => {
    const now = textOf(current)
    if (now === undefined) { return null }
    if (old === null) { return now === null }
    // json and jsonb columns are compared by contents (key order or whitespace must not make them differ; matches PG's comparison).
    // If old is not valid JSON it cannot be compared (null)
    if (current !== null && typeof current === "object") {
        try {
            return StableJson(current) === StableJson(typeof old === "string" ? JSON.parse(old) : old)
        } catch {
            return null
        }
    }
    return now === (typeof old === "string" ? old : JSON.stringify(old))
}

export const editRows: AiTool<EditRowsInput> = {
    name: "edit_rows",
    description: [
        `Insert, update or delete a few rows of a table (at most ${AI_EDIT_ROWS_MAX} in total per call) with the current role.`,
        "Two steps: first call without `confirm` (dry run: nothing changes; returns each target row's current values, the changes and whether `old` still matches),",
        "show that to the user, then call again with the same input, its `preview_token` and confirm: true.",
        "Rows are identified by `key`: the values of the key columns (describe_table edit_key_columns) as text.",
        "Row history: only tables imported by kazamap with history (describe_table `row_history: true`, a `_live` materialized view) keep versions;",
        "editing one adds a version (key is kz_uid), and the user can revert it from the row history in the kazamap UI.",
        "For the base table of such a pair (describe_table `live_uid`), edit the `_live` (that uid) instead; the base itself fails with not_writable.",
        "Other tables are changed in place and have no row history, so say so to the user before confirming.",
        "For updates, `old` must give the values you read for the same columns as `set` (from get_rows); if the row changed since, the edit fails with conflict (409).",
        "Deletes take no `old`: a row changed by someone after the dry run is still deleted.",
        "Geometry columns take a GeoJSON geometry in EPSG:4326 (JSON text); for updates their `old` is the `current_hash` from the dry run",
        "(so run the dry run first). Tables without key columns, views and other materialized views fail with not_writable.",
        "This sends the current row values to the AI provider.",
        `For more than ${AI_EDIT_ROWS_MAX} rows, use draft_sql and let the user run it in the UI.`,
    ].join(" "),
    inputSchema: twoStepSchema({
        uid: { type: "string", description: "Table uid from list_tables." },
        inserts: { type: "array", items: { type: "object", properties: { values: { type: "array", items: cellSchema } }, required: ["values"] } },
        updates: {
            type: "array",
            items: {
                type: "object",
                properties: { key: keySchema, set: { type: "array", items: cellSchema }, old: { type: "array", items: cellSchema } },
                required: ["key", "set", "old"],
            },
        },
        deletes: { type: "array", items: { type: "object", properties: { key: keySchema }, required: ["key"] } },
    }, ["uid"]),
    confirm: "two_step",
    sends: "rows",
    // old is filled in after seeing the dry run (current_hash etc.), so it is left out of the dry-run / run comparison
    previewKey: ({ updates, ...rest }) => ({ ...rest, ...(updates ? { updates: updates.map(({ old: _old, ...u }) => u) } : {}) }),
    run: async (ctx, { uid, inserts = [], updates = [], deletes = [] }) => {
        const total = inserts.length + updates.length + deletes.length
        if (total === 0) { throw badInput("Give at least one of inserts, updates or deletes.") }
        if (total > AI_EDIT_ROWS_MAX) { throw badInput(`At most ${AI_EDIT_ROWS_MAX} rows per call; use draft_sql for more.`) }
        const detail = await CallApiFirst<TableDetail>(ctx.api, "GET", `/tables/${PathSegment(uid)}`)
        // Editing an append base table would rewrite versions in place and break the history (an immutable log). Versions must be added through _live
        if (detail.live_uid) {
            throw new AiToolFailure(400, "not_writable", `This is the base table of a table with row history; edit its _live (uid ${detail.live_uid}) instead.`)
        }
        const keyColumns = EditKeyColumns(detail)
        const keyLength = keyColumns.length
        if (!keyLength) { throw new AiToolFailure(400, "not_writable", "The table has no primary key; rows cannot be edited.") }
        const keyOf = (key: string[], where: string) => {
            if (key.length !== keyLength) { throw badInput(`${where}: key needs ${keyLength} value(s) (${keyColumns.join(", ")}).`) }
            return JSON.stringify(key)
        }
        const changes: RowChanges = {
            inserts: inserts.map((r, i) => ({ values: cellsToRecord(r.values, detail, `inserts[${i}]`) })),
            updates: updates.map((r, i) => {
                const set = cellsToRecord(r.set, detail, `updates[${i}].set`)
                const old = cellsToRecord(r.old, detail, `updates[${i}].old`, true)
                const missing = Object.keys(set).filter(c => !Object.hasOwn(old, c))
                if (missing.length) { throw badInput(`updates[${i}].old needs the values you read for ${missing.join(", ")}.`) }
                if (!Object.keys(set).length) { throw badInput(`updates[${i}].set is empty.`) }
                return { key: keyOf(r.key, `updates[${i}]`), set, old: Object.fromEntries(Object.keys(set).map(c => [c, old[c]])) }
            }),
            deletes: deletes.map((r, i) => ({ key: keyOf(r.key, `deletes[${i}]`) })),
        }
        const open_url = url(ctx, ViewUrl("table", detail.uid))

        if (!ctx.confirmed) {
            /** The current row (null if not visible or deleted) */
            const current = async (key: string) => {
                try {
                    const r = await CallApiFirst<TableRowDetail>(ctx.api, "GET", `/tables/${PathSegment(detail.uid)}/rows/${PathSegment(key)}`)
                    return Object.fromEntries(r.columns.map((c, i) => [c, r.row[i]]))
                } catch (e) {
                    if (e instanceof AiToolFailure && e.status === 404) { return null }
                    throw e
                }
            }
            const geoms = (detail.geom_columns ?? []).map(g => g.name)
            /** Hash of the current geometry (to pass in update's old). For non-editable geometries (Z, M, no SRID, too many vertices) the reason */
            const currentGeom = async (key: string, column: string) => {
                try {
                    const g = await CallApiFirst<TableRowGeom>(ctx.api, "GET", `/tables/${PathSegment(detail.uid)}/rows/${PathSegment(key)}/geom/${PathSegment(column)}`)
                    return { current_hash: g.hash }
                } catch (e) {
                    if (e instanceof AiToolFailure && [400, 413].includes(e.status)) { return { geom_error: e.reason } }
                    throw e
                }
            }
            let rowsRead = 0
            const updated: unknown[] = []
            for (const u of changes.updates!) {
                const row = await current(u.key)
                if (row) { rowsRead++ }
                const cols: unknown[] = []
                for (const c of Object.keys(u.set)) {
                    if (!geoms.includes(c)) {
                        // false means the second call will be a conflict. null: a long value that cannot be compared
                        cols.push({ column: c, current: row ? LimitCell(row[c]) : null, new: LimitCell(u.set[c]), old_matches: row ? sameText(row[c], u.old[c]) : false })
                        continue
                    }
                    const g = row && row[c] !== null ? await currentGeom(u.key, c) : { current_hash: null }
                    cols.push({
                        column: c,
                        current: row ? LimitCell(row[c]) : null,
                        new: geomSummary(u.set[c]),
                        ...g,
                        old_matches: row && "current_hash" in g ? g.current_hash === u.old[c] : false,
                    })
                }
                updated.push({ key: JSON.parse(u.key), found: !!row, changes: cols })
            }
            const deleted: unknown[] = []
            for (const d of changes.deletes!) {
                const row = await current(d.key)
                if (row) { rowsRead++ }
                deleted.push({ key: JSON.parse(d.key), found: !!row, ...(row ? { current: Object.fromEntries(Object.entries(row).map(([k, v]) => [k, LimitCell(v)])) } : {}) })
            }
            return dryRun({
                table: `${detail.table_schema}.${detail.table_name}`,
                privileges: detail.privileges,
                inserts: changes.inserts!.map(i => Object.fromEntries(Object.entries(i.values).map(([k, v]) => [k, (detail.geom_columns ?? []).some(g => g.name === k) ? geomSummary(v) : LimitCell(v)]))),
                updates: updated,
                deletes: deleted,
            }, { open_url, rows_sent: rowsRead })
        }

        const result = await CallApiFirst<RowChangesResult>(ctx.api, "POST", `/tables/${PathSegment(detail.uid)}/rows`, { body: changes })
        return {
            value: {
                inserted: result.inserted,
                updated: result.updated,
                deleted: result.deleted,
                inserted_keys: result.inserted_keys.map(k => JSON.parse(k)),
            },
            open_url,
        }
    },
}

// ------------------------------------------------------------------ table metadata

type TableMetaInput = {
    uid: string, tags?: string[], is_hidden?: boolean, key_columns?: string[], clear_key_columns?: boolean,
    label?: string, group?: string, column_labels?: { column: string, label: string }[],
    column_filters?: { column: string, filter: TableColumnFilterKind | "default" }[], base_updated_at?: string,
}

const metaOf = (t: TableDetail) => ({
    tags: t.tags ?? [],
    is_hidden: t.is_hidden === true,
    key_columns: Array.isArray(t.properties?.key_columns) ? t.properties.key_columns : null,
    // kazamap's display name. Values from kz[...] in the comment are seen in describe_table's display_name
    label: typeof t.properties?.label === "string" ? t.properties.label : null,
    group: typeof t.properties?.group === "string" ? t.properties.group : null,
    column_labels: ColumnLabelsOf(t.properties),
    column_filters: ColumnFiltersOf(t.properties),
})

export const updateTableMeta: AiTool<TableMetaInput> = {
    name: "update_table_meta",
    description: [
        "Change kazamap's metadata of a table: tags, the hidden flag, key columns (views only; used to identify rows),",
        "the display name (`label`), the group (`group`), display names of columns (`column_labels`)",
        "or how the grid's filter row filters text columns (`column_filters`: `select` picks from the column's values, `search` is a partial match; `default` is `search`).",
        "kazamap's names take precedence over `kz[group,name]` in the database comments, which kazamap never changes.",
        "This does not change the database itself. Needs the right to edit the table's metadata.",
        "Two steps: first call without `confirm` (dry run: returns the current values and `base_updated_at`), show the change to the user,",
        "then call again with the same input, `base_updated_at` and `preview_token` from the dry run and confirm: true.",
        "`tags` replaces all tags (empty array removes them). `clear_key_columns: true` removes key columns.",
        "An empty string for `label`, `group` or a `column_labels` label removes it (the comment's name, if any, shows again);",
        "`column_labels` and `column_filters` change only the given columns.",
    ].join(" "),
    inputSchema: twoStepSchema({
        uid: { type: "string", description: "Table uid from list_tables." },
        tags: { type: "array", items: { type: "string" }, description: "The new set of tags." },
        is_hidden: { type: "boolean" },
        key_columns: { type: "array", items: { type: "string" }, description: "Views only." },
        clear_key_columns: { type: "boolean", description: "Remove the key columns." },
        label: { type: "string", description: `Display name of the table (at most ${TABLE_LABEL_MAX_LENGTH} characters). Empty removes it.` },
        group: { type: "string", description: `Group of the table (at most ${TABLE_GROUP_MAX_LENGTH} characters). Empty removes it.` },
        column_labels: {
            type: "array",
            description: `Display names of columns (at most ${TABLE_LABEL_MAX_LENGTH} characters). An empty label removes it.`,
            items: {
                type: "object",
                properties: { column: { type: "string", description: "Column name from describe_table." }, label: { type: "string" } },
                required: ["column", "label"],
            },
        },
        column_filters: {
            type: "array",
            description: "How the filter row filters text columns. Numbers, booleans and dates keep their own inputs.",
            items: {
                type: "object",
                properties: {
                    column: { type: "string", description: "Column name from describe_table." },
                    filter: { type: "string", enum: [...TABLE_COLUMN_FILTER_KINDS, "default"] },
                },
                required: ["column", "filter"],
            },
        },
        base_updated_at: { type: "string", description: "From the dry run. Required with confirm: true." },
    }, ["uid"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { uid, tags, is_hidden, key_columns, clear_key_columns, label, group, column_labels, column_filters, base_updated_at }) => {
        if (key_columns && clear_key_columns) { throw badInput("Give either key_columns or clear_key_columns.") }
        const change = {
            ...(tags ? { tags } : {}),
            ...(is_hidden !== undefined ? { is_hidden } : {}),
            ...(key_columns ? { key_columns } : clear_key_columns ? { key_columns: null } : {}),
            ...(label !== undefined ? { label } : {}),
            ...(group !== undefined ? { group } : {}),
            ...(column_labels?.length ? { column_labels: Object.fromEntries(column_labels.map(c => [c.column, c.label])) } : {}),
            ...(column_filters?.length ? { column_filters: Object.fromEntries(column_filters.map(c => [c.column, c.filter === "default" ? null : c.filter])) } : {}),
        }
        if (!Object.keys(change).length) { throw badInput("Nothing to change.") }
        const detail = await CallApiFirst<TableDetail>(ctx.api, "GET", `/tables/${PathSegment(uid)}`)
        const open_url = url(ctx, ViewUrl("table", detail.uid))
        if (!ctx.confirmed) {
            return dryRun({
                table: `${detail.table_schema}.${detail.table_name}`,
                current: metaOf(detail),
                change,
                can_edit_meta: detail.can_edit_meta,
                base_updated_at: detail.updated_at,
            }, { open_url })
        }
        if (!base_updated_at) { throw badInput("base_updated_at from the dry run is required with confirm: true.") }
        const after = await CallApiFirst<TableDetail>(ctx.api, "PUT", `/tables/${PathSegment(detail.uid)}`, { body: { base_updated_at, ...change } })
        return { value: { updated: true, ...metaOf(after) }, open_url }
    },
}

// ------------------------------------------------------------------ layer names

export const renameLayer: AiTool<{ uid: string, name: string, base_updated_at?: string }> = {
    name: "rename_layer",
    description: [
        "Rename a layer (its display name only; the data, style and tile URL do not change; use draft_style for the style). Needs to be the layer's owner, an admin, or a user it was shared with for editing (`access: edit` in list_layers).",
        "Two steps: first call without `confirm` (dry run: returns the current name and `base_updated_at`), show it to the user,",
        "then call again with the same input, `base_updated_at` and `preview_token` from the dry run and confirm: true.",
    ].join(" "),
    inputSchema: twoStepSchema({
        uid: { type: "string", description: "Layer uid from list_layers." },
        name: { type: "string", description: "The new display name." },
        base_updated_at: { type: "string", description: "From the dry run. Required with confirm: true." },
    }, ["uid", "name"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { uid, name, base_updated_at }) => {
        if (!name.trim()) { throw badInput("name is empty.") }
        const layer = await CallApiFirst<Layer>(ctx.api, "GET", `/layers/${PathSegment(uid)}`)
        const open_url = url(ctx, ViewUrl("layer", layer.uid))
        if (!ctx.confirmed) {
            return dryRun({ current_name: layer.name, new_name: name, base_updated_at: layer.updated_at }, { open_url })
        }
        if (!base_updated_at) { throw badInput("base_updated_at from the dry run is required with confirm: true.") }
        const after = await CallApiFirst<Layer>(ctx.api, "PUT", `/layers/${PathSegment(layer.uid)}`, { body: { base_created_at: base_updated_at, name } })
        return { value: { uid: after.uid, name: after.name }, open_url }
    },
}

// ------------------------------------------------------------------ canceling imports

export const cancelImport: AiTool<{ id: string }> = {
    name: "cancel_import",
    description: [
        "Cancel an import that is queued or running (from list_imports). It can be run again later from the UI; nothing already written is removed by this tool.",
        "Two steps: first call without `confirm` (dry run: returns the import's status), then call again with the same input, its `preview_token` and confirm: true after the user agrees.",
        "Finished imports fail with already_finished.",
    ].join(" "),
    inputSchema: twoStepSchema({ id: { type: "string", description: "Import id from list_imports." } }, ["id"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { id }) => {
        const record = await CallApiFirst<ImportRecord>(ctx.api, "GET", `/imports/${PathSegment(id)}`)
        const open_url = url(ctx, ViewUrl("import_job", record.uid))
        if (IMPORT_FINISHED_STATUSES.includes(record.status)) {
            throw new AiToolFailure(409, "already_finished", `The import has already finished (${record.status}).`)
        }
        if (!ctx.confirmed) {
            return dryRun({ id: record.uid, status: record.status }, { open_url })
        }
        const after = await CallApiFirst<ImportRecord>(ctx.api, "DELETE", `/imports/${PathSegment(record.uid)}`)
        // For running imports the worker is only notified (status stays running; check get_import for canceled)
        return { value: { id: after.uid, status: after.status }, open_url }
    },
}

// ------------------------------------------------------------------ materialized view REFRESH and scans

export const refreshTable: AiTool<{ uid: string }> = {
    name: "refresh_table",
    description: [
        "Refresh a materialized view (REFRESH MATERIALIZED VIEW, concurrently when possible) with the current role. It runs in the background and may take long.",
        "Two steps: first call without `confirm` (dry run: returns the table type and the last refresh status), then call again with the same input, its `preview_token` and confirm: true after the user agrees.",
        "Calling without `confirm` later shows the progress (`refresh.status`).",
    ].join(" "),
    inputSchema: twoStepSchema({ uid: { type: "string", description: "Table uid of a materialized view." } }, ["uid"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { uid }) => {
        const detail = await CallApiFirst<TableDetail>(ctx.api, "GET", `/tables/${PathSegment(uid)}`)
        const open_url = url(ctx, ViewUrl("table", detail.uid))
        if (detail.table_type !== "mview") {
            throw new AiToolFailure(400, "not_mview", "Only materialized views can be refreshed.")
        }
        if (!ctx.confirmed) {
            const status = await CallApiFirst<TableRefreshStatus>(ctx.api, "GET", `/tables/${PathSegment(detail.uid)}/refresh`)
            return dryRun({ table: `${detail.table_schema}.${detail.table_name}`, refresh: status }, { open_url })
        }
        const status = await CallApiFirst<TableRefreshStatus>(ctx.api, "POST", `/tables/${PathSegment(detail.uid)}/refresh`)
        return { value: { refresh: status }, open_url }
    },
}

export const scanTables: AiTool<Record<string, never>> = {
    name: "scan_tables",
    description: [
        "Re-scan the database catalog so that tables created or changed outside kazamap appear in list_tables (kazamap's own catalog only; the database is not changed).",
        "Two steps: first call without `confirm` (dry run), then call again with the same input, its `preview_token` and confirm: true after the user agrees.",
    ].join(" "),
    inputSchema: twoStepSchema({}),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx) => {
        if (!ctx.confirmed) {
            return dryRun({ action: "scan the database catalog for tables, views and materialized views the current role can read" }, { open_url: url(ctx, ViewUrl("tables")) })
        }
        const result = await CallApiFirst<TablesScanResult>(ctx.api, "POST", "/tables/scan")
        return { value: result, open_url: url(ctx, ViewUrl("tables")) }
    },
}

// ------------------------------------------------------------------ query layers

type QueryLayerInput = { name: string, sql: string, geom_column: number, table_uid?: string }

export const saveQueryLayer: AiTool<QueryLayerInput> = {
    name: "save_query_layer",
    description: [
        "Save a read-only SQL query as a map layer (served as vector tiles by kazamap). The layer can be deleted later in the UI; change its style with get_layer and draft_style.",
        "`geom_column` is the 0-based position of the geometry column in the query result.",
        "Two steps: first call without `confirm` (dry run: checks the SQL syntax), then call again with the same input, its `preview_token` and confirm: true after the user agrees.",
        "`open_url` opens the layer in the kazamap UI.",
    ].join(" "),
    inputSchema: twoStepSchema({
        name: { type: "string", description: "Display name of the layer." },
        sql: { type: "string", description: "A single SELECT statement that returns a geometry column." },
        geom_column: { type: "integer", description: "0-based position of the geometry column in the result." },
        table_uid: { type: "string", description: "The main table of the query (optional, for the UI)." },
    }, ["name", "sql", "geom_column"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { name, sql, geom_column, table_uid }) => {
        if (!name.trim()) { throw badInput("name is empty.") }
        if (sql.length > QUERY_SQL_MAX_LENGTH) { throw badInput(`sql is longer than ${QUERY_SQL_MAX_LENGTH} characters.`) }
        if (geom_column < 0) { throw badInput("geom_column must be 0 or more.") }
        if (!ctx.confirmed) {
            const parsed = await CallApiFirst<{ ok: boolean, checked: boolean }>(ctx.api, "POST", "/queries/parse", { body: { sql } })
            return dryRun({ name, geom_column, syntax_checked: parsed.checked })
        }
        const layer = await CallApiFirst<QueryLayer>(ctx.api, "POST", "/queries/layer", { body: { name, sql, geom_column, ...(table_uid ? { table_uid } : {}) } })
        // SECURITY (data sent to the AI): tile_url is not passed (a hard-to-guess URL; tiles are served without authentication)
        return { value: { uid: layer.uid, name: layer.name, geom_column: layer.geom_column, srid: layer.srid }, open_url: url(ctx, ViewUrl("layer", layer.uid)) }
    },
}

// ------------------------------------------------------------------ layers

/** Layer summary returned to the AI (tile_url is not passed) */
const layerSummary = (l: Layer) => ({ uid: l.uid, name: l.name, source: l.source.kind, geom_column: l.geom_column, geom_type: l.geom_type, tags: l.tags })

const checkName = (name: string | undefined, what = "name") => {
    if (name === undefined) { return }
    if (!name.trim()) { throw badInput(`${what} is empty.`) }
    if (name.trim().length > LAYER_NAME_MAX_LENGTH) { throw badInput(`${what} is longer than ${LAYER_NAME_MAX_LENGTH} characters.`) }
}

export const createLayer: AiTool<{ table_uid: string, geom_column?: string, name?: string }> = {
    name: "create_layer",
    description: [
        "Create a map layer that draws a table (served as vector tiles by kazamap) with the current role. It starts with the default style;",
        "change it with get_layer and draft_style, and place it on a map with update_map or create_map. The layer can be deleted later (delete_layer).",
        "`geom_column` is the geometry column (describe_table geom_columns); it may be omitted when the table has only one. `name` defaults to the table's display name.",
        "Two steps: first call without `confirm` (dry run: returns the table, the geometry column and the name), then call again with the same input, its `preview_token` and confirm: true after the user agrees.",
        "For a layer from a SQL query, use save_query_layer.",
    ].join(" "),
    inputSchema: twoStepSchema({
        table_uid: { type: "string", description: "Table uid from list_tables." },
        geom_column: { type: "string", description: "Name of the geometry column." },
        name: { type: "string", description: `Display name of the layer (at most ${LAYER_NAME_MAX_LENGTH} characters).` },
    }, ["table_uid"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { table_uid, geom_column, name }) => {
        checkName(name)
        const detail = await CallApiFirst<TableDetail>(ctx.api, "GET", `/tables/${PathSegment(table_uid)}`)
        const geoms = detail.geom_columns ?? []
        if (!geoms.length) { throw new AiToolFailure(400, "no_geometry", "The table has no geometry column.") }
        const geom = geom_column ? geoms.find(g => g.name === geom_column) : geoms.length === 1 ? geoms[0] : undefined
        if (!geom) {
            throw badInput(geom_column ? `Unknown geometry column ${geom_column}; use one of ${geoms.map(g => g.name).join(", ")}.`
                : `The table has several geometry columns; give geom_column (${geoms.map(g => g.name).join(", ")}).`)
        }
        const label = typeof detail.properties?.label === "string" && detail.properties.label.trim() ? detail.properties.label.trim() : detail.table_name
        const layerName = (name ?? label).trim().slice(0, LAYER_NAME_MAX_LENGTH)
        if (!ctx.confirmed) {
            return dryRun({
                table: `${detail.table_schema}.${detail.table_name}`,
                geom_column: geom.name,
                geom_type: geom.geom_type,
                name: layerName,
            }, { open_url: url(ctx, ViewUrl("table", detail.uid)) })
        }
        const body: LayerCreateRequest = { name: layerName, source: { kind: "table", table_uid: detail.uid, geom_column: geom.name } }
        const layer = await CallApiFirst<Layer>(ctx.api, "POST", "/layers", { body })
        return { value: layerSummary(layer), open_url: url(ctx, ViewUrl("layer", layer.uid)) }
    },
}

export const updateLayerTags: AiTool<{ uid: string, tags: string[], base_updated_at?: string }> = {
    name: "update_layer_tags",
    description: [
        "Replace the tags of a layer (used to filter the layer list; an empty array removes them). Needs to be the layer's owner, an admin, or a user it was shared with for editing.",
        "Two steps: first call without `confirm` (dry run: returns the current tags and `base_updated_at`), show it to the user,",
        "then call again with the same input, `base_updated_at` and `preview_token` from the dry run and confirm: true.",
    ].join(" "),
    inputSchema: twoStepSchema({
        uid: { type: "string", description: "Layer uid from list_layers." },
        tags: { type: "array", items: { type: "string" }, description: "The new set of tags." },
        base_updated_at: { type: "string", description: "From the dry run. Required with confirm: true." },
    }, ["uid", "tags"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { uid, tags, base_updated_at }) => {
        const layer = await CallApiFirst<Layer>(ctx.api, "GET", `/layers/${PathSegment(uid)}`)
        const open_url = url(ctx, ViewUrl("layer", layer.uid))
        if (!ctx.confirmed) {
            return dryRun({ name: layer.name, current_tags: layer.tags, new_tags: tags, access: layer.access, base_updated_at: layer.updated_at }, { open_url })
        }
        if (!base_updated_at) { throw badInput("base_updated_at from the dry run is required with confirm: true.") }
        const after = await CallApiFirst<Layer>(ctx.api, "PUT", `/layers/${PathSegment(layer.uid)}`, { body: { base_created_at: base_updated_at, tags } })
        return { value: { uid: after.uid, tags: after.tags }, open_url }
    },
}

export const duplicateLayer: AiTool<{ uid: string, name?: string }> = {
    name: "duplicate_layer",
    description: [
        "Copy a layer (the same data and style, a new uid and tile URL); the copy is owned by the user. Layers shared for viewing can be copied too,",
        "except query layers shared without their SQL. `name` defaults to \"<name> copy\" in the user's language.",
        "Two steps: first call without `confirm` (dry run), then call again with the same input, its `preview_token` and confirm: true after the user agrees.",
    ].join(" "),
    inputSchema: twoStepSchema({
        uid: { type: "string", description: "Layer uid from list_layers." },
        name: { type: "string", description: `Display name of the copy (at most ${LAYER_NAME_MAX_LENGTH} characters).` },
    }, ["uid"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { uid, name }) => {
        checkName(name)
        const layer = await CallApiFirst<Layer>(ctx.api, "GET", `/layers/${PathSegment(uid)}`)
        if (!ctx.confirmed) {
            return dryRun({ source_layer: { uid: layer.uid, name: layer.name, access: layer.access }, new_name: name?.trim() ?? null }, { open_url: url(ctx, ViewUrl("layer", layer.uid)) })
        }
        const body: LayerDuplicateRequest = name ? { name: name.trim() } : {}
        const copy = await CallApiFirst<Layer>(ctx.api, "POST", `/layers/${PathSegment(layer.uid)}/duplicate`, { body })
        return { value: layerSummary(copy), open_url: url(ctx, ViewUrl("layer", copy.uid)) }
    },
}

export const deleteLayer: AiTool<{ uid: string }> = {
    name: "delete_layer",
    description: [
        "Delete a layer (only its owner or an admin). Its tiles stop being served, and maps that use it show it as missing.",
        "The table and its data are not changed. It cannot be restored from the kazamap UI, so say so to the user.",
        "Two steps: first call without `confirm` (dry run: returns the layer and how many maps use it), then call again with the same input, its `preview_token` and confirm: true after the user agrees.",
    ].join(" "),
    inputSchema: twoStepSchema({ uid: { type: "string", description: "Layer uid from list_layers." } }, ["uid"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { uid }) => {
        const layer = await CallApiFirst<Layer>(ctx.api, "GET", `/layers/${PathSegment(uid)}`)
        if (layer.access !== "owner") { throw new AiToolFailure(403, "not_owner", "Only the layer's owner or an admin can delete it.") }
        if (!ctx.confirmed) {
            return dryRun({ name: layer.name, source: layer.source.kind, used_in_maps: layer.used_in_maps ?? null }, { open_url: url(ctx, ViewUrl("layer", layer.uid)) })
        }
        const [deleted] = await CallApi<{ uid: string, deleted_at: string }>(ctx.api, "DELETE", `/layers/${PathSegment(layer.uid)}`)
        return { value: { uid: layer.uid, name: layer.name, deleted: true, deleted_at: deleted?.deleted_at ?? null }, open_url: url(ctx, ViewUrl("layers")) }
    },
}

// ------------------------------------------------------------------ maps

type MapLayerInput = { layer_uid: string, visible?: boolean, opacity?: number }
type ViewInput = { center: number[], zoom: number, bearing?: number, pitch?: number }

const mapLayersSchema: AiSchemaValue = {
    type: "array",
    description: `The layers in stacking order (first is on top), at most ${MAP_MAX_LAYERS}. visible defaults to true and opacity (0-1) to 1`
        + " (for layers already on the map, to their current values).",
    items: {
        type: "object",
        properties: {
            layer_uid: { type: "string", description: "Layer uid from list_layers or get_map (a `~<n>` uid from get_map keeps a layer the user cannot see)." },
            visible: { type: "boolean" },
            opacity: { type: "number", description: "0 to 1." },
        },
        required: ["layer_uid"],
    },
}
const viewSchema: AiSchemaValue = {
    type: "object",
    description: "The map's initial view.",
    properties: {
        center: { type: "array", items: { type: "number" }, description: "[longitude, latitude] in EPSG:4326." },
        zoom: { type: "number", description: "0 to 24." },
        bearing: { type: "number", description: "-180 to 180 (default 0)." },
        pitch: { type: "number", description: "0 to 90 (default 0)." },
    },
    required: ["center", "zoom"],
}
const basemapSchema: AiSchemaValue = { type: "string", description: "Basemap id from get_map `basemaps`; an empty string uses the default basemap." }

const viewOf = (v: ViewInput): MapViewState => {
    const [lng, lat] = v.center
    const inRange = (n: number, min: number, max: number) => n >= min && n <= max
    if (v.center.length !== 2 || !inRange(lng, -180, 180) || !inRange(lat, -90, 90)) { throw badInput("view.center must be [longitude, latitude] in EPSG:4326.") }
    if (!inRange(v.zoom, 0, 24)) { throw badInput("view.zoom must be 0 to 24.") }
    const bearing = v.bearing ?? 0
    const pitch = v.pitch ?? 0
    if (!inRange(bearing, -180, 180)) { throw badInput("view.bearing must be -180 to 180.") }
    if (!inRange(pitch, 0, 90)) { throw badInput("view.pitch must be 0 to 90.") }
    return { center: [lng, lat], zoom: v.zoom, bearing, pitch }
}

/** basemap input ("" is the default, i.e. null). Checks that the id can be used for maps (GET /system/map); left to the API if unreadable */
const basemapOf = async (ctx: AiToolContext, v: string | undefined): Promise<string | null | undefined> => {
    if (v === undefined) { return undefined }
    if (!v.trim()) { return null }
    const settings = await CallApiFirst<MapSettings>(ctx.api, "GET", "/system/map").catch(() => null)
    const ids = (settings?.basemaps ?? []).filter(b => !b.uses || b.uses.includes("view")).map(b => b.id)
    if (settings && !ids.includes(v.trim())) { throw badInput(`Unknown basemap ${v}; use one of ${ids.join(", ")} (get_map basemaps), or an empty string for the default.`) }
    return v.trim()
}

/**
 * Turns the input list of layers into the PUT / POST form. Layers already on the map keep omitted visible / opacity and their
 * map-specific style (the tools never change style; that is draft_style). Newly placed layers are checked for visibility
 * (GET /layers/:uid) and their names returned.
 */
const mapLayersOf = async (ctx: AiToolContext, input: MapLayerInput[], current: MapDoc | null) => {
    if (input.length > MAP_MAX_LAYERS) { throw badInput(`At most ${MAP_MAX_LAYERS} layers.`) }
    // Read the newly placed layers (not on the map, or not visible on it) together first (not waiting one by one)
    const fresh = [...new Set(input.map(l => l.layer_uid).filter(uid => !uid.startsWith(MAP_HIDDEN_LAYER_PREFIX)
        && !current?.layers.some(c => c.layer_uid === uid && !c.missing)))]
    const fetched = new Map(await Promise.all(fresh.map(async uid => [uid,
        await CallApiFirst<Layer>(ctx.api, "GET", `/layers/${PathSegment(uid)}`).catch((e: unknown) => {
            if (e instanceof AiToolFailure && e.status === 404) { return null }
            throw e
        })] as const)))
    const seen = new Set<string>()
    const items: MapLayerItem[] = []
    const shown: unknown[] = []
    for (const [i, l] of input.entries()) {
        if (seen.has(l.layer_uid)) { throw badInput(`layers[${i}]: ${l.layer_uid} is given twice.`) }
        seen.add(l.layer_uid)
        if (l.opacity !== undefined && !(l.opacity >= 0 && l.opacity <= 1)) { throw badInput(`layers[${i}].opacity must be 0 to 1.`) }
        const was = current?.layers.find(c => c.layer_uid === l.layer_uid)
        if (l.layer_uid.startsWith(MAP_HIDDEN_LAYER_PREFIX)) {
            if (!was) { throw badInput(`layers[${i}]: ${l.layer_uid} is not on this map.`) }
            // Rows of invisible layers stay as saved (setting visible / opacity would have no effect, so it is an error rather than silently ignored)
            if (l.visible !== undefined || l.opacity !== undefined) {
                throw badInput(`layers[${i}]: ${l.layer_uid} is a layer the user cannot see; it is kept as it is, so give only its layer_uid (no visible or opacity).`)
            }
            // Contents of invisible layers' rows cannot be changed (returning the placeholder keeps the saved row)
            items.push({ layer_uid: l.layer_uid, visible: was.visible, opacity: was.opacity })
            shown.push({ layer_uid: l.layer_uid, missing: true })
            continue
        }
        let name: string | null = null
        if (!was || was.missing) {
            const layer = fetched.get(l.layer_uid)
            if (!layer) { throw badInput(`layers[${i}]: layer ${l.layer_uid} is not found or not visible to the user.`) }
            name = layer.name
        }
        const item: MapLayerItem = {
            layer_uid: l.layer_uid,
            visible: l.visible ?? was?.visible ?? true,
            opacity: l.opacity ?? was?.opacity ?? 1,
            ...(was?.style ? { style: was.style } : {}),
        }
        items.push(item)
        shown.push({ layer_uid: l.layer_uid, ...(name !== null ? { name, added: !was } : {}), visible: item.visible, opacity: item.opacity, ...(item.style ? { map_style: true } : {}) })
    }
    return { items, shown }
}

/** Map summary returned to the AI */
const mapSummary = (m: MapDoc) => ({
    uid: m.uid,
    name: m.name,
    layers: m.layers.map(l => ({ layer_uid: l.layer_uid, visible: l.visible, opacity: l.opacity, ...(l.missing ? { missing: true } : {}), ...(l.style ? { map_style: true } : {}) })),
    basemap: m.basemap,
    view: m.view,
    updated_at: m.updated_at,
})

export const createMap: AiTool<{ name: string, layers?: MapLayerInput[], basemap?: string, view?: ViewInput }> = {
    name: "create_map",
    description: [
        "Create a saved map: a name, the layers to stack (first is on top) with visibility and opacity, a basemap and an initial view. The user owns it and can delete it later (delete_map).",
        "Layers must be visible to the user (list_layers). Layer styles are the layers' own; to style a layer only in this map, use draft_style with map_uid after creating it.",
        "Two steps: first call without `confirm` (dry run: returns the layers with their names), then call again with the same input, its `preview_token` and confirm: true after the user agrees.",
    ].join(" "),
    inputSchema: twoStepSchema({
        name: { type: "string", description: `Name of the map (at most ${LAYER_NAME_MAX_LENGTH} characters).` },
        layers: mapLayersSchema,
        basemap: basemapSchema,
        view: viewSchema,
    }, ["name"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { name, layers = [], basemap, view }) => {
        checkName(name)
        const { items, shown } = await mapLayersOf(ctx, layers, null)
        const body: MapCreateRequest = {
            name: name.trim(),
            layers: items,
            ...(basemap !== undefined ? { basemap: await basemapOf(ctx, basemap) } : {}),
            ...(view ? { view: viewOf(view) } : {}),
        }
        if (!ctx.confirmed) {
            return dryRun({ name: body.name, layers: shown, basemap: body.basemap ?? null, view: body.view ?? null }, { open_url: url(ctx, ViewUrl("map")) })
        }
        const map = await CallApiFirst<MapDoc>(ctx.api, "POST", "/maps", { body })
        return { value: mapSummary(map), open_url: url(ctx, ViewUrl("saved_map", map.uid)) }
    },
}

type UpdateMapInput = { uid: string, name?: string, layers?: MapLayerInput[], basemap?: string, view?: ViewInput, clear_view?: boolean, base_updated_at?: string }

export const updateMap: AiTool<UpdateMapInput> = {
    name: "update_map",
    description: [
        "Change a saved map: its name, the layers (add, remove, reorder, show/hide, opacity), the basemap or the initial view. Needs to be the map's owner, an admin,",
        "or a user it was shared with for editing (get_map `access`). `layers` replaces the whole list (first is on top): read it with get_map, then pass every layer to keep;",
        "a layer left out is removed from the map (the layer itself is not deleted). Styles used only in this map are kept for layers that stay (change them with draft_style and map_uid).",
        "`clear_view: true` removes the saved view. Changes are saved as a new version of the map.",
        "Two steps: first call without `confirm` (dry run: returns the current and the new values and `base_updated_at`), show it to the user,",
        "then call again with the same input, `base_updated_at` and `preview_token` from the dry run and confirm: true.",
    ].join(" "),
    inputSchema: twoStepSchema({
        uid: { type: "string", description: "Map uid from list_maps." },
        name: { type: "string", description: `New name (at most ${LAYER_NAME_MAX_LENGTH} characters).` },
        layers: mapLayersSchema,
        basemap: basemapSchema,
        view: viewSchema,
        clear_view: { type: "boolean", description: "Remove the saved view." },
        base_updated_at: { type: "string", description: "From the dry run. Required with confirm: true." },
    }, ["uid"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { uid, name, layers, basemap, view, clear_view, base_updated_at }) => {
        checkName(name)
        if (view && clear_view) { throw badInput("Give either view or clear_view.") }
        if (name === undefined && !layers && basemap === undefined && !view && !clear_view) { throw badInput("Nothing to change.") }
        const map = await CallApiFirst<MapDoc>(ctx.api, "GET", `/maps/${PathSegment(uid)}`)
        if (map.access === "view") { throw new AiToolFailure(403, "not_editable", "This map is shared with the user for viewing only; copy it in the UI to change it.") }
        const next = layers ? await mapLayersOf(ctx, layers, map) : null
        const change: Omit<MapUpdateRequest, "base_created_at"> = {
            ...(name !== undefined ? { name: name.trim() } : {}),
            ...(next ? { layers: next.items } : {}),
            ...(basemap !== undefined ? { basemap: await basemapOf(ctx, basemap) } : {}),
            ...(view ? { view: viewOf(view) } : clear_view ? { view: null } : {}),
        }
        const open_url = url(ctx, ViewUrl("saved_map", map.uid))
        if (!ctx.confirmed) {
            const removed = next ? map.layers.filter(l => !layers!.some(i => i.layer_uid === l.layer_uid)).map(l => l.layer_uid) : []
            return dryRun({
                current: mapSummary(map),
                change: { ...change, ...(next ? { layers: next.shown } : {}) },
                ...(removed.length ? { removed_layers: removed } : {}),
                base_updated_at: map.updated_at,
            }, { open_url })
        }
        if (!base_updated_at) { throw badInput("base_updated_at from the dry run is required with confirm: true.") }
        const after = await CallApiFirst<MapDoc>(ctx.api, "PUT", `/maps/${PathSegment(map.uid)}`, { body: { base_created_at: base_updated_at, ...change } satisfies MapUpdateRequest })
        return { value: mapSummary(after), open_url }
    },
}

export const deleteMap: AiTool<{ uid: string }> = {
    name: "delete_map",
    description: [
        "Delete a saved map (only its owner or an admin). The layers on it are not deleted. It cannot be restored from the kazamap UI, so say so to the user.",
        "Two steps: first call without `confirm` (dry run: returns the map), then call again with the same input, its `preview_token` and confirm: true after the user agrees.",
    ].join(" "),
    inputSchema: twoStepSchema({ uid: { type: "string", description: "Map uid from list_maps." } }, ["uid"]),
    confirm: "two_step",
    sends: "meta",
    run: async (ctx, { uid }) => {
        const map = await CallApiFirst<MapDoc>(ctx.api, "GET", `/maps/${PathSegment(uid)}`)
        if (map.access !== "owner") { throw new AiToolFailure(403, "not_owner", "Only the map's owner or an admin can delete it.") }
        if (!ctx.confirmed) {
            return dryRun({ name: map.name, layer_count: map.layers.length }, { open_url: url(ctx, ViewUrl("saved_map", map.uid)) })
        }
        await CallApi(ctx.api, "DELETE", `/maps/${PathSegment(map.uid)}`)
        return { value: { uid: map.uid, name: map.name, deleted: true }, open_url: url(ctx, ViewUrl("map")) }
    },
}

/** Small, reversible write tools (the two_step part of the write set) */
export const AI_WRITE_TOOLS: AiTool[] = [
    editRows, updateTableMeta, renameLayer, cancelImport, refreshTable, scanTables, saveQueryLayer,
    createLayer, updateLayerTags, duplicateLayer, deleteLayer, createMap, updateMap, deleteMap,
]
