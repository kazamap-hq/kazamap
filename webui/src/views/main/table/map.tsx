import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { MapClickGeometry } from "@_manager/map_click"
import { useMainLocale, useStyleEditorLocale, useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    Chip,
    CircularProgress,
    Divider,
    IconButton,
    LinearProgress,
    List,
    ListItem,
    ListItemButton,
    Menu,
    MenuItem,
    Popover,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
    useTheme,
} from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import { IsLabelPointLayer } from "kazamap-shared/style"
import type { AxiosError } from "axios"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import type { Layer, LayerSourceRequest } from "kazamap-shared/types/layers"
import {
    TABLE_LAYER_RESERVED_COLUMNS,
    type TableDetail,
    type TableLayerErrorReason,
    type TableRowDetail,
    type TableRowGeom,
    type TableRowRank,
} from "kazamap-shared/types/tables"
import * as maplibregl from "maplibre-gl"
import { type MapGeoJSONFeature } from "maplibre-gl"
import { type Dispatch, type SetStateAction, useEffect, useMemo, useRef, useState } from "react"
import type { GridQuery, HoverChannel } from "./grid_state"
import type { EditBuffer } from "./edit_buffer"
import type { EditSaver } from "./edit_save"
import type { HistoryOverlay } from "./history"
import {
    GeometryBounds, type GeomLoadError, HiddenGeomKeys, PendingGeomShapes, RowGeomLoadError, RowGeomPath, RowGeomQueryKey, retryRowGeom,
} from "../geom_edit/editor"
import { LayerSaveDialog, type OpenMapTarget } from "../layer/save"
import { shouldRetry, tableLayerColumns, tableLayerErrorText, tableLayerQuery } from "./layer_query"
import { NO_REF_LABEL, hasRefLabel, layerLabelColumns, refLabelSpecs, refListText, usableRefLabel, useRefLabelColors } from "../map/label"
import { MapLabelControl, MapLabelNotice, type RefLabelTarget } from "../map/label_control"
import { MapLegend } from "../map/legend"
import { MapSearch } from "../map/search"
import { MapView } from "../map"
import { FLY_DURATION_MS, FloatingPanel, LIST_PANEL_WIDTH, type PanelSize } from "../common/floating_panel"
import { PendingTiles, SubscribePendingTiles, TileUrlMatcher } from "../tile_loading"
import { OverlayControl } from "../overlay"
import { type OverlayItem, useOverlayLayers } from "../overlay_state"
import {
    DEFAULT_FILL_OPACITY, FitMapTo, GeometriesBoxes, LayerAttribution, POINT_STROKE_COLOR, type StyleDraft, type UserLayer, type UserLayerSpec, kazamapTileUrl, fromZoom, geomKind, initialStyle, isHighlightLayer, layerStyleOf, overviewUserLayers,
    savedLayerSpecs, savedStyleMinzoom, toUserLayerSpecs, useLayers, useMapColors, useMapZoom, userLayerId, userSourceId, withDraftStyle, withHighlight,
} from "../map/utils"
import { OverviewSettingButton } from "../overview_setting"
import {
    MAP_SOURCES, type MapSource, QUERY_REF_LABEL_PROPERTY, type QueryResultState, geometryColumns, queryStyle, queryUserLayer, toFeatureCollection,
    useFitQueryRun, useQueryCellHighlight, useQueryFeatureState, useQueryTiles,
} from "../query/state"
import { QueryGeomSelect } from "../query/geom_select"
import { StyleEditor } from "../style_editor"
import { useLayerColumns } from "../style_editor/layer_data"
import { useColumnHeaders } from "./column_label"
import { UnionBoxes } from "kazamap-shared/helpers/lonlat_box"
import { useFormatCell } from "../common/format_cell"
import { type SimpleColors, SimpleColorControl } from "../common/simple_color"
import { shiftedHighlight } from "../style_editor/color_value"
import { AreaErrorBoundary } from "@_components/error_report"
import { MapQueryInsertMenu } from "../map/query_insert"
import { LabelSeparator } from "@_locales/punct"

// Map of the table view.
// - POST /tables/:uid/layer makes a direct layer on the tile-server, and its MVT is overlaid as a vector source (a separate layer per geometry column and per filter).
// - Click a feature -> popup (GET /tables/:uid/rows/:pk) -> Show in grid counts the rank and goes to that row of the grid.
// - The map filter has two modes: show all, and narrow down.
// Layers are held by react-query. The key is ['table_layer', uid, geom_column, filter] (a separate key, so invalidating ['table', uid] does not register them again).
// - Query tab results: the GeoJSON of the result rows (already converted to 4326 by the server) is overlaid as a geojson source. Once saved as a layer, its tiles (all rows) are shown.
//   What to show is chosen with the switch above the map (table / query result / overlay).
// - Other tables and saved layers can be overlaid underneath for comparison (overlay.tsx).
// - Save as layer (layer/save.tsx): makes a table or query result a new layer, or replaces the data of an existing layer.
//   After saving, it is drawn with that layer (saved style + tiles). The saved layer of a table is remembered per table in localStorage and drawn again after reopening.
// - Highlights of selection and hover are not part of the saved style; highlight layers (highlightLayers) are overlaid on top (a raised polygon changes color: withHighlight).
// - While a saved layer (table or query result) is shown, Edit style opens a drawer beside the map to edit the style (the draft is used for drawing while editing).
// - Reference labels (map_label_control.tsx): the text of the list (popup list and heading) and of the map (a symbol layer only for reference labels) are chosen in the top-right panel.
//   They live only in this screen's useState (not remembered or saved). For the on-the-fly layer, the chosen columns go in POST /tables/:uid/layer as columns;
//   saved layers and query results use the columns they already have. In Overlay, the table / query result is chosen in the panel.
// - Shapes are not edited here (view only; editing is in the shape editing screen, opened from a geometry cell of the grid).
//   Unsaved shapes in the pending buffer are shown with display-only layers (rows whose shape changed, added rows and rows marked for deletion are told apart by color).

type MapMode = "all" | "filter"
const MAP_MODES: MapMode[] = ["all", "filter"]

const LAYER_ID = "table"
/** How long to wait (ms) for new tiles after saving (if they do not come, stop hiding the saved rows) */
const SETTLE_WAIT_MS = 1500
const QUERY_LAYER_ID = "query"
// Unsaved shapes (display only): rows whose shape changed and added rows are drawn from the pending buffer's GeoJSON; rows marked for deletion use the tile's shape in a different color
const PENDING_LAYER_ID = "pending"
const PENDING_INSERT_LAYER_ID = "pending_insert"
const DELETED_SPEC_PREFIX = "deleted:"
/** Opacity of rows marked for deletion (faded because they will disappear) */
const DELETED_OPACITY = 0.6
// Shape of the version chosen in the history tab. The previous version is gray (a mid gray that is visible on both light and dark basemaps)
const HISTORY_BEFORE_LAYER_ID = "history_before"
const HISTORY_AFTER_LAYER_ID = "history_after"
const HISTORY_BEFORE_COLOR = "#7a7a7a"

// Icon-only buttons when the map is narrow (the text goes in the tooltip and aria-label)
const ICON_ONLY_BUTTON = { minWidth: 0, px: 0.75 }

/**
 * Uses the narrow form when the buttons above the map do not fit in one row (they wrap). Remembers the map width at which it wrapped and
 * goes back once the map is wider than that (if it wraps again, that width is remembered anew). Same when the contents (such as the number of filters) change and cause wrapping
 */
const useNarrowToolbar = () => {
    const mapAreaRef = useRef<HTMLDivElement>(null)
    const toolbarRef = useRef<HTMLDivElement>(null)
    const [narrow, setNarrow] = useState(false)
    const narrowAt = useRef(0)
    useEffect(() => {
        const area = mapAreaRef.current
        const bar = toolbarRef.current
        if (!area || !bar) { return }
        const check = () => {
            const width = area.clientWidth
            if (narrow) {
                if (width > narrowAt.current) { setNarrow(false) }
                return
            }
            const tops = Array.from(bar.children, c => (c as HTMLElement).offsetTop)
            // The vertical divider has margins above and below, so a small offset counts as the same row
            if (tops.length > 1 && Math.max(...tops) > Math.min(...tops) + 10) {
                narrowAt.current = width
                setNarrow(true)
            }
        }
        const observer = new ResizeObserver(check)
        observer.observe(area)
        observer.observe(bar)
        check()
        return () => observer.disconnect()
    }, [narrow])
    return { mapAreaRef, toolbarRef, narrow }
}

const styles = {
    root: {
        display: "flex",
        flexDirection: "row",
        width: "100%",
        height: "100%",
        minHeight: 0,
    },
    // The map (the style editing drawer is beside it)
    mapArea: {
        position: "relative",
        flex: 1,
        minWidth: 0,
        height: "100%",
    },
    toolbar: {
        position: "absolute",
        top: "8px",
        // Right of the search button (MapSearch)
        insetInlineStart: "52px",
        zIndex: 2,
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "0.5rem",
        // Top right has the navigation and the basemap switch
        maxWidth: "calc(100% - 108px)",
    },
    progress: {
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        zIndex: 3,
    },
    popupBody: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        padding: "0 0.75rem",
    },
    popupRow: {
        display: "grid",
        gridTemplateColumns: "minmax(80px, 35%) 1fr",
        gap: "0.5rem",
        padding: "2px 0",
    },
    popupValue: {
        overflowWrap: "anywhere",
        whiteSpace: "pre-wrap",
    },
    popupFooter: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
        padding: "0.5rem 0.75rem",
    },
} satisfies StyleSet

/** reason of the API's error response. undefined if it cannot be read */
const errorReason = <R,>(e: unknown): R | undefined => ((e as AxiosError<{ reason?: R }>)?.response?.data?.reason)
const errorStatus = (e: unknown) => (e as AxiosError)?.response?.status

/** Adds filter to each layer of userLayer (combined with all if a filter already exists) */
const withFilter = (specs: readonly UserLayerSpec[], filter: maplibregl.FilterSpecification): UserLayerSpec[] =>
    specs.map(l => ("filter" in l && l.filter ? { ...l, filter: ["all", l.filter, filter] } : { ...l, filter }) as UserLayerSpec)
const NO_KEYS: readonly string[] = []

const keyLabel = (key: string) => {
    const parsed = _.parseJSON(key)
    return Array.isArray(parsed) ? parsed.join(", ") : key
}

/** Content of a feature popup. If several features overlap, they are chosen from a list */
const FeaturePopup = ({ detail, keys, listText, listLoading, selected, at, size, onSizeChange, onSelect, onFly, onHover, query, onClose, onJump, onFocusKey, onShowHistory }: {
    detail: TableDetail
    /** Where the click that opened it was (FloatingPanel) */
    at: { clientX: number, clientY: number }
    /** Size changed by the user with the handle (null if unchanged = the default width and a height that fits the content) */
    size: PanelSize | null
    onSizeChange: (size: PanelSize) => void
    /** When the pointer is on a row of the list (highlighted on the map) */
    onHover: (key: string | null) => void
    keys: string[]
    /** Text of the list (shown instead of the key; null means the key). Not passed if no list text is chosen */
    listText?: (key: string) => string | null
    /** While waiting for tiles that carry a newly added list-text column (shows a spinner next to the heading) */
    listLoading?: boolean
    selected: string | null
    onSelect: (key: string) => void
    /** Go to this feature at the right of a list row (the caller does not show it for a key without an extent to fit; it returns null) */
    onFly: ((key: string) => void) | null
    query: GridQuery
    onClose: () => void
    onJump: (rank: number) => void
    onFocusKey: (key: string) => void
    /** Edit shape (opens the handle and edits the selected row's shape). Not passed if it cannot be edited */
    /** History of this row (opens that entity in the history tab). Not passed if history cannot be read */
    onShowHistory?: () => void
}) => {
    const formatValue = useFormatCell()
    const { map: L } = useTableLocale()
    const { GetFirst } = UseApiManager()
    // Column names use display names (the column name if none; the column name is in the tooltip)
    const { labels } = useColumnHeaders(detail)
    const [message, setMessage] = useState<string | null>(null)
    const [ranking, setRanking] = useState(false)
    const path = (key: string) => `tables/${encodeURIComponent(detail.uid)}/rows/${encodeURIComponent(key)}`
    const keyText = (key: string) => `${L.popup.key}: ${keyLabel(key)}`
    const selectedText = selected ? listText?.(selected) ?? null : null

    const row = useQuery({
        queryKey: ["rows", detail.uid, "pk", selected],
        queryFn: () => GetFirst<TableRowDetail>(path(selected!)).then(r => r ?? null),
        enabled: !!selected,
        // Refetched by the grid's refresh button (reset of ['rows', uid])
        staleTime: Infinity,
        retry: shouldRetry,
    })

    // Counts which row it is with the current sort and filter and jumps. On a timeout, narrows to that row only (when the key is a column)
    const showInGrid = async () => {
        if (!selected) { return }
        setRanking(true)
        setMessage(null)
        try {
            const params = _.pickBy({
                sort: query.sort ?? undefined,
                dir: query.dir ?? undefined,
                filter: query.filters.length ? JSON.stringify(query.filters) : undefined,
            }, v => v !== undefined)
            const res = await GetFirst<TableRowRank>(`${path(selected)}/rank`, params)
            if (res?.rank !== null && res?.rank !== undefined) {
                onJump(res.rank)
            } else if (res?.reason === "timeout") {
                onFocusKey(selected)
            } else {
                setMessage(res?.reason === "filtered_out" ? L.popup.filtered_out : L.popup.not_found)
            }
        } catch (e) {
            setMessage(errorStatus(e) === 404 ? L.popup.not_found : L.popup.load_failed)
        } finally {
            setRanking(false)
        }
    }

    return (
        <FloatingPanel
            at={at}
            size={size}
            width={keys.length > 1 && onFly ? LIST_PANEL_WIDTH : undefined}
            onSizeChange={onSizeChange}
            onClose={onClose}
            head={<>
                {/* If a list text is chosen, the heading uses it too and the key goes to the tooltip */}
                <Typography variant="subtitle2" noWrap sx={{ flex: 1 }} title={selected ? keyText(selected) : undefined}>
                    {selected ? selectedText ?? keyText(selected) : L.popup.choose}
                </Typography>
                {listLoading && (
                    <Tooltip title={L.popup.label_loading}>
                        <CircularProgress size={14} aria-label={L.popup.label_loading} sx={{ mx: 0.5, flexShrink: 0 }} />
                    </Tooltip>
                )}
                <IconButton size="small" onClick={onClose} aria-label={L.popup.close}>
                    <Icon.Close fontSize="small" />
                </IconButton>
            </>}
        >
            {keys.length > 1 && (
                <List dense disablePadding onMouseLeave={() => onHover(null)} sx={{ maxHeight: 96, overflow: "auto", borderBottom: 1, borderColor: "divider" }}>
                    {keys.map(k => {
                        // If there is no list text (not chosen, or all NULL), use the key. If chosen and all NULL, gray it
                        const text = listText?.(k) ?? null
                        // "Go to this feature" on the right (when features overlap at a zoomed-out level, choose and fit)
                        return (
                            <ListItem
                                key={k}
                                disablePadding
                                onMouseEnter={() => onHover(k)}
                                secondaryAction={onFly && (
                                    <IconButton size="small" edge="end" onClick={() => { onFly(k); setMessage(null) }} aria-label={L.popup.fly} title={L.popup.fly} sx={{ p: 0.25 }}>
                                        <Icon.ZoomTo sx={{ fontSize: 14 }} />
                                    </IconButton>
                                )}
                            >
                                <ListItemButton selected={k === selected} onClick={() => { onSelect(k); setMessage(null) }} sx={{ py: 0 }} title={keyText(k)}>
                                    <Typography variant="caption" noWrap sx={text === null && listText ? { color: "text.secondary" } : undefined}>
                                        {text ?? keyLabel(k)}
                                    </Typography>
                                </ListItemButton>
                            </ListItem>
                        )
                    })}
                </List>
            )}
            {row.isFetching && <LinearProgress />}
            <Box style={styles.popupBody}>
                {row.isError && <Typography variant="caption" sx={{ color: "error.main" }}>{errorStatus(row.error) === 404 ? L.popup.not_found : L.popup.load_failed}</Typography>}
                {row.data === null && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.popup.not_found}</Typography>}
                {row.data?.columns.map((c, i) => (
                    <Box key={c} style={styles.popupRow}>
                        <Typography variant="caption" noWrap sx={{ color: "text.secondary" }} title={c}>{labels.get(c) ?? c}</Typography>
                        <Typography variant="caption" style={styles.popupValue} sx={row.data!.row[i] === null ? { color: "text.disabled", fontStyle: "italic" } : undefined}>
                            {formatValue(row.data!.row[i])}
                        </Typography>
                    </Box>
                ))}
            </Box>
            {selected && (
                <Box style={styles.popupFooter} sx={{ borderTop: 1, borderColor: "divider" }}>
                    {message && <Typography variant="caption" sx={{ color: "warning.main" }}>{message}</Typography>}
                    <Button size="small" variant="outlined" startIcon={<Icon.Table />} onClick={showInGrid} disabled={ranking || !row.data}>
                        {L.popup.show_in_grid}
                    </Button>
                    {onShowHistory && (
                        <Button size="small" variant="outlined" startIcon={<Icon.History />} onClick={onShowHistory}>
                            {L.popup.history}
                        </Button>
                    )}
                </Box>
            )}
        </FloatingPanel>
    )
}

/** One feature of the query result popup (column names and values) */
interface QueryPopupItem {
    /** Position of the row in the result (null for tiles of a saved layer) */
    row: number | null
    values: [string, unknown][]
}

/** Popup of query result features. If several features overlap, they are chosen from a list */
const QueryFeaturePopup = ({ items, listText, selected, at, size, onSizeChange, onSelect, onClose }: {
    items: QueryPopupItem[]
    /** Text of the list (shown instead of "row n"; null means "row n") */
    listText: (item: QueryPopupItem) => string | null
    selected: number
    at: { clientX: number, clientY: number }
    size: PanelSize | null
    onSizeChange: (size: PanelSize) => void
    onSelect: (i: number) => void
    onClose: () => void
}) => {
    const formatValue = useFormatCell()
    const { map: L } = useTableLocale()
    const rowLabel = (item: QueryPopupItem, i: number) => L.query_popup_row.replace("{n}", String((item.row ?? i) + 1))
    const label = (item: QueryPopupItem, i: number) => listText(item) ?? rowLabel(item, i)
    const current = items[selected]
    return (
        <FloatingPanel
            at={at}
            size={size}
            onSizeChange={onSizeChange}
            onClose={onClose}
            head={<>
                <Typography variant="subtitle2" noWrap sx={{ flex: 1 }} title={current ? rowLabel(current, selected) : undefined}>{current ? label(current, selected) : ""}</Typography>
                <IconButton size="small" onClick={onClose} aria-label={L.popup.close}>
                    <Icon.Close fontSize="small" />
                </IconButton>
            </>}
        >
            {items.length > 1 && (
                <List dense disablePadding sx={{ maxHeight: 96, overflow: "auto", borderBottom: 1, borderColor: "divider" }}>
                    {items.map((item, i) => (
                        <ListItemButton key={i} selected={i === selected} onClick={() => onSelect(i)} sx={{ py: 0 }} title={rowLabel(item, i)}>
                            <Typography variant="caption" noWrap>{label(item, i)}</Typography>
                        </ListItemButton>
                    ))}
                </List>
            )}
            <Box style={styles.popupBody} sx={{ pb: 1 }}>
                {current?.values.map(([name, value], i) => (
                    <Box key={i} style={styles.popupRow}>
                        <Typography variant="caption" noWrap sx={{ color: "text.secondary" }} title={name}>{name}</Typography>
                        <Typography variant="caption" style={styles.popupValue} sx={value === null || value === undefined ? { color: "text.disabled", fontStyle: "italic" } : undefined}>
                            {formatValue(value)}
                        </Typography>
                    </Box>
                ))}
            </Box>
        </FloatingPanel>
    )
}

interface PopupState {
    /** Where the click that opened it was (the initial position of FloatingPanel; it changes on every reopen, so it is also used as the key) */
    at: { clientX: number, clientY: number }
    /** Keys of the features at the click. The selected one is TableView's selected row */
    keys: string[]
    /** property of the features at the click (per key; used to look up the list text) */
    props?: Record<string, Record<string, unknown>>
    /** Per key, the extent of the shape drawn at the click (used by Go to this feature in the list; shapes split at tile borders are merged) */
    boxes?: Record<string, LonLatBoxes>
    /** Features of the query result (shown instead if present) */
    query?: { items: QueryPopupItem[], selected: number }
}

// Saved layer of a table (per table; the uid of map_layers). localStorage can throw in a private window and so on
const savedLayerKey = (tableUid: string) => `kazamap:table_map:layer:${tableUid}`
const readSavedLayer = (tableUid: string): string | null => {
    try {
        return localStorage.getItem(savedLayerKey(tableUid))
    } catch {
        return null
    }
}
const writeSavedLayer = (tableUid: string, uid: string | null) => {
    try {
        if (uid) { localStorage.setItem(savedLayerKey(tableUid), uid) } else { localStorage.removeItem(savedLayerKey(tableUid)) }
    } catch (e) {
        console.warn("TABLE_MAP_STORAGE", e)
    }
}

type SaveTarget = "table" | "query"

/** Layer of the table shown on the map (the on-the-fly direct layer, or a saved layer) */
interface ShownTableLayer {
    tile_url: string
    source_layer: string
    key_property: string | null
    geom_column: string
    geom_type: string | null
}

/** View on map of a geometry cell of the grid. seq changes on every press so that pressing the same row again still moves the map */
export interface MapFocus {
    key: string
    /** Geometry column */
    column: string
    seq: number
}

/**
 * Map of the table view.
 * query: the grid's sort and filter. onJump: to row rank of the grid. onFocusKey: narrows to the row for which the rank could not be counted
 */
export const TableMap = ({
    detail, query, onJump, onFocusKey, selected = null, onSelectedChange, hover,
    queryEnabled = false, source = "table", onSourceChange, queryResult = null, queryGeom = null, onQueryGeomChange, queryRow = null, onQueryRowSelect, queryHover, queryCellHover, onQuerySaved,
    onStyleDirtyChange, edits, saver, focus = null, historyOverlay = null, onShowHistory, openMapLayers, openMap, onMapChange,
    overlayItems, onOverlayItemsChange,
}: {
    detail: TableDetail
    query: GridQuery
    onJump: (rank: number) => void
    onFocusKey: (key: string) => void
    /** Key of the selected row (shared with the grid; highlighted on the map with feature-state selected) */
    selected?: string | null
    /** When chosen in the popup, or when clicking on empty space (decided from the previous value, so an updater is also passed) */
    onSelectedChange?: Dispatch<SetStateAction<string | null>>
    /** Key of the row the pointer is on, in the grid or a popup list (highlights that feature) */
    hover?: HoverChannel
    /** Whether the query tab can be used (shows the switch of what the map shows) */
    queryEnabled?: boolean
    source?: MapSource
    onSourceChange?: (source: MapSource) => void
    queryResult?: QueryResultState | null
    /** Position of the geometry column in the query result */
    queryGeom?: number | null
    onQueryGeomChange?: (index: number) => void
    /** Selected row of the query result (position in the result; shared with the grid) */
    queryRow?: number | null
    /** When a feature of the query result is clicked (position in the result; highlighted in the grid) */
    onQueryRowSelect?: (row: number | null) => void
    /** Row the pointer is on in the query result grid (position in the result, as a string) */
    queryHover?: HoverChannel
    /** Cell the pointer is on in the grid (`row:column`; when the result is drawn with tiles, highlights features with the same value) */
    queryCellHover?: HoverChannel
    /** When the query result was saved as a layer from the map, or its style was saved (goes into the result's saved) */
    onQuerySaved?: (layer: Layer) => void
    /** Whether style editing has unsaved changes (checked when closing the screen) */
    onStyleDirtyChange?: (dirty: boolean) => void
    /** Pending buffer of direct editing (unsaved shapes are shown with display-only layers) */
    edits: EditBuffer
    /** Saving (shared with the grid; edit_save.ts. After saving, the saved shapes stay shown until the tiles are refetched) */
    saver: EditSaver
    /** From a geometry cell of the grid, fits the map to that row */
    focus?: MapFocus | null
    /** Shape of the version chosen in the history tab. The previous version is overlaid in gray and the chosen one in the selected row's color, and the map fits their extent */
    historyOverlay?: HistoryOverlay | null
    /** History of this row in the feature popup. Not passed if history cannot be read */
    onShowHistory?: (key: string) => void
    /** uids of the layers in the open map (Overlay on the map adds them together) */
    openMapLayers?: readonly string[]
    /** Puts a layer newly made by Save as layer into the open map (the checkbox of LayerSaveDialog) */
    openMap?: OpenMapTarget
    /** This map (the shape editing screen copies the current extent from it when opening a row without geometry) */
    onMapChange?: (map: maplibregl.Map | null) => void
    /** What is overlaid (useOverlayState of overlay_state.ts; the heading shows the count, so the owner is TableView) */
    overlayItems: OverlayItem[]
    onOverlayItemsChange: Dispatch<SetStateAction<OverlayItem[]>>
}) => {
    const { layer_save: LS, map: { overview: LO, ref_label: LR } } = useMainLocale()
    const { map: L } = useTableLocale()
    const LE = useStyleEditorLocale()
    const { GetFirst, PostFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const onMapChangeRef = useRef(onMapChange)
    useEffect(() => { onMapChangeRef.current = onMapChange }, [onMapChange])
    useEffect(() => { onMapChangeRef.current?.(map) }, [map])
    const [mode, setMode] = useState<MapMode>("all")
    const [popup, setPopup] = useState<PopupState | null>(null)
    const { mapAreaRef, toolbarRef, narrow: narrowToolbar } = useNarrowToolbar()
    const [viewMenuAnchor, setViewMenuAnchor] = useState<HTMLElement | null>(null)
    // On a map click, check whether a popup is open (the click effect is not reattached every time the popup changes)
    const popupOpen = useRef(false)
    useEffect(() => { popupOpen.current = !!popup }, [popup])
    // Size changed with the handle. Carried over to the next popup too
    const [popupSize, setPopupSize] = useState<PanelSize | null>(null)

    // Only geometry columns readable by the effective role
    const geomColumns = useMemo(() => {
        const readable = detail.column_privileges ? new Set(detail.column_privileges.filter(c => c.select).map(c => c.name)) : null
        return (detail.geom_columns ?? []).filter(g => !readable || readable.has(g.name))
    }, [detail.geom_columns, detail.column_privileges])
    const [chosenGeom, setChosenGeom] = useState<string | null>(null)
    const geom = geomColumns.find(g => g.name === chosenGeom) ?? _.first(geomColumns)

    // If the original table is not in pg_class (removed after a scan or renamed), do not register
    const untraceable = detail.privileges === null
    const showTable = source !== "query"
    const showQuery = queryEnabled && source !== "table"

    // ---- Saved layer. Once saved, it is drawn instead of the on-the-fly direct layer ----
    const [savedUid, setSavedUid] = useState(() => readSavedLayer(detail.uid))
    const savedQuery = useQuery({
        queryKey: ["layers", savedUid],
        queryFn: () => GetFirst<Layer>(`layers/${encodeURIComponent(savedUid!)}`).then(r => r ?? null),
        enabled: !!savedUid,
        staleTime: 60_000,
        retry: shouldRetry,
    })
    // Only the table's own table layers (if an existing layer was turned into a query layer by an update, or removed, it is not drawn)
    const savedTable = savedQuery.data?.source.kind === "table" && savedQuery.data.source.table_uid === detail.uid ? savedQuery.data : null
    const showSaved = (layer: Layer | null) => {
        setSavedUid(layer?.uid ?? null)
        writeSavedLayer(detail.uid, layer?.uid ?? null)
        if (layer) { queryClient.setQueryData(["layers", layer.uid], layer) }
        setPopup(null)
    }
    // If it is gone (404) or is no longer a table layer, drop what was remembered
    useEffect(() => {
        if (savedUid && !savedQuery.isPending && !savedTable && !savedQuery.isFetching) { writeSavedLayer(detail.uid, null) }
    }, [savedUid, savedQuery.isPending, savedQuery.isFetching, savedTable, detail.uid])

    // ---- Reference labels (this screen only; not remembered or saved) ----
    // Columns to choose from: for the on-the-fly layer, the readable columns of the table (excluding geometry, columns with the same name as the key, and jsonb: MVT expands jsonb per key,
    // so it does not become a property named after the column); for a saved layer, the columns carried by the tiles (GET /layers/:uid/columns)
    const [tableRefLabel, setTableRefLabel] = useState(NO_REF_LABEL)
    const [queryRefLabel, setQueryRefLabel] = useState(NO_REF_LABEL)
    const savedTableColumns = useLayerColumns(savedTable)
    // Display names of columns (shown in the reference label column choice; a saved layer is also looked up by the same table's column names)
    const { labels: columnLabels } = useColumnHeaders(detail)
    const detailLabelColumns = useMemo(() => {
        const readable = detail.column_privileges ? new Set(detail.column_privileges.filter(c => c.select).map(c => c.name)) : null
        const geoms = new Set((detail.geom_columns ?? []).map(g => g.name))
        return _.sortBy(detail.columns ?? [], c => c.attnum)
            .filter(c => (!readable || readable.has(c.name)) && !geoms.has(c.name) && !TABLE_LAYER_RESERVED_COLUMNS.includes(c.name) && c.type !== "jsonb")
            .map(c => c.name)
    }, [detail.columns, detail.column_privileges, detail.geom_columns])
    const tableLabelColumns = useMemo(() => savedTable ? layerLabelColumns(savedTableColumns.data, savedTable.tile_columns) : detailLabelColumns,
        [savedTable, savedTableColumns.data, detailLabelColumns])
    const tableLabel = useMemo(() => usableRefLabel(tableRefLabel, tableLabelColumns), [tableRefLabel, tableLabelColumns])
    // The on-the-fly layer carries the chosen columns (a separate layer per combination of columns; a saved layer already has the columns its tiles carry)
    const layerColumns = useMemo(() => savedTable ? null : tableLayerColumns([...tableLabel.list, ...(tableLabel.map !== null ? [tableLabel.map] : [])]),
        [savedTable, tableLabel])

    // Even while a saved layer is shown, fetch the direct layer (no filter) of its geometry column (to use its initial extent.
    // The response of a saved layer has no extent; this is always fetched when the table view opens)
    const savedGeom = savedTable?.source.kind === "table" ? savedTable.source.geom_column : null
    const layerGeom = savedGeom ?? geom?.name ?? null
    const filterParam = !savedTable && mode === "filter" && query.filters.length ? query.filters : null
    // While a low-zoom layer is being built, refetch (tableLayerQuery; same key as tables temporarily overlaid on the open map)
    // Map that counts refetches (kept across renders)
    const [overviewPollFrom] = useState(() => new Map<string, number>())
    const layer = useQuery({
        ...tableLayerQuery(PostFirst, detail.uid, layerGeom, filterParam, overviewPollFrom, layerColumns),
        enabled: !!layerGeom && !untraceable && showTable,
        // Even when the filter changes, keep showing the previous layer until the new one is made
        placeholderData: prev => prev,
    })
    const current: ShownTableLayer | undefined = !showTable ? undefined : savedTable ?? layer.data

    // ---- Query result ----
    const queryGeoms = useMemo(() => queryResult ? geometryColumns(queryResult.data.columns) : [], [queryResult])
    const queryGeomIndex = queryGeom !== null && queryGeoms.includes(queryGeom) ? queryGeom : _.first(queryGeoms) ?? null
    const saved = queryResult?.saved ?? null
    // The zoom simplification level of a query layer saved in the SQL panel (a choice for the user; the default is the level). The save response is just when the level starts being built,
    // so look at the row with the same uid in the list (['layers']; reread while a level is being built). Whether to draw by level or the real data is only this screen's view (not remembered; the layer's settings do not change)
    const listedLayers = useLayers(!!saved)
    const savedOverview = saved ? (listedLayers.data?.find(l => l.uid === saved.uid) ?? saved).overview?.levels ?? null : null
    const [queryOverviewShown, setQueryOverviewShown] = useState(true)
    // Reference labels: a saved query layer uses the columns its tiles carry; a result (GeoJSON) uses the columns other than geometry. The result map's text is put into the GeoJSON as strings
    const savedQueryColumns = useLayerColumns(saved)
    const queryLabelColumns = useMemo(() => saved ? layerLabelColumns(savedQueryColumns.data, saved.tile_columns)
        : queryResult ? _.uniq(queryResult.data.columns.filter((_c, i) => !queryGeoms.includes(i)).map(c => c.name)) : undefined,
    [saved, savedQueryColumns.data, queryResult, queryGeoms])
    const queryLabel = useMemo(() => usableRefLabel(queryRefLabel, queryLabelColumns), [queryRefLabel, queryLabelColumns])
    const queryLabelIndex = !saved && queryResult && queryLabel.map !== null
        ? queryResult.data.columns.findIndex((c, i) => c.name === queryLabel.map && !queryGeoms.includes(i))
        : -1
    const queryFc = useMemo(() => queryResult && queryGeomIndex !== null && !saved
        ? toFeatureCollection(queryResult.data.rows, queryGeomIndex, queryLabelIndex >= 0 ? queryLabelIndex : null)
        : null,
    [queryResult, queryGeomIndex, saved, queryLabelIndex])
    // The result map is drawn with tiles of all rows (POST /queries/tiles). If that fails, GeoJSON (only the loaded rows). The extent is fitted with the loaded rows
    const queryTiles = useQueryTiles(queryResult, queryGeomIndex, showQuery).data ?? null
    const drawnQueryFc = queryTiles ? null : queryFc
    // The text of the tile map is looked up by the attribute name in the chosen column's tile
    const queryTileLabel = queryTiles && queryLabelIndex >= 0 ? queryTiles.properties[queryLabelIndex] ?? null : null

    // ---- userLayer ----
    const colors = useMapColors()
    const tableKind = geomKind(current?.geom_type ?? "Geometry")
    // Style of the current display (the "current display" for saving: the saved layer's style, or the initial style for the on-the-fly layer)
    // Style editing: the layer being edited (a saved table layer or the query result) and the draft (the map draws with it)
    const [editTarget, setEditTarget] = useState<SaveTarget | null>(null)
    const [editMenu, setEditMenu] = useState<HTMLElement | null>(null)
    const [styleDraft, setStyleDraft] = useState<StyleDraft | null>(null)
    const shownSavedTable = savedTable && withDraftStyle(savedTable, styleDraft)
    const shownSaved = saved && withDraftStyle(saved, styleDraft)
    // Line and fill colors of a simple map (only for a layer before saving; null is the theme color = the initial style as is; not remembered, this screen only. Saving uses the initial style with these colors).
    // For points, line = outline and fill = inside. The line color before changing is the white outline for points only, or the line / outline color otherwise. Fill opacity applies to both the polygon fill and the inside of points (before changing: polygon 0.25, point 1).
    // The highlight color of selection and hover is shifted from the fill color (the line color for lines only) when the color is changed
    const [tableColors, setTableColors] = useState<SimpleColors | null>(null)
    const [queryColors, setQueryColors] = useState<SimpleColors | null>(null)
    const tableSimple = tableColors ?? { line: tableKind === "point" ? POINT_STROKE_COLOR : colors.table, fill: colors.table, fillOpacity: tableKind === "point" ? 1 : DEFAULT_FILL_OPACITY }
    const querySimple = queryColors ?? { line: colors.query, fill: colors.query, fillOpacity: DEFAULT_FILL_OPACITY }
    const tableStyle = useMemo(() => shownSavedTable
        ? shownSavedTable.style?.style.layers ?? initialStyle(tableKind, shownSavedTable.color ?? colors.table)
        : initialStyle(tableKind, tableColors?.fill ?? colors.table, { stroke: tableColors?.line, fillOpacity: tableColors?.fillOpacity, circleOpacity: tableColors?.fillOpacity }),
    [shownSavedTable, tableKind, colors.table, tableColors])
    const queryInitialStyle = useMemo(() => initialStyle("any", queryColors?.fill ?? colors.query,
        { stroke: queryColors?.line, fillOpacity: queryColors?.fillOpacity, circleOpacity: queryColors?.fillOpacity }),
    [queryColors, colors.query])
    const tableHighlight = useMemo(() => tableColors ? shiftedHighlight(tableKind === "line" ? tableColors.line : tableColors.fill, colors.highlight) : colors.highlight,
        [tableColors, tableKind, colors.highlight])
    const queryHighlight = useMemo(() => queryColors ? shiftedHighlight(queryColors.fill, colors.highlight) : colors.highlight, [queryColors, colors.highlight])
    const overlay = useOverlayLayers(overlayItems, detail.uid)
    // Low-zoom layer: for the on-the-fly layer, the table's zoom simplification level; while a saved layer is shown, that layer's level.
    // The heatmap color is the fill color like the highlight color (the line color for lines only; a line table has no fill field, so fill stays the default)
    const tableHeatColor = tableKind === "line" ? tableSimple.line : tableSimple.fill
    const overview = useMemo(() => !current ? null : shownSavedTable
        ? overviewUserLayers(LAYER_ID, shownSavedTable.overview?.levels, shownSavedTable.color ?? colors.table, 1, savedStyleMinzoom(shownSavedTable, colors.table))
        : overviewUserLayers(LAYER_ID, layer.data?.overview, tableHeatColor),
    [current, shownSavedTable, layer.data?.overview, colors.table, tableHeatColor])

    const zoom = useMapZoom(map)
    // If a saved query layer has a level and is drawn by level, zoomed-out views use the level
    const qOverview = useMemo(() => showQuery && shownSaved && queryOverviewShown
        ? overviewUserLayers(QUERY_LAYER_ID, savedOverview, shownSaved.color ?? colors.query, 1, savedStyleMinzoom(shownSaved, colors.query))
        : null,
    [showQuery, shownSaved, queryOverviewShown, savedOverview, colors.query])
    // Map text (a symbol layer only for reference labels; not shown at the levels' zoom)
    const refColors = useRefLabelColors()
    const tableLabelSpecs = useMemo(() => !current || tableLabel.map === null ? []
        : refLabelSpecs(["to-string", ["get", tableLabel.map]], refColors, current.source_layer, overview?.minzoom ?? 0),
    [current, tableLabel.map, refColors, overview?.minzoom])
    const queryLabelSpecs = useMemo(() => queryLabel.map === null ? []
        : shownSaved ? refLabelSpecs(["to-string", ["get", queryLabel.map]], refColors, shownSaved.source_layer, qOverview?.minzoom ?? 0)
            : queryTiles ? (queryTileLabel ? refLabelSpecs(["to-string", ["get", queryTileLabel]], refColors, queryTiles.source_layer) : [])
                : refLabelSpecs(["to-string", ["get", QUERY_REF_LABEL_PROPERTY]], refColors),
    [queryLabel.map, shownSaved, refColors, qOverview?.minzoom, queryTiles, queryTileLabel])
    // Contents of the table layer (before adding the filter that hides rows)
    const tableSpecs = useMemo(() => !current ? null : shownSavedTable
        ? savedLayerSpecs(shownSavedTable, colors.table, colors.highlight)
        : withHighlight(toUserLayerSpecs(tableStyle, current.source_layer), tableKind, current.source_layer, tableHighlight),
    [current, shownSavedTable, tableStyle, tableKind, colors.table, colors.highlight, tableHighlight])

    // After saving (saver.settling), keep the saved rows hidden until the tiles with the table layer's new ?v= have all arrived.
    // Failed tiles also leave loading, so they are not hidden forever
    const settleUrl = current ? kazamapTileUrl(current.tile_url) : null
    const { settling, refreshing, clearSettling } = saver
    useEffect(() => {
        if (!settling || refreshing) { return }
        if (!map || !settleUrl) {
            clearSettling()
            return
        }
        const match = TileUrlMatcher(settleUrl)
        let seen = false
        let done = false
        const finish = () => {
            if (done) { return }
            done = true
            // Remove it after MapLibre has finished drawing the arrived tiles (removing it while the worker is still parsing makes the row vanish for a moment)
            if (map.loaded()) {
                clearSettling()
            } else {
                map.once("idle", clearSettling)
            }
        }
        const check = () => {
            if (PendingTiles().some(t => match(t.url))) {
                seen = true
            } else if (seen) {
                finish()
            }
        }
        // If no new tiles will be fetched (the table layer is not shown at the current zoom, or refetching failed and the URL did not change), wait a little and remove it
        const timer = window.setTimeout(() => { if (!seen) { finish() } }, SETTLE_WAIT_MS)
        check()
        const unsubscribe = SubscribePendingTiles(check)
        return () => {
            done = true
            clearTimeout(timer)
            unsubscribe()
            map.off("idle", clearSettling)
        }
    }, [settling, refreshing, map, settleUrl, clearSettling])
    // ---- Unsaved shapes (display only; editing is in the shape editing screen) ----
    // Only the column shown in the table layer is drawn (a row cannot be pointed to without a key). Right after the column changes, the previous layer
    // (placeholderData) is shown until the new column's layer arrives, so nothing is drawn meanwhile
    const pendingColumn = showTable && current?.key_property && current.geom_column === layerGeom ? current.geom_column : null
    // Rows whose shape changed, rows marked for deletion and rows while saving and refetching tiles are hidden from the table layer (so they do not show twice)
    const hiddenKeys = useMemo(() => pendingColumn ? HiddenGeomKeys(edits, settling, pendingColumn) : [], [edits, settling, pendingColumn])
    const pendingShapes = useMemo(() => pendingColumn ? PendingGeomShapes(edits, settling, pendingColumn) : [], [edits, settling, pendingColumn])
    // Rows marked for deletion are shown with the tile's shape in a different color (the shape is not fetched; they disappear on saving)
    const deletedKeys = pendingColumn ? edits.deletes : NO_KEYS
    const { palette } = useTheme()
    const pendingColors = useMemo(() => ({ changed: palette.text.secondary, inserted: palette.info.main, deleted: palette.error.main }), [palette])
    const keyProperty = current?.key_property
    const hideFilter = useMemo(() => keyProperty && hiddenKeys.length
        ? ["!", ["in", ["get", keyProperty], ["literal", hiddenKeys]]] as maplibregl.FilterSpecification
        : null, [keyProperty, hiddenKeys])
    const deletedSpecs = useMemo(() => {
        if (!current || !keyProperty || !deletedKeys.length) { return [] }
        const only = ["in", ["get", keyProperty], ["literal", deletedKeys]] as maplibregl.FilterSpecification
        const specs = toUserLayerSpecs(initialStyle(tableKind, pendingColors.deleted, { opacity: DELETED_OPACITY }), current.source_layer)
        return withFilter(specs, only).map(l => ({ ...l, id: `${DELETED_SPEC_PREFIX}${l.id}` }) as UserLayerSpec)
    }, [current, keyProperty, deletedKeys, tableKind, pendingColors.deleted])

    const userLayers = useMemo<UserLayer[]>(() => {
        // Overlaid items are drawn underneath
        const out: UserLayer[] = [...overlay.userLayers]
        if (current && tableSpecs) {
            const specs = [...(hideFilter ? withFilter(tableSpecs, hideFilter) : tableSpecs), ...deletedSpecs]
            if (overview) { out.push(...overview.layers) }
            out.push({
                id: LAYER_ID,
                source: {
                    type: "vector",
                    tiles: [kazamapTileUrl(current.tile_url)],
                    ...(current.key_property ? { promoteId: current.key_property } : {}),
                },
                // Map text goes above the shapes (rows hidden by pending shapes also hide their text)
                layers: [...(overview ? fromZoom(specs, overview.minzoom) : specs), ...(hideFilter ? withFilter(tableLabelSpecs, hideFilter) : tableLabelSpecs)],
                // A table imported by a scenario of open data shows its attribution on the map
                ...LayerAttribution(detail.properties),
            })
            // Unsaved shapes (rows whose shape changed, then added rows; above the table layer)
            for (const [id, insert, color] of [[PENDING_LAYER_ID, false, pendingColors.changed], [PENDING_INSERT_LAYER_ID, true, pendingColors.inserted]] as const) {
                const features = pendingShapes.filter(p => p.insert === insert)
                    .map((p): GeoJSON.Feature => ({ type: "Feature", properties: {}, geometry: p.geometry as GeoJSON.Geometry }))
                if (!features.length) { continue }
                out.push({ id, source: { type: "geojson", data: { type: "FeatureCollection", features } }, layers: toUserLayerSpecs(initialStyle("any", color)) })
            }
        }
        const q = showQuery ? queryUserLayer(QUERY_LAYER_ID, shownSaved, drawnQueryFc?.fc ?? null, colors.query, queryHighlight, queryInitialStyle, queryTiles) : null
        if (q && qOverview) {
            out.push(...qOverview.layers, { ...q, layers: [...fromZoom(q.layers, qOverview.minzoom), ...queryLabelSpecs] })
        } else if (q) {
            out.push({ ...q, layers: [...q.layers, ...queryLabelSpecs] })
        }
        // Version chosen in the history tab (frontmost; the previous shape, then the chosen version's shape)
        for (const [id, geometry, color] of [[HISTORY_BEFORE_LAYER_ID, historyOverlay?.before, HISTORY_BEFORE_COLOR], [HISTORY_AFTER_LAYER_ID, historyOverlay?.after, colors.highlight.selected]] as const) {
            if (!geometry) { continue }
            out.push({
                id,
                source: { type: "geojson", data: { type: "Feature", properties: {}, geometry: geometry as GeoJSON.Geometry } },
                layers: toUserLayerSpecs(initialStyle("any", color)),
            })
        }
        return out
    }, [overlay.userLayers, current, tableSpecs, overview, hideFilter, deletedSpecs, tableLabelSpecs, pendingShapes, pendingColors, colors, showQuery, shownSaved, drawnQueryFc, queryTiles,
        queryInitialStyle, queryHighlight, qOverview, queryLabelSpecs, detail.properties, historyOverlay])
    // Hit testing of feature clicks and the pointer (highlight layers are excluded: the highlight circle is large, so it would hit outside the visible feature. Points of polygon text are excluded too: they have no key)
    const hitIds = useMemo(() => {
        const of = (id: string) => userLayers.filter(u => u.id === id).flatMap(u => u.layers.map(l => userLayerId(u.id, l.id))).filter(l => !isHighlightLayer(l) && !IsLabelPointLayer(l))
        return { table: of(LAYER_ID), query: of(QUERY_LAYER_ID) }
    }, [userLayers])
    const layerIds = hitIds.table
    const queryLayerIds = hitIds.query
    // Legend: the saved layers shown (top is frontmost; the draft while editing). The current zoom is shown only while editing the style
    const legends = useMemo(() => [
        ...(showQuery && shownSaved ? [{ name: shownSaved.name, style: layerStyleOf(shownSaved, colors.query), geomKind: shownSaved.geom_type ? geomKind(shownSaved.geom_type) : undefined }] : []),
        ...(showTable && shownSavedTable ? [{ name: shownSavedTable.name, style: layerStyleOf(shownSavedTable, colors.table), geomKind: shownSavedTable.geom_type ? geomKind(shownSavedTable.geom_type) : undefined }] : []),
    ], [showQuery, shownSaved, showTable, shownSavedTable, colors])

    // Targets of the reference label panel (from the bottom; the panel opens the top = last one first)
    const refTargets = useMemo<RefLabelTarget[]>(() => [
        ...(showTable && current ? [{
            id: "table",
            name: savedTable?.name ?? detail.table_name,
            columns: tableLabelColumns,
            columnsFailed: !!savedTable && savedTableColumns.isError,
            columnLabels,
            value: tableLabel,
            onChange: setTableRefLabel,
            belowMinzoom: !!overview && zoom !== null && zoom < overview.minzoom,
        }] : []),
        ...(showQuery && queryResult && queryGeomIndex !== null ? [{
            id: "query",
            name: saved?.name ?? LR.query_result,
            columns: queryLabelColumns,
            columnsFailed: !!saved && savedQueryColumns.isError,
            value: queryLabel,
            onChange: setQueryRefLabel,
            belowMinzoom: !!qOverview && zoom !== null && zoom < qOverview.minzoom,
        }] : []),
    ], [showTable, current, savedTable, detail.table_name, tableLabelColumns, savedTableColumns.isError, columnLabels, tableLabel, overview, zoom,
        showQuery, queryResult, queryGeomIndex, saved, LR.query_result, queryLabelColumns, savedQueryColumns.isError, queryLabel, qOverview, setTableRefLabel, setQueryRefLabel])

    // ---- Save as layer ----
    const [saveTarget, setSaveTarget] = useState<SaveTarget | null>(null)
    const [saveMenu, setSaveMenu] = useState<HTMLElement | null>(null)
    // n of "Query result n" (the number of own layers)
    const savedLayers = useLayers(saveTarget === "query")
    const canSaveTable = showTable && !untraceable && !!current
    const canSaveQuery = showQuery && !!queryResult && queryGeomIndex !== null
    const tableSource: LayerSourceRequest | null = current
        ? { kind: "table", table_uid: detail.uid, geom_column: current.geom_column }
        : null
    const querySource: LayerSourceRequest | null = queryResult && queryGeomIndex !== null
        ? { kind: "query", sql: queryResult.ran.sql, geom_column: queryGeomIndex, table_uid: detail.uid }
        : null
    // Filter: if a saved layer is shown, its filter; for the on-the-fly layer, the grid's filter (included by default if the map is in narrow-down mode)
    const saveFilter = savedTable ? savedTable.source.kind === "table" ? savedTable.source.filter : null : query.filters
    const openSave = (e: React.MouseEvent<HTMLElement>) => {
        if (canSaveTable && canSaveQuery) {
            setSaveMenu(e.currentTarget)
        } else {
            setSaveTarget(canSaveTable ? "table" : "query")
        }
    }

    // ---- Style editing ----
    const canEditTable = showTable && !!savedTable
    const canEditQuery = showQuery && !!saved
    // The layer being edited (closed when it is no longer shown)
    const editLayer = editTarget === "table" && canEditTable ? savedTable : editTarget === "query" && canEditQuery ? saved : null
    const styleDirty = !!editLayer && !!styleDraft?.dirty
    useEffect(() => { onStyleDirtyChange?.(styleDirty) }, [onStyleDirtyChange, styleDirty])
    /** Whether unsaved style changes may be discarded (not asked if there are none) */
    const confirmDiscard = async () => !styleDirty || await getDialog().confirm(LE.discard_confirm)
    const openEdit = (e: React.MouseEvent<HTMLElement>) => {
        if (canEditTable && canEditQuery) {
            setEditMenu(e.currentTarget)
        } else {
            void startEdit(canEditTable ? "table" : "query")
        }
    }
    const startEdit = async (target: SaveTarget | null) => {
        if (target === editTarget || !await confirmDiscard()) { return }
        setEditTarget(target)
    }
    // The switch of what the map shows, and x on the chip of a saved layer: ask if it would stop showing the layer being edited
    const changeSource = async (v: MapSource) => {
        const hides = (editTarget === "table" && v === "query") || (editTarget === "query" && v === "table")
        if (hides && !await confirmDiscard()) { return }
        setPopup(null)
        onQueryRowSelect?.(null)
        onSourceChange?.(v)
    }
    const closeSaved = async () => {
        if (editTarget === "table" && !await confirmDiscard()) { return }
        showSaved(null)
    }

    // ---- Initial extent (ST_EstimatedExtent; fitted once per geometry column) ----
    const fitted = useRef(new Set<string>())
    const extentLayer = showTable ? layer.data : undefined
    useEffect(() => {
        if (!map || !extentLayer?.extent || fitted.current.has(extentLayer.geom_column)) { return }
        fitted.current.add(extentLayer.geom_column)
        FitMapTo(map, extentLayer.extent, { padding: 40, maxZoom: 16, duration: 0 })
    }, [map, extentLayer])

    /** Clicked query result feature -> popup content. For GeoJSON, the result row is looked up by row position; for tiles (saved or all rows), the feature's attributes are shown */
    const queryItems = (features: MapGeoJSONFeature[]): QueryPopupItem[] => {
        if (saved || queryTiles || !queryResult) {
            return features.slice(0, 50).map(f => ({ row: null, values: Object.entries(f.properties ?? {}) }))
        }
        const { columns, rows } = queryResult.data
        const indexes = _.uniq(features.map(f => Number(f.properties?.row)).filter(Number.isInteger))
        return indexes.map(i => ({ row: i, values: columns.map((c, j): [string, unknown] => [c.name, rows[i]?.[j]]) }))
    }

    // The query result fits the extent on every run (while the map shows the query result)
    useFitQueryRun(map, showQuery, queryResult, queryFc?.fc ?? null)

    // ---- Click -> popup ----
    useEffect(() => {
        if (!map || (!current && !queryLayerIds.length)) { return }
        const keyProperty = current?.key_property ?? null
        const onClick = (e: maplibregl.MapMouseEvent) => {
            // While one is selected (a popup is open), a click only closes it and deselects the row. It does not reopen on another feature
            if (popupOpen.current) {
                setPopup(null)
                onSelectedChange?.(null)
                onQueryRowSelect?.(null)
                return
            }
            // Hit testing uses only the clicked point by default (My account can include the surroundings)
            const box = MapClickGeometry(e.point)
            const at = { clientX: e.originalEvent.clientX, clientY: e.originalEvent.clientY }
            // The query result is overlaid on top, so if it is hit, show that
            const queryFeatures = queryLayerIds.length ? map.queryRenderedFeatures(box, { layers: queryLayerIds.filter(id => map.getLayer(id)) }) : []
            if (queryFeatures.length) {
                const items = queryItems(queryFeatures)
                setPopup({ at, keys: [], query: { items, selected: 0 } })
                onQueryRowSelect?.(items[0]?.row ?? null)
                return
            }
            onQueryRowSelect?.(null)
            if (!current) {
                setPopup(null)
                return
            }
            const features: MapGeoJSONFeature[] = map.queryRenderedFeatures(box, { layers: layerIds.filter(id => map.getLayer(id)) })
            // Clicking on empty space closes the popup and deselects the row. A layer without a key (a VIEW with only OFFSET) cannot look up the detail, so it does not open (a note is shown)
            if (!features.length || !keyProperty) {
                setPopup(null)
                onSelectedChange?.(null)
                return
            }
            const keys = _.uniq(features.map(f => f.properties?.[keyProperty]).filter((k): k is string => typeof k === "string"))
            // The list text is looked up from the property per key (features with the same key can be several because of tile borders, so the first one)
            const props: Record<string, Record<string, unknown>> = {}
            for (const f of features) {
                const k = f.properties?.[keyProperty]
                if (typeof k === "string" && !(k in props)) { props[k] = f.properties }
            }
            // If they overlap, the extent that Go to this feature in the list fits. Shapes with the same key are split at tile borders,
            // so the features drawn now are queried once and merged per key
            const boxes: Record<string, LonLatBoxes> = {}
            if (keys.length > 1) {
                const wanted = new Set(keys)
                const geometries = new Map<string, GeoJSON.Geometry[]>()
                for (const f of map.queryRenderedFeatures({ layers: layerIds.filter(id => map.getLayer(id)) })) {
                    const k = f.properties?.[keyProperty]
                    if (typeof k === "string" && wanted.has(k)) { geometries.set(k, [...geometries.get(k) ?? [], f.geometry]) }
                }
                for (const [k, g] of geometries) {
                    const range = GeometriesBoxes(g)
                    if (range) { boxes[k] = range }
                }
            }
            setPopup({ at, keys, props, boxes })
            // If there is one, select it. If several overlap, keep the selected row if it is among them; otherwise deselect and let the user choose from the list
            onSelectedChange?.(prev => keys.length === 1 ? keys[0] : prev !== null && keys.includes(prev) ? prev : null)
        }
        const setCursor = (cursor: string) => () => { map.getCanvas().style.cursor = cursor }
        const enter = setCursor("pointer")
        const leave = setCursor("")
        const hoverable = [...layerIds, ...queryLayerIds]
        map.on("click", onClick)
        hoverable.forEach(id => { map.on("mouseenter", id, enter); map.on("mouseleave", id, leave) })
        return () => {
            map.off("click", onClick)
            hoverable.forEach(id => { map.off("mouseenter", id, enter); map.off("mouseleave", id, leave) })
        }
        // queryItems is a function built from queryResult (recreated when queryResult changes)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [map, current, layerIds, queryLayerIds, queryResult, queryTiles, onQueryRowSelect, onSelectedChange])

    // When the reference label columns are chosen again, update the open popup's list text too. The on-the-fly layer carries only the chosen columns in its tiles,
    // so adding a column rebuilds the layer, and the property at the time of the click has no new column. After the new tiles are drawn (idle),
    // look up the popup's keys again from the features drawn now and add them (MVT has no property for NULL, so update only when the value changed)
    const popupKeys = popup && !popup.query ? popup.keys : null
    // While waiting for tiles that carry the added column, show a marker in the popup heading (the value depends on the combination of key columns; a saved layer already has its columns, so it does not wait)
    const labelKey = tableLabel.list.join("\n")
    const [seenLabelList, setSeenLabelList] = useState(tableLabel.list)
    const [labelWaiting, setLabelWaiting] = useState<string | null>(null)
    if (seenLabelList !== tableLabel.list) {
        setSeenLabelList(tableLabel.list)
        const added = tableLabel.list.some(c => !seenLabelList.includes(c))
        setLabelWaiting(added && popupKeys?.length && !savedTable ? labelKey : null)
    }
    // Stop waiting when the popup is closed or the layer could not be made (the tiles do not change and idle does not come)
    if (labelWaiting !== null && (!popupKeys?.length || layer.isError)) { setLabelWaiting(null) }
    const labelLayerReady = !layer.isPlaceholderData && !layer.isFetching
    useEffect(() => {
        const keyProperty = current?.key_property ?? null
        if (!map || !popupKeys?.length || !keyProperty || !tableLabel.list.length) { return }
        const wanted = new Set(popupKeys)
        const refresh = () => {
            const found: Record<string, Record<string, unknown>> = {}
            for (const f of map.queryRenderedFeatures({ layers: layerIds.filter(id => map.getLayer(id)) })) {
                const k = f.properties?.[keyProperty]
                if (typeof k === "string" && wanted.has(k) && !(k in found)) { found[k] = f.properties }
            }
            setPopup(p => {
                if (!p || p.query || p.keys !== popupKeys) { return p }
                const changed = Object.entries(found).some(([k, v]) => tableLabel.list.some(c => v[c] !== p.props?.[k]?.[c]))
                if (!changed) { return p }
                return { ...p, props: { ...p.props, ..._.mapValues(found, (v, k) => ({ ...p.props?.[k], ...v })) } }
            })
        }
        refresh()
        // Remove the marker at the first idle after the new layer is made (when its tiles have been drawn)
        const onIdle = () => {
            refresh()
            if (labelLayerReady) { setLabelWaiting(null) }
        }
        map.on("idle", onIdle)
        return () => { map.off("idle", onIdle) }
    }, [map, current, layerIds, popupKeys, tableLabel.list, labelLayerReady])

    // When another row is selected in the grid, close a popup that does not contain that row (same for the query result; if it is in the list, show that row).
    // Instead of setState in an effect, compare with the previous value during render (React's pattern of adjusting state when props change)
    const [seenSelection, setSeenSelection] = useState({ selected, queryRow })
    if (seenSelection.selected !== selected || seenSelection.queryRow !== queryRow) {
        setSeenSelection({ selected, queryRow })
        if (popup?.query && queryRow !== null) {
            const i = popup.query.items.findIndex(item => item.row === queryRow)
            if (i < 0) { setPopup(null) } else if (i !== popup.query.selected) { setPopup({ ...popup, query: { ...popup.query, selected: i } }) }
        } else if (popup && !popup.query && selected !== null && !popup.keys.includes(selected)) {
            setPopup(null)
        }
    }

    // ---- From a geometry cell of the grid (View on map) ----
    // TableView has already changed the selected row. Here, set the geometry column (if a saved layer is not shown) and fit to the shape's extent
    const [focusError, setFocusError] = useState<GeomLoadError | "no_geom" | null>(null)
    const [seenFocus, setSeenFocus] = useState(focus?.seq ?? null)
    if (focus && focus.seq !== seenFocus) {
        setSeenFocus(focus.seq)
        setPopup(null)
        setFocusError(null)
        if (!savedTable && geom?.name !== focus.column && geomColumns.some(g => g.name === focus.column)) { setChosenGeom(focus.column) }
    }
    // The extent to fit is the unsaved shape if there is one, otherwise the geometry fetch API (same key as the shape editing screen, so it is not refetched on open). Tile shapes are not used
    const focusEdits = useRef(edits)
    useEffect(() => { focusEdits.current = edits })
    // seq already fitted (so a seq pressed earlier is not fitted again when recreated; the second effect run of StrictMode does fit)
    const focusDone = useRef(focus?.seq ?? null)
    useEffect(() => {
        if (!map || !focus || focus.seq === focusDone.current) { return }
        let cancelled = false
        const pending = focusEdits.current.updates[focus.key]?.set
        const load = pending && focus.column in pending
            ? Promise.resolve(pending[focus.column])
            : queryClient.fetchQuery({
                queryKey: RowGeomQueryKey(detail.uid, focus.key, focus.column),
                queryFn: () => GetFirst<TableRowGeom>(RowGeomPath(detail.uid, focus.key, focus.column)).then(r => r ?? null),
                staleTime: Infinity,
                retry: retryRowGeom,
            }).then(r => r?.geojson ?? null)
        load.then(g => {
            if (cancelled) { return }
            focusDone.current = focus.seq
            if (!FitMapTo(map, GeometryBounds(g), { padding: 60, maxZoom: 18 })) {
                setFocusError("no_geom")
            }
        }, (e: unknown) => {
            if (cancelled) { return }
            focusDone.current = focus.seq
            setFocusError(RowGeomLoadError(e))
        })
        return () => { cancelled = true }
        // focus is recreated on every press, so watch only that
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [map, focus])

    // When a version is chosen in the history tab, fit to the extent of its shape (before and after; historyOverlay is recreated on every press)
    useEffect(() => {
        if (!map || !historyOverlay) { return }
        FitMapTo(map, UnionBoxes([historyOverlay.before, historyOverlay.after].map(GeometryBounds)), { padding: 60, maxZoom: 18 })
    }, [map, historyOverlay])

    // Highlights the selected row's feature with feature-state (promoteId = the key)
    const selectedKey = selected
    useEffect(() => {
        if (!map || !current || !selectedKey || !map.getSource(userSourceId(LAYER_ID))) { return }
        const target = { source: userSourceId(LAYER_ID), sourceLayer: current.source_layer, id: selectedKey }
        map.setFeatureState(target, { selected: true })
        return () => {
            if (map.getSource(target.source)) { map.removeFeatureState(target, "selected") }
        }
    }, [map, current, selectedKey])

    // Highlights the feature of the hovered row with feature-state. Not through React state: subscribes to the channel and changes it directly
    useEffect(() => {
        if (!map || !current?.key_property || !hover) { return }
        const source = userSourceId(LAYER_ID)
        let prev: string | null = null
        const clear = () => {
            if (prev !== null && map.getSource(source)) {
                map.removeFeatureState({ source, sourceLayer: current.source_layer, id: prev }, "hover")
            }
            prev = null
        }
        const unsubscribe = hover.subscribe(key => {
            clear()
            if (key === null || !map.getSource(source)) { return }
            map.setFeatureState({ source, sourceLayer: current.source_layer, id: key }, { hover: true })
            prev = key
        })
        return () => {
            unsubscribe()
            clear()
        }
    }, [map, current, hover])

    // Highlights the row selected in the query result (GeoJSON) and the row hovered in the grid with feature-state
    useQueryFeatureState(map, userSourceId(QUERY_LAYER_ID), showQuery && !!drawnQueryFc, queryRow, queryHover, drawnQueryFc)
    useQueryCellHighlight(map, QUERY_LAYER_ID, showQuery && !saved ? queryTiles : null, queryResult, queryCellHover)

    const reason = errorReason<TableLayerErrorReason>(layer.error)
    const errorText = !showTable || savedTable ? null
        : untraceable ? L.errors.untraceable
        : !layer.error ? null
            : tableLayerErrorText(L.errors, layer.error)

    // Notices at the bottom of the map (MapView stacks them in the same place as the tile loading notice)
    const notices = (
        <>
            <MapLabelNotice targets={refTargets} />
            {showQuery && !queryResult && <Alert severity="info" sx={{ py: 0 }}>{L.query_empty}</Alert>}
            {showQuery && queryResult && queryGeoms.length === 0 && <Alert severity="info" sx={{ py: 0 }}>{L.query_no_geometry}</Alert>}
            {showQuery && !queryTiles && !!queryFc?.skipped && <Alert severity="info" sx={{ py: 0 }}>{L.query_skipped.replace("{n}", queryFc.skipped.toLocaleString())}</Alert>}
            {showQuery && saved && <Alert severity="info" sx={{ py: 0 }}>{L.query_saved.replace("{name}", saved.name)}</Alert>}
            {showQuery && !saved && !queryTiles && queryResult?.partial && <Alert severity="info" sx={{ py: 0 }}>{L.query_partial.replace("{n}", queryResult.data.rows.length.toLocaleString())}</Alert>}
            {showTable && geomColumns.length === 0 && !untraceable && <Alert severity="info" sx={{ py: 0 }}>{L.no_geometry}</Alert>}
            {errorText && <Alert severity={untraceable || ["rescan_required", "table_deleted"].includes(reason ?? "") ? "warning" : "error"} sx={{ py: 0 }}>{errorText}</Alert>}
            {current && !current.key_property && <Alert severity="info" sx={{ py: 0 }}>{L.no_key}</Alert>}
            {focusError && (
                <Alert severity="info" sx={{ py: 0 }} onClose={() => setFocusError(null)}>
                    {focusError === "no_geom" ? L.edit.focus_no_geom : L.edit.focus_failed.replace("{reason}", L.edit.load_errors[focusError])}
                </Alert>
            )}
        </>
    )

    // Top left of the map: display switches (which one, which column, all or narrowed, color). When the map is narrow, they go into the Display menu
    const viewControls = (
        <>
        {queryEnabled && (
                                    <Tooltip title={L.source_hint}>
                                        <ToggleButtonGroup
                                            size="small"
                                            exclusive
                                            value={source}
                                            onChange={(_e, v: MapSource | null) => { if (v && MAP_SOURCES.includes(v)) { void changeSource(v) } }}
                                            sx={{ bgcolor: "background.paper", "& .MuiToggleButton-root": { py: 0.25, px: 1, textTransform: "none", fontSize: "0.75rem", whiteSpace: "nowrap" } }}
                                        >
                                            {MAP_SOURCES.map(m => <ToggleButton key={m} value={m}>{L.source[m]}</ToggleButton>)}
                                        </ToggleButtonGroup>
                                    </Tooltip>
                                )}
                                {showQuery && saved && !!savedOverview?.length && (
                                    <Tooltip title={LO.query_toggle.hint}>
                                        <ToggleButtonGroup
                                            size="small"
                                            exclusive
                                            value={queryOverviewShown ? "heat" : "real"}
                                            onChange={(_e, v: "heat" | "real" | null) => { if (v) { setQueryOverviewShown(v === "heat") } }}
                                            sx={{ bgcolor: "background.paper", "& .MuiToggleButton-root": { py: 0.25, px: 1, textTransform: "none", fontSize: "0.75rem", whiteSpace: "nowrap" } }}
                                        >
                                            <ToggleButton value="heat">{`${LO.query_toggle.label}${LabelSeparator()}${LO.query_toggle.heat}`}</ToggleButton>
                                            <ToggleButton value="real">{LO.query_toggle.real}</ToggleButton>
                                        </ToggleButtonGroup>
                                    </Tooltip>
                                )}
                                {showQuery && queryResult && !saved && (
                                    <QueryGeomSelect
                                        columns={queryResult.data.columns}
                                        value={queryGeomIndex}
                                        onChange={i => { onQueryGeomChange?.(i); setPopup(null) }}
                                        label={L.query_geom_column}
                                    />
                                )}
                                {showTable && savedTable && (
                                    <Tooltip title={L.saved_close}>
                                        <Chip
                                            size="small"
                                            color="primary"
                                            label={L.saved_shown.replace("{name}", savedTable.name)}
                                            onDelete={() => void closeSaved()}
                                            sx={{ maxWidth: 280 }}
                                        />
                                    </Tooltip>
                                )}
                                {showTable && !savedTable && geomColumns.length > 0 && !untraceable && geomColumns.length > 1 && (
                                        <TextField
                                            select
                                            size="small"
                                            value={geom?.name ?? ""}
                                            onChange={e => { setChosenGeom(e.target.value); setPopup(null) }}
                                            sx={{ bgcolor: "background.paper", borderRadius: 1, minWidth: 160, "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
                                            slotProps={{ htmlInput: { "aria-label": L.geom_column } }}
                                        >
                                            {geomColumns.map(g => <MenuItem key={g.name} value={g.name} dense>{`${g.name} (${g.geom_type})`}</MenuItem>)}
                                        </TextField>
                                )}
                                {showTable && !savedTable && geomColumns.length > 0 && !untraceable && (
                                    <Tooltip title={L.mode_hint}>
                                        <ToggleButtonGroup
                                            size="small"
                                            exclusive
                                            value={mode}
                                            onChange={(_e, v: MapMode | null) => { if (v && MAP_MODES.includes(v)) { setMode(v) } }}
                                            sx={{ bgcolor: "background.paper", "& .MuiToggleButton-root": { py: 0.25, px: 1, textTransform: "none", fontSize: "0.75rem", whiteSpace: "nowrap" } }}
                                        >
                                            {MAP_MODES.map(m => (
                                                <ToggleButton key={m} value={m}>
                                                    {m === "filter" && query.filters.length ? `${L.mode[m]} (${query.filters.length})` : L.mode[m]}
                                                </ToggleButton>
                                            ))}
                                        </ToggleButtonGroup>
                                    </Tooltip>
                                )}
                                {showTable && !savedTable && geomColumns.length > 0 && !untraceable && (
                                    <OverviewSettingButton detail={detail} layer={layer.data} filtered={!!filterParam} />
                                )}
                                {showTable && !savedTable && current && (
                                    <AreaErrorBoundary variant="row"><SimpleColorControl kind={tableKind} value={tableSimple} onChange={setTableColors} name={showQuery ? L.source.table : undefined} /></AreaErrorBoundary>
                                )}
                                {showQuery && queryResult && queryGeomIndex !== null && !saved && (
                                    <AreaErrorBoundary variant="row"><SimpleColorControl kind="any" value={querySimple} onChange={setQueryColors} name={showTable ? L.source.query : undefined} /></AreaErrorBoundary>
                                )}
        </>
    )

    return (
        <Box style={styles.root}>
            <Box style={styles.mapArea} ref={mapAreaRef}>
                <MapView purpose="view" userLayers={userLayers} onMapChange={setMap} notices={notices}>
                    <AreaErrorBoundary variant="overlay"><MapQueryInsertMenu map={map} /></AreaErrorBoundary>
                    {/* Search at the top left (addresses, place names, latitude and longitude) */}
                    <AreaErrorBoundary variant="overlay"><MapSearch map={map} /></AreaErrorBoundary>
                    {layer.isFetching && <LinearProgress style={styles.progress} />}
                    {/* Parts above the map: even if they crash, the map stays */}
                    <AreaErrorBoundary variant="overlay"><MapLegend layers={legends} zoom={zoom} kind="table" /></AreaErrorBoundary>
                    <AreaErrorBoundary variant="overlay">
                    <OverlayControl
                        items={overlayItems}
                        onChange={onOverlayItemsChange}
                        overlays={overlay.resolved}
                        tables={overlay.tables}
                        savedLayers={overlay.savedLayers}
                        rasters={overlay.rasters}
                        exclude={detail.uid}
                        openMapLayers={openMapLayers}
                        onFit={f => FitMapTo(map, f, { padding: 40, maxZoom: 16 })}
                    />
                    </AreaErrorBoundary>
                    <AreaErrorBoundary variant="overlay"><MapLabelControl targets={refTargets} /></AreaErrorBoundary>
                    <Box style={styles.toolbar} ref={toolbarRef}>
                        {narrowToolbar ? (
                            <>
                                <Tooltip title={L.view_menu_hint}>
                                    <Button
                                        size="small"
                                        variant="contained"
                                        color="inherit"
                                        startIcon={<Icon.AppSettings fontSize="small" />}
                                        onClick={e => setViewMenuAnchor(e.currentTarget)}
                                        sx={{ bgcolor: "background.paper", color: "text.primary", py: 0.25, textTransform: "none", fontSize: "0.75rem", whiteSpace: "nowrap" }}
                                    >
                                        {L.view_menu}
                                    </Button>
                                </Tooltip>
                                <Popover
                                    open={!!viewMenuAnchor}
                                    anchorEl={viewMenuAnchor}
                                    onClose={() => setViewMenuAnchor(null)}
                                    anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
                                    slotProps={{ paper: { sx: { p: 1, display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 1 } } }}
                                >
                                    {viewControls}
                                </Popover>
                            </>
                        ) : viewControls}
                        {/* Left: display switches (which one, which column, all or narrowed). Right of the divider: actions */}
                        {!narrowToolbar && (queryEnabled || showTable) && (canEditTable || canEditQuery || canSaveTable || canSaveQuery) && (
                            <Divider orientation="vertical" flexItem sx={{ my: 0.5, borderColor: "text.disabled" }} />
                        )}
                        {(canEditTable || canEditQuery) && (
                            <Tooltip title={LE.edit_hint}>
                                <Button
                                    size="small"
                                    variant="contained"
                                    color={editLayer ? "primary" : "inherit"}
                                    startIcon={narrowToolbar ? undefined : <Icon.Style fontSize="small" />}
                                    aria-label={LE.edit}
                                    onClick={e => editLayer ? void startEdit(null) : openEdit(e)}
                                    sx={{
                                        ...(editLayer
                                            ? { py: 0.25, textTransform: "none", fontSize: "0.75rem", whiteSpace: "nowrap" }
                                            : { bgcolor: "background.paper", color: "text.primary", py: 0.25, textTransform: "none", fontSize: "0.75rem", whiteSpace: "nowrap" }),
                                        ...(narrowToolbar ? ICON_ONLY_BUTTON : {}),
                                    }}
                                >
                                    {narrowToolbar ? <Icon.Style fontSize="small" /> : LE.edit}
                                </Button>
                            </Tooltip>
                        )}
                        {(canSaveTable || canSaveQuery) && (
                            <Tooltip title={L.save_layer_hint}>
                                {/* The main action of this screen, so filled. While style editing, Save in the drawer is primary, so this is toned down */}
                                <Button
                                    size="small"
                                    variant="contained"
                                    color={editLayer ? "inherit" : "primary"}
                                    startIcon={narrowToolbar ? undefined : <Icon.SaveAsLayer fontSize="small" />}
                                    aria-label={L.save_layer}
                                    onClick={openSave}
                                    sx={{
                                        ...(editLayer
                                            ? { bgcolor: "background.paper", color: "text.primary", py: 0.25, textTransform: "none", fontSize: "0.75rem", whiteSpace: "nowrap" }
                                            : { py: 0.25, textTransform: "none", fontSize: "0.75rem", whiteSpace: "nowrap" }),
                                        ...(narrowToolbar ? ICON_ONLY_BUTTON : {}),
                                    }}
                                >
                                    {narrowToolbar ? <Icon.SaveAsLayer fontSize="small" /> : L.save_layer}
                                </Button>
                            </Tooltip>
                        )}
                    </Box>
                    {/* Feature selection and detail popup (movable and resizable inside the map) */}
                    {popup?.query && (
                        <AreaErrorBoundary variant="row">
                        <QueryFeaturePopup
                            key={`${popup.at.clientX},${popup.at.clientY}`}
                            items={popup.query.items}
                            listText={item => queryLabel.list.length ? refListText(c => item.values.find(([n]) => n === c)?.[1], queryLabel.list) : null}
                            selected={popup.query.selected}
                            at={popup.at}
                            size={popupSize}
                            onSizeChange={setPopupSize}
                            onSelect={i => {
                                setPopup(p => p?.query ? { ...p, query: { ...p.query, selected: i } } : p)
                                onQueryRowSelect?.(popup.query?.items[i]?.row ?? null)
                            }}
                            // x only closes (the selected row stays, same as the table popup)
                            onClose={() => setPopup(null)}
                        />
                        </AreaErrorBoundary>
                    )}
                    {popup && !popup.query && (
                        <AreaErrorBoundary variant="row">
                        <FeaturePopup
                            key={`${popup.at.clientX},${popup.at.clientY}`}
                            detail={detail}
                            keys={popup.keys}
                            listText={tableLabel.list.length ? k => refListText(c => popup.props?.[k]?.[c], tableLabel.list) : undefined}
                            listLoading={labelWaiting !== null && labelWaiting === labelKey}
                            selected={selected !== null && popup.keys.includes(selected) ? selected : null}
                            at={popup.at}
                            size={popupSize}
                            onSizeChange={setPopupSize}
                            onSelect={k => onSelectedChange?.(k)}
                            onFly={popup.boxes && Object.keys(popup.boxes).length ? k => {
                                // Fit and select that row (the popup stays open; the detail shows)
                                FitMapTo(map, popup.boxes?.[k], { padding: 60, maxZoom: 18, duration: FLY_DURATION_MS })
                                onSelectedChange?.(k)
                            } : null}
                            query={query}
                            onClose={() => setPopup(null)}
                            onJump={onJump}
                            onFocusKey={onFocusKey}
                            onHover={key => hover?.set(key)}
                            onShowHistory={onShowHistory && selected ? () => onShowHistory(selected) : undefined}
                        />
                        </AreaErrorBoundary>
                    )}
                </MapView>
            </Box>
            {/* Drawer for style editing: even if it crashes, the map and grid remain */}
            {editLayer && (
                <AreaErrorBoundary onClose={() => void startEdit(null)} resetKeys={[editLayer.uid]}>
                <StyleEditor
                    key={editLayer.uid}
                    layer={editLayer}
                    fallbackColor={editTarget === "query" ? colors.query : colors.table}
                    zoom={zoom}
                    onDraftChange={setStyleDraft}
                    onClose={() => void startEdit(null)}
                    onSaved={l => { if (editTarget === "query") { onQuerySaved?.(l) } }}
                />
                </AreaErrorBoundary>
            )}
            <Menu open={!!editMenu} anchorEl={editMenu} onClose={() => setEditMenu(null)}>
                {(["table", "query"] as SaveTarget[]).map(t => (
                    <MenuItem key={t} dense onClick={() => { setEditMenu(null); void startEdit(t) }}>{L.save_target[t]}</MenuItem>
                ))}
            </Menu>
            <Menu open={!!saveMenu} anchorEl={saveMenu} onClose={() => setSaveMenu(null)}>
                {(["table", "query"] as SaveTarget[]).map(t => (
                    <MenuItem key={t} dense onClick={() => { setSaveMenu(null); setSaveTarget(t) }}>{L.save_target[t]}</MenuItem>
                ))}
            </Menu>
            <LayerSaveDialog
                open={saveTarget === "table"}
                onClose={() => setSaveTarget(null)}
                source={tableSource}
                origin="table_map"
                defaultName={detail.table_name}
                style={tableStyle}
                filter={saveFilter}
                includeFilterDefault={savedTable ? !!saveFilter?.length : mode === "filter"}
                replaceStyleDefault={!savedTable && !!tableColors}
                defaultTarget={savedTable?.uid ?? null}
                onSaved={showSaved}
                openMap={openMap}
                refLabelShown={hasRefLabel(tableLabel)}
            />
            <LayerSaveDialog
                open={saveTarget === "query"}
                onClose={() => setSaveTarget(null)}
                source={querySource}
                origin="query_tab"
                defaultName={LS.default_query_name.replace("{n}", String((savedLayers.data?.length ?? 0) + 1))}
                style={shownSaved ? queryStyle(shownSaved, colors.query) : queryInitialStyle}
                replaceStyleDefault={!shownSaved && !!queryColors}
                defaultTarget={saved?.uid ?? null}
                onSaved={layer => onQuerySaved?.(layer)}
                openMap={openMap}
                refLabelShown={hasRefLabel(queryLabel)}
            >
                {queryResult && queryGeoms.length > 1 && (
                    <TextField select size="small" label={L.query_geom_column} value={queryGeomIndex ?? ""} onChange={e => onQueryGeomChange?.(Number(e.target.value))}>
                        {queryGeoms.map(i => <MenuItem key={i} value={i} dense>{`${queryResult.data.columns[i].name} (${queryResult.data.columns[i].type})`}</MenuItem>)}
                    </TextField>
                )}
            </LayerSaveDialog>
        </Box>
    )
}
