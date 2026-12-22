import { CodeEditor } from "@_components/code_editor"
import UseApiManager from "@_manager/api"
import { useLocaleKey, useStyleExportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    Checkbox,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
    LinearProgress,
    List,
    ListItem,
    ListItemButton,
    ListItemIcon,
    ListItemText,
    MenuItem,
    Stack,
    Tab,
    Tabs,
    TextField,
    Typography,
    useTheme,
} from "@mui/material"
import { type UseQueryResult, useQueries, useQuery } from "@tanstack/react-query"
import {
    type CodeSdk, type ExportBasemap, type ExportLayer, type ExportOptions, type ExportResult, type ExportTarget, type MapnikVersion, BuildCartoCss,
    BuildCodeSample, BuildMapboxStyle, BuildMaplibreStyle, CARTO_STEPS_DEFAULT, CARTO_STEPS_MAX, MAPNIK_VERSIONS,
} from "kazamap-shared/style/export"
import type { Layer, LayerDatasource } from "kazamap-shared/types/layers"
import { BasemapUsable, DefaultFontFor, ServedFonts } from "kazamap-shared/types/map"
import { useCallback, useMemo, useState } from "react"
import { CopyText } from "../api_keys"
import { useLayerPmtilesExports } from "../layer/pmtiles/api"
import { BasemapStyleQuery, BasemapStyleUrl, useLayers, useMapColors, useMapSettings, useTableSources } from "../map/utils"
import { FormatDateTime } from "../users/api"
import {
    DETAIL_CODES, DownloadText, EXPORT_FORMATS, type ExportFormat, ExportLayerOf, FORMAT_SDKS, IsMapboxOutput, IssueText, IssueWhere,
    MAPLIBRE_PLATFORMS, type MaplibrePlatform, PmtilesSourcesOf, type ShownPart, ShownFile,
} from "./build"
import { useMapDoc } from "../map/open_map"

// Style export. Entry points: the row menu of the layer list and the head of the style editing drawer (per layer), and the per-map menu of the map switcher (per map).
// Left: destination and settings (reader, SDK, whether to include the basemap, tile source, strict). Right: the result (Monaco, read-only) and the warning list. Copy and download.
// - Flutter and React Native: choose an SDK and get a loading code sample with the style JSON embedded (MapLibre-based use native, Mapbox-based use mapbox-json).
//   Comments follow the screen language (if the language pack has a translation), the style JSON can be a separate file (shown in tabs), and whether to write the view can be chosen
// - kazamap format: the MapLibre (web) export with its layers in kazamap format, as JSON5 with comments. It can be pasted back into the JSON tab of the style editor
// - CartoCSS: .mss and .mml are shown in tabs (a lossy approximation). Mapnik version and the number of color steps of data expressions can be chosen.
//   Basemap, tile source and reader are not used (data is read from the PostGIS Datasource in the .mml)
// - Only the saved one is exported. If the opener has unsaved changes, it tells the user (unsaved)
// - The basemap is included by default for a map (the map's basemap, else the view default). For a layer, the view default can be included
// - Tile source: a query layer can also choose a finished PMTiles export (served by URL)
// - Strict (do not export when there are warnings) is off by default (warn and go on). Notices (info) are not counted
// - Conversion is shared/style/export (BuildMaplibreStyle, BuildMapboxStyle, BuildCodeSample). This screen only gathers inputs and calls it

export type StyleExportTarget =
    | { kind: "layer", layer: Layer }
    | { kind: "map", uid: string }

/** Tile source choice for kazamap's tile server (the others are job_uid of PMTiles exports; an empty string leaves the select with only a label) */
const TILE_SERVER = "tile_server"

const styles = {
    content: {
        display: "flex",
        gap: "1rem",
        height: "70vh",
        minHeight: 0,
    },
    side: {
        flex: "0 0 15rem",
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        overflowY: "auto",
    },
    main: {
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    editor: {
        flex: 1,
        minHeight: "12rem",
        border: "1px solid",
        borderRadius: "4px",
        overflow: "hidden",
    },
    issues: {
        maxHeight: "35%",
        overflowY: "auto",
        flexShrink: 0,
    },
    detail: {
        fontFamily: "monospace",
        fontSize: "0.7rem",
        wordBreak: "break-word",
    },
} satisfies StyleSet

export const StyleExportDialog = ({ target, unsaved = false, fallbackColor, onJump, onClose }: {
    target: StyleExportTarget
    /** The opener has unsaved changes (tells the user they are not in the export) */
    unsaved?: boolean
    /** Initial style color for layers with no style (same as the screen; omitted means the table's color) */
    fallbackColor?: string
    /**
     * Jump to a sublayer from a warning row (when opened from style editing; sublayer is a position in the saved style).
     * When passed, warning rows that have a sublayer can be pressed (the dialog closes when pressed)
     */
    onJump?: (layerUid: string, sublayer: number) => void
    onClose: () => void
}) => {
    const L = useStyleExportLocale()
    const locale = useLocaleKey()
    const theme = useTheme()
    const { Get, GetFirst } = UseApiManager()
    const colors = useMapColors()
    const color = fallbackColor ?? colors.table
    const settings = useMapSettings()
    const layers = useLayers()
    const sources = useTableSources()

    const [format, setFormat] = useState<ExportFormat>("maplibre")
    const [platform, setPlatform] = useState<MaplibrePlatform>("web")
    /** SDK of Flutter and React Native (remembered per destination) */
    const [sdks, setSdks] = useState<Record<"flutter" | "react_native", CodeSdk>>({ flutter: FORMAT_SDKS.flutter[0], react_native: FORMAT_SDKS.react_native[0] })
    const codeFormat = format === "flutter" || format === "react_native" ? format : null
    const sdk = codeFormat ? sdks[codeFormat] : null
    /** Put the style JSON in a separate file / what is shown for a separate file / also write the view in code (map target) */
    const [styleFile, setStyleFile] = useState(false)
    const [part, setPart] = useState<ShownPart>("code")
    const [camera, setCamera] = useState(true)
    /** CartoCSS: Mapnik version and the number of steps between stops of data interpolate (colors etc.) */
    const [mapnik, setMapnik] = useState<MapnikVersion>(MAPNIK_VERSIONS[0])
    const [steps, setSteps] = useState(CARTO_STEPS_DEFAULT)
    const cartocss = format === "cartocss"
    /** The kazamap format has no reader choice (the same as the web, as in style.json5 of the API) */
    const reader = format === "kazamap" ? "web" : platform
    const [withBasemap, setWithBasemap] = useState(target.kind === "map")
    // Whether to also export zoom simplification levels (the user chooses; default is export). CartoCSS has no levels (Mapnik draws)
    const [withOverview, setWithOverview] = useState(true)
    const [strict, setStrict] = useState(false)
    /** Tile source (null is kazamap's tile server; otherwise the job_uid of a PMTiles export) */
    const [tileSource, setTileSource] = useState<string | null>(null)
    /** Copied result (notified only while the same thing as the copied one is shown) */
    const [copied, setCopied] = useState<{ text: string, ok: boolean } | null>(null)
    // The export time is the time of opening (so metadata does not change every time a setting changes)
    const [exportedAt] = useState(() => new Date().toISOString())

    // ---- Map: the saved map and layers not in the list (others'; admin can fetch them; same key as the open map's) ----
    const mapUid = target.kind === "map" ? target.uid : null
    const doc = useMapDoc(mapUid)
    const listed = useMemo(() => new Map((layers.data ?? []).map(l => [l.uid, l])), [layers.data])
    const notListed = useMemo(
        () => layers.data && doc.data ? doc.data.layers.filter(l => !l.missing && !listed.has(l.layer_uid)).map(l => l.layer_uid) : [],
        [layers.data, doc.data, listed],
    )
    const extra = useQueries({
        queries: notListed.map(uid => ({
            queryKey: ["layers", uid, "map"],
            queryFn: async () => {
                const res = await Get<{ rows?: Layer[] }, true>(`layers/${encodeURIComponent(uid)}`, undefined, { responseRaw: true, validateStatus: s => [200, 404].includes(s) })
                return res.status === 200 ? res.data.rows?.[0] ?? null : null
            },
            staleTime: 60_000,
        })),
        combine: results => ({ layers: results.flatMap(r => r.data ? [r.data] : []), pending: results.some(r => r.isPending) }),
    })

    // ---- Layer: PMTiles exports that can be the tile source (query layers; if the user cannot see them, they just cannot be chosen) ----
    const layerUid = target.kind === "layer" && target.layer.source.kind === "query" ? target.layer.uid : null
    const pmtilesJobs = useLayerPmtilesExports(layerUid)
    const pmtiles = useMemo(() => PmtilesSourcesOf(pmtilesJobs.data ?? []), [pmtilesJobs.data])
    const chosenPmtiles = pmtiles.find(p => p.job_uid === tileSource) ?? null

    // ---- Basemap: the map's basemap (else the view default). The style type takes the JSON (same cache as the map) ----
    const basemapDef = useMemo(() => {
        const all = settings.data?.basemaps ?? []
        const fallback = settings.data?.purpose_defaults.view[theme.palette.mode === "dark" ? "dark" : "light"]
        const chosen = target.kind === "map" ? doc.data?.basemap : null
        return (chosen ? all.find(b => b.id === chosen) : undefined) ?? all.find(b => b.id === fallback) ?? all.find(b => BasemapUsable(b, "view")) ?? null
    }, [settings.data, theme.palette.mode, target.kind, doc.data])
    const basemapStyle = useQuery(BasemapStyleQuery(withBasemap ? BasemapStyleUrl(basemapDef, locale) : null))

    // The caller builds target on the spot, so compare by contents (layer rows, map uid) (so the export is not redone on every render)
    const targetLayer = target.kind === "layer" ? target.layer : null

    // ---- CartoCSS: column types of the layers to export (to match the values compared in selectors) and tile-server's SQL for query layers ----
    const exportedLayers = useMemo(() => {
        if (targetLayer) { return [listed.get(targetLayer.uid) ?? targetLayer] }
        const uids = new Set(doc.data?.layers.map(l => l.layer_uid) ?? [])
        return [...listed.values(), ...extra.layers].filter(l => uids.has(l.uid))
    }, [targetLayer, listed, doc.data, extra.layers])
    // Fix combine (if made each time, the result Map changes each time and the export would be redone each time)
    const combineDatasources = useCallback((results: UseQueryResult<LayerDatasource | undefined>[]) => ({
        byUid: new Map(exportedLayers.flatMap((l, i) => results[i]?.data ? [[l.uid, results[i].data!] as const] : [])),
        pending: results.some(r => r.isLoading),
    }), [exportedLayers])
    const datasources = useQueries({
        queries: exportedLayers.map(l => ({
            queryKey: ["layer_datasource", l.uid, l.source, l.srid],
            queryFn: () => GetFirst<LayerDatasource>(`layers/${encodeURIComponent(l.uid)}/datasource`, l.srid ? { srid: l.srid } : undefined),
            staleTime: 5 * 60_000,
            retry: false,
            enabled: format === "cartocss",
        })),
        // If it cannot be fetched, the types stay unknown (inferred); a query layer keeps its saved SQL (and a warning is given)
        combine: combineDatasources,
    })

    // ---- Gather inputs and convert ----
    const exportTarget = useMemo<ExportTarget | null>(() => {
        if (!layers.data) { return null }
        const of = (l: Layer, tileUrl?: string): ExportLayer => {
            const layer = ExportLayerOf(l, color, sources.get(l.table?.uid ?? "")?.attribution, tileUrl, datasources.byUid.get(l.uid))
            return cartocss ? { ...layer, overview: undefined } : layer
        }
        if (targetLayer) {
            // If the list row is newer, use it (a dialog left open after saving)
            return { kind: "layer", layer: of(listed.get(targetLayer.uid) ?? targetLayer, chosenPmtiles?.tile_url) }
        }
        if (!doc.data || extra.pending) { return null }
        return {
            kind: "map",
            uid: doc.data.uid,
            name: doc.data.name,
            // Also pass the map-specific style (ones that no longer fit become the layer's style in BuildMaplibreStyle, with a warning)
            items: doc.data.layers.map(l => ({ uid: l.layer_uid, visible: l.visible, opacity: l.opacity, ...(l.style ? { style: l.style } : {}) })),
            layers: [...listed.values(), ...extra.layers].map(l => of(l)),
            view: doc.data.view,
        }
    }, [layers.data, targetLayer, listed, color, sources, chosenPmtiles, doc.data, extra, datasources.byUid, cartocss])
    // Whether to export layers that have levels (shows the check)
    const hasOverview = !cartocss && (exportTarget?.kind === "layer" ? !!exportTarget.layer.overview : !!exportTarget?.layers.some(l => l.overview))

    const options = useMemo<ExportOptions | null>(() => {
        if (!settings.data) { return null }
        const basemap: ExportBasemap | null = withBasemap && basemapDef
            ? { definition: basemapDef, style: basemapStyle.data ?? null, background: theme.palette.background.default }
            : null
        return {
            origin: window.location.origin,
            glyphs: settings.data.glyphs ?? null,
            fonts: { served: ServedFonts(settings.data), fallback: DefaultFontFor(settings.data, locale) },
            basemap,
            platform: reader,
            overview: withOverview,
            meta: { version: import.meta.env.VITE_KAZAMAP_BUILD_ID || null, exported_at: exportedAt },
        }
    }, [settings.data, withBasemap, basemapDef, basemapStyle.data, theme.palette.background.default, locale, reader, withOverview, exportedAt])

    // CartoCSS does not include a basemap, so it does not wait for it. It waits for the column types
    const basemapPending = !cartocss && withBasemap && basemapDef?.type === "style" && basemapStyle.isPending
    const columnsPending = cartocss && datasources.pending
    const result = useMemo<ExportResult<unknown> | null>(() => {
        if (!exportTarget || !options || basemapPending || columnsPending) { return null }
        if (sdk) { return BuildCodeSample(sdk, exportTarget, options, { locale, styleFile, camera }) }
        if (cartocss) { return BuildCartoCss(exportTarget, options, { mapnik, steps, locale }) }
        return format === "mapbox" ? BuildMapboxStyle(exportTarget, options) : BuildMaplibreStyle(exportTarget, options)
    }, [exportTarget, options, basemapPending, columnsPending, format, sdk, cartocss, locale, styleFile, camera, mapnik, steps])

    const issues = result?.issues ?? []
    const warnings = issues.filter(i => i.level === "warning").length
    const blocked = strict && warnings > 0
    const names = useMemo(() => new Map([...listed.values(), ...extra.layers].map(l => [l.uid, l.name])), [listed, extra.layers])
    const name = target.kind === "layer" ? target.layer.name : doc.data?.name ?? ""
    const failed = target.kind === "map" && doc.data === null
    // What is shown (JSON, code sample, style JSON as a separate file, .mss / .mml)
    const tabs = cartocss || (!!sdk && styleFile)
    const shown = useMemo(() => result ? ShownFile(result.output, format, sdk, tabs ? part : "code", name, result.issues) : null, [result, format, sdk, tabs, part, name])
    const text = shown?.text ?? ""

    const copy = () => void CopyText(text).then(ok => setCopied({ text, ok }))
    const copiedNow = copied?.text === text ? copied.ok : null
    const download = () => shown && DownloadText(shown.text, shown.fileName, shown.mime)

    return (
        <Dialog open onClose={onClose} maxWidth="lg" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title[target.kind].replace("{name}", name)}</DialogTitle>
            <DialogContent>
                <Box style={styles.content}>
                    <Box style={styles.side}>
                        <Box>
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.format}</Typography>
                            <List dense disablePadding>
                                {EXPORT_FORMATS.map(f => (
                                    <ListItemButton key={f} selected={f === format} onClick={() => setFormat(f)}>
                                        <ListItemText primary={L.formats[f]} />
                                    </ListItemButton>
                                ))}
                            </List>
                        </Box>
                        {format === "maplibre" && (
                            <TextField select size="small" label={L.platform.label} value={platform} onChange={e => setPlatform(e.target.value as MaplibrePlatform)}>
                                {MAPLIBRE_PLATFORMS.map(p => <MenuItem key={p} value={p}>{L.platform[p]}</MenuItem>)}
                            </TextField>
                        )}
                        {codeFormat && sdk && (
                            <TextField select size="small" label={L.sdk.label} value={sdk} onChange={e => setSdks(v => ({ ...v, [codeFormat]: e.target.value as CodeSdk }))}>
                                {FORMAT_SDKS[codeFormat].map(k => <MenuItem key={k} value={k}>{L.sdk[k]}</MenuItem>)}
                            </TextField>
                        )}
                        {cartocss && (
                            <TextField select size="small" label={L.mapnik.label} value={mapnik} onChange={e => setMapnik(e.target.value as MapnikVersion)} helperText={L.mapnik.help}>
                                {MAPNIK_VERSIONS.map(v => <MenuItem key={v} value={v}>{L.mapnik.version.replace("{version}", v)}</MenuItem>)}
                            </TextField>
                        )}
                        {cartocss && (
                            <TextField
                                type="number" size="small" label={L.steps.label} value={steps} helperText={L.steps.help}
                                slotProps={{ htmlInput: { min: 1, max: CARTO_STEPS_MAX, step: 1 } }}
                                onChange={e => {
                                    const n = Number(e.target.value)
                                    if (Number.isInteger(n) && n >= 1 && n <= CARTO_STEPS_MAX) { setSteps(n) }
                                }}
                            />
                        )}
                        {!cartocss && pmtiles.length > 0 && (
                            <TextField select size="small" label={L.tiles.label} value={tileSource ?? TILE_SERVER} onChange={e => setTileSource(e.target.value === TILE_SERVER ? null : e.target.value)}>
                                <MenuItem value={TILE_SERVER}>{L.tiles.server}</MenuItem>
                                {pmtiles.map(p => (
                                    <MenuItem key={p.job_uid} value={p.job_uid}>
                                        {L.tiles.pmtiles.replace("{date}", FormatDateTime(p.created_at)).replace("{min}", String(p.min_zoom ?? "")).replace("{max}", String(p.max_zoom ?? ""))}
                                    </MenuItem>
                                ))}
                            </TextField>
                        )}
                        {sdk && (
                            <FormControlLabel control={<Checkbox size="small" checked={styleFile} onChange={e => setStyleFile(e.target.checked)} />} label={<Typography variant="body2">{L.style_file}</Typography>} />
                        )}
                        {sdk && target.kind === "map" && (
                            <FormControlLabel control={<Checkbox size="small" checked={camera} onChange={e => setCamera(e.target.checked)} />} label={<Typography variant="body2">{L.camera}</Typography>} />
                        )}
                        {!cartocss && basemapDef && (
                            <FormControlLabel control={<Checkbox size="small" checked={withBasemap} onChange={e => setWithBasemap(e.target.checked)} />} label={<Typography variant="body2">{L.basemap}</Typography>} />
                        )}
                        {hasOverview && (
                            <FormControlLabel control={<Checkbox size="small" checked={withOverview} onChange={e => setWithOverview(e.target.checked)} />} label={<Typography variant="body2">{L.overview}</Typography>} />
                        )}
                        <FormControlLabel control={<Checkbox size="small" checked={strict} onChange={e => setStrict(e.target.checked)} />} label={<Typography variant="body2">{L.strict}</Typography>} />
                    </Box>

                    <Box style={styles.main}>
                        {unsaved && <Alert severity="warning" sx={{ py: 0 }}>{L.unsaved[target.kind]}</Alert>}
                        {failed && <Alert severity="error" sx={{ py: 0 }}>{L.load_failed}</Alert>}
                        {sdk && <Alert severity="info" sx={{ py: 0 }}>{L.sdk_note}</Alert>}
                        {format === "kazamap" && <Alert severity="info" sx={{ py: 0 }}>{L.kazamap_note}</Alert>}
                        {cartocss && <Alert severity="info" sx={{ py: 0, whiteSpace: "pre-line" }}>{L.cartocss_note}</Alert>}
                        {IsMapboxOutput(format, sdk) && <Alert severity="info" sx={{ py: 0 }}>{L.mapbox_token}</Alert>}
                        {chosenPmtiles?.external && <Alert severity="info" sx={{ py: 0 }}>{L.tiles.cors}</Alert>}
                        {blocked && <Alert severity="error" sx={{ py: 0 }}>{L.strict_blocked.replace("{n}", String(warnings))}</Alert>}
                        {tabs && (
                            <Tabs value={part} onChange={(_e, v: ShownPart) => setPart(v)} sx={{ minHeight: 32 }}>
                                <Tab value="code" label={cartocss ? L.parts.mss : L.parts.code} sx={{ minHeight: 32, py: 0, textTransform: "none" }} />
                                <Tab value="style" label={cartocss ? L.parts.mml : L.parts.style} sx={{ minHeight: 32, py: 0, textTransform: "none" }} />
                            </Tabs>
                        )}
                        <Box style={styles.editor} sx={{ borderColor: "divider" }}>
                            {shown ? <CodeEditor value={text} language={shown.language} readOnly /> : !failed && <LinearProgress />}
                        </Box>
                        {result && (
                            <Box style={styles.issues}>
                                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                                    {issues.length > 0 ? L.issues.replace("{n}", String(issues.length)) : L.no_issues}
                                </Typography>
                                <List dense disablePadding>
                                    {issues.map((issue, i) => {
                                        const where = IssueWhere(issue, L, names)
                                        const jump = onJump && issue.layer_uid && issue.sublayer !== undefined
                                            ? () => { onJump(issue.layer_uid!, issue.sublayer!); onClose() }
                                            : null
                                        const content = (
                                            <>
                                                <ListItemIcon sx={{ minWidth: 28, mt: 0.5 }}>
                                                    {issue.level === "warning" ? <Icon.Warning fontSize="small" color="warning" /> : <Icon.Info fontSize="small" color="info" />}
                                                </ListItemIcon>
                                                <ListItemText
                                                    primary={IssueText(issue, L, target.kind)}
                                                    slotProps={{ primary: { sx: { whiteSpace: "pre-line" } } }}
                                                    secondary={(where || DETAIL_CODES.includes(issue.code)) && (
                                                        <Stack component="span">
                                                            {where && <span>{where}</span>}
                                                            {DETAIL_CODES.includes(issue.code) && <span style={styles.detail}>{issue.message}</span>}
                                                        </Stack>
                                                    )}
                                                />
                                            </>
                                        )
                                        return (
                                            <ListItem key={i} disableGutters disablePadding={!!jump} alignItems="flex-start">
                                                {jump
                                                    ? <ListItemButton title={L.jump} onClick={jump} sx={{ alignItems: "flex-start", px: 0.5, py: 0.25 }}>{content}</ListItemButton>
                                                    : content}
                                            </ListItem>
                                        )
                                    })}
                                </List>
                            </Box>
                        )}
                    </Box>
                </Box>
            </DialogContent>
            <DialogActions>
                {copiedNow !== null && <Typography variant="caption" sx={{ color: copiedNow ? "success.main" : "error.main", mr: 1 }}>{copiedNow ? L.copied : L.copy_failed}</Typography>}
                <Button onClick={onClose}>{L.close}</Button>
                <Button startIcon={<Icon.Copy />} disabled={!result || blocked} onClick={copy}>{L.copy}</Button>
                <Button startIcon={<Icon.Download />} variant="contained" disableElevation disabled={!result || blocked} onClick={download}>{L.download}</Button>
            </DialogActions>
        </Dialog>
    )
}
