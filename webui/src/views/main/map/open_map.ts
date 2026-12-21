import { getDialog } from "@_components/useDialog"
import { AppDataContext } from "@_data/index"
import UseApiManager from "@_manager/api"
import { useMainLocale } from "@_src/locales/helper"
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import { ApplyOpacity, RepresentativeColor, ValidateLayers } from "kazamap-shared/style"
import { ArrangeMapLayers, IsLayerDrawable } from "kazamap-shared/style/export"
import type { UserRole } from "kazamap-shared/types/auth"
import type { Layer, LayerCreateRequest, LayerStyle } from "kazamap-shared/types/layers"
import { ServedFonts } from "kazamap-shared/types/map"
import type { MapDoc, MapLayerItem, MapSummary } from "kazamap-shared/types/maps"
import type { TableLayer } from "kazamap-shared/types/tables"
import { useContext, useEffect, useMemo, useState } from "react"
import {
    AttributionOf, type StyleDraft, type UserLayer, fromZoom, geomKind, initialStyle, kazamapTileUrl, overviewUserLayers, savedLayerSpecs, savedStyleMinzoom, toLayerStyle, toUserLayerSpecs, useMapSettings,
    useTableDisplayNames, useTableSources, withDraftStyle,
} from "./utils"
import type { TableLayerStatus } from "../table/layer_status"

// The open map: the map currently being viewed. It is the item list shown in the map section (bundle.tsx) and what "Add to map" in the data and layer sections adds to.
// - The item list mixes saved layers (kind: "layer") and tables that are not layers yet (kind: "table", from "Add to map" in the data section).
//   A table row is drawn with an on-the-fly layer (POST /tables/:uid/layer) and is made a layer when the map is saved (it is not in the saved map until then).
// - The map is always a saved map (there is no untitled draft in localStorage any more). There may be no open map (first visit, or the map was deleted).
// - Opening a saved map (maps) reads the item list from it (GET /maps/:uid). Changes are kept per map in localStorage (kazamap:map_edits)
//   and survive opening other maps and reloading. The last viewed map (kazamap:open_map) is only a uid. A layer that is no longer visible is not removed but marked as a deleted layer (the row stays until saved again).
// - A layer row can have a map-specific style (style, the item's style in maps). It is used instead of the layer's style when drawing;
//   if it no longer passes validation (ValidateLayers, served fonts) the layer's style is used and the item list shows "no longer fits" (it is never dropped silently).
// The contents of layers (style, tile URL, state of the source table) come from GET /layers (['layers']). The item list is front first (drawn from the top of the list down, so the top ends up in front).

/** The old draft, which no longer exists. Removed if it is still there */
const OLD_DRAFT_KEY = "kazamap:working_map"
/** The last viewed map (only the uid; it used to keep unsaved changes too) */
const OPEN_KEY = "kazamap:open_map"
/** Unsaved changes per map (map uid to MapEdits) */
const EDITS_KEY = "kazamap:map_edits"
/** Whether the map section last showed the list or the contents (per tab: sessionStorage) */
const MAP_VIEW_KEY = "kazamap:map_view"

export type MapView = "list" | "content"

/** What the map section showed last (the list when nothing is remembered) */
export const ReadMapView = (): MapView => {
    try {
        return sessionStorage.getItem(MAP_VIEW_KEY) === "content" ? "content" : "list"
    } catch {
        return "list"
    }
}

/** Remembers whether the map section shows the list or the contents */
export const WriteMapView = (view: MapView) => {
    try {
        sessionStorage.setItem(MAP_VIEW_KEY, view)
    } catch (e) {
        console.warn("WORKING_MAP_STORAGE", e)
    }
}

interface OpenMapItemBase {
    visible: boolean
    /** 0 to 1. Multiplied into the sublayers' `*-opacity` when drawing (the saved style is not changed; see ApplyOpacity) */
    opacity: number
}

/** Saved layer */
export interface OpenMapLayerItem extends OpenMapItemBase {
    kind: "layer"
    /** uid of map_layers */
    uid: string
    /** Map-specific style (the layer's style when absent) */
    style?: LayerStyle
}

/** A table that is not a layer yet. It is drawn with the initial style of this color (the simple color; it is also made a layer with this style when saved) */
export interface OpenMapTableItem extends OpenMapItemBase {
    kind: "table"
    /** Table uid (called uid because it is looked up in the same list as layer uids) */
    uid: string
    /** The geometry column drawn (the first one, same as the preview) and its type */
    geom: string
    geomType: string
    /** Table name (the default name when made a layer; display uses the display name) */
    name: string
    /** Fill color (inside the point). line is the line color (around the point), and fillOpacity is the fill opacity (the initial style's default when absent) */
    color: string
    line?: string
    fillOpacity?: number
}

/** An item of the open map */
export type OpenMapItem = OpenMapLayerItem | OpenMapTableItem

/** The parts of a map's contents that make it "unsaved" when changed (the view is only put in at "Save") */
export interface OpenMapState {
    items: OpenMapItem[]
    /** Id of the basemap (null is the default, which MapView picks) */
    basemap: string | null
}

/** Unsaved changes of a map: what was changed, and the version when the change started (base_created_at of the PUT) */
interface MapEdits {
    base: string
    state: OpenMapState
}

/** The last viewed map */
interface OpenMap {
    uid: string
}

/** The map being viewed (none, or a saved map; doc is undefined until it has been read) */
export type CurrentMap = { kind: "none" } | { kind: "saved", uid: string, doc: MapDoc | undefined }

const EMPTY_STATE: OpenMapState = { items: [], basemap: null }
const NO_UIDS: string[] = []
/** Roles that can see other people's layers (same as LAYER_ADMIN_ROLES in the api). For other roles, layers not in the list are not visible */
const OTHERS_LAYER_ROLES: UserRole[] = ["admin"]

/** Whether the layer can be shown on the map (a table layer whose source table is gone, cannot be followed or is not visible is not shown; shared with export; shared/style/export) */
export const isDrawable: (layer: Layer) => boolean = IsLayerDrawable

// ---- localStorage ----

const readJson = (key: string): unknown => {
    try {
        return JSON.parse(localStorage.getItem(key) ?? "null")
    } catch {
        return null
    }
}

const writeJson = (key: string, value: unknown) => {
    try {
        if (value === null) {
            localStorage.removeItem(key)
        } else {
            localStorage.setItem(key, JSON.stringify(value))
        }
    } catch (e) {
        console.warn("WORKING_MAP_STORAGE", e)
    }
}

const isLayerStyle = (v: unknown): v is LayerStyle => {
    const o = v as Partial<LayerStyle> | null | undefined
    return o?.type === "kazamap" && o.style?.version === 1 && Array.isArray(o.style.layers)
}

const toItem = (o: Record<string, unknown> | null): OpenMapItem[] => {
    if (!o || typeof o.uid !== "string" || typeof o.visible !== "boolean") { return [] }
    const base = { uid: o.uid, visible: o.visible, opacity: typeof o.opacity === "number" ? o.opacity : 1 }
    if (o.kind !== "table") { return [{ kind: "layer", ...base, ...(isLayerStyle(o.style) ? { style: o.style } : {}) }] }
    if (![o.geom, o.geomType, o.name, o.color].every(v => typeof v === "string")) { return [] }
    return [{
        kind: "table", ...base, geom: o.geom as string, geomType: o.geomType as string, name: o.name as string, color: o.color as string,
        ...(typeof o.line === "string" ? { line: o.line } : {}),
        ...(typeof o.fillOpacity === "number" ? { fillOpacity: o.fillOpacity } : {}),
    }]
}

const toItems = (v: unknown): OpenMapItem[] => Array.isArray(v) ? v.flatMap(o => toItem(o as Record<string, unknown> | null)) : []

const toState = (v: unknown): OpenMapState => {
    const o = v as Partial<OpenMapState> | null
    return { items: toItems(o?.items), basemap: typeof o?.basemap === "string" ? o.basemap : null }
}

const toEdits = (v: unknown): MapEdits | null => {
    const o = v as Partial<MapEdits> | null
    return o && typeof o.base === "string" ? { base: o.base, state: toState(o.state) } : null
}

const readOpen = (): OpenMap | null => {
    const o = readJson(OPEN_KEY) as Partial<OpenMap> | null
    return typeof o?.uid === "string" ? { uid: o.uid } : null
}

/** Unsaved changes per map (moves the changes in the old kazamap:open_map, if any) */
const readEdits = (): Record<string, MapEdits> => {
    const stored = readJson(EDITS_KEY)
    const out: Record<string, MapEdits> = {}
    if (stored && typeof stored === "object") {
        for (const [uid, v] of Object.entries(stored)) {
            const e = toEdits(v)
            if (e) { out[uid] = e }
        }
    }
    const old = readJson(OPEN_KEY) as { uid?: unknown, edits?: unknown } | null
    const oldEdits = typeof old?.uid === "string" ? toEdits(old.edits) : null
    if (oldEdits && typeof old?.uid === "string" && !out[old.uid]) { out[old.uid] = oldEdits }
    return out
}

/** Puts a layer at the top of the item list (made visible if it is already there) */
const withLayer = (items: OpenMapItem[], uid: string): OpenMapItem[] => items.some(i => i.uid === uid)
    ? items.map(i => i.uid === uid ? { ...i, visible: true } : i)
    : [{ kind: "layer", uid, visible: true, opacity: 1 }, ...items]

/** Puts a table that is not a layer at the top of the item list (made visible if it is already there) */
const withTable = (items: OpenMapItem[], table: Omit<OpenMapTableItem, "kind" | "visible" | "opacity">): OpenMapItem[] => items.some(i => i.uid === table.uid)
    ? items.map(i => i.uid === table.uid ? { ...i, visible: true } : i)
    : [{ kind: "table", ...table, visible: true, opacity: 1 }, ...items]

// ---- saved map <-> item list ----

/** Item list of the saved version (the preview in the list is drawn with it too) */
export const docItems = (doc: MapDoc) =>
    doc.layers.map((l): OpenMapItem => ({ kind: "layer", uid: l.layer_uid, visible: l.visible, opacity: l.opacity, ...(l.style ? { style: l.style } : {}) }))

/** Contents of the saved version */
const docState = (doc: MapDoc): OpenMapState => ({ items: docItems(doc), basemap: doc.basemap })

/**
 * The layers to save (invisible layers and tables that are not layers are dropped; the API accepts only visible layers).
 * keep: rows returned as they are, with their marker (`~position`, the uid the API put on rows that were missing) instead of being dropped. This is so that saving
 * does not delete a layer that may still be visible to other people (the API leaves rows returned with the marker as they are in storage). Not passed on create (POST).
 */
export const toMapLayers = (items: OpenMapItem[], missing: Set<string>, keep: Set<string> = new Set()): MapLayerItem[] =>
    items.flatMap(i => {
        if (i.kind !== "layer") { return [] }
        if (missing.has(i.uid)) { return keep.has(i.uid) ? [{ layer_uid: i.uid, visible: i.visible, opacity: i.opacity }] : [] }
        return [{ layer_uid: i.uid, visible: i.visible, opacity: i.opacity, ...(i.style ? { style: i.style } : {}) }]
    })

/** Fonts being served (GET /system/map; undefined until read, in which case fonts are not checked) */
export const useServedFonts = () => {
    const settings = useMapSettings()
    return useMemo(() => settings.data ? ServedFonts(settings.data) : undefined, [settings.data])
}

// Validation of the same value is remembered (it is called on every draw and for every row of the item list; the value lives in the item list's state, so a changed value is a different object)
const usableCache = new WeakMap<LayerStyle, { fonts: readonly string[] | undefined, ok: boolean }>()
/** Whether the map-specific style can be used (whether it passes validation; an expression whose column was removed cannot be told by validation, only by trying to draw it) */
export const isMapStyleUsable = (style: LayerStyle, fonts: readonly string[] | undefined) => {
    const hit = usableCache.get(style)
    if (hit && hit.fonts === fonts) { return hit.ok }
    const ok = ValidateLayers(style.style.layers, { fonts }).length === 0
    usableCache.set(style, { fonts, ok })
    return ok
}

/** Layer to draw or edit (when there is a usable map-specific style, the style and the list's color are replaced with it) */
export const withMapStyle = (layer: Layer, item: OpenMapItem | undefined, fonts: readonly string[] | undefined): Layer =>
    item?.kind === "layer" && item.style && isMapStyleUsable(item.style, fonts)
        ? { ...layer, style: item.style, color: RepresentativeColor(item.style.style.layers) ?? layer.color }
        : layer

/** Table rows of the item list (drawn, and made layers when saving) */
export const tableItemsOf = (items: readonly OpenMapItem[]): OpenMapTableItem[] => items.filter((i): i is OpenMapTableItem => i.kind === "table")

/** How a table row is drawn (the initial style with the simple color; it is also what is saved) */
export const tableItemStyle = (item: OpenMapTableItem, geomType: string) =>
    initialStyle(geomKind(geomType), item.color, { stroke: item.line, fillOpacity: item.fillOpacity, circleOpacity: item.fillOpacity })

/**
 * Makes layers from table rows (POST /layers one at a time; the style is the simple color of the item list). Returns the ones made (table uid to layer uid).
 * After making them, ['layers'] is refetched before returning (a layer missing from the list would be dropped from a draft and shown as a deleted layer).
 * Used when saving (switcher.tsx) and by "Make a layer" in the more menu of the item list.
 */
export const useCreateTableLayers = (tableStatus: ReadonlyMap<string, TableLayerStatus>) => {
    const { Post } = UseApiManager()
    const queryClient = useQueryClient()
    return async (targets: { item: OpenMapTableItem, name: string }[]): Promise<Map<string, string>> => {
        const made = new Map<string, string>()
        for (const { item, name } of targets) {
            try {
                const res = await Post<{ rows?: Layer[] }, true>("layers", {
                    name,
                    source: { kind: "table", table_uid: item.uid, geom_column: item.geom, filter: null },
                    style: toLayerStyle(tableItemStyle(item, tableStatus.get(item.uid)?.data?.geom_type ?? item.geomType)),
                    origin: "table_map",
                } satisfies LayerCreateRequest, { responseRaw: true, validateStatus: () => true })
                const layer = res.status === 200 ? res.data?.rows?.[0] : undefined
                if (layer) { made.set(item.uid, layer.uid) }
            } catch (e) {
                console.error("[WORKING_MAP]", "layer create failed", e)
            }
        }
        if (made.size) { await queryClient.invalidateQueries({ queryKey: ["layers"] }) }
        return made
    }
}

/**
 * Makes just one layer from a table row and replaces it with that layer in the same place (the map stays unsaved). Used by the item list's more menu and "Make a layer" in the table row drawer.
 * It asks for a name before making it. onMade is called in the same render as the replacement (to switch the drawer to the layer made). making is the row being made a layer.
 */
export const useMakeTableLayer = (openMap: OpenMapStore, tableStatus: ReadonlyMap<string, TableLayerStatus>) => {
    const { working_map: L, maps: LM } = useMainLocale()
    const displayNames = useTableDisplayNames()
    const createLayers = useCreateTableLayers(tableStatus)
    const [making, setMaking] = useState<string | null>(null)
    const makeLayer = async (item: OpenMapTableItem, onMade?: (layerUid: string) => void) => {
        const name = (await getDialog().prompt(LM.tables.name, { title: L.make_layer, defaultValue: displayNames.get(item.uid) ?? item.name }))?.trim()
        if (!name) { return }
        setMaking(item.uid)
        try {
            const made = await createLayers([{ item, name }])
            const uid = made.get(item.uid)
            if (uid) {
                openMap.replaceWithLayers(made)
                onMade?.(uid)
            } else {
                await getDialog().alert(L.make_layer_failed, { severity: "error" })
            }
        } finally {
            setMaking(null)
        }
    }
    return { making, makeLayer }
}

/** The user's own map list (GET /maps). Invalidate ['maps'] after writing */
/** What is added to a map from outside (addTo): a layer, or a table row (receives the colors in use and returns the row; null means do not add) */
export type MapAddItem = { layer: string } | { table: (used: Set<string>) => Omit<OpenMapTableItem, "kind" | "visible" | "opacity"> | null }

/** The user's own map list */
export const useMaps = () => {
    const { GetRows } = UseApiManager()
    return useQuery({ queryKey: ["maps"], queryFn: () => GetRows<MapSummary>("maps"), staleTime: 60_000 })
}

/**
 * A saved map (GET /maps/:uid; null when it no longer exists). The open map, style export and the list preview share the cache under the same key.
 * onFocus refetches when returning to the tab regardless of staleness (the app default is not to refetch; data/query).
 */
const fetchMapDoc = async (Get: ReturnType<typeof UseApiManager>["Get"], uid: string) => {
    const res = await Get<{ rows?: MapDoc[] }, true>(`maps/${encodeURIComponent(uid)}`, undefined, { responseRaw: true, validateStatus: s => [200, 404].includes(s) })
    return res.status === 200 ? res.data.rows?.[0] ?? null : null
}

export const useMapDoc = (uid: string | null, staleTime = 60_000, onFocus = false) => {
    const { Get } = UseApiManager()
    return useQuery({
        queryKey: ["maps", uid],
        queryFn: () => fetchMapDoc(Get, uid!),
        enabled: !!uid,
        staleTime,
        ...(onFocus ? { refetchOnWindowFocus: "always" as const } : {}),
    })
}

/** Whether the role can see layers not in the list (admin) */
const useSeesOthers = () => {
    const { state: appState } = useContext(AppDataContext)
    return !!appState.user && OTHERS_LAYER_ROLES.includes(appState.user.role)
}

/**
 * Fetches layers not in the list (other people's layers) one by one (GET /layers/:uid; null means it could not be fetched, so it is not visible). The open map and the map list preview use the same key.
 * combine is rebuilt only when the result changes (so the memo of userLayer is not broken every time).
 */
const useLayersByUid = (uids: string[]) => {
    const { Get } = UseApiManager()
    return useQueries({
        queries: uids.map(uid => ({
            // Placed under ['layers'] (refetched by the invalidate when a layer is written). A different key from ['layers', uid] of the table screen
            queryKey: ["layers", uid, "map"],
            queryFn: async () => {
                const res = await Get<{ rows?: Layer[] }, true>(`layers/${encodeURIComponent(uid)}`, undefined, { responseRaw: true, validateStatus: s => [200, 404].includes(s) })
                return res.status === 200 ? res.data.rows?.[0] ?? null : null
            },
            staleTime: 60_000,
        })),
        combine: results => results.map(r => r.data),
    })
}

/**
 * A layer opened at /layer/:uid that is in neither the list nor the item list (another person's layer an admin opened from "All" in the list). Fetched one at a time for an admin.
 * undefined while fetching, null when there is none (not fetched, or not visible).
 */
export const useOpenedOtherLayer = (uid: string | null, layers: Layer[] | undefined, extraLayers: Layer[]) => {
    const seesOthers = useSeesOthers()
    const uids = useMemo(
        () => uid && seesOthers && layers && !layers.some(l => l.uid === uid) && !extraLayers.some(l => l.uid === uid) ? [uid] : NO_UIDS,
        [uid, seesOthers, layers, extraLayers],
    )
    const [layer] = useLayersByUid(uids)
    return uids.length ? layer : null
}

/** Layers not in the list that the map list preview draws (fetched one by one regardless of role, as when opening; ones the API said are not visible are not fetched) */
export const usePeekExtraLayers = (peek: MapDoc | null, layers: Layer[] | undefined) => {
    const uids = useMemo(() => {
        if (!peek || !layers) { return NO_UIDS }
        const known = new Set(layers.map(l => l.uid))
        return peek.layers.filter(l => !l.missing && !known.has(l.layer_uid)).map(l => l.layer_uid)
    }, [peek, layers])
    const extra = useLayersByUid(uids)
    return useMemo(() => extra.flatMap(l => l ? [l] : []), [extra])
}

/**
 * The item list of the open map (the hook behind OpenMapStore).
 * Once layers (GET /layers; undefined while refetching) has been read, a draft drops layers not in the list and a saved map marks them.
 * If a saved map has layers not in the list (other people's layers, or layers shared only through the map), they are fetched one by one with GET /layers/:uid regardless of role (marked if they cannot be fetched).
 */
export const useOpenMap = (layers: Layer[] | undefined) => {
    const queryClient = useQueryClient()
    const { Get } = UseApiManager()
    const [open, setOpen] = useState<OpenMap | null>(readOpen)
    const [edits, setEdits] = useState<Record<string, MapEdits>>(readEdits)
    useEffect(() => writeJson(OLD_DRAFT_KEY, null), [])
    useEffect(() => writeJson(OPEN_KEY, open), [open])
    useEffect(() => writeJson(EDITS_KEY, Object.keys(edits).length ? edits : null), [edits])
    /** Drops that map's unsaved changes */
    const discard = (uid: string) => setEdits(e => {
        if (!(uid in e)) { return e }
        return _.omit(e, uid)
    })

    // The map being viewed (null when it no longer exists). Refetched when returning to the tab, so a deletion in another tab or the API is noticed
    // (otherwise the name of a deleted map would stay in places such as the "show underneath" label of the SQL section)
    const doc = useMapDoc(open?.uid ?? null, undefined, true)
    // If the viewed map was deleted elsewhere, treat it as no map and drop its changes (fixed during render, not in an effect)
    const gone = !!open && doc.data === null && !doc.isFetching
    if (gone && open) {
        setOpen(null)
        discard(open.uid)
    }

    const openEdits = open ? edits[open.uid] ?? null : null
    const savedDoc = open && doc.data ? doc.data : undefined
    const saved = useMemo(() => savedDoc ? docState(savedDoc) : null, [savedDoc])
    // Empty while the saved map has not been read (operations on the item list are not accepted either)
    const state = open ? openEdits?.state ?? saved ?? EMPTY_STATE : EMPTY_STATE
    const items = state.items

    const known = useMemo(() => layers ? new Set(layers.map(l => l.uid)) : null, [layers])

    // Layers of the saved map that are not in the list (ones the API said are not visible are not fetched).
    // Marker rows kept on save: layers that are only "blocked" (cannot be handed over) are visible to the owner, so they are always kept. A plain "missing" one is dropped as cleanup
    // for the owner and admins, and kept for editors, who cannot tell whether it was deleted or is visible to other people
    const docKeep = useMemo(
        () => new Set(savedDoc?.layers.filter(l => l.missing && (l.blocked || savedDoc.access !== "owner")).map(l => l.layer_uid) ?? []),
        [savedDoc],
    )
    // Layers that are only blocked (strict mode: the API gives the reason, and a row with a name when it may be shown)
    const blocked = useMemo(
        () => new Map(savedDoc?.layers.flatMap(l => l.missing && l.blocked ? [[l.layer_uid, { reason: l.blocked, name: l.name }] as const] : []) ?? []),
        [savedDoc],
    )
    const docMissing = useMemo(() => new Set(savedDoc?.layers.filter(l => l.missing).map(l => l.layer_uid) ?? []), [savedDoc])
    const notListed = useMemo(
        () => open && known ? items.filter(i => i.kind === "layer" && !known.has(i.uid) && !docMissing.has(i.uid)).map(i => i.uid) : [],
        [open, known, items, docMissing],
    )
    const extra = useLayersByUid(notListed)
    const extraLayers = useMemo(() => extra.flatMap(l => l ? [l] : []), [extra])
    // Invisible layers: ones the API marked, ones not in the list (for admins, ones that could not be fetched even individually)
    const missing = useMemo(
        () => new Set([...docMissing, ...notListed.filter((_uid, k) => extra[k] === null)]),
        [docMissing, notListed, extra],
    )

    // The operation memos are left to React Compiler (it counts setters as dependencies, which does not match useCallback's dependencies)
    /** Changes the item list and basemap of the map doc (as that map's unsaved changes; the version when the change started is remembered) */
    const editDoc = (d: MapDoc, fn: (s: OpenMapState) => OpenMapState) =>
        setEdits(e => ({ ...e, [d.uid]: { base: e[d.uid]?.base ?? d.updated_at, state: fn(e[d.uid]?.state ?? docState(d)) } }))
    /** Changes the viewed map. Not accepted while there is no viewed map or it has not been read */
    const update = (fn: (s: OpenMapState) => OpenMapState) => {
        if (!open || !savedDoc) { return }
        editDoc(savedDoc, fn)
    }
    const setItems = (fn: (items: OpenMapItem[]) => OpenMapItem[]) => update(s => ({ ...s, items: fn(s.items) }))

    const has = (uid: string) => items.some(i => i.uid === uid)
    /** Puts at the top (made visible if already there) */
    const add = (uid: string) => setItems(prev => withLayer(prev, uid))
    /** Puts a table that is not a layer at the top (made visible if already there; the caller drops tables without a geometry column) */
    const addTable = (table: Omit<OpenMapTableItem, "kind" | "visible" | "opacity">) => setItems(prev => withTable(prev, table))
    /**
     * Adds to the unsaved changes of the map uid (it need not be the viewed map): used by "Add to map" from outside.
     * what is stacked upward in the given order (later ones in front). table receives the colors used by table rows in the item list (including those of items added just before)
     * and returns the row to add (null means do not add). Returns false when the map cannot be read or changed, or there is nothing to add.
     */
    const addTo = async (uid: string, what: readonly MapAddItem[]) => {
        const d = await queryClient.fetchQuery({ queryKey: ["maps", uid], queryFn: () => fetchMapDoc(Get, uid), staleTime: 60_000 })
        if (!d || d.access === "view") { return false }
        // The color is one not used in the target map's item list (edits is the value at render time, so adding several in a row can give the same color)
        const current = edits[uid]?.state.items ?? docItems(d)
        const used = new Set(tableItemsOf(current).map(t => t.color))
        // Operations in stacking order (a table row is made from the colors in use, so it is made here first)
        const ops: ((items: OpenMapItem[]) => OpenMapItem[])[] = []
        for (const w of what) {
            if ("layer" in w) {
                ops.push(items => withLayer(items, w.layer))
                continue
            }
            const item = w.table(used)
            if (item) { ops.push(items => withTable(items, item)) }
        }
        if (!ops.length) { return false }
        editDoc(d, s => ({ ...s, items: ops.reduce((items, op) => op(items), s.items) }))
        return true
    }
    /** Color of a table row (the simple color) */
    const setTableColors = (uid: string, colors: Pick<OpenMapTableItem, "color" | "line" | "fillOpacity">) =>
        setItems(prev => prev.map(i => i.uid === uid && i.kind === "table" ? { ...i, ...colors } : i))
    /** This map's style (null returns to the layer's style) */
    const setLayerStyle = (uid: string, style: LayerStyle | null) => setItems(prev => prev.map((i): OpenMapItem => i.uid !== uid || i.kind !== "layer" ? i
        : { kind: "layer", uid: i.uid, visible: i.visible, opacity: i.opacity, ...(style ? { style } : {}) }))
    /** Replaces a table row with a layer (it was made a layer when saving; position, visibility and opacity are kept) */
    const replaceWithLayers = (made: ReadonlyMap<string, string>) =>
        setItems(prev => prev.map(i => i.kind === "table" && made.has(i.uid) ? { kind: "layer", uid: made.get(i.uid)!, visible: i.visible, opacity: i.opacity } : i))
    /** Replaces a layer row with another layer (when a shared layer was duplicated; position, visibility, opacity and this map's style are kept) */
    const replaceLayer = (from: string, to: string) =>
        setItems(prev => prev.map(i => i.kind === "layer" && i.uid === from ? { ...i, uid: to } : i))
    const remove = (uid: string) => setItems(prev => prev.filter(i => i.uid !== uid))
    /** Puts a removed item back in its place ([Undo] after x). Does nothing if it is already in the item list */
    const restore = (item: OpenMapItem, index: number) => setItems(prev => prev.some(i => i.uid === item.uid)
        ? prev
        : [...prev.slice(0, index), item, ...prev.slice(index)])
    const toggleVisible = (uid: string) => setItems(prev => prev.map(i => i.uid === uid ? { ...i, visible: !i.visible } : i))
    const setOpacity = (uid: string, opacity: number) => setItems(prev => prev.map(i => i.uid === uid ? { ...i, opacity } : i))
    /** Moves within the item list (delta: -1 moves up = to the front, 1 moves down) */
    const move = (uid: string, delta: number) => setItems(prev => {
        const from = prev.findIndex(i => i.uid === uid)
        const to = from + delta
        if (from < 0 || to < 0 || to >= prev.length) { return prev }
        const next = [...prev]
        next.splice(to, 0, ...next.splice(from, 1))
        return next
    })
    /** Moves uid to the position of target (drag reorder: moving down puts it below target, moving up puts it above target) */
    const moveTo = (uid: string, target: string) => setItems(prev => {
        const from = prev.findIndex(i => i.uid === uid)
        const to = prev.findIndex(i => i.uid === target)
        if (from < 0 || to < 0 || from === to) { return prev }
        const next = [...prev]
        next.splice(to, 0, ...next.splice(from, 1))
        return next
    })
    const setBasemap = (basemap: string) => update(s => ({ ...s, basemap }))

    // An override equal to the layer's own style counts as no override (after it was applied to the original layer, or when the layer was made the same elsewhere)
    const layerStyles = useMemo(() => new Map([...layers ?? [], ...extraLayers].map(l => [l.uid, l.style])), [layers, extraLayers])
    /** The item list without overrides equal to the layer's style (used to decide unsaved and for saving) */
    const withoutSameStyles = (list: OpenMapItem[]): OpenMapItem[] => list.map(i =>
        i.kind === "layer" && i.style && _.isEqual(i.style, layerStyles.get(i.uid)) ? { kind: "layer", uid: i.uid, visible: i.visible, opacity: i.opacity } : i)

    // Unsaved: differs from the saved version
    const dirty = !!openEdits && !!saved && !_.isEqual({ ...openEdits.state, items: withoutSameStyles(openEdits.state.items) }, { ...saved, items: withoutSameStyles(saved.items) })
    // If the viewed map was returned to the same as the saved version (eye turned back on, opacity restored), drop the unsaved changes (so "unsaved" is not left in the list)
    if (open && openEdits && saved && layers && !dirty) { discard(open.uid) }
    /** Maps that have unsaved changes (the "unsaved" in the map list) */
    const unsaved = useMemo(() => new Set(Object.keys(edits)), [edits])
    /** The unsaved item list of that map (undefined if unchanged; used for the count and mark in the map list) */
    const editedItems = (uid: string): OpenMapItem[] | undefined => edits[uid]?.state.items

    /** Changes the viewed map (null closes it: no viewed map). Unsaved changes are kept per map */
    const switchTo = (uid: string | null) => setOpen(uid ? { uid } : null)
    /**
     * A map was saved or created (response of POST / PUT). Empties that map's changes (makes it the viewed map if open).
     * If items (the item list used for saving) has table rows that were not made layers, they stay in the same place and remain unsaved.
     */
    const applySaved = (saved: MapDoc, items: OpenMapItem[], openIt = true) => {
        queryClient.setQueryData(["maps", saved.uid], saved)
        const placed = new Set(saved.layers.map(l => l.layer_uid))
        const kept = items.filter(i => i.kind === "table" || placed.has(i.uid))
        if (openIt) { setOpen({ uid: saved.uid }) }
        if (kept.some(i => i.kind === "table")) {
            setEdits(e => ({ ...e, [saved.uid]: { base: saved.updated_at, state: { items: kept, basemap: saved.basemap } } }))
        } else {
            discard(saved.uid)
        }
    }
    /**
     * Only the name or cover of a map changed (response of PUT; prevBase is that PUT's base_created_at). Changes are kept and based on that version
     * (if the version when changes started differs from prevBase, someone saved first, so it is not used as the base; saving then gives a 409).
     */
    const applyRenamed = (renamed: MapDoc, prevBase: string) => {
        queryClient.setQueryData(["maps", renamed.uid], renamed)
        setEdits(e => e[renamed.uid]?.base === prevBase ? { ...e, [renamed.uid]: { ...e[renamed.uid]!, base: renamed.updated_at } } : e)
    }

    const current: CurrentMap = open ? { kind: "saved", uid: open.uid, doc: savedDoc } : { kind: "none" }
    /** base_created_at of a PUT (the version when changes started; the loaded version if unchanged) */
    const base = open ? openEdits?.base ?? savedDoc?.updated_at ?? null : null

    return {
        current, items, basemap: state.basemap, dirty, unsaved, editedItems, missing, blocked, keep: docKeep, extraLayers, base,
        has, add, addTable, addTo, setTableColors, setLayerStyle, withoutSameStyles, replaceWithLayers, replaceLayer, remove, restore, toggleVisible, setOpacity, move, moveTo, setBasemap,
        switchTo, discard, applySaved, applyRenamed,
    }
}

/** The store of the open map (what useOpenMap returns) */
export type OpenMapStore = ReturnType<typeof useOpenMap>

/**
 * Switches the viewed map (null closes it). Used by the map list (list.tsx) and the URL /map/:uid.
 * Unsaved changes are kept per map, so it does not ask (it used to ask whether to discard and switch).
 */
export const useSwitchMap = (openMap: OpenMapStore) => {
    const queryClient = useQueryClient()
    const { current } = openMap
    const openUid = current.kind === "saved" ? current.uid : null
    return (uid: string | null) => {
        if (uid === openUid) { return }
        // Read what was changed in another tab or device
        if (uid) { void queryClient.invalidateQueries({ queryKey: ["maps", uid], exact: true }) }
        openMap.switchTo(uid)
    }
}

/** Layer id of an item of the open map */
export const openMapLayerId = (uid: string) => `layer:${uid}`
/** Id of a table row that is not a layer (the feature popup looks it up with the same id) */
export const openMapTableId = (uid: string) => `table:${uid}`

/**
 * userLayers to overlay (bottom first = reverse of the item list). Hidden ones, ones not in the list and ones that cannot be shown on the map are left out. Drawn with the saved style (highlights are not overlaid).
 * The opacity set on the map is multiplied into each sublayer's `*-opacity` here (not put into the saved style).
 * With a map-specific style it is drawn with that (a style that became unusable falls back to the layer's style). The layer being edited (draft) is drawn with the draft.
 * If there are zoom-simplified display levels, zoomed-out views are drawn with the levels (heatmap; the color is the layer's representative color) and the real data starts from the zoom above them.
 * A table row that is not a layer is drawn with its on-the-fly layer (tables; the response of POST /tables/:uid/layer) in the simple color (not shown until it has been read).
 */
export const useOpenMapUserLayers = (
    items: OpenMapItem[], layers: Layer[] | undefined, fallbackColor: string, draft?: StyleDraft | null, tables?: ReadonlyMap<string, { data: TableLayer | undefined }>,
): UserLayer[] => {
    // Show the attribution of the source tables on the map. For a query layer, only the attribution of the table that was open when it was made (if recorded)
    // (it cannot tell when the SQL reads other tables)
    const sources = useTableSources()
    const fonts = useServedFonts()
    return useMemo(() => {
        const byUid = new Map((layers ?? []).map(l => [l.uid, l]))
        type Placed = { kind: "layer", layer: Layer } | { kind: "table", item: OpenMapTableItem, data: TableLayer }
        // Ordered with the same function as export (BuildMaplibreStyle)
        const layerOf = (i: OpenMapItem): Placed | undefined => {
            if (i.kind === "layer") {
                const layer = byUid.get(i.uid)
                return layer && { kind: "layer", layer: withMapStyle(layer, i, fonts) }
            }
            const data = tables?.get(i.uid)?.data
            return data && { kind: "table", item: i, data }
        }
        return ArrangeMapLayers(items, layerOf, p => p.kind === "table" || isDrawable(p.layer)).placed.flatMap(({ layer: p, opacity }): UserLayer[] => {
            if (p.kind === "table") {
                const id = openMapTableId(p.item.uid)
                const overview = overviewUserLayers(id, p.data.overview, p.item.color, opacity)
                const specs = ApplyOpacity(toUserLayerSpecs(tableItemStyle(p.item, p.data.geom_type), p.data.source_layer), opacity)
                return [...overview?.layers ?? [], {
                    id,
                    source: { type: "vector", tiles: [kazamapTileUrl(p.data.tile_url)] },
                    layers: overview ? fromZoom(specs, overview.minzoom) : specs,
                    ...AttributionOf(sources.get(p.item.uid)),
                } satisfies UserLayer]
            }
            const { layer } = p
            const shown = withDraftStyle(layer, draft)
            const overview = overviewUserLayers(openMapLayerId(layer.uid), layer.overview?.levels, layer.color ?? fallbackColor, opacity, savedStyleMinzoom(shown, fallbackColor))
            const specs = ApplyOpacity(savedLayerSpecs(shown, fallbackColor, null), opacity)
            return [...overview?.layers ?? [], {
                id: openMapLayerId(layer.uid),
                source: { type: "vector", tiles: [kazamapTileUrl(layer.tile_url)] },
                layers: overview ? fromZoom(specs, overview.minzoom) : specs,
                ...AttributionOf(sources.get(layer.table?.uid ?? "")),
            } satisfies UserLayer]
        })
    }, [items, layers, fallbackColor, draft, sources, tables, fonts])
}
