import { useMainLocale, useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import UseApiManager from "@_manager/api"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Autocomplete,
    Badge,
    Box,
    Button,
    IconButton,
    LinearProgress,
    MenuItem,
    Popover,
    Slider,
    Stack,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import { useQueryClient } from "@tanstack/react-query"
import type { Layer } from "kazamap-shared/types/layers"
import type { RasterRecord } from "kazamap-shared/types/raster"
import type { TableListItem } from "kazamap-shared/types/tables"
import { useMemo, useState } from "react"
import { OVERLAY_COLORS, OVERLAY_MAX, type OverlayItem, type OverlayKind, type ResolvedOverlay, overlayKey } from "./overlay_state"
import { isDrawable } from "./map/open_map"
import { FitBoundsOf } from "kazamap-shared/helpers/lonlat_box"

// Button and panel that overlay existing tables, saved layers and imported rasters on a map. The state and the map layers are in overlay_state.ts.
// An imported raster can be deleted from here only by its creator and admin (there is no other list screen for them yet).
// The "surroundings" of the geometry editing screen use the same panel (pass surroundings).

const styles = {
    // Below the basemap switcher (top: 152px in map_view.tsx)
    button: {
        position: "absolute",
        top: "192px",
        insetInlineEnd: "10px",
        zIndex: 2,
    },
    panel: {
        width: "360px",
        maxWidth: "calc(100vw - 32px)",
        maxHeight: "70vh",
        display: "flex",
        flexDirection: "column",
    },
    list: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
    },
    row: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
        padding: "0.5rem 0.75rem",
    },
    rowHead: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.25rem",
        minWidth: 0,
    },
    swatch: {
        width: "22px",
        height: "22px",
        padding: 0,
        border: "none",
        background: "none",
        cursor: "pointer",
        flexShrink: 0,
    },
    label: {
        flex: 1,
        minWidth: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
} satisfies StyleSet

/** Name of a table item per column (the column is not shown when there is only one) */
const tableLabel = (t: TableListItem, column: string) =>
    (t.geom_columns ?? []).length > 1 ? `${t.table_schema}.${t.table_name} · ${column}` : `${t.table_schema}.${t.table_name}`

interface Option {
    kind: OverlayKind
    uid: string
    /** Geometry column of a table (null means the first column; always set for surroundings, whose choices are per column) */
    geom_column: string | null
    label: string
    group: string
}

/** What is passed when used as the "surroundings" of the geometry editing screen */
export interface OverlaySurroundings {
    /** The column being edited (only this column is removed from the choices among the exclude table; it is shown as self below) */
    column: string
    /** The column being edited of the same table (shown at the top of the list as a row that cannot be removed) */
    self: { label: string, color: string, visible: boolean, snap: boolean }
    onSelfChange: (patch: { visible?: boolean, snap?: boolean }) => void
}

/** Switch for using it as a snap source (what is not shown cannot be snapped to) */
const SnapToggle = ({ snap, visible, onChange }: { snap: boolean, visible: boolean, onChange: (snap: boolean) => void }) => {
    const { map: { overlay: L } } = useMainLocale()
    const on = snap && visible
    return (
        <Tooltip title={on ? L.snap_off : L.snap_on}>
            <span>
                <IconButton size="small" disabled={!visible} aria-pressed={on} aria-label={L.snap} onClick={() => onChange(!snap)}>
                    {on ? <Icon.SnapSource fontSize="small" color="primary" /> : <Icon.SnapSource fontSize="small" sx={{ opacity: 0.5 }} />}
                </IconButton>
            </span>
        </Tooltip>
    )
}

/**
 * Button and panel to choose what to overlay (put in the children of MapView).
 * onFit: when "Show this extent" is pressed on something with a known extent (a table).
 * openMapLayers: uids of the layers shown in the open map. When passed, a button to overlay them all at once is shown (a copy at that moment).
 * surroundings: use it as the "surroundings" of the geometry editing screen (tables are chosen per column, each item has a snap switch, raster deletion is not shown).
 */
export const OverlayControl = ({ items, onChange, overlays, tables, savedLayers, rasters, exclude, onFit, openMapLayers, surroundings }: {
    items: OverlayItem[]
    onChange: (items: OverlayItem[]) => void
    overlays: ResolvedOverlay[]
    tables: TableListItem[] | undefined
    savedLayers: Layer[] | undefined
    rasters: RasterRecord[] | undefined
    exclude?: string | null
    onFit?: (extent: [number, number, number, number]) => void
    openMapLayers?: readonly string[]
    surroundings?: OverlaySurroundings
}) => {
    const { map: { overlay: L } } = useMainLocale()
    const { map: LM } = useTableLocale()
    const { Delete } = UseApiManager()
    const queryClient = useQueryClient()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    /** uid of the raster whose deletion is being confirmed */
    const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
    const [deleteError, setDeleteError] = useState<string | null>(null)

    const options = useMemo<Option[]>(() => {
        const added = new Set(items.map(overlayKey))
        const tableOptions = surroundings
            // Surroundings: choices per column (the open table can be chosen too, unless it is the column being edited)
            ? (tables ?? []).flatMap(t => (t.geom_columns ?? [])
                .filter(g => !(t.uid === exclude && g.name === surroundings.column) && !added.has(overlayKey({ kind: "table", uid: t.uid, geom_column: g.name })))
                .map((g): Option => ({ kind: "table", uid: t.uid, geom_column: g.name, label: tableLabel(t, g.name), group: L.group_tables })))
            : (tables ?? [])
                .filter(t => !_.isEmpty(t.geom_columns) && t.uid !== exclude && !items.some(i => i.kind === "table" && i.uid === t.uid))
                .map((t): Option => ({ kind: "table", uid: t.uid, geom_column: null, label: `${t.table_schema}.${t.table_name}`, group: L.group_tables }))
        return [
            ...tableOptions,
            ...(savedLayers ?? [])
                .filter(l => !added.has(overlayKey({ kind: "layer", uid: l.uid })))
                .map((l): Option => ({ kind: "layer", uid: l.uid, geom_column: null, label: l.name, group: L.group_layers })),
            ...(rasters ?? [])
                .filter(r => !added.has(overlayKey({ kind: "raster", uid: r.uid })))
                .map((r): Option => ({ kind: "raster", uid: r.uid, geom_column: null, label: r.name, group: L.group_rasters })),
        ]
    }, [tables, savedLayers, rasters, items, exclude, surroundings, L])

    /** Adds (up to the maximum; colors are taken from unused ones in order) */
    const addAll = (os: (Pick<Option, "kind" | "uid"> & { geom_column?: string | null })[]) => {
        const next = [...items]
        for (const o of os) {
            if (next.length >= OVERLAY_MAX) { break }
            const used = new Set(next.map(i => i.color))
            const color = OVERLAY_COLORS.find(c => !used.has(c)) ?? OVERLAY_COLORS[next.length % OVERLAY_COLORS.length]
            next.push({
                kind: o.kind, uid: o.uid, geom_column: o.geom_column ?? null, color, opacity: 0.8, visible: true,
                ...(surroundings ? { snap: o.kind !== "raster" } : {}),
            })
        }
        if (next.length !== items.length) { onChange(next) }
    }
    const add = (o: Option | null) => { if (o) { addAll([o]) } }
    // Of the layers in the open map: the user's own layers that are not overlaid yet and can be drawn on the map (layers of others that are not in the list cannot be fetched, so they are skipped).
    // The open map has the top first, while the overlay list has the later-added one in front, so they are added from the bottom.
    const openMapAddable = useMemo(() => {
        const added = new Set(items.map(overlayKey))
        return [...openMapLayers ?? []].reverse()
            .filter(uid => !added.has(overlayKey({ kind: "layer", uid })) && savedLayers?.some(l => l.uid === uid && isDrawable(l)))
            .map(uid => ({ kind: "layer" as const, uid }))
    }, [openMapLayers, items, savedLayers])
    const update = (item: OverlayItem, patch: Partial<OverlayItem>) =>
        onChange(items.map(i => overlayKey(i) === overlayKey(item) ? { ...i, ...patch } : i))
    const remove = (item: OverlayItem) => onChange(items.filter(i => overlayKey(i) !== overlayKey(item)))
    /** Deletes the imported raster itself (DELETE /rasters/:uid) and removes it from the overlay list too */
    const deleteRaster = async (item: OverlayItem) => {
        setDeleteError(null)
        try {
            await Delete(`rasters/${encodeURIComponent(item.uid)}`)
            remove(item)
            setConfirmDelete(null)
            await queryClient.invalidateQueries({ queryKey: ["rasters"] })
        } catch (e) {
            console.error("RASTER_DELETE", e)
            setDeleteError(item.uid)
        }
    }
    const extentOf = (o: ResolvedOverlay) => FitBoundsOf(o.tableLayer?.extent ?? o.raster?.bounds)
    const kindLabel = (kind: OverlayKind) => kind === "table" ? L.kind_table : kind === "raster" ? L.kind_raster : L.kind_layer

    const errorText = (reason: string) => reason === "no_geometry" ? L.no_geometry
        : reason === "table_deleted" ? L.missing
            : reason in LM.errors ? LM.errors[reason as keyof typeof LM.errors] : LM.errors.load_failed
    const shown = overlays.filter(o => o.item.visible).length
    const self = surroundings?.self

    return (
        <>
            <Tooltip title={surroundings ? L.surroundings.button : L.button} placement="left">
                <IconButton
                    size="small"
                    onClick={e => setAnchor(e.currentTarget)}
                    style={styles.button}
                    sx={{ bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                    aria-label={surroundings ? L.surroundings.button : L.button}
                >
                    <Badge badgeContent={shown} color="primary" invisible={shown === 0}>
                        <Icon.OverlayData fontSize="small" />
                    </Badge>
                </IconButton>
            </Tooltip>
            <Popover
                open={!!anchor}
                anchorEl={anchor}
                onClose={() => setAnchor(null)}
                anchorOrigin={{ vertical: "top", horizontal: "left" }}
                transformOrigin={{ vertical: "top", horizontal: "right" }}
            >
                {/* Surroundings: a little wider, so names stay readable with the extra snap buttons */}
                <Box style={surroundings ? { ...styles.panel, width: "420px" } : styles.panel}>
                    <Box sx={{ p: 1.5, pb: 1 }}>
                        <Typography variant="subtitle2">{surroundings ? L.surroundings.title : L.title}</Typography>
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{surroundings ? L.surroundings.hint : L.hint}</Typography>
                        <Autocomplete
                            size="small"
                            sx={{ mt: 1 }}
                            options={options}
                            groupBy={o => o.group}
                            getOptionLabel={o => o.label}
                            getOptionKey={o => overlayKey(o)}
                            value={null}
                            blurOnSelect
                            clearOnBlur
                            disabled={items.length >= OVERLAY_MAX}
                            onChange={(_e, v) => add(v)}
                            noOptionsText={(surroundings ? L.surroundings : L).no_options}
                            renderInput={params => (
                                <TextField
                                    {...params}
                                    placeholder={items.length >= OVERLAY_MAX ? (surroundings ? L.surroundings : L).max.replace("{n}", String(OVERLAY_MAX)) : (surroundings ? L.surroundings : L).add}
                                />
                            )}
                        />
                        {!!openMapLayers?.length && (
                            <Tooltip title={L.add_working_hint}>
                                <span>
                                    <Button
                                        size="small"
                                        startIcon={<Icon.Layer fontSize="small" />}
                                        disabled={!openMapAddable.length || items.length >= OVERLAY_MAX}
                                        onClick={() => addAll(openMapAddable)}
                                        sx={{ mt: 0.5, textTransform: "none" }}
                                    >
                                        {`${L.add_working} (${openMapAddable.length})`}
                                    </Button>
                                </span>
                            </Tooltip>
                        )}
                    </Box>
                    <Box style={styles.list} sx={{ borderTop: 1, borderColor: "divider" }}>
                        {/* Surroundings: the column being edited of the same table (the main layer; frontmost, so at the top; cannot be removed) */}
                        {surroundings && self && (
                            <Box style={styles.row} sx={{ borderBottom: 1, borderColor: "divider" }}>
                                <Box style={styles.rowHead}>
                                    <Box sx={{ bgcolor: self.color, borderRadius: "2px", width: "18px", height: "18px", mx: "2px", flexShrink: 0 }} />
                                    <Typography variant="body2" style={styles.label} title={self.label} sx={{ color: self.visible ? "text.primary" : "text.disabled" }}>
                                        {`${L.surroundings.self} · ${self.label}`}
                                    </Typography>
                                    <SnapToggle snap={self.snap} visible={self.visible} onChange={snap => surroundings.onSelfChange({ snap })} />
                                    <Tooltip title={self.visible ? L.hide : L.show}>
                                        <IconButton size="small" onClick={() => surroundings.onSelfChange({ visible: !self.visible })}>
                                            {self.visible ? <Icon.Show fontSize="small" /> : <Icon.Hidden fontSize="small" />}
                                        </IconButton>
                                    </Tooltip>
                                </Box>
                            </Box>
                        )}
                        {overlays.length === 0 && !surroundings && (
                            <Typography variant="body2" sx={{ color: "text.secondary", p: 1.5 }}>{L.empty}</Typography>
                        )}
                        {/* Things drawn on top (added later) are listed at the top */}
                        {[...overlays].reverse().map(o => {
                            const geoms = o.table?.geom_columns ?? []
                            // Surroundings: a table item is per column, so for a table with several columns the column name is shown too
                            const label = surroundings && o.table && o.item.geom_column ? tableLabel(o.table, o.item.geom_column) : o.label
                            return (
                                <Box key={overlayKey(o.item)} style={styles.row} sx={{ borderBottom: 1, borderColor: "divider" }}>
                                    <Box style={styles.rowHead}>
                                        <Tooltip title={L.color}>
                                            <input
                                                type="color"
                                                value={o.item.color}
                                                onChange={e => update(o.item, { color: e.target.value })}
                                                style={styles.swatch}
                                                aria-label={L.color}
                                            />
                                        </Tooltip>
                                        <Typography variant="body2" style={styles.label} title={label} sx={{ color: o.item.visible ? "text.primary" : "text.disabled" }}>
                                            {label}
                                        </Typography>
                                        <Typography variant="caption" sx={{ color: "text.secondary", flexShrink: 0 }}>
                                            {kindLabel(o.item.kind)}
                                        </Typography>
                                        {surroundings && o.item.kind !== "raster" && (
                                            <SnapToggle snap={o.item.snap !== false} visible={o.item.visible} onChange={snap => update(o.item, { snap })} />
                                        )}
                                        <Tooltip title={L.fit}>
                                            <span>
                                                <IconButton size="small" disabled={!extentOf(o) || !onFit} onClick={() => { const e = extentOf(o); if (e) { onFit?.(e) } }}>
                                                    <Icon.ZoomTo fontSize="small" />
                                                </IconButton>
                                            </span>
                                        </Tooltip>
                                        <Tooltip title={o.item.visible ? L.hide : L.show}>
                                            <IconButton size="small" onClick={() => update(o.item, { visible: !o.item.visible })}>
                                                {o.item.visible ? <Icon.Show fontSize="small" /> : <Icon.Hidden fontSize="small" />}
                                            </IconButton>
                                        </Tooltip>
                                        <Tooltip title={L.remove}>
                                            <IconButton size="small" onClick={() => remove(o.item)}>
                                                <Icon.Remove fontSize="small" />
                                            </IconButton>
                                        </Tooltip>
                                    </Box>
                                    {!surroundings && o.raster?.can_edit && confirmDelete !== o.item.uid && (
                                        <Box sx={{ display: "flex", justifyContent: "flex-end" }}>
                                            <Button size="small" color="error" startIcon={<Icon.Delete fontSize="small" />} onClick={() => setConfirmDelete(o.item.uid)} sx={{ py: 0 }}>
                                                {L.delete_raster}
                                            </Button>
                                        </Box>
                                    )}
                                    {o.raster && confirmDelete === o.item.uid && (
                                        <Alert
                                            severity="warning"
                                            sx={{ py: 0 }}
                                            action={(
                                                <Stack direction="row" spacing={0.5}>
                                                    <Button size="small" color="error" onClick={() => deleteRaster(o.item)}>{L.delete_confirm}</Button>
                                                    <Button size="small" color="inherit" onClick={() => setConfirmDelete(null)}>{L.delete_cancel}</Button>
                                                </Stack>
                                            )}
                                        >
                                            {L.delete_question.replace("{name}", o.label)}
                                        </Alert>
                                    )}
                                    {deleteError === o.item.uid && <Alert severity="error" sx={{ py: 0 }}>{L.delete_failed}</Alert>}
                                    {o.loading && <LinearProgress />}
                                    {o.error && <Alert severity="warning" sx={{ py: 0 }}>{errorText(o.error)}</Alert>}
                                    <Stack direction="row" spacing={1} sx={{ alignItems: "center", px: 0.5 }}>
                                        <Typography variant="caption" sx={{ color: "text.secondary", flexShrink: 0 }}>{L.opacity}</Typography>
                                        <Slider
                                            size="small"
                                            min={0.1}
                                            max={1}
                                            step={0.05}
                                            value={o.item.opacity}
                                            onChange={(_e, v) => update(o.item, { opacity: v as number })}
                                            aria-label={L.opacity}
                                        />
                                        {!surroundings && geoms.length > 1 && (
                                            <TextField
                                                select
                                                size="small"
                                                value={o.item.geom_column ?? geoms[0].name}
                                                onChange={e => update(o.item, { geom_column: e.target.value })}
                                                sx={{ minWidth: 110, "& .MuiInputBase-input": { py: 0.25, fontSize: "0.75rem" } }}
                                                slotProps={{ htmlInput: { "aria-label": L.geom_column } }}
                                            >
                                                {geoms.map(g => <MenuItem key={g.name} value={g.name} dense>{g.name}</MenuItem>)}
                                            </TextField>
                                        )}
                                    </Stack>
                                </Box>
                            )
                        })}
                    </Box>
                </Box>
            </Popover>
        </>
    )
}
