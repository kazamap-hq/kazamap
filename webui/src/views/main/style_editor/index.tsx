import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useLocaleKey, useMainLocale, useShareLocale, useStyleEditorLocale, useStyleExportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Accordion,
    AccordionDetails,
    AccordionSummary,
    Alert,
    Box,
    Button,
    Checkbox,
    Chip,
    IconButton,
    InputAdornment,
    ListItemText,
    Menu,
    MenuItem,
    Stack,
    Tab,
    Tabs,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import _ from "ansuko"
import { FindStyleProperty, IsLayerType, type KazaLayer, RepresentativeColor, type StyleIssue } from "kazamap-shared/style"
import type { Layer, LayerColumn, LayerErrorReason, LayerMapsResult, LayerStyle, LayerUpdateRequest } from "kazamap-shared/types/layers"
import { DefaultFontFor, ServedFonts } from "kazamap-shared/types/map"
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { type StyleDraft, layerStyleOf, toLayerStyle, useMapSettings } from "../map/utils"
import { type GeomKind, geomKind } from "../layer/default_layers"
import { defaultableColumns } from "./expressions"
import type { ChangeValue, RowProperty } from "./inputs"
import { StyleEditorDataContext, type StyleEditorData, TileLayerColumns, useLayerColumns, useLayerStats, useStyleEditorData } from "./layer_data"
import { RepresentationPanel } from "./representation_panel"
import { representationOf } from "./representation"
import { PropertyRow } from "./property_row"
import { JsonTab } from "./json_tab"
import { DataTab } from "./data_tab"
import { CanReadLayerData } from "../layer/actions"
import { StyleExportDialog } from "../style_export"
import { ADDABLE_TYPES, RANGE_KEYS, STYLE_EDITOR_MAX_WIDTH, STYLE_EDITOR_MIN_WIDTH, STYLE_EDITOR_WIDTH, issuesAt, propertyGroups, rangeDef, rangeSpecName, readStyleEditorWidth, writeStyleEditorWidth } from "./properties"
import { StyleProposalContext } from "./proposal"
import { StyleDraftNotice } from "../ai/draft_notice"
import { type StyleEditorStore, type SubLayer, classifyOf, insertLayer, moveLayer, removeLayer, setProperty, uniqueLayerId, useStyleEditorState } from "./state"
import { Bullet } from "@_locales/punct"
import { OffTileStyleColumns } from "../layer/off_tile_columns"

// Style editor drawer. Placed beside the map; changes show on the map at once (the draft is returned with onDraftChange and the placing side draws it).
// Placed in both the map of the table view (when showing a saved layer) and the open map (the "Open" of the layer list).
// - UI tab: the list of sublayers (top is frontmost; reorder by dragging, show, add, delete, + Outline), the properties of the selected sublayer (fixed mode;
//   components made from the spec, commonly used ones first), other properties (all of the spec), and the range to display (minZoom / maxZoom / filter).
// - JSON tab: edit the kazamap-format list in Monaco (json_tab.tsx).
// - Undo and redo (Immer patches; state.ts) and the unsaved marker (the confirmation when leaving is held by the placing side with dirty: a navigation blocker and beforeunload).
// - Saving is PUT /layers/:uid (style only, so the tile-server is not called). Optimistic locking uses the loaded version (base_created_at).
//   On a 409 conflict the list is reloaded, and pressing again overwrites the other change (the same as the save dialog).
// - At the top the representation (a segmented button of single color | steps | categories | heat, and the panel; representation_panel.tsx); sublayers and properties go in the "Detail" accordion.
//   The three modes of a property (fixed | zoom | data; property_row.tsx, modes.tsx) are only in the detail.
//   The data mode uses the layer columns (GET /layers/:uid/columns) and statistics (POST /layers/:uid/stats), passed through the context of layer_data.ts.
// - + Label: adds a symbol (a column value, the distributed default font, a white halo) at the top. The text-field and text-font components are in label_inputs.tsx.
//   text-font only offers the distributed fonts (the fonts of GET /system/map are passed to ValidateLayers).
// - Export at the top: the saved style as a MapLibre or Mapbox style JSON. It tells the user that unsaved changes are not included.
// - When opened in the map section (mapScope): edits go at once into the style of the map item (the map becomes unsaved; when the value returns to the same as the layer style, the override is removed).
//   The drawer has no save button or unsaved marker; saving is only the map's save.
//   The top has the label "This map's style" (while editing) and "Source layer: <name> (used by n maps)", and the bottom has "Apply to source layer (n maps change)..."
//   (PUT /layers/:uid after a confirmation dialog; the override is removed after applying). The count comes from GET /layers/:uid/maps.
// - When opened in the layer section (layerScope): the top has the labels "Style settings" and "Used by n maps" (pressing shows the list of maps using it and open buttons), and the save button shows the number of maps that change
//   ("Save style (n maps change)"), above it the number of maps that do not change because of a map-specific style. No confirmation after pressing (this is where the layer is edited in the first place).
// The legend is shown on the map by the placing side (map_legend.tsx).

type TabKey = "ui" | "json" | "data"
const TABS: TabKey[] = ["ui", "json", "data"]

type SaveResponse = { rows?: Layer[], reason?: LayerErrorReason, message?: string, detail?: StyleIssue[] }
type Notice = { severity: "success" | "warning" | "error", text: string } | null

/** When opened in the map section. The layer of StyleEditor is replaced by this map's style if it has one (withMapStyle). */
export interface MapStyleScope {
    /** The source layer (before this map's style is applied). */
    baseLayer: Layer
    /** Whether it is drawn with this map's style (the item has a style and it is usable). */
    overridden: boolean
    /** The item's style (null if none; unusable ones are kept as they are). */
    itemStyle: LayerStyle | null
    /** Uid of the saved map that is open now (only when that saved version has this layer; it is in GET /layers/:uid/maps). */
    savedMapUid: string | null
    /** Make it this map's style (it makes the map unsaved; null returns to the layer's style). */
    setStyle: (style: LayerStyle | null) => void
}

const styles = {
    root: {
        // The width is state (the remembered width; changed by dragging the left edge). On a narrow screen where the map pane lacks width, it shrinks instead of overflowing (the map side shrinks to 0 first)
        position: "relative",
        minWidth: 0,
        height: "100%",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
    },
    // Handle on the left edge (over the separator line; it also sticks out a little to the map side so that it is easy to grab)
    resizer: {
        position: "absolute",
        top: 0,
        bottom: 0,
        insetInlineStart: "-4px",
        width: "9px",
        zIndex: 1,
        cursor: "col-resize",
        touchAction: "none",
    },
    header: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.5rem 0.5rem 0.25rem 0.75rem",
    },
    title: {
        flex: 1,
        minWidth: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    tabs: {
        display: "flex",
        alignItems: "center",
        paddingInline: "0.5rem",
    },
    body: {
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        padding: "0.5rem 0.75rem 1rem",
    },
    sectionTitle: {
        display: "block",
        margin: "0.5rem 0 0.25rem",
    },
    sublayer: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        padding: "0 0.25rem",
        borderRadius: "4px",
        cursor: "pointer",
        minHeight: "34px",
    },
    sublayerLabel: {
        flex: 1,
        minWidth: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    dot: {
        width: "10px",
        height: "10px",
        borderRadius: "50%",
        flexShrink: 0,
    },
    typeLabel: {
        fontFamily: "monospace",
        flexShrink: 0,
    },
    detail: {
        marginTop: "0.75rem",
    },
    footer: {
        padding: "0.5rem 0.75rem",
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    saveBar: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
} satisfies StyleSet

const accordionSx = {
    bgcolor: "transparent",
    "&::before": { display: "none" },
    "& .MuiAccordionSummary-root": { minHeight: 36, px: 0 },
    "& .MuiAccordionSummary-content": { my: 0.5 },
    "& .MuiAccordionDetails-root": { px: 0, pt: 0 },
}

/** Position of the selection after reordering (follows the moved item if it was selected). */
const followMove = (selected: number, from: number, to: number) =>
    selected === from ? to
        : from < selected && selected <= to ? selected - 1
            : to <= selected && selected < from ? selected + 1
                : selected

/**
 * Style editor drawer. Recreate it with key when the layer changes (it starts from the style at the time of opening).
 * - onDraftChange: the draft (the list shown on the map = the last one that passed validation, and whether it is unsaved). null when closed.
 * - onSaved: saved (['layers'] has been rewritten; for when the placing side replaces the layer it holds).
 */
export interface LayerSwitcherProps {
    /** Selected ones (in the order selected). */
    layers: readonly { uid: string, name: string }[]
    onSwitch: (uid: string) => void
}

/** Layer name at the top of the drawer (pressing chooses which of the selected ones to edit; the numbers are the same as the selection-order markers at the left of the list). */
const LayerSwitcher = ({ layers, onSwitch, current, name, label }: LayerSwitcherProps & { current: string, name: string, label: string }) => {
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    return (
        <>
            <Tooltip title={label}>
                <Box
                    component="button"
                    type="button"
                    aria-label={label}
                    aria-haspopup="menu"
                    onClick={e => setAnchor(e.currentTarget)}
                    sx={{
                        display: "flex", alignItems: "center", maxWidth: "100%", minWidth: 0, p: 0, m: 0, ml: -0.5, pl: 0.5,
                        border: 0, borderRadius: 1, bgcolor: "transparent", color: "inherit", font: "inherit", cursor: "pointer",
                        "&:hover": { bgcolor: "action.hover" },
                    }}
                >
                    <Typography variant="subtitle2" noWrap title={name}>{name}</Typography>
                    <Icon.DropdownMenu fontSize="small" sx={{ flexShrink: 0, color: "text.secondary" }} />
                </Box>
            </Tooltip>
            <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)} slotProps={{ paper: { sx: { maxWidth: 360, maxHeight: 400 } } }}>
                {layers.map((l, i) => (
                    <MenuItem
                        key={l.uid}
                        selected={l.uid === current}
                        onClick={() => {
                            setAnchor(null)
                            if (l.uid !== current) { onSwitch(l.uid) }
                        }}
                    >
                        <Box sx={{ width: 22, flexShrink: 0, color: "text.secondary", fontSize: "0.75rem", fontVariantNumeric: "tabular-nums" }}>{i + 1}</Box>
                        <ListItemText primary={l.name} slotProps={{ primary: { noWrap: true, title: l.name } }} />
                        <Icon.Done fontSize="small" sx={{ ml: 1, visibility: l.uid === current ? "visible" : "hidden", color: "primary.main" }} />
                    </MenuItem>
                ))}
            </Menu>
        </>
    )
}

export const StyleEditor = ({ layer, fallbackColor, zoom = null, onDraftChange, onClose, onSaved, mapScope, layerScope = false, switcher, fill = false }: {
    layer: Layer
    /** Initial style color for a layer without a style (saving from the query tab before a style is saved). */
    fallbackColor: string
    /** Current zoom of the map (the scale of the zoom mode). */
    zoom?: number | null
    onDraftChange: (draft: StyleDraft | null) => void
    onClose: () => void
    onSaved?: (layer: Layer) => void
    mapScope?: MapStyleScope
    /** Opened in the layer section (shows the number of maps using it). */
    layerScope?: boolean
    /** When two or more are selected in the layer list: the name becomes a dropdown to switch the layer being edited (in the order selected; the unsaved confirmation is on the onSwitch side). */
    switcher?: LayerSwitcherProps
    /** Spread to full width (when switching with the map on a narrow width; the width drag is not shown). */
    fill?: boolean
}) => {
    const { layer_save: { errors: LE } } = useMainLocale()
    const L = useStyleEditorLocale()
    const LM = L.map_scope
    const LL = L.layer_scope
    const LX = useStyleExportLocale()
    const LSH = useShareLocale()
    const { GetFirst, Put } = UseApiManager()
    const queryClient = useQueryClient()
    const settings = useMapSettings()
    const fonts = useMemo(() => settings.data ? ServedFonts(settings.data) : undefined, [settings.data])
    const store = useStyleEditorState(layerStyleOf(layer, fallbackColor), fonts)
    const { layers, issues, dirty, preview, canUndo, canRedo, undo, redo, load, markSaved, edit } = store
    // Style draft made by the AI. Only one that came to this layer in the layer section. Replaces with the proposal once when opened
    // (undo returns to the saved style; unsaved until saved). A draft of a map-specific style (mapUid) is put in the drawer of that map's map section
    // (it goes into the map item at once and the map becomes unsaved; saving is the map's save).
    const proposalCtx = useContext(StyleProposalContext)
    const proposal = proposalCtx && proposalCtx.uid === layer.uid
        && (proposalCtx.mapUid ? !!mapScope && mapScope.savedMapUid === proposalCtx.mapUid : !mapScope) ? proposalCtx : null
    // The proposal that was put in (in development StrictMode the effect runs twice and would put it in twice before applied is set, needing two undos, so a ref stops it too)
    const appliedProposal = useRef<KazaLayer[] | null>(null)
    useEffect(() => {
        if (!proposal || proposal.applied || appliedProposal.current === proposal.layers) { return }
        appliedProposal.current = proposal.layers
        edit(() => _.cloneDeep(proposal.layers) as unknown as SubLayer[])
        proposal.onApplied()
    }, [proposal, edit])
    const [tab, setTab] = useState<TabKey>("ui")
    const kind = geomKind(layer.geom_type ?? "Geometry")
    // The detail open state is remembered until the drawer closes (even when going back and forth to the JSON tab). It starts open if the representation does not fit
    const [detailOpen, setDetailOpen] = useState(() => representationOf(layers as unknown as SubLayer[], kind) === null)
    // The selected sublayer is remembered the same way (held inside the UI tab, it went back to the top after going to the JSON tab and returning)
    const [selectedSub, setSelectedSub] = useState(() => Math.max(0, layers.length - 1))
    const [saving, setSaving] = useState(false)
    const [notice, setNotice] = useState<Notice>(null)
    const [exporting, setExporting] = useState(false)
    // Drawer width (px). Changed by dragging the left edge and remembered on release. Double click returns it to the default
    const [width, setWidth] = useState(readStyleEditorWidth)
    const rootRef = useRef<HTMLDivElement>(null)
    const lastResizeDown = useRef(0)
    const startResize = (e: React.PointerEvent<HTMLElement>) => {
        const root = rootRef.current
        if (e.button !== 0 || !root) { return }
        e.preventDefault()
        // Pressing twice in a row returns to the default width (pointerdown is stopped, so dblclick is not relied on)
        const now = Date.now()
        if (now - lastResizeDown.current < 400) {
            lastResizeDown.current = 0
            setWidth(STYLE_EDITOR_WIDTH)
            writeStyleEditorWidth(STYLE_EDITOR_WIDTH)
            return
        }
        lastResizeDown.current = now
        const handle = e.currentTarget
        handle.setPointerCapture(e.pointerId)
        // The drawer is beside the map (inline-end side), so it widens by how far it moved from the start toward inline-start. Limited to a width that fits in the parent (the box beside the map)
        const rtl = getComputedStyle(root).direction === "rtl"
        const startX = e.clientX
        const startWidth = root.getBoundingClientRect().width
        const parentWidth = root.parentElement?.getBoundingClientRect().width ?? Infinity
        const max = Math.max(STYLE_EDITOR_MIN_WIDTH, Math.min(STYLE_EDITOR_MAX_WIDTH, parentWidth - STYLE_EDITOR_MIN_WIDTH))
        const widthAt = (x: number) => Math.round(Math.min(Math.max(startWidth + (rtl ? x - startX : startX - x), STYLE_EDITOR_MIN_WIDTH), max))
        const onMove = (ev: PointerEvent) => setWidth(widthAt(ev.clientX))
        const onUp = (ev: PointerEvent) => {
            handle.removeEventListener("pointermove", onMove)
            handle.removeEventListener("pointerup", onUp)
            handle.removeEventListener("pointercancel", onUp)
            // Computed from the coordinates at release and remembered (cancel coordinates are unreliable, so then the current width)
            const w = ev.type === "pointerup" ? widthAt(ev.clientX) : Math.round(root.getBoundingClientRect().width)
            setWidth(w)
            writeStyleEditorWidth(w)
        }
        handle.addEventListener("pointermove", onMove)
        handle.addEventListener("pointerup", onUp)
        handle.addEventListener("pointercancel", onUp)
    }
    /** Sublayer jumped to from a row of export warnings (selected in the detail of the UI tab; forgotten when the tab is switched). */
    // If changed again after saving, the "Saved" notice is removed (so that it does not sit next to the unsaved marker). Failure and conflict notices stay until fixed
    if (dirty && notice?.severity === "success") { setNotice(null) }
    // Columns and statistics used by the data mode and the starting flow (the "column list and a function to get statistics")
    // Only columns that go into tiles can be chosen (coloring or text made from a dropped column does not appear because tiles have no value for it)
    const columns = useLayerColumns(layer)
    const stats = useLayerStats(layer.uid)
    const tileColumns = layer.tile_columns
    const data = useMemo<StyleEditorData>(() => ({
        columns: TileLayerColumns(columns.data, tileColumns),
        columnsLoading: columns.isPending,
        columnsFailed: columns.isError,
        stats,
        zoom,
    }), [columns.data, tileColumns, columns.isPending, columns.isError, stats, zoom])
    // The current style uses columns that do not go into tiles (a style made before narrowing columns; it is reported without stopping)
    const offTile = useMemo(() => OffTileStyleColumns(preview, layer.source_layer, tileColumns), [preview, layer.source_layer, tileColumns])

    // Version used for optimistic locking on save (the loaded or saved version. null means "overwrite with the current layer's version next" = after a 409)
    const [base, setBase] = useState<string | null>(layer.updated_at)
    // Saved elsewhere (list reloaded): if the style equals the current list, treat it as saved (the style was replaced in the save dialog, or a rename).
    // If it differs and there are no unsaved changes, load that version. If there are unsaved changes, do not load (saving reports a 409).
    // Even when not loading, the saved version is set to the server's (comparing with the previous version would clear the unsaved marker when the value is returned to the earlier one, and saving would become impossible).
    // In the map section the same applies when this map's style is changed or removed (the style of layer changes).
    const [seenAt, setSeenAt] = useState(layer.updated_at)
    const [seenStyle, setSeenStyle] = useState(layer.style)
    if (seenAt !== layer.updated_at || !_.isEqual(seenStyle, layer.style)) {
        setSeenAt(layer.updated_at)
        setSeenStyle(layer.style)
        const server = layerStyleOf(layer, fallbackColor)
        if (_.isEqual(server, layers)) {
            markSaved(layers)
            setBase(layer.updated_at)
        } else if (!dirty) {
            load(server)
            setBase(layer.updated_at)
        } else {
            markSaved(server)
        }
    }

    // Maps that have this layer (map and layer sections). If it cannot be read, no count is shown and applying cannot be pressed (the layer section can save without a count)
    const usedMaps = useQuery({
        queryKey: ["layers", layer.uid, "maps"],
        queryFn: () => GetFirst<LayerMapsResult>(`layers/${encodeURIComponent(layer.uid)}/maps`).then(r => r ?? null),
        enabled: !!mapScope || layerScope,
        staleTime: 0,
    })
    const impact = mapScope && usedMaps.data ? mapImpact(usedMaps.data, mapScope.savedMapUid) : null
    const layerUse = layerScope && !mapScope && usedMaps.data ? layerImpact(usedMaps.data) : null

    // Return the draft to the placing side (to show on the map). Removed when closed. In the map section changes go into the map item at once, so it is not unsaved
    const uid = layer.uid
    const saveRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false))
    const saveDraft = useCallback(() => saveRef.current(), [])
    const draftDirty = dirty && !mapScope
    useEffect(() => { onDraftChange({ uid, layers: preview, dirty: draftDirty, save: saveDraft }) }, [onDraftChange, uid, preview, draftDirty, saveDraft])
    useEffect(() => () => onDraftChange(null), [onDraftChange])

    // Map section: edits go at once into the map item's style (the last list that passed validation). If equal to the source layer, the override is removed.
    // Nothing is done with the list at the time of opening (an unusable override is not removed on its own when opened with the layer's style).
    // The placing side's values are read through a ref (so that after applying, when the layer and item change, an override is not re-added by comparing with the old layer)
    const scopeRef = useRef({ mapScope, fallbackColor })
    useEffect(() => { scopeRef.current = { mapScope, fallbackColor } })
    const openedPreview = useRef(preview)
    useEffect(() => {
        const { mapScope: scope, fallbackColor: color } = scopeRef.current
        if (!scope || preview === openedPreview.current) { return }
        const next = _.isEqual(preview, layerStyleOf(scope.baseLayer, color)) ? null : toLayerStyle(preview)
        if (!_.isEqual(next, scope.itemStyle)) { scope.setStyle(next) }
    }, [preview])

    // If called again during a save (the map's save was pressed while waiting for the drawer's save response), return the result of the current save instead of resending with the same version
    const runningSave = useRef<Promise<boolean> | null>(null)
    /** Overwrites the layer's style. Returns whether it was saved (a failure is shown below the drawer). */
    const save = (): Promise<boolean> => {
        if (runningSave.current) { return runningSave.current }
        const running = saveOnce().finally(() => { runningSave.current = null })
        runningSave.current = running
        return running
    }
    /** Apply to the source layer (map section): confirms the maps that will change, then overwrites the layer. */
    const apply = async () => {
        if (!mapScope || !impact || issues.length > 0) { return }
        const message = [
            ...(impact.changes > 0 ? [
                LM.apply_body,
                ...impact.mine.slice(0, APPLY_LIST_MAX).map(m => `${Bullet()}${m.name}`),
                ...(impact.mine.length > APPLY_LIST_MAX ? [`${Bullet()}${LM.apply_more.replace("{n}", (impact.mine.length - APPLY_LIST_MAX).toLocaleString())}`] : []),
                ...(impact.others > 0 ? [`${Bullet()}${LM.apply_others.replace("{n}", impact.others.toLocaleString())}`] : []),
                "",
            ] : []),
            ...impact.keeps.map(m => LM.apply_keeps.replace("{name}", m.name)),
            ...(impact.othersKeep > 0 ? [LM.apply_others_keep.replace("{n}", impact.othersKeep.toLocaleString())] : []),
            ...(impact.keeps.length || impact.othersKeep ? [""] : []),
            LM.apply_now,
        ].join("\n")
        if (!await getDialog().confirm(message, { title: LM.apply_title.replace("{name}", layer.name), okLabel: LM.apply_ok })) { return }
        await save()
    }
    const saveOnce = async (): Promise<boolean> => {
        if (issues.length > 0) { return false }
        setSaving(true)
        setNotice(null)
        try {
            const res = await Put<SaveResponse, true>(`layers/${encodeURIComponent(uid)}`, {
                base_created_at: base ?? layer.updated_at,
                style: toLayerStyle(layers),
            } satisfies LayerUpdateRequest, { responseRaw: true, validateStatus: () => true })
            const saved = res.status === 200 ? res.data?.rows?.[0] : undefined
            if (saved) {
                markSaved(saved.style?.style.layers ?? layers)
                setBase(saved.updated_at)
                setSeenAt(saved.updated_at)
                // Rewrite the list (open map) and the single item (map of the table view), then reload
                queryClient.setQueryData<Layer[]>(["layers"], old => old?.map(l => l.uid === saved.uid ? saved : l))
                if (queryClient.getQueryData(["layers", saved.uid])) { queryClient.setQueryData(["layers", saved.uid], saved) }
                void queryClient.invalidateQueries({ queryKey: ["layers"] })
                // Map section: remove this map's style (aligned with the layer's style). The map does not become unsaved
                if (mapScope) { mapScope.setStyle(null) }
                // Whether it is a map-specific style (a value different from the layer's style) changes, so recount
                if (mapScope || layerScope) { void queryClient.invalidateQueries({ queryKey: ["layers", saved.uid, "maps"] }) }
                onSaved?.(saved)
                proposal?.onSaved(saved, !_.isEqual(layers, proposal.layers))
                setNotice({
                    severity: "success",
                    text: mapScope && impact
                        ? (impact.changes === 1 ? LM.applied_one : LM.applied).replace("{name}", saved.name).replace("{n}", impact.changes.toLocaleString())
                        : L.saved,
                })
                return true
            }
            const reason = res.data?.reason ?? (res.status === 404 ? "not_found" : "load_failed")
            if (reason === "conflict") {
                // The next press overwrites with the reloaded version
                setBase(null)
                void queryClient.invalidateQueries({ queryKey: ["layers"] })
            }
            const detail = reason === "invalid_style" ? (res.data?.detail ?? []).map(i => `layers[${i.layer}] ${i.path.join(".")}: ${i.message}`) : []
            setNotice({
                severity: reason === "conflict" ? "warning" : "error",
                text: [reason in LE ? LE[reason as keyof typeof LE] : LE.load_failed, res.data?.message, ...detail].filter(Boolean).join("\n"),
            })
        } catch (e) {
            console.error("[STYLE_EDITOR]", "save failed", e)
            setNotice({ severity: "error", text: LE.load_failed })
        } finally {
            setSaving(false)
        }
        return false
    }
    useEffect(() => { saveRef.current = save })

    // Keys for undo and redo (inside input fields and Monaco, each one's own undo is left alone)
    const onKeyDown = (e: React.KeyboardEvent) => {
        if (!(e.ctrlKey || e.metaKey)) { return }
        const target = e.target as HTMLElement
        if (target.closest("input, textarea, .monaco-editor")) { return }
        const key = e.key.toLowerCase()
        if (key === "z" && !e.shiftKey) {
            e.preventDefault()
            undo()
        } else if ((key === "z" && e.shiftKey) || key === "y") {
            e.preventDefault()
            redo()
        }
    }

    // A layer shared as view only: the style cannot be saved (nor applied to the source layer). In the map section this map's own style can still be edited
    const viewOnly = (mapScope?.baseLayer ?? layer).access === "view"
    const tabs = CanReadLayerData(mapScope?.baseLayer ?? layer) ? TABS : TABS.filter(t => t !== "data")
    const source = layer.source.kind === "table"
        ? L.source.table.replace("{name}", layer.table?.table_name ? `${layer.table.table_schema}.${layer.table.table_name}` : layer.source.table_uid)
        : L.source.query

    return (
        <>
            <Box ref={rootRef} style={{ ...styles.root, width: fill ? "100%" : `${width}px` }} sx={{ bgcolor: "background.paper", borderInlineStart: 1, borderColor: "divider" }} onKeyDown={onKeyDown}>
                {!fill && (
                    <Box
                        style={styles.resizer}
                        title={L.resize}
                        sx={{ "&:hover, &:active": { bgcolor: "primary.main", opacity: 0.4 } }}
                        onPointerDown={startResize}
                    />
                )}
                <Box style={styles.header}>
                    {mapScope ? (
                        // Map section: the label (while editing) and the source layer
                        <Box style={styles.title}>
                            {mapScope.overridden && <Chip size="small" icon={<Icon.Map />} label={LM.tag} sx={{ height: 22, mb: 0.25 }} />}
                            <Typography variant="subtitle2" noWrap title={mapScope.baseLayer.name}>
                                {(impact ? (impact.used === 1 ? LM.source_used_one : LM.source_used) : LM.source)
                                    .replace("{name}", mapScope.baseLayer.name).replace("{n}", (impact?.used ?? 0).toLocaleString())}
                            </Typography>
                        </Box>
                    ) : (
                        <Box style={styles.title}>
                            {/* Layer section: the label and the number of maps using it */}
                            {layerScope && (
                                <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 0.25 }}>
                                    <Chip size="small" icon={<Icon.Layer />} label={LL.tag} sx={{ height: 22 }} />
                                    {layerUse && usedMaps.data && <LayerUseMenu used={layerUse.used} maps={usedMaps.data} />}
                                </Stack>
                            )}
                            {switcher && switcher.layers.length > 1
                                ? <LayerSwitcher {...switcher} current={layer.uid} name={layer.name} label={LL.switch} />
                                : <Typography variant="subtitle2" noWrap title={layer.name}>{layer.name}</Typography>}
                            <Typography variant="caption" component="div" noWrap sx={{ color: "text.secondary" }} title={source}>{source}</Typography>
                        </Box>
                    )}
                    {/* For sharing without showing SQL (source.sql is null), exports that contain SQL are not shown either */}
                    {!(layer.source.kind === "query" && layer.source.sql === null) && (
                        <Tooltip title={LX.action}>
                            <IconButton size="small" aria-label={LX.action} onClick={() => setExporting(true)}>
                                <Icon.Export fontSize="small" />
                            </IconButton>
                        </Tooltip>
                    )}
                    <Tooltip title={L.close}>
                        <IconButton size="small" aria-label={L.close} onClick={onClose}>
                            <Icon.Close fontSize="small" />
                        </IconButton>
                    </Tooltip>
                </Box>
                {proposal?.band(layer)}
                {/* A draft not opened yet. Shown beside the band too: the AI may have made another one after the draft in the drawer */}
                <StyleDraftNotice layers={[layer]} mapUid={mapScope ? mapScope.savedMapUid : undefined} except={proposal?.draftUid} />
                <Box style={styles.tabs} sx={{ borderBottom: 1, borderColor: "divider" }}>
                    <Tabs value={tab} onChange={(_e, v: TabKey) => { if (tabs.includes(v)) { setTab(v) } }} sx={{ flex: 1, minHeight: 36, "& .MuiTab-root": { minHeight: 36, minWidth: 64, textTransform: "none" } }}>
                        {/* The data tab is only for those who can read the data (the owner and admin) */}
                        {tabs.map(t => <Tab key={t} value={t} label={L.tabs[t]} />)}
                    </Tabs>
                    <Tooltip title={L.undo}>
                        <span>
                            <IconButton size="small" aria-label={L.undo} disabled={!canUndo} onClick={undo}><Icon.Undo fontSize="small" /></IconButton>
                        </span>
                    </Tooltip>
                    <Tooltip title={L.redo}>
                        <span>
                            <IconButton size="small" aria-label={L.redo} disabled={!canRedo} onClick={redo}><Icon.Redo fontSize="small" /></IconButton>
                        </span>
                    </Tooltip>
                </Box>

                <StyleEditorDataContext.Provider value={data}>
                    {tab === "ui"
                        ? <Box style={styles.body}><UiTab store={store} kind={kind} color={layer.color ?? fallbackColor} detailOpen={detailOpen} onDetailOpen={setDetailOpen} selected={selectedSub} onSelect={setSelectedSub} /></Box>
                        : tab === "json"
                            ? <Box sx={{ flex: 1, minHeight: 0 }}><JsonTab store={store} /></Box>
                            // The data belongs to the source layer (applying this map's style does not change the source or the filter)
                            : <DataTab layer={mapScope?.baseLayer ?? layer} />}
                </StyleEditorDataContext.Provider>

                {/* Save is placed below the drawer (placed above, it would sit next to the map bar's "Save" and it would be unclear which saves what) */}
                <Box style={styles.footer} sx={{ borderTop: 1, borderColor: "divider" }}>
                    {issues.length > 0 && <Alert severity="error" sx={{ py: 0 }}>{(issues.length === 1 ? L.issues_one : L.issues).replace("{n}", String(issues.length))}</Alert>}
                    {offTile.length > 0 && <Alert severity="warning" sx={{ py: 0 }}>{L.off_tile_columns.replace("{columns}", offTile.join(L.off_tile_separator))}</Alert>}
                    {notice && (
                        <Alert severity={notice.severity} onClose={() => setNotice(null)} sx={{ py: 0, whiteSpace: "pre-line" }}>{notice.text}</Alert>
                    )}
                    {!viewOnly && layerUse && layerUse.keeps > 0 && (
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                            {(layerUse.keeps === 1 ? LL.keeps_one : LL.keeps).replace("{n}", layerUse.keeps.toLocaleString())}
                        </Typography>
                    )}
                    <Box style={styles.saveBar}>
                        {viewOnly ? (
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>{mapScope ? LSH.style_view_only_map : LSH.style_view_only}</Typography>
                        ) : mapScope ? (
                            // Saving is only the map's save. Applying to the source layer is a different verb, and cannot be pressed when nothing has been edited
                            <Button size="small" variant="outlined" disabled={!mapScope.overridden || !impact || saving || issues.length > 0} onClick={() => void apply()} sx={{ marginInlineStart: "auto" }}>
                                {impact ? (impact.changes === 1 ? LM.apply_one : LM.apply).replace("{n}", impact.changes.toLocaleString()) : LM.apply_plain}
                            </Button>
                        ) : (
                            <>
                                {dirty && <Chip size="small" color="warning" variant="outlined" label={`● ${L.unsaved}`} />}
                                <Button size="small" variant="contained" disabled={!dirty || saving || issues.length > 0} onClick={() => void save()} sx={{ marginInlineStart: "auto" }}>
                                    {layerUse ? (layerUse.changes === 1 ? LL.save_one : LL.save).replace("{n}", layerUse.changes.toLocaleString()) : L.save}
                                </Button>
                            </>
                        )}
                    </Box>
                </Box>
            </Box>
            {/* Placed outside the drawer (so that key operations inside dialogs are not passed to the drawer's undo and redo) */}
            {exporting && (
                <StyleExportDialog
                    target={{ kind: "layer", layer }} unsaved={dirty} fallbackColor={fallbackColor}
                    // Even when editing this map's own style in the map section, what is exported is the layer's saved style
                    // From a warning row: opens the detail of the UI tab and selects that sublayer (the position is that of the saved style; it shifts if the list was reordered while unsaved)
                    onJump={(_uid, sublayer) => { setTab("ui"); setDetailOpen(true); setSelectedSub(sublayer) }}
                    onClose={() => setExporting(false)}
                />
            )}
        </>
    )
}

/**
 * Symbol added with + Label. text-field is a string column (the first column if none; kz_uid and the like are excluded), text-font is the default font (written explicitly; the spec default is not distributed).
 * The line follows the line. The color is dark gray with a white halo (readable on light and dark basemaps).
 */
const labelLayer = (sub: readonly SubLayer[], kind: GeomKind, columns: readonly LayerColumn[] | undefined, font: string | null): SubLayer => {
    const candidates = defaultableColumns(columns ?? [])
    const column = candidates.find(c => c.kind === "string") ?? candidates[0]
    return {
        id: uniqueLayerId(sub, "label"),
        type: "symbol",
        ...(kind === "line" ? { placement: "line" } : {}),
        textField: column ? ["get", column.name] : "",
        ...(font ? { textFont: [font] } : {}),
        textSize: 12,
        textColor: "#1f2937",
        textHaloColor: "#ffffff",
        textHaloWidth: 1.5,
    }
}

/** Number of maps listed by name in the apply confirmation (beyond that, "and n more"). */
const APPLY_LIST_MAX = 5

/**
 * Effect of applying to the source layer. The saved map that is open now is not counted.
 * used: the number of maps using it including this map (for an untitled map or a list not saved yet, this map is added as one).
 * changes: the number of maps whose look changes (maps with their own style are not counted).
 * When an admin opens another user's map, that map is in others and cannot be looked up (one more is shown).
 */
const mapImpact = (r: LayerMapsResult, savedMapUid: string | null) => {
    const elsewhere = r.maps.filter(m => m.uid !== savedMapUid)
    const mine = elsewhere.filter(m => !m.own_style)
    const others = r.others.count - r.others.own_style
    return {
        used: r.maps.length + r.others.count + (savedMapUid ? 0 : 1),
        mine,
        keeps: elsewhere.filter(m => m.own_style),
        others,
        othersKeep: r.others.own_style,
        changes: mine.length + others,
    }
}

/**
 * Effect of saving in the layer section. used: the number of maps using it; changes: the number of maps whose look changes;
 * keeps: the number of maps that do not change because of their own style (only counts, for one's own maps and other users' maps).
 */
const layerImpact = (r: LayerMapsResult) => {
    const keeps = r.maps.filter(m => m.own_style).length + r.others.own_style
    const used = r.maps.length + r.others.count
    return { used, changes: used - keeps, keeps }
}

/**
 * "Used by n maps" in the layer section. Pressing shows the list of maps using it, and one's own maps open with the row button (/map/:uid;
 * unsaved style changes are confirmed by the blocker in index.tsx). Other users' maps return no names, so only the count. It cannot be pressed at 0.
 */
const LayerUseMenu = ({ used, maps }: { used: number, maps: LayerMapsResult }) => {
    const LL = useStyleEditorLocale().layer_scope
    const navigate = useNavigate()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    const label = (used === 1 ? LL.used_one : LL.used).replace("{n}", used.toLocaleString())
    if (used === 0) {
        return <Typography variant="caption" noWrap sx={{ color: "text.secondary" }}>{LL.used_none}</Typography>
    }
    const open = (uid: string) => {
        setAnchor(null)
        void navigate({ to: "/map/$uid", params: { uid } })
    }
    return (
        <>
            <Button
                size="small"
                color="inherit"
                endIcon={<Icon.Expand fontSize="small" />}
                onClick={e => setAnchor(e.currentTarget)}
                aria-haspopup="menu"
                aria-expanded={!!anchor}
                sx={{ color: "text.secondary", typography: "caption", py: 0, px: 0.75, minWidth: 0, whiteSpace: "nowrap" }}
            >
                {label}
            </Button>
            <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)} slotProps={{ paper: { sx: { maxWidth: 360, maxHeight: 400 } } }}>
                {maps.maps.map(m => (
                    <MenuItem key={m.uid} onClick={() => open(m.uid)} sx={{ gap: 1 }}>
                        <Icon.Map fontSize="small" sx={{ color: "text.secondary" }} />
                        <ListItemText
                            primary={m.name}
                            secondary={m.own_style ? LL.own_style : undefined}
                            slotProps={{ primary: { noWrap: true, title: m.name }, secondary: { variant: "caption" } }}
                            sx={{ minWidth: 0 }}
                        />
                        <Tooltip title={LL.open_map}>
                            <IconButton
                                size="small"
                                edge="end"
                                aria-label={LL.open_map}
                                onClick={e => { e.stopPropagation(); open(m.uid) }}
                            >
                                <Icon.OpenInApp fontSize="small" />
                            </IconButton>
                        </Tooltip>
                    </MenuItem>
                ))}
                {maps.others.count > 0 && (
                    <MenuItem disabled>
                        <ListItemText primary={LL.others.replace("{n}", maps.others.count.toLocaleString())} slotProps={{ primary: { variant: "caption" } }} />
                    </MenuItem>
                )}
            </Menu>
        </>
    )
}

/** Sublayer chosen from export warnings (created on every jump so that it can jump to the same position again). */
/** UI tab: the representation and detail (the list of sublayers and the properties of the selected sublayer). */
const UiTab = ({ store, kind, color, detailOpen, onDetailOpen, selected, onSelect: setSelected }: {
    store: StyleEditorStore
    kind: GeomKind
    color: string
    detailOpen: boolean
    onDetailOpen: (open: boolean) => void
    /** Selected sublayer (held by the parent; kept when going back and forth to the JSON tab). */
    selected: number
    onSelect: (index: number) => void
}) => {
    const L = useStyleEditorLocale()
    const { layers, issues, edit } = store
    const sub = layers as unknown as SubLayer[]
    const current = Math.max(0, Math.min(selected, layers.length - 1))
    const [dragFrom, setDragFrom] = useState<number | null>(null)
    const [menu, setMenu] = useState<{ anchor: HTMLElement, index: number } | null>(null)
    const [addMenu, setAddMenu] = useState<HTMLElement | null>(null)
    const data = useStyleEditorData()
    const locale = useLocaleKey()
    const font = DefaultFontFor(useMapSettings().data, locale)

    const move = (from: number, to: number) => {
        if (to < 0 || to >= layers.length || from === to) { return }
        edit(moveLayer(from, to))
        setSelected(followMove(current, from, to))
    }
    const remove = (index: number) => {
        edit(removeLayer(index))
        if (current >= index) { setSelected(Math.max(0, current - 1)) }
    }
    const add = (layer: SubLayer, index?: number) => {
        edit(insertLayer(layer, index))
        setSelected(index ?? layers.length)
    }
    const duplicate = (index: number) => add({ ...sub[index], id: uniqueLayerId(sub, sub[index].id) }, index + 1)
    // + Outline: above the topmost fill, adds a line with the same filter and the same color (an outline whose width can be specified for polygons)
    const fillIndex = _.findLastIndex(sub, l => l.type === "fill")
    const addOutline = () => {
        const fill = sub[fillIndex]
        const color = typeof fill.color === "string" ? fill.color : RepresentativeColor(layers) ?? undefined
        add({ id: uniqueLayerId(sub, "outline"), type: "line", ...(fill.filter !== undefined ? { filter: fill.filter } : {}), ...(color ? { color } : {}), width: 1 }, fillIndex + 1)
    }
    // + Label (the symbol of "+ Other" too)
    const addLabel = () => add(labelLayer(sub, kind, data?.columns, font))
    const addType = (type: string) => {
        setAddMenu(null)
        if (!IsLayerType(type)) { return }
        if (type === "symbol") { return addLabel() }
        const color = RepresentativeColor(layers)
        add({ id: uniqueLayerId(sub, type), type, ...(color && FindStyleProperty(type, "color") ? { color } : {}) })
    }

    // Top is frontmost (the end of the array is the top)
    const rows = sub.map((l, i) => ({ l, i })).toReversed()

    return (
        <>
            <RepresentationPanel store={store} kind={kind} color={color} />
            <Accordion disableGutters elevation={0} expanded={detailOpen} onChange={(_e, v) => onDetailOpen(v)} sx={accordionSx}>
                <AccordionSummary expandIcon={<Icon.Expand fontSize="small" />}>
                    <Typography variant="body2">{L.details}</Typography>
                </AccordionSummary>
                <AccordionDetails>
                    <Typography variant="caption" style={styles.sectionTitle} sx={{ color: "text.secondary" }}>{L.sublayers}</Typography>
                    {rows.length === 0 && <Typography variant="body2" sx={{ color: "text.secondary", py: 1 }}>{L.no_sublayers}</Typography>}
                    {rows.map(({ l, i }) => {
                        const visibility = l.visibility
                        const fixedVisibility = visibility === undefined || typeof visibility === "boolean"
                        const color = RepresentativeColor([{ ...l, visibility: true }])
                        const hasIssue = issuesAt(issues, i).length > 0
                        return (
                            <Box
                                key={i}
                                style={styles.sublayer}
                                draggable
                                onDragStart={e => { setDragFrom(i); e.dataTransfer.effectAllowed = "move" }}
                                onDragOver={e => { if (dragFrom !== null) { e.preventDefault() } }}
                                onDrop={e => {
                                    e.preventDefault()
                                    if (dragFrom !== null) { move(dragFrom, i) }
                                    setDragFrom(null)
                                }}
                                onDragEnd={() => setDragFrom(null)}
                                onClick={() => setSelected(i)}
                                sx={{
                                    bgcolor: i === current ? "action.selected" : undefined,
                                    "&:hover": { bgcolor: i === current ? "action.selected" : "action.hover" },
                                    outline: dragFrom !== null && dragFrom !== i ? "1px dashed" : undefined,
                                    outlineColor: "divider",
                                }}
                            >
                                <Tooltip title={L.drag}>
                                    <Icon.DragHandle fontSize="small" sx={{ color: "text.disabled", cursor: "grab" }} />
                                </Tooltip>
                                <Tooltip title={fixedVisibility ? (visibility === false ? L.show : L.hide) : L.visibility_expression}>
                                    <span>
                                        <Checkbox
                                            size="small"
                                            sx={{ p: 0.5 }}
                                            checked={visibility !== false}
                                            indeterminate={!fixedVisibility}
                                            disabled={!fixedVisibility}
                                            onClick={e => e.stopPropagation()}
                                            onChange={e => edit(setProperty(i, "visibility", e.target.checked ? undefined : false))}
                                            slotProps={{ input: { "aria-label": visibility === false ? L.show : L.hide } }}
                                        />
                                    </span>
                                </Tooltip>
                                <Box style={styles.dot} sx={{ bgcolor: color ?? "text.disabled" }} />
                                <Typography variant="caption" style={styles.typeLabel} sx={{ color: "text.secondary" }}>{l.type}</Typography>
                                <Typography variant="body2" style={styles.sublayerLabel} sx={{ color: hasIssue ? "error.main" : visibility === false ? "text.disabled" : "text.primary" }}>
                                    {l.id || "—"}
                                </Typography>
                                <IconButton size="small" aria-label={L.more} onClick={e => { e.stopPropagation(); setMenu({ anchor: e.currentTarget, index: i }) }}>
                                    <Icon.MoreMenu fontSize="small" />
                                </IconButton>
                            </Box>
                        )
                    })}
                    <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
                        {fillIndex >= 0 && (
                            <Button size="small" startIcon={<Icon.Add fontSize="small" />} onClick={addOutline} sx={{ textTransform: "none" }}>{L.add_outline}</Button>
                        )}
                        <Button size="small" startIcon={<Icon.Add fontSize="small" />} onClick={addLabel} sx={{ textTransform: "none" }}>{L.add_label}</Button>
                        <Button size="small" startIcon={<Icon.Add fontSize="small" />} onClick={e => setAddMenu(e.currentTarget)} sx={{ textTransform: "none" }}>{L.add_other}</Button>
                    </Stack>

                    <Menu anchorEl={menu?.anchor} open={!!menu} onClose={() => setMenu(null)}>
                        {menu && [
                            <MenuItem key="up" dense disabled={menu.index === layers.length - 1} onClick={() => { move(menu.index, menu.index + 1); setMenu(null) }}>{L.menu.up}</MenuItem>,
                            <MenuItem key="down" dense disabled={menu.index === 0} onClick={() => { move(menu.index, menu.index - 1); setMenu(null) }}>{L.menu.down}</MenuItem>,
                            <MenuItem key="duplicate" dense onClick={() => { duplicate(menu.index); setMenu(null) }}>{L.menu.duplicate}</MenuItem>,
                            <MenuItem key="delete" dense onClick={() => { remove(menu.index); setMenu(null) }} sx={{ color: "error.main" }}>{L.menu.delete}</MenuItem>,
                        ]}
                    </Menu>
                    <Menu anchorEl={addMenu} open={!!addMenu} onClose={() => setAddMenu(null)}>
                        {ADDABLE_TYPES.map(t => (
                            <MenuItem key={t} dense onClick={() => addType(t)}>
                                <ListItemText primary={t} secondary={L.layer_types[t as keyof typeof L.layer_types]} />
                            </MenuItem>
                        ))}
                    </Menu>

                    {sub[current] && <SubLayerDetail key={current} index={current} layer={sub[current]} store={store} />}
                </AccordionDetails>
            </Accordion>
        </>
    )
}

/** Properties of the selected sublayer (id, commonly used ones plus ones with values, other properties, and the range to display). */
const SubLayerDetail = ({ index, layer, store }: { index: number, layer: SubLayer, store: StyleEditorStore }) => {
    const L = useStyleEditorLocale()
    const { issues, edit } = store
    const [search, setSearch] = useState("")
    const type = IsLayerType(layer.type) ? layer.type : null
    const groups = useMemo(() => type ? propertyGroups(type, layer) : { main: [], others: [] }, [type, layer])
    const q = search.trim().toLowerCase()
    const others = q ? groups.others.filter(p => p.key.toLowerCase().includes(q) || p.spec.toLowerCase().includes(q)) : groups.others
    const ranges = RANGE_KEYS.map((key): RowProperty => ({ key, spec: rangeSpecName(key), def: rangeDef(key) }))

    const change = (key: string): ChangeValue => (value, coalesce) => edit(setProperty(index, key, value), coalesce ? `${index}:${key}` : null)
    const row = (p: RowProperty) => (
        <PropertyRow
            key={p.key}
            property={p}
            value={layer[p.key]}
            onChange={change(p.key)}
            issues={issuesAt(issues, index, p.key)}
            classify={classifyOf(layer, p.key)}
            onClassify={(value, meta) => edit(setProperty(index, p.key, value, meta))}
        />
    )
    // Problems that appear on no property row (id, type, whole layer)
    const shown = ["id", ...RANGE_KEYS, ...groups.main.map(p => p.key), ...groups.others.map(p => p.key)]
    const rest = issuesAt(issues, index).filter(i => typeof i.path[0] !== "string" || !shown.includes(i.path[0]) || i.path[0] === "id")
    // The range to display starts open if it has values
    const [rangeOpen, setRangeOpen] = useState(() => RANGE_KEYS.some(k => layer[k] !== undefined))

    return (
        <Box style={styles.detail}>
            <Typography variant="caption" style={styles.sectionTitle} sx={{ color: "text.secondary" }}>
                {L.detail.replace("{type}", layer.type)}
            </Typography>
            <TextField
                size="small"
                fullWidth
                label={L.id}
                value={layer.id ?? ""}
                onChange={e => edit(setProperty(index, "id", e.target.value), `${index}:id`)}
                sx={{ mb: 1, "& .MuiInputBase-input": { py: 0.75, fontSize: "0.8125rem", fontFamily: "monospace" } }}
            />
            {rest.map((i, n) => <Alert key={n} severity="error" sx={{ py: 0, mb: 0.5 }}>{[i.path.join("."), i.message].filter(Boolean).join(": ")}</Alert>)}
            {groups.main.map(row)}

            <Accordion disableGutters elevation={0} sx={accordionSx}>
                <AccordionSummary expandIcon={<Icon.Expand fontSize="small" />}>
                    <Typography variant="body2">{L.other_properties.replace("{n}", String(groups.others.length))}</Typography>
                </AccordionSummary>
                <AccordionDetails>
                    <TextField
                        size="small"
                        fullWidth
                        placeholder={L.search_property}
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        slotProps={{ input: { startAdornment: <InputAdornment position="start"><Icon.Search fontSize="small" /></InputAdornment> } }}
                        sx={{ mb: 0.5, "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
                    />
                    {others.map(row)}
                </AccordionDetails>
            </Accordion>

            <Accordion disableGutters elevation={0} expanded={rangeOpen} onChange={(_e, v) => setRangeOpen(v)} sx={accordionSx}>
                <AccordionSummary expandIcon={<Icon.Expand fontSize="small" />}>
                    <Typography variant="body2">{L.range}</Typography>
                </AccordionSummary>
                <AccordionDetails>{ranges.map(row)}</AccordionDetails>
            </Accordion>
        </Box>
    )
}
