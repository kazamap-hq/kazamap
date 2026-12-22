import _ from "ansuko"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { First, Rows } from "kazamap-shared/helpers/db"
import { DEFAULT_MAP_COLORS, DefaultFontFor, ServedFonts } from "kazamap-shared/types/map"
import type { AppConfig } from "kazamap-shared/types/setup"
import { ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import type { TableOverviewLevel } from "kazamap-shared/types/tables"
import type { LayerStyle } from "kazamap-shared/types/layers"
import { TableAttributionOf } from "kazamap-shared/types/import"
import { CanUseLabelPoints, GeomKindOf, InitialStyle, type KazaLayer, LabelColumnsOf, LabelSourceLayerOf, StyleError, ToMaplibreLayers } from "kazamap-shared/style"
import { BuildMaplibreStyle, type ArrangeItem, type ExportLayer, type ExportOptions, type ExportTarget } from "kazamap-shared/style/export"
import { ResolveMapSettings } from "@src/service/system"
import { AppOrigin } from "./public_url"
import { DeleteTileMapStyle, LookupTileLayers, OverviewLevelsOf, PatchTileLayerSettings, PutTileMapStyle, SavedOverviewLayerIds, type TileLayerRow, type TileMapInfo } from "./table_layer"

// Styles for drawing raster tiles. The API builds them when a layer is saved and sends them to the tile server
// (map_configs.style; the tile server only knows the MapLibre Style Spec).
// - Converted with BuildMaplibreStyle, as in the web UI's style export. No basemap is included (transparent).
// - Overview levels (simplified display per zoom) are included, as on screen, once all levels are built. While they are being
//   built, the style is sent without them and sent again when they are done (WatchRasterOverview).
// - glyphs and sprite are made absolute with the web UI URL (public_url), since the tile server fetches them. Without a web UI URL
//   they stay relative (no labels are drawn).
// - Layers without a style get the same initial style as on screen, colored with the layer's color (or the first built-in accent color).
// - Tile URLs get no ?v=, and name and metadata (export time) are dropped, so the style hash (the raster cache key) does not change
//   on every save.
// - Polygon label points: the columns used by symbols not placed along lines (label_columns) are sent with the style, and polygon
//   labels are placed on a point layer (`<uid>:label`). Without such symbols label_columns is null (no point layer).
// - Per map: when a map is saved, a style with its layers in the map's order, visibility, opacity and map-specific styles is sent to
//   the tile server's map_styles and cache_buster is raised (the old image stays until the map is saved again). Name and view are
//   not put in the style, so saving only those does not change the cache key (cache_buster is still raised). Polygon label points
//   are used only when the layer's label_columns cover every column the map's labels use (map-specific styles included).
//   Only finished overview levels are included; if still building, the map is sent again when they are done.
// - Attribution: the attribution of the layer's table (table_uid) goes into the source's attribution (the tile server writes it to
//   tiles.json and ATTRIBUTION.txt of static distributions; it is not drawn on the image). Editing the table's attribution has
//   no effect until the layer or map is saved again.

/** First accent color of the default basemap (light). Used for layers with neither a style nor a color. */
const FALLBACK_COLOR = DEFAULT_MAP_COLORS.light.palette[0]

/** The parts of a map_layers row used to build a style. */
export interface RasterStyleLayer {
    uid: string
    name: string
    /** Saved sublayers in kazamap format (style.layers of a StyleSet). null means the initial style. */
    layers: readonly unknown[] | null
    /** Geometry type (table layers). null for query layers, which get an initial style for any type. */
    geomType: string | null
    color: string | null
    /** Attribution of the table (null if none). */
    attribution: string | null
    /**
     * Columns put in tiles (the saved layer's tile_columns; null or omitted means all). Label point columns must be among them
     * (the tile server returns 422 otherwise).
     */
    tileColumns?: readonly string[] | null
}

const tileUrlOf = (layerId: string): string => `/tiles/${encodeURIComponent(layerId)}/{z}/{x}/{y}.pbf`

let warnedNoOrigin = false

/** A raster style and the polygon label point columns (the tile server's label_columns). */
export interface RasterStyle {
    style: Record<string, unknown> | null
    labelColumns: string[] | null
}

/** Columns used by labels (null if the style cannot be converted; BuildMaplibreStyle drops what it cannot convert and warns). */
const labelColumnsOf = (uid: string, style: readonly unknown[]): string[] | null => {
    try {
        return LabelColumnsOf(ToMaplibreLayers(style, { sourceId: "kz", sourceLayer: uid }))
    } catch (e) {
        if (e instanceof StyleError) { return null }
        throw e
    }
}

/** Conversion options (same as the web UI export: no basemap, native). Overview levels only when included. */
const exportOptions = (overview: boolean): ExportOptions => {
    const config = GetConfig<AppConfig>("app") || null
    const settings = ResolveMapSettings(config)
    const origin = AppOrigin()
    if (!origin && !warnedNoOrigin) {
        warnedNoOrigin = true
        console.warn("[RASTER_STYLE]", "public_url (or API_BASE_URL) is not set: glyphs stay relative, so raster tiles are drawn without labels")
    }
    return {
        origin: origin ?? "",
        glyphs: settings.glyphs ?? null,
        fonts: { served: ServedFonts(settings), fallback: DefaultFontFor(settings, config?.default_locale ?? "en_US") },
        platform: "native",
        overview,
        meta: { version: null, exported_at: "" },
    }
}

/** Input layer for the conversion (the saved style, or the initial style; overview is the finished levels). */
const exportLayerOf = (layer: RasterStyleLayer, style: readonly unknown[], labels: boolean, overview: readonly TableOverviewLevel[] | null): ExportLayer => ({
    uid: layer.uid, name: layer.name, tile_url: tileUrlOf(layer.uid), source_layer: layer.uid, style, drawable: true,
    ...(layer.attribution ? { attribution: layer.attribution } : {}),
    ...(labels ? { label_source_layer: LabelSourceLayerOf(layer.uid) } : {}),
    // Overview levels use the layer's color, as on screen (the web UI's ExportLayerOf).
    ...(overview ? { overview: { levels: overview.map(l => ({ ...l, tile_url: tileUrlOf(l.layer_id) })), color: layer.color ?? FALLBACK_COLOR } } : {}),
})

const styleOfLayer = (layer: RasterStyleLayer): readonly unknown[] =>
    (layer.layers as KazaLayer[] | null) ?? InitialStyle(GeomKindOf(layer.geomType ?? "Geometry"), layer.color ?? FALLBACK_COLOR)

/** Drops name and metadata from the exported style, so the hash (the cache key) does not change on every save. */
const buildStyle = (target: ExportTarget, overview: boolean): Record<string, unknown> | null => {
    const { output } = BuildMaplibreStyle(target, exportOptions(overview))
    if (!output) { return null }
    const { name: _name, metadata: _metadata, ...rest } = output
    return rest as Record<string, unknown>
}

/** A layer's raster style (MapLibre) and label point columns. overview is the finished levels (null to leave them out). */
export const RasterStyleOf = (layer: RasterStyleLayer, overview: readonly TableOverviewLevel[] | null = null): RasterStyle => {
    const style = styleOfLayer(layer)
    // For layers with restricted columns, only label columns that are in the tiles (labels on removed columns are not drawn).
    // If none remain, no point layer is made.
    const tileColumns = layer.tileColumns
    const used = labelColumnsOf(layer.uid, style)
    const fitted = used && tileColumns ? used.filter(c => tileColumns.includes(c)) : used
    const labelColumns = fitted?.length ? fitted : null
    return { style: buildStyle({ kind: "layer", layer: exportLayerOf(layer, style, !!labelColumns, overview) }, !!overview), labelColumns }
}

/** State of the overview levels. null if there are none (not built, removed, or the tile server cannot be reached). */
const overviewLevels = async (uid: string): Promise<TableOverviewLevel[] | null> => {
    const ids = SavedOverviewLayerIds(uid)
    const { rows } = await LookupTileLayers(ids, { quiet: true })
    return OverviewLevelsOf(ids, rows, "")
}

/**
 * Builds the raster style after checking the overview levels (sent as part of a save). pending means the levels are still being
 * built (WatchRasterOverview sends it again when done). If it cannot be built, style is null and the save still goes through
 * (the tile server answers that layer's `.png` with no_style).
 */
export const RasterStyleFor = async (layer: RasterStyleLayer): Promise<RasterStyle & { pending: boolean }> => {
    try {
        const levels = await overviewLevels(layer.uid)
        const ready = !!levels && levels.every(l => l.ready)
        return { ...RasterStyleOf(layer, ready ? levels : null), pending: !!levels && !ready && levels.some(l => l.building) }
    } catch (e) {
        console.warn("[RASTER_STYLE]", "could not build the raster style", layer.uid, (e as Error)?.message)
        return { style: null, labelColumns: null, pending: false }
    }
}

/** Attribution of a table, for building the style during a save. null for layers without a table or tables without attribution. */
export const TableAttributionFor = async (tableUid: string | null): Promise<string | null> => {
    if (!tableUid) { return null }
    const row = await First<{ properties: Record<string, unknown> | null }>(`SELECT properties FROM $T{tables_info_live} WHERE uid = $1`, tableUid)
    return TableAttributionOf(row?.properties)
}

interface LiveLayerRow {
    uid: string
    name: string | null
    style: { style?: { layers?: unknown[] } } | null
    color: string | null
    geom_column: { geom_type?: string | null } | null
    table_properties: Record<string, unknown> | null
    /** The layer's tile_columns (read as jsonb; null if none). */
    tile_columns: string[] | null
}

// Reads map_layers_live as l, together with the table's attribution.
const LIVE_FROM = "$T{map_layers_live} l"
const LIVE_COLUMNS = "l.uid, l.name, l.style, l.color, l.geom_column, l.properties->'tile_columns' AS tile_columns, (SELECT t.properties FROM $T{tables_info_live} t WHERE t.uid = l.table_uid) AS table_properties"

const toStyleLayer = (r: LiveLayerRow): RasterStyleLayer => ({
    uid: r.uid.trim(), name: r.name ?? r.uid.trim(), layers: r.style?.style?.layers ?? null, geomType: r.geom_column?.geom_type ?? null, color: r.color,
    attribution: TableAttributionOf(r.table_properties),
    tileColumns: r.tile_columns,
})

/** Rebuilds the style from the live version and sends it (after overview levels finish, or a CLI resend). pending means still building. */
const sendLiveLayer = async (r: LiveLayerRow): Promise<{ sent: boolean, pending: boolean }> => {
    const layer = toStyleLayer(r)
    const { style, labelColumns, pending } = await RasterStyleFor(layer)
    if (!style) { return { sent: false, pending } }
    await PatchTileLayerSettings(layer.uid, { style, label_columns: labelColumns })
    return { sent: true, pending }
}

/** Interval and count for polling overview levels (every 30 s, up to 24 h). After giving up, the next save, startup or CLI resend includes them. */
const WATCH_INTERVAL_MS = 30_000
const WATCH_MAX_ROUNDS = 2880
const watching = new Set<string>()
/** Number of layers being watched. The golden tests wait for 0 before looking at what was sent to the tile-server. */
export const WatchingRasterOverviews = (): number => watching.size

/**
 * Resends the raster style once the overview levels are built, and also the maps containing the layer. Called (not awaited) after
 * a save, the startup overview build, or a map save. If the levels disappear or fail, it is sent without them.
 * A layer is not watched twice at once. Watching stops when the API restarts (levels built at startup by
 * BackfillSavedLayerOverviews are watched again).
 */
export const WatchRasterOverview = (uid: string): void => {
    if (watching.has(uid)) { return }
    watching.add(uid)
    void (async () => {
        try {
            // Whether a build in progress was ever seen. If not, maps are not resent (so maps are not sent on every startup).
            let waited = false
            for (let i = 0; i < WATCH_MAX_ROUNDS; i++) {
                const levels = await overviewLevels(uid).catch(() => undefined)
                // Unreachable (undefined): try next time. Still building: keep waiting.
                const building = !!levels && !levels.every(l => l.ready) && levels.some(l => l.building)
                if (levels !== undefined && !building) {
                    const row = await First<LiveLayerRow>(`SELECT ${LIVE_COLUMNS} FROM ${LIVE_FROM} WHERE l.uid = $1`, uid)
                    if (row) { await sendLiveLayer(row) }
                    // After waiting for the levels, also resend the maps containing this layer (cache_buster is not raised).
                    if (waited) {
                        for (const m of await Rows<{ uid: string }>(MAPS_WITH_LAYER_SQL, uid) ?? []) { SendMapRasterStyle(m.uid.trim(), { bump: false }) }
                    }
                    return
                }
                if (building) { waited = true }
                await new Promise(resolve => setTimeout(resolve, WATCH_INTERVAL_MS).unref())
            }
        } catch (e) {
            console.warn("[RASTER_STYLE]", "could not resend the raster style after the overview was built", uid, (e as Error)?.message)
        } finally {
            watching.delete(uid)
        }
    })()
}

/**
 * Rebuilds and sends the raster styles of all saved layers and maps (only uids / mapUids when given). Used by the CLI
 * `kazamap raster-styles resend` for layers and maps saved before styles were sent, or when an upgrade changes the conversion.
 * Ones still building overview levels (pending) are sent without them; the CLI does not wait, so run it again once they finish.
 * Map cache_buster is not raised (only maps whose style changed are redrawn).
 */
export const ResendRasterStyles = async (
    { uids, mapUids }: { uids?: string[], mapUids?: string[] } = {},
): Promise<{ sent: number, failed: string[], missing: string[], pending: string[], maps: { sent: number, failed: string[], missing: string[] } }> => {
    const all = !uids?.length && !mapUids?.length
    const rows = uids?.length
        ? await Rows<LiveLayerRow>(`SELECT ${LIVE_COLUMNS} FROM ${LIVE_FROM} WHERE l.uid = ANY($1::text[]) ORDER BY l.created_at, l.uid`, [uids]) ?? []
        : all ? await Rows<LiveLayerRow>(`SELECT ${LIVE_COLUMNS} FROM ${LIVE_FROM} ORDER BY l.created_at, l.uid`) ?? [] : []
    const found = new Set(rows.map(r => r.uid.trim()))
    const failed: string[] = []
    const pending: string[] = []
    let sent = 0
    for (const r of rows) {
        try {
            const result = await sendLiveLayer(r)
            if (result.sent) { sent++ } else { failed.push(r.uid.trim()) }
            if (result.pending) { pending.push(r.uid.trim()) }
        } catch (e) {
            console.warn("[RASTER_STYLE]", "could not send the raster style", r.uid.trim(), (e as Error)?.message)
            failed.push(r.uid.trim())
        }
    }
    const maps = mapUids?.length
        ? await Rows<{ uid: string }>(`SELECT uid FROM $T{maps_live} WHERE uid = ANY($1::text[]) ORDER BY created_at, uid`, [mapUids]) ?? []
        : all ? await Rows<{ uid: string }>(`SELECT uid FROM $T{maps_live} ORDER BY created_at, uid`) ?? [] : []
    const foundMaps = new Set(maps.map(m => m.uid.trim()))
    const mapResult = { sent: 0, failed: [] as string[], missing: (mapUids ?? []).filter(u => !foundMaps.has(u)) }
    for (const m of maps) {
        const uid = m.uid.trim()
        try {
            const result = await sendMap(uid, false)
            if (result.sent) { mapResult.sent++ } else { mapResult.failed.push(uid) }
            pending.push(...result.pending.map(l => `${l} (map ${uid})`))
        } catch (e) {
            console.warn("[RASTER_STYLE]", "could not send the map raster style", uid, (e as Error)?.message)
            mapResult.failed.push(uid)
        }
    }
    return { sent, failed, missing: (uids ?? []).filter(u => !found.has(u)), pending, maps: mapResult }
}

// ---------------------------------------------------------------------------
// Per map

// Maps containing a layer (resent when its overview levels finish). $1 = layer uid
const MAPS_WITH_LAYER_SQL = `SELECT uid FROM $T{maps_live} WHERE json_typeof(layers) = 'array' AND layers::jsonb @> jsonb_build_array(jsonb_build_object('layer_uid', $1::text))`

/** Items of a map (maps.layers). Malformed items are skipped, as in service/maps.ts. */
const mapItemsOf = (v: unknown): (ArrangeItem & { style?: LayerStyle })[] =>
    (Array.isArray(v) ? v : []).flatMap(i => {
        const item = i as { layer_uid?: unknown, visible?: unknown, opacity?: unknown, style?: unknown }
        if (typeof item?.layer_uid !== "string") { return [] }
        return [{
            uid: item.layer_uid.trim(),
            visible: item.visible !== false,
            opacity: typeof item.opacity === "number" ? item.opacity : 1,
            ...(item.style && typeof item.style === "object" ? { style: item.style as LayerStyle } : {}),
        }]
    })

/** Whether labels can be placed on points: the tile server layer's label_columns cover both the layer style and the map-specific style. */
const canUseLabels = (uid: string, styles: readonly (readonly unknown[])[], tileRow: TileLayerRow | undefined): boolean => {
    const columns = tileRow?.label_columns
    if (!columns?.length) { return false }
    try {
        return styles.every(style => CanUseLabelPoints(ToMaplibreLayers(style, { sourceId: "kz", sourceLayer: uid }), columns))
    } catch (e) {
        if (e instanceof StyleError) { return false }
        throw e
    }
}

/**
 * A map's raster style and its layers (the tile server's layer_ids: visible layers and included overview levels).
 * pending lists layers still building overview levels. null if the map does not exist.
 */
export const MapRasterStyleOf = async (mapUid: string): Promise<{ style: Record<string, unknown> | null, layerIds: string[], pending: string[] } | null> => {
    const map = await First<{ uid: string, layers: unknown }>(`SELECT uid, layers FROM $T{maps_live} WHERE uid = $1`, mapUid)
    if (!map) { return null }
    const items = mapItemsOf(map.layers)
    const uids = _.uniq(items.map(i => i.uid))
    const rows = uids.length ? await Rows<LiveLayerRow>(`SELECT ${LIVE_COLUMNS} FROM ${LIVE_FROM} WHERE l.uid = ANY($1::text[])`, [uids]) ?? [] : []
    const layers = rows.map(toStyleLayer)
    const tile = (await LookupTileLayers([...layers.map(l => l.uid), ...layers.flatMap(l => SavedOverviewLayerIds(l.uid))], { quiet: true })).rows
    const pending: string[] = []
    const layerIds: string[] = []
    const visible = new Set(items.filter(i => i.visible).map(i => i.uid))
    const exportLayers = layers.map(layer => {
        const levels = OverviewLevelsOf(SavedOverviewLayerIds(layer.uid), tile, "")
        const ready = !!levels && levels.every(l => l.ready)
        if (levels && !ready && levels.some(l => l.building)) { pending.push(layer.uid) }
        const style = styleOfLayer(layer)
        const overrides = items.filter(i => i.uid === layer.uid && i.style?.style?.layers).map(i => i.style!.style.layers)
        if (visible.has(layer.uid)) { layerIds.push(layer.uid, ...(ready ? levels!.map(l => l.layer_id) : [])) }
        return exportLayerOf(layer, style, canUseLabels(layer.uid, [style, ...overrides], tile.get(layer.uid)), ready ? levels : null)
    })
    const style = buildStyle({ kind: "map", uid: map.uid.trim(), name: "", items, layers: exportLayers, view: null }, true)
    return { style, layerIds: _.uniq(layerIds), pending: _.uniq(pending) }
}

/** Builds and sends a map's style. For layers still building overview levels, WatchRasterOverview resends this map when done. */
const sendMap = async (mapUid: string, bump: boolean, regenerate = false): Promise<{ sent: boolean, pending: string[], info: TileMapInfo | null }> => {
    const built = await MapRasterStyleOf(mapUid)
    if (!built?.style) { return { sent: false, pending: built?.pending ?? [], info: null } }
    const urlId = (GetConfig<AppConfig>("app") || {}).map_raster_url ?? "random"
    const info = await PutTileMapStyle(mapUid, {
        style: built.style, layer_ids: built.layerIds, bump_cache_buster: bump, url_id: urlId, ...(regenerate ? { regenerate_public_id: true } : {}),
    })
    for (const uid of built.pending) { WatchRasterOverview(uid) }
    return { sent: true, pending: built.pending, info }
}

// Sends for the same map (save, delete) are queued, so an older style cannot arrive after a newer one on quick saves.
const mapQueues = new Map<string, Promise<void>>()

const enqueueMap = (mapUid: string, task: () => Promise<void>): void => {
    const next = (mapQueues.get(mapUid) ?? Promise.resolve()).then(task).catch(e => {
        console.warn("[RASTER_STYLE]", "could not send the map raster style", mapUid, (e as Error)?.message)
    })
    mapQueues.set(mapUid, next)
    void next.finally(() => { if (mapQueues.get(mapUid) === next) { mapQueues.delete(mapUid) } })
}

/**
 * Sends a map's raster style to the tile server (not awaited; failures are only logged and do not stop the map save).
 * bump is for map saves (raises cache_buster). Saves still work when the tile server is unreachable (no TILE_SERVER_INTERNAL_URL).
 */
export const SendMapRasterStyle = (mapUid: string, { bump }: { bump: boolean }): void => {
    enqueueMap(mapUid, async () => { await sendMap(mapUid, bump) })
}

/**
 * The web UI's "refresh map image" (raises cache_buster) and "regenerate URL" (regenerate; a new id only for unguessable ids).
 * Queued like a save and awaited; returns the tile server's row. null if nothing was sent (no map, or the style cannot be built).
 * Tile server failures are thrown.
 */
export const RefreshMapRaster = (mapUid: string, { regenerate }: { regenerate: boolean }): Promise<TileMapInfo | null> =>
    new Promise((resolve, reject) => {
        enqueueMap(mapUid, async () => {
            try {
                resolve((await sendMap(mapUid, !regenerate, regenerate)).info)
            } catch (e) {
                reject(e)
            }
        })
    })

/** Resends all map styles without raising cache_buster (when map_raster_url in app.yaml changes, which changes URL ids). Not awaited. */
export const ResendAllMapRasterStyles = async (): Promise<void> => {
    if (!DBValidConfig()) { return }
    for (const m of await Rows<{ uid: string }>(`SELECT uid FROM $T{maps_live} ORDER BY created_at, uid`) ?? []) { SendMapRasterStyle(m.uid.trim(), { bump: false }) }
}

/** Removes the tile server's style when a map is deleted (not awaited). */
export const DeleteMapRasterStyle = (mapUid: string): void => {
    enqueueMap(mapUid, () => DeleteTileMapStyle(mapUid))
}
