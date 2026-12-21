import UseApiManager from "@_manager/api"
import { MapClickGeometry } from "@_manager/map_click"
import { getDialog } from "@_components/useDialog"
import { useMainLocale, useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    ButtonGroup,
    Dialog,
    IconButton,
    Menu,
    MenuItem,
    Snackbar,
    Tab,
    Tabs,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import type { KazaLayer } from "kazamap-shared/style"
import type { Layer, LayerErrorReason, LayerMapsResult, LayerSourceRequest, LayerUpdateRequest } from "kazamap-shared/types/layers"
import type { QuerySettings } from "kazamap-shared/types/queries"
import type * as maplibregl from "maplibre-gl"
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { isHighlightLayer } from "./default_layers"
import { LayerSaveDialog, type OpenMapTarget } from "./save"
import { useLayers, useMapColors, userLayerId, userSourceId } from "../map/utils"
import { MapQueryInsertMenu } from "../map/query_insert"
import { MapView } from "../map"
import { type QueryResultState, geometryColumns, queryUserLayer, toFeatureCollection, useFitQueryRun, useQueryFeatureState, useQueryResultState } from "../query/state"
import { QueryPanel } from "../table/query"

// Dialog to fix a layer's SQL (navigating elsewhere mixes too many things and is hard to use).
// Opened from the more menu of the layer list, the more menu of a row in the map section, and "Edit SQL" in the Data tab of style editing. It is a separate frame from the "SQL" panel on the rail,
// and does not touch what is being written in the SQL panel. The contents are the same QueryPanel as the query tab (scope = "layer_sql:<uid>"; the last state is not written to localStorage).
// - On open it runs the layer's SQL. The result area is at the right or below (the choice is remembered by the browser) and can be hidden. Tabs are Data (result grid), Map and Info
// - Save: the button updates that layer (source of PUT /layers/:uid). "Save as a new layer" in the dropdown uses the current save dialog (new), and
//   if the open map has this layer, offers "Replace in map '...'" (on by default). After saving, the user is editing the new layer
// - A shared layer (not owner or admin) cannot be updated, so only "Save as a new layer" is offered
// - When closing without saving, if the SQL was edited, ask and discard it

/** Map to which the layer edited in the dialog is added or replaced (the open map) */
export interface LayerSqlMap {
    /** Name of the map (null if no map is open or it cannot be read; then the save dialog shows no check) */
    name: string | null
    has: (uid: string) => boolean
    add: (uid: string) => void
    replace: (from: string, to: string) => void
}

type ResultTab = "data" | "map" | "info"
type Orientation = "horizontal" | "vertical"

const ORIENTATION_KEY = "kazamap:layer_sql:orientation"
const MAP_LAYER_ID = "layer_sql"

const readOrientation = (): Orientation => {
    try {
        return localStorage.getItem(ORIENTATION_KEY) === "vertical" ? "vertical" : "horizontal"
    } catch {
        return "horizontal"
    }
}
const writeOrientation = (o: Orientation) => {
    try {
        localStorage.setItem(ORIENTATION_KEY, o)
    } catch {
        // It just cannot be remembered
    }
}

type SaveResponse = { rows?: Layer[], reason?: LayerErrorReason, message?: string }

const styles = {
    paper: {
        height: "88vh",
        display: "flex",
        flexDirection: "column",
    },
    head: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        padding: "0.25rem 0.5rem 0.25rem 1rem",
        flexShrink: 0,
    },
    body: {
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
    },
    pane: {
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
    },
    paneBar: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.5rem",
        flexShrink: 0,
    },
    map: {
        flex: 1,
        minHeight: 0,
        position: "relative",
    },
    info: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        padding: "0.75rem 1rem",
    },
    infoTable: {
        borderCollapse: "collapse",
        fontSize: "0.8125rem",
    },
    empty: {
        padding: "1.5rem",
        textAlign: "center",
    },
} satisfies StyleSet

export const LayerSqlDialog = ({ layer: opened, settings, map, onClose }: {
    /** Layer when opened (a query layer whose SQL can be read) */
    layer: Layer
    settings: QuerySettings
    map: LayerSqlMap
    onClose: () => void
}) => {
    const L = useMainLocale().layer_sql
    const { layer_save: LS, layer_panel: LP } = useMainLocale()
    const LT = useTableLocale()
    const { Put, GetFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const colors = useMapColors()
    const layers = useLayers()
    // The layer being edited. After "Save as a new layer" it becomes that one. The version comes from the list (['layers']) (the new version after saving)
    const [current, setCurrent] = useState<Layer>(opened)
    const target = layers.data?.find(l => l.uid === current.uid) ?? current
    const savedSql = target.source.kind === "query" ? target.source.sql ?? "" : ""
    const savedSearchPath = target.source.kind === "query" ? target.source.search_path : null
    const canUpdate = target.access === "owner"

    const store = useQueryResultState(`layer_sql:${opened.uid}`)
    const { result, setResult, geom, setGeom, row, setRow, hover } = store
    const [editing, setEditing] = useState({ sql: savedSql, searchPath: savedSearchPath })
    const onSqlChange = useCallback((sql: string, searchPath: string[] | null) => setEditing({ sql, searchPath }), [])
    const dirty = editing.sql !== savedSql || !_.isEqual(editing.searchPath, savedSearchPath)

    const [orientation, setOrientation] = useState<Orientation>(readOrientation)
    const [hidden, setHidden] = useState(false)
    const [tab, setTab] = useState<ResultTab>("data")
    const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
    const [saveNewOpen, setSaveNewOpen] = useState(false)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [notice, setNotice] = useState<string | null>(null)

    const changeResult = (r: QueryResultState) => {
        if (r.runId !== result?.runId || r.ran.sort !== result?.ran.sort) { setRow(null) }
        setResult(r)
    }
    const data = result && !result.write ? result.data : null
    const geoms = useMemo(() => data ? geometryColumns(data.columns) : [], [data])
    const source: LayerSourceRequest | null = result && !result.write && geom !== null && geoms.includes(geom)
        ? { kind: "query", sql: result.ran.sql, geom_column: geom, table_uid: target.source.kind === "query" ? target.source.table_uid : null, search_path: result.ran.searchPath }
        : null

    // Number of maps holding the layer being updated (tooltip of the save button; same as layer_save.tsx)
    const usedMaps = useQuery({
        queryKey: ["layers", target.uid, "maps"],
        queryFn: () => GetFirst<LayerMapsResult>(`layers/${encodeURIComponent(target.uid)}/maps`).then(r => r ?? null),
        enabled: canUpdate,
        staleTime: 0,
    })
    const usedCount = usedMaps.data ? usedMaps.data.maps.length + usedMaps.data.others.count : null
    const usedText = usedCount === null ? undefined
        : usedCount === 0 ? LS.used_in_maps_none
            : (usedCount === 1 ? LS.used_in_maps_one : LS.used_in_maps).replace("{n}", usedCount.toLocaleString())

    const errorText = (reason: string, message?: string) =>
        [reason in LS.errors ? LS.errors[reason as keyof typeof LS.errors] : LS.errors.load_failed, message].filter(Boolean).join("\n")

    const update = async () => {
        if (!source || !canUpdate) { return }
        setSaving(true)
        setError(null)
        try {
            const res = await Put<SaveResponse, true>(`layers/${encodeURIComponent(target.uid)}`, {
                base_created_at: target.updated_at,
                source,
            } satisfies LayerUpdateRequest, { responseRaw: true, validateStatus: () => true })
            const saved = res.status === 200 ? res.data?.rows?.[0] : undefined
            if (saved) {
                setCurrent(saved)
                if (result) { setResult({ ...result, saved }) }
                setNotice(L.saved)
                void queryClient.invalidateQueries({ queryKey: ["layers"] })
                return
            }
            const reason = res.data?.reason ?? (res.status === 404 ? "not_found" : "load_failed")
            // Updated elsewhere: reload the list to refresh updated_at (pressing again overwrites)
            if (reason === "conflict") { void layers.refetch() }
            setError(errorText(reason, res.data?.message))
        } catch (e) {
            console.error("[LAYER_SQL]", "save failed", e)
            setError(errorText("load_failed"))
        } finally {
            setSaving(false)
        }
    }

    // Save as a new layer: if the open map has this layer, replace it (position, display and the map-specific style stay)
    const saveNewTarget: OpenMapTarget | undefined = map.name === null ? undefined : map.has(target.uid)
        ? { name: map.name, label: L.replace_in_map.replace("{map}", map.name), add: l => map.replace(target.uid, l.uid) }
        : { name: map.name, add: l => map.add(l.uid) }

    const close = async (fromEditor = false) => {
        if (fromEditor) { return }
        if (dirty && !await getDialog().confirm(L.discard_confirm, { okLabel: L.discard_ok })) { return }
        onClose()
    }

    const saveButtons: ReactNode = (
        <ButtonGroup size="small" variant="contained" disabled={!source || saving}>
            {canUpdate && (
                <Tooltip title={usedText ?? ""}>
                    <span>
                        <Button startIcon={<Icon.Save />} onClick={() => void update()} disabled={!source || saving} sx={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}>
                            {L.save}
                        </Button>
                    </span>
                </Tooltip>
            )}
            {canUpdate ? (
                <Button aria-label={L.save_menu} onClick={e => setMenuAnchor(e.currentTarget)} sx={{ px: 0, minWidth: 28 }}>
                    <Icon.DropdownMenu fontSize="small" />
                </Button>
            ) : (
                <Button startIcon={<Icon.Save />} onClick={() => setSaveNewOpen(true)}>{L.save_new}</Button>
            )}
        </ButtonGroup>
    )

    const renderResult = (grid: ReactNode) => (
        <Box style={styles.pane}>
            <Tabs
                value={tab}
                onChange={(_e, v: ResultTab) => setTab(v)}
                sx={{ minHeight: 32, borderBottom: 1, borderColor: "divider", flexShrink: 0, "& .MuiTab-root": { minHeight: 32, py: 0.5, textTransform: "none" } }}
            >
                <Tab value="data" label={L.tabs.data} />
                <Tab value="map" label={L.tabs.map} />
                <Tab value="info" label={L.tabs.info} />
            </Tabs>
            {tab === "data" && <Box style={styles.pane}>{grid}</Box>}
            {tab === "map" && (
                <ResultMap
                    result={result}
                    geom={geom}
                    geoms={geoms}
                    onGeomChange={setGeom}
                    row={row}
                    onRowChange={setRow}
                    hover={hover}
                    style={target.style?.style.layers}
                    color={target.color ?? colors.query}
                    geomLabel={LT.query.geom_column}
                    noGeomText={L.no_geom}
                />
            )}
            {tab === "info" && <ResultInfo result={result} />}
        </Box>
    )

    return (
        <Dialog
            open
            fullWidth
            maxWidth="xl"
            // So that input works in the table explorer (a window outside the dialog)
            disableEnforceFocus
            onClose={(e: { target?: EventTarget | null }, reason) => {
                // Esc inside the editor (closing completion etc.) does not close the dialog
                const inEditor = reason === "escapeKeyDown" && e.target instanceof HTMLElement && !!e.target.closest(".monaco-editor")
                void close(inEditor)
            }}
            slotProps={{ paper: { style: styles.paper } }}
        >
            <Box style={styles.head} sx={{ borderBottom: 1, borderColor: "divider" }}>
                <Typography variant="subtitle1" noWrap sx={{ flex: 1, minWidth: 0 }}>{L.title.replace("{name}", target.name)}</Typography>
                <Tooltip title={orientation === "horizontal" ? L.result_bottom : L.result_right}>
                    <IconButton
                        size="small"
                        aria-label={orientation === "horizontal" ? L.result_bottom : L.result_right}
                        onClick={() => {
                            const next: Orientation = orientation === "horizontal" ? "vertical" : "horizontal"
                            setOrientation(next)
                            writeOrientation(next)
                        }}
                        disabled={hidden}
                    >
                        {orientation === "horizontal" ? <Icon.LayoutStacked fontSize="small" /> : <Icon.LayoutSideBySide fontSize="small" />}
                    </IconButton>
                </Tooltip>
                <Tooltip title={hidden ? L.show_result : L.hide_result}>
                    <IconButton size="small" aria-label={hidden ? L.show_result : L.hide_result} aria-pressed={hidden} onClick={() => setHidden(h => !h)}>
                        {hidden ? <Icon.Show fontSize="small" /> : <Icon.Hidden fontSize="small" />}
                    </IconButton>
                </Tooltip>
                <Tooltip title={L.close}>
                    <IconButton size="small" aria-label={L.close} onClick={() => void close()}>
                        <Icon.Close fontSize="small" />
                    </IconButton>
                </Tooltip>
            </Box>
            {error && <Alert severity="error" sx={{ borderRadius: 0, py: 0, whiteSpace: "pre-line" }} onClose={() => setError(null)}>{error}</Alert>}
            <Box style={styles.body}>
                <QueryPanel
                    scope={{ key: `layer_sql:${opened.uid}`, initialSql: savedSql, tableUid: null, origin: "sql_panel" }}
                    settings={settings}
                    active
                    initialLimit={settings.limit.default}
                    initialLazy={false}
                    initialSearchPath={savedSearchPath}
                    pendingRerun={{ sql: savedSql, limit: settings.limit.default, lazy: false, sort: null, searchPath: savedSearchPath }}
                    result={result}
                    onResult={changeResult}
                    geom={geom}
                    onGeomChange={setGeom}
                    selectedRow={row}
                    onSelectRow={setRow}
                    onHoverRow={i => hover.set(i === null ? null : String(i))}
                    editTarget={target}
                    resetTo={{ sql: savedSql, searchPath: savedSearchPath, hint: LT.query.reset_hint_layer }}
                    embed={{ orientation, hidden, renderResult, save: saveButtons, onSqlChange }}
                />
            </Box>

            <Menu anchorEl={menuAnchor} open={!!menuAnchor} onClose={() => setMenuAnchor(null)}>
                <MenuItem dense onClick={() => { setMenuAnchor(null); setSaveNewOpen(true) }}>{L.save_new}</MenuItem>
            </Menu>
            <LayerSaveDialog
                open={saveNewOpen}
                onClose={() => setSaveNewOpen(false)}
                source={source}
                origin="sql_panel"
                defaultName={LP.copy_name.replace("{name}", target.name)}
                style={target.style?.style.layers ?? []}
                defaultTarget={null}
                onSaved={saved => {
                    // Move to editing the new layer (choosing "Update existing" may make it another layer)
                    setCurrent(saved)
                    if (result) { setResult({ ...result, saved }) }
                }}
                openMap={saveNewTarget}
            >
                {data && geoms.length > 1 && (
                    <TextField select size="small" label={LT.query.geom_column} value={geom ?? ""} onChange={e => setGeom(Number(e.target.value))}>
                        {geoms.map(i => <MenuItem key={i} value={i} dense>{`${data.columns[i].name} (${data.columns[i].type})`}</MenuItem>)}
                    </TextField>
                )}
            </LayerSaveDialog>
            <Snackbar open={!!notice} autoHideDuration={3000} onClose={() => setNotice(null)} message={notice} anchorOrigin={{ vertical: "bottom", horizontal: "center" }} />
        </Dialog>
    )
}

/** Result map. If the SQL equals the saved layer's, its tiles (all rows, saved style); once edited, the result rows (the layer's style) */
const ResultMap = ({ result, geom, geoms, onGeomChange, row, onRowChange, hover, style, color, geomLabel, noGeomText }: {
    result: QueryResultState | null
    geom: number | null
    geoms: number[]
    onGeomChange: (i: number) => void
    row: number | null
    onRowChange: (i: number | null) => void
    hover: ReturnType<typeof useQueryResultState>["hover"]
    style: KazaLayer[] | undefined
    color: string
    geomLabel: string
    noGeomText: string
}) => {
    const colors = useMapColors()
    const [mapObj, setMapObj] = useState<maplibregl.Map | null>(null)
    const data = result && !result.write ? result.data : null
    const saved = result?.saved ?? null
    const shownGeom = geom !== null && geoms.includes(geom) ? geom : geoms[0] ?? null
    const rowsFc = useMemo(() => data && shownGeom !== null ? toFeatureCollection(data.rows, shownGeom) : null, [data, shownGeom])
    const fc = saved ? null : rowsFc
    const userLayer = useMemo(
        () => queryUserLayer(MAP_LAYER_ID, saved, fc?.fc ?? null, color, colors.highlight, style),
        [saved, fc, color, colors.highlight, style],
    )
    const userLayers = useMemo(() => userLayer ? [userLayer] : [], [userLayer])
    useFitQueryRun(mapObj, !!rowsFc, result, rowsFc?.fc ?? null)
    useQueryFeatureState(mapObj, userSourceId(MAP_LAYER_ID), !!fc, row, hover, fc)
    // Clicking a feature selects its row in the data grid (saved tiles have no row position).
    // While something is selected, a click only deselects (does not reselect even over another feature; same as the feature popup of the map)
    const rowRef = useRef(row)
    useEffect(() => { rowRef.current = row }, [row])
    useEffect(() => {
        if (!mapObj || !fc || !userLayer) { return }
        const ids = userLayer.layers.map(l => userLayerId(userLayer.id, l.id)).filter(id => !isHighlightLayer(id))
        const onClick = (e: maplibregl.MapMouseEvent) => {
            if (rowRef.current !== null) {
                onRowChange(null)
                return
            }
            const features = mapObj.queryRenderedFeatures(MapClickGeometry(e.point), { layers: ids.filter(id => mapObj.getLayer(id)) })
            const r = Number(features[0]?.properties?.row)
            onRowChange(Number.isInteger(r) ? r : null)
        }
        mapObj.on("click", onClick)
        return () => { mapObj.off("click", onClick) }
    }, [mapObj, fc, userLayer, onRowChange])

    if (data && !geoms.length) {
        return <Typography variant="body2" style={styles.empty} sx={{ color: "text.secondary" }}>{noGeomText}</Typography>
    }
    return (
        <Box style={styles.pane}>
            {data && geoms.length > 1 && !saved && (
                <Box style={styles.paneBar} sx={{ borderBottom: 1, borderColor: "divider" }}>
                    <TextField
                        select
                        size="small"
                        label={geomLabel}
                        value={shownGeom ?? ""}
                        onChange={e => onGeomChange(Number(e.target.value))}
                        sx={{ minWidth: 200, "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
                    >
                        {geoms.map(i => <MenuItem key={i} value={i} dense>{`${data.columns[i].name} (${data.columns[i].type})`}</MenuItem>)}
                    </TextField>
                </Box>
            )}
            <Box style={styles.map}>
                <MapView purpose="view" userLayers={userLayers} onMapChange={setMapObj}>
                    <MapQueryInsertMenu map={mapObj} />
                </MapView>
            </Box>
        </Box>
    )
}

/** Result info (row count, run time, column names and types) */
const ResultInfo = ({ result }: { result: QueryResultState | null }) => {
    const L = useMainLocale().layer_sql.info
    const data = result?.data ?? null
    if (!data) { return null }
    const cell = { padding: "0.25rem 1rem 0.25rem 0", textAlign: "start" } as const
    return (
        <Box style={styles.info}>
            <table style={styles.infoTable}>
                <tbody>
                    <tr><th style={cell}>{L.rows}</th><td style={cell}>{data.rows.length.toLocaleString()}{data.truncated ? "+" : ""}</td></tr>
                    <tr><th style={cell}>{L.elapsed}</th><td style={cell}>{`${data.elapsed_ms.toLocaleString()} ms`}</td></tr>
                </tbody>
            </table>
            <Typography variant="subtitle2" sx={{ mt: 2, mb: 0.5 }}>{L.columns}</Typography>
            <table style={styles.infoTable}>
                <thead>
                    <tr><th style={cell}>{L.name}</th><th style={cell}>{L.type}</th></tr>
                </thead>
                <tbody>
                    {data.columns.map((c, i) => <tr key={i}><td style={cell}>{c.name}</td><td style={cell}>{c.type}</td></tr>)}
                </tbody>
            </table>
        </Box>
    )
}
