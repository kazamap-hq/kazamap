import UseApiManager from "@_manager/api"
import { AppDataContext } from "@_data/index"
import { FormatText, useMainLocale, useStyleEditorLocale, useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    Chip,
    CircularProgress,
    IconButton,
    LinearProgress,
    Tab,
    Tabs,
    Tooltip,
    Typography,
    alpha,
} from "@mui/material"
import { useQueryClient } from "@tanstack/react-query"
import { type ShouldBlockFn, useBlocker } from "@tanstack/react-router"
import _ from "ansuko"
import type { GridApi, GridQuery as GridConditions } from "@kazamap/grid"
import { ColumnFiltersOf, GeomEditBlocker, type RowsFilter, type TableDetail, type TableListItem, type TableRowGeom } from "kazamap-shared/types/tables"
import type * as maplibregl from "maplibre-gl"
import { type Dispatch, type SetStateAction, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { Group, type Layout, Panel, Separator, useDefaultLayout, useGroupRef } from "react-resizable-panels"
import { layoutStorage, readStorage, writeStorage } from "../pane_layout"
import { TableStatusChips } from "../panels"
import {
    EMPTY_CONDITIONS, EXTRA_FILTERS_COLUMN, type GridFilterKind, type GridJump, type GridQuery, createHoverChannel, gridFilterKind, toGridQuery,
} from "./grid_state"
import { useTableDetail } from "./column_label"
import { TableGrid } from "./grid"
import { DataExportDialog, type DataExportTarget } from "../data/export"
import { DataExportMapContext, MapBoundsToBoxes } from "../data/export/api"
import { type MapFocus, TableMap } from "./map"
import { TableInfo } from "./info"
import { QueryPanel } from "./query"
import type { OpenMapTarget } from "../layer/save"
import { type MapSource, type QueryResultState, geometryColumns, tableQuerySql, useQueryResultState, useQuerySettings } from "../query/state"
import { EMPTY_BUFFER, type EditBuffer, IsEditableTable, pendingCount } from "./edit_buffer"
import { GeomEditView } from "../geom_edit"
import { GeomEditPrivilegesOf, RowGeomLoadError, RowGeomPath, RowGeomQueryKey, retryRowGeom } from "../geom_edit/editor"
import { useEditSave } from "./edit_save"
import { getDialog } from "@_src/components/useDialog"
import { TABLE_GEOM_EDIT_KEY_MAX, TABLE_TABS, type TableTab } from "./tabs"
import { type HistoryOverlay, KzUidOfKey, TableHistory } from "./history"
import { AreaErrorBoundary } from "@_components/error_report"
import { useOverlayState } from "../overlay_state"

// Tabs (table/tabs.ts) are not unmounted when switched. The query tab is shown only to users who can use sql_access.
// The history tab is for the _live view of an append table and is shown only when versions can be read.

type Orientation = "horizontal" | "vertical"
const ORIENTATIONS: Orientation[] = ["horizontal", "vertical"]

const ORIENTATION_KEY = "kazamap:table_view:orientation"
// The split ratio is saved by useDefaultLayout under `react-resizable-panels:<id>:<orientation>`, remembered per orientation
// (when the ratio of a shortened map in the vertical layout was reused in the horizontal one, the left map became thin and the buttons above the map stacked vertically).
// defaultLayout of Group works only the first time, so when the orientation changes, groupRef.setLayout sets that orientation's ratio
// (Group is not recreated because that would unmount the map and the tabs)
const LAYOUT_ID = "kazamap:table_view"
const DEFAULT_LAYOUT: Layout = { map: 55, tabs: 45 }

const loadOrientation = (): Orientation => {
    const v = readStorage(ORIENTATION_KEY)
    return v && (ORIENTATIONS as string[]).includes(v) ? v as Orientation : "vertical"
}

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
        position: "relative",
    },
    // Shape editing screen. Laid over everything (the grid and map below are not unmounted; above the z-index of the map controls and toolbar)
    geomEdit: {
        position: "absolute",
        inset: 0,
        zIndex: 5,
    },
    header: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "0.5rem",
        padding: "0.25rem 0.5rem",
        minHeight: "44px",
    },
    title: {
        display: "flex",
        flexDirection: "row",
        alignItems: "baseline",
        gap: "0.25rem",
        minWidth: 0,
    },
    meta: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "1rem",
        marginInlineStart: "auto",
    },
    // Separate the stacking context (so the z-index of things like the grid's fixed headings does not exceed the shape editing screen laid on top)
    body: {
        flex: 1,
        minHeight: 0,
        position: "relative",
        zIndex: 0,
    },
    // While reselecting the selected row (after saving), cover the map and grid with gray; clicks are caught here too
    reselecting: {
        position: "absolute",
        inset: 0,
        zIndex: 10,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
    },
    reselectingNote: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        padding: "0.75rem 1rem",
        borderRadius: "8px",
    },
    panel: {
        height: "100%",
        minWidth: 0,
        minHeight: 0,
    },
    tabsRoot: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
    },
    tabBody: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
    },
    center: {
        flex: 1,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "0.75rem",
        textAlign: "center",
        padding: "1rem",
    },
} satisfies StyleSet

// Tabs with a reduced height, like the bottom panel of VS Code
const TAB_HEIGHT = 32

/**
 * Table view. The route is /table/:uid, opened inside the main layout.
 * tab, onTabChange: the bottom tab (?tab= in the URL; main/index.tsx replaces it when it changes).
 * historyKey: the entity (kz_uid, ?key= in the URL) open in the history tab (changed by the second argument of onTabChange).
 * geomEditKey, geomEditColumn: the row key and column open in the shape editing screen (?edit= and ?col= in the URL; changed by onGeomEditChange)
 */
export const TableView = ({ uid, tab: tabParam, historyKey, onTabChange, geomEditKey, geomEditColumn, onGeomEditChange, onClose, openMapLayers, openMap }: {
    uid: string
    tab: TableTab
    historyKey: string | null
    onTabChange: (tab: TableTab, historyKey?: string | null) => void
    geomEditKey: string | null
    geomEditColumn: string | null
    /** Opens (target) or closes (null) the shape editing screen. replace: when removing a row or column that cannot be opened from the URL (rewrite without going back in history) */
    onGeomEditChange: (target: { key: string, column: string } | null, replace?: boolean) => void
    onClose: () => void
    /** uids of the layers in the open map (Overlay on the map adds them together) */
    openMapLayers?: readonly string[]
    /** Puts a layer newly made by Save as layer into the open map */
    openMap?: OpenMapTarget
}) => {
    const { data: LD } = useMainLocale()
    const L = useTableLocale()
    const LE = useStyleEditorLocale()
    const { GetFirst } = UseApiManager()
    // Until the detail is fetched, the header shows the row of the list (['tables']) if it has one. It does not when opened by a direct URL, so wait for the detail
    const queryClient = useQueryClient()
    const [listed] = useState(() => queryClient.getQueryData<TableListItem[]>(["tables"])?.find(t => t.uid === uid))

    const [orientation, setOrientation] = useState<Orientation>(loadOrientation)
    // Overlay of the map (remembered in localStorage and applied to other tables too). If forgotten it would show unrelated things, so the heading shows the count
    const [overlayItems, setOverlayItems] = useOverlayState()
    const overlayShown = overlayItems.filter(o => o.visible).length
    const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: `${LAYOUT_ID}:${orientation}`, storage: layoutStorage })
    const groupRef = useGroupRef()
    // When the orientation changes, use the ratio remembered for it (the default if none). The first display is handled by defaultLayout, so it is skipped
    const shownOrientation = useRef(orientation)
    useEffect(() => {
        if (shownOrientation.current === orientation) { return }
        shownOrientation.current = orientation
        groupRef.current?.setLayout(defaultLayout ?? DEFAULT_LAYOUT)
    }, [orientation, defaultLayout, groupRef])

    // Sort and filter conditions of the grid (used for the map's filter mode and the rank of a jump from the map). The grid owns them and notifies on every change.
    // To change them from outside, use setQuery (focusKey) of gridApi
    const gridApi = useRef<GridApi>(null)
    const [conditions, setConditions] = useState<GridConditions>(EMPTY_CONDITIONS)
    const [jump, setJump] = useState<GridJump | null>(null)
    // Selected row. Decided by a click on a grid row, a map popup or a jump, and shared by the grid and the map.
    // It is held by key (the shape of TABLE_LAYER_KEY_PROPERTY), so sorting and filtering do not deselect it. Changing the table recreates the whole TableView
    const [selected, setSelected] = useState<string | null>(null)
    // Pending buffer of direct editing. Held here because unsaved changes are checked when leaving
    const [edits, setEdits] = useState<EditBuffer>(EMPTY_BUFFER)
    const pending = pendingCount(edits)
    // Saving is shared by the grid and the map toolbar
    const saver = useEditSave({ uid, edits, onEditsChange: setEdits, selected, onSelectedChange: setSelected })
    // While saving (including waiting for the response that reselects a row whose key column was rewritten), the grid and map do not let rows be selected
    // (so a row selected meanwhile is not overwritten by the reselect that arrives later)
    const selectRow = useCallback<Dispatch<SetStateAction<string | null>>>(v => {
        if (!saver.saving) { setSelected(v) }
    }, [saver.saving])

    // ---- Query tab ----
    // Whether it can be used (sql_access) and whether the connection role is a superuser. Whether to show the tab is decided by this too
    const querySettings = useQuerySettings()
    const queryEnabled = querySettings.data?.enabled === true
    // Whether to show the history tab. Not shown until the detail is read (the useQuery below; same cache)
    const historyEnabled = queryClient.getQueryData<TableDetail | null>(["table", uid])?.append_history?.select === true
    const tabs = TABLE_TABS.filter(k => (k !== "query" || queryEnabled) && (k !== "history" || historyEnabled))
    // For those who cannot use the query or history tab, ?tab= becomes the data tab (also until it is known whether they can)
    const tab = tabs.includes(tabParam) ? tabParam : "data"
    // Once it is known they cannot, also fix ?tab= (and ?key=) in the URL (wait until it is known; do not touch it if it could not be read)
    const tabsKnown = querySettings.data !== undefined && queryClient.getQueryData(["table", uid]) !== undefined
    // Ask for the same ?tab= rewrite only once: if the parent is redrawn before the navigation shows in the URL, onTabChange becomes new and the effect runs again,
    // and stacking navigations makes the router loop without finishing loading (the screen froze when someone with no role in strict mode opened ?tab=history directly)
    const tabFixed = useRef<TableTab | null>(null)
    useEffect(() => {
        if (!tabsKnown || tabParam === tab) {
            tabFixed.current = null
            return
        }
        if (tabFixed.current === tabParam) { return }
        tabFixed.current = tabParam
        onTabChange(tab)
    }, [tabsKnown, tabParam, tab, onTabChange])
    // Remember the entity open in the history tab even after moving to another tab (?key= in the URL only while on the history tab)
    const [lastHistoryKey, setLastHistoryKey] = useState(historyKey)
    // State update during render (comparing with the previous value; React's recommended pattern that avoids an effect)
    if (historyKey && historyKey !== lastHistoryKey) { setLastHistoryKey(historyKey) }
    const setTab = (k: TableTab) => { if (k !== tab) { onTabChange(k, k === "history" ? lastHistoryKey : null) } }
    // Shape of the version chosen in the history tab (overlaid on the map). Passed to the map only while on the history tab
    const [historyOverlay, setHistoryOverlay] = useState<HistoryOverlay | null>(null)
    const setHistoryKey = (kzUid: string | null) => {
        setLastHistoryKey(kzUid)
        setHistoryOverlay(null)
        onTabChange("history", kzUid)
    }
    /** Opens the history of that row (entity) from a grid or map row. The key is the single column kz_uid */
    const showHistory = (key: string) => {
        const kzUid = KzUidOfKey(key)
        if (kzUid) { setHistoryKey(kzUid) }
    }
    // Last state (localStorage per table). The result is used by the grid and the map, so it is held here
    const {
        stored, result: queryResult, setResult: setQueryResult, geom: queryGeom, setGeom: setQueryGeom, row: queryRow, setRow: setQueryRow, hover: queryHover, cell: queryCell, hoverRow: queryHoverRow,
    } = useQueryResultState(uid)
    // What the map shows (table / query result / overlay)
    const [mapSource, setMapSource] = useState<MapSource>("table")
    const changeQueryResult = (r: QueryResultState) => {
        const isNewRun = r.runId !== queryResult?.runId
        setQueryResult(r)
        // If lazy loading only fetched more, the selected row and the map display stay (row positions do not change)
        if (!isNewRun && r.ran.sort === queryResult?.ran.sort) { return }
        setQueryRow(null)
        // When a result with geometry arrives, switch the map to the query result (when only the table was shown)
        if (isNewRun && mapSource === "table" && geometryColumns(r.data.columns).length > 0) { setMapSource("query") }
    }
    // Whether the map's style editing has unsaved changes
    const [styleDirty, setStyleDirty] = useState(false)
    // Leaving this table (closing, going back, another URL) unmounts it and loses the pending buffer and the map's style draft, so confirm before navigating.
    // The bottom tab (replace of ?tab=) is the same table, so it does not ask. Closing the tab or reloading is handled by beforeunload.
    // Whether the shape editing screen has changes not applied. It does not ask while closing with Apply or Cancel (geomEditClosing)
    const [geomEditDirty, setGeomEditDirty] = useState(false)
    const geomEditClosing = useRef(false)
    const shouldBlock = useCallback<ShouldBlockFn>(async ({ next }) => {
        const sameTable = next.routeId === "/table/$uid" && next.params.uid === uid
        // A navigation that closes the shape editing screen (the browser's Back, another URL): the shapes changed on that screen would be lost, so confirm first
        if (geomEditDirty && !geomEditClosing.current) {
            const search = next.search as { edit?: string, col?: string }
            const stays = sameTable && search.edit === geomEditKey && search.col === geomEditColumn
            if (!stays && !await getDialog().confirm(L.map.edit.view.discard_confirm)) { return true }
        }
        if (sameTable) { return false }
        if (pending > 0 && !await getDialog().confirm(L.grid.edit.unsaved_confirm.replace("{n}", String(pending)))) { return true }
        return styleDirty && !await getDialog().confirm(LE.discard_confirm)
    }, [uid, pending, styleDirty, geomEditDirty, geomEditKey, geomEditColumn, L.grid.edit.unsaved_confirm, L.map.edit.view.discard_confirm, LE.discard_confirm])
    useBlocker({ shouldBlockFn: shouldBlock, disabled: pending === 0 && !styleDirty && !geomEditDirty })
    // Highlight on the map the row hovered in the grid or a popup list (not state; see grid_state.ts)
    const [hover] = useState(createHoverChannel)
    // When sort or filter changes, drop the jump (the row number's meaning changes; the selected row is held by key, so it stays)
    const changeConditions = useCallback((next: GridConditions) => {
        setConditions(next)
        setJump(null)
    }, [])

    // From the map to the grid: switch to the data tab and go to row rank
    const jumpTo = (index: number) => {
        setTab("data")
        setJump({ index })
    }
    // View on map of a geometry cell in the grid: selects the row and moves the map to its geometry.
    // If the map shows only the query result, the table is shown too
    const [mapFocus, setMapFocus] = useState<MapFocus | null>(null)
    const showOnMap = (key: string, column: string) => {
        if (saver.saving) { return }
        setSelected(key)
        if (mapSource === "query") { setMapSource("both") }
        setMapFocus(f => ({ key, column, seq: (f?.seq ?? 0) + 1 }))
    }

    // The detail is cached with react-query (reused when going back to the list and reopening, and StrictMode does not fetch twice).
    // A 404 gives null (not found) instead of throwing. The grid's refresh button invalidates ['table', uid]
    const query = useTableDetail(uid)

    const toggleOrientation = () => {
        const next = orientation === "horizontal" ? "vertical" : "horizontal"
        setOrientation(next)
        writeStorage(ORIENTATION_KEY, next)
    }

    // Until the detail is fetched, show the row of the list
    const detail = query.data ?? undefined

    // If the rank could not be counted (timeout), narrow to that row only. The key columns are decided the same way as on the server
    // (key_columns for a VIEW, primary_columns otherwise; a ctid table cannot be filtered by column, so it is not expected to come here)
    const focusKey = (key: string) => {
        const values = _.parseJSON(key)
        const keyColumns = detail?.table_type === "view"
            ? (detail.properties?.key_columns as string[] | undefined)
            : detail?.primary_columns ?? undefined
        if (!Array.isArray(values) || !keyColumns || keyColumns.length !== values.length) { return }
        const filters: RowsFilter[] = keyColumns.map((column, i) => ({ column, op: "eq", value: String(values[i]) }))
        gridApi.current?.setQuery({ sorting: [], filters: [{ id: EXTRA_FILTERS_COLUMN, value: filters }] })
        jumpTo(0)
    }
    // Column -> kind of input in the filter row under the heading (needed to turn the grid's conditions into the API's shape; same as the grid's column definitions)
    // Choose / search for a text column is properties.column_filters (switched with a right click on the heading)
    const filterKinds = useMemo(() => {
        const geoms = new Set((detail?.geom_columns ?? []).map(g => g.name))
        const settings = ColumnFiltersOf(detail?.properties)
        return new Map((detail?.columns ?? []).flatMap((c): [string, GridFilterKind][] => {
            const kind = gridFilterKind(c.type, geoms.has(c.name), settings[c.name])
            return kind ? [[c.name, kind]] : []
        }))
    }, [detail?.columns, detail?.geom_columns, detail?.properties])
    const gridQuery = useMemo<GridQuery>(() => toGridQuery(conditions, filterKinds), [conditions, filterKinds])
    const info: TableListItem | undefined = detail ?? listed

    // ---- Shape editing screen (geom_edit/index.tsx) ----
    // Whether the row and column in the URL can be opened (same conditions as the button of a geometry cell in the grid: an editable column; an existing row needs the UPDATE privilege and no deletion mark;
    // an added row (new-<n>) must be in the pending buffer and the INSERT privilege is needed). The id of an added row exists only on the client,
    // so it is not opened if it is not in the buffer, for example after a reload. Not decided until the detail is read
    const geomEditTarget = useMemo(() => {
        if (!detail || !geomEditKey || !geomEditColumn) { return null }
        const column = (detail.geom_columns ?? []).find(g => g.name === geomEditColumn)
        if (!column || GeomEditBlocker(column) !== null) { return null }
        const privileges = GeomEditPrivilegesOf(detail, column.name)
        const insert = edits.inserts.some(i => i.id === geomEditKey)
        const ok = insert ? privileges.insert : privileges.update && !geomEditKey.startsWith("new-") && !edits.deletes.includes(geomEditKey)
        return ok ? { key: geomEditKey, column, insert } : null
    }, [detail, geomEditKey, geomEditColumn, edits.deletes, edits.inserts])
    // A row or column that cannot be opened is removed from the URL (replace)
    const staleGeomEdit = !!detail && !!geomEditKey && !geomEditTarget
    useEffect(() => {
        if (staleGeomEdit) { onGeomEditChange(null, true) }
        // onGeomEditChange is recreated on every render
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [staleGeomEdit])
    // After closing, reset the closing marker ("changes not applied" is reset when the editing screen unmounts)
    const geomEditOpen = !!geomEditTarget
    useEffect(() => {
        if (!geomEditOpen) { geomEditClosing.current = false }
    }, [geomEditOpen])
    // The main map (when opening a row without geometry, the editing screen's map starts at the current extent)
    const mainMap = useRef<maplibregl.Map | null>(null)
    const mainCamera = useCallback(() => {
        const m = mainMap.current
        return m ? { center: m.getCenter(), zoom: m.getZoom() } : null
    }, [])
    /**
     * Opens from a geometry cell of the grid. If it cannot be opened, it tells the reason instead: a column that cannot be edited (Z / M and so on), no privilege,
     * a row key that is too long, a geometry that cannot be fetched (the vertex limit, 413 and so on). Nothing is shown for a table that cannot be written (same as double click on other cells).
     * It does not open while saving (so the pending buffer below does not change while it is open; the editing screen edits a copy of the buffer)
     */
    const geomEditOpening = useRef(false)
    const openGeomEdit = async (key: string, columnName: string) => {
        const column = (detail?.geom_columns ?? []).find(g => g.name === columnName)
        if (!detail || !column || saver.saving || geomEditOpening.current) { return }
        const LG = L.map.edit
        const insert = edits.inserts.some(i => i.id === key)
        const privileges = GeomEditPrivilegesOf(detail, columnName)
        const reason = GeomEditBlocker(column) !== null ? LG.load_errors.not_editable_geom
            : !(insert ? privileges.insert : privileges.update) ? LG.refused[insert ? "no_insert" : "no_update"]
                : key.length > TABLE_GEOM_EDIT_KEY_MAX ? LG.view.key_too_long : null
        if (reason) {
            if (IsEditableTable(detail)) { void getDialog().alert(reason, { severity: "error" }) }
            return
        }
        if (!insert) {
            // Fetch the geometry first (same key as the editing screen, so it is not refetched after opening)
            geomEditOpening.current = true
            try {
                await queryClient.fetchQuery({
                    queryKey: RowGeomQueryKey(uid, key, columnName),
                    queryFn: () => GetFirst<TableRowGeom>(RowGeomPath(uid, key, columnName)).then(r => r ?? null),
                    staleTime: Infinity,
                    retry: retryRowGeom,
                })
            } catch (e) {
                void getDialog().alert(LG.load_errors[RowGeomLoadError(e)], { severity: "error" })
                return
            } finally {
                geomEditOpening.current = false
            }
        }
        onGeomEditChange({ key, column: columnName })
    }
    // ---- Data export (the current filter, sort and visible columns; it can also be switched to all rows and all columns) ----
    const { state: appState } = useContext(AppDataContext)
    const [exportTarget, setExportTarget] = useState<DataExportTarget | null>(null)
    // The map's current extent is this screen's map (for both the data tab and the query tab; if there is no map, the main screen's right map)
    const outerBounds = useContext(DataExportMapContext)
    const exportBounds = useCallback(() => {
        const b = mainMap.current?.getBounds()
        return b ? MapBoundsToBoxes([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]) : outerBounds?.() ?? null
    }, [outerBounds])
    const openExport = (columns: string[]) => {
        if (!detail) { return }
        const readable = detail.column_privileges ? new Set(detail.column_privileges.filter(c => c.select).map(c => c.name)) : null
        setExportTarget({
            source: {
                kind: "table", table_uid: detail.uid, filter: gridQuery.filters, sort: gridQuery.sort, ...(gridQuery.dir ? { dir: gridQuery.dir } : {}),
                ...(columns.length ? { columns } : {}),
            },
            allSource: { kind: "table", table_uid: detail.uid },
            name: detail.display_name || `${detail.table_schema}.${detail.table_name}`,
            tableUid: detail.uid,
            geometryColumns: (detail.geom_columns ?? []).map(g => g.name).filter(name => !readable || readable.has(name)),
        })
    }

    const closeGeomEdit = () => {
        geomEditClosing.current = true
        onGeomEditChange(null)
    }
    const applyGeomEdit = (next: EditBuffer) => {
        setEdits(next)
        saver.setSaved(null)
        closeGeomEdit()
    }

    return (
        <DataExportMapContext value={exportBounds}>
        <Box style={styles.root} sx={{ bgcolor: "background.default" }} data-tour="table">
            {/* Header */}
            <Box style={styles.header} sx={{ borderBottom: 1, borderColor: "divider", bgcolor: "background.paper" }} inert={geomEditOpen}>
                <Tooltip title={L.back}>
                    <IconButton size="small" onClick={onClose}>
                        <Icon.Back fontSize="small" />
                    </IconButton>
                </Tooltip>
                {info && (
                    <>
                        <Box style={styles.title}>
                            <Typography variant="body2" sx={{ color: "text.secondary" }}>{`${info.table_schema}.`}</Typography>
                            <Typography variant="subtitle1" noWrap sx={{ fontWeight: 600 }}>{info.table_name}</Typography>
                        </Box>
                        <Chip size="small" variant="outlined" label={LD.table_types[info.table_type] ?? info.table_type} />
                        {info.is_hidden && (
                            <Tooltip title={LD.hidden}>
                                <Icon.Hidden fontSize="small" sx={{ color: "text.disabled" }} />
                            </Tooltip>
                        )}
                        {overlayShown > 0 && (
                            <Tooltip title={L.overlay_count_hint} slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}>
                                <Chip size="small" variant="outlined" color="primary" icon={<Icon.OverlayData />} label={FormatText(L.overlay_count, { n: overlayShown })} />
                            </Tooltip>
                        )}
                        <TableStatusChips status={info.status} />
                        {info.tags?.map(tag => <Chip key={tag} size="small" label={tag} />)}
                    </>
                )}

                <Box style={styles.meta} sx={{ color: "text.secondary" }}>
                    {detail && (
                        <>
                            <Typography variant="caption">
                                {`${L.estimated_rows}: ${detail.reltuples === null ? "-" : detail.reltuples.toLocaleString()}`}
                            </Typography>
                            {detail.effective_role && <Typography variant="caption">{`${L.effective_role}: ${detail.effective_role}`}</Typography>}
                        </>
                    )}
                    <Tooltip title={orientation === "horizontal" ? L.layout.vertical : L.layout.horizontal}>
                        <IconButton size="small" onClick={toggleOrientation}>
                            {orientation === "horizontal" ? <Icon.LayoutStacked fontSize="small" /> : <Icon.LayoutSideBySide fontSize="small" />}
                        </IconButton>
                    </Tooltip>
                </Box>
            </Box>

            {query.isFetching && <LinearProgress />}
            {/* Do not leave it failed (rereading in the history tab and others does not refetch the detail, so allow refetching from here) */}
            {query.isError && (
                <Alert
                    severity="error"
                    sx={{ m: 2, py: 0 }}
                    action={<Button color="inherit" size="small" disabled={query.isFetching} onClick={() => query.refetch()}>{L.errors.reload}</Button>}
                >
                    {L.errors.load_failed}
                </Alert>
            )}
            {query.data === null && (
                <Box style={styles.center} sx={{ color: "text.disabled" }}>
                    <Icon.Table sx={{ fontSize: 44 }} />
                    <Typography variant="body1">{L.not_found}</Typography>
                    <Typography variant="body2" sx={{ color: "text.secondary", maxWidth: 420 }}>{L.not_found_hint}</Typography>
                </Box>
            )}
            {/* The original table is not in pg_class (it was removed after the scan) */}
            {detail && detail.privileges === null && (
                <Alert severity="warning" sx={{ borderRadius: 0, py: 0 }}>{L.gone}</Alert>
            )}

            {detail && (
                <Box style={styles.body} inert={geomEditOpen}>
                    <Group orientation={orientation} groupRef={groupRef} defaultLayout={defaultLayout ?? DEFAULT_LAYOUT} onLayoutChanged={onLayoutChanged}>
                        <Panel id="map" defaultSize="55%" minSize="15%" style={styles.panel}>
                            <AreaErrorBoundary>
                            <TableMap
                                detail={detail}
                                query={gridQuery}
                                onJump={jumpTo}
                                onFocusKey={focusKey}
                                selected={selected}
                                onSelectedChange={selectRow}
                                hover={hover}
                                queryEnabled={queryEnabled}
                                source={queryEnabled ? mapSource : "table"}
                                onSourceChange={setMapSource}
                                queryResult={queryResult}
                                queryGeom={queryGeom}
                                onQueryGeomChange={setQueryGeom}
                                queryRow={queryRow}
                                onQueryRowSelect={setQueryRow}
                                queryHover={queryHover}
                                queryCellHover={queryCell}
                                onQuerySaved={layer => setQueryResult(r => r && { ...r, saved: layer })}
                                onStyleDirtyChange={setStyleDirty}
                                edits={edits}
                                saver={saver}
                                focus={mapFocus}
                                onMapChange={m => { mainMap.current = m }}
                                historyOverlay={tab === "history" ? historyOverlay : null}
                                onShowHistory={historyEnabled ? showHistory : undefined}
                                openMapLayers={openMapLayers}
                                openMap={openMap}
                                overlayItems={overlayItems}
                                onOverlayItemsChange={setOverlayItems}
                            />
                            </AreaErrorBoundary>
                        </Panel>
                        <Box
                            component={Separator}
                            sx={{
                                flexShrink: 0,
                                ...(orientation === "horizontal" ? { width: "4px" } : { height: "4px" }),
                                bgcolor: "divider",
                                transition: "background-color .15s",
                                "&[data-separator=hover], &[data-separator=active], &[data-separator=focus]": { bgcolor: "primary.main" },
                            }}
                        />
                        <Panel id="tabs" defaultSize="45%" minSize={`${TAB_HEIGHT * 2}px`} style={styles.panel}>
                            <Box style={styles.tabsRoot} sx={{ bgcolor: "background.paper" }}>
                                <Tabs
                                    value={tab}
                                    onChange={(_e, v: TableTab) => setTab(v)}
                                    sx={{
                                        minHeight: TAB_HEIGHT,
                                        borderBottom: 1,
                                        borderColor: "divider",
                                        "& .MuiTab-root": { minHeight: TAB_HEIGHT, py: 0, px: 1.5, minWidth: 0, textTransform: "none", fontSize: "0.8125rem" },
                                    }}
                                >
                                    {tabs.map(k => <Tab key={k} value={k} label={k === "data" && pending > 0 ? `${L.tabs[k]} •` : L.tabs[k]} id={`table-tab-${k}`} aria-controls={`table-tabpanel-${k}`} />)}
                                </Tabs>
                                {/* Only hidden, not unmounted (keeps the grid's scroll position and the query input) */}
                                {tabs.map(k => (
                                    <Box
                                        key={k}
                                        role="tabpanel"
                                        id={`table-tabpanel-${k}`}
                                        aria-labelledby={`table-tab-${k}`}
                                        style={styles.tabBody}
                                        sx={{ display: tab === k ? "block" : "none" }}
                                    >
                                        {/* Even if a tab's contents crash, the map, other tabs and pending edits (edits live here) remain */}
                                        <AreaErrorBoundary>
                                        {k === "data" && (
                                            <TableGrid
                                                detail={detail}
                                                apiRef={gridApi}
                                                conditions={conditions}
                                                onConditionsChange={changeConditions}
                                                filterKinds={filterKinds}
                                                jump={jump}
                                                selected={selected}
                                                onSelectedChange={selectRow}
                                                hover={hover}
                                                edits={edits}
                                                onEditsChange={setEdits}
                                                saver={saver}
                                                onShowOnMap={showOnMap}
                                                onEditGeom={(key, column) => void openGeomEdit(key, column)}
                                                onShowHistory={historyEnabled ? showHistory : undefined}
                                                onExport={appState.user?.canDataExport ? openExport : undefined}
                                            />
                                        )}
                                        {k === "history" && (
                                            <TableHistory
                                                detail={detail}
                                                active={tab === "history"}
                                                entity={historyKey}
                                                onEntityChange={setHistoryKey}
                                                // The privilege needed to revert is the same as editing (INSERT on the base and REFRESH of _live)
                                                canRevert={IsEditableTable(detail) && detail.append_edit?.insert === true}
                                                pending={pending}
                                                onOverlayChange={setHistoryOverlay}
                                                onReverted={() => {
                                                    // Pending edits were said to be discarded in the confirmation dialog (refetching makes the pending old values stale)
                                                    setEdits(EMPTY_BUFFER)
                                                    saver.setSaveError(null)
                                                    // Same refetch as after saving an edit: the grid rows, the detail (versions and the list of changes are also under ['table', uid]) and the map tiles
                                                    void queryClient.resetQueries({ queryKey: ["rows", uid] })
                                                    void queryClient.invalidateQueries({ queryKey: ["table", uid] })
                                                    void saver.refreshLayers()
                                                }}
                                            />
                                        )}
                                        {k === "query" && querySettings.data && (
                                            <QueryPanel
                                                scope={{
                                                    key: detail.uid,
                                                    initialSql: stored?.sql ?? tableQuerySql(detail.table_schema, detail.table_name),
                                                    tableUid: detail.uid,
                                                    origin: "query_tab",
                                                }}
                                                settings={querySettings.data}
                                                active={tab === "query"}
                                                initialLimit={stored?.limit ?? querySettings.data.limit.default}
                                                initialLazy={stored?.lazy ?? false}
                                                initialSearchPath={stored?.searchPath ?? null}
                                                pendingRerun={stored?.ran && !stored.data ? stored.ran : null}
                                                openMap={openMap}
                                                result={queryResult}
                                                onResult={changeQueryResult}
                                                geom={queryGeom}
                                                onGeomChange={setQueryGeom}
                                                selectedRow={queryRow}
                                                onSelectRow={setQueryRow}
                                                onHoverRow={queryHoverRow}
                                                resetTo={{ sql: tableQuerySql(detail.table_schema, detail.table_name), searchPath: null, hint: L.query.reset_hint_table }}
                                            />
                                        )}
                                        {k === "info" && <TableInfo detail={detail} active={tab === "info"} />}
                                        </AreaErrorBoundary>
                                    </Box>
                                ))}
                            </Box>
                        </Panel>
                    </Group>
                    {saver.reselecting && (
                        <Box style={styles.reselecting} sx={{ bgcolor: t => alpha(t.palette.grey[500], 0.35), backdropFilter: "grayscale(1)" }} role="status" aria-live="polite">
                            <LinearProgress sx={{ position: "absolute", top: 0, left: 0, right: 0 }} />
                            <Box style={styles.reselectingNote} sx={{ bgcolor: "background.paper", boxShadow: 3 }}>
                                <CircularProgress size={20} />
                                <Typography variant="body2">{L.grid.edit.reselecting}</Typography>
                            </Box>
                        </Box>
                    )}
                </Box>
            )}
            {detail && geomEditTarget && (
                <Box style={styles.geomEdit}>
                    <AreaErrorBoundary onClose={closeGeomEdit}>
                    <GeomEditView
                        // Recreate per row and column (one row per screen; when the browser's Back / Forward switches to another row)
                        key={`${geomEditTarget.column.name}\n${geomEditTarget.key}`}
                        detail={detail}
                        column={geomEditTarget.column}
                        rowKey={geomEditTarget.key}
                        insert={geomEditTarget.insert}
                        initialCamera={mainCamera}
                        onDirtyChange={setGeomEditDirty}
                        edits={edits}
                        settling={saver.settling}
                        onApply={applyGeomEdit}
                        onCancel={closeGeomEdit}
                    />
                    </AreaErrorBoundary>
                </Box>
            )}
            {exportTarget && <AreaErrorBoundary onClose={() => setExportTarget(null)}><DataExportDialog target={exportTarget} onClose={() => setExportTarget(null)} /></AreaErrorBoundary>}
        </Box>
        </DataExportMapContext>
    )
}
