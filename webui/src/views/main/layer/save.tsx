import UseApiManager from "@_manager/api"
import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import {
    Alert,
    Autocomplete,
    Box,
    Button,
    Checkbox,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Typography,
} from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { KazaLayer } from "kazamap-shared/style"
import {
    LAYER_NAME_MAX_LENGTH,
    type Layer,
    type LayerCreateRequest,
    type LayerErrorReason,
    type LayerMapsResult,
    type LayerOrigin,
    type LayerSourceRequest,
    type LayerUpdateRequest,
} from "kazamap-shared/types/layers"
import type { QueryErrorDetail } from "kazamap-shared/types/queries"
import type { RowsFilter } from "kazamap-shared/types/tables"
import { type ReactNode, use, useEffect, useState } from "react"
import { LayerOpenContext } from "./open"
import { LayerSymbol } from "../map/legend_symbol"
import { layerSymbolOf } from "../map/legend_symbols"
import { toLayerStyle, useLayers } from "../map/utils"

/** "schema.table" of a table layer (null for others) */
const qualifiedTable = (l: Layer) => l.table?.table_name ? [l.table.table_schema, l.table.table_name].filter(Boolean).join(".") : null

// Save dialog that makes a layer straight from a map. A new layer or reuse of an existing layer ID can both be chosen.
// Shared by the map of the table view (tables and query results), the query tab and the SQL panel.
// - New: POST /layers. The style is the current view (initialStyle, or the style of the saved layer that is open)
// - Update existing: PUT /layers/:uid replaces the data (layer_id and URL stay). The style is sent only when "Replace with the current view" is chosen
// - Screens that pass working (table view, SQL panel) show "Add to map '<name>'" (on by default) for a new layer, which saves going to the layer list and checking it again
//   (unchecked = not added to the map). For "Update existing", whether it is on the map is not changed
// - If the saved layer is not open in the layer list, shows "Saved" with "Open layer" and "Close" (LayerOpenContext; if it is open, it just closes)
// The list of the user's layers is GET /layers (['layers']; reloaded each time it opens = base_created_at is refreshed)

type SaveMode = "create" | "update"
const SAVE_MODES: SaveMode[] = ["create", "update"]

/** Save failure (reason, message and detail of the API) */
export interface LayerSaveError {
    reason: LayerErrorReason | "load_failed"
    message?: string
    detail?: unknown
}

/** Map to which a newly saved layer is added (the open map) */
export interface OpenMapTarget {
    /** Name of the map */
    name: string
    add: (layer: Layer) => void
    /** Text of the check (default: Add to map "<name>"; or "Replace" in the layer SQL edit) */
    label?: string
}

type SaveResponse = { rows?: Layer[], reason?: LayerErrorReason, message?: string, detail?: QueryErrorDetail }

const styles = {
    form: {
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        paddingTop: "0.5rem",
    },
    check: {
        display: "flex",
        flexDirection: "column",
    },
} satisfies StyleSet

interface LayerSaveProps {
    open: boolean
    onClose: () => void
    /** Data to save (table filters are passed as filter). Cannot save while null */
    source: LayerSourceRequest | null
    origin: LayerOrigin
    /** Default name for a new layer (table name, "Query result n") */
    defaultName: string
    /** Style of the current view (kazamap format) */
    style: KazaLayer[]
    /** Filter of the table grid (if any, "Include the filter" is shown) */
    filter?: RowsFilter[] | null
    includeFilterDefault?: boolean
    /** Default of "Replace with the current view" in "Update existing" (on when colors were changed in the simple map) */
    replaceStyleDefault?: boolean
    /** Layer to preselect in "Update existing" when opened (when a saved layer is open) */
    defaultTarget?: string | null
    /** Per-screen error text (e.g. query position). If null, this dialog's text */
    formatError?: (e: LayerSaveError) => string | null
    /** Extra input fields (e.g. the geometry column of a query result) */
    children?: ReactNode
    onSaved: (layer: Layer) => void
    /** Map to which the newly saved layer is added (the check is shown only when passed) */
    openMap?: OpenMapTarget
    /** Reference labels are shown (the dialog says they are not saved) */
    refLabelShown?: boolean
}

/** Dialog unmounts its contents when closed, so the inputs return to their defaults each time it opens */
export const LayerSaveDialog = (props: LayerSaveProps) => (
    <Dialog open={props.open} onClose={props.onClose} maxWidth="xs" fullWidth>
        <LayerSaveForm {...props} />
    </Dialog>
)

const LayerSaveForm = ({
    onClose, source, origin, defaultName, style, filter = null, includeFilterDefault = false, replaceStyleDefault = false, defaultTarget = null, formatError, children, onSaved, openMap, refLabelShown = false,
}: LayerSaveProps) => {
    const { layer_save: L } = useMainLocale()
    const { GetFirst, Post, Put } = UseApiManager()
    const queryClient = useQueryClient()
    const layers = useLayers()
    const [mode, setMode] = useState<SaveMode>(defaultTarget ? "update" : "create")
    const [name, setName] = useState(defaultName)
    const [target, setTarget] = useState<string>(defaultTarget ?? "")
    const [replaceStyle, setReplaceStyle] = useState(replaceStyleDefault)
    const [includeFilter, setIncludeFilter] = useState(includeFilterDefault)
    const [addToOpenMap, setAddToOpenMap] = useState(true)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<LayerSaveError | null>(null)
    // The saved layer (while "Saved" is shown)
    const [saved, setSaved] = useState<Layer | null>(null)
    const layerOpen = use(LayerOpenContext)

    // Reload the list each time it opens (updated_at changes if it was updated elsewhere)
    const refetch = layers.refetch
    useEffect(() => { void refetch() }, [refetch])

    const hasFilter = source?.kind === "table" && !!filter?.length
    // Only the owner and admin can replace the data (shared edit access covers name, style and tags)
    const targetOptions = layers.data?.filter(l => l.access === "owner") ?? []
    const targetLayer = targetOptions.find(l => l.uid === target)
    // Number of maps holding the layer being updated (the data changes, so every map changes, including ones with a map-specific style)
    const usedMaps = useQuery({
        queryKey: ["layers", target, "maps"],
        queryFn: () => GetFirst<LayerMapsResult>(`layers/${encodeURIComponent(target)}/maps`).then(r => r ?? null),
        enabled: mode === "update" && !!targetLayer,
        staleTime: 0,
    })
    const usedCount = mode === "update" && targetLayer && usedMaps.data ? usedMaps.data.maps.length + usedMaps.data.others.count : null
    const body = (): LayerSourceRequest | null => source?.kind === "table"
        ? { ...source, filter: hasFilter && includeFilter ? filter : null }
        : source

    const save = async () => {
        const src = body()
        if (!src) { return }
        setSaving(true)
        setError(null)
        try {
            const res = mode === "create"
                ? await Post<SaveResponse, true>("layers", { name: name.trim(), source: src, style: toLayerStyle(style), origin } satisfies LayerCreateRequest,
                    { responseRaw: true, validateStatus: () => true })
                : await Put<SaveResponse, true>(`layers/${encodeURIComponent(target)}`, {
                    base_created_at: targetLayer!.updated_at,
                    source: src,
                    ...(replaceStyle ? { style: toLayerStyle(style) } : {}),
                } satisfies LayerUpdateRequest, { responseRaw: true, validateStatus: () => true })
            const layer = res.status === 200 ? res.data?.rows?.[0] : undefined
            if (layer) {
                void queryClient.invalidateQueries({ queryKey: ["layers"] })
                onSaved(layer)
                if (mode === "create" && addToOpenMap) { openMap?.add(layer) }
                if (layerOpen && layerOpen.shown !== layer.uid) {
                    setSaved(layer)
                } else {
                    onClose()
                }
                return
            }
            const reason = res.data?.reason ?? (res.status === 404 ? "not_found" : "load_failed")
            // Updated elsewhere: reload the list to refresh updated_at (pressing again overwrites)
            if (reason === "conflict") { void refetch() }
            setError({ reason: reason as LayerSaveError["reason"], message: res.data?.message, detail: res.data?.detail })
        } catch (e) {
            console.error("[LAYER_SAVE]", "save failed", e)
            setError({ reason: "load_failed" })
        } finally {
            setSaving(false)
        }
    }

    const errorText = (e: LayerSaveError) => formatError?.(e)
        ?? [e.reason in L.errors ? L.errors[e.reason as keyof typeof L.errors] : L.errors.load_failed, e.message].filter(Boolean).join("\n")
    const canSave = !!source && !saving && (mode === "create" ? !!name.trim() : !!targetLayer)

    if (saved && layerOpen) {
        return (
            <>
                <DialogTitle sx={{ fontSize: "1rem" }}>{L.saved_title}</DialogTitle>
                <DialogContent>
                    <Typography variant="body2">{L.saved.replace("{name}", saved.name)}</Typography>
                </DialogContent>
                <DialogActions>
                    <Button onClick={onClose}>{L.close}</Button>
                    <Button variant="contained" autoFocus onClick={() => { onClose(); layerOpen.open(saved) }}>{L.open_layer}</Button>
                </DialogActions>
            </>
        )
    }

    return (
        <>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title}</DialogTitle>
            <DialogContent>
                <Box style={styles.form}>
                    <ToggleButtonGroup
                        size="small"
                        exclusive
                        fullWidth
                        value={mode}
                        onChange={(_e, v: SaveMode | null) => { if (v && SAVE_MODES.includes(v)) { setMode(v); setError(null) } }}
                        sx={{ "& .MuiToggleButton-root": { py: 0.25, fontSize: "0.8125rem" } }}
                    >
                        {SAVE_MODES.map(m => <ToggleButton key={m} value={m}>{L.mode[m]}</ToggleButton>)}
                    </ToggleButtonGroup>
                    <Typography variant="body2" sx={{ color: "text.secondary" }}>{mode === "create" ? L.hint_create : L.hint_update}</Typography>
                    {mode === "create" ? (
                        <TextField
                            autoFocus
                            size="small"
                            label={L.name}
                            value={name}
                            onChange={e => setName(e.target.value)}
                            onKeyDown={e => { if (e.key === "Enter" && canSave) { void save() } }}
                            slotProps={{ htmlInput: { maxLength: LAYER_NAME_MAX_LENGTH } }}
                        />
                    ) : (
                        // Filter by name, schema.table or UID (choosing among many layers is hard)
                        <Autocomplete
                            size="small"
                            options={targetOptions}
                            value={targetLayer ?? null}
                            onChange={(_e, l) => { setTarget(l?.uid ?? ""); setError(null) }}
                            getOptionLabel={l => l.name}
                            getOptionKey={l => l.uid}
                            isOptionEqualToValue={(a, b) => a.uid === b.uid}
                            filterOptions={(options, { inputValue }) => {
                                const q = inputValue.trim().toLowerCase()
                                return q ? options.filter(l => [l.name, qualifiedTable(l), l.uid].some(t => t?.toLowerCase().includes(q))) : options
                            }}
                            autoHighlight
                            openOnFocus
                            loading={layers.isLoading}
                            noOptionsText={L.target_no_match}
                            renderOption={({ key, ...props }, l) => (
                                <Box component="li" key={key} {...props} sx={{ gap: 1 }}>
                                    <LayerSymbol symbol={layerSymbolOf(l.style, l.geom_type)} color={l.color} geomType={l.geom_type} size={22} />
                                    <Box sx={{ flex: 1, minWidth: 0 }}>
                                        <Typography variant="body2" noWrap>{l.name}</Typography>
                                        {qualifiedTable(l) && <Typography variant="caption" component="div" noWrap sx={{ color: "text.secondary" }}>{qualifiedTable(l)}</Typography>}
                                    </Box>
                                    <Typography variant="caption" sx={{ color: "text.secondary", flexShrink: 0 }}>{L.kinds[l.source.kind]}</Typography>
                                </Box>
                            )}
                            renderInput={params => (
                                <TextField
                                    {...params}
                                    label={L.target}
                                    placeholder={L.target_placeholder}
                                    helperText={layers.data && !targetOptions.length ? L.target_empty
                                        : usedCount === 0 ? L.used_in_maps_none
                                        : usedCount !== null ? (usedCount === 1 ? L.used_in_maps_one : L.used_in_maps).replace("{n}", usedCount.toLocaleString()) : undefined}
                                />
                            )}
                        />
                    )}
                    {children}
                    <Box style={styles.check}>
                        {hasFilter && (
                            <FormControlLabel
                                control={<Checkbox size="small" checked={includeFilter} onChange={e => setIncludeFilter(e.target.checked)} />}
                                label={<Typography variant="body2" title={L.include_filter_hint}>{L.include_filter.replace("{n}", String(filter!.length))}</Typography>}
                            />
                        )}
                        {mode === "create" && openMap && (
                            <FormControlLabel
                                control={<Checkbox size="small" checked={addToOpenMap} onChange={e => setAddToOpenMap(e.target.checked)} />}
                                label={<Typography variant="body2">{openMap.label ?? L.add_working.replace("{map}", openMap.name)}</Typography>}
                            />
                        )}
                        {mode === "update" && (
                            <FormControlLabel
                                control={<Checkbox size="small" checked={replaceStyle} onChange={e => setReplaceStyle(e.target.checked)} />}
                                label={<Typography variant="body2" title={L.replace_style_hint}>{L.replace_style}</Typography>}
                            />
                        )}
                    </Box>
                    {refLabelShown && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.ref_label_note}</Typography>}
                    {error && <Alert severity={error.reason === "conflict" ? "warning" : "error"} sx={{ py: 0, whiteSpace: "pre-line" }}>{errorText(error)}</Alert>}
                </Box>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{L.cancel}</Button>
                <Button variant="contained" onClick={() => void save()} disabled={!canSave}>{L.save}</Button>
            </DialogActions>
        </>
    )
}
