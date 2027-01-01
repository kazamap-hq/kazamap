import { useLocaleKey, useMainLocale } from "@_src/locales/helper"
import UseApiManager from "@_manager/api"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Breadcrumbs, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, InputAdornment, Link, List, ListItemButton, ListItemText, TextField, Typography } from "@mui/material"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import type * as maplibregl from "maplibre-gl"
import { useEffect, useMemo, useRef, useState } from "react"
import { MapView } from "./index"
import { FitMapTo } from "./utils"
import { DEFAULT_ZOOM, RANK_ZOOM, SOURCE_ID, type Shape, applyShape } from "./search_shape"
import type { SearchRow } from "./search"

// "Browse by division" dialog of the search box. Free text is hard to interpret, so the user picks from the top level and digs down.
// Left: the list of the current level (a word filter above it, and the path so far above that). Right: a map showing the outline or point of the chosen row.
// - The list is GET /geocode/tree (Japan: prefecture -> city -> ward -> town; US: state -> county -> county subdivision; town level exists only when built). The filter is a partial match on the name itself.
// - Clicking a row chooses it (shown on the map) and, if there is a lower level, goes into it. "Go here" fits the main map.

const DEBOUNCE_MS = 250
const TREE_LIMIT = 1000

const styles = {
    body: {
        display: "flex",
        gap: "12px",
        flexWrap: "wrap",
        height: "70vh",
        minHeight: 0,
        padding: 0,
    },
    left: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 320px",
        maxWidth: "420px",
        minWidth: "260px",
        minHeight: 0,
        // In a wrapping layout the row height grows to the contents (the whole list) and the right map gets the same height, so its center ends up out of sight. Cap it at the frame height and scroll inside the list
        maxHeight: "100%",
        gap: "8px",
        boxSizing: "border-box",
        // Same inset as the dialog title
        paddingLeft: "24px",
    },
    list: {
        flex: 1,
        overflowY: "auto",
        minHeight: 0,
        padding: 0,
        // Cancel the padding of the rows (16px), so that their text lines up with the title and the filter
        marginLeft: "-16px",
    },
    right: {
        position: "relative",
        flex: "2 1 360px",
        minHeight: "260px",
    },
    // Fit the map height to the frame (fill the frame)
    mapFill: {
        position: "absolute",
        inset: 0,
    },
} satisfies StyleSet

interface TreeNode {
    kind: "master" | "place"
    master?: string
    level: string
    level_label?: string
    rank?: string
    code: string
    label: string
    full: string
    lng: number
    lat: number
    bbox: [number, number, number, number] | null
    has_children: boolean
}

const toSearchRow = (n: TreeNode): SearchRow => ({
    kind: n.kind, label: n.full, level: n.level, level_label: n.level_label, rank: n.rank, lng: n.lng, lat: n.lat, bbox: n.bbox, master: n.master, code: n.code,
})

/** Dialog to browse divisions as a tree. onPick receives the row to go to on the main map */
export const MapSearchTree = ({ onClose, onPick }: { onClose: () => void, onPick: (row: SearchRow) => void }) => {
    const { map: { search: { tree: L } } } = useMainLocale()
    const locale = useLocaleKey()
    const { GetRows, GetFirst } = UseApiManager()
    // Path (from the top level to the current row). Empty means the top level list
    const [path, setPath] = useState<TreeNode[]>([])
    const [selected, setSelected] = useState<TreeNode | null>(null)
    const [text, setText] = useState("")
    const [debounced, setDebounced] = useState("")
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const marker = useRef<maplibregl.Marker | null>(null)
    const picked = useRef(0)
    const listRef = useRef<HTMLUListElement>(null)

    useEffect(() => {
        const timer = window.setTimeout(() => setDebounced(text.trim()), DEBOUNCE_MS)
        return () => window.clearTimeout(timer)
    }, [text])

    const parent = path.at(-1) ?? null
    const list = useQuery({
        queryKey: ["geocode", "tree", parent?.master ?? "", parent?.code ?? "", debounced, locale],
        queryFn: () => GetRows<TreeNode>("geocode/tree", { master: parent?.master, code: parent?.code, q: debounced || undefined, locale }),
        staleTime: 60_000,
        placeholderData: keepPreviousData,
    })
    const rows = list.data ?? []
    const pending = text.trim() !== debounced || list.isFetching

    // Show the chosen row on the map (the outline for a master, a point for a town). The outline is added when fetched, and re-added when the style is replaced (e.g. the basemap changes)
    const [outline, setOutline] = useState<{ key: string, geometry: GeoJSON.Geometry } | null>(null)
    const selectedKey = selected ? `${selected.master ?? ""}:${selected.level}:${selected.code}` : ""
    useEffect(() => {
        if (!map || !selected) { return }
        if (selected.bbox) {
            FitMapTo(map, selected.bbox, { padding: 40, maxZoom: 16, duration: 400 })
        } else {
            map.flyTo({ center: [selected.lng, selected.lat], zoom: selected.rank ? RANK_ZOOM[selected.rank] ?? DEFAULT_ZOOM : DEFAULT_ZOOM, duration: 400 })
        }
    }, [map, selected])
    useEffect(() => {
        if (!selected || selected.kind !== "master" || !selected.master) { return }
        const mine = ++picked.current
        void GetFirst<{ geometry: GeoJSON.Geometry | null }>("geocode/outline", { master: selected.master, level: selected.level, code: selected.code })
            .then(res => { if (picked.current === mine && res?.geometry) { setOutline({ key: selectedKey, geometry: res.geometry }) } })
            .catch(e => console.warn("MAP_SEARCH_TREE_OUTLINE", e))
    }, [selected, selectedKey, GetFirst])
    const shape = useMemo<Shape | null>(() => {
        if (!selected) { return null }
        const geometry = outline?.key === selectedKey ? outline.geometry : null
        return { point: geometry || (selected.kind === "master" && selected.bbox) ? null : [selected.lng, selected.lat], outline: geometry }
    }, [selected, selectedKey, outline])
    useEffect(() => {
        if (!map) { return }
        applyShape(map, shape, marker)
        const again = () => { if (shape?.outline && !map.getSource(SOURCE_ID)) { applyShape(map, shape, marker) } }
        map.on("styledata", again)
        map.on("idle", again)
        return () => { map.off("styledata", again); map.off("idle", again) }
    }, [map, shape])
    useEffect(() => () => { marker.current?.remove(); marker.current = null }, [map])

    const choose = (n: TreeNode) => {
        setSelected(n)
        if (n.has_children) {
            listRef.current?.scrollTo({ top: 0 })
            setPath(p => [...p, n])
            setText("")
            setDebounced("")
        }
    }
    const goTo = (depth: number) => {
        listRef.current?.scrollTo({ top: 0 })
        setPath(p => p.slice(0, depth))
        setSelected(depth === 0 ? null : path[depth - 1])
        setText("")
        setDebounced("")
    }

    return (
        <Dialog open onClose={onClose} fullWidth maxWidth="lg">
            <DialogTitle sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                {L.title}
                <IconButton size="small" onClick={onClose} aria-label={L.close}><Icon.Close fontSize="small" /></IconButton>
            </DialogTitle>
            <DialogContent style={styles.body}>
                <Box style={styles.left}>
                    <Breadcrumbs separator={<Icon.Forward fontSize="small" />} maxItems={4}>
                        {[{ label: L.root }, ...path].map((n, i, all) => i === all.length - 1
                            ? <Typography key={i} variant="body2" color="text.primary">{n.label}</Typography>
                            : <Link key={i} component="button" variant="body2" underline="hover" onClick={() => goTo(i)}>{n.label}</Link>)}
                    </Breadcrumbs>
                    <TextField
                        size="small"
                        fullWidth
                        value={text}
                        placeholder={L.filter}
                        onChange={e => setText(e.target.value)}
                        slotProps={{
                            input: {
                                startAdornment: <InputAdornment position="start"><Icon.Search fontSize="small" /></InputAdornment>,
                                endAdornment: pending ? <InputAdornment position="end"><CircularProgress size={16} /></InputAdornment> : undefined,
                            },
                            htmlInput: { maxLength: 256, "aria-label": L.filter },
                        }}
                    />
                    <List dense style={styles.list} ref={listRef}>
                        {rows.map(n => (
                            <ListItemButton key={`${n.kind}:${n.master ?? ""}:${n.code}`} selected={selected?.code === n.code && selected.kind === n.kind && selected.master === n.master} onClick={() => choose(n)}>
                                <ListItemText primary={n.label} secondary={n.level_label ?? n.level} slotProps={{ primary: { noWrap: true }, secondary: { noWrap: true } }} />
                                {n.has_children && <Icon.Forward fontSize="small" />}
                            </ListItemButton>
                        ))}
                        {!pending && rows.length === 0 && !list.isError && <Typography variant="body2" sx={{ color: "text.secondary", px: 2, py: 1 }}>{parent && !debounced ? L.town_hint : L.empty}</Typography>}
                        {list.isError && <Typography variant="body2" sx={{ color: "error.main", px: 2, py: 1 }}>{L.failed}</Typography>}
                        {rows.length >= TREE_LIMIT && <Typography variant="caption" sx={{ color: "text.secondary", px: 2, py: 1, display: "block" }}>{L.truncated.replace("{count}", String(TREE_LIMIT))}</Typography>}
                    </List>
                </Box>
                <Box style={styles.right}>
                    <Box style={styles.mapFill}><MapView purpose="view" onMapChange={setMap} /></Box>
                </Box>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{L.close}</Button>
                <Button variant="contained" disabled={!selected} onClick={() => selected && onPick(toSearchRow(selected))}>{L.go}</Button>
            </DialogActions>
        </Dialog>
    )
}
