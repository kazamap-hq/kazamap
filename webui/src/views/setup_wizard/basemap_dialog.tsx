import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import { LocaleKeys } from "@_src/locales/keys"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Accordion, AccordionDetails, AccordionSummary, Alert, Autocomplete, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
    FormControlLabel, FormGroup, FormLabel, IconButton, MenuItem, Stack, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography, useMediaQuery,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import {
    BASEMAP_TONES, type BasemapColors, type BasemapDefinition, BasemapDefinitionSchema, type BasemapTone, DEFAULT_MAP_COLORS, MAP_PURPOSES, type MapPurpose, ResolveBasemapColors, SplitBasemapColors,
} from "kazamap-shared/types/map"
import type * as maplibregl from "maplibre-gl"
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react"
import { ReadPref, WritePref } from "@_manager/local_pref"
import { BasemapStyleQuery, FitMapTo } from "../main/map/utils"
import { BasemapColorsFields, type ColorsErrors, type ColorsForm, PaletteOf, SampleLayer } from "./basemap_colors"
import { BasemapHosts, NewBasemapId, PreviewMapSettings, UsesOf } from "./map_config"
import { OnProbedTile, ProbeTileUrl, RegisterTileProbe } from "./tile_probe"
import { ListSeparator } from "@_locales/punct"

// Dialog to add or edit a basemap definition. Shared by the setup map section and the system settings.
// The main fields are name, tone, type, URL, attribution and where it is used; id, tile size, tile scheme, zoom, flip, locale and colors are folded into Details.
// Only a form that would always be rejected on save blocks the Save button (the shape is the same BasemapDefinitionSchema the API checks, and duplicate ids).
// A missing {z}/{x}/{y}, an empty attribution and an external host only warn: the UI stops at warnings, and an external host is shown by name so the user allows it knowingly.

// The map itself (maplibre) is not in the first setup bundle; it is loaded when the preview opens.
// kzprobe:// (which reports tile status for the preview) is registered at the same time (tile_probe.ts).
const MapView = lazy(() => import("maplibre-gl").then(RegisterTileProbe).then(() => import("../main/map")).then(m => ({ default: m.MapView })))
const MapSearch = lazy(() => import("../main/map/search").then(m => ({ default: m.MapSearch })))

/** Remembers the widened width (a per-device preference) */
const WIDE_KEY = "kazamap:basemap_dialog:wide"

const styles = {
    title: {
        display: "flex",
        alignItems: "center",
        gap: "8px",
    },
    titleText: {
        flex: 1,
    },
    // When widened: inputs on the left, preview on the right (the preview stays visible while the inputs scroll)
    columns: {
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
        gap: "24px",
        alignItems: "start",
    },
    side: {
        position: "sticky",
        top: 0,
    },
    preview: {
        position: "relative",
        height: "240px",
        borderRadius: "8px",
        overflow: "hidden",
    },
    previewWide: {
        height: "420px",
    },
    // Current zoom (shown above the scale at bottom left, to see how far in the user is when the basemap only has tiles at some zooms)
    zoom: {
        position: "absolute",
        insetInlineStart: "10px",
        bottom: "34px",
        zIndex: 2,
        padding: "0 6px",
        borderRadius: "4px",
        fontVariantNumeric: "tabular-nums",
        pointerEvents: "none",
    },
    loading: {
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        height: "100%",
    },
} satisfies StyleSet

type Form = {
    name: string
    type: BasemapDefinition["type"]
    tiles: string
    url: string
    attribution: string
    uses: MapPurpose[]
    id: string
    tileSize: string
    scheme: "xyz" | "tms"
    minzoom: string
    maxzoom: string
    tone: BasemapTone
    invert: boolean
    locales: string[]
    colors: ColorsForm
}

const numberText = (v: number | undefined) => v === undefined ? "" : String(v)

const formOf = (def: BasemapDefinition | undefined, locale: string): Form => ({
    name: def ? def.label[locale] ?? def.label.en_US ?? Object.values(def.label)[0] ?? "" : "",
    type: def?.type ?? "raster",
    tiles: (def?.tiles ?? []).join("\n"),
    url: def?.url ?? "",
    attribution: def?.attribution ?? "",
    uses: def?.uses ?? [...MAP_PURPOSES],
    id: def?.id ?? "",
    tileSize: numberText(def?.tileSize),
    scheme: def?.scheme ?? "xyz",
    minzoom: numberText(def?.minzoom),
    maxzoom: numberText(def?.maxzoom),
    tone: def?.tone ?? "light",
    invert: def?.invert ?? false,
    locales: def?.locales ?? [],
    colors: {
        active: def?.colors?.active ?? "",
        palette: (def?.colors?.palette ?? []).join(", "),
        halo: def?.colors?.halo ?? "",
        fill_opacity: numberText(def?.colors?.fill_opacity),
    },
})

/** Color fields -> colors (empty fields are not written, so the tone default applies) */
const colorsOf = (form: ColorsForm): BasemapColors => {
    const palette = PaletteOf(form.palette)
    return _.omitBy({
        active: form.active.trim() || undefined,
        palette: palette.length ? palette : undefined,
        halo: form.halo.trim() || undefined,
        fill_opacity: numberOf(form.fill_opacity),
    }, v => v === undefined) as BasemapColors
}

/** Omitted when empty. NaN when not a number (the schema rejects it) */
const numberOf = (text: string) => text.trim() === "" ? undefined : Number(text)

/**
 * Form input -> definition. Only the name of the current locale is rewritten (when editing, names of other locales are kept).
 * Fields that do not apply to the type are not written (a style definition gets no tile fields or attribution; its attribution comes from the JSON source).
 */
/** Marker for tiles whose y counts from the bottom (Leaflet and QGIS style; MapLibre has no such notion) */
const NEG_Y = "{-y}"
const tileLinesOf = (text: string) => text.split("\n").map(t => t.trim()).filter(Boolean)
/** Whether the URL has {-y}. If so it is saved as {y} plus the tms tile scheme */
const hasNegY = (tiles: readonly string[]) => tiles.some(t => t.includes(NEG_Y))

const definitionOf = (form: Form, id: string, locale: string, base: BasemapDefinition | undefined): BasemapDefinition => {
    const name = form.name.trim()
    const raster = form.type === "raster"
    const uses = UsesOf(form.uses)
    const tileSize = numberOf(form.tileSize)
    const minzoom = numberOf(form.minzoom)
    const maxzoom = numberOf(form.maxzoom)
    const lines = tileLinesOf(form.tiles)
    const negY = hasNegY(lines)
    const tiles = negY ? lines.map(t => t.split(NEG_Y).join("{y}")) : lines
    const colors = colorsOf(form.colors)
    return {
        id,
        label: _.omitBy({ ...base?.label, [locale]: name }, v => !v),
        type: form.type,
        ...raster && tiles.length ? { tiles } : {},
        ...raster && (negY || form.scheme === "tms") ? { scheme: "tms" as const } : {},
        ...raster && tileSize !== undefined ? { tileSize } : {},
        ...raster && minzoom !== undefined ? { minzoom } : {},
        ...raster && maxzoom !== undefined ? { maxzoom } : {},
        ...raster && form.attribution.trim() ? { attribution: form.attribution.trim() } : {},
        ...raster && form.invert ? { invert: true } : {},
        ...!raster && form.url.trim() ? { url: form.url.trim() } : {},
        ...form.tone !== "light" ? { tone: form.tone } : {},
        ...!_.isEmpty(colors) ? { colors } : {},
        ...form.locales.length ? { locales: form.locales } : {},
        ...uses ? { uses } : {},
    }
}

type FieldErrors = Partial<Record<"name" | "id" | "tiles" | "url" | "tileSize" | "minzoom" | "maxzoom", string>> & { colors?: ColorsErrors }

type Props = {
    open: boolean
    /** Definition being edited (adds a new one when absent) */
    initial?: BasemapDefinition
    /** Ids of the other definitions and built-in ones (a new id cannot equal them) */
    takenIds: readonly string[]
    /** Extent and fonts of the preview (the selected countries or regions) */
    regions: readonly string[]
    onClose: () => void
    onSave: (def: BasemapDefinition) => void
}

/** Dialog to add or edit a basemap definition; renders nothing while closed */
export const BasemapDialog = (props: Props) => props.open ? <BasemapDialogBody {...props} /> : null

const BasemapDialogBody = ({ initial, takenIds, regions, onClose, onSave }: Props) => {
    const { map: { dialog: L, uses: LU, tone: LT, uses_label, no_uses } } = useSetupLocale()
    const locale = useLocaleKey()
    const [form, setForm] = useState(() => formOf(initial, locale))
    // The id is made from the name (once edited by hand, that value is used; it does not change after the basemap is added)
    const [idTouched, setIdTouched] = useState(!!initial)
    const set = (patch: Partial<Form>) => setForm(f => ({ ...f, ...patch }))
    const id = idTouched ? form.id : NewBasemapId(form.name, takenIds)
    const def = useMemo(() => definitionOf(form, id, locale, initial), [form, id, locale, initial])
    const raster = form.type === "raster"
    // When widened there are two columns (narrow screens stay at one column and show no button)
    const roomy = useMediaQuery(theme => theme.breakpoints.up("md"))
    const [wideWanted, setWideWanted] = useState(() => ReadPref(WIDE_KEY) === "1")
    const wide = roomy && wideWanted
    const toggleWide = () => {
        setWideWanted(!wideWanted)
        WritePref(WIDE_KEY, wideWanted ? null : "1")
    }

    // ---- Blocking checks (forms that would always be rejected on save) ----
    const errors = useMemo((): FieldErrors => {
        const parsed = BasemapDefinitionSchema.safeParse(def)
        const paths = parsed.success ? [] : parsed.error.issues.map(i => i.path.map(String))
        const issues = paths.map(p => p[0] ?? "")
        const has = (key: string) => issues.includes(key)
        const hasColor = (key: string) => paths.some(p => p[0] === "colors" && p[1] === key)
        const colors = _.omitBy({
            active: hasColor("active") ? L.errors.color : undefined,
            halo: hasColor("halo") ? L.errors.color : undefined,
            palette: hasColor("palette") ? L.errors.palette : undefined,
            fill_opacity: hasColor("fill_opacity") ? L.errors.fill_opacity : undefined,
        }, v => !v) as ColorsErrors
        const minzoom = numberOf(form.minzoom)
        const maxzoom = numberOf(form.maxzoom)
        return _.omitBy({
            name: has("label") ? L.errors.required : undefined,
            id: !initial && takenIds.includes(id) ? L.errors.id_taken : has("id") ? L.errors.id : undefined,
            // A raster without tiles or a style without url is a schema refine failure (the path is type)
            tiles: raster ? has("tiles") ? L.errors.url : has("type") ? L.errors.required : undefined : undefined,
            url: !raster ? has("url") ? L.errors.url : has("type") ? L.errors.required : undefined : undefined,
            tileSize: has("tileSize") ? L.errors.tile_size : undefined,
            minzoom: has("minzoom") ? minzoom !== undefined && maxzoom !== undefined && minzoom > maxzoom ? L.errors.zoom_order : L.errors.zoom : undefined,
            maxzoom: has("maxzoom") ? L.errors.zoom : undefined,
            colors: _.isEmpty(colors) ? undefined : colors,
        }, v => !v) as FieldErrors
    }, [def, form.minzoom, form.maxzoom, id, initial, takenIds, raster, L])
    const invalid = !_.isEmpty(errors)

    // ---- Warnings (do not block) ----
    // {-y} is read as {y} plus tms (the tile scheme field is shown fixed to tms). Mixing it with a {y} URL warns, because there is one scheme and one of them would be flipped.
    const lines = tileLinesOf(form.tiles)
    const negY = raster && hasNegY(lines)
    const mixedY = negY && lines.some(t => !t.includes(NEG_Y) && t.includes("{y}"))
    const missing = raster ? ["{z}", "{x}", "{y}"].filter(p => (def.tiles ?? []).some(t => !t.includes(p))) : []
    const hosts = BasemapHosts(def)

    // ---- Preview (uses the inputs at the moment the button is pressed) ----
    const [preview, setPreview] = useState<BasemapDefinition | null>(null)
    const [failed, setFailed] = useState<string | null>(null)
    // Raster tiles go through kzprobe:// to get the status (MapLibre says nothing about 404).
    const previewSettings = useMemo(() => preview && PreviewMapSettings(
        preview.type === "raster" ? { ...preview, tiles: preview.tiles?.map(ProbeTileUrl) } : preview, regions,
    ), [preview, regions])
    // Warns when, after the map settles, no tile arrived and only 4xx did ({ status: most frequent status, count: number of 4xx tiles }).
    // A partial 404 is normal at the edge of a map that only has tiles in some places, so it is not reported.
    const [noTiles, setNoTiles] = useState<{ status: number, count: number } | null>(null)
    // Counting starts when Preview is pressed: the first tile can arrive before the map's load event, so starting at map ready would miss it.
    const probed = useRef({ ok: 0, bad: new Map<number, number>() })
    useEffect(() => preview?.type === "raster"
        ? OnProbedTile(status => {
            const p = probed.current
            if (status >= 200 && status < 300) {
                p.ok++
            } else if (status >= 400 && status < 500) {
                p.bad.set(status, (p.bad.get(status) ?? 0) + 1)
            }
        })
        : undefined, [preview])
    const style = useQuery({ ...BasemapStyleQuery(preview?.type === "style" ? preview.url : null), retry: false })
    const showPreview = () => {
        setFailed(null)
        setNoTiles(null)
        probed.current = { ok: 0, bad: new Map() }
        setPreview(def)
    }
    // Color sample: redrawn as soon as a field changes (a field of another shape uses the tone default). When the map moves it is re-placed at the new view center,
    // so the user can look at bright places such as urban areas, clouds and beaches.
    const [sampleMap, setSampleMap] = useState<maplibregl.Map | null>(null)
    const [moved, setMoved] = useState(0)
    const [zoom, setZoom] = useState<number | null>(null)
    const sampleColors = JSON.stringify(ResolveBasemapColors({ ...def, colors: SplitBasemapColors(def.colors ?? {}).colors }).colors)
    // moved only signals the re-placement (not read inside)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const sample = useMemo(() => sampleMap ? [SampleLayer(sampleMap, JSON.parse(sampleColors))] : [], [sampleMap, sampleColors, moved])
    const onMapChange = (map: maplibregl.Map | null) => {
        setSampleMap(map)
        if (!map) { return }
        const judge = () => {
            const { ok, bad } = probed.current
            const count = _.sum([...bad.values()])
            const status = _.maxBy([...bad.entries()], ([, n]) => n)?.[0]
            setNoTiles(!ok && status !== undefined ? { status, count } : null)
        }
        map.on("movestart", () => { probed.current = { ok: 0, bad: new Map() } })
        map.on("idle", judge)
        map.on("moveend", () => setMoved(m => m + 1))
        map.on("zoom", () => setZoom(map.getZoom()))
        // Applies the first view itself: inside a dialog MapLibre fits the zoom to the size at map creation, and MapView treats it as "already moved" and skips it
        const view = previewSettings?.default_view
        if (view) {
            if ("bbox" in view) {
                FitMapTo(map, view.bbox, { padding: 20, duration: 0 })
            } else {
                map.jumpTo(view)
            }
        }
        setZoom(map.getZoom())
        // Tile load failures (CORS, 404, ...): only the first one is shown.
        // 4xx is reported by the warning above (noTiles), so the same thing is not shown twice.
        map.on("error", e => {
            const status = (e.error as { status?: unknown } | undefined)?.status
            if (typeof status === "number" && status >= 400 && status < 500) { return }
            setFailed(f => f ?? (e.error?.message || "error"))
        })
    }
    const previewError = failed ?? (style.error ? (style.error as Error).message : null)

    // An empty required field is not painted red (red from the moment it opens is noise); the Add button is just disabled
    const field = (key: Exclude<keyof FieldErrors, "colors">, hint?: string) => {
        const error = errors[key] === L.errors.required ? undefined : errors[key]
        return { error: !!error, helperText: error ?? hint }
    }

    return (
        <Dialog open onClose={onClose} fullWidth maxWidth={wide ? "lg" : "sm"}>
            <DialogTitle style={styles.title}>
                <span style={styles.titleText}>{initial ? L.title_edit : L.title_add}</span>
                {roomy && (
                    <Tooltip title={wide ? L.narrow : L.widen}>
                        <IconButton size="small" onClick={toggleWide} aria-label={wide ? L.narrow : L.widen}>
                            {wide ? <Icon.NarrowDialog fontSize="small" /> : <Icon.WidenDialog fontSize="small" />}
                        </IconButton>
                    </Tooltip>
                )}
            </DialogTitle>
            <DialogContent>
                <Box style={wide ? styles.columns : undefined} sx={{ pt: 1 }}>
                    <Stack spacing={2}>
                        <TextField size="small" label={L.name} value={form.name} onChange={e => set({ name: e.target.value })} autoFocus
                            {...field("name", L.name_hint.replace("{locale}", locale))} />
                        <Box>
                            <FormLabel><Typography variant="caption">{L.tone}</Typography></FormLabel>
                            <Box>
                                <ToggleButtonGroup size="small" exclusive value={form.tone} onChange={(_e, v) => v && set({ tone: v })}>
                                    {BASEMAP_TONES.map(t => <ToggleButton key={t} value={t}>{LT[t]}</ToggleButton>)}
                                </ToggleButtonGroup>
                            </Box>
                        </Box>
                        <ToggleButtonGroup size="small" exclusive value={form.type} onChange={(_e, v) => v && set({ type: v })}>
                            <ToggleButton value="raster">{L.type.raster}</ToggleButton>
                            <ToggleButton value="style">{L.type.style}</ToggleButton>
                        </ToggleButtonGroup>
                        {raster
                            ? <TextField size="small" multiline minRows={1} label={L.tiles} value={form.tiles} onChange={e => set({ tiles: e.target.value })}
                                placeholder="https://example.com/tiles/{z}/{x}/{y}.png" {...field("tiles", L.tiles_hint)} />
                            : <TextField size="small" label={L.url} value={form.url} onChange={e => set({ url: e.target.value })}
                                placeholder="https://example.com/style.json" {...field("url", L.url_hint)} />}
                        {raster
                            ? <TextField size="small" multiline label={L.attribution} value={form.attribution} onChange={e => set({ attribution: e.target.value })} helperText={L.attribution_hint} />
                            : <Typography variant="caption" color="text.secondary">{L.style_attribution}</Typography>}
                        <Box>
                            <FormLabel><Typography variant="caption">{uses_label}</Typography></FormLabel>
                            <FormGroup row>
                                {MAP_PURPOSES.map(p => (
                                    <FormControlLabel key={p} label={<Typography variant="body2">{LU[p]}</Typography>} control={
                                        <Checkbox size="small" checked={form.uses.includes(p)}
                                            onChange={e => set({ uses: e.target.checked ? [...form.uses, p] : form.uses.filter(u => u !== p) })} />
                                    } />
                                ))}
                            </FormGroup>
                            {!form.uses.length && <Typography variant="caption" color="warning.main">{no_uses}</Typography>}
                        </Box>

                        <Accordion variant="outlined" disableGutters sx={{ borderRadius: 2, "&::before": { display: "none" } }}>
                            <AccordionSummary expandIcon={<Icon.Expand />}><Typography variant="body2">{L.details}</Typography></AccordionSummary>
                            <AccordionDetails>
                                <Stack spacing={2}>
                                    <TextField size="small" label={L.id} value={id} disabled={!!initial}
                                        onChange={e => { setIdTouched(true); set({ id: e.target.value }) }}
                                        {...field("id", initial ? L.id_locked : L.id_hint)} />
                                    {raster && (
                                        <>
                                            <Stack direction="row" spacing={1}>
                                                <TextField size="small" fullWidth label={L.tile_size} value={form.tileSize} placeholder="512"
                                                    onChange={e => set({ tileSize: e.target.value })} {...field("tileSize")} />
                                                <TextField select size="small" fullWidth label={L.scheme} value={negY ? "tms" : form.scheme} disabled={negY}
                                                    helperText={negY ? L.scheme_neg_y : undefined} onChange={e => set({ scheme: e.target.value as Form["scheme"] })}>
                                                    <MenuItem value="xyz">xyz</MenuItem>
                                                    <MenuItem value="tms">tms</MenuItem>
                                                </TextField>
                                            </Stack>
                                            <Stack direction="row" spacing={1}>
                                                <TextField size="small" fullWidth label={L.minzoom} value={form.minzoom} onChange={e => set({ minzoom: e.target.value })} {...field("minzoom")} />
                                                <TextField size="small" fullWidth label={L.maxzoom} value={form.maxzoom} onChange={e => set({ maxzoom: e.target.value })} {...field("maxzoom")} />
                                            </Stack>
                                        </>
                                    )}
                                    {raster && (
                                        <FormControlLabel label={<Typography variant="body2">{L.invert}</Typography>}
                                            control={<Checkbox size="small" checked={form.invert} onChange={e => set({ invert: e.target.checked })} />} />
                                    )}
                                    <Autocomplete multiple size="small" options={LocaleKeys()} value={form.locales} onChange={(_e, v) => set({ locales: v })}
                                        renderInput={params => <TextField {...params} label={L.locales} helperText={L.locales_hint} />} />
                                    <BasemapColorsFields form={form.colors} defaults={DEFAULT_MAP_COLORS[form.tone]} errors={errors.colors ?? {}}
                                        onChange={patch => set({ colors: { ...form.colors, ...patch } })} />
                                </Stack>
                            </AccordionDetails>
                        </Accordion>

                        {negY && <Alert severity={mixedY ? "warning" : "info"}>{mixedY ? L.neg_y_mixed : L.neg_y}</Alert>}
                        {!!missing.length && <Alert severity="warning">{L.warn_placeholders.replace("{placeholders}", missing.join(ListSeparator()))}</Alert>}
                        {raster && !form.attribution.trim() && <Alert severity="warning">{L.warn_attribution}</Alert>}
                        {!!hosts.length && <Alert severity="info">{L.hosts.replace("{hosts}", hosts.join(ListSeparator()))}</Alert>}
                    </Stack>
                    <Stack spacing={2} style={wide ? styles.side : undefined} sx={wide ? undefined : { mt: 2 }}>
                        <Box>
                            <Button size="small" variant="outlined" disabled={invalid} onClick={showPreview}>{L.preview}</Button>
                            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>{L.preview_hint}</Typography>
                        </Box>
                        {preview && previewSettings && (
                            <Box style={wide ? { ...styles.preview, ...styles.previewWide } : styles.preview}>
                                <Suspense fallback={<Box style={styles.loading}><CircularProgress size={24} /></Box>}>
                                    {/* key remakes the map on every press (tile failures of the previous map are not carried over) */}
                                    <MapView key={JSON.stringify(preview)} purpose="view" settings={previewSettings} basemap={preview.id} onBasemapChange={() => {}} onMapChange={onMapChange} userLayers={sample}>
                                        {/* Search at top left (jump by lat/lng) and zoom at bottom left, to show where the preview is for basemaps whose tiles cover only a small area such as around a volcano */}
                                        <MapSearch map={sampleMap} tree={false} />
                                        {zoom !== null && <Typography variant="caption" style={styles.zoom} sx={{ bgcolor: "background.paper", boxShadow: 1 }}>z {zoom.toFixed(1)}</Typography>}
                                    </MapView>
                                </Suspense>
                            </Box>
                        )}
                        {preview && <Typography variant="caption" color="text.secondary">{L.colors_sample}</Typography>}
                        {preview && noTiles && <Alert severity="warning">{L.preview_missing.replace("{status}", String(noTiles.status)).replace("{count}", noTiles.count.toLocaleString())}</Alert>}
                        {previewError && <Alert severity="warning">{L.preview_failed.replace("{message}", previewError)}</Alert>}
                    </Stack>
                </Box>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{L.cancel}</Button>
                <Button variant="contained" disabled={invalid} onClick={() => onSave(def)}>{initial ? L.save : L.add}</Button>
            </DialogActions>
        </Dialog>
    )
}
