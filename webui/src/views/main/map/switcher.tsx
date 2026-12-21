import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useMainLocale, useMapPrintLocale, useShareLocale, useStyleExportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, ButtonGroup, IconButton, Menu, MenuItem, Tooltip, Typography } from "@mui/material"
import { type MapCreateRequest, type MapDoc, type MapUpdateRequest, type MapViewState } from "kazamap-shared/types/maps"
import type * as maplibregl from "maplibre-gl"
import { useState } from "react"
import { MAP_WRITE_RAW, type WriteResponse, copyName, mapApiPath, useMapWrites } from "./actions"
import { MapSaveDialog, type MapSaveResult, type MapSaveTable } from "./save"
import { useTableDisplayNames } from "./utils"
import { ShareDialog } from "../share/dialog"
import { StyleExportDialog } from "../style_export"
import type { TableLayerStatus } from "../table/layer_status"
import { type OpenMapItem, type OpenMapStore, tableItemStyle, tableItemsOf, toMapLayers, useCreateTableLayers } from "./open_map"
import { LegendSymbolOf } from "kazamap-shared/style"
import { geomKind } from "../layer/default_layers"

// Top bar above the open map: [map name, rename] [unsaved marker] [Save v] [Print] [more menu].
// Switching, duplicating and deleting maps is done in the map list of the left pane (map/list.tsx). The open map is always a saved map.
// The more menu has Share, Export style (the saved version as style JSON) and the cover image actions.
// If the item list has tables that are not layers yet, the save dialog offers to make them layers and save them together (on by default):
// the web UI sends POST /layers once per table, then PUT /maps (POST /maps for Save as). If any layer cannot be made, the map is not saved;
// the tables that did become layers are replaced in the list, and the user is told.
// Tables left unchecked are not saved with the map but stay in the list (still unsaved).
// The view (center and zoom) is taken from the map at Save / Save as, so moving the map does not make it unsaved.
// Style edits in the drawer go into the map's items as they are made, so saving the map also saves them.

type Props = {
    openMap: OpenMapStore
    /** Current view of the map (null until the map is ready) */
    getView: () => MapViewState | null
    /** Hides the map (right pane). The header button shows it again (main/index.tsx) */
    onHide?: () => void
    /** Reference labels are shown. They are not saved, which the Save tooltip and the save dialog say */
    refLabelShown?: boolean
    /** On-the-fly layers of the tables in the item list (used for their geometry type when saving) */
    tableStatus: Map<string, TableLayerStatus>
    /** Opens Print / PDF. name is the map name, the default title. Not passed until the map is ready */
    onPrint?: (name: string | null) => void
    /** MapLibre instance of the open map, used to capture the cover image (not possible until it is ready) */
    map?: maplibregl.Map | null
}

const styles = {
    bar: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.5rem",
        minWidth: 0,
    },
    name: {
        minWidth: 0,
        maxWidth: "60%",
        display: "flex",
        alignItems: "center",
        gap: "0.375rem",
        paddingLeft: "0.25rem",
    },
    nameText: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
} satisfies StyleSet

export const MapSwitcher = ({ openMap, getView, onHide, refLabelShown = false, tableStatus, onPrint, map = null }: Props) => {
    const { maps: L, shell: LShell, layer_save: LS } = useMainLocale()
    const LP = useMapPrintLocale()
    const LX = useStyleExportLocale()
    const LSH = useShareLocale()
    const { Post, Put } = UseApiManager()
    const { busy: writing, write, onConflict, rename, captureCover, removeCover } = useMapWrites(openMap)
    const [saveMenu, setSaveMenu] = useState<HTMLElement | null>(null)
    // True while making layers (writing covers the map write itself)
    const [making, setMaking] = useState(false)
    const busy = writing || making
    /** uid of the map being exported */
    const [exporting, setExporting] = useState<string | null>(null)
    const [sharing, setSharing] = useState<{ uid: string, name: string } | null>(null)
    const [moreMenu, setMoreMenu] = useState<HTMLElement | null>(null)
    const displayNames = useTableDisplayNames()
    // Save dialog; while open, holds the resolver for its result
    const [saveDialog, setSaveDialog] = useState<{ title: string, defaultName: string | null, tables: MapSaveTable[], resolve: (r: MapSaveResult | null) => void } | null>(null)
    const { current } = openMap
    const openUid = current.kind === "saved" ? current.uid : null
    const currentName = current.kind === "saved" ? current.doc?.name ?? null : null
    // Style edits in the drawer are already in the map's items, so only the map's own dirty flag matters
    const dirty = openMap.dirty
    // Shared map: with view access, the only save is Save a copy (the owner's map cannot be changed). With edit access it can be saved (the list hides delete and share)
    const sharedDoc = current.kind === "saved" && current.doc && current.doc.access !== "owner" ? current.doc : null
    const viewOnly = sharedDoc?.access === "view"

    /** Shows the save dialog, or skips it when there is no name to ask and no table to make a layer. Resolves to null on cancel */
    const askSave = (title: string, defaultName: string | null): Promise<MapSaveResult | null> => {
        const tables = tableItemsOf(openMap.items).map((t): MapSaveTable => {
            const geomType = tableStatus.get(t.uid)?.data?.geom_type ?? t.geomType
            return { uid: t.uid, name: displayNames.get(t.uid) ?? t.name, color: t.color, geomType, symbol: LegendSymbolOf(tableItemStyle(t, geomType), geomKind(geomType)) }
        })
        if (defaultName === null && !tables.length) { return Promise.resolve({ name: null, layers: new Map() }) }
        return new Promise(resolve => setSaveDialog({ title, defaultName, tables, resolve }))
    }

    const createLayers = useCreateTableLayers(tableStatus)
    /**
     * Makes layers from the tables in names (useCreateTableLayers) and returns the items to save, with those tables replaced by
     * their layers (other tables stay). If any layer cannot be made, replaces only the ones made, tells the user and returns null:
     * the map is not saved, and Retry saves again.
     */
    const makeLayers = async (names: Map<string, string>): Promise<OpenMapItem[] | null> => {
        const items = openMap.items
        const targets = tableItemsOf(items).filter(t => names.has(t.uid))
        if (!targets.length) { return items }
        setMaking(true)
        let made: Map<string, string>
        try {
            made = await createLayers(targets.map(item => ({ item, name: names.get(item.uid)! })))
        } finally {
            setMaking(false)
        }
        if (made.size < targets.length) {
            openMap.replaceWithLayers(made)
            const text = made.size ? L.tables.failed.replace("{n}", (targets.length - made.size).toLocaleString()) : L.tables.failed_all
            if (await getDialog().confirm(text, { okLabel: L.tables.retry })) {
                void save()
            }
            return null
        }
        return items.map(i => i.kind === "table" && made.has(i.uid) ? { kind: "layer", uid: made.get(i.uid)!, visible: i.visible, opacity: i.opacity } : i)
    }
    const saveAs = async () => {
        const r = await askSave(L.save_as, current.kind === "saved" && current.doc ? copyName(L.copy_name, current.doc.name) : "")
        if (!r?.name) { return }
        const items = await makeLayers(r.layers)
        if (items) { await saveAsMap(r.name, items) }
    }
    const saveAsMap = async (name: string, items: OpenMapItem[]) => {
        const res = await write<MapDoc>(() => Post<WriteResponse<MapDoc>, true>("maps", {
            name,
            layers: toMapLayers(openMap.withoutSameStyles(items), openMap.missing),
            basemap: openMap.basemap,
            view: getView(),
        } satisfies MapCreateRequest, MAP_WRITE_RAW))
        if (!res.ok || !res.row) { return }
        // The changes moved to the new map, so drop the unsaved changes of the original map (they are kept per map)
        if (current.kind === "saved") { openMap.discard(current.uid) }
        openMap.applySaved(res.row, items)
    }

    const save = async () => {
        if (viewOnly) { return saveAs() }
        if (current.kind !== "saved" || !dirty || !openMap.base) { return }
        const r = await askSave(L.save, null)
        if (!r) { return }
        const items = await makeLayers(r.layers)
        if (!items) { return }
        const res = await write<MapDoc>(() => Put<WriteResponse<MapDoc>, true>(mapApiPath(current.uid), {
            base_created_at: openMap.base!,
            layers: toMapLayers(openMap.withoutSameStyles(items), openMap.missing, openMap.keep),
            basemap: openMap.basemap,
            view: getView(),
        } satisfies MapUpdateRequest, MAP_WRITE_RAW))
        if (res.ok && res.row) { openMap.applySaved(res.row, items) }
        if (!res.ok && res.reason === "conflict") { await onConflict(current.uid) }
    }

    return (
        <Box style={styles.bar} sx={{ bgcolor: "background.paper" }}>
            {onHide && (
                <Tooltip title={LShell.preview_hide}>
                    <IconButton size="small" onClick={onHide} aria-label={LShell.preview_hide}>
                        <Icon.Forward fontSize="small" />
                    </IconButton>
                </Tooltip>
            )}
            <Box style={styles.name}>
                <Icon.Map fontSize="small" sx={{ color: "text.secondary", flexShrink: 0 }} />
                <Typography variant="subtitle2" component="span" style={styles.nameText}>{currentName ?? L.loading}</Typography>
                {current.kind === "saved" && current.doc && current.doc.access !== "view" && (
                    <Tooltip title={L.actions.rename}>
                        <span>
                            <IconButton size="small" aria-label={L.actions.rename} disabled={busy} onClick={() => current.doc && void rename(current.doc)}>
                                <Icon.Rename sx={{ fontSize: 16 }} />
                            </IconButton>
                        </span>
                    </Tooltip>
                )}
            </Box>
            {sharedDoc && (
                <Typography variant="caption" noWrap style={styles.nameText} sx={{ color: "text.secondary", minWidth: 0, flexShrink: 1 }}>
                    {`${sharedDoc.owner_name ? LSH.shared.owner.replace("{name}", sharedDoc.owner_name) : LSH.shared.owner_unknown} · ${sharedDoc.access === "edit" ? LSH.shared.edit : LSH.shared.view}`}
                </Typography>
            )}
            {dirty && (
                <Typography variant="caption" sx={{ color: "warning.main", whiteSpace: "nowrap" }}>{`● ${L.unsaved}`}</Typography>
            )}
            <Box sx={{ flex: 1 }} />
            {/* Save stands out only when there are changes. Save overwrites; the arrow opens Overwrite / Save as.
                Style edits are part of the map's items, so they are saved too. */}
            {/* While reference labels are shown, the tooltip says they are not saved (overwriting has no dialog to say it) */}
            <Tooltip title={viewOnly ? LSH.copy_save_hint : refLabelShown ? LS.ref_label_note : ""}>
                <Box component="span" sx={{ display: "inline-flex", flexShrink: 0 }}>
                    {viewOnly ? (
                        <Button size="small" variant={dirty ? "contained" : "text"} disableElevation disabled={busy} onClick={() => void saveAs()}>
                            {LSH.copy_save}
                        </Button>
                    ) : (
                        <ButtonGroup size="small" variant={dirty ? "contained" : "text"} disableElevation sx={{ flexShrink: 0 }}>
                            <Button disabled={busy || !dirty || !openMap.base} onClick={() => void save()}>
                                {L.save}
                            </Button>
                            <Button disabled={busy || current.kind !== "saved" || !current.doc} aria-label={L.save_menu} aria-haspopup="menu" onClick={e => setSaveMenu(e.currentTarget)} sx={{ px: 0.25, minWidth: 0 }}>
                                <Icon.DropdownMenu fontSize="small" />
                            </Button>
                        </ButtonGroup>
                    )}
                </Box>
            </Tooltip>
            <Tooltip title={LP.action}>
                <span>
                    <IconButton size="small" aria-label={LP.action} disabled={!onPrint} data-tour="map.print" onClick={() => onPrint?.(current.kind === "saved" ? current.doc?.name ?? null : null)}>
                        <Icon.Print fontSize="small" />
                    </IconButton>
                </span>
            </Tooltip>
            <Tooltip title={L.map_more}>
                <IconButton size="small" aria-label={L.map_more} onClick={e => setMoreMenu(e.currentTarget)} data-tour="map.more">
                    <Icon.MoreMenu fontSize="small" />
                </IconButton>
            </Tooltip>
            {/* More menu of the open map: share, export (the saved version) and cover image */}
            <Menu anchorEl={moreMenu} open={!!moreMenu} onClose={() => setMoreMenu(null)}>
                {current.kind === "saved" && current.doc?.access === "owner" && (
                    <MenuItem dense data-tour="menu.map-share" onClick={() => { setMoreMenu(null); if (current.doc) { setSharing({ uid: current.doc.uid, name: current.doc.name }) } }}>{LSH.action}</MenuItem>
                )}
                <MenuItem dense disabled={!openUid} onClick={() => { setMoreMenu(null); setExporting(openUid) }}>{LX.action}</MenuItem>
                {/* Cover image: only for those who can save (owner, edit share, admin). It belongs to the saved version, so only for saved maps */}
                {current.kind === "saved" && current.doc && current.doc.access !== "view" && [
                    <MenuItem key="cover" dense disabled={busy || !map} onClick={() => { setMoreMenu(null); if (current.doc && map) { void captureCover(current.doc, map) } }}>{L.cover.capture}</MenuItem>,
                    ...(current.doc.cover
                        ? [<MenuItem key="cover_remove" dense disabled={busy} onClick={() => { setMoreMenu(null); if (current.doc) { void removeCover(current.doc) } }}>{L.cover.remove}</MenuItem>]
                        : []),
                ]}
            </Menu>
            <Menu anchorEl={saveMenu} open={!!saveMenu} onClose={() => setSaveMenu(null)}>
                <MenuItem dense disabled={!dirty || !openMap.base} onClick={() => { setSaveMenu(null); void save() }}>{L.overwrite}</MenuItem>
                <MenuItem dense onClick={() => { setSaveMenu(null); void saveAs() }}>{L.save_as}</MenuItem>
            </Menu>

            {/* Dialogs. Style export uses the saved version and tells the user when the open map has unsaved changes */}
            {saveDialog && (
                <MapSaveDialog
                    title={saveDialog.title}
                    defaultName={saveDialog.defaultName}
                    tables={saveDialog.tables}
                    note={refLabelShown ? LS.ref_label_note : null}
                    onClose={r => {
                        setSaveDialog(null)
                        saveDialog.resolve(r)
                    }}
                />
            )}
            {sharing && <ShareDialog key={sharing.uid} kind="map" uid={sharing.uid} name={sharing.name} onClose={() => setSharing(null)} />}
            {exporting && <StyleExportDialog key={exporting} target={{ kind: "map", uid: exporting }} unsaved={exporting === openUid && dirty} onClose={() => setExporting(null)} />}
        </Box>
    )
}
