import { SearchField } from "@_src/components/search_field"
import UseApiManager from "@_manager/api"
import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, Button, Checkbox, Dialog, DialogActions, LinearProgress, List, ListItemButton, ListItemIcon, ListItemText, Tab, Tabs, Tooltip, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import type { Layer, LayerExtent } from "kazamap-shared/types/layers"
import type { MapColors } from "kazamap-shared/types/map"
import type { MapViewState } from "kazamap-shared/types/maps"
import type { TableListItem } from "kazamap-shared/types/tables"
import type * as maplibregl from "maplibre-gl"
import { type ReactNode, useEffect, useMemo, useState } from "react"
import { DataSample } from "../data/sample"
import { GeomAvatar } from "../common/geom_avatar"
import { LayerSymbol } from "./legend_symbol"
import { layerSymbolOf } from "./legend_symbols"
import { FitMapTo, PREVIEW_FIT, useMapColors } from "./utils"
import { MapView } from "./index"
import { useTableLayerStatus } from "../table/layer_status"
import { previewGeomColumn } from "../table/preview"
import { type OpenMapItem, type OpenMapStore, useOpenMapUserLayers } from "./open_map"

// "+ Add to map" dialog of the map section: one dialog with two tabs (data / layers), a search box, multiple checkboxes and an "Add (n)" button.
// Checks stay when switching tabs. Items already in the map, and tables without a geometry column, cannot be chosen (the tooltip says why).
// Left: the list, right: a map (same layout as the "show underneath" window). The right map shows the current item list with the checked ones on top,
// and fits to the extent of the row clicked last. When that row is a table, a sample table (same as the data section, collapsible) is shown below the map.

/** Tab of the add dialog */
export type MapAddTab = "data" | "layer"
/** The "selected items" passed to the sample table (this dialog has no selection of its own) */
const NO_SELECTED: [] = []
const TABS: MapAddTab[] = ["data", "layer"]

const styles = {
    body: {
        display: "flex",
        height: "min(720px, 80vh)",
        minHeight: 0,
    },
    left: {
        width: "340px",
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "0.75rem 1rem 0",
        minHeight: 0,
    },
    right: {
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
    },
    map: {
        flex: 1,
        minHeight: 0,
        position: "relative",
    },
    list: {
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
    },
    secondary: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
} satisfies StyleSet

const matches = (query: string, ...values: (string | null | undefined)[]) => {
    const q = query.trim().toLowerCase()
    return !q || values.some(v => v?.toLowerCase().includes(q))
}

type Props = {
    tab: MapAddTab
    openMap: OpenMapStore
    /** The user's own layers (GET /layers) */
    layers: Layer[] | undefined
    onClose: () => void
    onAdd: (picked: { tables: TableListItem[], layers: Layer[] }) => void
    /** View the right map starts with (the current map's view) */
    view: MapViewState | null
    /** Basemap colors (checked tables use the same palette order as when added; also the marker of the sample table tabs) */
    colors: MapColors
}

/** Dialog to add tables and layers to the open map. onAdd receives the checked items */
export const MapAddDialog = ({ tab: initialTab, openMap, layers, onClose, onAdd, view, colors }: Props) => {
    const { map_add: L } = useMainLocale()
    const { GetRows, GetFirst } = UseApiManager()
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
    const [tab, setTab] = useState(initialTab)
    const [search, setSearch] = useState("")
    const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set())
    /** Row clicked last (the right map fits to its extent; null when unchecked) */
    const [focus, setFocus] = useState<string | null>(null)
    const toggle = (uid: string) => {
        const adding = !picked.has(uid)
        setFocus(adding ? uid : null)
        setPicked(prev => {
            const next = new Set(prev)
            if (!next.delete(uid)) { next.add(uid) }
            return next
        })
    }

    // The heading is the display name (or the table name). Hidden tables are not listed (same as the default of the data list)
    const tableRows = useMemo(() => (tables.data ?? [])
        .filter(t => !t.is_hidden && matches(search, t.display_name, t.table_name, t.display_group, t.table_schema))
        .map(t => ({ table: t, title: t.display_name || t.table_name, geom: previewGeomColumn(t) })), [tables.data, search])
    const layerRows = useMemo(() => (layers ?? []).filter(l => matches(search, l.name, ...l.tags)), [layers, search])

    const pickedTables = (tables.data ?? []).filter(t => picked.has(t.uid))
    const pickedLayers = (layers ?? []).filter(l => picked.has(l.uid))
    const count = pickedTables.length + pickedLayers.length

    // Right map: the open map's item list, with the checked items on top in the order clicked (a table is an on-the-fly layer; its color is one not used by the table rows in the list)
    const previewItems = useMemo<OpenMapItem[]>(() => {
        const used = new Set(openMap.items.flatMap(i => i.kind === "table" ? [i.color] : []))
        const tableByUid = new Map((tables.data ?? []).map(t => [t.uid, t]))
        const added = [...picked].flatMap((uid): OpenMapItem[] => {
            const t = tableByUid.get(uid)
            if (!t) { return [{ kind: "layer", uid, visible: true, opacity: 1 }] }
            const geom = previewGeomColumn(t)
            const column = t.geom_columns?.find(g => g.name === geom)
            if (!geom || !column) { return [] }
            const color = colors.palette.find(c => !used.has(c)) ?? colors.palette[used.size % colors.palette.length] ?? colors.active
            used.add(color)
            return [{ kind: "table", uid, geom, geomType: column.geom_type, name: t.table_name, color, visible: true, opacity: 1 }]
        })
        return [...openMap.items, ...added]
    }, [openMap.items, picked, tables.data, colors.palette, colors.active])
    const tableTargets = useMemo(() => previewItems.flatMap(i => i.kind === "table" ? [{ uid: i.uid, geomColumn: i.geom }] : []), [previewItems])
    const tableStatus = useTableLayerStatus(tableTargets)
    const mapColors = useMapColors()
    const userLayers = useOpenMapUserLayers(previewItems, layers, mapColors.table, null, tableStatus)
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    useEffect(() => {
        if (map && view) { map.jumpTo(view) }
    }, [map, view])
    const focusIsLayer = !!focus && !tableStatus.has(focus)
    const focusTable = focus ? (tables.data ?? []).find(t => t.uid === focus) ?? null : null
    const layerExtent = useQuery({
        queryKey: ["layer_extent", focusIsLayer ? focus : null],
        queryFn: () => GetFirst<LayerExtent>(`layers/${encodeURIComponent(focus!)}/extent`).then(r => r?.extent ?? null),
        enabled: focusIsLayer,
        staleTime: 60_000,
    })
    const focusExtent = !focus ? null : focusIsLayer ? layerExtent.data : tableStatus.get(focus)?.data?.extent
    useEffect(() => {
        if (map && focusExtent) { FitMapTo(map, focusExtent, PREVIEW_FIT) }
    }, [map, focusExtent])

    const loading = tab === "data" ? tables.isPending : !layers
    const empty = tab === "data" ? !tables.data?.length : !layers?.length
    const rows = tab === "data" ? tableRows.length : layerRows.length

    return (
        <Dialog open onClose={onClose} maxWidth="lg" fullWidth>
            <Box style={styles.body}>
                <Box style={styles.left} sx={{ borderRight: 1, borderColor: "divider" }}>
                    <Tabs value={tab} onChange={(_e, v: MapAddTab) => { if (TABS.includes(v)) { setTab(v) } }} variant="fullWidth" sx={{ mx: -2, mt: -1.5, borderBottom: 1, borderColor: "divider" }}>
                        {TABS.map(t => <Tab key={t} value={t} label={L.tabs[t]} />)}
                    </Tabs>
                    {/* SearchField stretches because it is meant to sit in a row; here items are stacked, so cap it with a box */}
                    <Box sx={{ display: "flex", flexShrink: 0 }}>
                        <SearchField placeholder={L.search} value={search} onChange={setSearch} />
                    </Box>
                    {loading && <LinearProgress />}
                    <Box style={styles.list}>
                        {!loading && (empty || !rows) && (
                            <Typography variant="body2" sx={{ color: "text.secondary", textAlign: "center", py: 4 }}>
                                {empty ? (tab === "data" ? L.empty_data : L.empty_layer) : L.no_match}
                            </Typography>
                        )}
                        <List dense disablePadding>
                            {tab === "data" && tableRows.map(({ table, title, geom }) => {
                                const onMap = openMap.has(table.uid)
                                const reason = !geom ? L.no_geometry : onMap ? L.on_map : null
                                const kind = table.geom_columns?.find(g => g.name === geom)?.geom_type ?? null
                                return (
                                    <Row
                                        key={table.uid}
                                        checked={onMap || picked.has(table.uid)}
                                        reason={reason}
                                        onToggle={() => toggle(table.uid)}
                                        icon={<GeomAvatar color={null} geomType={kind} none={!geom} size={24} />}
                                        primary={title}
                                        secondary={[`${table.table_schema}.${table.table_name}`, table.display_group].filter(Boolean).join(" · ")}
                                    />
                                )
                            })}
                            {tab === "layer" && layerRows.map(l => {
                                const onMap = openMap.has(l.uid)
                                return (
                                    <Row
                                        key={l.uid}
                                        checked={onMap || picked.has(l.uid)}
                                        reason={onMap ? L.on_map : null}
                                        onToggle={() => toggle(l.uid)}
                                        icon={<LayerSymbol symbol={layerSymbolOf(l.style, l.geom_type)} color={l.color} geomType={l.geom_type} size={24} />}
                                        primary={l.name}
                                        secondary={describeLayer(l)}
                                    />
                                )
                            })}
                        </List>
                    </Box>
                </Box>
                <Box style={styles.right}>
                    <Box style={styles.map}>
                        <MapView purpose="view" userLayers={userLayers} onMapChange={setMap} basemap={openMap.basemap} />
                    </Box>
                    {focusTable && <DataSample active={focusTable} selected={NO_SELECTED} colors={colors} tileSession={0} fill={false} />}
                </Box>
            </Box>
            <DialogActions sx={{ borderTop: 1, borderColor: "divider" }}>
                {/* Left: the number selected and "Clear all" (checks stay across tabs, so items on the hidden tab are counted too) */}
                <Typography variant="body2" sx={{ color: "text.secondary", px: 1 }}>{L.picked.replace("{n}", count.toLocaleString())}</Typography>
                <Button size="small" disabled={!count} onClick={() => { setPicked(new Set()); setFocus(null) }}>{L.clear_all}</Button>
                <Box sx={{ flex: 1 }} />
                <Button onClick={onClose}>{L.cancel}</Button>
                <Button variant="contained" disableElevation disabled={!count} onClick={() => onAdd({ tables: pickedTables, layers: pickedLayers })}>
                    {L.add.replace("{n}", count.toLocaleString())}
                </Button>
            </DialogActions>
        </Dialog>
    )
}

/** Second line (schema.table for table layers, the first line of the SQL for query layers; same as the layer list) */
const describeLayer = (layer: Layer) => layer.source.kind === "table"
    ? (layer.table?.table_name ? `${layer.table.table_schema}.${layer.table.table_name}` : "")
    : (layer.source.sql ?? "").split("\n").map(s => s.trim()).find(Boolean) ?? ""

/** One row (when reason is set it cannot be chosen; the tooltip shows the reason) */
const Row = ({ checked, reason, onToggle, icon, primary, secondary }: {
    checked: boolean
    reason: string | null
    onToggle: () => void
    icon: ReactNode
    primary: string
    secondary: string
}) => (
    <Tooltip title={reason ?? ""} placement="top-start">
        <span>
            <ListItemButton disabled={!!reason} onClick={onToggle} sx={{ gap: 1, py: 0.25 }}>
                <ListItemIcon sx={{ minWidth: 0 }}>
                    <Checkbox size="small" edge="start" checked={checked} tabIndex={-1} disableRipple />
                </ListItemIcon>
                {icon}
                <ListItemText
                    primary={primary}
                    secondary={secondary}
                    slotProps={{ primary: { noWrap: true }, secondary: { style: styles.secondary } }}
                    sx={{ minWidth: 0 }}
                />
            </ListItemButton>
        </span>
    </Tooltip>
)
