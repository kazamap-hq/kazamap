import UseApiManager from "@_manager/api"
import { MapClickGeometry } from "@_manager/map_click"
import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, Checkbox, Chip, IconButton, Paper, Stack, Tooltip, Typography } from "@mui/material"
import _ from "ansuko"
import { IsLabelPointLayer } from "kazamap-shared/style"
import type { Layer, LayerExtent } from "kazamap-shared/types/layers"
import { DEFAULT_MAP_COLORS, type MapColors, type ResolvedBasemap } from "kazamap-shared/types/map"
import type { MapDoc, MapViewState } from "kazamap-shared/types/maps"
import type { TableLayer } from "kazamap-shared/types/tables"
import * as maplibregl from "maplibre-gl"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import { type LayerSwitcherProps, type MapStyleScope, StyleEditor } from "../style_editor"
import { TableStyleEditor } from "../style_editor/table_style"
import type { SeedBbox } from "../layer/seed/api"
import { SeedRectPick } from "../layer/seed/rect_pick"
import { MapQueryInsertMenu } from "./query_insert"
import { SqlUnderlayDialog } from "../sql/underlay"
import { SQL_UNDERLAY_DEFAULT, type SqlUnderlayState, useSqlUnderlayItems } from "../sql/underlay_state"
import { NO_REF_LABEL, REF_LABEL_LAYER_PREFIX, type RefLabel, hasRefLabel, layerLabelColumns, refLabelSpecs, refListText, usableRefLabel, useRefLabelColors } from "./label"
import { MapLabelControl, MapLabelNotice, type RefLabelTarget } from "./label_control"
import { MapLegend } from "./legend"
import { MapSearch } from "./search"
import { MapSwitcher } from "./switcher"
import {
    AttributionOf, FitMapTo, GeometriesBoxes, IsEmptyTable, PREVIEW_FIT, type StyleDraft, type UserLayer, fromZoom, geomKind, isHighlightLayer, kazamapTileUrl, layerStyleOf, overviewUserLayers,
    savedStyleMinzoom, useMapColors, useMapZoom, useTableDisplayNames, useTableQualifiedNames, useTableSources, userLayerId, userSourceId, withDraftStyle,
} from "./utils"
import { MapView } from "./index"
import { FLY_DURATION_MS, type PanelSize } from "../common/floating_panel"
import { QueryGeomSelect } from "../query/geom_select"
import { type QueryResultStore, geometryColumns, queryUserLayer, toFeatureCollection, useFitQueryRun, useQueryCellHighlight, useQueryFeatureState, useQueryTiles } from "../query/state"
import { type TablePreviewState, previewGeomColumn } from "../table/preview"
import type { TableLayerStatus } from "../table/layer_status"
import type { MapAddTab } from "./add"
import { useLayerColumns } from "../style_editor/layer_data"
import { type OpenMapItem, type OpenMapStore, type OpenMapTableItem, docItems, isDrawable, tableItemStyle, usePeekExtraLayers, useServedFonts, useOpenMapUserLayers, withMapStyle, openMapLayerId, openMapTableId } from "./open_map"
import { type FeatureHit, FeaturePopup } from "./feature_popup"
import { useColumnHeaders, useTableDetail } from "../table/column_label"
import { type LonLatBoxes, UnionBoxes } from "kazamap-shared/helpers/lonlat_box"
import { type DataLegendActive, DataLegend } from "../data/legend"
import { dataLayerSpecs, slotColor } from "../data/layers"
import { type DataSelectionStore, withTileSession } from "../data/selection"
import { DataSample } from "../data/sample"
import { MapPrintDialog, type MapPrintSource } from "./print"
import { AreaErrorBoundary } from "@_components/error_report"
import { LabelSeparator } from "@_locales/punct"

/**
 * How the right map is used. map: the map of the map section (a bar with the map name, switching and saving above it; the item list is MapBundle in the left pane).
 * preview: the "preview map" at the right of the data, layer and SQL sections (no bar and no item list).
 */
export type MapPreviewSection = "map" | "preview"

type Props = {
    section: MapPreviewSection
    /** Layers overlaid on the open map (the item list; the ones checked in the layer list) */
    openMap: OpenMapStore
    /** The user's own layer list (GET /layers). Style and tiles are looked up from the uid in the item list */
    layers: Layer[] | undefined
    /** The opened layer (the list's "Open", or an item list row). Its style is edited beside the map (while editing, the draft is drawn) */
    selected: string | null
    /** Changes the opened layer (null closes it). Confirming when there are unsaved changes is the caller's job */
    /** force: switch without confirming unsaved style changes (after the drawer saved with "Save as a new layer") */
    onSelect: (uid: string | null) => void
    /** Draft of the style edit (the map draws with it) and how it is received (returned by StyleEditor) */
    draft: StyleDraft | null
    onDraftChange: (draft: StyleDraft | null) => void
    /** Hover preview of the data list. Overlaid at the very top as a temporary layer */
    tablePreview?: TablePreviewState
    /** Fetch state of the on-the-fly layers of table rows in the item list that are not layers */
    tableStatus: Map<string, TableLayerStatus>
    /** Layer section: draws only what is chosen in the layer list instead of the item list (in the order chosen; later = in front; empty means nothing is open). undefined means the item list */
    layerOnly?: readonly string[]
    /** "+ Add to map" in the middle of an empty map (map section) */
    onAdd?: (tab: MapAddTab) => void
    /** The map section's list (/map) is shown (the bar above the map and the empty-map buttons are not shown) */
    mapList?: boolean
    /** Preview of a layer list row: when layerOnly shows an overlaid layer, its uid. When it starts, the original extent is remembered and the map fits to that layer's extent
     * (not while pinned by the anchor), and when it stops it goes back (not when opened by clicking the row; the opened one fits instead) */
    layerPeek?: string | null
    /** Show the anchor outside the data section too (hover in the layer section; in the data section it is data's anchored) */
    anchor?: { anchored: boolean, onChange: (v: boolean) => void } | null
    /** Preview of a map list row: draws that map's saved version instead of the open map and flies to its extent. When it stops it returns to the original extent */
    peek?: MapDoc | null
    /** "Open a saved map" of an empty map: switches the left pane to the map list */
    onOpenList?: () => void
    /** Fit to what was added (the first one is fitted; from the second on only when it is outside the current extent) */
    fitAdded?: { uids: string[], onlyIfOutside: boolean, nonce: number } | null
    /** Result of the SQL panel. Overlaid as a temporary layer (below the hover preview). Passed only while the SQL panel is open */
    sqlQuery?: QueryResultStore | null
    /** Layer to fit to when opened from the list (nonce makes it fit again when the same layer is opened again) */
    fitLayer?: { uid: string, nonce: number } | null
    /** Data section. When passed, draws what is chosen and what is being viewed, and shows the legend and anchor (no feature popup and no column display) */
    data?: DataPreview | null
    /** The map was created or removed (the seed dialog reads the current view extent from it) */
    onMapChange?: (map: maplibregl.Map | null) => void
    /** Passed only while the seed extent is being drawn as a rectangle (bbox when drawn, null when cancelled) */
    rectPick?: ((bbox: SeedBbox | null) => void) | null
    /** When the style drawer is open on a narrow width, which of the map and the drawer is shown at full width (null puts them side by side; the hidden one is not unmounted) */
    editorView?: "map" | "editor" | null
    /** Table rows being made layers, and "Make a layer" in the table row drawer (map section) */
    making?: string | null
    onMakeLayer?: (item: OpenMapTableItem) => void
}

/** What is passed to the map at the right of the data section (the state is held by main/index.tsx) */
export interface DataPreview {
    selection: DataSelectionStore
    /** Fetch state of the on-the-fly layer (POST /tables/:uid/layer) of the chosen table */
    statuses: Map<string, TableLayerStatus>
    /** Number added to tile URLs (withTileSession in data/selection.ts) */
    tileSession: number
    /** Anchor (the map does not move on hover) */
    anchored: boolean
    onAnchoredChange: (v: boolean) => void
    /** The color of the basemap shown was decided or changed (so the list's markers use the same colors) */
    onColorsChange: (colors: MapColors) => void
}

const selectedLayerId = (uid: string) => `selected:${uid}`
/** Tiles of what is being viewed (not chosen). Switched per table (the source URL is not changed under the same id) */
const activeLayerId = (uid: string) => `active:${uid}`
const SQL_QUERY_LAYER_ID = "sql_query"
/** Position of the anchor (below the "columns to show" control (top: 192px in MapLabelControl) when it is shown) */
const ANCHOR_BELOW_LABEL_TOP = "232px"
/** Maximum number of features in the popup list (same as the table map) */
const POPUP_MAX_HITS = 50
/** Properties not shown in the popup's attributes (those kazamap added, such as keys and reference label text) */
const isKazamapProperty = (name: string) => name.startsWith("__kazamap_")

/** Digits of the extent to save (center to about 10 cm, zoom to 1/100) */
const round = (v: number, digits: number) => Number(v.toFixed(digits))

const styles = {
    root: {
        display: "flex",
        flexDirection: "row",
        height: "100%",
        minWidth: 0,
    },
    // The map and the item list (the style drawer is beside it). Even when the drawer squeezes it, the top bar does not overflow into the drawer
    main: {
        flex: 1,
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        overflow: "hidden",
    },
    // Label at the top left of the map (only for previews; the data section has a legend at the top left, so it is not shown there)
    tag: {
        position: "absolute",
        top: "10px",
        // Placed at the right of the search magnifier at the top left (search.tsx)
        insetInlineStart: "52px",
        zIndex: 2,
        maxWidth: "calc(100% - 122px)",
        padding: "0.25rem 0.625rem",
        borderRadius: "8px",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        pointerEvents: "none",
    },
    // The map itself (MapView; a basemap is always there, so it is never a blank canvas)
    canvas: {
        flex: 1,
        minHeight: 0,
        position: "relative",
    },
    // Geometry column picker and note of the SQL panel result (bottom left of the map; stacked as MapView notices in the same place as the tile loading notice)
    sqlTools: {
        alignSelf: "flex-start",
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: "0.25rem",
        maxWidth: "100%",
    },
    sqlNote: {
        padding: "0.25rem 0.75rem",
    },
    // Button in the middle of an empty map
    emptyMap: {
        position: "absolute",
        top: "50%",
        left: "50%",
        transform: "translate(-50%, -50%)",
        zIndex: 2,
        alignItems: "center",
    },
    // Anchor (the column of buttons at the right of the map, below the basemap switch; when pinned, a tag at the left)
    anchor: {
        position: "absolute",
        top: "192px",
        insetInlineEnd: "10px",
        zIndex: 2,
        alignItems: "center",
    },
} satisfies StyleSet

/**
 * The right map. Overlays the open map's layers with their saved styles, and on top of them temporarily overlays the SQL panel result and the data list hover preview (topmost).
 * The map itself is MapView (the table screen uses MapView directly). The item list of overlaid layers is at the left of the map section (bundle.tsx).
 * The layer that is open (selected) is edited in the drawer beside the map (while editing, the draft is drawn).
 * Above the map's contents is the bar with the name and saving (MapSwitcher; not shown for the map list). When a saved map is opened, the map fits to its extent (view). The basemap is kept per map.
 */
export const MapPreview = ({
    section, openMap, layers, selected, onSelect, draft, onDraftChange, tablePreview, tableStatus, layerOnly, layerPeek = null, anchor = null, sqlQuery, data, onAdd, mapList = false, peek = null, onOpenList, fitLayer, fitAdded, onMapChange, rectPick, editorView = null, making = null, onMakeLayer,
}: Props) => {
    const { sql_panel: LQ, working_map: LW, data_legend: LD, sql_underlay: LU } = useMainLocale()
    const { GetFirst } = UseApiManager()
    const colors = useMapColors()
    const displayNames = useTableDisplayNames()
    const qualifiedNames = useTableQualifiedNames()
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const shown = tablePreview?.shown ?? null
    // The user's own layers plus layers of saved maps that are not in the list (other people's layers an admin placed; for a preview, those of that map)
    const peekExtra = usePeekExtraLayers(peek, layers)
    // What is laid under the right map of the SQL and data sections: by default nothing, and nothing is chosen.
    // One is chosen in a window (underlay.tsx) and remembered per section (only while the screen is open)
    const sqlSection = !!sqlQuery && section === "preview" && !data && !peek && layerOnly === undefined
    const underlaySection = sqlSection ? "sql" : data ? "data" : null
    const [underlays, setUnderlays] = useState<Record<"sql" | "data", SqlUnderlayState>>({ sql: SQL_UNDERLAY_DEFAULT, data: SQL_UNDERLAY_DEFAULT })
    const below = underlaySection ? underlays[underlaySection] : SQL_UNDERLAY_DEFAULT
    const setBelow = (fn: (u: SqlUnderlayState) => SqlUnderlayState) => {
        if (underlaySection) { setUnderlays(all => ({ ...all, [underlaySection]: fn(all[underlaySection]) })) }
    }
    const [belowPicking, setBelowPicking] = useState(false)
    if (belowPicking && !underlaySection) { setBelowPicking(false) }
    const sqlBelow = useSqlUnderlayItems(below.on ? below.choice : null, layers)
    const extraLayers = peek ? peekExtra : underlaySection ? sqlBelow.extraLayers : openMap.extraLayers
    const allLayers = useMemo(() => extraLayers.length ? [...(layers ?? []), ...extraLayers] : layers, [layers, extraLayers])

    const sources = useTableSources()
    // The item list to draw: a map list preview draws that map's saved version, the layer section draws the one opened layer, and everything else draws the open map's item list
    const shownItems = useMemo<OpenMapItem[]>(
        () => peek ? docItems(peek)
            : layerOnly !== undefined ? layerOnly.toReversed().map(uid => ({ kind: "layer", uid, visible: true, opacity: 1 }))
                : underlaySection ? sqlBelow.items : openMap.items,
        [peek, layerOnly, openMap.items, underlaySection, sqlBelow.items],
    )
    // Also adds the on-the-fly layers of tables chosen in the window to lay underneath
    const shownTableStatus = useMemo(() => sqlBelow.tables.size ? new Map([...tableStatus, ...sqlBelow.tables]) : tableStatus, [tableStatus, sqlBelow.tables])
    const fitExtent = useCallback((extent: LonLatBoxes | null | undefined) => {
        FitMapTo(map, extent, PREVIEW_FIT)
    }, [map])

    // ---- Data section: what is chosen (tiles of all rows, lines only) and what is being viewed (fill plus a thick edge, on top) ----
    // The colors are the colors of the basemap shown (reported by MapView). Until they are read, the built-in dark default is used
    const [basemapResolved, setBasemapResolved] = useState<ResolvedBasemap | null>(null)
    const dataColors = basemapResolved?.colors ?? DEFAULT_MAP_COLORS.dark
    const onColorsChange = data?.onColorsChange
    useEffect(() => { onColorsChange?.(dataColors) }, [onColorsChange, dataColors])
    const activeTable = data ? (tablePreview?.loading ?? shown?.table ?? null) : null
    const dataLayers = useMemo<UserLayer[]>(() => {
        if (!data) { return [] }
        const below: UserLayer[] = []
        let top: UserLayer[] = []
        // Tiles of the table (from the level of the low-zoom layer if there is one). What is chosen and what is being viewed are drawn the same way, with only the role and color different
        const group = (id: string, uid: string, layer: TableLayer, role: "selected" | "active", color: string): UserLayer[] => {
            const specs = dataLayerSpecs(geomKind(layer.geom_type), role, color, dataColors, layer.source_layer)
            const overview = overviewUserLayers(id, layer.overview, color)
            return [
                ...(overview?.layers ?? []),
                {
                    id,
                    source: { type: "vector", tiles: [kazamapTileUrl(withTileSession(layer.tile_url, data.tileSession))] },
                    layers: overview ? fromZoom(specs, overview.minzoom) : specs,
                    ...AttributionOf(sources.get(uid)),
                },
            ]
        }
        for (const s of data.selection.items.toSorted((a, b) => a.slot - b.slot)) {
            const layer = data.statuses.get(s.table.uid)?.data
            if (!layer) { continue }
            const active = s.table.uid === activeTable?.uid
            const g = group(selectedLayerId(s.table.uid), s.table.uid, layer, active ? "active" : "selected", active ? dataColors.active : slotColor(dataColors, s.slot))
            if (active) { top = g } else { below.push(...g) }
        }
        // What is not chosen (or whose chosen tiles do not exist yet) uses the layer of the row it is over (useTablePreview; the same key, so the contents are the same)
        if (!top.length && shown?.kind === "layer" && shown.table.uid === activeTable?.uid) {
            top = group(activeLayerId(shown.table.uid), shown.table.uid, shown.layer, "active", dataColors.active)
        }
        return [...below, ...top]
    }, [data, activeTable, dataColors, shown, sources])

    // SQL panel result (the tiles of the saved layer, i.e. the saved style, once saved; before that the GeoJSON of the result rows; same as table/map.tsx)
    // sqlQuery is an object made again on every render, so its contents are used for the memo dependencies
    const sqlActive = !!sqlQuery
    const sqlResult = sqlQuery?.result ?? null
    const sqlSaved = sqlResult?.saved ?? null
    const sqlGeoms = useMemo(() => sqlResult ? geometryColumns(sqlResult.data.columns) : [], [sqlResult])
    const sqlGeom = sqlQuery?.geom !== null && sqlQuery?.geom !== undefined && sqlGeoms.includes(sqlQuery.geom) ? sqlQuery.geom : sqlGeoms[0] ?? null
    // Even when a saved layer is drawn, the result rows are used to fit the extent (right after "Edit SQL" in the layer list, the result becomes that layer)
    const sqlRowsFc = useMemo(() => sqlResult && sqlGeom !== null ? toFeatureCollection(sqlResult.data.rows, sqlGeom) : null, [sqlResult, sqlGeom])
    // The result map is drawn with tiles of all rows (POST /queries/tiles). If they cannot be fetched, GeoJSON (only the rows read)
    const sqlTiles = useQueryTiles(sqlResult, sqlGeom, sqlActive).data ?? null
    const sqlFc = sqlSaved || sqlTiles ? null : sqlRowsFc
    // What is shown at the bottom left of the map (MapView notices). When there is nothing, no box is shown (the notice gap would be empty). The geometry column picker is shown only with two or more columns (QueryGeomSelect)
    const sqlGeomSelectable = !sqlSaved && sqlGeoms.length >= 2
    const sqlNotes = !sqlResult ? [] : [
        sqlSaved ? LQ.query_saved.replace("{name}", sqlSaved.name) : null,
        !sqlSaved && sqlFc?.skipped ? LQ.query_skipped.replace("{n}", sqlFc.skipped.toLocaleString()) : null,
        !sqlSaved && !sqlTiles && sqlResult.partial ? LQ.query_partial.replace("{n}", sqlResult.data.rows.length.toLocaleString()) : null,
    ].filter((l): l is string => !!l)

    // From the bottom: the open map's item list (saved layers with the saved style, table rows with the simple color) -> SQL panel result -> hover preview (initial style; it cannot be chosen, so no highlight is overlaid).
    // If a layer saved from the SQL panel is also in the open map, the open map's side (visibility, order) draws it
    const openMapLayers = useOpenMapUserLayers(shownItems, allLayers, colors.table, draft, shownTableStatus)
    // Font check for applying this map's style
    const fonts = useServedFonts()

    // ---- Reference labels: the target is the one visible saved layer at the top of the item list ----
    const refColors = useRefLabelColors()
    const refLayer = useMemo(() => {
        const byUid = new Map((allLayers ?? []).map(l => [l.uid, l]))
        for (const i of shownItems) {
            const l = i.visible && i.kind === "layer" ? byUid.get(i.uid) : undefined
            if (l && isDrawable(l)) { return l }
        }
        return null
    }, [shownItems, allLayers])
    // The columns that can be chosen are those in the tiles (GET /layers/:uid/columns narrowed by the layer's tile_columns)
    const refColumns = useLayerColumns(refLayer)
    const refLabelColumns = useMemo(() => layerLabelColumns(refColumns.data, refLayer?.tile_columns ?? null), [refColumns.data, refLayer?.tile_columns])
    // For a layer made from a table, the column picker shows the columns' display names
    const refTableDetail = useTableDetail(refLayer?.source.kind === "table" ? refLayer.source.table_uid : null)
    const { labels: refColumnLabels } = useColumnHeaders(refTableDetail.data)
    // What was chosen (only the parent's state; when the target changes it returns to nothing chosen)
    const [refChoice, setRefChoice] = useState<{ uid: string, value: RefLabel } | null>(null)
    const refLabel = useMemo(
        () => usableRefLabel(refLayer && refChoice?.uid === refLayer.uid ? refChoice.value : NO_REF_LABEL, refLabelColumns),
        [refLayer, refChoice, refLabelColumns],
    )
    const refShown = hasRefLabel(refLabel)
    // Zoom at which the levels (zoom-simplified display) end (found the same way as in useOpenMapUserLayers). No text is shown between levels
    const refMinzoom = useMemo(() => {
        if (!refLayer) { return 0 }
        const shown = withDraftStyle(withMapStyle(refLayer, shownItems.find(i => i.uid === refLayer.uid), fonts), draft)
        return overviewUserLayers(openMapLayerId(refLayer.uid), refLayer.overview?.levels, colors.table, 1, savedStyleMinzoom(shown, colors.table))?.minzoom ?? 0
    }, [refLayer, draft, colors.table, shownItems, fonts])
    // The map text is added last to the target layer's userLayer (same source; not put in the style)
    const labeledOpenMapLayers = useMemo(() => {
        // "Columns to show" is not shown on the right map of the data section
        if (!refLayer || refLabel.map === null || data) { return openMapLayers }
        const id = openMapLayerId(refLayer.uid)
        const specs = refLabelSpecs(["to-string", ["get", refLabel.map]], refColors, refLayer.source_layer, refMinzoom)
        return openMapLayers.map(u => u.id === id ? { ...u, layers: [...u.layers, ...specs] } : u)
    }, [openMapLayers, refLayer, refLabel.map, refColors, refMinzoom, data])
    // The layer whose style is being edited (closed when it is no longer in the list). In the map section, editing starts from this map's style if there is one
    const editingItem = section === "map" && selected ? openMap.items.find(i => i.uid === selected && i.kind === "layer") : undefined
    const editingLayer = selected ? allLayers?.find(l => l.uid === selected) ?? null : null
    const editing = useMemo(() => editingLayer && withMapStyle(editingLayer, editingItem, fonts), [editingLayer, editingItem, fonts])
    // Drawer of a table row (not a layer yet) in the map section (single color only)
    const editingTable = section === "map" && selected ? openMap.items.find((i): i is OpenMapTableItem => i.uid === selected && i.kind === "table") : undefined
    const drawerOpen = !!editing || !!editingTable
    const savedDoc = openMap.current.kind === "saved" ? openMap.current.doc : undefined
    const mapScope = useMemo<MapStyleScope | undefined>(() => {
        if (!editing || !editingLayer || section !== "map" || editingItem?.kind !== "layer") { return undefined }
        const uid = editing.uid
        return {
            baseLayer: editingLayer,
            overridden: editing.style !== editingLayer.style,
            itemStyle: editingItem.style ?? null,
            savedMapUid: savedDoc?.layers.some(l => l.layer_uid === uid) ? savedDoc.uid : null,
            setStyle: style => openMap.setLayerStyle(uid, style),
        }
    }, [editing, editingLayer, editingItem, section, savedDoc, openMap])
    // If a saved SQL layer is in the underlaid item list, the item list side draws it
    const sqlInOpenMap = !!sqlSaved && shownItems.some(i => i.uid === sqlSaved.uid)
    // Legend: the visible layers of the open map (front first; the one being edited is the draft). The current zoom is shown only while editing
    const zoom = useMapZoom(map)
    const refTargets = useMemo<RefLabelTarget[]>(() => refLayer && !data ? [{
        id: refLayer.uid,
        name: refLayer.name,
        columns: refLabelColumns,
        columnsFailed: refColumns.isError,
        columnLabels: refColumnLabels,
        value: refLabel,
        onChange: value => setRefChoice({ uid: refLayer.uid, value }),
        belowMinzoom: refMinzoom > 0 && zoom !== null && zoom < refMinzoom,
    }] : [], [refLayer, refLabelColumns, refColumns.isError, refColumnLabels, refLabel, refMinzoom, zoom, setRefChoice, data])
    const legends = useMemo(() => {
        const byUid = new Map((allLayers ?? []).map(l => [l.uid, l]))
        return shownItems.flatMap(i => {
            if (!i.visible) { return [] }
            if (i.kind === "table") {
                const t = shownTableStatus.get(i.uid)?.data
                return t ? [{ key: i.uid, name: displayNames.get(i.uid) ?? i.name, style: tableItemStyle(i, t.geom_type), geomKind: geomKind(t.geom_type) }] : []
            }
            const layer = byUid.get(i.uid)
            return layer && isDrawable(layer)
                ? [{ key: i.uid, name: layer.name, style: layerStyleOf(withDraftStyle(withMapStyle(layer, i, fonts), draft), colors.table), geomKind: layer.geom_type ? geomKind(layer.geom_type) : undefined }]
                : []
        })
    }, [shownItems, allLayers, draft, colors.table, shownTableStatus, displayNames, fonts])
    // In the data section, what is laid underneath is used only when "show underneath" is on (off by default)
    const underlay = !data || (below.on && !!below.choice)
    const userLayers = useMemo<UserLayer[]>(() => {
        const out: UserLayer[] = underlay ? [...labeledOpenMapLayers] : []
        const q = sqlActive && !sqlInOpenMap ? queryUserLayer(SQL_QUERY_LAYER_ID, sqlSaved, sqlFc?.fc ?? null, colors.query, colors.highlight, undefined, sqlTiles) : null
        if (q) { out.push(q) }
        // The hover preview is only in the data section (dataLayers)
        if (data) { out.push(...dataLayers) }
        return out
    }, [labeledOpenMapLayers, colors, sqlActive, sqlInOpenMap, sqlSaved, sqlFc, sqlTiles, underlay, data, dataLayers])

    // SQL panel result: fit the extent on every run, and highlight the row picked in the grid and the row under the cursor
    const sqlGeojson = sqlActive && !!sqlFc
    useFitQueryRun(map, sqlActive && !!sqlRowsFc, sqlResult, sqlRowsFc?.fc ?? null)
    useQueryFeatureState(map, userSourceId(SQL_QUERY_LAYER_ID), sqlGeojson, sqlQuery?.row ?? null, sqlQuery?.hover, sqlFc)
    useQueryCellHighlight(map, SQL_QUERY_LAYER_ID, sqlActive && !sqlSaved ? sqlTiles : null, sqlResult, sqlQuery?.cell)
    // When a feature is clicked, highlight its row in the grid (GeoJSON properties.row; saved tiles have no row position)
    const setSqlRow = sqlQuery?.setRow
    // Whether the feature popup is open (checked on map clicks; follows the popup state below)
    const popupOpen = useRef(false)
    useEffect(() => {
        if (!map || !sqlGeojson || !setSqlRow) { return }
        const ids = userLayers.filter(u => u.id === SQL_QUERY_LAYER_ID).flatMap(u => u.layers.map(l => userLayerId(u.id, l.id))).filter(id => !isHighlightLayer(id))
        const onClick = (e: maplibregl.MapMouseEvent) => {
            // While the popup is open, a click only clears the selected row (same as the popup effect below)
            if (popupOpen.current) {
                setSqlRow(null)
                return
            }
            const features = map.queryRenderedFeatures(MapClickGeometry(e.point), { layers: ids.filter(id => map.getLayer(id)) })
            const row = Number(features[0]?.properties?.row)
            setSqlRow(Number.isInteger(row) ? row : null)
        }
        map.on("click", onClick)
        return () => { map.off("click", onClick) }
    }, [map, sqlGeojson, setSqlRow, userLayers])

    // ---- Feature popup: the features at the clicked point from everything overlaid (item list, SQL result), from the top ----
    // Hover preview and zoom-simplified levels are not included (they are not features of rows). Highlighting the grid row on a click in the SQL result stays with the effect above.
    // sources are the ids of the userLayers the features came from. If even one disappears from the map (removed from the item list, hidden, etc.) the popup closes.
    // at is where the click that opened it was (initial position of the FloatingPanel; it changes each time it reopens, so it is used as the key too)
    const [popup, setPopup] = useState<{ at: { clientX: number, clientY: number }, hits: FeatureHit[], selected: number, sources: string[] } | null>(null)
    // Size changed with the handle. It carries over to the next popup
    const [popupSize, setPopupSize] = useState<PanelSize | null>(null)
    useEffect(() => { popupOpen.current = !!popup }, [popup])
    if (popup && (data || popup.sources.some(id => !userLayers.some(u => u.id === id)))) { setPopup(null) }
    // Not shown on the right map of the data section (the map section's and the table screen's are used)
    const popupEnabled = !data
    useEffect(() => {
        if (!map || !popupEnabled) { return }
        const byUid = new Map((allLayers ?? []).map(l => [l.uid, l]))
        const values = (p: Record<string, unknown>) => Object.entries(p).filter(([k]) => !isKazamapProperty(k))
        const stringKey = (p: Record<string, unknown>, keyProperty: string | null) => {
            const k = keyProperty ? p[keyProperty] : null
            return typeof k === "string" ? k : null
        }
        // userLayer id -> function that makes one entry from a feature
        const makers = new Map<string, (p: Record<string, unknown>) => FeatureHit>()
        for (const i of shownItems) {
            if (i.kind === "table") {
                const keyProperty = shownTableStatus.get(i.uid)?.data?.key_property ?? null
                const name = displayNames.get(i.uid) ?? i.name
                makers.set(openMapTableId(i.uid), p => {
                    const key = stringKey(p, keyProperty)
                    return { id: `table:${i.uid}:${key ?? JSON.stringify(p)}`, name, color: i.color, layerUid: null, key, row: null, rowsOf: key ? i.uid : null, tableOf: i.uid, values: values(p) }
                })
                continue
            }
            const l = byUid.get(i.uid)
            if (!l) { continue }
            makers.set(openMapLayerId(l.uid), p => {
                const key = stringKey(p, l.key_property)
                return { id: `layer:${l.uid}:${key ?? JSON.stringify(p)}`, name: l.name, color: l.color ?? colors.table, layerUid: l.uid, key, row: null, rowsOf: null, tableOf: l.source.kind === "table" ? l.source.table_uid : null, values: values(p) }
            })
        }
        if (sqlResult) {
            const name = sqlSaved?.name ?? LW.sql_result
            const { columns, rows } = sqlResult.data
            makers.set(SQL_QUERY_LAYER_ID, p => {
                const row = Number(p.row)
                // When drawn from GeoJSON, the result row is looked up from the row position. Tiles (saved layers, all-row tiles) use the feature's attributes
                return !sqlSaved && !sqlTiles && Number.isInteger(row)
                    ? { id: `sql:${row}`, name, color: colors.query, layerUid: null, key: null, row, rowsOf: null, tableOf: null, values: columns.map((c, j): [string, unknown] => [c.name, rows[row]?.[j]]) }
                    : { id: `sql:${JSON.stringify(p)}`, name, color: colors.query, layerUid: null, key: null, row: null, rowsOf: null, tableOf: null, values: values(p) }
            })
        }
        const onClick = (e: maplibregl.MapMouseEvent) => {
            // While one is selected (the popup is open), a click only closes it. It does not reopen on another feature
            if (popupOpen.current) {
                setPopup(null)
                return
            }
            // Hit testing is by default only the clicked point (My account lets the user include the surroundings)
            const box = MapClickGeometry(e.point)
            const hits: FeatureHit[] = []
            const seen = new Set<string>()
            // userLayer id of the feature's source -> the MapLibre layers that were hit
            const sources = new Map<string, string[]>()
            for (const u of userLayers.toReversed()) {
                const make = makers.get(u.id)
                if (!make) { continue }
                const ids = u.layers.filter(l => !l.id.startsWith(REF_LABEL_LAYER_PREFIX)).map(l => userLayerId(u.id, l.id)).filter(id => !isHighlightLayer(id) && !IsLabelPointLayer(id) && map.getLayer(id))
                if (!ids.length) { continue }
                for (const f of map.queryRenderedFeatures(box, { layers: ids })) {
                    const hit = make(f.properties ?? {})
                    if (seen.has(hit.id)) { continue }
                    seen.add(hit.id)
                    hits.push(hit)
                    sources.set(u.id, ids)
                }
                if (hits.length >= POPUP_MAX_HITS) { break }
            }
            if (!hits.length) {
                setPopup(null)
                return
            }
            const shown = hits.slice(0, POPUP_MAX_HITS)
            // The extent for the list's "Go to this feature" when features overlap. The shape of one feature is split at tile borders,
            // so the features drawn at the moment are looked up once per source layer and merged per feature
            if (shown.length > 1) {
                const wanted = new Set(shown.map(h => h.id))
                const geometries = new Map<string, GeoJSON.Geometry[]>()
                for (const [uid, ids] of sources) {
                    const make = makers.get(uid)!
                    for (const f of map.queryRenderedFeatures({ layers: ids.filter(id => map.getLayer(id)) })) {
                        const id = make(f.properties ?? {}).id
                        if (wanted.has(id)) { geometries.set(id, [...geometries.get(id) ?? [], f.geometry]) }
                    }
                }
                for (const h of shown) { h.box = GeometriesBoxes(geometries.get(h.id) ?? []) }
            }
            setPopup({ at: { clientX: e.originalEvent.clientX, clientY: e.originalEvent.clientY }, hits: shown, selected: 0, sources: [...sources.keys()] })
        }
        map.on("click", onClick)
        return () => { map.off("click", onClick) }
    }, [map, popupEnabled, userLayers, allLayers, shownItems, shownTableStatus, displayNames, sqlResult, sqlSaved, sqlTiles, colors, LW])

    /** Reference label text (only for features of the target layer) */
    const popupListText = (hit: FeatureHit) => refLayer && hit.layerUid === refLayer.uid && refLabel.list.length
        ? refListText(c => hit.values.find(([n]) => n === c)?.[1], refLabel.list)
        : undefined

    // When a preview starts, the original extent is remembered and the map flies to the preview map's extent; when it stops it goes back (not remembered again while changing rows).
    // When opened by clicking a preview row, "when a saved map is opened" below fits to that map's extent afterwards
    const peekUid = peek?.uid ?? null
    const peekView = peek?.view ?? null
    const beforePeek = useRef<MapViewState | null>(null)
    useEffect(() => {
        if (!map) { return }
        if (peekUid) {
            beforePeek.current ??= { center: map.getCenter().toArray() as [number, number], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() }
            if (peekView) { map.jumpTo(peekView) }
            return
        }
        if (beforePeek.current) { map.jumpTo(beforePeek.current) }
        beforePeek.current = null
    }, [map, peekUid, peekView])

    // When a saved map is opened (switching, reload), fit to the saved extent. It does not move after saving (same map)
    const isNone = openMap.current.kind === "none"
    const opened = openMap.current.kind === "saved" ? openMap.current.doc : undefined
    const viewFor = useRef<string | null>(null)
    useEffect(() => {
        if (isNone) { viewFor.current = null }
        if (!map || !opened || viewFor.current === opened.uid) { return }
        viewFor.current = opened.uid
        if (opened.view) { map.jumpTo(opened.view) }
    }, [map, opened, isNone])
    useEffect(() => { onMapChange?.(map) }, [map, onMapChange])

    // The extent at "Save"
    const getView = useCallback((): MapViewState | null => {
        if (!map) { return null }
        const c = map.getCenter().wrap()
        return { center: [round(c.lng, 6), round(c.lat, 6)], zoom: round(map.getZoom(), 2), bearing: round(map.getBearing(), 1), pitch: round(map.getPitch(), 1) }
    }, [map])


    // "Open" in the list: fit to that layer's extent (GET /layers/:uid/extent; with the owner's permission, tables from statistics; if it cannot be fetched the map does not move)
    useEffect(() => {
        if (!map || !fitLayer) { return }
        let cancelled = false
        GetFirst<LayerExtent>(`layers/${encodeURIComponent(fitLayer.uid)}/extent`)
            .then(r => {
                if (!cancelled) { FitMapTo(map, r?.extent, PREVIEW_FIT) }
            })
            .catch(e => console.warn("[MAP_PREVIEW]", "layer extent failed", e))
        return () => { cancelled = true }
    }, [map, fitLayer, GetFirst])

    // When shown, fit to the extent (also when placed again on the same table). It does not move while pinned by the anchor (it is not fitted when unpinned)
    const anchorCtl = data ? { anchored: data.anchored, onChange: data.onAnchoredChange } : anchor
    const anchored = !!anchorCtl?.anchored
    const anchoredRef = useRef(anchored)
    useEffect(() => { anchoredRef.current = anchored }, [anchored])
    // Fit once each time it is placed (when low-zoom layers finish building and are refetched only layer changes, so the map is not moved)
    const fittedSeq = useRef<number | null>(null)
    useEffect(() => {
        if (shown?.kind !== "layer" || fittedSeq.current === shown.seq) { return }
        fittedSeq.current = shown.seq
        if (!anchoredRef.current) { fitExtent(shown.layer.extent) }
    }, [fitExtent, shown])
    // While pinned, whether what is being viewed is outside the screen (the legend's "outside the screen"; checked on every map move)
    const [viewBounds, setViewBounds] = useState<maplibregl.LngLatBounds | null>(null)
    useEffect(() => {
        if (!map || !anchored) { return }
        const update = () => setViewBounds(map.getBounds())
        update()
        map.on("moveend", update)
        return () => { map.off("moveend", update) }
    }, [map, anchored])
    const activeExtent = shown?.kind === "layer" && shown.table.uid === activeTable?.uid ? shown.layer.extent : null
    const outside = anchored && !!viewBounds && !!activeExtent?.length && !boxesInView(activeExtent, viewBounds)
    const legendActive = useLegendActive(data ? tablePreview ?? null : null)
    // When viewing a table without a geometry column, hide the map and give the whole right side to the grid
    const noGeomActive = !!data && !!activeTable && !previewGeomColumn(activeTable)
    // Extent to fix the minimap to: the data section uses what is being viewed; the map section uses the box around the visible layers of the item list.
    // A map list row preview uses that map's saved version; the layer section uses the box around the opened (chosen) layers, and only that layer during a row preview.
    // A table row uses the extent of its on-the-fly layer
    const minimapScope = !data && (section === "map" || layerOnly !== undefined)
    const extentItems = !minimapScope ? []
        : layerPeek ? shownItems.filter(i => i.uid === layerPeek)
            : shownItems
    const bundleExtents = useQueries({
        queries: extentItems.filter(i => i.visible && i.kind === "layer").map(i => ({
            queryKey: ["layer_extent", i.uid],
            queryFn: () => GetFirst<LayerExtent>(`layers/${encodeURIComponent(i.uid)}/extent`).then(r => r?.extent ?? null),
            staleTime: 60_000,
            retry: false,
        })),
    })
    const bundleTableExtents = extentItems.flatMap(i => i.visible && i.kind === "table" ? [shownTableStatus.get(i.uid)?.data?.extent] : [])
    const bundleExtentKey = [...bundleExtents.map(q => q.data), ...bundleTableExtents].map(e => JSON.stringify(e ?? null)).join("|")
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const bundleExtent = useMemo(() => UnionBoxes([...bundleExtents.map(q => q.data), ...bundleTableExtents]), [bundleExtentKey])
    // Print / PDF: passes the view when opened, the item list, legend and data attribution. Settings are remembered in the browser per map (uid of the saved map)
    const [printSource, setPrintSource] = useState<MapPrintSource | null>(null)
    const printKey = openMap.current.kind === "saved" ? openMap.current.uid : "none"
    const openPrint = useCallback((name: string | null) => {
        if (!map) { return }
        const c = map.getCenter().wrap()
        setPrintSource({
            key: printKey,
            view: { center: [c.lng, c.lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() },
            size: { width: map.getContainer().clientWidth, height: map.getContainer().clientHeight },
            basemap: openMap.basemap,
            userLayers,
            legends,
            extent: bundleExtent,
            dataAttribution: _.uniq(userLayers.flatMap(u => u.attribution ? [u.attribution] : [])).join("\n"),
            title: name ?? "",
        })
    }, [map, printKey, openMap.basemap, userLayers, legends, bundleExtent])
    // Fit to what was added: once, when the extents are ready. Ones whose extent cannot be fetched (0 features, unreadable) are not counted
    const queryClient = useQueryClient()
    const layerExtentOf = useCallback((uid: string) => queryClient.fetchQuery({
        queryKey: ["layer_extent", uid],
        queryFn: () => GetFirst<LayerExtent>(`layers/${encodeURIComponent(uid)}/extent`).then(r => r?.extent ?? null),
        staleTime: 60_000,
    }), [queryClient, GetFirst])

    // Preview of a layer list row: when it starts, the original extent is remembered and the map fits to the overlaid layer's extent (not remembered again while changing rows).
    // While pinned by the anchor it does not fit and does not remember (the map was not moved, so there is nothing to restore; the extent the user moved to while pinned is not restored).
    // When it stops it goes back. When opened by clicking a row (layerOnly became the opened layer) it does not go back (the opened one's "Open" fits)
    const beforeLayerPeek = useRef<MapViewState | null>(null)
    useEffect(() => {
        if (!map) { return }
        if (layerPeek) {
            if (anchoredRef.current) { return }
            beforeLayerPeek.current ??= { center: map.getCenter().toArray() as [number, number], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() }
            let cancelled = false
            layerExtentOf(layerPeek)
                .then(extent => { if (!cancelled) { fitExtent(extent) } })
                .catch(e => console.warn("[MAP_PREVIEW]", "layer extent failed", e))
            return () => { cancelled = true }
        }
        if (beforeLayerPeek.current && !layerOnly?.length) { map.jumpTo(beforeLayerPeek.current) }
        beforeLayerPeek.current = null
    }, [map, layerPeek, layerOnly, layerExtentOf, fitExtent])
    const [fitPending, setFitPending] = useState<typeof fitAdded>(null)
    const [fitSeen, setFitSeen] = useState(fitAdded?.nonce ?? null)
    if ((fitAdded?.nonce ?? null) !== fitSeen) {
        setFitSeen(fitAdded?.nonce ?? null)
        setFitPending(fitAdded ?? null)
    }
    const fitTablesReady = !fitPending || fitPending.uids.every(uid => !tableStatus.has(uid) || !tableStatus.get(uid)!.loading)
    useEffect(() => {
        if (!map || !fitPending || !fitTablesReady) { return }
        let cancelled = false
        const extentOf = (uid: string): Promise<LonLatBoxes | null | undefined> => tableStatus.has(uid)
            ? Promise.resolve(tableStatus.get(uid)!.data?.extent)
            : layerExtentOf(uid).catch(() => null)
        void Promise.all(fitPending.uids.map(extentOf)).then(extents => {
            if (cancelled) { return }
            setFitPending(null)
            const box = UnionBoxes(extents)
            if (!box?.length || (fitPending.onlyIfOutside && boxesInView(box, map.getBounds()))) { return }
            FitMapTo(map, box, PREVIEW_FIT)
        })
        return () => { cancelled = true }
    }, [map, fitPending, fitTablesReady, tableStatus, layerExtentOf])
    const minimapBox = data ? activeExtent : minimapScope ? bundleExtent : null
    // Label at the top left of the map: previews (a list row, or the layer opened in the layer section) and the map below an overlaid SQL result. Not shown for the map's contents or the data section.
    // With two or more overlaid, the name of the one edited in the drawer (or the top one) and "and n more"
    const layerOnlyMain = layerOnly?.length ? (selected && layerOnly.includes(selected) ? selected : layerOnly.at(-1)) : undefined
    // Dropdown at the head of the drawer (when two or more are chosen): in the order chosen. onSelect (selectLayer) asks about unsaved changes
    const layerSwitcher = useMemo<LayerSwitcherProps | undefined>(() => {
        if (mapScope || !layerOnly || layerOnly.length < 2) { return undefined }
        const named = layerOnly.flatMap(uid => {
            const l = allLayers?.find(x => x.uid === uid)
            return l ? [{ uid, name: l.name }] : []
        })
        return { layers: named, onSwitch: uid => onSelect(uid) }
    }, [mapScope, layerOnly, allLayers, onSelect])
    const layerOnlyName = layerOnlyMain ? allLayers?.find(l => l.uid === layerOnlyMain)?.name ?? null : null
    const layerOnlyTag = layerOnlyName && (layerOnly?.length ?? 0) > 1
        ? LW.tag_preview_more.replace("{name}", layerOnlyName).replace("{n}", String((layerOnly?.length ?? 1) - 1))
        : layerOnlyName ? LW.tag_preview.replace("{name}", layerOnlyName) : null
    const tag: { text: string, preview: boolean } | null = data ? null
        : peek ? { text: LW.tag_preview.replace("{name}", peek.name), preview: true }
            : section === "preview" && layerOnlyTag ? { text: layerOnlyTag, preview: true }
                : null
    // Tag for what is laid underneath: [checkbox "Show underneath: name"] (clicking the name opens the chooser window; if none is chosen it says "Choose...", and checking the box also opens the window. SQL has it as the tag at the top left, data inside the legend)
    const underlayControl = underlaySection && (
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.25 }}>
            <Tooltip title={LU.toggle}>
                <Checkbox
                    size="small"
                    checked={below.on && !!below.choice}
                    onChange={e => {
                        if (e.target.checked && !below.choice) { return setBelowPicking(true) }
                        setBelow(u => ({ ...u, on: e.target.checked }))
                    }}
                    slotProps={{ input: { "aria-label": LU.toggle } }}
                    sx={{ p: 0.5 }}
                />
            </Tooltip>
            <Tooltip title={LU.change}>
                <Button size="small" onClick={() => setBelowPicking(true)} sx={{ minWidth: 0, textTransform: "none", color: below.on ? "text.primary" : "text.secondary", fontWeight: 600 }}>
                    {`${LU.toggle}${LabelSeparator()}${below.choice?.name ?? LU.choose}`}
                </Button>
            </Tooltip>
        </Box>
    )
    // Empty map (not shown while a saved map is being read, nor for the map list)
    const emptyMap = section === "map" && !mapList && !!onAdd && openMap.items.length === 0 && openMap.current.kind === "saved" && !!openMap.current.doc
    const sortedSelection = useMemo(() => data?.selection.items.toSorted((a, b) => a.slot - b.slot) ?? [], [data?.selection.items])
    const dataLegendActive: DataLegendActive | null = data && activeTable && legendActive ? {
        ...legendActive,
        table: activeTable,
        outside,
        onMove: () => fitExtent(activeExtent),
    } : null

    return (
        <Box
            data-tour="preview"
            sx={{
                ...styles.root,
                bgcolor: "background.default",
            }}
        >
            <Box style={{ ...styles.main, ...(drawerOpen && editorView === "editor" ? { display: "none" } : {}) }}>
                {section === "map" && !mapList && (
                    <MapSwitcher
                        openMap={openMap}
                        getView={getView}
                        refLabelShown={refShown}
                        tableStatus={tableStatus}
                        onPrint={map ? openPrint : undefined}
                        map={map}
                    />
                )}
                <Box style={noGeomActive ? { ...styles.canvas, display: "none" } : styles.canvas}>
                    <MapView
                        purpose="view"
                        minimap={minimapScope || data ? { bbox: minimapBox, color: dataColors.active } : null}
                        userLayers={userLayers}
                        onMapChange={setMap}
                        // During a preview, the basemap of that map (the loading hatching is for kazamap tiles only)
                        basemap={peek ? peek.basemap : openMap.basemap}
                        // Goes into the open map only while that map is the one shown. With no open map, or while previewing another map from the list,
                        // MapView keeps it as the user's own choice (setBasemap would drop it, or change the open map out of sight)
                        onBasemapChange={opened && !peek ? openMap.setBasemap : undefined}
                        onBasemapResolved={setBasemapResolved}
                        notices={(refShown || (sqlQuery && sqlResult && (sqlGeomSelectable || sqlNotes.length > 0))) && (
                            <>
                                <MapLabelNotice targets={refTargets} />
                                {sqlQuery && sqlResult && (sqlGeomSelectable || sqlNotes.length > 0) && (
                                    <Box style={styles.sqlTools}>
                                        {sqlGeomSelectable && (
                                            <QueryGeomSelect columns={sqlResult.data.columns} value={sqlGeom} onChange={sqlQuery.setGeom} label={LQ.query_geom_column} />
                                        )}
                                        {sqlNotes.map(line => (
                                            <Paper key={line} elevation={1} style={styles.sqlNote}>
                                                <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{line}</Typography>
                                            </Paper>
                                        ))}
                                    </Box>
                                )}
                            </>
                        )}
                    >
                        {/* If a part over the map fails, the map stays as it is (a one-line marker at the bottom left) */}
                        {data && (
                            <AreaErrorBoundary variant="overlay">
                                <DataLegend
                                    selected={sortedSelection}
                                    active={dataLegendActive}
                                    colors={dataColors}
                                    onClear={data.selection.clear}
                                    underlay={underlayControl}
                                />
                            </AreaErrorBoundary>
                        )}
                        {anchorCtl && (
                            // Anchor (the column of buttons at the right of the map, below the basemap switch (top: 152px in index.tsx); below "columns to show" if it is shown in the layer section)
                            <Stack direction="row" spacing={1} style={refTargets.length ? { ...styles.anchor, top: ANCHOR_BELOW_LABEL_TOP } : styles.anchor}>
                                {anchorCtl.anchored && <Chip size="small" label={LD.anchored} sx={{ bgcolor: "background.paper", boxShadow: 1 }} />}
                                <Tooltip title={anchorCtl.anchored ? LD.anchor_off : LD.anchor_on} placement="left">
                                    <IconButton
                                        size="small"
                                        aria-label={LD.anchor_on}
                                        aria-pressed={anchorCtl.anchored}
                                        onClick={() => anchorCtl.onChange(!anchorCtl.anchored)}
                                        sx={anchorCtl.anchored
                                            ? { bgcolor: "primary.main", color: "primary.contrastText", boxShadow: 1, "&:hover": { bgcolor: "primary.dark" } }
                                            : { bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                                    >
                                        <Icon.HoverLock fontSize="small" />
                                    </IconButton>
                                </Tooltip>
                            </Stack>
                        )}
                        {tag && (
                            <Typography
                                variant="caption"
                                component="div"
                                style={styles.tag}
                                sx={tag.preview
                                    ? { bgcolor: "warning.container", color: "warning.onContainer", fontWeight: 600, boxShadow: 1 }
                                    : { bgcolor: "background.paper", color: "text.primary", fontWeight: 600, boxShadow: 1 }}
                            >
                                {tag.text}
                            </Typography>
                        )}
                        {/* styles.tag is for text-only tags and has pointer-events: none so map operations pass through; this tag can be pressed, so it is restored */}
                        {sqlSection && (
                            <Paper elevation={1} style={{ ...styles.tag, pointerEvents: "auto" }} sx={{ p: "0 0.25rem 0 0" }}>
                                {underlayControl}
                            </Paper>
                        )}
                        {underlaySection && belowPicking && (
                            <AreaErrorBoundary onClose={() => setBelowPicking(false)}>
                                <SqlUnderlayDialog
                                    value={below.choice}
                                    layers={layers}
                                    tableColor={colors.table}
                                    onClose={() => setBelowPicking(false)}
                                    onPick={choice => {
                                        setBelow(() => ({ on: true, choice }))
                                        setBelowPicking(false)
                                    }}
                                />
                            </AreaErrorBoundary>
                        )}
                        {rectPick && <SeedRectPick map={map} onDone={rectPick} />}
                        <AreaErrorBoundary variant="overlay"><MapQueryInsertMenu map={map} /></AreaErrorBoundary>
                        {/* Empty map: "+ Add to map" and "Open a saved map" in the middle */}
                        {emptyMap && (
                            <Stack spacing={1.5} style={styles.emptyMap}>
                                <Button variant="contained" size="large" startIcon={<Icon.AddToMap />} onClick={() => onAdd?.("data")} sx={{ borderRadius: 999, boxShadow: 3 }}>
                                    {LW.add_to_map}
                                </Button>
                                <Button size="small" onClick={onOpenList} sx={{ borderRadius: 999, bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}>
                                    {LW.open_saved_map}
                                </Button>
                            </Stack>
                        )}
                        {/* Search at the top left (addresses, place names, lat/lon) */}
                        <AreaErrorBoundary variant="overlay"><MapSearch map={map} /></AreaErrorBoundary>
                        <AreaErrorBoundary variant="overlay"><MapLegend layers={underlay ? legends : []} zoom={editing ? zoom : null} kind="main" all autoCollapse={drawerOpen} /></AreaErrorBoundary>
                        {/* This map has no "overlay", so it goes below the basemap switch (top: 152px in index.tsx; in the data section refTargets is empty, so it is not shown) */}
                        <AreaErrorBoundary variant="overlay"><MapLabelControl targets={refTargets} top="192px" /></AreaErrorBoundary>
                        {/* Popup with feature selection and details (movable and resizable inside the map) */}
                        {popup && (
                            <AreaErrorBoundary variant="row">
                            <FeaturePopup
                                key={`${popup.at.clientX},${popup.at.clientY}`}
                                hits={popup.hits}
                                listText={popupListText}
                                selected={popup.selected}
                                at={popup.at}
                                size={popupSize}
                                onSizeChange={setPopupSize}
                                onSelect={i => {
                                    setPopup(p => p && { ...p, selected: i })
                                    // For a row of a SQL result, highlight that row in the grid too (same as a map click)
                                    const row = popup.hits[i]?.row
                                    if (row !== null && row !== undefined) { setSqlRow?.(row) }
                                }}
                                // "Go to this feature" at the right of a list row: fit and select that feature (the popup stays open)
                                onFly={i => {
                                    FitMapTo(map, popup.hits[i]?.box, { padding: 60, maxZoom: 18, duration: FLY_DURATION_MS })
                                    setPopup(p => p && { ...p, selected: i })
                                    const row = popup.hits[i]?.row
                                    if (row !== null && row !== undefined) { setSqlRow?.(row) }
                                }}
                                onClose={() => setPopup(null)}
                            />
                            </AreaErrorBoundary>
                        )}
                    </MapView>
                </Box>
                {data && <AreaErrorBoundary variant="row"><DataSample active={activeTable} selected={sortedSelection} colors={dataColors} tileSession={data.tileSession} fill={noGeomActive} /></AreaErrorBoundary>}
            </Box>


            {printSource && <AreaErrorBoundary onClose={() => setPrintSource(null)}><MapPrintDialog source={printSource} onClose={() => setPrintSource(null)} /></AreaErrorBoundary>}
            {/* Style editing drawer: if it fails, the map and left pane remain. The draft (styleDraft) is in the parent, so it is not lost */}
            {editing && (
                <Box style={{ display: editorView === "map" ? "none" : "contents" }}>
                    <AreaErrorBoundary onClose={() => onSelect(null)} resetKeys={[editing.uid]}>
                        <StyleEditor key={editing.uid} layer={editing} fallbackColor={colors.table} zoom={zoom} onDraftChange={onDraftChange} onClose={() => onSelect(null)} mapScope={mapScope} layerScope={!mapScope} switcher={layerSwitcher} fill={editorView === "editor"} />
                    </AreaErrorBoundary>
                </Box>
            )}
            {editingTable && (
                <Box style={{ display: editorView === "map" ? "none" : "contents" }}>
                    <AreaErrorBoundary onClose={() => onSelect(null)} resetKeys={[editingTable.uid]}>
                        <TableStyleEditor
                            key={editingTable.uid}
                            item={editingTable}
                            geomType={tableStatus.get(editingTable.uid)?.data?.geom_type ?? editingTable.geomType}
                            name={displayNames.get(editingTable.uid) ?? editingTable.name}
                            qualifiedName={qualifiedNames.get(editingTable.uid) ?? null}
                            making={making === editingTable.uid}
                            onChange={colors => openMap.setTableColors(editingTable.uid, colors)}
                            onMakeLayer={() => onMakeLayer?.(editingTable)}
                            onClose={() => onSelect(null)}
                            fill={editorView === "editor"}
                        />
                    </AreaErrorBoundary>
                </Box>
            )}
        </Box>
    )
}

/** Notes for what is being viewed in the legend (no geometry column, the reason it could not be fetched, about n rows, n more columns), and whether there are 0 features */
const useLegendActive = (state: TablePreviewState | null): Omit<DataLegendActive, "table" | "outside" | "onMove"> | null => {
    const { preview: L } = useMainLocale()
    const table = state ? state.loading ?? state.shown?.table ?? null : null
    if (!state || !table) { return null }
    const shown = state.shown?.table.uid === table.uid ? state.shown : null
    if (state.loading || !shown) { return { loading: !!state.loading, lines: [], noFeatures: false } }
    const otherColumns = Math.max(0, (shown.table.geom_columns ?? []).length - 1)
    const others = otherColumns > 0 ? [L.other_columns.replace("{n}", otherColumns.toLocaleString())] : []
    if (shown.kind === "no_geometry") { return { loading: false, lines: [L.no_geometry], noFeatures: false } }
    if (shown.kind === "error") { return { loading: false, lines: [shown.text, ...others], noFeatures: false } }
    // No extent means shapes are all NULL, etc. (the extent comes from statistics, then ST_Extent; if ST_Extent is NULL there are no features)
    // An empty table is shown as a gray note, not as a warning
    if (!shown.layer.extent) { return IsEmptyTable(shown.table) ? { loading: false, lines: [L.empty_table, ...others], noFeatures: false } : { loading: false, lines: others, noFeatures: true } }
    const estimate = shown.layer.row_count_estimate ?? shown.table.reltuples
    const count = estimate ? L.estimate.replace("{n}", Math.round(estimate).toLocaleString()) : null
    return { loading: false, lines: [...(count ? [count] : []), ...others], noFeatures: false }
}

/** Whether any of the extent boxes overlaps the area now in view (longitudes shifted by +-360 are checked too, because the map draws wrapped longitudes) */
const boxesInView = (boxes: LonLatBoxes, bounds: maplibregl.LngLatBounds) => {
    const [w, s, e, n] = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()]
    return boxes.some(([bw, bs, be, bn]) => bs <= n && bn >= s && [-360, 0, 360].some(d => bw + d <= e && be + d >= w))
}
