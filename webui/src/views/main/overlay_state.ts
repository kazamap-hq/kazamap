import UseApiManager from "@_manager/api"
import { type UseQueryResult, useQueries, useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import { IsLabelPointLayer } from "kazamap-shared/style"
import type { AxiosError } from "axios"
import type { Layer } from "kazamap-shared/types/layers"
import type { RasterRecord } from "kazamap-shared/types/raster"
import type { TableLayer, TableListItem } from "kazamap-shared/types/tables"
import type * as maplibregl from "maplibre-gl"
import { useEffect, useMemo, useState } from "react"
import {
    type GeomKind, LayerAttribution, type UserLayer, kazamapTileUrl, fromZoom, geomKind, highlightLayers, initialStyle, overviewUserLayers, toUserLayerSpecs, useLayers,
} from "./map/utils"
import { RasterUserLayer } from "./raster/layer"

// Overlays existing tables, saved layers and imported rasters on a map.
// Used to compare data before import with existing data (e.g. municipality polygons): inside the extent, no duplicates, no offsets.
// - A table: POST /tables/:uid/layer (a direct layer). Same react-query key as the map of the table view, so the registration is shared.
// - A saved layer: GET /layers (the user's own; same ['layers'] key as the list in the save dialog).
// - An imported raster: GET /rasters (the COG is read directly via cog://; raster_layer.ts).
// - What is overlaid, its color and opacity are remembered in localStorage (a per-viewer preference, shared by the import map and the table view map).
// Overlays are drawn below the main layers (the data being imported / the open table).
// Zoom simplification: if the table (its settings) or the saved layer (its settings) has levels, zoomed-out views are drawn from the levels (heatmap).
//
// The "surroundings" overlays of the geometry editing screen use the same mechanism, with three differences:
// - They are remembered under another key (GEOM_EDIT_OVERLAY_STORAGE_KEY): overlays to compare and overlays to snap to have different purposes.
// - A table is held per column (the same table can appear with different columns; geom_column is always set). The open table can be chosen too, if not the column being edited.
// - Each item has a snap on/off switch (snap).

const STORAGE_KEY = "kazamap:overlays"
/** Storage key of the "surroundings" overlays of the geometry editing screen (one per user, not per table) */
export const GEOM_EDIT_OVERLAY_STORAGE_KEY = "kazamap:geom_edit:overlays"
/** Maximum number of overlays (so that tile requests do not grow too much) */
export const OVERLAY_MAX = 8
/** Colors of overlays (easy to tell from the primary / secondary colors of the main layers; the first unused one is taken in the order added) */
export const OVERLAY_COLORS = ["#e6194b", "#3cb44b", "#f58231", "#911eb4", "#9a6324", "#f032e6", "#008080", "#808000"]
const OVERLAY_SELECTED = "#ffb300"

/** What kind of thing is overlaid */
export type OverlayKind = "table" | "layer" | "raster"
/** One overlaid item. */
export interface OverlayItem {
    kind: OverlayKind
    /** uid of tables_info for a table, of map_layers for a layer, of rasters for a raster */
    uid: string
    /** Geometry column of a table (null means the first column) */
    geom_column: string | null
    color: string
    opacity: number
    visible: boolean
    /** Whether to snap to it (used only by the "surroundings" overlays of the geometry editing screen; on when absent; rasters never snap) */
    snap?: boolean
}

type OverlayRef = Pick<OverlayItem, "kind" | "uid"> & { geom_column?: string | null }
/** Key that points at an item in the list. A table includes its column when decided (the same table can be held with different columns; "overlay" holds one per table, so keys never collide there). */
export const overlayKey = (o: OverlayRef) => o.kind === "table" && o.geom_column ? `${o.kind}:${o.uid}:${o.geom_column}` : `${o.kind}:${o.uid}`
/** id of the userLayer of an overlaid item */
export const overlayLayerId = (o: OverlayRef) => `overlay:${overlayKey(o)}`

const isOverlayItem = (v: unknown): v is OverlayItem => {
    const o = v as Partial<OverlayItem>
    return !!o && (["table", "layer", "raster"] as OverlayKind[]).includes(o.kind as OverlayKind) && typeof o.uid === "string"
        && typeof o.color === "string" && typeof o.opacity === "number" && typeof o.visible === "boolean"
}

const readStored = (storageKey: string): OverlayItem[] => {
    try {
        const parsed = JSON.parse(localStorage.getItem(storageKey) ?? "[]") as unknown
        return Array.isArray(parsed) ? parsed.filter(isOverlayItem).slice(0, OVERLAY_MAX) : []
    } catch {
        return []
    }
}

/** The overlay list, remembered in localStorage. storageKey is for when the geometry editing screen remembers its "surroundings" overlays separately. */
export const useOverlayState = (storageKey: string = STORAGE_KEY) => {
    const [items, setItems] = useState<OverlayItem[]>(() => readStored(storageKey))
    useEffect(() => {
        try {
            localStorage.setItem(storageKey, JSON.stringify(items))
        } catch (e) {
            console.warn("OVERLAY_STORAGE", e)
        }
    }, [items, storageKey])
    return [items, setItems] as const
}

const errorReason = (e: unknown) => (e as AxiosError<{ reason?: string }>)?.response?.data?.reason
const errorStatus = (e: unknown) => (e as AxiosError)?.response?.status

/** Picks only what is used from the useQueries results (a fixed function re-creates the result only when it changes) */
const combineLayerResults = (results: UseQueryResult<TableLayer>[]) =>
    results.map(r => ({ data: r.data, isFetching: r.isFetching, isError: r.isError, error: r.error }))

/** The resolved overlay (tile URL, etc.). Also holds loading and failure. */
export interface ResolvedOverlay {
    item: OverlayItem
    label: string
    /** For a table */
    table?: TableListItem
    tableLayer?: TableLayer
    savedLayer?: Layer
    raster?: RasterRecord
    loading: boolean
    /** Reason of a failure (the key of the error text of table_map) */
    error: string | null
}

/** The imported rasters (GET /rasters). Visible to all users. */
export const useRasters = () => {
    const { GetRows } = UseApiManager()
    return useQuery({ queryKey: ["rasters"], queryFn: () => GetRows<RasterRecord>("rasters"), staleTime: 60_000 })
}

/** The geometry column a table item draws (the chosen one; the first one if none or not found) */
const tableGeom = (o: OverlayItem, tables: TableListItem[] | undefined) => {
    const table = tables?.find(t => t.uid === o.uid)
    const geom = (table?.geom_columns ?? []).find(g => g.name === o.geom_column) ?? _.first(table?.geom_columns ?? [])
    return { table, geom: geom?.name ?? null }
}

/**
 * Turns overlays into map layers. exclude (uid of the open table) is not overlaid.
 * With excludeColumn, only that column of the exclude table is left out (geometry editing screen: the column being edited is drawn as the main layer; other columns can be overlaid).
 * The returned userLayers go at the head of MapView's userLayers (below the main layers).
 */
export const useOverlayLayers = (items: OverlayItem[], exclude?: string | null, excludeColumn?: string | null) => {
    const { GetRows, PostFirst } = UseApiManager()
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
    const savedLayers = useLayers()
    const rasters = useRasters()
    const active = useMemo(() => items.filter(o => {
        if (o.kind !== "table" || o.uid !== exclude) { return true }
        return excludeColumn != null && tableGeom(o, tables.data).geom !== excludeColumn
    }), [items, exclude, excludeColumn, tables.data])

    // Geometry column of a table (the api decides which are readable with the effective role; here: the first column or the chosen one)
    const tableTargets = useMemo(() => active.filter(o => o.kind === "table").map(o => ({ item: o, ...tableGeom(o, tables.data) })), [active, tables.data])
    // Same key as the map of the table view (table_map.tsx): no filter, no reference label column = null. Opening the same table reuses the registration
    const layerResults = useQueries({
        queries: tableTargets.map(t => ({
            queryKey: ["table_layer", t.item.uid, t.geom, null, null],
            queryFn: () => PostFirst<TableLayer>(`tables/${encodeURIComponent(t.item.uid)}/layer`, { geom_column: t.geom }).then(r => {
                if (!r) { throw new Error("empty layer response") }
                return r
            }),
            enabled: !!t.geom,
            staleTime: Infinity,
            retry: (count: number, e: unknown) => count < 1 && !((errorStatus(e) ?? 500) < 500),
        })),
        combine: combineLayerResults,
    })

    const resolved = useMemo<ResolvedOverlay[]>(() => active.map(item => {
        if (item.kind === "table") {
            const i = tableTargets.findIndex(t => t.item === item)
            const t = tableTargets[i]
            const q = layerResults[i]
            const missing = !tables.isPending && !t?.table
            return {
                item,
                label: t?.table ? `${t.table.table_schema}.${t.table.table_name}` : item.uid,
                table: t?.table,
                tableLayer: q?.data,
                loading: !!q?.isFetching || tables.isPending,
                error: missing ? "table_deleted" : !t?.geom ? "no_geometry" : q?.isError ? (errorReason(q.error) ?? "load_failed") : null,
            }
        }
        if (item.kind === "raster") {
            const raster = rasters.data?.find(r => r.uid === item.uid)
            return {
                item,
                label: raster?.name ?? item.uid,
                raster,
                loading: rasters.isPending,
                error: !rasters.isPending && !raster ? "table_deleted" : null,
            }
        }
        const saved = savedLayers.data?.find(l => l.uid === item.uid)
        return {
            item,
            label: saved?.name ?? item.uid,
            savedLayer: saved,
            loading: savedLayers.isPending,
            error: !savedLayers.isPending && !saved ? "table_deleted" : null,
        }
    }), [active, tableTargets, layerResults, tables.isPending, savedLayers.data, savedLayers.isPending, rasters.data, rasters.isPending])

    const userLayers = useMemo<UserLayer[]>(() => resolved.flatMap((r): UserLayer[] => {
        if (!r.item.visible) { return [] }
        // Overlays are drawn with the color and opacity chosen on the overlay side, to be easy to compare (saved layers too, not their saved style)
        const highlight = { selected: OVERLAY_SELECTED, hover: OVERLAY_SELECTED }
        const opts = { opacity: r.item.opacity, fillOpacity: 0.15 }
        const layers = (kind: GeomKind, sourceLayer: string) =>
            [...toUserLayerSpecs(initialStyle(kind, r.item.color, opts), sourceLayer), ...highlightLayers(kind, sourceLayer, highlight, opts)]
        if (r.tableLayer) {
            const overview = overviewUserLayers(overlayLayerId(r.item), r.tableLayer.overview, r.item.color, r.item.opacity)
            const specs = layers(geomKind(r.tableLayer.geom_type), r.tableLayer.source_layer)
            return [...overview?.layers ?? [], {
                id: overlayLayerId(r.item),
                source: {
                    type: "vector",
                    tiles: [kazamapTileUrl(r.tableLayer.tile_url)],
                    ...(r.tableLayer.key_property ? { promoteId: r.tableLayer.key_property } : {}),
                },
                layers: overview ? fromZoom(specs, overview.minzoom) : specs,
                ...LayerAttribution(r.table?.properties),
            }]
        }
        if (r.raster) {
            return [RasterUserLayer(overlayLayerId(r.item), r.raster, r.item.opacity)]
        }
        if (r.savedLayer) {
            // A query layer takes the attribution of the table that was open when it was made (if recorded), same as useOpenMapUserLayers in map/open_map.ts
            const tableUid = r.savedLayer.table?.uid
            const overview = overviewUserLayers(overlayLayerId(r.item), r.savedLayer.overview?.levels, r.item.color, r.item.opacity)
            const specs = layers(geomKind(r.savedLayer.geom_type ?? "Geometry"), r.savedLayer.source_layer)
            return [...overview?.layers ?? [], {
                id: overlayLayerId(r.item),
                source: { type: "vector", tiles: [kazamapTileUrl(r.savedLayer.tile_url)] },
                layers: overview ? fromZoom(specs, overview.minzoom) : specs,
                ...LayerAttribution(tableUid ? tables.data?.find(t => t.uid === tableUid)?.properties : null),
            }]
        }
        return []
    }), [resolved, tables.data])

    return { resolved, userLayers, tables: tables.data, savedLayers: savedLayers.data, rasters: rasters.data }
}

/** A feature of an overlaid item at the clicked point (a table by key, a layer by properties) */
export interface OverlayHit {
    overlay: ResolvedOverlay
    /** Row key of a table (passed to GET /tables/:uid/rows/:pk) */
    key: string | null
    properties: Record<string, unknown>
}

/** Features of the overlaid items inside box (a clicked point or a box), topmost first. Layers not on the map yet are skipped. */
export const queryOverlayFeatures = (
    map: maplibregl.Map, box: maplibregl.PointLike | [maplibregl.PointLike, maplibregl.PointLike], overlays: ResolvedOverlay[], userLayers: UserLayer[],
): OverlayHit[] => {
    const hits: OverlayHit[] = []
    for (const r of [...overlays].reverse()) {
        const u = userLayers.find(l => l.id === overlayLayerId(r.item))
        if (!u) { continue }
        // Drop the label points of polygons (`<id>:label`): they have no key or other columns, so the polygon below is hit instead
        const ids = u.layers.filter(l => !IsLabelPointLayer(l.id)).map(l => `kazamap:user:${u.id}:${l.id}`).filter(id => map.getLayer(id))
        if (!ids.length) { continue }
        const keyProperty = r.tableLayer?.key_property ?? null
        const seen = new Set<string>()
        for (const f of map.queryRenderedFeatures(box, { layers: ids })) {
            const key = keyProperty ? f.properties?.[keyProperty] : null
            const id = typeof key === "string" ? key : JSON.stringify(f.properties)
            if (seen.has(id)) { continue }
            seen.add(id)
            hits.push({ overlay: r, key: typeof key === "string" ? key : null, properties: f.properties ?? {} })
            if (hits.length >= 20) { return hits }
        }
    }
    return hits
}
