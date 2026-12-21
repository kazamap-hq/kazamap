import { SearchField } from "@_src/components/search_field"
import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, Checkbox, Dialog, DialogActions, DialogTitle, LinearProgress, List, ListItemButton, ListItemIcon, ListItemText, Paper, Typography } from "@mui/material"
import type * as maplibregl from "maplibre-gl"
import { useEffect, useMemo, useState } from "react"
import type { MapAddTarget } from "./add_to_map_menu"
import { LayerSymbol } from "./map/legend_symbol"
import { layerSymbolOf } from "./map/legend_symbols"
import { useLayers, useMapColors } from "./map/utils"
import { MapView } from "./map"
import { type OpenMapItem, docItems, useMapDoc, useMaps, usePeekExtraLayers, useOpenMapUserLayers } from "./map/open_map"

// Dialog opened from the button next to the search field of the add-to-map popover (add_to_map_menu.tsx).
// Left: the maps that can be added to (same candidates and order as the popover). Right: the clicked map (its saved version, same as the row preview in the list).
// The legend of the right map shows layer names with checkboxes to toggle them (only inside this dialog; nothing is written to the map).
// Footer: "New map" on the left (same as in the popover: creates an untitled map and adds to it), "Add to map" on the right (adds to the selected map).

const styles = {
    body: {
        display: "flex",
        height: "min(640px, 75vh)",
        minHeight: 0,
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
    // The map buttons are at the top right and the attribution at the bottom right, so the legend goes to the top left
    legend: {
        position: "absolute",
        top: "10px",
        insetInlineStart: "10px",
        zIndex: 2,
        maxWidth: "260px",
        maxHeight: "calc(100% - 20px)",
        overflowY: "auto",
        padding: "0.25rem 0.5rem 0.25rem 0.25rem",
    },
    legendItem: {
        display: "flex",
        alignItems: "center",
        gap: "0.375rem",
        cursor: "pointer",
        userSelect: "none",
    },
    legendLabel: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    message: {
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        pointerEvents: "none",
        zIndex: 2,
    },
} satisfies StyleSet

type SavedTarget = Extract<MapAddTarget, { kind: "saved" }>

/** Dialog to pick the map to add to while looking at it. onPick is called with the choice; onClose when cancelled. */
export const AddToMapDialog = ({ targets, onPick, onClose }: {
    targets: readonly MapAddTarget[]
    onPick: (target: MapAddTarget) => void
    onClose: () => void
}) => {
    const { data: { row: L } } = useMainLocale()
    const maps = useMemo(() => targets.flatMap(t => t.kind === "new" ? [] : [t]), [targets])
    const hasNew = targets.some(t => t.kind === "new")
    const summaries = useMaps()
    const layerCount = useMemo(() => new Map((summaries.data ?? []).map(m => [m.uid, m.layer_count])), [summaries.data])
    const [search, setSearch] = useState("")
    const shown = useMemo(() => {
        const q = search.trim().toLowerCase()
        return q ? maps.filter(m => m.name.toLowerCase().includes(q)) : maps
    }, [maps, search])
    // Select the first map of the list (most recently updated) at first, so the right map shows up at once
    const [picked, setPicked] = useState<SavedTarget | null>(() => maps[0] ?? null)

    // Right map: the saved version of the picked map. The legend checkboxes only toggle visibility inside this dialog (per map and per layer)
    const doc = useMapDoc(picked?.uid ?? null)
    const layers = useLayers()
    const extra = usePeekExtraLayers(doc.data ?? null, layers.data)
    const allLayers = useMemo(() => extra.length ? [...(layers.data ?? []), ...extra] : layers.data, [layers.data, extra])
    const [visibility, setVisibility] = useState<ReadonlyMap<string, boolean>>(() => new Map())
    const visKey = (layerUid: string) => `${picked?.uid ?? ""}\n${layerUid}`
    const items = useMemo<OpenMapItem[]>(() => {
        if (!doc.data) { return [] }
        const uid = doc.data.uid
        return docItems(doc.data).map(i => ({ ...i, visible: visibility.get(`${uid}\n${i.uid}`) ?? i.visible }))
    }, [doc.data, visibility])
    const tableColor = useMapColors().table
    const userLayers = useOpenMapUserLayers(items, allLayers, tableColor)
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const view = doc.data?.view ?? null
    useEffect(() => {
        if (map && view) { map.jumpTo(view) }
    }, [map, view])

    // Legend: in the order of the item list (layers that cannot be read are not shown)
    const legend = useMemo(() => {
        const byUid = new Map((allLayers ?? []).map(l => [l.uid, l]))
        return items.flatMap(i => {
            if (i.kind !== "layer") { return [] }
            const layer = byUid.get(i.uid)
            return layer ? [{ item: i, layer }] : []
        })
    }, [items, allLayers])
    const toggle = (layerUid: string, visible: boolean) => setVisibility(prev => new Map(prev).set(visKey(layerUid), visible))

    const loading = !!picked && (doc.isPending || layers.isPending)

    return (
        <Dialog open onClose={onClose} maxWidth="lg" fullWidth>
            <DialogTitle sx={{ py: 1.5, borderBottom: 1, borderColor: "divider" }}>{L.add_dialog_title}</DialogTitle>
            <Box style={styles.body}>
                <Box style={styles.left} sx={{ borderRight: 1, borderColor: "divider" }}>
                    <Box style={styles.search}>
                        <SearchField placeholder={L.add_search} value={search} onChange={setSearch} />
                    </Box>
                    <Box style={styles.list}>
                        <List dense disablePadding>
                            {shown.map(m => {
                                const count = layerCount.get(m.uid)
                                return (
                                    <ListItemButton
                                        key={m.uid}
                                        selected={picked?.uid === m.uid}
                                        onClick={() => setPicked(m)}
                                        onDoubleClick={() => onPick(m)}
                                        sx={{ gap: 1, py: 0.25 }}
                                    >
                                        <ListItemIcon sx={{ minWidth: 0 }}><Icon.Map fontSize="small" /></ListItemIcon>
                                        <ListItemText
                                            primary={m.name}
                                            secondary={count === undefined ? null : L.add_dialog_layer_count.replace("{n}", count.toLocaleString())}
                                            slotProps={{ primary: { noWrap: true } }}
                                            sx={{ minWidth: 0 }}
                                        />
                                    </ListItemButton>
                                )
                            })}
                        </List>
                        {shown.length === 0 && (
                            <Typography variant="body2" sx={{ color: "text.secondary", textAlign: "center", py: 4 }}>
                                {maps.length ? L.add_no_match : L.add_no_maps}
                            </Typography>
                        )}
                    </Box>
                </Box>
                <Box style={styles.right}>
                    {loading && <LinearProgress sx={{ position: "absolute", top: 0, left: 0, right: 0, zIndex: 3 }} />}
                    <MapView purpose="view" userLayers={userLayers} onMapChange={setMap} basemap={doc.data?.basemap ?? null} />
                    {legend.length > 0 && (
                        <Paper elevation={2} style={styles.legend} aria-label={L.add_dialog_legend}>
                            {legend.map(({ item, layer }) => (
                                <Box key={item.uid} component="label" style={styles.legendItem}>
                                    <Checkbox size="small" checked={item.visible} onChange={e => toggle(item.uid, e.target.checked)} sx={{ p: 0.5 }} />
                                    <LayerSymbol
                                        symbol={layerSymbolOf(item.kind === "layer" ? item.style ?? layer.style : layer.style, layer.geom_type)}
                                        color={layer.color}
                                        geomType={layer.geom_type}
                                        size={18}
                                        dimmed={!item.visible}
                                    />
                                    <Typography variant="body2" style={styles.legendLabel} sx={{ color: item.visible ? "text.primary" : "text.disabled" }}>{layer.name}</Typography>
                                </Box>
                            ))}
                        </Paper>
                    )}
                    {!loading && (!picked || (doc.data && !legend.length)) && (
                        <Box style={styles.message}>
                            <Paper elevation={2} sx={{ px: 2, py: 1 }}>
                                <Typography variant="body2" sx={{ color: "text.secondary" }}>{picked ? L.add_dialog_empty_map : L.add_dialog_pick}</Typography>
                            </Paper>
                        </Box>
                    )}
                </Box>
            </Box>
            <DialogActions sx={{ borderTop: 1, borderColor: "divider" }}>
                {hasNew && <Button startIcon={<Icon.Add />} onClick={() => onPick({ kind: "new" })}>{L.add_dialog_new}</Button>}
                <Box sx={{ flex: 1 }} />
                <Button onClick={onClose}>{L.add_dialog_cancel}</Button>
                <Button variant="contained" disableElevation disabled={!picked} onClick={() => picked && onPick(picked)}>{L.add_dialog_add}</Button>
            </DialogActions>
        </Dialog>
    )
}
