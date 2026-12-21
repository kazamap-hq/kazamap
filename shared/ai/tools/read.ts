// Read tools (confirm: "none").
// SECURITY (authorization): each only calls the usual API with the usual permissions (cookie session or the user's API key); what the
// user cannot see is "not found", as in the API.
// SECURITY (data sent to the AI): fields are filtered on the tool side before reaching the AI: tile_url and cog_url are never passed
// (hard-to-guess URLs whose tiles and COGs are served without authentication; they must not reach the AI vendor). Lists drop large
// contents such as styles and plans (styles are passed one at a time by get_layer). Row values (sends: rows) are cut to 30 rows x 40
// columns by limit.ts.

import { GuideRefOf, ParseGuideRef, type GuideId } from "../../helpers/guide_refs"
import { AbsoluteViewUrl, ViewUrl } from "../../helpers/view_url"
import type { AuthRoles } from "../../types/auth_role"
import type { ImportRecord, ImportTargets } from "../../types/import"
import type { Layer, LayerColumn } from "../../types/layers"
import type { MapSettings } from "../../types/map"
import type { MapDoc, MapSummary } from "../../types/maps"
import { QUERY_LIMIT_MIN, type QueryRunResult } from "../../types/queries"
import type { RasterRecord } from "../../types/raster"
import { ROWS_BLOCK_MAX, ROWS_BLOCK_SIZE, ROWS_FILTER_OPS, type RowsBlock, type TableDetail, type TableListItem } from "../../types/tables"
import { CallApi, CallApiFirst, PathSegment } from "./api_caller"
import { AI_ROWS_MAX, AI_ROWS_SENT_NOTE, LimitRows } from "./limit"
import { AiToolFailure, type AiTool, type AiToolContext } from "./types"
import { EditKeyColumns } from "./write"

/** Maximum items returned by list tools (so metadata alone does not fill the conversation on databases with many tables or layers) */
export const AI_LIST_MAX = 200
/** Maximum characters of a section returned by get_guide */
export const AI_GUIDE_MAX_CHARS = 6000

const url = (ctx: AiToolContext, path: string) => AbsoluteViewUrl(ctx.origin, path)
const badInput = (message: string) => new AiToolFailure(400, "invalid_input", message)

/** Cuts a list at the limit (total is the count before cutting) */
const capped = <T>(items: T[]) => ({ items: items.slice(0, AI_LIST_MAX), total: items.length, truncated: items.length > AI_LIST_MAX })

/** Display name, group and description, only those present */
const displayOf = (t: TableListItem) => ({
    ...(t.display_name ? { display_name: t.display_name } : {}),
    ...(t.display_group ? { group: t.display_group } : {}),
    ...(t.description ? { description: t.description } : {}),
})

const geomColumnsOf = (t: TableListItem) => (t.geom_columns ?? []).map(g => ({ name: g.name, geom_type: g.geom_type, srid: g.srid }))

// ------------------------------------------------------------------ tables

export const listTables: AiTool<{ search?: string, tag?: string, include_hidden?: boolean }> = {
    name: "list_tables",
    description: [
        "List the database tables, views and materialized views the user can read with the current role.",
        "Returns metadata only (schema, name, type, geometry columns, tags), never row values.",
        "Use `search` to filter by a case-insensitive substring of \"schema.name\", the display name or the group, and `tag` to filter by an exact tag.",
        "`display_name` and `group` are the names people use (kazamap's names, or `kz[group,name]` in the database comment); `description` is the rest of the comment.",
        "Hidden tables are excluded unless `include_hidden` is true.",
        `At most ${AI_LIST_MAX} tables are returned; \`total\` is the number that matched.`,
        "Use the returned `uid` with describe_table and get_rows.",
    ].join(" "),
    inputSchema: {
        type: "object",
        properties: {
            search: { type: "string", description: "Case-insensitive substring of \"schema.table\", the display name or the group." },
            tag: { type: "string", description: "Only tables with this tag." },
            include_hidden: { type: "boolean", description: "Include tables marked hidden. Default false." },
        },
    },
    confirm: "none",
    sends: "meta",
    run: async (ctx, { search, tag, include_hidden }) => {
        const rows = await CallApi<TableListItem>(ctx.api, "GET", "/tables")
        const needle = search?.trim().toLowerCase()
        const matched = rows
            .filter(t => include_hidden || !t.is_hidden)
            .filter(t => !needle || [`${t.table_schema}.${t.table_name}`, t.display_name, t.display_group].some(s => s?.toLowerCase().includes(needle)))
            .filter(t => !tag || (t.tags ?? []).includes(tag))
        const { items, total, truncated } = capped(matched)
        return {
            value: {
                tables: items.map(t => ({
                    uid: t.uid,
                    schema: t.table_schema,
                    name: t.table_name,
                    table_type: t.table_type,
                    ...displayOf(t),
                    geom_columns: geomColumnsOf(t),
                    tags: t.tags ?? [],
                    // is_writable means "has a PK" (a property of the table, not a permission). Not passed because the AI would misread it; permissions are describe_table's privileges
                    ...(t.is_hidden ? { is_hidden: true } : {}),
                })),
                total,
                ...(truncated ? { truncated: true } : {}),
            },
        }
    },
}

export const describeTable: AiTool<{ uid: string }> = {
    name: "describe_table",
    description: [
        "Describe one table: columns and their types, primary key, geometry columns (type and SRID), the current role's privileges,",
        "the estimated row count (`estimated_rows`, from statistics; null if unknown) and tags. Metadata only, never row values.",
        "`display_name`, `group` and `description` of the table and `display_name` of columns are given when set (as in list_tables).",
        "Fails with not_found if the table does not exist or the current role cannot read it.",
        "`open_url` opens the table in the kazamap UI.",
    ].join(" "),
    inputSchema: {
        type: "object",
        properties: { uid: { type: "string", description: "Table uid from list_tables." } },
        required: ["uid"],
    },
    confirm: "none",
    sends: "meta",
    run: async (ctx, { uid }) => {
        const t = await CallApiFirst<TableDetail>(ctx.api, "GET", `/tables/${PathSegment(uid)}`)
        return {
            value: {
                uid: t.uid,
                schema: t.table_schema,
                name: t.table_name,
                table_type: t.table_type,
                ...displayOf(t),
                columns: (t.columns ?? []).map(c => ({
                    name: c.name, type: c.type, not_null: c.not_null,
                    ...(c.display_name ? { display_name: c.display_name } : {}),
                    ...(c.comment ? { comment: c.comment } : {}),
                })),
                primary_columns: t.primary_columns ?? [],
                primary_kind: t.primary_kind,
                // Columns to use as edit_rows' key (kz_uid for append tables' _live)
                edit_key_columns: EditKeyColumns(t),
                // Row version history. edit_rows adds versions, which can be reverted from the row history on screen
                ...(t.append_history ? { row_history: true } : {}),
                geom_columns: geomColumnsOf(t),
                privileges: t.privileges,
                estimated_rows: t.reltuples !== null && t.reltuples >= 0 ? t.reltuples : null,
                tags: t.tags ?? [],
                ...(t.is_hidden ? { is_hidden: true } : {}),
                // Append imports: the base table has a paired _live
                ...(t.live_uid ? { live_uid: t.live_uid } : {}),
            },
            open_url: url(ctx, ViewUrl("table", t.uid)),
        }
    },
}

type GetRowsInput = { uid: string, offset?: number, sort?: string, desc?: boolean, filters?: { column: string, op: string, value?: string, values?: string[], blank?: boolean }[] }

export const getRows: AiTool<GetRowsInput> = {
    name: "get_rows",
    description: [
        `Read rows of a table, at most ${AI_ROWS_MAX} rows and the first 40 columns per call (\`omitted_columns\` lists the rest).`,
        AI_ROWS_SENT_NOTE,
        "Long text is cut to 200 characters; geometry values are summarized as {geometry, points, srid} (open the table in the UI to see the map).",
        "Use `offset` (0-based row number) to page; `next_offset` is returned while more rows remain.",
        `Only the first ${ROWS_BLOCK_MAX * ROWS_BLOCK_SIZE} rows can be paged; \`truncated\` is true when more rows exist beyond that (use run_query with a WHERE clause instead).`,
        "`sort` is a column name (`desc` for descending). `filters` are ANDed; ops: eq, ne, lt, le, gt, ge, contains, starts_with (need `value`), is_null, not_null.",
        "Values are compared as text and cast by PostgreSQL to the column type.",
    ].join(" "),
    inputSchema: {
        type: "object",
        properties: {
            uid: { type: "string", description: "Table uid from list_tables." },
            offset: { type: "integer", description: "0-based row to start from. Default 0." },
            sort: { type: "string", description: "Column name to sort by. Default: the table's key order." },
            desc: { type: "boolean", description: "Sort descending. Default false." },
            filters: {
                type: "array",
                description: "Row filters, all must match.",
                items: {
                    type: "object",
                    properties: {
                        column: { type: "string" },
                        op: { type: "string", enum: [...ROWS_FILTER_OPS] },
                        value: { type: "string", description: "Not used by is_null / not_null / in / not_in." },
                        values: { type: "array", items: { type: "string" }, description: "For in: rows whose value (as text) is one of these. For not_in: rows whose value is none of these." },
                        blank: { type: "boolean", description: "For in: also rows whose value is NULL or empty. For not_in: also leave out those rows." },
                    },
                    required: ["column", "op"],
                },
            },
        },
        required: ["uid"],
    },
    confirm: "none",
    sends: "rows",
    run: async (ctx, { uid, offset = 0, sort, desc, filters }) => {
        if (offset < 0 || offset >= ROWS_BLOCK_MAX * ROWS_BLOCK_SIZE) { throw badInput("offset is out of range.") }
        const block = Math.floor(offset / ROWS_BLOCK_SIZE)
        const query: Record<string, string> = { block: String(block) }
        if (sort) { query.sort = sort; query.dir = desc ? "desc" : "asc" }
        // A blank for in / not_in is null in RowsFilter's values (taken as blank because the schema never allows null)
        if (filters?.length) { query.filter = JSON.stringify(filters.map(({ blank, ...f }) => f.op === "in" || f.op === "not_in" ? { ...f, values: [...(f.values ?? []), ...(blank ? [null] : [])] } : f)) }
        const b = await CallApiFirst<RowsBlock>(ctx.api, "GET", `/tables/${PathSegment(uid)}/rows`, { query })
        const start = offset - block * ROWS_BLOCK_SIZE
        const slice = b.data.slice(start, start + AI_ROWS_MAX)
        const limited = LimitRows(b.columns, slice)
        // There may be more: the rest of the block, or the next block if this one is full
        const hasMore = start + slice.length < b.data.length || b.data.length === ROWS_BLOCK_SIZE
        // Beyond the readable range (ROWS_BLOCK_MAX blocks), set truncated without next_offset (with it, the next call would be invalid_input)
        const next = offset + slice.length
        const paging = !hasMore ? {} : next < ROWS_BLOCK_MAX * ROWS_BLOCK_SIZE ? { next_offset: next } : { truncated: true }
        return {
            value: { ...limited, offset, ...paging },
            open_url: url(ctx, ViewUrl("table", uid)),
            rows_sent: limited.rows.length,
        }
    },
}

// ------------------------------------------------------------------ queries

export const runQuery: AiTool<{ sql: string, max_rows?: number }> = {
    name: "run_query",
    description: [
        "Run one read-only SQL query (SELECT, including WITH ... SELECT) against the user's PostgreSQL/PostGIS database with the current role,",
        "the same as the SQL tab of the kazamap UI. Statements that write are rejected (not_a_query); never try to work around that.",
        `Returns at most ${AI_ROWS_MAX} rows (\`max_rows\`, default ${AI_ROWS_MAX}) and the first 40 columns.`,
        AI_ROWS_SENT_NOTE,
        "Long text is cut to 200 characters and geometry is summarized as {geometry, points, srid}; select ST_AsText(...) explicitly if you need coordinates.",
        "Parameters ($1) are not supported. On an SQL error the PostgreSQL message is returned.",
        "`open_url` opens the SQL tab (the SQL is not put in the URL).",
    ].join(" "),
    inputSchema: {
        type: "object",
        properties: {
            sql: { type: "string", description: "A single read-only statement." },
            max_rows: { type: "integer", description: `Rows to return, 1-${AI_ROWS_MAX}. Default ${AI_ROWS_MAX}.` },
        },
        required: ["sql"],
    },
    confirm: "none",
    sends: "rows",
    run: async (ctx, { sql, max_rows = AI_ROWS_MAX }) => {
        if (max_rows < 1 || max_rows > AI_ROWS_MAX) { throw badInput(`max_rows must be 1-${AI_ROWS_MAX}.`) }
        // SECURITY (SQL): read_only keeps even users allowed to write off the write path (anything but SELECT is not_a_query). The API's lower limit is enough for limit
        const r = await CallApiFirst<QueryRunResult & { kind?: string }>(ctx.api, "POST", "/queries/run", { body: { sql, limit: QUERY_LIMIT_MIN, read_only: true } })
        if (r.kind === "write") { throw new AiToolFailure(500, "unexpected_write", "The API ran the statement as a write.") }
        const limited = LimitRows(r.columns.map(c => c.name), r.rows, max_rows)
        const more = r.rows.length > limited.rows.length || r.truncated
        return {
            value: { ...limited, ...(more ? { more_rows: true } : {}), elapsed_ms: r.elapsed_ms },
            open_url: url(ctx, ViewUrl("sql")),
            rows_sent: limited.rows.length,
        }
    },
}

// ------------------------------------------------------------------ layers and rasters

export const listLayers: AiTool<Record<string, never>> = {
    name: "list_layers",
    description: [
        "List the user's saved map layers (each draws one table or one saved SQL query), including layers other users shared with them.",
        "Metadata only: name, source table or query, geometry column and type, tags, and `access` (owner / view / edit) with the owner's name for shared ones.",
        "A layer shared without its SQL has no source query. Styles and tile URLs are not returned (get_layer returns one layer's style).",
        `At most ${AI_LIST_MAX} layers. \`open_url\` opens the layer list in the kazamap UI.`,
    ].join(" "),
    inputSchema: { type: "object", properties: {} },
    confirm: "none",
    sends: "meta",
    run: async ctx => {
        const rows = await CallApi<Layer>(ctx.api, "GET", "/layers")
        const { items, total, truncated } = capped(rows)
        return {
            value: {
                layers: items.map(l => ({
                    uid: l.uid,
                    name: l.name,
                    source: l.source.kind,
                    ...(l.table ? { table: { uid: l.table.uid, schema: l.table.table_schema, name: l.table.table_name } } : {}),
                    geom_column: l.geom_column,
                    geom_type: l.geom_type,
                    srid: l.srid,
                    tags: l.tags,
                    access: l.access,
                    ...(l.access !== "owner" ? { owner_name: l.owner_name } : {}),
                    updated_at: l.updated_at,
                })),
                total,
                ...(truncated ? { truncated: true } : {}),
            },
            open_url: url(ctx, ViewUrl("layers")),
        }
    },
}

/**
 * One layer's style and what is needed to write a style (columns, columns in the tiles, served fonts). The style is passed as meta
 * (expressions can contain category values etc., but the same as what the screen shows). tile_url is not passed. columns is omitted
 * when the columns cannot be read (e.g. for users who received the layer by sharing).
 */
export const getLayer: AiTool<{ uid: string, map_uid?: string }> = {
    name: "get_layer",
    description: [
        "Get one map layer with its current style, to change the style with draft_style.",
        "Returns the style (kazamap format: MapLibre style layers without source / source-layer, keys in camelCase, paint and layout flattened),",
        "the data columns (name and kind) usable in style expressions, `tile_columns` (only these columns are in the tiles; null means all), the geometry type,",
        "`fonts` (text-font may only use these) and `updated_at`. A null style means the UI draws a default style.",
        "`access` is owner / edit / view (view cannot change the style). `open_url` opens the layer in the kazamap UI.",
        "With `map_uid`, also returns `map_style`: the style used only in that map (null when the map uses the layer's style), and the map's `access` and `updated_at`",
        "(change it with draft_style and the same map_uid).",
    ].join(" "),
    inputSchema: {
        type: "object",
        properties: {
            uid: { type: "string", description: "Layer uid from list_layers or get_map." },
            map_uid: { type: "string", description: "A map (from list_maps) the layer is placed on, to read the style used only in that map." },
        },
        required: ["uid"],
    },
    confirm: "none",
    sends: "meta",
    run: async (ctx, { uid, map_uid }) => {
        const map = map_uid ? await CallApiFirst<MapDoc>(ctx.api, "GET", `/maps/${PathSegment(map_uid)}`) : null
        const entry = map?.layers.find(l => l.layer_uid === uid && !l.missing)
        if (map && !entry) { throw new AiToolFailure(404, "not_in_map", "The layer is not placed on this map (or not visible to the user). See get_map.") }
        const layer = await CallApiFirst<Layer>(ctx.api, "GET", `/layers/${PathSegment(uid)}`)
        // Columns only for users who can read the data (owner, admin, users shared with edit, ...; omitted otherwise). Fonts come from the map settings
        const [columns, settings] = await Promise.all([
            CallApi<LayerColumn>(ctx.api, "GET", `/layers/${PathSegment(layer.uid)}/columns`).catch(() => null),
            CallApiFirst<MapSettings>(ctx.api, "GET", "/system/map").catch(() => null),
        ])
        return {
            value: {
                uid: layer.uid,
                name: layer.name,
                access: layer.access,
                source: layer.source.kind,
                ...(layer.table ? { table: { uid: layer.table.uid, schema: layer.table.table_schema, name: layer.table.table_name } } : {}),
                geom_column: layer.geom_column,
                geom_type: layer.geom_type,
                style: layer.style,
                ...(columns ? { columns: columns.map(c => ({ name: c.name, kind: c.kind })) } : {}),
                tile_columns: layer.tile_columns,
                fonts: [...new Set((settings?.fonts ?? []).flatMap(f => f.fonts))],
                updated_at: layer.updated_at,
                ...(map ? { map: { uid: map.uid, name: map.name, access: map.access, updated_at: map.updated_at }, map_style: entry?.style ?? null } : {}),
            },
            open_url: url(ctx, map ? ViewUrl("saved_map", map.uid) : ViewUrl("layer", layer.uid)),
        }
    },
}

// ------------------------------------------------------------------ maps

/** Display name of a basemap (English if present, otherwise the first) */
export const BasemapLabel = (label: Record<string, string>) => label.en_US ?? label.en ?? Object.values(label)[0] ?? ""

export const listMaps: AiTool<Record<string, never>> = {
    name: "list_maps",
    description: [
        "List the user's saved maps (a map stacks layers with visibility, opacity, a basemap and a view), including maps other users shared with them, newest first.",
        "Returns name, the number of layers, `access` (owner / edit / view) with the owner's name for shared ones, and `updated_at`.",
        `At most ${AI_LIST_MAX} maps. Use get_map for the layers of one map. \`open_url\` opens the map list in the kazamap UI.`,
    ].join(" "),
    inputSchema: { type: "object", properties: {} },
    confirm: "none",
    sends: "meta",
    run: async ctx => {
        const rows = await CallApi<MapSummary>(ctx.api, "GET", "/maps")
        const { items, total, truncated } = capped(rows)
        return {
            value: {
                maps: items.map(m => ({
                    uid: m.uid,
                    name: m.name,
                    layer_count: m.layer_count,
                    access: m.access,
                    ...(m.access !== "owner" ? { owner_name: m.owner_name } : {}),
                    updated_at: m.updated_at,
                })),
                total,
                ...(truncated ? { truncated: true } : {}),
            },
            open_url: url(ctx, ViewUrl("map")),
        }
    },
}

export const getMap: AiTool<{ uid: string }> = {
    name: "get_map",
    description: [
        "Get one saved map: its layers in stacking order (first is on top) with layer name, `visible`, `opacity` (0-1) and `map_style` (true when the map overrides",
        "the layer's style; read it with get_layer and map_uid), the basemap id, the view (center [lng, lat], zoom, bearing, pitch) and `updated_at`.",
        "Layers the user cannot see are listed with a `~<n>` layer_uid and `missing: true`; pass them back unchanged to update_map to keep them.",
        "`basemaps` lists the basemap ids the map can use. `access` is owner / edit / view (view cannot change the map). `open_url` opens the map in the kazamap UI.",
    ].join(" "),
    inputSchema: { type: "object", properties: { uid: { type: "string", description: "Map uid from list_maps." } }, required: ["uid"] },
    confirm: "none",
    sends: "meta",
    run: async (ctx, { uid }) => {
        const map = await CallApiFirst<MapDoc>(ctx.api, "GET", `/maps/${PathSegment(uid)}`)
        const [layers, settings] = await Promise.all([
            CallApi<Layer>(ctx.api, "GET", "/layers").catch(() => [] as Layer[]),
            CallApiFirst<MapSettings>(ctx.api, "GET", "/system/map").catch(() => null),
        ])
        const names = new Map(layers.map(l => [l.uid, l.name]))
        // Layers not in the list (only placed on a shared map, or another user's placed by an admin) are read one by one (a map holds up to 100)
        const unnamed = map.layers.filter(l => !l.missing && !names.has(l.layer_uid))
        await Promise.all(unnamed.map(async l => {
            const one = await CallApiFirst<Layer>(ctx.api, "GET", `/layers/${PathSegment(l.layer_uid)}`).catch(() => null)
            if (one) { names.set(l.layer_uid, one.name) }
        }))
        return {
            value: {
                uid: map.uid,
                name: map.name,
                access: map.access,
                ...(map.access !== "owner" ? { owner_name: map.owner_name } : {}),
                layers: map.layers.map(l => ({
                    layer_uid: l.layer_uid,
                    ...(l.missing ? { missing: true, ...(l.name ? { name: l.name } : {}), ...(l.blocked ? { blocked: l.blocked } : {}) } : { name: names.get(l.layer_uid) ?? null }),
                    visible: l.visible,
                    opacity: l.opacity,
                    map_style: !!l.style,
                })),
                basemap: map.basemap,
                view: map.view,
                basemaps: (settings?.basemaps ?? []).filter(b => !b.uses || b.uses.includes("view")).map(b => ({ id: b.id, label: BasemapLabel(b.label) })),
                ...(settings ? { default_basemap: settings.purpose_defaults?.view?.light ?? settings.default_basemap } : {}),
                updated_at: map.updated_at,
            },
            open_url: url(ctx, ViewUrl("saved_map", map.uid)),
        }
    },
}

export const listRasters: AiTool<Record<string, never>> = {
    name: "list_rasters",
    description: [
        "List the raster images imported into kazamap (shared with every kazamap user): name, original file name, bounds in EPSG:4326",
        "[west, south, east, north], size in pixels, band types and zoom range. File URLs are not returned.",
    ].join(" "),
    inputSchema: { type: "object", properties: {} },
    confirm: "none",
    sends: "meta",
    run: async ctx => {
        const rows = await CallApi<RasterRecord>(ctx.api, "GET", "/rasters")
        const { items, total, truncated } = capped(rows)
        return {
            value: {
                rasters: items.map(r => ({
                    uid: r.uid,
                    name: r.name,
                    source_name: r.source_name,
                    bounds: r.bounds,
                    width: r.width,
                    height: r.height,
                    bands: r.bands.map(b => b.type),
                    min_zoom: r.min_zoom,
                    max_zoom: r.max_zoom,
                    created_at: r.created_at,
                })),
                total,
                ...(truncated ? { truncated: true } : {}),
            },
        }
    },
}

// ------------------------------------------------------------------ imports

export const listImportTargets: AiTool<Record<string, never>> = {
    name: "list_import_targets",
    description: [
        "Where the user can import data: the schemas the current role can create tables in, whether new schemas can be created,",
        "the default schema, upload size limits, the reference data available for code joins, and whether URL / public-data scenarios can be fetched",
        "(false on closed networks).",
    ].join(" "),
    inputSchema: { type: "object", properties: {} },
    confirm: "none",
    sends: "meta",
    run: async ctx => {
        const t = await CallApiFirst<ImportTargets>(ctx.api, "GET", "/imports/targets")
        // ai is information about kazamap's organization key AI assist (not needed by the calling AI). upload_max_bytes is the limit of screen uploads (tus)
        const { ai: _ai, upload_max_bytes: _upload, ...rest } = t
        return { value: rest }
    },
}

const importSummary = (r: ImportRecord) => ({
    id: r.uid,
    status: r.status,
    source_name: r.source_name,
    ...(r.target_table ? { target: { schema: r.target_schema, table: r.target_table, table_uid: r.table_uid } } : {}),
    ...(r.raster_uid ? { raster_uid: r.raster_uid } : {}),
    row_count: r.row_count,
    ...(r.error ? { error: r.error } : {}),
    ...(r.schedule_uid ? { schedule_uid: r.schedule_uid } : {}),
    created_at: r.created_at,
    finished_at: r.finished_at,
})

export const listImports: AiTool<Record<string, never>> = {
    name: "list_imports",
    description: "List the user's recent data imports (newest first): status, source, target table, row count and error. Use get_import for one import's plan and progress.",
    inputSchema: { type: "object", properties: {} },
    confirm: "none",
    sends: "meta",
    run: async ctx => {
        const rows = await CallApi<ImportRecord>(ctx.api, "GET", "/imports")
        return { value: { imports: rows.map(importSummary) }, open_url: url(ctx, ViewUrl("import")) }
    },
}

export const getImport: AiTool<{ id: string }> = {
    name: "get_import",
    description: [
        "Get one import: status (queued, running, succeeded, failed, canceled), progress while running, the error,",
        "the summary after success and the import plan that was used. `open_url` opens the import job in the kazamap UI.",
    ].join(" "),
    inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "Import id from list_imports." } },
        required: ["id"],
    },
    confirm: "none",
    sends: "meta",
    run: async (ctx, { id }) => {
        const r = await CallApiFirst<ImportRecord>(ctx.api, "GET", `/imports/${PathSegment(id)}`)
        return {
            value: { ...importSummary(r), plan: r.plan, summary: r.summary, progress: r.progress, started_at: r.started_at },
            open_url: url(ctx, ViewUrl("import_job", r.uid)),
        }
    },
}

// ------------------------------------------------------------------ guides and roles

/**
 * Extracts a numbered section ("## 7. ...", "### 3.2 ...") from a Markdown guide (up to the next heading of the same or a higher level).
 * # inside code blocks is not a heading. null if not found.
 */
export const GuideSection = (markdown: string, section: string): string | null => {
    const lines = markdown.split("\n")
    let fence = false
    let start = -1
    let level = 0
    for (const [i, line] of lines.entries()) {
        if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue }
        if (fence) { continue }
        const m = line.match(/^(#{1,6})\s+(\d+(?:\.\d+)*)\.?\s/)
        const heading = line.match(/^(#{1,6})\s/)
        if (start < 0) {
            if (m && m[2] === section) { start = i; level = m[1].length }
            continue
        }
        if (heading && heading[1].length <= level) { return lines.slice(start, i).join("\n").trim() }
    }
    return start < 0 ? null : lines.slice(start).join("\n").trim()
}

export const getGuide: AiTool<{ code: string }> = {
    name: "get_guide",
    description: [
        "Look up the administrator guide for a kazamap error code (for example DB_CONNECT_ERROR from setup or an upgrade).",
        "Returns the guide location (\"<guide>#<section>\") and, when available, the section text in English (Markdown).",
        "Fails with unknown_code if the code has no guide entry.",
    ].join(" "),
    inputSchema: {
        type: "object",
        properties: { code: { type: "string", description: "Error code, e.g. DB_CONNECT_ERROR. \"CODE: message\" is accepted." } },
        required: ["code"],
    },
    confirm: "none",
    sends: "meta",
    run: async (ctx, { code }) => {
        const ref = GuideRefOf(code)
        if (!ref) { throw new AiToolFailure(404, "unknown_code", "No guide entry for this code.") }
        const { guide, section } = ParseGuideRef(ref)
        const markdown = ctx.loadGuide ? await ctx.loadGuide(guide as GuideId) : null
        const text = markdown && section ? GuideSection(markdown, section) : markdown
        return {
            value: {
                guide: ref,
                ...(text ? { text: text.length > AI_GUIDE_MAX_CHARS ? `${text.slice(0, AI_GUIDE_MAX_CHARS)}…` : text } : {}),
            },
        }
    },
}

export const getCurrentRole: AiTool<Record<string, never>> = {
    name: "get_current_role",
    description: [
        "The user's current database role (what tables they can see and change depends on it), the default role and the roles they may switch to.",
        "`strict` is true in strict mode, where most data tools fail with role_required until the user chooses a role.",
        "Only the user can switch roles, in the kazamap UI; never ask for a role password.",
        "With an API key, `api_key` is true and `roles` lists only the key's role, which cannot be switched here (the user creates another key for another role).",
        "`fixed` is true when the key's role was chosen when the key was created; without it the key follows the owner's default role, which an administrator may change.",
        "`read_only` is true when the key was created without allowing writes in strict mode: tools that change data fail with api_key_write_not_allowed (the user creates another key that allows writes).",
    ].join(" "),
    inputSchema: { type: "object", properties: {} },
    confirm: "none",
    sends: "meta",
    run: async ctx => {
        try {
            const r = await CallApiFirst<AuthRoles>(ctx.api, "GET", "/auth/roles")
            return {
                value: { readable: true, strict: r.strict, active: r.active, default: r.default, roles: r.roles, ...(r.api_key ? { api_key: true } : {}), ...(r.fixed ? { fixed: true } : {}), ...(r.read_only ? { read_only: true } : {}) },
                role: r.active,
            }
        } catch (e) {
            // Older APIs return 403 for /auth/roles with an API key (the key's role is fixed to use_role)
            if (e instanceof AiToolFailure && e.position === "API_KEY_GATEWAY") {
                return { value: { readable: false } }
            }
            throw e
        }
    },
}

/** Read tools (the read set; the order is MCP's tools/list order) */
export const AI_READ_TOOLS: AiTool[] = [
    listTables, describeTable, getRows, runQuery, listLayers, getLayer, listMaps, getMap, listRasters, listImportTargets, listImports, getImport, getGuide, getCurrentRole,
]
