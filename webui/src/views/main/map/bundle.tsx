import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useMainLocale, useShareLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, CircularProgress, GlobalStyles, IconButton, ListItemIcon, Menu, MenuItem, Popover, Slider, Snackbar, Stack, Tooltip, Typography } from "@mui/material"
import { useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import _ from "ansuko"
import { LAYER_NAME_MAX_LENGTH, type Layer, type LayerDuplicateRequest, type LayerTableStatus } from "kazamap-shared/types/layers"
import { use, useMemo, useState } from "react"
import { CanReadLayerData, LayerDataActionsContext, OpenableTableUid } from "../layer/actions"
import { LayerSymbol } from "./legend_symbol"
import { layerSymbolOf } from "./legend_symbols"
import type { MapAddTab } from "./add"
import { geomKind, useEmptyTableUids, useTableDisplayNames, useTableQualifiedNames } from "./utils"
import type { TableLayerStatus } from "../table/layer_status"
import { type OpenMapItem, type OpenMapStore, type OpenMapTableItem, isDrawable, isMapStyleUsable, tableItemStyle, useServedFonts, withMapStyle } from "./open_map"
import { LegendSymbolOf } from "kazamap-shared/style"
import { AreaErrorBoundary } from "@_components/error_report"

// Left side of the map section: the list of items overlaid on the open map (the item list). The map name and saving are in the bar above the right map (MapSwitcher).
// - The top is "<- Map list" (/map; the map name is only in the top bar). Maps are switched from the list.
// - Below the heading is "+ Add to map" (one dialog with two tabs; add.tsx).
// - Every row has the same shape: eye, color swatch, name (with the status below), x and more menu always visible; opacity and forward / backward only while the row is hovered (focused).
//   The more menu has "Fit to extent" and "Edit style" (a table row also has "Make a layer", which asks for a name and makes only that one layer; the map is not saved).
//   Clicking a row fits to its extent (the section does not change; the style is in the drawer on the right of the same screen).
// - Color swatch: opens the style drawer. A table row that is not a layer has a dotted edge and a single-color-only drawer (style_editor/table_style.tsx).
// - Map-specific style: "This map's style [Revert to the layer's style]" below the row; one that no longer fits is shown in the warning color as "no longer fits" (the layer's style is used to draw).
// - Status: table ("Table schema.table"), 0 features, cannot be read, hidden (eye closed and name faded), deleted layer (strikethrough; only x).
// - When removed with x, a notice says "'name' removed [Undo]".
// - Strip: when the drawer is open and the left is 300px, the width at which the map no longer fits (e.g. 1024) shrinks the list to a strip of only the eye and swatch.
//   The row being edited is highlighted, the "<-" shows the tooltip "Map list", the name shows on hovering a swatch, and clicking a swatch works as usual (opens the drawer).

const styles = {
    root: {
        height: "100%",
        overflowY: "auto",
    },
    header: {
        padding: "0.5rem 0.75rem",
        position: "sticky",
        top: 0,
        zIndex: 1,
    },
    countBadge: {
        minWidth: "20px",
        height: "20px",
        padding: "0 6px",
        borderRadius: "10px",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: "0.75rem",
        fontWeight: 500,
        boxSizing: "border-box",
    },
    // The line below the name (this map's style [Reset changes], etc.) uses the width down to below the right-hand buttons.
    // When the left pane is narrow (around 800px) and it was fit in the same width as the name, the hover tools, x and the more menu pushed it so it was cut after a few characters
    row: {
        display: "grid",
        gridTemplateColumns: "auto auto auto minmax(0, 1fr) auto",
        gridTemplateAreas: `"grip vis sym name tools" "grip vis sym sub sub"`,
        alignItems: "center",
        columnGap: "0.25rem",
        padding: "0.125rem 0.25rem 0.125rem 0.125rem",
        cursor: "pointer",
    },
    rowTools: {
        gridArea: "tools",
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
    },
    ellipsis: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    colorButton: {
        padding: "2px",
        borderRadius: "8px",
    },
    // Opacity slider (opened from a row of the item list)
    opacityPopover: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        width: "240px",
        padding: "0.5rem 1rem",
    },
    opacityValue: {
        width: "2.5rem",
        textAlign: "end",
        flexShrink: 0,
    },
    stripHead: {
        display: "flex",
        justifyContent: "center",
        padding: "0.25rem 0",
        position: "sticky",
        top: 0,
        zIndex: 1,
    },
    stripRow: {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        height: "40px",
    },
} satisfies StyleSet

/** Tools shown only on hover (focus). They take no space while hidden (the list is narrow, so the width goes to the name) */
const HOVER_TOOLS = "bundle-hover-tools"

/** Range of the opacity slider (same as the overlay map of the table screen; 0 is not offered because it is the same as hiding) */
const OPACITY_RANGE = { min: 0.1, max: 1, step: 0.05 }
const percent = (v: number) => `${Math.round(v * 100)}%`

type Props = {
    /** Item list of the open map */
    openMap: OpenMapStore
    /** The user's own layers, plus layers in saved maps that are not in the list (other people's layers placed by an admin) */
    layers: Layer[] | undefined
    /** Fetch state of the on-the-fly layers of table rows that are not layers */
    tableStatus: Map<string, TableLayerStatus>
    /** Layer or table row open in the style drawer */
    styleOpen: string | null
    /** A row was clicked or "Fit to extent": fit to its extent (the section does not change) */
    onFit: (uid: string) => void
    /** Color swatch or "Edit style": open in the right drawer (a table row gets the single-color-only drawer) */
    onOpenStyle: (uid: string) => void
    /** Table rows being made into layers */
    making: string | null
    /** "Make a layer" in the more menu of a table row (useMakeTableLayer in open_map.ts) */
    onMakeLayer: (item: OpenMapTableItem) => void
    /** "+ Add to map" (the dialog opens on the data tab) */
    onAdd: (tab: MapAddTab) => void
    /** Shrink to a strip of only the eye and swatch (when the drawer is open and the width is not enough) */
    strip?: boolean
}

/** Contents of a row (the item of the list, and the state of the layer or table found for it) */
type Row = { item: OpenMapItem, layer: Layer | null, status: TableLayerStatus | undefined }

/** Left pane list of the items overlaid on the open map: eye, swatch, name and status, opacity, reorder by drag, and a more menu */
export const MapBundle = ({ openMap, layers, tableStatus, styleOpen, onFit, onOpenStyle, making, onMakeLayer, onAdd, strip = false }: Props) => {
    const { working_map: L, maps: LM, layer_panel: LP, layer_save: LSV } = useMainLocale()
    const LSH = useShareLocale()
    const { Post } = UseApiManager()
    const queryClient = useQueryClient()
    const displayNames = useTableDisplayNames()
    const qualifiedNames = useTableQualifiedNames()
    // A table with 0 features is not a warning: it is gray with "no rows"
    const emptyTables = useEmptyTableUids()
    const fonts = useServedFonts()
    const byUid = useMemo(() => new Map((layers ?? []).map(l => [l.uid, l])), [layers])
    // Row whose opacity slider or more menu is open (shown at the button's position)
    const [opacityFor, setOpacityFor] = useState<{ uid: string, anchor: HTMLElement } | null>(null)
    // Row being dragged to reorder (from) and the row currently over (over); both are uids
    const [drag, setDrag] = useState<{ from: string, over: string | null } | null>(null)
    // While the handle has focus (moved with up / down) do not show all tooltips (the one under the mouse and the one of the moving row would overlap and hide the name)
    const [gripFocused, setGripFocused] = useState(false)
    const [menuFor, setMenuFor] = useState<{ row: Row, anchor: HTMLElement } | null>(null)
    // What was removed with x (the notice's [Undo] puts it back in the same place)
    const [removed, setRemoved] = useState<{ item: OpenMapItem, index: number, name: string } | null>(null)
    /**
     * Duplicates a shared layer into the user's own layer and replaces this row with it (the map stays unsaved).
     * The user who duplicates becomes the owner. If it cannot be duplicated (a share that hides the SQL returns 403), the user is told.
     */
    const duplicateLayer = async (layer: Layer) => {
        const over = LP.copy_name.replace("{name}", layer.name).length - LAYER_NAME_MAX_LENGTH
        const defaultValue = LP.copy_name.replace("{name}", over > 0 ? layer.name.slice(0, Math.max(1, layer.name.length - over)) : layer.name)
        const name = (await getDialog().prompt(LSV.name, { title: LP.actions.duplicate, defaultValue }))?.trim()
        if (!name) { return }
        try {
            const res = await Post<{ rows?: Layer[] }, true>(`layers/${encodeURIComponent(layer.uid)}/duplicate`, { name } satisfies LayerDuplicateRequest, { responseRaw: true, validateStatus: () => true })
            const made = res.status === 200 ? res.data?.rows?.[0] : undefined
            if (!made) {
                await getDialog().alert(LSH.duplicate_failed, { severity: "error" })
                return
            }
            await queryClient.invalidateQueries({ queryKey: ["layers"] })
            openMap.replaceLayer(layer.uid, made.uid)
        } catch (e) {
            console.error("[MAP_BUNDLE]", "duplicate failed", e)
            await getDialog().alert(LSH.duplicate_failed, { severity: "error" })
        }
    }
    const dragIndex = (uid: string) => openMap.items.findIndex(i => i.uid === uid)
    /** Removes from the map (from the more menu; asks for confirmation first, and the notice's [Undo] puts it back in the same place) */
    const removeRow = async (item: OpenMapItem, name: string) => {
        // Asks for confirmation before removing
        if (!await getDialog().confirm(L.remove_confirm.replace("{name}", name), { title: L.remove, okLabel: L.remove_ok, okProps: { color: "error" } })) { return }
        // Style edits made in the drawer go away with the item, and come back with the notice's [Undo]
        const index = openMap.items.indexOf(item)
        openMap.remove(item.uid)
        setRemoved({ item, index, name })
    }
    // While the layer list has not been read, layers whose names are unknown are not listed either (once read, a draft drops ones not in the list, and a saved map marks them)
    const rows: Row[] = openMap.items.flatMap((item): Row[] => {
        if (item.kind === "table") { return [{ item, layer: null, status: tableStatus.get(item.uid) }] }
        const layer = byUid.get(item.uid) ?? null
        return layer || openMap.missing.has(item.uid) ? [{ item, layer, status: undefined }] : []
    })
    /** Name, mark, etc. of a row (the same for a normal row and a strip row) */
    const describe = ({ item, layer, status }: Row) => {
        const isTable = item.kind === "table"
        const missing = !isTable && !layer
        const drawable = isTable ? !status?.error : !!layer && isDrawable(layer)
        const blocked = missing ? openMap.blocked.get(item.uid) : undefined
        const name = isTable ? displayNames.get(item.uid) ?? item.name : layer?.name ?? blocked?.name ?? (blocked ? L.blocked_name : L.missing)
        const color = isTable ? item.color : layer ? withMapStyle(layer, item, fonts).color : null
        const geomType = isTable ? status?.data?.geom_type ?? item.geomType : layer?.geom_type ?? null
        // The row's mark is a legend symbol (this map's style if it has one; table rows use the simple color)
        const symbol = isTable ? LegendSymbolOf(tableItemStyle(item, geomType ?? ""), geomKind(geomType ?? ""))
            : layer ? layerSymbolOf(withMapStyle(layer, item, fonts).style, layer.geom_type) : null
        return { isTable, missing, drawable, blocked, name, color, geomType, symbol }
    }
    /** Notice for a layer that cannot be drawn with the state of its source table (the reason when known; otherwise the generic message) */
    const undrawableSub = (status: LayerTableStatus | null | undefined) => {
        const reason = status === "not_visible" || status === "deleted" || status === "untracked" ? status : null
        return reason
            ? { text: L.undrawable_reason[reason], hint: L.undrawable_hint[reason], tone: "warning" as const }
            : { text: L.undrawable, tone: "warning" as const }
    }
    /** Color swatch button (opens the style drawer; a table row gets the single-color-only drawer) */
    const symbolButton = (row: Row, view: ReturnType<typeof describe>, title: string) => {
        const { item } = row
        const { isTable, missing, drawable, symbol, color, geomType } = view
        return (
            <Tooltip title={missing ? "" : title} placement={strip ? "right" : undefined}>
                <span>
                    <IconButton
                        size="small"
                        style={styles.colorButton}
                        disabled={missing || (!isTable && !drawable)}
                        aria-label={isTable ? L.color : L.style}
                        // Pointed at by the guide screenshots (docs-site/scripts/shots/list.mts)
                        data-tour="map.item.style"
                        onClick={e => {
                            e.stopPropagation()
                            onOpenStyle(item.uid)
                        }}
                    >
                        <LayerSymbol symbol={symbol} color={color} geomType={geomType} size={22} dimmed={!item.visible || missing} temporary={isTable} />
                    </IconButton>
                </span>
            </Tooltip>
        )
    }
    // While the list of saved maps and layers is being read, "empty" is not shown
    const loading = (openMap.current.kind === "saved" && !openMap.current.doc) || (!layers && openMap.items.length > 0)
    const menuTable = menuFor?.row.item.kind === "table" ? menuFor.row.item : null
    // Go to where the data is edited (same condition as the layer section's more menu; only the owner and admins can read the data)
    const dataActions = use(LayerDataActionsContext)
    const menuReadable = menuFor?.row.layer && CanReadLayerData(menuFor.row.layer) ? menuFor.row.layer : null
    const menuOpenTableUid = menuTable?.uid ?? (menuReadable ? OpenableTableUid(menuReadable) : null)
    const menuSqlLayer = menuReadable?.source.kind === "query" && menuReadable.source.sql !== null && dataActions?.editSql ? menuReadable : null
    // Opacity button of a row (shows "40%" beside it when below 100%)
    const opacityButton = (item: OpenMapItem) => (
        // No fade when closing. The 100% button shows only while the row is hovered, so leaving the row removed the button during the fade,
        // and the tooltip, having lost its anchor, flashed at the top left of the screen
        <Tooltip title={`${L.opacity} ${percent(item.opacity)}`} slotProps={{ transition: { timeout: { enter: 200, exit: 0 } } }}>
            <IconButton
                size="small"
                aria-label={L.opacity}
                onClick={e => { e.stopPropagation(); setOpacityFor({ uid: item.uid, anchor: e.currentTarget }) }}
                sx={{ gap: 0.25, borderRadius: 1 }}
            >
                <Icon.Opacity fontSize="small" />
                {item.opacity < 1 && <Typography variant="caption" sx={{ color: "text.secondary" }}>{percent(item.opacity)}</Typography>}
            </IconButton>
        </Tooltip>
    )

    return (
        <Box style={styles.root}>
            {gripFocused && <GlobalStyles styles={{ ".MuiTooltip-popper": { display: "none" } }} />}
            {strip && (
                <>
                    <Box style={styles.stripHead} sx={{ bgcolor: "background.paper" }}>
                        <Tooltip title={LM.list.back} placement="right">
                            <IconButton component={Link} to="/map" color="primary" aria-label={LM.list.back}><Icon.Back /></IconButton>
                        </Tooltip>
                    </Box>
                    {rows.map(row => {
                        const { item } = row
                        const view = describe(row)
                        const open = styleOpen === item.uid
                        return (
                            <AreaErrorBoundary key={item.uid} variant="row">
                            <Box
                                style={styles.stripRow}
                                sx={{ bgcolor: open ? "primary.container" : undefined, boxShadow: open ? t => `inset 3px 0 0 ${t.palette.primary.main}` : undefined }}
                            >
                                {view.missing
                                    ? <Box sx={{ p: "5px", display: "flex", color: "error.main" }}><Icon.Error fontSize="small" /></Box>
                                    : <VisibleToggle visible={item.visible} onToggle={() => openMap.toggleVisible(item.uid)} />}
                                {/* In a strip there is no name, so the tooltip shows the name */}
                                {symbolButton(row, view, view.name)}
                            </Box>
                            </AreaErrorBoundary>
                        )
                    })}
                </>
            )}
            {!strip && <Stack spacing={1} style={styles.header} sx={{ bgcolor: "background.paper" }}>
                <Box>
                    <Button component={Link} to="/map" size="small" startIcon={<Icon.Back />} sx={{ ml: -0.5 }}>{LM.list.back}</Button>
                </Box>
                <Stack direction="row" spacing={1} sx={{ alignItems: "center", minHeight: "32px" }}>
                    <Typography variant="subtitle2" component="h2" sx={{ flex: 1 }}>{L.title}</Typography>
                    {rows.length > 0 && (
                        <Box component="span" style={styles.countBadge} sx={{ bgcolor: "primary.container", color: "primary.onContainer" }}>
                            {rows.length}
                        </Box>
                    )}
                </Stack>
                <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap" }}>
                    <Button size="small" variant="outlined" startIcon={<Icon.AddToMap />} onClick={() => onAdd("data")}>{L.add_to_map}</Button>
                </Stack>
            </Stack>}

            {!strip && rows.length === 0 && (
                <Typography variant="body2" sx={{ color: "text.secondary", px: 1.5, py: 1 }}>{loading ? LM.loading : L.empty}</Typography>
            )}

            {!strip && rows.map(row => {
                const { item, layer, status } = row
                // isTable is taken from item here to narrow the type
                const isTable = item.kind === "table"
                const view = describe(row)
                const { missing, drawable, blocked, name } = view
                // This map's style (one that no longer fits is drawn with the layer's style; an override equal to the layer's value counts as no override)
                const mapStyle = !isTable && !!layer && item.style && !_.isEqual(item.style, layer.style) ? isMapStyleUsable(item.style, fonts) ? "ok" : "broken" : null
                // Status below the row (a warning marks the swatch too)
                const noFeatures = isTable && !!status?.data && !status.data.extent
                const sub: { text: string, hint?: string, tone: "warning" | "error" | "secondary", revert?: boolean } | null = missing
                    ? blocked ? { text: L.blocked_sub[blocked.reason], tone: "warning" } : { text: L.missing_sub, tone: "error" }
                    : isTable && status?.error ? { text: status.error, tone: "warning" }
                        : !isTable && !drawable ? undrawableSub(layer?.table?.status)
                            : !isTable && layer?.role_reselect_required ? { text: L.role_reselect_hint, tone: "warning" }
                                : noFeatures ? emptyTables.has(item.uid) ? { text: L.empty_table, tone: "secondary" } : { text: L.no_features, tone: "warning" }
                                    : isTable ? { text: `${L.table}\u3000${qualifiedNames.get(item.uid) ?? item.name}`, tone: "secondary" }
                                        : mapStyle === "broken" ? { text: L.map_style_broken, hint: L.map_style_broken_hint, tone: "warning", revert: true }
                                            : mapStyle === "ok" ? { text: L.map_style, hint: L.map_style_hint, tone: "secondary", revert: true } : null
                // If one row's parts fail, the list is still usable (the calculation for a row is inside this function, so a failure becomes a card for the whole item list)
                return (
                    <AreaErrorBoundary key={item.uid} variant="row">
                    <Box
                        style={styles.row}
                        data-bundle-row
                        onDragOver={e => {
                            if (!drag) { return }
                            e.preventDefault()
                            e.dataTransfer.dropEffect = "move"
                            if (drag.over !== item.uid) { setDrag({ ...drag, over: item.uid }) }
                        }}
                        onDrop={e => {
                            if (!drag) { return }
                            e.preventDefault()
                            openMap.moveTo(drag.from, item.uid)
                            setDrag(null)
                        }}
                        sx={{
                            bgcolor: styleOpen === item.uid ? "action.selected" : undefined,
                            opacity: drag?.from === item.uid ? 0.5 : undefined,
                            // Line showing where it will go (moving down puts it below target, moving up puts it above target)
                            boxShadow: t => drag && drag.over === item.uid && drag.from !== item.uid
                                ? `inset 0 ${dragIndex(drag.from) < dragIndex(item.uid) ? -2 : 2}px 0 ${t.palette.primary.main}`
                                : undefined,
                            "&:hover": { bgcolor: "action.hover" },
                            // So the row whose handle has focus (the row being moved with up / down) can be told apart
                            "&:has([data-bundle-grip]:focus)": { bgcolor: "action.selected" },
                            // Keep the tools shown for the row whose opacity popover is open (when focus moves to the popover they would hide, and the popover would lose its anchor and jump to the top left)
                            [`& .${HOVER_TOOLS}`]: { display: opacityFor?.uid === item.uid ? "flex" : "none" },
                            // Shown only on keyboard focus (with :focus-within, after closing the more menu or popover the focus returns to the button,
                            // and the tools stayed shown even after the mouse left)
                            [`&:hover .${HOVER_TOOLS}, &:has(:focus-visible) .${HOVER_TOOLS}`]: { display: "flex" },
                        }}
                        onClick={() => { if (drawable && !missing) { onFit(item.uid) } }}
                    >
                        {/* Handle at the left of the eye. Drag to reorder, or focus it and move with up / down (instead of up and down buttons) */}
                        <Tooltip title={L.drag} placement="left">
                            <Box
                                component="span"
                                role="button"
                                tabIndex={0}
                                aria-label={L.drag}
                                draggable
                                onClick={e => e.stopPropagation()}
                                onDragStart={e => {
                                    e.stopPropagation()
                                    e.dataTransfer.effectAllowed = "move"
                                    e.dataTransfer.setData("text/plain", item.uid)
                                    const rowEl = e.currentTarget.closest("[data-bundle-row]")
                                    if (rowEl) { e.dataTransfer.setDragImage(rowEl, 12, 12) }
                                    setDrag({ from: item.uid, over: null })
                                }}
                                onDragEnd={() => setDrag(null)}
                                data-bundle-grip
                                onFocus={() => setGripFocused(true)}
                                onBlur={() => setGripFocused(false)}
                                onKeyDown={e => {
                                    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") { return }
                                    e.preventDefault()
                                    e.stopPropagation()
                                    openMap.move(item.uid, e.key === "ArrowUp" ? -1 : 1)
                                }}
                                sx={{ gridArea: "grip", display: "flex", color: "text.disabled", cursor: "grab", borderRadius: 0.5, "&:hover, &:focus-visible": { color: "text.secondary" } }}
                            >
                                <Icon.DragHandle fontSize="small" />
                            </Box>
                        </Tooltip>
                        <Box sx={{ gridArea: "vis", display: "flex" }}>
                            {missing
                                ? <Box sx={{ p: "5px", display: "flex", color: "error.main" }}><Icon.Error fontSize="small" /></Box>
                                : <VisibleToggle visible={item.visible} onToggle={() => openMap.toggleVisible(item.uid)} />}
                        </Box>
                        <Box sx={{ gridArea: "sym", display: "flex" }}>{symbolButton(row, view, isTable ? L.color : L.style)}</Box>
                        {/* When hover tools appear the name gets narrow, so layers also show the whole name in a tooltip */}
                        <Tooltip title={isTable ? item.name : name} placement="top-start">
                            <Typography
                                variant="body2"
                                style={styles.ellipsis}
                                sx={{
                                    gridArea: "name",
                                    color: item.visible && drawable && !missing ? "text.primary" : "text.disabled",
                                    textDecoration: missing ? "line-through" : undefined,
                                }}
                            >
                                {name}
                            </Typography>
                        </Tooltip>
                        {sub && (
                            <Tooltip title={sub.hint ?? sub.text} placement="bottom-start">
                                <Typography
                                    variant="caption"
                                    style={styles.ellipsis}
                                    sx={{ gridArea: "sub", minWidth: 0, color: sub.tone === "secondary" ? "text.secondary" : `${sub.tone}.main`, display: "flex", alignItems: "center", gap: 0.25 }}
                                >
                                    {sub.tone === "warning" && <Icon.Warning sx={{ fontSize: 14 }} />}
                                    <Box component="span" style={styles.ellipsis} sx={{ minWidth: 0 }}>{sub.text}</Box>
                                    {sub.revert && (
                                        <Button
                                            size="small"
                                            aria-label={L.revert_style_hint}
                                            onClick={e => { e.stopPropagation(); openMap.setLayerStyle(item.uid, null) }}
                                            sx={{ minWidth: 0, p: 0, px: 0.5, flexShrink: 0, fontSize: "inherit", lineHeight: "inherit", textTransform: "none" }}
                                        >
                                            {L.revert_style}
                                        </Button>
                                    )}
                                </Typography>
                            </Tooltip>
                        )}
                        <Box style={styles.rowTools}>
                            {isTable && (status?.loading || making === item.uid) && <CircularProgress size={14} aria-label={L.loading} />}
                            {/* The opacity button (with "40%") is always shown below 100% (so it is clear the item is faded) */}
                            {!missing && item.opacity < 1 && opacityButton(item)}
                            {!missing && (
                                <Box className={HOVER_TOOLS} sx={{ alignItems: "center" }}>
                                    {item.opacity >= 1 && opacityButton(item)}
                                </Box>
                            )}
                            {/* Removing from the map is inside the more menu (it is used so rarely that it is not worth showing outside). Rows of layers that cannot be found also show the menu (only remove) */}
                            <Tooltip title={L.more}>
                                <IconButton size="small" aria-label={L.more} onClick={e => { e.stopPropagation(); setMenuFor({ row, anchor: e.currentTarget }) }}>
                                    <Icon.MoreMenu fontSize="small" />
                                </IconButton>
                            </Tooltip>
                        </Box>
                    </Box>
                    </AreaErrorBoundary>
                )
            })}

            <Menu anchorEl={menuFor?.anchor} open={!!menuFor} onClose={() => setMenuFor(null)}>
                {menuFor && [
                    ...(describe(menuFor.row).drawable
                        ? [<MenuItem key="fit" dense onClick={() => { setMenuFor(null); onFit(menuFor.row.item.uid) }}>
                            <ListItemIcon><Icon.ZoomTo fontSize="small" /></ListItemIcon>
                            {L.fit}
                        </MenuItem>]
                        : []),
                    ...(dataActions && menuOpenTableUid
                        ? [<MenuItem key="open_table" dense onClick={() => { setMenuFor(null); dataActions.openTable(menuOpenTableUid) }}>
                            <ListItemIcon><Icon.Table fontSize="small" /></ListItemIcon>
                            {LP.actions.open_table}
                        </MenuItem>]
                        : []),
                    ...(menuSqlLayer
                        ? [<MenuItem key="edit_sql" dense onClick={() => { setMenuFor(null); dataActions!.editSql!(menuSqlLayer) }}>
                            <ListItemIcon><Icon.Code fontSize="small" /></ListItemIcon>
                            {LP.actions.edit_sql}
                        </MenuItem>]
                        : []),
                    // A table row gets the single-color-only drawer and "Make a layer"
                    ...(menuTable
                        ? [<MenuItem key="style" dense onClick={() => { setMenuFor(null); onOpenStyle(menuTable.uid) }}>
                            <ListItemIcon><Icon.Style fontSize="small" /></ListItemIcon>
                            {L.style}
                        </MenuItem>, <MenuItem key="make" dense disabled={!!making} onClick={() => { setMenuFor(null); onMakeLayer(menuTable) }}>
                            <ListItemIcon><Icon.SaveAsLayer fontSize="small" /></ListItemIcon>
                            {L.make_layer}
                        </MenuItem>]
                        : []),
                    ...(menuFor.row.item.kind === "layer" && menuFor.row.layer && isDrawable(menuFor.row.layer)
                        ? [<MenuItem key="style" dense onClick={() => { setMenuFor(null); onOpenStyle(menuFor.row.item.uid) }}>
                            <ListItemIcon><Icon.Style fontSize="small" /></ListItemIcon>
                            {L.style}
                        </MenuItem>]
                        : []),
                    // A shared layer can be duplicated on the spot and made the user's own (a query layer of a share that hides the SQL cannot be duplicated)
                    ...(menuFor.row.item.kind === "layer" && menuFor.row.layer && menuFor.row.layer.access !== "owner"
                        && !(menuFor.row.layer.source.kind === "query" && menuFor.row.layer.source.sql === null)
                        ? [<MenuItem key="duplicate" dense onClick={() => { const layer = menuFor.row.layer; setMenuFor(null); if (layer) { void duplicateLayer(layer) } }}>
                            <ListItemIcon><Icon.Duplicate fontSize="small" /></ListItemIcon>
                            {LP.actions.duplicate}
                        </MenuItem>]
                        : []),
                    // The same as "Reset changes" in the row's second line is also in the menu (for people who look in the more menu)
                    ...(menuFor.row.item.kind === "layer" && menuFor.row.layer && menuFor.row.item.style && !_.isEqual(menuFor.row.item.style, menuFor.row.layer.style)
                        ? [<MenuItem key="revert" dense onClick={() => { setMenuFor(null); openMap.setLayerStyle(menuFor.row.item.uid, null) }}>
                            <ListItemIcon><Icon.Reset fontSize="small" /></ListItemIcon>
                            {L.revert_style}
                        </MenuItem>]
                        : []),
                    <MenuItem key="remove" dense sx={{ color: "error.main" }} onClick={() => { const { item } = menuFor.row; const { name } = describe(menuFor.row); setMenuFor(null); void removeRow(item, name) }}>
                        <ListItemIcon sx={{ color: "inherit" }}><Icon.Remove fontSize="small" /></ListItemIcon>
                        {L.remove}
                    </MenuItem>,
                ]}
            </Menu>

            <Snackbar
                key={removed?.item.uid}
                open={!!removed}
                autoHideDuration={6000}
                onClose={(_e, reason) => { if (reason !== "clickaway") { setRemoved(null) } }}
                message={removed ? L.removed.replace("{name}", removed.name) : ""}
                action={
                    <Button size="small" color="inherit" onClick={() => { if (removed) { openMap.restore(removed.item, removed.index) } setRemoved(null) }}>
                        {L.undo}
                    </Button>
                }
            />

            <OpacityPopover openMap={openMap} target={opacityFor} onClose={() => setOpacityFor(null)} />

        </Box>
    )
}

/** Visibility toggle (the eye button) */
const VisibleToggle = ({ visible, onToggle }: { visible: boolean, onToggle: () => void }) => {
    const { working_map: L } = useMainLocale()
    return (
        <Tooltip title={visible ? L.hide : L.show}>
            <IconButton size="small" aria-label={visible ? L.hide : L.show} onClick={e => { e.stopPropagation(); onToggle() }}>
                {visible ? <Icon.Show fontSize="small" /> : <Icon.Hidden fontSize="small" />}
            </IconButton>
        </Tooltip>
    )
}

/** Opacity of an item-list row. Every move takes effect on the map (and makes it unsaved) */
const OpacityPopover = ({ openMap, target, onClose }: { openMap: OpenMapStore, target: { uid: string, anchor: HTMLElement } | null, onClose: () => void }) => {
    const { working_map: L } = useMainLocale()
    const item = target ? openMap.items.find(i => i.uid === target.uid) : undefined
    return (
        <Popover
            open={!!item}
            anchorEl={target?.anchor}
            onClose={onClose}
            anchorOrigin={{ vertical: "top", horizontal: "right" }}
            transformOrigin={{ vertical: "bottom", horizontal: "right" }}
        >
            {item && (
                <Box style={styles.opacityPopover}>
                    <Tooltip title={L.opacity_hint}>
                        <Icon.Opacity fontSize="small" sx={{ color: "text.secondary" }} />
                    </Tooltip>
                    <Slider
                        size="small"
                        {...OPACITY_RANGE}
                        value={item.opacity}
                        onChange={(_e, v) => openMap.setOpacity(item.uid, v as number)}
                        aria-label={L.opacity}
                    />
                    <Typography variant="caption" style={styles.opacityValue}>{percent(item.opacity)}</Typography>
                </Box>
            )}
        </Popover>
    )
}
