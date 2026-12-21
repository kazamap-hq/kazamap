import UseApiManager from "@_manager/api"
import { SearchField } from "@_src/components/search_field"
import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Box, Button, IconButton, LinearProgress, List, ListItemButton, ListItemIcon, ListItemText, Paper, Portal, Tab, Tabs, Tooltip, Typography, useTheme,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import type { Layer, LayerExtent } from "kazamap-shared/types/layers"
import type { TableListItem } from "kazamap-shared/types/tables"
import type * as maplibregl from "maplibre-gl"
import { type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { GeomAvatar } from "../common/geom_avatar"
import { LayerSymbol } from "../map/legend_symbol"
import { layerSymbolOf } from "../map/legend_symbols"
import { FitMapTo, PREVIEW_FIT } from "../map/utils"
import { MapView } from "../map"
import { type SqlUnderlay, tableUnderlay, useSqlUnderlayItems } from "./underlay_state"
import { previewGeomColumn } from "../table/preview"
import { useMaps, useOpenMapUserLayers } from "../map/open_map"

// What to show underneath the result map of the SQL section. Off by default.
// A movable window picks exactly one: one table, one layer or one map (only one underlay; to stack several, make a map).
// The window has the list on the left (data, layer and map tabs) and a map of the selection on the right
// (built like the table explorer: Portal + Paper, dragged by the header).

const DEFAULT_SIZE = { width: 880, height: 560 }

const styles = {
    paper: {
        position: "fixed",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        resize: "both",
        minWidth: 560,
        minHeight: 360,
        maxWidth: "96vw",
        maxHeight: "92vh",
    },
    head: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.25rem 0.25rem 0.75rem",
        cursor: "move",
        flexShrink: 0,
        userSelect: "none",
    },
    body: {
        flex: 1,
        minHeight: 0,
        display: "flex",
    },
    left: {
        width: "300px",
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
    },
    search: {
        display: "flex",
        padding: "0.5rem",
        flexShrink: 0,
    },
    list: {
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
    },
    right: {
        flex: 1,
        minWidth: 0,
        position: "relative",
    },
    foot: {
        display: "flex",
        justifyContent: "flex-end",
        gap: "0.5rem",
        padding: "0.5rem 0.75rem",
        flexShrink: 0,
    },
    secondary: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
} satisfies StyleSet

type UnderlayTab = "data" | "layer" | "map"
const TABS: UnderlayTab[] = ["data", "layer", "map"]

const matches = (query: string, ...values: (string | null | undefined)[]) => {
    const q = query.trim().toLowerCase()
    return !q || values.some(v => v?.toLowerCase().includes(q))
}

const sameChoice = (a: SqlUnderlay, b: SqlUnderlay | null) => !!b && a.kind === b.kind
    && (a.kind === "table" ? a.item.uid === (b as typeof a).item.uid : a.uid === (b as typeof a).uid)

const tabOf = (c: SqlUnderlay | null): UnderlayTab => c?.kind === "table" ? "data" : c?.kind === "layer" ? "layer" : "map"

/**
 * Window to pick one underlay. The item clicked in the left list is drawn on the right map (zoomed to it); "Show underneath" confirms.
 * With nothing selected it opens on the map tab. Tables without a geometry column cannot be picked.
 */
export const SqlUnderlayDialog = ({ value, layers, tableColor, onClose, onPick }: {
    value: SqlUnderlay | null
    /** Selectable layers (your own layers, the same as the right map's list) */
    layers: Layer[] | undefined
    /** Color for a table underlay */
    tableColor: string
    onClose: () => void
    onPick: (choice: SqlUnderlay) => void
}) => {
    const { sql_underlay: L } = useMainLocale()
    const theme = useTheme()
    const { GetRows, GetFirst } = UseApiManager()
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
    const maps = useMaps()
    const [tab, setTab] = useState<UnderlayTab>(() => tabOf(value))
    const [search, setSearch] = useState("")
    const [picked, setPicked] = useState<SqlUnderlay | null>(value)

    // Position (starts near the center), moved by dragging the header (like the table explorer; react-draggable throws in Vite dev, so not used)
    const [pos, setPos] = useState(() => ({
        left: Math.max(16, (window.innerWidth - DEFAULT_SIZE.width) / 2),
        top: Math.max(16, (window.innerHeight - DEFAULT_SIZE.height) / 3),
    }))
    const grab = useRef<{ dx: number, dy: number } | null>(null)
    const onHeadDown = (e: PointerEvent<HTMLElement>) => {
        if (e.button !== 0 || (e.target as HTMLElement).closest("button")) { return }
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        grab.current = { dx: e.clientX - pos.left, dy: e.clientY - pos.top }
    }
    const onHeadMove = (e: PointerEvent<HTMLElement>) => {
        if (!grab.current) { return }
        setPos({
            left: Math.min(Math.max(e.clientX - grab.current.dx, 0), window.innerWidth - 80),
            top: Math.min(Math.max(e.clientY - grab.current.dy, 0), window.innerHeight - 40),
        })
    }
    const onHeadUp = () => { grab.current = null }
    const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
            e.stopPropagation()
            onClose()
        }
    }

    // Lists (titles are display names; hidden tables are left out, as in the data list by default)
    const tableRows = useMemo(() => (tables.data ?? [])
        .filter(t => !t.is_hidden && matches(search, t.display_name, t.table_name, t.display_group, t.table_schema)), [tables.data, search])
    const layerRows = useMemo(() => (layers ?? []).filter(l => matches(search, l.name, ...l.tags)), [layers, search])
    const mapRows = useMemo(() => (maps.data ?? []).filter(m => matches(search, m.name)), [maps.data, search])
    const loading = tab === "data" ? tables.isPending : tab === "layer" ? !layers : maps.isPending

    // Right map: draws the selection and zooms to it
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const shown = useSqlUnderlayItems(picked, layers)
    const allLayers = useMemo(() => shown.extraLayers.length ? [...(layers ?? []), ...shown.extraLayers] : layers, [layers, shown.extraLayers])
    const userLayers = useOpenMapUserLayers(shown.items, allLayers, tableColor, null, shown.tables)
    const tableExtent = picked?.kind === "table" ? shown.tables.get(picked.item.uid)?.data?.extent : undefined
    const layerExtent = useQuery({
        queryKey: ["layer_extent", picked?.kind === "layer" ? picked.uid : null],
        queryFn: () => GetFirst<LayerExtent>(`layers/${encodeURIComponent((picked as { uid: string }).uid)}/extent`).then(r => r?.extent ?? null),
        enabled: picked?.kind === "layer",
        staleTime: 60_000,
    })
    const docView = picked?.kind === "map" ? shown.doc?.view ?? null : null
    useEffect(() => {
        if (!map) { return }
        if (picked?.kind === "map" && docView) { map.jumpTo(docView) }
        if (picked?.kind === "layer" && layerExtent.data) { FitMapTo(map, layerExtent.data, PREVIEW_FIT) }
        if (picked?.kind === "table" && tableExtent) { FitMapTo(map, tableExtent, PREVIEW_FIT) }
    }, [map, picked, docView, layerExtent.data, tableExtent])

    const row = (key: string, choice: SqlUnderlay | null, icon: ReactNode, primary: string, secondary: string, reason: string | null = null) => (
        <Tooltip key={key} title={reason ?? ""} placement="top-start">
            <span>
                <ListItemButton
                    disabled={!choice}
                    selected={!!choice && sameChoice(choice, picked)}
                    onClick={() => choice && setPicked(choice)}
                    onDoubleClick={() => choice && onPick(choice)}
                    sx={{ gap: 1, py: 0.25 }}
                >
                    <ListItemIcon sx={{ minWidth: 0 }}>{icon}</ListItemIcon>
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

    return (
        <Portal>
            <Paper
                elevation={8}
                role="dialog"
                aria-label={L.title}
                onKeyDown={onKeyDown}
                style={{ ...styles.paper, ...pos, ...DEFAULT_SIZE, zIndex: theme.zIndex.modal - 1 }}
            >
                <Box style={styles.head} onPointerDown={onHeadDown} onPointerMove={onHeadMove} onPointerUp={onHeadUp} onPointerCancel={onHeadUp} sx={{ borderBottom: 1, borderColor: "divider" }}>
                    <Typography variant="subtitle2" sx={{ flex: 1 }}>{L.title}</Typography>
                    <IconButton size="small" aria-label={L.cancel} onClick={onClose}><Icon.Close fontSize="small" /></IconButton>
                </Box>
                <Box style={styles.body}>
                    <Box style={styles.left} sx={{ borderRight: 1, borderColor: "divider" }}>
                        <Tabs value={tab} onChange={(_e, v: UnderlayTab) => { if (TABS.includes(v)) { setTab(v) } }} variant="fullWidth" sx={{ minHeight: 36, borderBottom: 1, borderColor: "divider" }}>
                            {TABS.map(t => <Tab key={t} value={t} label={L.tabs[t]} sx={{ minHeight: 36, py: 0 }} />)}
                        </Tabs>
                        <Box style={styles.search}>
                            <SearchField placeholder={L.search} value={search} onChange={setSearch} />
                        </Box>
                        {loading && <LinearProgress />}
                        <Box style={styles.list}>
                            <List dense disablePadding>
                                {tab === "data" && tableRows.map(t => {
                                    const choice = tableUnderlay(t, tableColor)
                                    const geom = previewGeomColumn(t)
                                    const kind = t.geom_columns?.find(g => g.name === geom)?.geom_type ?? null
                                    return row(t.uid, choice, <GeomAvatar color={null} geomType={kind} none={!geom} size={24} />, t.display_name || t.table_name,
                                        [`${t.table_schema}.${t.table_name}`, t.display_group].filter(Boolean).join(" · "), choice ? null : L.no_geometry)
                                })}
                                {tab === "layer" && layerRows.map(l => row(
                                    l.uid, { kind: "layer", uid: l.uid, name: l.name },
                                    <LayerSymbol symbol={layerSymbolOf(l.style, l.geom_type)} color={l.color} geomType={l.geom_type} size={24} />,
                                    l.name, l.tags.join(" · "),
                                ))}
                                {tab === "map" && mapRows.map(m => row(
                                    m.uid, { kind: "map", uid: m.uid, name: m.name }, <Icon.Map fontSize="small" />, m.name, L.layer_count.replace("{n}", m.layer_count.toLocaleString()),
                                ))}
                            </List>
                            {!loading && (tab === "data" ? !tableRows.length : tab === "layer" ? !layerRows.length : !mapRows.length && !!search.trim()) && (
                                <Typography variant="body2" sx={{ color: "text.secondary", textAlign: "center", py: 4 }}>{L.no_match}</Typography>
                            )}
                        </Box>
                    </Box>
                    <Box style={styles.right}>
                        <MapView purpose="view" userLayers={userLayers} onMapChange={setMap} />
                    </Box>
                </Box>
                <Box style={styles.foot} sx={{ borderTop: 1, borderColor: "divider" }}>
                    <Button onClick={onClose}>{L.cancel}</Button>
                    <Button variant="contained" disableElevation disabled={!picked} onClick={() => picked && onPick(picked)}>{L.pick}</Button>
                </Box>
            </Paper>
        </Portal>
    )
}
