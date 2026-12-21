import UseApiManager from "@_manager/api"
import { getDialog } from "@_src/components/useDialog"
import { useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, IconButton, Stack, Tooltip, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import type { AxiosError } from "axios"
import type { TableDetail, TableGeomColumn, TableLayer } from "kazamap-shared/types/tables"
import type * as maplibregl from "maplibre-gl"
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useMemo, useRef, useState } from "react"
import type { EditBuffer } from "../table/edit_buffer"
import { GeomEditDrawer } from "./toolbar"
import { GeometryBounds, useGeomEditKeys, useGeomEditor } from "./editor"
import {
    FitMapTo, LayerAttribution, type UserLayer, type UserLayerSpec, fromZoom, geomKind, initialStyle, isHighlightLayer, kazamapTileUrl, overviewUserLayers, toUserLayerSpecs,
    useMapColors, userLayerId,
} from "../map/utils"
import { MapView } from "../map"
import { OverlayControl } from "../overlay"
import { GEOM_EDIT_OVERLAY_STORAGE_KEY, overlayLayerId, useOverlayLayers, useOverlayState } from "../overlay_state"

// Shape editing screen. Opened from a geometry cell of the grid and laid over the whole TableView.
// - One row per screen: only the open row's geometry is edited (useGeomEditor); the row cannot be changed.
// - Edits a copy of the pending buffer (TableView's EditBuffer): Apply writes the copy back to the buffer, Cancel discards it.
//   Nothing is saved here (saving is only the grid's Save button).
// - Surrounding shapes: the layer of the edited column of the same table is shown with the default style (the open row and rows with unsaved
//   shapes are hidden from the tiles; the layer is also a snap source). Other columns, other tables, saved layers and rasters are chosen in
//   the surrounding-items panel (it reuses the overlay mechanism of overlay.tsx and overlay_state.ts, but remembers its choices separately
//   from the main Overlay). Each item can toggle display and snapping separately. Snapping approximates the shapes of the tiles shown on the map.

/** userLayer id of the table layer (only inside this screen's map) */
const LAYER_ID = "table"
const DRAW_MODES = ["point", "line", "polygon", "rectangle"]
/** Maximum zoom when moving to the geometry on open (closer than View on map in the main map's 18, so vertices of small buildings can be grabbed) */
const FIT_MAX_ZOOM = 20

/** Whether to show the edited column of the same table, and whether to snap to it (remembered per user; both on at first) */
interface SelfSurrounding { visible: boolean, snap: boolean }
const SELF_STORAGE_KEY = "kazamap:geom_edit:self"
const readSelf = (): SelfSurrounding => {
    try {
        const v = JSON.parse(localStorage.getItem(SELF_STORAGE_KEY) ?? "null") as Partial<SelfSurrounding> | null
        return { visible: v?.visible !== false, snap: v?.snap !== false }
    } catch {
        return { visible: true, snap: true }
    }
}
const useSelfSurrounding = () => {
    const [self, setSelf] = useState(readSelf)
    useEffect(() => {
        try {
            localStorage.setItem(SELF_STORAGE_KEY, JSON.stringify(self))
        } catch (e) {
            console.warn("GEOM_EDIT_SELF_STORAGE", e)
        }
    }, [self])
    return [self, setSelf] as const
}

/** 4xx will fail the same way, so do not retry */
const shouldRetry = (count: number, e: unknown) => {
    const status = (e as AxiosError)?.response?.status
    return count < 1 && !(status && status >= 400 && status < 500)
}

const keyLabel = (key: string) => {
    const parsed = _.parseJSON(key)
    return Array.isArray(parsed) ? parsed.join(", ") : key
}

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
    },
    header: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.5rem",
        minHeight: "44px",
    },
    title: {
        display: "flex",
        flexDirection: "row",
        alignItems: "baseline",
        gap: "0.5rem",
        minWidth: 0,
        flex: 1,
    },
    map: {
        flex: 1,
        minHeight: 0,
/** Full-screen shape editing of one row's geometry; edits a copy of the pending buffer and hands it back with onApply. */
        position: "relative",
    },
} satisfies StyleSet

export const GeomEditView = ({ detail, column, rowKey, insert, edits, settling, initialCamera, onDirtyChange, onApply, onCancel }: {
    detail: TableDetail
    /** Geometry column to edit (an editable one; TableView checks and passes it) */
    column: TableGeomColumn
    /** Key of the row to edit (for an added row, the pending buffer id: new-<n>) */
    rowKey: string
    /** Whether it is an added row (its geometry is not fetched; the buffer's value is used; the heading says New row) */
    insert: boolean
    /** Pending buffer at open time (copied for editing; the buffer below does not change while this is open) */
    edits: EditBuffer
    /** Saved changes, until the tiles are refetched (EditSaver.settling) */
    settling: EditBuffer | null
    /** Map extent used when the row has no geometry (the main map's current extent; the map's initial view if unavailable) */
    initialCamera: () => { center: maplibregl.LngLatLike, zoom: number } | null
    /** Whether there are changes not applied yet (checked before a closing navigation; TableView's useBlocker) */
    onDirtyChange: (dirty: boolean) => void
    /** Apply: writes the edited copy back to the pending buffer and closes */
    onApply: (edits: EditBuffer) => void
    /** Cancel: discards the copy and closes */
    onCancel: () => void
}) => {
    const { map: { edit: LE } } = useTableLocale()
    const L = LE.view
    const { PostFirst } = UseApiManager()
    const colors = useMapColors()
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    // Copies of the pending buffer (the one at open time and the one being edited)
    const [initial] = useState(edits)
    const [draft, setDraft] = useState(edits)
    const dirty = !_.isEqual(draft, initial)
    const onDirtyChangeRef = useRef(onDirtyChange)
    useEffect(() => { onDirtyChangeRef.current = onDirtyChange }, [onDirtyChange])
    useEffect(() => {
        onDirtyChangeRef.current(dirty)
        return () => onDirtyChangeRef.current(false)
    }, [dirty])

    // ---- Surrounding shapes: the layer of the edited column of the same table (no filter; the keys are the same as the main map's, so registrations are reused) ----
    const layer = useQuery({
        queryKey: ["table_layer", detail.uid, column.name, null, null],
        queryFn: () => PostFirst<TableLayer>(`tables/${encodeURIComponent(detail.uid)}/layer`, { geom_column: column.name }).then(r => {
            if (!r) { throw new Error("empty layer response") }
            return r
        }),
        staleTime: Infinity,
        retry: shouldRetry,
    })
    const current = layer.data
    // The default style, not the saved one (shapes and vertices must be easy to see). No highlight layer (no row is selected)
    const specs = useMemo(() => current
        ? toUserLayerSpecs(initialStyle(geomKind(current.geom_type ?? column.geom_type), colors.table), current.source_layer) : null,
    [current, column.geom_type, colors.table])
    // If there is a low-zoom layer, show it when zoomed out, as the main map does (tiles of the surrounding shapes appear after zooming in; editing is not blocked)
    const overview = useMemo(() => current ? overviewUserLayers(LAYER_ID, current.overview, colors.table) : null, [current, colors.table])
    // ---- Surrounding items: the edited column of the same table (self) and the ones the user added (surroundItems) ----
    const [self, setSelf] = useSelfSurrounding()
    const [surroundItems, setSurroundItems] = useOverlayState(GEOM_EDIT_OVERLAY_STORAGE_KEY)
    // Only the edited column uses the main layer above. Other columns of the same table can be added
    const surround = useOverlayLayers(surroundItems, detail.uid, column.name)
    // Snap sources: items that are shown and have snapping on (approximate, as they are tile shapes; the edited row is hidden from the tiles so it is not included; rasters are excluded)
    const snapLayers = useMemo(() => {
        const off = new Set(surround.resolved.filter(r => r.item.snap === false).map(r => overlayLayerId(r.item)))
        return [
            ...(self.visible && self.snap ? (specs ?? []).map(l => userLayerId(LAYER_ID, l.id)) : []),
            ...surround.userLayers.filter(u => !off.has(u.id))
                .flatMap(u => u.layers.filter(l => l.type !== "raster").map(l => userLayerId(u.id, l.id))).filter(id => !isHighlightLayer(id)),
        ]
    }, [specs, self, surround.resolved, surround.userLayers])

    // Leftovers split off from this row (new rows) go into draw's value (they can be moved; undo / redo work for those split on this screen).
    // Ones split and applied on an earlier open can also be edited together until saved (splitFrom)
    const ownInserts = useMemo(() => draft.inserts
        .filter(i => !initial.inserts.some(x => x.id === i.id) || (i.splitFrom?.key === rowKey && i.splitFrom.column === column.name))
        .map(i => i.id), [draft.inserts, initial, rowKey, column.name])
    // If the row is to be deleted, apply and close at once (the row can no longer be edited; saving is done in the grid)
    const editor = useGeomEditor({ map, detail, column, selected: rowKey, edits: draft, onEditsChange: setDraft, snapLayers, settling, ownInserts, onDeleteRow: onApply })
    const { draw, state, selectRow } = editor

    // On open, select the row's geometry (so the vertices show at once)
    useEffect(() => { selectRow(rowKey) }, [selectRow, rowKey])
    // On open, move to the row's geometry (once). Without a geometry, open at the main map's current extent (the place to draw can be chosen on the main map beforehand)
    const fitted = useRef(false)
    useEffect(() => {
        if (!map || fitted.current || !editor.rowKey) { return }
        fitted.current = true
        if (FitMapTo(map, GeometryBounds(editor.geometry), { padding: 80, maxZoom: FIT_MAX_ZOOM, duration: 0 })) { return }
        const camera = initialCamera()
        if (camera) { map.jumpTo(camera) }
        // initialCamera is used only at open time
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [map, editor.rowKey, editor.geometry])
    // Mode cleanup:
    // - Pressing the current mode's button on the toolbar again makes the library go to static (a map without draw). This screen only edits, so go back to select
    // - If a drawing mode remains on a row that cannot be drawn on (it has a geometry and the column cannot take more shapes; e.g. after drawing on an empty row), go back to select
    // - When drawing on a row that has a geometry, select that geometry first (a drawn shape becomes a part of the chosen Multi* or a hole of a polygon; others also become parts of the row's geometry: addToRow in editor.ts)
    const drawing = !!state && DRAW_MODES.includes(state.mode) && state.sketchPoints === 0 && !state.busy
    const stuck = drawing && !editor.drawable
    const untargeted = drawing && editor.drawable && editor.vertices > 0 && state.selection.length === 0
    const idle = state?.mode === "static"
    useEffect(() => {
        if (!draw || draw.destroyed) { return }
        if (idle) { draw.setMode("select") }
        if (!editor.rowKey) { return }
        if (stuck) { draw.setMode("select") }
        if (untargeted) { draw.setSelection([{ kind: "feature", featureId: editor.rowKey, path: [] }]) }
    }, [idle, stuck, untargeted, draw, editor.rowKey])

    // Keys work only while this screen has focus (the grid and map below are inert; see TableView). On open, move focus to this screen's map
    // (draw's keys Esc, Delete and Cmd+Z work on the map); on close, return it to where it was (the grid cell)
    const root = useRef<HTMLDivElement>(null)
    useEffect(() => {
        const before = document.activeElement
        root.current?.focus()
        return () => { if (before instanceof HTMLElement && before.isConnected) { before.focus() } }
    }, [])
    useEffect(() => { map?.getCanvas().focus() }, [map])

    // Unsaved geometries, deletions and the edited row are hidden from the table layer (only draw's shapes are shown)
    const keyProperty = current?.key_property
    const hiddenKeys = editor.hiddenKeys
    const userLayers = useMemo<UserLayer[]>(() => {
        // Added items are drawn below the layer of the edited column
        if (!current || !specs || !self.visible) { return surround.userLayers }
        const hide = keyProperty && hiddenKeys.length ? ["!", ["in", ["get", keyProperty], ["literal", hiddenKeys]]] as maplibregl.FilterSpecification : null
        const shown = hide
            ? specs.map(l => ("filter" in l && l.filter ? { ...l, filter: ["all", l.filter, hide] } : { ...l, filter: hide }) as UserLayerSpec)
            : specs
        return [
            ...surround.userLayers,
            ...(overview?.layers ?? []),
            {
                id: LAYER_ID,
                source: { type: "vector", tiles: [kazamapTileUrl(current.tile_url)], ...(keyProperty ? { promoteId: keyProperty } : {}) },
                layers: overview ? fromZoom(shown, overview.minzoom) : shown,
                ...LayerAttribution(detail.properties),
            },
        ]
    }, [current, specs, overview, keyProperty, hiddenKeys, detail.properties, self.visible, surround.userLayers])
    const surroundings = useMemo(() => ({
        column: column.name,
        self: { label: column.name, color: colors.table, ...self },
        onSelfChange: (patch: Partial<SelfSurrounding>) => setSelf(s => ({ ...s, ...patch })),
    }), [column.name, colors.table, self, setSelf])

    // Do not allow Apply while drawing or computing (the shape in progress is not in the buffer)
    const busy = !!state?.busy || (state?.sketchPoints ?? 0) > 0
    const cancel = async () => {
        if (dirty && !await getDialog().confirm(L.discard_confirm)) { return }
        onCancel()
    }
    const onToolKey = useGeomEditKeys(editor)
    // Esc: draw discards the sketch in progress, the selection and cutting blades if any. If there is nothing, this screen closes (Cancel).
    // Draw's capture listener on the map clears the selection before this onKeyDown runs,
    // so whether there was nothing at the time of the key press is remembered from draw's state in the capture phase (before draw)
    const idleAtKeyDown = useRef(false)
    const onKeyCapture = () => {
        const s = draw && !draw.destroyed ? draw.getState() : null
        idleAtKeyDown.current = !!s && s.mode === "select" && s.selection.length === 0 && s.sketchPoints === 0 && !s.busy
    }
    const onKey = (e: ReactKeyboardEvent) => {
        if (e.key === "Escape" && idleAtKeyDown.current && !e.defaultPrevented && !(e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]"))) {
            e.preventDefault()
            void cancel()
            return
        }
        onToolKey(e)
    }

    return (
        <Box ref={root} tabIndex={-1} style={styles.root} sx={{ bgcolor: "background.default", outline: "none" }} role="region" aria-label={L.title} data-tour="geom-edit"
            onKeyDownCapture={onKeyCapture}
            onKeyDown={onKey}
        >
            <Box style={styles.header} sx={{ borderBottom: 1, borderColor: "divider", bgcolor: "background.paper" }}>
                <Tooltip title={L.cancel}>
                    <IconButton size="small" onClick={() => void cancel()} aria-label={L.cancel}>
                        <Icon.Back fontSize="small" />
                    </IconButton>
                </Tooltip>
                <Box style={styles.title}>
                    <Typography variant="subtitle1" noWrap sx={{ fontWeight: 600, flexShrink: 0 }}>{L.title}</Typography>
                    <Typography variant="body2" noWrap sx={{ color: "text.secondary" }}>
                        {`${detail.table_schema}.${detail.table_name} · ${column.name} · ${insert ? L.new_row : keyLabel(rowKey)}`}
                    </Typography>
                    {editor.rowKey && (
                        <Typography variant="caption" noWrap sx={{ color: "text.secondary", flexShrink: 0 }}>
                            {L.vertices.replace("{n}", editor.vertices.toLocaleString())}
                        </Typography>
                    )}
                </Box>
                <Button size="small" onClick={() => void cancel()}>{L.cancel}</Button>
                <Tooltip title={L.apply_hint}>
                    <span>
                        <Button size="small" variant="contained" disabled={!dirty || busy} onClick={() => onApply(draft)}>{L.apply}</Button>
                    </span>
                </Tooltip>
            </Box>
            <GeomEditDrawer editor={editor} />
            {/* When the whole geometry is removed: empty it or delete the row. Choices that will not work (NOT NULL, no delete privilege) only get a warning */}
            <Dialog open={!!editor.removal} onClose={() => editor.resolveRemoval("cancel")}>
                <DialogTitle>{L.removal.title}</DialogTitle>
                <DialogContent>
                    <Stack spacing={1.5}>
                        <DialogContentText>{L.removal.message}</DialogContentText>
                        {editor.removal?.notNull && <Alert severity="warning">{L.removal.not_null}</Alert>}
                        {editor.removal?.noDelete && <Alert severity="warning">{L.removal.no_delete}</Alert>}
                    </Stack>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => editor.resolveRemoval("cancel")}>{L.removal.cancel}</Button>
                    <Button color="error" onClick={() => editor.resolveRemoval("delete")}>{editor.removal?.insert ? L.removal.delete_insert : L.removal.delete}</Button>
                    <Button variant="contained" onClick={() => editor.resolveRemoval("empty")}>{L.removal.empty}</Button>
                </DialogActions>
            </Dialog>
            <Box style={styles.map}>
                <MapView
                    purpose="edit"
                    userLayers={userLayers}
                    onMapChange={setMap}
                    notices={(editor.loadError || layer.isError || editor.multiInSingle) ? (
                        <>
                            {/* Opened by a direct URL, for example (from the grid, it is not opened if the geometry cannot be fetched) */}
                            {editor.loadError && <Alert severity="error" sx={{ py: 0 }}>{LE.load_errors[editor.loadError]}</Alert>}
                            {layer.isError && <Alert severity="warning" sx={{ py: 0 }}>{L.layer_failed}</Alert>}
                            {/* Several parts in a single-type column (added but not merged). Apply is still allowed; PG rejects it on save */}
                            {editor.multiInSingle && <Alert severity="warning" sx={{ py: 0 }}>{L.multi_in_single}</Alert>}
                        </>
                    ) : undefined}
                >
                    <OverlayControl
                        items={surroundItems}
                        onChange={setSurroundItems}
                        overlays={surround.resolved}
                        tables={surround.tables}
                        savedLayers={surround.savedLayers}
                        rasters={surround.rasters}
                        exclude={detail.uid}
                        surroundings={surroundings}
                        onFit={f => FitMapTo(map, f, { padding: 40, maxZoom: 16 })}
                    />
                </MapView>
            </Box>
        </Box>
    )
}
