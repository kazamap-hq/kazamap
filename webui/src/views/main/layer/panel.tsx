import UseApiManager from "@_manager/api"
import { AppDataContext } from "@_data/index"
import { useDataExportLocale, useMainLocale, useRasterLocale, useShareLocale, useStyleExportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Autocomplete,
    Box,
    Button,
    Chip,
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
    Divider,
    IconButton,
    LinearProgress,
    List,
    ListItemButton,
    type ListItemButtonProps,
    ListItemIcon,
    ListItemText,
    Menu,
    MenuItem,
    Stack,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
} from "@mui/material"
import { type UseQueryResult, useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import {
    LAYER_NAME_MAX_LENGTH,
    LAYER_SOURCE_KINDS,
    LAYER_TAGS_MAX,
    LAYER_TAG_MAX_LENGTH,
    type Layer,
    type LayerAutoPmtilesSetting,
    type LayerAutoSeedMaxZoom,
    type LayerRasterShape,
    type LayerSimplify,
    type LayerDuplicateRequest,
    type LayerErrorReason,
    type LayerSourceKind,
    type LayerTableStatus,
    type LayerUpdateRequest,
} from "kazamap-shared/types/layers"
import type { LayerVisibility } from "kazamap-shared/types"
import type { CoverUpdateRequest, TargetAccess } from "kazamap-shared/types/shares"
import type * as maplibregl from "maplibre-gl"
import { getDialog } from "@_components/useDialog"
import { CaptureCover } from "../map/cover_capture"
import { OpenableTableUid } from "./actions"
import { coverUrl } from "../map/actions"
import { useAllLayers } from "../map/utils"
import type { TableOverviewSetting } from "kazamap-shared/types/tables"
import { type MouseEvent, useContext, useMemo, useState } from "react"
import { DataExportDialog } from "../data/export"
import { LayerAutoPmtilesDialog } from "./auto_pmtiles"
import { LayerAutoSeedDialog } from "./auto_seed"
import { LayerSimplifyDialog } from "./simplify"
import { LayerPublishDialog, LayerTileColumnsDialog } from "./tile_columns"
import { LayerOverviewDialog } from "../overview_setting"
import { LayerSeedDialog } from "./seed"
import { LayerPmtilesDialog } from "./pmtiles"
import { PMTILES_VECTOR_SOURCE_KINDS } from "./pmtiles/api"
import { RasterUrlDialog } from "../raster/tiles"
import { useRasterEnabled } from "../raster/shape"
import type { SeedBbox } from "./seed/api"
import { SearchField } from "@_src/components/search_field"
import type { MapAddTarget } from "../add_to_map_menu"
import { AddToMapMenu, MakeMapFooter } from "../add_to_map_menu"
import { SubMenu } from "../common/sub_menu"
import { PanelShell, PickBar } from "../panels"
import { useNavigate } from "@tanstack/react-router"
import { EmptyCard, EmptyGuide } from "../data/empty"
import { LayerSymbol } from "../map/legend_symbol"
import { usePeekRows } from "../common/peek"
import { SELECT_ICON_CLASS, noSelectSx, pressingSx, selectIconSx, useRowPress } from "../common/row_press"
import { layerSymbolOf } from "../map/legend_symbols"
import { ShareScopeToggle } from "../share/scope"
import { ShareDialog } from "../share/dialog"
import { CanUpdateStructure, useStructureUpdate } from "./structure_update"
import { StyleExportDialog } from "../style_export"
import { AreaErrorBoundary } from "@_components/error_report"
import { useAuthRoles } from "../auth_roles"
import { type Scope, inScope } from "../share/scope_filter"

// "Layers" on the left rail: the list of the user's own layers (GET /layers). Name search, tags (must have all chosen ones; same as the data list), kind,
// representative color, and source table state.
// Row actions: show on the open map (checkbox), open (move to its extent and edit the style), rename, edit tags, duplicate,
// open table (table layers; to the source table's table view; look at the data in the grid or query tab), edit SQL (query layers; put into the SQL panel),
// import table changes (when changed; rebuild with PUT),
// tile generation (seed; with the export permission; layer_seed/), export to PMTiles (same permission; query layers; layer_pmtiles/),
// automatic seed (query layers; whoever can update the layer = whoever sees it in the list; layer_auto_seed.tsx),
// automatic PMTiles export (query layers; setting it needs the export permission, stopping it is open to anyone when set; layer_auto_pmtiles.tsx),
// simplification (per polygon, or merged as tiling polygons; both kinds; layer_simplify.tsx),
// zoom simplification display (whether to draw zoomed-out levels as a heatmap of levels; both kinds; overview_setting.tsx),
// style export (style JSON for MapLibre and Mapbox; anyone who sees it in the list; style_export/) and delete.
// After a write, ['layers'] is invalidated (the save dialog, the overlay side and the open map look at the same list)

type KindFilter = "all" | LayerSourceKind
const KIND_FILTERS: KindFilter[] = ["all", ...LAYER_SOURCE_KINDS]

/** Source table states shown in the list (ok is not shown) */
type NoticeTableStatus = Exclude<LayerTableStatus, "ok">
const NOTICE_TABLE_STATUSES: NoticeTableStatus[] = ["changed", "untracked", "deleted", "not_visible"]

type DialogKind = "rename" | "tags" | "auto_seed" | "auto_pmtiles" | "simplify" | "overview" | "tile_columns" | "publish" | "delete"
/** back: dialog to return to when closed (the "Columns in tiles" opened from the publish confirmation returns to the publish confirmation after save or cancel) */
type Dialogs = { kind: DialogKind, layer: Layer, back?: DialogKind } | null
type Notice = { severity: "success" | "warning" | "error", text: string } | null
type WriteResponse = { rows?: Layer[], reason?: LayerErrorReason, message?: string }

const styles = {
    body: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        minHeight: "100%",
    },
    secondary: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        display: "block",
    },
    dialogForm: {
        paddingTop: "0.5rem",
    },
} satisfies StyleSet

/** Marker of a shared row ("From A - view only"). null for the user's own layers */
const sharedLabel = (L: ReturnType<typeof useShareLocale>["shared"], access: TargetAccess, ownerName: string | null) => access === "owner"
    ? null
    : `${ownerName ? L.owner.replace("{name}", ownerName) : L.owner_unknown} · ${access === "edit" ? L.edit : L.view}`

/** Second line of the list: schema.name for table layers, the first line of the SQL for query layers */
const describe = (layer: Layer) => layer.source.kind === "table"
    ? (layer.table?.table_name ? `${layer.table.table_schema}.${layer.table.table_name}` : layer.source.table_uid)
    : (layer.source.sql ?? "").split("\n").map(s => s.trim()).find(Boolean) ?? ""

/** State of the source table (table layers only; the SQL of a query layer is not tied to a source table) */
const tableNotice = (layer: Layer): NoticeTableStatus | null => {
    const status = layer.source.kind === "table" ? layer.table?.status ?? null : null
    return NOTICE_TABLE_STATUSES.find(s => s === status) ?? null
}

/** Name for a duplicate ("Copy of <original name>"; the original name is shortened if it would exceed the limit) */
const copyName = (template: string, name: string) => {
    const over = template.replace("{name}", name).length - LAYER_NAME_MAX_LENGTH
    return template.replace("{name}", over > 0 ? name.slice(0, Math.max(1, name.length - over)) : name)
}

/** Source layers that can be exported to PMTiles (those that can be cache) */
const PMTILES_SOURCE_KINDS = PMTILES_VECTOR_SOURCE_KINDS
/** Source layers for which automatic seed can be set (those that can be cache; the API uses the same check and returns 400 for the rest) */
const AUTO_SEED_SOURCE_KINDS: Layer["source"]["kind"][] = ["query"]
// A table can be opened only while its source table is still visible (if untraceable, gone or without permission, opening finds nothing)

/** Number in selection order (the left marker while selecting; same size as the data chip) */
const PickTag = ({ n }: { n: number }) => (
    <Box
        sx={{
            width: 28, height: 28, borderRadius: "8px", display: "flex", alignItems: "center", justifyContent: "center",
            fontWeight: 700, fontSize: "0.875rem", color: "primary.contrastText", bgcolor: "primary.main",
        }}
    >
        {n}
    </Box>
)

/** Layer list row: press = open; long press, Cmd/Ctrl + click, or a press while two or more are selected = select / deselect (row_press.ts; same as the data list) */
const LayerRowButton = ({ selecting, onSelect, onOpen, sx, ...rest }: Omit<ListItemButtonProps, "onClick" | "onSelect"> & {
    selecting: boolean
    onSelect: () => void
    onOpen: () => void
}) => {
    const rowPress = useRowPress({ selecting, onSelect, onOpen })
    return (
        <ListItemButton
            {...rest}
            {...rowPress.handlers}
            // A long press on a touch screen also makes the browser fire contextmenu. The long press goes to selecting
            onContextMenu={e => { if (rowPress.isTouchPress()) { e.preventDefault() } }}
            sx={[noSelectSx, pressingSx(rowPress.pressing), ...(Array.isArray(sx) ? sx : [sx])]}
        />
    )
}

export const LayerPanel = ({ layers, onAddToMap, addTargets, selected, picked, picking = false, onTogglePick, onClearPicked, unsavedStyle = null, onOpen, onOpenTable, onEditSql, onRemoved, seed, getMap, onPeek, onPeekEnter, onPeekLeave }: {
    /** GET /layers (useLayers) */
    layers: UseQueryResult<Layer[]>
    /** Add to map ("Make a map" in the footer = the open ones; "Add to map" in the more menu = that row) */
    onAddToMap: (layers: readonly Layer[], target: MapAddTarget) => void
    /** Destinations to add to (saved maps that can be changed, a new map) */
    addTargets: readonly MapAddTarget[]
    /** Layer open (being fixed in the drawer; /layer/:uid in the URL) */
    selected: string | null
    /** Selected layers (in selection order. Overlaid on the right map and made into a map from the footer; the open one is included) */
    picked: readonly string[]
    /** Selection started by long press, left marker or Cmd/Ctrl + click (shows numbers even for one selected) */
    picking?: boolean
    /** Select / deselect (long press, left marker, Cmd/Ctrl + click, or a press while two or more are selected) */
    onTogglePick: (layer: Layer) => void
    /** Esc: clear the selection */
    onClearPicked: () => void
    /** Layers with changes not saved to the style (tells the user they are not in the export) */
    unsavedStyle?: string | null
    onOpen: (layer: Layer) => void
    /** Open the table view of the source table (table layers) */
    onOpenTable?: (tableUid: string) => void
    /** Put into the SQL panel (not passed when SQL is not available) */
    onEditSql?: (layer: Layer) => void
    /** Deleted (closes it if it is the open layer) */
    onRemoved?: (layer: Layer) => void
    /** Endpoint by which the seed dialog takes the extent from the right map (not passed without the export permission; canExport from /auth/me) */
    seed?: {
        getBounds: () => SeedBbox | null
        pickRect: () => Promise<SeedBbox | null>
    }
    /** Right map (captures the cover image) */
    getMap?: () => maplibregl.Map | null
    /** Row preview: notifies after hovering a row for a moment (passed only when nothing is open; peek.ts) */
    onPeek?: (uid: string | null) => void
    /** The cursor entered / left the list (the caller combines this with the right map to decide when the preview stops) */
    onPeekEnter?: () => void
    onPeekLeave?: (e: MouseEvent) => void
}) => {
    const { layer_panel: L, layer_save: LS, maps: LM, structure_update: LSU, data: { row: LRow } } = useMainLocale()
    const structureUpdater = useStructureUpdate()
    const LX = useStyleExportLocale()
    const LSH = useShareLocale()
    const { Post, Put, Delete } = UseApiManager()
    const queryClient = useQueryClient()
    const peekRows = usePeekRows(onPeek, onPeekLeave)
    const [search, setSearch] = useState("")
    const [kind, setKind] = useState<KindFilter>("all")
    // Toggle between "Saved layers" and "Shared layers"
    const [scope, setScope] = useState<Scope>("mine")
    const navigate = useNavigate()
    const [menu, setMenu] = useState<{ anchor: HTMLElement, layer: Layer } | null>(null)
    // Window of the destinations for "Add to map" in the more menu (same window as the footer)
    const [addMenu, setAddMenu] = useState<{ anchor: HTMLElement, layer: Layer } | null>(null)
    const [dialog, setDialog] = useState<Dialogs>(null)
    const [seedLayer, setSeedLayer] = useState<Layer | null>(null)
    const [pmtilesLayer, setPmtilesLayer] = useState<Layer | null>(null)
    // URL of image tiles (only when tile-server can render images. The URL needs no authentication, like the .pbf served, so anyone who can see the layer can use it)
    const [rasterUrlLayer, setRasterUrlLayer] = useState<Layer | null>(null)
    const rasterEnabled = useRasterEnabled()
    const LR = useRasterLocale()
    const [exportLayer, setExportLayer] = useState<Layer | null>(null)
    const [shareLayer, setShareLayer] = useState<Layer | null>(null)
    // Data export: owner or admin (the api uses the same check and returns 404 otherwise). The role recorded in the layer is what is read
    const LDX = useDataExportLocale()
    const { state: appState } = useContext(AppDataContext)
    const [dataExportLayer, setDataExportLayer] = useState<Layer | null>(null)
    const canDataExportOf = (layer: Layer) => appState.user?.canDataExport === true
        && (appState.user.role === "admin" || (!!layer.created_user_uid && layer.created_user_uid.trim() === appState.user.uid))
    const [newName, setNewName] = useState("")
    const [newTags, setNewTags] = useState<string[]>([])
    const [selectedTags, setSelectedTags] = useState<string[]>([])
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState<Notice>(null)

    // "All": admin gets everyone's layers (GET /layers?all=1). Non-admin gets both saved and shared (the list as it is)
    const isAdmin = appState.user?.role === "admin"
    const allLayers = useAllLayers(scope === "all" && isAdmin)
    const listed = scope === "all" && isAdmin ? allLayers.data ?? layers.data : layers.data
    const isOthers = (l: Layer) => l.access === "owner" && !!l.created_user_uid && l.created_user_uid.trim() !== appState.user?.uid
    const allTags = useMemo(() => _.sortBy(_.uniq(_.flatMap(listed ?? [], l => l.tags))), [listed])
    // Tags that vanished from the list are dropped from the selection (so removing the last one does not leave an empty list)
    const activeTags = selectedTags.filter(t => allTags.includes(t))
    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase()
        return (listed ?? []).filter(l => (kind === "all" || l.source.kind === kind)
            && inScope(scope, l.access)
            && (!q || l.name.toLowerCase().includes(q) || describe(l).toLowerCase().includes(q))
            && activeTags.every(t => l.tags.includes(t)))
    }, [listed, search, kind, activeTags, scope])

    const errorText = (reason: string | undefined, message?: string) =>
        [reason && reason in LS.errors ? LS.errors[reason as keyof typeof LS.errors] : LS.errors.load_failed, message].filter(Boolean).join("\n")

    /** Write (does not throw because it reads reason from the body of 4xx/5xx). On success the list is reloaded */
    const write = async (call: () => Promise<{ status: number, data?: WriteResponse }>, done: (data: WriteResponse | undefined) => string) => {
        setBusy(true)
        setNotice(null)
        try {
            const res = await call()
            void queryClient.invalidateQueries({ queryKey: ["layers"] })
            if (res.status === 200) {
                setNotice({ severity: "success", text: done(res.data) })
                return true
            }
            const reason = res.data?.reason ?? (res.status === 404 ? "not_found" : undefined)
            setNotice({ severity: reason === "conflict" ? "warning" : "error", text: errorText(reason, res.data?.message) })
            return false
        } catch (e) {
            console.error("[LAYER_PANEL]", "write failed", e)
            setNotice({ severity: "error", text: errorText(undefined) })
            return false
        } finally {
            setBusy(false)
        }
    }
    const raw = { responseRaw: true as const, validateStatus: () => true }
    const path = (layer: Layer, sub = "") => `layers/${encodeURIComponent(layer.uid)}${sub}`

    // Cover: captures the open map's view (when only a layer is open, that layer's view).
    // Everything visible is captured, so a confirmation says so (warning only). The version goes up by one, so the list is reloaded (write does it)
    const captureLayerCover = async (layer: Layer) => {
        const map = getMap?.()
        if (!map) { return }
        if (!await getDialog().confirm(LM.cover.capture_confirm, { okLabel: LM.cover.capture_ok })) { return }
        setBusy(true)
        let image: string | null = null
        try {
            image = await CaptureCover(map)
        } catch (e) {
            console.error("[LAYER_PANEL]", "cover capture failed", e)
        } finally {
            setBusy(false)
        }
        if (!image) { return setNotice({ severity: "error", text: LM.cover.failed }) }
        await write(
            () => Put<WriteResponse, true>(path(layer, "/cover"), { image } satisfies CoverUpdateRequest, raw),
            () => L.done.cover.replace("{name}", layer.name),
        )
    }
    // Publishing / unpublishing tiles (strict mode only): public serves without permission (anyone who knows the URL can read it, even if not signed in),
    // so the columns that go in tiles are shown for confirmation (LayerPublishDialog). Going back to private needs no confirmation
    const setVisibility = (layer: Layer, visibility: LayerVisibility) => write(
        () => Put<WriteResponse, true>(path(layer, "/visibility"), { visibility }, raw),
        () => L.done[visibility].replace("{name}", layer.name),
    )
    // Confirm once before deleting
    const removeLayerCover = async (layer: Layer) => {
        if (!await getDialog().confirm(LM.cover.remove_confirm.replace("{name}", layer.name), { title: LM.cover.remove, okLabel: LM.cover.remove_ok, okProps: { color: "error" } })) { return }
        await write(
            () => Delete<WriteResponse, true>(path(layer, "/cover"), undefined, raw),
            () => L.done.cover_remove.replace("{name}", layer.name),
        )
    }

    const rename = async () => {
        if (dialog?.kind !== "rename") { return }
        const { layer } = dialog
        const name = newName.trim()
        const ok = await write(
            () => Put<WriteResponse, true>(path(layer), { base_created_at: layer.updated_at, name } satisfies LayerUpdateRequest, raw),
            data => L.done.rename.replace("{name}", data?.rows?.[0]?.name ?? name),
        )
        if (ok) { setDialog(null) }
    }
    // Tags only (tile-server is not called)
    const saveTags = async () => {
        if (dialog?.kind !== "tags") { return }
        const { layer } = dialog
        const ok = await write(
            () => Put<WriteResponse, true>(path(layer), { base_created_at: layer.updated_at, tags: newTags } satisfies LayerUpdateRequest, raw),
            () => L.done.tags.replace("{name}", layer.name),
        )
        if (ok) { setDialog(null) }
    }
    // Only the automatic seed zoom and the image shape (tile-server does not rebuild)
    const saveAutoSeed = (layer: Layer, value: LayerAutoSeedMaxZoom, raster: LayerRasterShape | null) => write(
        () => Put<WriteResponse, true>(path(layer), { base_created_at: layer.updated_at, auto_seed_max_zoom: value, auto_seed_raster: raster } satisfies LayerUpdateRequest, raw),
        () => L.done.auto_seed.replace("{name}", layer.name),
    )
    // Only the automatic PMTiles export setting (tile-server does not rebuild)
    const saveAutoPmtiles = (layer: Layer, value: LayerAutoPmtilesSetting | null) => write(
        () => Put<WriteResponse, true>(path(layer), { base_created_at: layer.updated_at, auto_pmtiles: value } satisfies LayerUpdateRequest, raw),
        () => L.done.auto_pmtiles.replace("{name}", layer.name),
    )
    // Only how to simplify (tile-server does not rebuild; if changed, raise cache_buster = ?v= of tile_url changes)
    const saveSimplify = (layer: Layer, value: LayerSimplify | null) => write(
        () => Put<WriteResponse, true>(path(layer), { base_created_at: layer.updated_at, simplify: value } satisfies LayerUpdateRequest, raw),
        () => L.done.simplify.replace("{name}", layer.name),
    )
    // Only the zoom simplification display (tile-server's layer is not rebuilt; levels are built or removed)
    const saveOverview = (layer: Layer, value: TableOverviewSetting | null) => write(
        () => Put<WriteResponse, true>(path(layer), { base_created_at: layer.updated_at, overview: value } satisfies LayerUpdateRequest, raw),
        () => L.done.overview.replace("{name}", layer.name),
    )
    // Only the columns put in tiles (tile-server does not rebuild; if changed, raise cache_buster)
    const saveTileColumns = (layer: Layer, value: string[] | null) => write(
        () => Put<WriteResponse, true>(path(layer), { base_created_at: layer.updated_at, tile_columns: value } satisfies LayerUpdateRequest, raw),
        () => L.done.tile_columns.replace("{name}", layer.name),
    )
    const duplicate = (layer: Layer) => write(
        () => Post<WriteResponse, true>(path(layer, "/duplicate"), { name: copyName(L.copy_name, layer.name) } satisfies LayerDuplicateRequest, raw),
        data => L.done.duplicate.replace("{name}", data?.rows?.[0]?.name ?? ""),
    )
    // Rebuild with the current role and record it (resave_role; a self layer that is not served in strict mode)
    const resaveWithRole = (layer: Layer) => write(
        () => Put<WriteResponse, true>(path(layer), { base_created_at: layer.updated_at, resave_role: true } satisfies LayerUpdateRequest, raw),
        () => L.done.resave_with_role.replace("{name}", layer.name),
    )
    // Update structure (reread the DB + rebuild from the saved source + rebuild the tile cache; structure_update.ts). The confirmation dialog says what it does.
    // Rebuilding when the source table's structure changed (changed) is the same (formerly "Import table changes")
    const updateStructure = async (layer: Layer) => {
        setBusy(true)
        setNotice(null)
        try {
            const result = await structureUpdater.run({ kind: "layer", name: layer.name }, [layer])
            if (!result) { return }
            const failed = result.failed[0]
            setNotice(failed
                ? { severity: failed.reason === "conflict" ? "warning" : "error", text: errorText(failed.reason, failed.message) }
                : { severity: result.scanFailed ? "warning" : "success", text: [LSU.done.layer.replace("{name}", layer.name), ...(result.scanFailed ? [LSU.scan_failed] : [])].join("\n") })
        } finally {
            setBusy(false)
        }
    }
    const remove = async () => {
        if (dialog?.kind !== "delete") { return }
        const { layer } = dialog
        const ok = await write(() => Delete<WriteResponse, true>(path(layer), undefined, raw), () => L.done.delete.replace("{name}", layer.name))
        // From a draft of the open map it is dropped when the list is reloaded. In a saved map a "deleted layer" marker appears
        if (ok) {
            setDialog(null)
            onRemoved?.(layer)
        }
    }

    const openDialog = (kind: DialogKind, layer: Layer) => {
        setMenu(null)
        setNewName(layer.name)
        setNewTags(layer.tags)
        setDialog({ kind, layer })
    }
    const menuLayer = menu?.layer
    // Setting that hides SQL from shared users: there is no SQL, so open SQL, duplicate and style export (which contains SQL) are not shown
    const menuSqlHidden = menuLayer?.source.kind === "query" && menuLayer.source.sql === null
    const menuTableUid = menuLayer ? OpenableTableUid(menuLayer) : null
    // Operations on shared layers: view access can only go to the layer and duplicate; edit access adds name, style and tags. Reading, changing and exporting data, deleting and sharing are for the owner and admin only
    const menuOwner = menuLayer?.access === "owner"
    const menuEditable = menuLayer?.access !== "view"
    // Publish / unpublish is strict mode only (simple mode serves without permission). Not shown when tile-server could not be asked (null)
    const strict = useAuthRoles().data?.strict === true
    const menuVisibility = strict && menuOwner ? menuLayer?.visibility ?? null : null

    // What "Make a map" in the footer adds (the selected ones, in selection order)
    const pickedLayers = useMemo(() => {
        const byUid = new Map((layers.data ?? []).map(l => [l.uid, l]))
        return picked.flatMap(uid => byUid.get(uid) ?? [])
    }, [picked, layers.data])
    // While two or more are selected, pressing selects / deselects (one is just open: pressing opens).
    // While selecting (numbers, the banner above, press = select / deselect): when two or more are selected, or selection started by long press etc. (even one shows a number).
    // A single layer that is merely open is shown by the open row's fill, so no number
    const selecting = picked.length >= 2 || (picking && picked.length >= 1)
    const pickIndex = useMemo(() => new Map(picked.map((uid, i) => [uid, i])), [picked])
    return (
        <PanelShell
            footer={<MakeMapFooter count={pickedLayers.length} targets={addTargets} onPick={t => onAddToMap(pickedLayers, t)} tour="layers.add" />}
            // No heading (the left rail shows it). Search and filters are outside the scroll
            header={!_.isEmpty(layers.data) && (
                <>
                    <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
                        <SearchField placeholder={L.search} value={search} onChange={setSearch} />
                        <ToggleButtonGroup
                            size="small"
                            exclusive
                            value={kind}
                            onChange={(_e, v: KindFilter | null) => { if (v && KIND_FILTERS.includes(v)) { setKind(v) } }}
                            sx={{ "& .MuiToggleButton-root": { py: 0.5, px: 1.25, fontSize: "0.8125rem" } }}
                        >
                            {KIND_FILTERS.map(k => <ToggleButton key={k} value={k}>{L.kinds[k]}</ToggleButton>)}
                        </ToggleButtonGroup>
                        <ShareScopeToggle kind="layer" value={scope} onChange={setScope} withAll />
                        {!_.isEmpty(allTags) && (
                            <Autocomplete
                                multiple
                                size="small"
                                options={allTags}
                                value={activeTags}
                                onChange={(_e, v) => setSelectedTags(v)}
                                renderInput={params => <TextField {...params} placeholder={L.filter_tags} />}
                                sx={{ flexBasis: "100%" }}
                            />
                        )}
                    </Stack>
                    {/* Banner while two or more are overlaid (same as the data list). Clear all = same as Esc: go back to the one being fixed in the drawer */}
                    {selecting && <PickBar text={picked.length === 1 ? L.picking_one : L.picking.replace("{n}", String(picked.length))} clearLabel={L.clear_picked} onClear={onClearPicked} />}
                </>
            )}
        >
            <Box style={styles.body} onMouseEnter={onPeekEnter} onMouseLeave={peekRows.stop}>
                {notice && (
                    <Alert severity={notice.severity} onClose={() => setNotice(null)} sx={{ py: 0, whiteSpace: "pre-line" }}>
                        {notice.text}
                    </Alert>
                )}
                {layers.isError && <Alert severity="error" sx={{ py: 0 }}>{L.load_failed}</Alert>}
                {(layers.isPending || busy) && !layers.isError && <LinearProgress />}

                {/* When there is nothing, show a card pointing to the Data tab */}
                {layers.data?.length === 0 && (
                    <EmptyGuide title={L.empty.title}>
                        <EmptyCard icon={<Icon.Table />} title={L.empty.card.title} body={L.empty.card.body} onClick={() => void navigate({ to: "/tables" })} />
                    </EmptyGuide>
                )}

                {!_.isEmpty(layers.data) && (
                    <>
                        {_.isEmpty(filtered)
                            ? <Typography variant="body2" sx={{ color: "text.secondary", textAlign: "center", py: 4 }}>
                                {scope === "shared" && !(layers.data ?? []).some(l => inScope(scope, l.access)) ? L.shared_none : L.no_match}
                            </Typography>
                            : (
                                <List
                                    dense
                                    disablePadding
                                    onKeyDown={e => {
                                        if (e.key === "Escape" && selecting) {
                                            e.preventDefault()
                                            onClearPicked()
                                        }
                                    }}
                                >
                                    {filtered.map(l => {
                                        const status = tableNotice(l)
                                        const order = pickIndex.get(l.uid)
                                        const isPicked = order !== undefined
                                        return (
                                            // If one row's component fails, the list still works
                                            <AreaErrorBoundary key={l.uid} variant="row">
                                            <LayerRowButton
                                                selected={l.uid === selected}
                                                aria-pressed={isPicked}
                                                data-tour="layer.row"
                                                selecting={selecting}
                                                onSelect={() => onTogglePick(l)}
                                                onOpen={() => onOpen(l)}
                                                onMouseEnter={() => peekRows.later(l.uid)}
                                                onMouseLeave={peekRows.clear}
                                                // Selected rows get a bar on the left (while selecting; a single opened row is shown by the open row's fill)
                                                sx={{ py: 0.25, pr: 0.5, boxShadow: selecting && isPicked ? theme => `inset 4px 0 0 ${theme.palette.primary.main}` : "none" }}
                                            >
                                                {/* Pressing the left marker selects / deselects (not a long press or open of the row). Hover turns it into a check */}
                                                <Tooltip title={isPicked ? LRow.deselect : LRow.select} placement="left">
                                                    <Box
                                                        className={SELECT_ICON_CLASS}
                                                        sx={[selectIconSx, { mr: 1.25 }]}
                                                        onPointerDown={e => e.stopPropagation()}
                                                        onClick={e => {
                                                            e.stopPropagation()
                                                            onTogglePick(l)
                                                        }}
                                                    >
                                                        <Box className="kz-face">
                                                            {/* While two or more are selected, the number in selection order (larger is in front) */}
                                                            {selecting && isPicked
                                                                ? <PickTag n={order + 1} />
                                                                : l.cover
                                                                    ? <Box component="img" src={coverUrl("layers", l.uid, l.cover)} alt="" loading="lazy" sx={{ display: "block", width: 28, height: 28, borderRadius: "6px", objectFit: "cover", bgcolor: "action.selected" }} />
                                                                    : <LayerSymbol symbol={layerSymbolOf(l.style, l.geom_type)} color={l.color} geomType={l.geom_type} size={28} />}
                                                        </Box>
                                                        {!(selecting && isPicked) && <Box className="kz-check"><Icon.CheckboxEmpty fontSize="small" /></Box>}
                                                    </Box>
                                                </Tooltip>
                                                <ListItemText
                                                    sx={{ minWidth: 0 }}
                                                    primary={
                                                        <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
                                                            <Typography variant="body2" sx={{ fontWeight: 600 }}>{l.name}</Typography>
                                                            {/* The kind is clear from the second line (schema.table for tables, SQL for queries), so the same chip is not put on every row */}
                                                            {l.tags.map(t => <Chip key={t} size="small" label={t} />)}
                                                            {/* Shared layer: owner and permission */}
                                                            {l.access !== "owner" && <Chip size="small" variant="outlined" color="info" label={sharedLabel(LSH.shared, l.access, l.owner_name)} />}
                                                            {/* Admin's "All": another user's layer that is not shared: its owner */}
                                                            {isOthers(l) && <Chip size="small" variant="outlined" label={l.owner_name ? LSH.shared.owned_by.replace("{name}", l.owner_name) : LSH.shared.owned_by_unknown} />}
                                                            {status && (
                                                                <Tooltip title={L.status_hints[status]}>
                                                                    <Chip size="small" color="warning" variant="outlined" icon={<Icon.Warning />} label={L.status[status]} />
                                                                </Tooltip>
                                                            )}
                                                            {/* The rebuild failed and the previous generation keeps being served (shown without stopping it) */}
                                                            {/* Strict mode with no role record, so it is not served */}
                                                            {l.role_reselect_required && (
                                                                <Tooltip title={L.role_reselect_hint}>
                                                                    <Chip size="small" color="warning" variant="outlined" icon={<Icon.Warning />} label={L.role_reselect} />
                                                                </Tooltip>
                                                            )}
                                                            {l.rebuild_failed_at && (
                                                                <Tooltip title={L.rebuild_failed_hint} slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}>
                                                                    <Chip size="small" color="warning" variant="outlined" icon={<Icon.Warning />} label={L.rebuild_failed} />
                                                                </Tooltip>
                                                            )}
                                                        </Stack>
                                                    }
                                                    secondary={describe(l)}
                                                    slotProps={{ secondary: { style: styles.secondary, sx: { fontFamily: l.source.kind === "query" ? "monospace" : undefined } } }}
                                                />
                                                <IconButton
                                                    size="small"
                                                    aria-label={L.more}
                                                    onPointerDown={e => e.stopPropagation()}
                                                    onClick={e => { e.stopPropagation(); setMenu({ anchor: e.currentTarget, layer: l }) }}
                                                >
                                                    <Icon.MoreMenu fontSize="small" />
                                                </IconButton>
                                            </LayerRowButton>
                                            </AreaErrorBoundary>
                                        )
                                    })}
                                </List>
                            )}
                    </>
                )}
            </Box>

            <AddToMapMenu
                anchor={addMenu?.anchor ?? null}
                targets={addTargets}
                onClose={() => setAddMenu(null)}
                onPick={t => {
                    const layer = addMenu?.layer
                    setAddMenu(null)
                    setMenu(null)
                    if (layer) { onAddToMap([layer], t) }
                }}
            />
            {/* Opening the name/tag dialog would let the closing menu return focus to the more button and steal the dialog's autoFocus, so focus is not returned */}
            <Menu anchorEl={menu?.anchor} open={!!menu} onClose={() => setMenu(null)} disableRestoreFocus>
                {menuLayer && [
                    <MenuItem key="open" dense onClick={() => { setMenu(null); onOpen(menuLayer) }}>
                        <ListItemIcon><Icon.Layer fontSize="small" /></ListItemIcon>
                        {L.open}
                    </MenuItem>,
                    ...(addTargets.length ? [
                        <MenuItem key="add" dense selected={!!addMenu} onClick={e => setAddMenu({ anchor: e.currentTarget, layer: menuLayer })}>
                            <ListItemIcon><Icon.AddToMap /></ListItemIcon>
                            <ListItemText>{LRow.add_to}</ListItemText>
                            <Icon.Forward fontSize="small" sx={{ color: "text.secondary", ml: 1 }} />
                        </MenuItem>,
                    ] : []),
                    ...(onOpenTable && menuTableUid && menuOwner
                        ? [<MenuItem key="open_table" dense onClick={() => { setMenu(null); onOpenTable(menuTableUid) }}>
                            <ListItemIcon><Icon.Table fontSize="small" /></ListItemIcon>
                            {L.actions.open_table}
                        </MenuItem>]
                        : []),
                    // The first level has open, destinations, rename, duplicate, update structure and delete. The rest are purpose-specific submenus (one item goes to the first level)
                    // The SQL of a shared layer is read-only (saving makes the user's own new layer; only the owner and admin can change the data)
                    ...(onEditSql && menuLayer.source.kind === "query" && !menuSqlHidden
                        ? [<MenuItem key="edit_sql" dense onClick={() => { setMenu(null); onEditSql(menuLayer) }}>
                            {menuOwner ? L.actions.edit_sql : <Tooltip title={LSH.open_sql_hint} placement="left"><span>{LSH.open_sql}</span></Tooltip>}
                        </MenuItem>]
                        : []),
                    ...(menuEditable
                        ? [<MenuItem key="rename" dense onClick={() => openDialog("rename", menuLayer)}>{L.actions.rename}</MenuItem>]
                        : []),
                    ...(menuSqlHidden
                        ? []
                        : [<MenuItem key="duplicate" dense disabled={busy} onClick={() => { setMenu(null); void duplicate(menuLayer) }}>{L.actions.duplicate}</MenuItem>]),
                    <SubMenu key="g_edit" label={LRow.groups.edit} items={[
                        ...(menuEditable
                            ? [
                                <MenuItem key="tags" dense onClick={() => openDialog("tags", menuLayer)}>{L.actions.tags}</MenuItem>,
                                // A cover can be captured only when the map view is on the right (while a layer is open; the target is that layer's view)
                                ...(menuLayer.uid === selected && getMap
                                    ? [<MenuItem key="cover" dense disabled={busy} onClick={() => { setMenu(null); void captureLayerCover(menuLayer) }}>{LM.cover.capture}</MenuItem>]
                                    : []),
                                ...(menuLayer.cover
                                    ? [<MenuItem key="cover_remove" dense disabled={busy} onClick={() => { setMenu(null); void removeLayerCover(menuLayer) }}>{LM.cover.remove}</MenuItem>]
                                    : []),
                            ]
                            : []),
                        ...(menuLayer.role_reselect_required && menuOwner
                            ? [<MenuItem key="resave_with_role" dense disabled={busy} onClick={() => { setMenu(null); void resaveWithRole(menuLayer) }}>{L.actions.resave_with_role}</MenuItem>]
                            : []),
                    ]} />,
                    <SubMenu key="g_tiles" label={LRow.groups.tiles} items={[
                        ...(menuOwner
                            ? [
                                <MenuItem key="simplify" dense onClick={() => openDialog("simplify", menuLayer)}>{L.actions.simplify}</MenuItem>,
                                <MenuItem key="overview" dense onClick={() => openDialog("overview", menuLayer)}>{L.actions.overview}</MenuItem>,
                                <MenuItem key="tile_columns" dense onClick={() => openDialog("tile_columns", menuLayer)}>{L.actions.tile_columns}</MenuItem>,
                            ]
                            : []),
                        ...(seed && menuOwner
                            ? [<MenuItem key="seed" dense onClick={() => { setMenu(null); setSeedLayer(menuLayer) }}>{L.actions.seed}</MenuItem>]
                            : []),
                        ...(menuOwner && AUTO_SEED_SOURCE_KINDS.includes(menuLayer.source.kind)
                            ? [<MenuItem key="auto_seed" dense onClick={() => openDialog("auto_seed", menuLayer)}>{L.actions.auto_seed}</MenuItem>]
                            : []),
                    ]} />,
                    <SubMenu key="g_share" label={LRow.groups.share} items={[
                        ...(menuOwner
                            ? [<MenuItem key="share" dense onClick={() => { setMenu(null); setShareLayer(menuLayer) }}>{LSH.action}</MenuItem>]
                            : []),
                        ...(menuVisibility
                            ? [<MenuItem key="visibility" dense disabled={busy} onClick={() => {
                                if (menuVisibility === "public") {
                                    setMenu(null)
                                    void setVisibility(menuLayer, "private")
                                } else {
                                    openDialog("publish", menuLayer)
                                }
                            }}>
                                {menuVisibility === "public" ? L.actions.make_private : L.actions.make_public}
                            </MenuItem>]
                            : []),
                        ...(rasterEnabled
                            ? [<MenuItem key="raster_url" dense onClick={() => { setMenu(null); setRasterUrlLayer(menuLayer) }}>{LR.url.action}</MenuItem>]
                            : []),
                    ]} />,
                    <SubMenu key="g_export" label={LRow.groups.export} items={[
                        ...(menuSqlHidden
                            ? []
                            : [<MenuItem key="style_export" dense onClick={() => { setMenu(null); setExportLayer(menuLayer) }}>{LX.action}</MenuItem>]),
                        ...(canDataExportOf(menuLayer)
                            ? [<MenuItem key="data_export" dense onClick={() => { setMenu(null); setDataExportLayer(menuLayer) }}>{LDX.action}</MenuItem>]
                            : []),
                        // Vector PMTiles only for cached layers (table layers are always direct; query layers become cache when heavy, and tile-server rejects direct).
                        // Image PMTiles can be exported for direct layers too, so they are shown for every layer when images can be rendered
                        ...(seed && menuOwner && (PMTILES_SOURCE_KINDS.includes(menuLayer.source.kind) || rasterEnabled)
                            ? [<MenuItem key="pmtiles" dense onClick={() => { setMenu(null); setPmtilesLayer(menuLayer) }}>{L.actions.pmtiles}</MenuItem>]
                            : []),
                        // Even without the export permission, a set one can be stopped (the API does not check permission for stopping either)
                        ...(menuOwner && PMTILES_SOURCE_KINDS.includes(menuLayer.source.kind) && (seed || menuLayer.auto_pmtiles?.setting)
                            ? [<MenuItem key="auto_pmtiles" dense onClick={() => openDialog("auto_pmtiles", menuLayer)}>{L.actions.auto_pmtiles}</MenuItem>]
                            : []),
                    ]} />,
                    // Update structure is on the first level (same as the more menu of the map list). Even if a table is fixed outside, e.g. in QGIS, no triggers are installed,
                    // so the tile cache stays old. Do not bury the entry to rebuild it in a submenu
                    ...(CanUpdateStructure(menuLayer)
                        ? [<MenuItem key="structure_update" dense disabled={busy} onClick={() => { setMenu(null); void updateStructure(menuLayer) }}>{LSU.action}</MenuItem>]
                        : []),
                    ...(menuOwner
                        ? [
                            <Divider key="delete_divider" />,
                            <MenuItem key="delete" dense onClick={() => openDialog("delete", menuLayer)} sx={{ color: "error.main" }}>{L.actions.delete}</MenuItem>,
                        ]
                        : []),
                ]}
            </Menu>

            <Dialog open={dialog?.kind === "rename"} onClose={() => setDialog(null)} maxWidth="xs" fullWidth>
                <DialogTitle sx={{ fontSize: "1rem" }}>{L.rename_title}</DialogTitle>
                <DialogContent>
                    <Box style={styles.dialogForm}>
                        <TextField
                            autoFocus
                            fullWidth
                            size="small"
                            label={LS.name}
                            value={newName}
                            onChange={e => setNewName(e.target.value)}
                            onFocus={e => e.target.select()}
                            onKeyDown={e => { if (e.key === "Enter" && newName.trim() && !busy) { void rename() } }}
                            slotProps={{ htmlInput: { maxLength: LAYER_NAME_MAX_LENGTH } }}
                        />
                    </Box>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setDialog(null)}>{L.cancel}</Button>
                    <Button variant="contained" onClick={() => void rename()} disabled={!newName.trim() || busy}>{L.save}</Button>
                </DialogActions>
            </Dialog>

            <Dialog open={dialog?.kind === "tags"} onClose={() => setDialog(null)} maxWidth="xs" fullWidth>
                <DialogTitle sx={{ fontSize: "1rem" }}>{L.tags_title}</DialogTitle>
                <DialogContent>
                    <Box style={styles.dialogForm}>
                        <Autocomplete
                            multiple
                            freeSolo
                            size="small"
                            options={allTags}
                            value={newTags}
                            disabled={busy}
                            // Trim whitespace and drop empty, too long and duplicate ones (the api validates the same way; same as table info tags)
                            onChange={(_e, v) => setNewTags(_.uniq(v.map(t => t.trim()).filter(t => t && t.length <= LAYER_TAG_MAX_LENGTH)).slice(0, LAYER_TAGS_MAX))}
                            renderInput={params => <TextField {...params} autoFocus label={L.tags_label} placeholder={L.tags_placeholder} />}
                        />
                    </Box>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setDialog(null)}>{L.cancel}</Button>
                    <Button variant="contained" onClick={() => void saveTags()} disabled={busy || _.isEqual(newTags, dialog?.layer.tags ?? [])}>{L.save}</Button>
                </DialogActions>
            </Dialog>

            <Dialog open={dialog?.kind === "delete"} onClose={() => setDialog(null)} maxWidth="xs" fullWidth>
                <DialogTitle sx={{ fontSize: "1rem" }}>{L.delete_title}</DialogTitle>
                <DialogContent>
                    <DialogContentText variant="body2">{L.delete_confirm.replace("{name}", dialog?.layer.name ?? "")}</DialogContentText>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setDialog(null)}>{L.cancel}</Button>
                    <Button variant="contained" color="error" onClick={() => void remove()} disabled={busy}>{L.delete}</Button>
                </DialogActions>
            </Dialog>

            {dialog?.kind === "auto_seed" && (
                <LayerAutoSeedDialog
                    key={dialog.layer.uid}
                    // Look at the new row after the list is reloaded (automatic seed state; the dialog reloads the list only while running)
                    layer={layers.data?.find(l => l.uid === dialog.layer.uid) ?? dialog.layer}
                    busy={busy}
                    onClose={() => setDialog(null)}
                    onSave={(value, raster) => saveAutoSeed(dialog.layer, value, raster)}
                />
            )}
            {dialog?.kind === "auto_pmtiles" && (
                <LayerAutoPmtilesDialog
                    key={dialog.layer.uid}
                    // Look at the new row after the list is reloaded (export state; the dialog reloads the list only while running)
                    layer={layers.data?.find(l => l.uid === dialog.layer.uid) ?? dialog.layer}
                    busy={busy}
                    canExport={!!seed}
                    onClose={() => setDialog(null)}
                    onSave={value => saveAutoPmtiles(dialog.layer, value)}
                />
            )}
            {dialog?.kind === "simplify" && (
                <LayerSimplifyDialog
                    key={dialog.layer.uid}
                    layer={dialog.layer}
                    busy={busy}
                    onClose={() => setDialog(null)}
                    onSave={value => saveSimplify(dialog.layer, value)}
                />
            )}
            {dialog?.kind === "overview" && (
                <LayerOverviewDialog
                    key={dialog.layer.uid}
                    // Look at the new row after the list is reloaded (the list is reloaded while levels are being built; useLayers)
                    layer={layers.data?.find(l => l.uid === dialog.layer.uid) ?? dialog.layer}
                    busy={busy}
                    onClose={() => setDialog(null)}
                    onSave={value => saveOverview(dialog.layer, value)}
                />
            )}
            {dialog?.kind === "tile_columns" && (
                <LayerTileColumnsDialog
                    key={dialog.layer.uid}
                    layer={layers.data?.find(l => l.uid === dialog.layer.uid) ?? dialog.layer}
                    busy={busy}
                    onClose={() => setDialog(dialog.back ? { kind: dialog.back, layer: dialog.layer } : null)}
                    // When going back to the publish confirmation, reload the list so the narrowed columns show, then close
                    // Save with the new row from the list (opening a second time from the publish confirmation with the row's updated_at at the first open would give 409)
                    onSave={async value => {
                        const ok = await saveTileColumns(layers.data?.find(l => l.uid === dialog.layer.uid) ?? dialog.layer, value)
                        if (ok && dialog.back) { await queryClient.refetchQueries({ queryKey: ["layers"] }) }
                        return ok
                    }}
                />
            )}
            {dialog?.kind === "publish" && (
                <LayerPublishDialog
                    key={dialog.layer.uid}
                    layer={layers.data?.find(l => l.uid === dialog.layer.uid) ?? dialog.layer}
                    busy={busy}
                    onClose={() => setDialog(null)}
                    onPublish={() => { setDialog(null); void setVisibility(dialog.layer, "public") }}
                    onEditColumns={() => setDialog({ kind: "tile_columns", layer: dialog.layer, back: "publish" })}
                />
            )}
            {seed && seedLayer && (
                <LayerSeedDialog
                    key={seedLayer.uid}
                    target={{ kind: "layers", layer: seedLayer }}
                    onClose={() => setSeedLayer(null)}
                    getBounds={seed.getBounds}
                    pickRect={seed.pickRect}
                />
            )}
            {seed && pmtilesLayer && <LayerPmtilesDialog key={pmtilesLayer.uid} target={{ kind: "layers", layer: pmtilesLayer }} onClose={() => setPmtilesLayer(null)} />}
            {rasterUrlLayer && <RasterUrlDialog key={rasterUrlLayer.uid} target={{ kind: "layer", layer: rasterUrlLayer }} onClose={() => setRasterUrlLayer(null)} />}
            {shareLayer && (
                <ShareDialog key={shareLayer.uid} kind="layer" uid={shareLayer.uid} name={shareLayer.name} hasSql={shareLayer.source.kind === "query"} onClose={() => setShareLayer(null)} />
            )}
            {exportLayer && (
                <StyleExportDialog key={exportLayer.uid} target={{ kind: "layer", layer: exportLayer }} unsaved={exportLayer.uid === unsavedStyle} onClose={() => setExportLayer(null)} />
            )}
            {dataExportLayer && (
                <DataExportDialog
                    key={dataExportLayer.uid}
                    target={{
                        source: { kind: "layer", layer_uid: dataExportLayer.uid },
                        name: dataExportLayer.name,
                        tableUid: dataExportLayer.table?.uid ?? null,
                        geometryColumns: [dataExportLayer.source.geom_column],
                        geometryFixed: true,
                    }}
                    onClose={() => setDataExportLayer(null)}
                />
            )}
        </PanelShell>
    )
}
