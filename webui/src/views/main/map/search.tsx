import { useLocaleKey, useMainLocale } from "@_src/locales/helper"
import UseApiManager from "@_manager/api"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Badge, Box, CircularProgress, IconButton, InputAdornment, List, ListItemButton, ListItemText, Paper, TextField, Tooltip, Typography } from "@mui/material"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { ParseCoordinateQuery } from "kazamap-shared/helpers/coordinate_query"
import type * as maplibregl from "maplibre-gl"
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { FitMapTo } from "./utils"
import { COORDINATE_ZOOM, DEFAULT_ZOOM, RANK_ZOOM, SOURCE_ID, type Shape, applyShape } from "./search_shape"
import { MapSearchTree } from "./search_tree"

// Search box of the map: the magnifier at the top left stretches sideways into an input field.
// - Addresses, place names and lat/lon (GET /geocode/search). Lat/lon is also parsed on the screen: when it parses, it is shown as the first row at once without calling the api.
//   By default only master names (down to city level) are searched; town and block level need imported reference data (SearchPlaces in the api). The call is made after typing stops (DEBOUNCE_MS).
// - Choosing a result fits the map to its bbox if it has one; a point-only result zooms according to the precision rank. A master region gets a faint outline
//   (GET /geocode/outline, a simplified shape) and a point result gets a temporary marker. There is one fit target per map (kept until the next choice or until cleared with the x).
// - Moving the map while it is open does not close it; Esc closes it (the shape stays after closing; clearing the input with the x removes the shape too).
// - The outline and marker are added directly to the map, not mixed into the style (re-added on styledata after setStyle, e.g. when the basemap changes).

/** Name search (SearchPlaces in the api) is not available yet and is not called; only coordinate input works. Keep in step with NAME_SEARCH_ENABLED in the api */
const NAME_SEARCH_ENABLED = false
const DEBOUNCE_MS = 250
const MAX_QUERY = 256
const styles = {
    root: {
        position: "absolute",
        top: "10px",
        insetInlineStart: "10px",
        zIndex: 3,
        // Do not cover the zoom / compass column at the top right (29px wide + 10px margin) when the map is narrow (narrow screen, or the left list is wide in English)
        maxWidth: "calc(100% - 60px)",
    },
    panel: {
        width: "360px",
        maxWidth: "100%",
        overflow: "hidden",
    },
    list: {
        maxHeight: "50vh",
        overflowY: "auto",
        padding: 0,
    },
    note: {
        padding: "0.5rem 0.75rem",
    },
} satisfies StyleSet

/** One search result row */
export interface SearchRow {
    kind: "coordinate" | "place" | "master"
    label: string
    level: string
    level_label?: string
    rank?: string
    lng: number
    lat: number
    bbox: [number, number, number, number] | null
    master?: string
    code?: string
}

/**
 * Magnifier at the top left and the input field. Not shown without a map.
 * tree=false hides the tree button (basemap trial display: in setup the user is not signed in yet, so the region master cannot be read from the api).
 */
export const MapSearch = ({ map, tree = true }: { map: maplibregl.Map | null, tree?: boolean }) => {
    const { map: { search: L } } = useMainLocale()
    const locale = useLocaleKey()
    const { GetRows, GetFirst } = UseApiManager()
    const [open, setOpen] = useState(false)
    const [text, setText] = useState("")
    const [debounced, setDebounced] = useState("")
    const [active, setActive] = useState(0)
    const [shape, setShape] = useState<Shape | null>(null)
    const [treeOpen, setTreeOpen] = useState(false)
    // After choosing in the tree, only the coordinates are put in the input and the candidate list is not shown (so the meaning of the x is clear). Editing the input returns to the list
    const [quiet, setQuiet] = useState(false)
    const marker = useRef<maplibregl.Marker | null>(null)
    // Only the outline requested last is used
    const picked = useRef(0)
    const inputRef = useRef<HTMLInputElement>(null)

    useEffect(() => {
        const timer = window.setTimeout(() => setDebounced(text.trim()), DEBOUNCE_MS)
        return () => window.clearTimeout(timer)
    }, [text])

    const query = text.trim().slice(0, MAX_QUERY)
    const coordinate = useMemo(() => query ? ParseCoordinateQuery(query) : null, [query])
    const settled = debounced === text.trim()
    const search = useQuery({
        queryKey: ["geocode", "search", debounced.slice(0, MAX_QUERY), locale],
        queryFn: () => GetRows<SearchRow>("geocode/search", { q: debounced.slice(0, MAX_QUERY), locale }),
        enabled: NAME_SEARCH_ENABLED && open && !!debounced && !ParseCoordinateQuery(debounced.slice(0, MAX_QUERY)),
        staleTime: 60_000,
        placeholderData: keepPreviousData,
    })
    const rows = useMemo<SearchRow[]>(() => {
        if (!query) { return [] }
        if (coordinate) {
            return [{ kind: "coordinate", label: `${+coordinate.lat.toFixed(6)}, ${+coordinate.lng.toFixed(6)}`, level: "point", lng: coordinate.lng, lat: coordinate.lat, bbox: null }]
        }
        return search.data ?? []
    }, [query, coordinate, search.data])
    // Back to the first row when the rows change (updated during render, not inside an effect; react-hooks/set-state-in-effect)
    const [activeRows, setActiveRows] = useState(rows)
    if (activeRows !== rows) {
        setActiveRows(rows)
        setActive(0)
    }

    // Reflect the shape on the map (re-added when the style is replaced, e.g. the basemap changes)
    useEffect(() => {
        if (!map) { return }
        applyShape(map, shape, marker)
        const again = () => { if (shape?.outline && !map.getSource(SOURCE_ID)) { applyShape(map, shape, marker) } }
        map.on("styledata", again)
        map.on("idle", again)
        return () => { map.off("styledata", again); map.off("idle", again) }
    }, [map, shape])
    // Do not leave the marker behind when the map is recreated or the screen is left
    useEffect(() => () => { marker.current?.remove(); marker.current = null }, [map])

    const pick = useCallback(async (row: SearchRow) => {
        if (!map) { return }
        const mine = ++picked.current
        if (row.bbox) {
            FitMapTo(map, row.bbox, { padding: 40, maxZoom: 16, duration: 600 })
        } else {
            const zoom = row.kind === "coordinate" ? Math.max(map.getZoom(), COORDINATE_ZOOM) : row.rank ? RANK_ZOOM[row.rank] ?? DEFAULT_ZOOM : row.master ? 10 : DEFAULT_ZOOM
            map.flyTo({ center: [row.lng, row.lat], zoom, duration: 600 })
        }
        const withPoint: Shape = { point: row.master && row.bbox ? null : [row.lng, row.lat], outline: null }
        setShape(withPoint)
        if (row.kind !== "master" || !row.master || !row.code) { return }
        try {
            const res = await GetFirst<{ geometry: GeoJSON.Geometry | null }>("geocode/outline", { master: row.master, level: row.level, code: row.code })
            if (picked.current === mine && res?.geometry) { setShape({ point: null, outline: res.geometry }) }
        } catch (e) {
            // The fit is already done even if the outline cannot be fetched (the point marker stays)
            console.warn("MAP_SEARCH_OUTLINE", e)
        }
    }, [map, GetFirst])

    const close = () => setOpen(false)
    const clear = () => {
        picked.current++
        setText("")
        setDebounced("")
        setQuiet(false)
        setShape(null)
        inputRef.current?.focus()
    }
    const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
            e.stopPropagation()
            close()
        } else if (e.key === "ArrowDown" && rows.length) {
            e.preventDefault()
            setActive(i => (i + 1) % rows.length)
        } else if (e.key === "ArrowUp" && rows.length) {
            e.preventDefault()
            setActive(i => (i - 1 + rows.length) % rows.length)
        } else if (e.key === "Enter" && !e.nativeEvent.isComposing && rows[active]) {
            e.preventDefault()
            void pick(rows[active])
        }
    }

    if (!map) { return null }
    if (!open) {
        return (
            <Box style={styles.root}>
                <Tooltip title={L.button} placement="right">
                    <IconButton
                        size="small"
                        onClick={() => setOpen(true)}
                        sx={{ bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                        aria-label={L.button}
                    >
                        <Badge variant="dot" color="primary" invisible={!shape}>
                            <Icon.Search fontSize="small" />
                        </Badge>
                    </IconButton>
                </Tooltip>
            </Box>
        )
    }
    const pending = !coordinate && !!query && (!settled || search.isFetching)
    return (
        <Box style={styles.root}>
            <Paper elevation={3} style={styles.panel} role="search">
                <TextField
                    autoFocus
                    fullWidth
                    size="small"
                    value={text}
                    inputRef={inputRef}
                    placeholder={L.placeholder}
                    onChange={e => { setQuiet(false); setText(e.target.value) }}
                    onKeyDown={onKeyDown}
                    slotProps={{
                        htmlInput: { maxLength: MAX_QUERY, "aria-label": L.button },
                        input: {
                            // The left magnifier closes it (Esc too). The right x clears the input and the shape
                            startAdornment: (
                                <InputAdornment position="start">
                                    <IconButton size="small" edge="start" onClick={close} aria-label={L.close}><Icon.Search fontSize="small" /></IconButton>
                                </InputAdornment>
                            ),
                            endAdornment: (
                                <InputAdornment position="end">
                                    {pending && <CircularProgress size={16} />}
                                    {tree && <Tooltip title={L.tree.button}><IconButton size="small" onClick={() => setTreeOpen(true)} aria-label={L.tree.button}><Icon.SchemaTree fontSize="small" /></IconButton></Tooltip>}
                                    {(text || shape) && <IconButton size="small" edge="end" onClick={clear} aria-label={L.clear}><Icon.Close fontSize="small" /></IconButton>}
                                </InputAdornment>
                            ),
                        },
                    }}
                    sx={{ "& fieldset": { border: "none" } }}
                />
                {query && !quiet && (
                    <List dense style={styles.list}>
                        {rows.map((r, i) => (
                            <ListItemButton key={`${r.kind}:${r.master ?? ""}:${r.code ?? ""}:${r.label}`} selected={i === active} onClick={() => void pick(r)} onMouseEnter={() => setActive(i)}>
                                <ListItemText
                                    primary={r.label}
                                    secondary={r.kind === "coordinate" ? L.coordinate : r.level_label ?? r.level}
                                    slotProps={{ primary: { noWrap: true }, secondary: { noWrap: true } }}
                                />
                            </ListItemButton>
                        ))}
                        {!pending && rows.length === 0 && !search.isError && (
                            <Typography variant="body2" sx={{ color: "text.secondary" }} style={styles.note}>{L.none}</Typography>
                        )}
                        {search.isError && <Typography variant="body2" sx={{ color: "error.main" }} style={styles.note}>{L.failed}</Typography>}
                    </List>
                )}
            </Paper>
            {treeOpen && <MapSearchTree onClose={() => setTreeOpen(false)} onPick={row => { setTreeOpen(false); const c = `${+row.lat.toFixed(6)}, ${+row.lng.toFixed(6)}`; setQuiet(true); setText(c); setDebounced(c); void pick(row) }} />}
        </Box>
    )
}
