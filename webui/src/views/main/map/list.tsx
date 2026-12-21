import { SearchClearAdornment } from "@_src/components/search_field"
import { useMainLocale, useRasterLocale, useShareLocale, useStyleExportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Box, Button, CircularProgress, Divider, IconButton, InputAdornment, Menu, MenuItem, Stack, TextField, Typography,
} from "@mui/material"
import type { LegendSymbol } from "kazamap-shared/style"
import type { Layer } from "kazamap-shared/types/layers"
import type { MapSummary } from "kazamap-shared/types/maps"
import type { TargetAccess } from "kazamap-shared/types/shares"
import { type MouseEvent, useMemo, useState } from "react"
import { type MapTarget, coverUrl, useMapWrites } from "./actions"
import { useStructureUpdate } from "../layer/structure_update"
import { ShareDialog } from "../share/dialog"
import { ShareScopeToggle } from "../share/scope"
import { MapSymbols } from "./legend_symbol"
import { openMapSymbolsOf } from "./legend_symbols"
import { StyleExportDialog } from "../style_export"
import { SubMenu } from "../common/sub_menu"
import { EmptyCard, EmptyGuide } from "../data/empty"
import { useNavigate } from "@tanstack/react-router"
import { LayerSeedDialog } from "../layer/seed"
import type { SeedBbox } from "../layer/seed/api"
import { LayerPmtilesDialog } from "../layer/pmtiles"
import { RasterUrlDialog } from "../raster/tiles"
import { useRasterEnabled } from "../raster/shape"
import type { TableLayerStatus } from "../table/layer_status"
import { type OpenMapStore, tableItemsOf, useMaps, useServedFonts } from "./open_map"
import { usePeekRows } from "../common/peek"
import { type Scope, inScope } from "../share/scope_filter"

// Map list (the /map route): the list side of the left pane, which switches between the list and the contents (/map/:uid, bundle.tsx).
// - Top: heading "Maps", search (filter by name) and "+ New map".
// - Maps are always saved maps; there is no "working" label, no untitled map row and no "Clear". Every map is in the same list, with no special row
//   (the open map has no separate first row either). A map with unsaved changes shows "unsaved" in its row.
// - "Saved maps" (the user's own maps, newest update first). The toggle at the top between "Saved maps" and "Shared maps" shows one list at a time (no list heading; with no shared map it says there are none yet).
//   The more menu has rename, duplicate, export style and delete.
// - Image tiles in the more menu: image tile URL, tile generation (seed) and export to PMTiles, under Share > and Export >. Only for the owner and admins, and only when the tile server can draw images
//   (giving the image URL to someone the map is shared with would show even layers hidden from them as images). Generating and exporting also need the export permission.
// - "+ New map": creates a map named "Untitled map" without asking for a name and opens it (the caller does the creation: onNew).
// - Hovering a saved map row for 300ms previews that map on the right map (reverts for the open map's row or when the pointer leaves the list).
// A row's mark is currently only the map picture here (overlaying legend symbols is done in a later step).

type Props = {
    openMap: OpenMapStore
    /** Opens a map and goes into its contents */
    onOpen: (uid: string) => Promise<boolean>
    /** "+ New map": creates an untitled map and opens it */
    onNew: () => Promise<unknown>
    /** Saved map to preview on the right map (null stops the preview and returns to the open map) */
    onPeek?: (uid: string | null) => void
    /** The pointer entered or left the list (the caller decides with the right map when to stop the preview; e is used for relatedTarget to see whether it left the browser; without it the preview stops at once) */
    onPeekEnter?: () => void
    onPeekLeave?: (e: MouseEvent) => void
    /** Layers used for the open map's row mark (same list as the map's list) and the status of table rows */
    layers: Layer[] | undefined
    tableStatus: ReadonlyMap<string, TableLayerStatus>
    /** Endpoint for the seed dialog to take the extent from the right map (not passed without export permission; same as the layer list) */
    seed?: {
        getBounds: () => SeedBbox | null
        pickRect: () => Promise<SeedBbox | null>
    }
}

const styles = {
    // Search, new and extent are outside the scroll area; only the list scrolls
    root: {
        height: "100%",
        display: "flex",
        flexDirection: "column",
    },
    header: {
        padding: "0.5rem 0.75rem",
        flexShrink: 0,
    },
    list: {
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
    },
    row: {
        display: "flex",
        alignItems: "center",
        gap: "0.625rem",
        padding: "0.375rem 0.25rem 0.375rem 0.75rem",
        cursor: "pointer",
    },
    icon: {
        width: "30px",
        height: "30px",
        borderRadius: "6px",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
    },
    text: {
        flex: 1,
        minWidth: 0,
    },
    name: {
        display: "flex",
        alignItems: "center",
        gap: "0.375rem",
        minWidth: 0,
    },
    ellipsis: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    group: {
        padding: "0.5rem 0.75rem 0.25rem",
    },
} satisfies StyleSet

const formatTime = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })

/** Mark of a shared row ("From <name> - view only"). null for the user's own maps */
const sharedLabel = (L: ReturnType<typeof useShareLocale>["shared"], access: TargetAccess, ownerName: string | null) => access === "owner"
    ? null
    : `${ownerName ? L.owner.replace("{name}", ownerName) : L.owner_unknown} · ${access === "edit" ? L.edit : L.view}`

type RowMenu = { anchor: HTMLElement, map: MapTarget }

/** Left pane list of saved and shared maps */
export const MapList = ({ openMap, onOpen, onNew, onPeek, onPeekEnter, onPeekLeave, layers, tableStatus, seed }: Props) => {
    const { maps: L } = useMainLocale()
    const LL = L.list
    const LX = useStyleExportLocale()
    const LSH = useShareLocale()
    const maps = useMaps()
    const navigate = useNavigate()
    const { busy, rename, duplicate, remove } = useMapWrites(openMap)
    const { structure_update: LSU } = useMainLocale()
    const structureUpdater = useStructureUpdate()
    const [query, setQuery] = useState("")
    const [scope, setScope] = useState<Scope>("mine")
    const [menu, setMenu] = useState<RowMenu | null>(null)
    /** uid of the map being exported */
    const [exporting, setExporting] = useState<string | null>(null)
    const [sharing, setSharing] = useState<MapTarget | null>(null)
    // Target of the image tiles (URL, seed, PMTiles)
    const LR = useRasterLocale()
    const { layer_seed: LSeed, layer_pmtiles: LPm, data: { row: LRow } } = useMainLocale()
    const rasterEnabled = useRasterEnabled()
    const [raster, setRaster] = useState<{ kind: "url" | "seed" | "pmtiles", map: MapTarget } | null>(null)
    /** While "+ New map" is creating */
    const [creating, setCreating] = useState(false)
    const { current } = openMap
    const fonts = useServedFonts()
    // The open map's row mark is built from the current item list, not the saved version (so unsaved changes show too)
    const currentSymbols = useMemo(
        () => openMapSymbolsOf(openMap.items, new Map((layers ?? []).map(l => [l.uid, l])), fonts, uid => tableStatus.get(uid)?.data?.geom_type),
        [openMap.items, layers, fonts, tableStatus],
    )
    const openUid = current.kind === "saved" ? current.uid : null

    // Preview: notify after waiting once the pointer is on a row (null for the open map's row; see common/peek.ts)
    const peekRows = usePeekRows(onPeek, onPeekLeave)

    const count = (n: number, one: string, many: string) => (n === 1 ? one : many).replace("{n}", n.toLocaleString())
    /** Count of what is placed. Tables that are not layers are written separately ("1 layer · 1 table"; only the table part if there is no layer) */
    const itemCount = (total: number, tables = 0) => [
        ...(tables === 0 || total > tables ? [count(total - tables, L.layer_count_one, L.layer_count)] : []),
        ...(tables > 0 ? [count(tables, L.table_count_one, L.table_count)] : []),
    ].join(" · ")
    const needle = query.trim().toLocaleLowerCase()
    const matches = (name: string) => !needle || name.toLocaleLowerCase().includes(needle)

    const saved = useMemo(
        () => (maps.data ?? []).toSorted((a, b) => b.updated_at.localeCompare(a.updated_at)),
        [maps.data],
    )
    // Toggle between "Saved maps" and "Shared maps". One list is shown at a time
    const shownSaved = saved.filter(m => matches(m.name) && inScope(scope, m.access))
    // For the open map, the loaded version (name, count and time are newer than the list's) and the current item list when it has been read
    const openDoc = current.kind === "saved" ? current.doc : undefined

    const startNew = async () => {
        setCreating(true)
        try {
            await onNew()
        } finally {
            setCreating(false)
        }
    }

    const layerByUid = useMemo(() => new Map((layers ?? []).map(l => [l.uid, l])), [layers])
    const savedRow = (m: MapSummary) => {
        const doc = m.uid === openUid ? openDoc : undefined
        // The open map shows the current item list; other maps with unsaved changes show their item list for count and mark too
        const items = doc ? openMap.items : openMap.editedItems(m.uid)
        const symbols = doc ? currentSymbols
            : items ? openMapSymbolsOf(items, layerByUid, fonts, uid => tableStatus.get(uid)?.data?.geom_type)
                : m.symbols
        return (
            <MapRow
                key={m.uid}
                name={doc?.name ?? m.name}
                unsaved={openMap.unsaved.has(m.uid)}
                symbols={symbols}
                cover={(doc ?? m).cover ? coverUrl("maps", m.uid, (doc ?? m).cover!) : null}
                meta={[
                    sharedLabel(LSH.shared, m.access, m.owner_name),
                    items ? itemCount(items.length, tableItemsOf(items).length) : itemCount(m.layer_count),
                    formatTime((doc ?? m).updated_at),
                ].filter(Boolean).join(" · ")}
                onOpen={() => void onOpen(m.uid)}
                onHover={() => peekRows.later(m.uid === openUid ? null : m.uid)}
                onLeave={peekRows.clear}
                onMenu={anchor => setMenu({ anchor, map: doc ?? m })}
            />
        )
    }

    return (
        <Box style={styles.root} onMouseEnter={onPeekEnter} onMouseLeave={peekRows.stop}>
            {/* No heading (the rail at the left tells where the user is) */}
            <Stack spacing={1} style={styles.header}>
                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                    <TextField
                        size="small"
                        value={query}
                        onChange={e => setQuery(e.target.value)}
                        placeholder={LL.search}
                        slotProps={{
                            htmlInput: { "aria-label": LL.search },
                            input: {
                                startAdornment: <InputAdornment position="start"><Icon.Search fontSize="small" /></InputAdornment>,
                                endAdornment: <SearchClearAdornment value={query} onClear={() => setQuery("")} />,
                            },
                        }}
                        sx={{ flex: 1, minWidth: 0 }}
                    />
                    <Button size="small" variant="outlined" startIcon={<Icon.Add />} disabled={creating || busy} onClick={() => void startNew()} data-tour="map.new" sx={{ flexShrink: 0, whiteSpace: "nowrap" }}>{LL.new}</Button>
                </Stack>
                <ShareScopeToggle kind="map" value={scope} onChange={setScope} tour="map.scope" />
            </Stack>

            <Box style={styles.list}>

                {maps.isLoading && <Box sx={{ px: 1.5, py: 1 }}><CircularProgress size={16} /></Box>}
                {/* When there is nothing, a card points the way to the layers tab */}
                {maps.isSuccess && saved.length === 0 && (
                    <EmptyGuide title={LL.none}>
                        <EmptyCard icon={<Icon.Layer />} title={LL.empty_card.title} body={LL.empty_card.body} onClick={() => void navigate({ to: "/layers" })} />
                    </EmptyGuide>
                )}
                {maps.isSuccess && saved.length > 0 && shownSaved.length === 0 && (
                    <Typography variant="body2" sx={{ color: "text.secondary", px: 1.5, py: 1 }}>{saved.some(m => inScope(scope, m.access)) ? LL.no_match : scope === "mine" ? LL.none : LL.shared_none}</Typography>
                )}
                {shownSaved.map(savedRow)}
            </Box>

            <Menu anchorEl={menu?.anchor} open={!!menu} onClose={() => setMenu(null)}>
                {menu && [
                    // Rename is for the owner and edit-shared users (view-only users can only duplicate)
                    ...(menu.map.access !== "view"
                        ? [<MenuItem key="rename" dense disabled={busy} onClick={() => { setMenu(null); void rename(menu.map) }}>{L.actions.rename}</MenuItem>]
                        : []),
                    <MenuItem key="duplicate" dense disabled={busy} onClick={() => { setMenu(null); void duplicate(menu.map) }}>{L.actions.duplicate}</MenuItem>,
                    // Submenus by purpose (grouped the same way as the layer's more menu; shown in the first level when there is only one item)
                    <SubMenu key="g_share" label={LRow.groups.share} items={[
                        ...(menu.map.access === "owner"
                            ? [<MenuItem key="share" dense onClick={() => { setMenu(null); setSharing(menu.map) }}>{LSH.action}</MenuItem>]
                            : []),
                        ...(rasterEnabled && menu.map.access === "owner"
                            ? [<MenuItem key="raster_url" dense onClick={() => { setMenu(null); setRaster({ kind: "url", map: menu.map }) }}>{LR.url.action}</MenuItem>]
                            : []),
                    ]} />,
                    <SubMenu key="g_export" label={LRow.groups.export} items={[
                        <MenuItem key="style_export" dense onClick={() => { setMenu(null); setExporting(menu.map.uid) }}>{LX.action}</MenuItem>,
                        ...(rasterEnabled && menu.map.access === "owner" && seed
                            ? [
                                <MenuItem key="seed" dense onClick={() => { setMenu(null); setRaster({ kind: "seed", map: menu.map }) }}>{LSeed.title}</MenuItem>,
                                <MenuItem key="pmtiles" dense onClick={() => { setMenu(null); setRaster({ kind: "pmtiles", map: menu.map }) }}>{LPm.title}</MenuItem>,
                            ]
                            : []),
                    ]} />,
                    // Structure update (only for placed layers that are the user's own, or anyone's for admin; structure_update.ts). Allowed even in a view-only map if it holds the user's own layers
                    <MenuItem key="structure_update" dense disabled={busy} onClick={() => { setMenu(null); void structureUpdater.runMap(menu.map, layers) }}>{LSU.action}</MenuItem>,
                    // Only the owner and admins can delete (shared users cannot)
                    ...(menu.map.access === "owner"
                        ? [
                            <Divider key="delete_divider" />,
                            <MenuItem key="delete" dense disabled={busy} onClick={() => { setMenu(null); void remove(menu.map) }} sx={{ color: "error.main" }}>{L.actions.delete}</MenuItem>,
                        ]
                        : []),
                ]}
            </Menu>

            {/* Exporting uses the saved version (tells the user that unsaved changes of the open map are not included) */}
            {sharing && <ShareDialog key={sharing.uid} kind="map" uid={sharing.uid} name={sharing.name} onClose={() => setSharing(null)} />}
            {exporting && <StyleExportDialog key={exporting} target={{ kind: "map", uid: exporting }} unsaved={openMap.unsaved.has(exporting)} onClose={() => setExporting(null)} />}
            {raster?.kind === "url" && (
                <RasterUrlDialog key={raster.map.uid} target={{ kind: "map", uid: raster.map.uid, name: raster.map.name }} onClose={() => setRaster(null)} />
            )}
            {raster?.kind === "seed" && seed && (
                <LayerSeedDialog
                    key={raster.map.uid}
                    target={{ kind: "maps", uid: raster.map.uid, name: raster.map.name }}
                    onClose={() => setRaster(null)}
                    getBounds={seed.getBounds}
                    pickRect={seed.pickRect}
                />
            )}
            {raster?.kind === "pmtiles" && seed && (
                <LayerPmtilesDialog key={raster.map.uid} target={{ kind: "maps", uid: raster.map.uid, name: raster.map.name }} onClose={() => setRaster(null)} />
            )}
        </Box>
    )
}

/**
 * One row of the list (mark, name, count and time below, more menu). Clicking the row goes into that map's contents.
 * The mark is the cover image if there is one, otherwise the legend symbols of the front layers overlapped (a map without layers gets a map picture).
 * No row is special (the open map is not highlighted either).
 */
const MapRow = ({ name, meta, symbols = [], cover = null, unsaved = false, onOpen, onHover, onLeave, onMenu }: {
    name: string
    meta: string
    symbols?: readonly LegendSymbol[]
    /** URL of the cover image (shown instead of the mark when present) */
    cover?: string | null
    unsaved?: boolean
    onOpen: () => void
    onHover?: () => void
    onLeave?: () => void
    onMenu?: (anchor: HTMLElement) => void
}) => {
    const { maps: L } = useMainLocale()
    return (
        <Box
            role="button"
            tabIndex={0}
            style={styles.row}
            // Pointed at by the guide screenshots (docs-site/scripts/shots/list.mts)
            data-tour="map.row"
            onClick={onOpen}
            onMouseEnter={onHover}
            onMouseLeave={onLeave}
            onKeyDown={e => {
                if (e.target === e.currentTarget && ["Enter", " "].includes(e.key)) {
                    e.preventDefault()
                    onOpen()
                }
            }}
            sx={{
                "&:hover": { bgcolor: "action.hover" },
                "&:focus-visible": { outline: 2, outlineColor: "primary.main", outlineStyle: "solid", outlineOffset: -2 },
            }}
        >
            {cover
                ? <Box component="img" src={cover} alt="" loading="lazy" style={styles.icon} sx={{ objectFit: "cover", bgcolor: "action.selected" }} />
                : symbols.length
                ? <MapSymbols symbols={symbols} />
                : (
                    <Box style={styles.icon} sx={{ bgcolor: "action.selected" }}>
                        <Icon.Map fontSize="small" sx={{ color: "text.secondary" }} />
                    </Box>
                )}
            <Box style={styles.text}>
                <Box style={styles.name}>
                    <Typography variant="body2" component="span" style={styles.ellipsis} sx={{ minWidth: 0 }}>{name}</Typography>
                    {unsaved && <Typography variant="caption" sx={{ color: "warning.main", whiteSpace: "nowrap", flexShrink: 0 }}>{`● ${L.unsaved}`}</Typography>}
                </Box>
                <Typography variant="caption" component="div" style={styles.ellipsis} sx={{ color: "text.secondary" }}>{meta}</Typography>
            </Box>
            {onMenu && (
                <IconButton size="small" aria-label={L.more} onClick={e => { e.stopPropagation(); onMenu(e.currentTarget) }}>
                    <Icon.MoreMenu fontSize="small" />
                </IconButton>
            )}
        </Box>
    )
}
