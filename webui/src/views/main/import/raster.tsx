import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, FormControlLabel, IconButton, LinearProgress, MenuItem, Stack, Switch, TextField, Tooltip, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { RasterReaderOf } from "kazamap-shared/plugin/registry"
import { IsIntegerRasterType, RasterTableGrid, ResolveRasterResampling, ResolveRasterTableMethod } from "kazamap-shared/ingest/raster"
import type { WorldMeshLevel } from "kazamap-shared/plugin/global/world_mesh"
import { MergeSridHints, SridHintsFromText } from "kazamap-shared/ingest/srid"
import {
    IMPORT_DEFAULT_GEOMETRY_COLUMN, IMPORT_RASTER_RESAMPLINGS, IMPORT_RASTER_TABLE_METHODS, IMPORT_SPLIT_VERTICES_MAX, IMPORT_SPLIT_VERTICES_MIN,
    type ImportPlanInput, type ImportRasterResampling, type ImportRasterTableMethod, type ImportTargets, ParseImportPlan, RASTER_NAME_MAX,
} from "kazamap-shared/types/import"
import type { RasterRecord } from "kazamap-shared/types/raster"
import type { TableListItem } from "kazamap-shared/types/tables"
import type * as maplibregl from "maplibre-gl"
import { useEffect, useMemo, useRef, useState } from "react"
import { Group, Panel, Separator } from "react-resizable-panels"
import { MapView } from "../map"
import { FitMapTo, type UserLayer } from "../map/utils"
import { OVERLAY_COLORS, OVERLAY_MAX, overlayKey, useOverlayLayers, useOverlayState } from "../overlay_state"
import { OverlayControl } from "../overlay"
import { RasterUserLayer } from "../raster/layer"
import { CandidateList, type CandidatesState, SridField } from "./geometry_settings"
import { DefaultCodeJoinKind, type ImportFormState, ImportErrorText, ImportIssueText, PackText, ParseSrid, SridLabel } from "./plan"
import { type RasterDetection, type RasterProbe, ProbeRaster, RasterPreviewError, RasterSridCandidates, ToLonLat } from "./raster_preview"
import { MeshLevelSelect, Section } from "./settings"
import { useImportSubmit } from "./upload"
import type { UrlSourceInput } from "./url"
import { BoxesOfPoints } from "kazamap-shared/helpers/lonlat_box"
import { SubmitErrorOf, type SubmitError } from "./use_import_state"
import { ErrorReportNumber } from "@_components/error_report"

// Raster import: it becomes a COG in EPSG:3857, which the tile-server serves.
//   Choose a file -> read the extent, bands and a reduced image in the browser (raster_preview.ts) -> place it on the map and check
//   -> when the CRS is unknown, switch SRID candidates on the map and choose one (same scoring and same candidate list as the table import)
//   -> POST /imports with an ImportPlan (kind: "raster") -> progress (job.tsx) -> shown on the map with RasterResult and added to the list of overlays.
// "Make data" can also turn the values into tables per world grid square (table of the Plan; the map image = cog, both or either can be chosen)

const styles = {
    panel: { height: "100%", minWidth: 0, minHeight: 0 },
    settings: { height: "100%", display: "flex", flexDirection: "column" },
    settingsBody: { flex: 1, minHeight: 0, overflow: "auto" },
    footer: { display: "flex", flexDirection: "column", gap: "0.5rem", padding: "0.75rem 1rem" },
    map: { position: "relative", width: "100%", height: "100%", minHeight: 0 },
    progress: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 3 },
    fit: { position: "absolute", top: "232px", insetInlineEnd: "10px", zIndex: 2 },
} satisfies StyleSet

const separatorSx = {
    flexShrink: 0,
    width: "4px",
    bgcolor: "divider",
    "&[data-separator=hover], &[data-separator=active], &[data-separator=focus]": { bgcolor: "primary.main" },
}

const PREVIEW_LAYER = "raster_preview"
const GHOST_LAYER = "raster_srid_ghosts"

export interface RasterForm {
    name: string
    srid: string
        /** Chosen from the candidates (after checking on the map) */
    sridConfirmed: boolean
        /** Overrides the file's CRS */
    override: boolean
    resampling: ImportRasterResampling
    entry: string | null
        /** Makes the image for the map (COG; cog of the Plan) */
    cog: boolean
        /** Makes the values into a table (table of the Plan). Not put in the Plan unless enabled (the values entered are kept) */
    table: RasterTableForm
}

export interface RasterTableForm {
    enabled: boolean
    schema: string
    table: string
        /** When a table of the same name (imported by kazamap) exists: do not import / replace (append is not offered) */
    if_exists: "error" | "replace"
    level: number
    method: ImportRasterTableMethod
    band: number
    max_vertices: number
    code_column: string
    value_column: string
    part_column: string
}

/** Warns when the estimated number of rows exceeds this (it does not stop; the row estimate is shown before creating) */
const RASTER_TABLE_ROWS_WARN = 1_000_000

const formatBytes = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`

/** Form passed to the candidate list (CandidateList of geometry_settings). A raster has a fixed orientation, so mode is something other than xy */
const asGeometry = (form: RasterForm): ImportFormState["geometry"] => ({
    mode: "native", x: null, y: null, source: null, srid: form.srid, sridConfirmed: form.sridConfirmed, column: IMPORT_DEFAULT_GEOMETRY_COLUMN, code: DefaultCodeJoinKind(),
})

/** The settings (form) are held by the caller (to keep them when an import failed and the user came back with "Fix settings") */
export const RasterImport = ({ file, detection, form, setForm, onSubmitted, urlSource = null, targets = null, tables }: {
    file: File
    detection: Extract<RasterDetection, { kind: "raster" }>
    form: RasterForm
    setForm: (fn: (f: RasterForm) => RasterForm) => void
    onSubmitted: (importId: string) => void
        /** When importing from a URL (the server fetches from the URL; no file is sent) */
    urlSource?: UrlSourceInput | null
        /** Schemas that can be imported into (that can be CREATEd in; the destination when making data; GET /imports/targets) */
    targets?: ImportTargets | null
        /** List of tables (to see whether a table of the same name exists) */
    tables?: TableListItem[]
}) => {
    const L = useImportLocale()
    const LR = L.raster
    const reader = RasterReaderOf(detection.format)
    const submitImport = useImportSubmit()

    const update = (patch: Partial<RasterForm>) => {
        setSubmitError(null)
        setForm(f => ({ ...f, ...patch }))
    }
    const [submitError, setSubmitError] = useState<SubmitError | null>(null)
    const [upload, setUpload] = useState<number | null>(null)
    const [map, setMap] = useState<maplibregl.Map | null>(null)

        // ---- Read (extent, bands, reduced image) ----
    const needsEntry = detection.entries.length > 1 && !form.entry
    const probe = useQuery({
        queryKey: ["raster_probe", file.name, file.size, file.lastModified, form.entry],
        queryFn: () => ProbeRaster(file, detection, form.entry),
        enabled: !needsEntry,
        retry: false,
        staleTime: Infinity,
        gcTime: 0,
    })
    const p: RasterProbe | undefined = probe.data
    const fileSrid = p?.epsg ?? null
        /** Do not take the CRS from the file; put the field's value in the Plan */
    const useField = !p?.hasCrs || form.override || fileSrid === null
    const srid = useField ? ParseSrid(form.srid) : fileSrid

        // ---- SRID candidates (only when the CRS is unknown) ----
    const hints = useMemo(() => MergeSridHints(...(p?.hintTexts ?? []).map(SridHintsFromText)), [p])
    const wantCandidates = !!p?.corners && !p.hasCrs
    const candidatesQuery = useQuery({
        queryKey: ["raster_candidates", file.name, file.size, file.lastModified, form.entry],
        queryFn: () => RasterSridCandidates(p!.corners!, hints),
        enabled: wantCandidates,
        retry: false,
        staleTime: Infinity,
        gcTime: 0,
    })
    const candidates: CandidatesState = {
        computing: candidatesQuery.isFetching,
        result: candidatesQuery.data ?? null,
        error: candidatesQuery.error ? String((candidatesQuery.error as Error).message ?? candidatesQuery.error) : null,
        flipped: false,
    }
        // If the SRID is empty, put in the top candidate (cannot import until the user checks on the map and chooses)
    useEffect(() => {
        const top = candidatesQuery.data?.ranking.ranked.find(c => !c.swap && !c.variantOf)
        if (top && !form.srid) { setForm(f => f.srid ? f : { ...f, srid: String(top.srid), sridConfirmed: false }) }
    }, [candidatesQuery.data, form.srid, setForm])
    const confirmNeeded = wantCandidates && !form.sridConfirmed

        // ---- Four corners placed on the map (4326) ----
    const lonlat = useQuery({
        queryKey: ["raster_lonlat", p?.corners, srid],
        queryFn: () => ToLonLat(p!.corners!, srid!),
        enabled: !!p?.corners && !!srid,
        retry: false,
        staleTime: Infinity,
    })
        // When it crosses the antimeridian, add 360 to the west corners and join them (so that the image and frame lines do not cross the globe)
    const corners = useMemo(() => {
        const c = srid ? lonlat.data ?? null : null
        return c && BoxesOfPoints(c)?.length === 2 ? c.map(([x, y]) => [x < 0 ? x + 360 : x, y] as [number, number]) : c
    }, [srid, lonlat.data])
        // The view is fitted only when a position first appears for each file (and entry inside it) and by the fit button.
        // Switching the SRID does not move the current view (same as fitKey in import_map.tsx)
    const fitToData = () => { if (map && corners) { FitMapTo(map, BoxesOfPoints(corners), { padding: 40, maxZoom: 17, duration: 0 }) } }
    const fitKey = `${file.name}:${file.size}:${file.lastModified}:${form.entry ?? ""}`
    const fitted = useRef<{ map: maplibregl.Map, key: string } | null>(null)
    useEffect(() => {
        if (!map || !corners) { return }
        if (fitted.current?.map === map && fitted.current.key === fitKey) { return }
        fitToData()
        fitted.current = { map, key: fitKey }
                // fitToData looks only at map and corners
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [map, corners, fitKey])

        // ---- Existing data to overlay ----
    const [overlayItems, setOverlayItems] = useOverlayState()
    const overlay = useOverlayLayers(overlayItems)
    const previewImage = p?.image ?? null
    const userLayers = useMemo<UserLayer[]>(() => {
        const layers: UserLayer[] = [...overlay.userLayers]
        const ghosts = candidatesQuery.data?.ghosts
        if (ghosts?.features.length) {
            const selected = srid ? String(srid) : ""
            layers.push({
                id: GHOST_LAYER,
                source: { type: "geojson", data: { ...ghosts, features: ghosts.features.filter(f => f.properties.candidate !== selected) } as GeoJSON.FeatureCollection },
                layers: [{ id: "points", type: "circle", paint: { "circle-radius": 4, "circle-color": "#9e9e9e", "circle-opacity": 0.8, "circle-stroke-width": 1, "circle-stroke-color": "#616161" } }],
            })
        }
        if (corners && previewImage) {
            layers.push({
                id: PREVIEW_LAYER,
                source: { type: "image", url: previewImage, coordinates: corners as [[number, number], [number, number], [number, number], [number, number]] },
                layers: [{ id: "image", type: "raster", paint: { "raster-opacity": 0.85, "raster-fade-duration": 0 } }],
            })
        }
        if (corners) {
            layers.push({
                id: `${PREVIEW_LAYER}_outline`,
                source: { type: "geojson", data: { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[...corners, corners[0]]] } } },
                layers: [{ id: "line", type: "line", paint: { "line-color": "#1976d2", "line-width": 2 } }],
            })
        }
        return layers
    }, [overlay.userLayers, candidatesQuery.data, srid, corners, previewImage])

        // ---- Make data ----
    const t = form.table
    const setTable = (patch: Partial<RasterTableForm>) => update({ table: { ...form.table, ...patch } })
        // If the schema is empty, put in the default import destination that arrived (targets may not exist yet when the file is opened)
    useEffect(() => {
        if (!targets || form.table.schema) { return }
        const schema = targets.schemas.includes(targets.default_schema) ? targets.default_schema : targets.schemas[0] ?? targets.default_schema
        if (schema) { setForm(f => f.table.schema ? f : { ...f, table: { ...f.table, schema } }) }
    }, [targets, form.table.schema, setForm])
    const band = p?.bands[t.band - 1] ?? null
    const method = band ? ResolveRasterTableMethod(t.method, band) : null
    const polygonizeBad = !!band && method === "polygonize" && !IsIntegerRasterType(band.type)
        // The extent for the row estimate is the four corners and edge midpoints converted to 4326, same as the API's SourceBounds (to catch the bulge of the edges under projection)
    const edgeMids = useQuery({
        queryKey: ["raster_lonlat_mids", p?.corners, srid],
        queryFn: () => ToLonLat(p!.corners!.map((c, i, all) => {
            const n = all[(i + 1) % all.length]
            return [(c[0] + n[0]) / 2, (c[1] + n[1]) / 2] as [number, number]
        }), srid!),
        enabled: !!p?.corners && !!srid && t.enabled,
        retry: false,
        staleTime: Infinity,
    })
    const meshGrid = useMemo(() => {
        if (!corners) { return null }
                // Take the narrower arc (a box pair when it crosses the antimeridian; same BoxesOfPoints as the API's SourceBounds). The grid is per box
        const boxes = BoxesOfPoints([...corners, ...(edgeMids.data ?? [])])
        return boxes ? RasterTableGrid(boxes, t.level as WorldMeshLevel) : null
    }, [corners, edgeMids.data, t.level])
    const meshCells = meshGrid ? meshGrid.reduce((n, g) => n + g.cols * g.rows, 0) : null
        // A table of the same name: if kazamap imported it, replacing can be chosen. Otherwise it cannot be sent until the name is changed
    const existing = t.enabled ? tables?.find(x => x.table_schema === t.schema && x.table_name === t.table.trim()) ?? null : null
    const replaceable = existing?.type === "kazamap"
    const tableExists = !!existing && !(replaceable && t.if_exists === "replace")

    // ---- Plan ----
    const resolved = ResolveRasterResampling("auto", p?.bands ?? [])
    const planInput: ImportPlanInput = {
        version: 1,
        kind: "raster",
        format: detection.format,
        source: { ...(urlSource ? { type: "url" as const, ...urlSource } : { type: "upload" as const, filename: file.name }), ...(form.entry ? { entry: form.entry } : {}) },
        ...(form.cog ? { name: form.name } : {}),
        srid: useField ? ParseSrid(form.srid) : null,
        resampling: form.resampling,
        ...(p?.worldFile ? { world_file: p.worldFile } : {}),
        cog: form.cog,
        ...(t.enabled ? {
            table: {
                target: { schema: t.schema, table: t.table.trim(), if_exists: replaceable ? t.if_exists : "error" as const },
                level: t.level, method: t.method, band: t.band, code_column: t.code_column, value_column: t.value_column,
                                // Vertex count and polygon number are used only for polygonize (otherwise sent as the defaults)
                ...(method === "polygonize" ? { max_vertices: t.max_vertices, part_column: t.part_column } : {}),
            },
        } : {}),
    }
    const parsed = ParseImportPlan(planInput)
    const sridMissing = useField && !ParseSrid(form.srid) && !(p?.hasCrs && fileSrid === null && !form.override)
    const canSubmit = parsed.ok && !!p && !probe.isFetching && upload === null && !sridMissing && !confirmNeeded && !polygonizeBad && !tableExists
        /** Plan validation failures (item path -> text; shown in the Make data fields) */
    const planIssue = (path: string) => {
        const i = parsed.ok ? null : parsed.issues.find(x => x.path.join(".") === path)
        return i ? (i.reason && Object.hasOwn(L.issues, i.reason) ? L.issues[i.reason as keyof typeof L.issues] : L.issues.generic) : undefined
    }

    const submit = async () => {
        if (!parsed.ok) { return }
        setSubmitError(null)
        setUpload(0)
        try {
                        // The file is put with a resumable upload (tus) and then sent (the server fetches a URL)
            onSubmitted(await submitImport(parsed.plan, urlSource ? null : file, setUpload))
        } catch (e) {
            setSubmitError(SubmitErrorOf(L, e))
        } finally {
            setUpload(null)
        }
    }

        // ---- Map notes ----
    const notices: string[] = []
    if (p && !p.corners) { notices.push(LR.no_position) }
    if (p?.corners && !srid) { notices.push(p.hasCrs ? LR.crs_not_epsg : LR.no_srid) }
    if (lonlat.isError || (srid && lonlat.data === null)) { notices.push(LR.transform_failed) }
    if (confirmNeeded) { notices.push(L.map.confirm) }
    if (candidatesQuery.data?.ghosts.features.length) { notices.push(LR.ghosts) }
    if (p && !p.image) { notices.push(LR.no_image) }
    if (p?.rotated) { notices.push(LR.rotated) }

    const probeError = probe.error instanceof RasterPreviewError
        ? (probe.error.reason === "world_file_not_found" ? L.errors.reasons.world_file_not_found : LR.choose_entry)
        : probe.error ? `${L.errors.preview_failed} ${(probe.error as Error).message ?? ""}` : null
    const firstBand = p?.bands[0]

    return (
        <Group orientation="horizontal">
            <Panel id="settings" defaultSize="36%" minSize="320px" style={styles.panel}>
                <Box style={styles.settings} sx={{ bgcolor: "background.paper" }}>
                    <Box style={styles.settingsBody}>
                        <Section title={LR.sections.source}>
                            <Typography variant="body2">{Object.hasOwn(LR.formats, detection.format) ? LR.formats[detection.format as keyof typeof LR.formats] : PackText(L, reader?.label)}</Typography>
                            {detection.entries.length > 1 && (
                                <TextField select size="small" label={reader ? LR.fields.reader_class : LR.fields.entry} value={form.entry ?? ""} onChange={e => update({ entry: e.target.value || null, srid: "", sridConfirmed: false })}>
                                    {detection.entries.map(n => <MenuItem key={n} value={n}>{n}</MenuItem>)}
                                </TextField>
                            )}
                            {probe.isFetching && <LinearProgress />}
                            {probeError && <Alert severity="error" sx={{ py: 0 }}>{probeError}</Alert>}
                            {p && firstBand && (
                                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                                    {LR.info.replace("{w}", p.width.toLocaleString()).replace("{h}", p.height.toLocaleString())
                                        .replace("{n}", String(p.bands.length)).replace("{type}", firstBand.palette ? `${firstBand.type} · ${LR.palette}` : firstBand.type)}
                                </Typography>
                            )}
                        </Section>
                        <Section title={LR.sections.srid}>
                            {p?.hasCrs && fileSrid !== null && (
                                <Alert severity="success" sx={{ py: 0 }}>{LR.crs_file.replace("{label}", SridLabel(L, fileSrid))}</Alert>
                            )}
                            {p?.hasCrs && fileSrid === null && <Alert severity="info" sx={{ py: 0 }}>{LR.crs_not_epsg}</Alert>}
                            {p?.hasCrs && (
                                <Button size="small" sx={{ alignSelf: "flex-start" }} onClick={() => update({ override: !form.override })}>
                                    {form.override ? LR.use_file_crs : LR.override}
                                </Button>
                            )}
                            {useField && (
                                <SridField
                                    value={form.srid}
                                    onChange={v => update({ srid: v, sridConfirmed: true })}
                                    error={sridMissing}
                                    helperText={sridMissing ? LR.srid_required : undefined}
                                />
                            )}
                            {wantCandidates && (
                                <CandidateList
                                    geometry={asGeometry(form)}
                                    setGeometry={patch => update({ ...(patch.srid !== undefined ? { srid: patch.srid } : {}), sridConfirmed: patch.sridConfirmed ?? form.sridConfirmed })}
                                    candidates={candidates}
                                />
                            )}
                        </Section>
                        <Section title={LR.sections.convert}>
                            <FormControlLabel
                                control={<Switch size="small" checked={form.cog} onChange={e => update({ cog: e.target.checked })} />}
                                label={<Typography variant="body2">{LR.fields.cog}</Typography>}
                            />
                            {form.cog && (
                                <>
                                    <TextField
                                        size="small"
                                        label={LR.fields.name}
                                        value={form.name}
                                        onChange={e => update({ name: e.target.value })}
                                        error={!form.name.trim()}
                                        slotProps={{ htmlInput: { maxLength: RASTER_NAME_MAX } }}
                                    />
                                    <TextField select size="small" label={LR.fields.resampling} value={form.resampling} onChange={e => update({ resampling: e.target.value as ImportRasterResampling })}>
                                        {IMPORT_RASTER_RESAMPLINGS.map(r => (
                                            <MenuItem key={r} value={r}>{r === "auto" ? LR.resamplings.auto.replace("{r}", LR.resamplings[resolved]) : LR.resamplings[r]}</MenuItem>
                                        ))}
                                    </TextField>
                                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{LR.resampling_hint}</Typography>
                                </>
                            )}
                        </Section>
                        <Section title={LR.sections.table}>
                            <FormControlLabel
                                control={<Switch size="small" checked={t.enabled} onChange={e => setTable({ enabled: e.target.checked })} />}
                                label={<Typography variant="body2">{LR.fields.table}</Typography>}
                            />
                            {!form.cog && !t.enabled && <Alert severity="warning" sx={{ py: 0 }}>{LR.need_output}</Alert>}
                            {t.enabled && (
                                <>
                                    {targets && !targets.schemas.length && <Alert severity="error" sx={{ py: 0 }}>{L.no_target}</Alert>}
                                    <Stack direction="row" sx={{ gap: 1 }}>
                                        <TextField select size="small" label={LR.fields.schema} value={t.schema} onChange={e => setTable({ schema: e.target.value })} sx={{ flex: 1, minWidth: 0 }}>
                                            {(targets?.schemas ?? []).map(x => <MenuItem key={x} value={x}>{x}</MenuItem>)}
                                        </TextField>
                                        <TextField
                                            size="small"
                                            label={LR.fields.table_name}
                                            value={t.table}
                                            onChange={e => setTable({ table: e.target.value })}
                                            error={(!!existing && !replaceable) || !!planIssue("table.target.table")}
                                            helperText={existing && !replaceable ? LR.table_exists : planIssue("table.target.table")}
                                            sx={{ flex: 2, minWidth: 0 }}
                                            slotProps={{ htmlInput: { style: { fontFamily: "monospace" } } }}
                                        />
                                    </Stack>
                                    {replaceable && (
                                        <Box>
                                            <TextField select size="small" fullWidth label={LR.table_exists_kazamap} value={t.if_exists} onChange={e => setTable({ if_exists: e.target.value as RasterTableForm["if_exists"] })}>
                                                {(["error", "replace"] as const).map(v => <MenuItem key={v} value={v}>{L.sync.if_exists[v]}</MenuItem>)}
                                            </TextField>
                                            <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 0.5, whiteSpace: "pre-line" }}>
                                                {t.if_exists === "replace" ? L.sync.if_exists_hints.plain_replace : LR.exists_choose}
                                            </Typography>
                                        </Box>
                                    )}
                                    {(p?.bands.length ?? 0) > 1 && (
                                        <TextField select size="small" label={LR.fields.band} value={t.band} onChange={e => setTable({ band: Number(e.target.value) })}>
                                            {p!.bands.map((b, i) => <MenuItem key={i} value={i + 1}>{LR.band_label.replace("{n}", String(i + 1)).replace("{type}", b.palette ? `${b.type} · ${LR.palette}` : b.type)}</MenuItem>)}
                                        </TextField>
                                    )}
                                    <TextField select size="small" label={LR.fields.method} value={t.method} onChange={e => setTable({ method: e.target.value as ImportRasterTableMethod })}>
                                        {IMPORT_RASTER_TABLE_METHODS.map(m => (
                                            <MenuItem key={m} value={m} disabled={m === "polygonize" && !!band && !IsIntegerRasterType(band.type)}>
                                                {m === "auto" ? LR.methods.auto.replace("{m}", band ? LR.methods[ResolveRasterTableMethod("auto", band)] : "…") : LR.methods[m]}
                                            </MenuItem>
                                        ))}
                                    </TextField>
                                    <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{method === "polygonize" ? LR.polygonize_hint : LR.table_hint}</Typography>
                                    {polygonizeBad && <Alert severity="error" sx={{ py: 0 }}>{LR.polygonize_integer}</Alert>}
                                    <MeshLevelSelect value={t.level} onChange={level => setTable({ level })} />
                                    {meshCells !== null && (
                                        <Alert severity={method !== "polygonize" && meshCells > RASTER_TABLE_ROWS_WARN ? "warning" : "info"} sx={{ py: 0, whiteSpace: "pre-line" }}>
                                            {FormatText(method === "polygonize" ? LR.estimate_polygonize : meshCells > RASTER_TABLE_ROWS_WARN ? LR.estimate_large : LR.estimate, { n: meshCells })}
                                        </Alert>
                                    )}
                                    {method === "polygonize" && (
                                        <TextField
                                            size="small"
                                            type="number"
                                            label={LR.fields.max_vertices}
                                            value={String(t.max_vertices)}
                                            onChange={e => setTable({ max_vertices: Number(e.target.value) })}
                                            error={!!planIssue("table.max_vertices")}
                                            helperText={planIssue("table.max_vertices") ?? L.steps.detail.split_max_vertices_hint}
                                            slotProps={{ htmlInput: { min: IMPORT_SPLIT_VERTICES_MIN, max: IMPORT_SPLIT_VERTICES_MAX } }}
                                        />
                                    )}
                                    {(["code_column", "value_column", ...(method === "polygonize" ? ["part_column"] as const : [])] as const).map(key => (
                                        <TextField
                                            key={key}
                                            size="small"
                                            label={LR.fields[key]}
                                            value={t[key]}
                                            onChange={e => setTable({ [key]: e.target.value })}
                                            error={!!planIssue(`table.${key}`)}
                                            helperText={planIssue(`table.${key}`)}
                                            slotProps={{ htmlInput: { style: { fontFamily: "monospace" } } }}
                                        />
                                    ))}
                                </>
                            )}
                        </Section>
                    </Box>
                    <Box style={styles.footer} sx={{ borderTop: 1, borderColor: "divider" }}>
                        {submitError && (
                            <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>
                                {submitError.reason ? ImportErrorText(L, submitError.reason) : L.errors.submit_failed}
                                {submitError.message && <Typography variant="caption" component="div">{submitError.message}</Typography>}
                                {/* A reason that has a translation is shown with the same text as other import screens; one without is shown as the API's text (English) */}
                                {submitError.issues.slice(0, 6).map((i, k) => <Typography key={k} variant="caption" component="div">{i.reason && Object.hasOwn(L.issues, i.reason) ? ImportIssueText(L, i, []) : `${i.path.join(".")}: ${i.message}`}</Typography>)}
                                <ErrorReportNumber report={submitError.report} hint />
                            </Alert>
                        )}
                        {upload !== null && (
                            <Box>
                                <LinearProgress variant="determinate" value={upload * 100} />
                                <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.uploading.replace("{p}", String(Math.round(upload * 100)))}</Typography>
                            </Box>
                        )}
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{(form.cog ? LR.submit_hint : LR.submit_hint_table).replace("{size}", formatBytes(file.size))}</Typography>
                        <Button variant="contained" startIcon={<Icon.Import />} disabled={!canSubmit} onClick={submit}>{L.submit}</Button>
                    </Box>
                </Box>
            </Panel>
            <Box component={Separator} sx={separatorSx} />
            <Panel id="map" defaultSize="64%" minSize="20%" style={styles.panel}>
                <Box style={styles.map}>
                    {(probe.isFetching || lonlat.isFetching) && <LinearProgress style={styles.progress} />}
                    <MapView purpose="import" userLayers={userLayers} onMapChange={setMap} notices={notices.map((n, i) => <Alert key={i} severity="info" sx={{ py: 0 }}>{n}</Alert>)}>
                        <OverlayControl
                            items={overlayItems}
                            onChange={setOverlayItems}
                            overlays={overlay.resolved}
                            tables={overlay.tables}
                            savedLayers={overlay.savedLayers}
                            rasters={overlay.rasters}
                            onFit={f => FitMapTo(map, f, { padding: 40, maxZoom: 16 })}
                        />
                        {corners && (
                            <Tooltip title={L.map.fit} placement="left">
                                <IconButton
                                    size="small"
                                    onClick={fitToData}
                                    style={styles.fit}
                                    sx={{ bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                                    aria-label={L.map.fit}
                                >
                                    <Icon.ZoomTo fontSize="small" />
                                </IconButton>
                            </Tooltip>
                        )}
                    </MapView>
                </Box>
            </Panel>
        </Group>
    )
}

/** Imported raster (the success display of job.tsx). Shows the COG on the map and can be added to the list overlaid on the import and table view maps */
export const RasterResult = ({ rasterUid }: { rasterUid: string }) => {
    const L = useImportLocale()
    const LR = L.raster.result
    const { GetFirst } = UseApiManager()
    const raster = useQuery({
        queryKey: ["raster", rasterUid],
        queryFn: () => GetFirst<RasterRecord>(`rasters/${encodeURIComponent(rasterUid)}`).then(r => r ?? null),
    })
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const [items, setItems] = useOverlayState()
    const r = raster.data
    useEffect(() => {
        if (!map || !r) { return }
        FitMapTo(map, r.bounds, { padding: 24, maxZoom: 17, duration: 0 })
    }, [map, r])
    const layers = useMemo<UserLayer[]>(() => r ? [RasterUserLayer("imported_raster", r, 1)] : [], [r])
    const added = items.some(i => overlayKey(i) === overlayKey({ kind: "raster", uid: rasterUid }))
    const addOverlay = () => {
        if (added || items.length >= OVERLAY_MAX) { return }
        const used = new Set(items.map(i => i.color))
        const color = OVERLAY_COLORS.find(c => !used.has(c)) ?? OVERLAY_COLORS[0]
        setItems([...items, { kind: "raster", uid: rasterUid, geom_column: null, color, opacity: 0.8, visible: true }])
    }
    if (raster.isPending) { return <LinearProgress /> }
    if (!r) { return <Alert severity="warning" sx={{ py: 0 }}>{L.errors.unknown}</Alert> }
    return (
        <Stack spacing={1}>
            <Typography variant="body2">
                {LR.summary.replace("{w}", r.width.toLocaleString()).replace("{h}", r.height.toLocaleString())
                    .replace("{min}", String(r.min_zoom)).replace("{max}", String(r.max_zoom)).replace("{size}", formatBytes(r.file_size))}
            </Typography>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {[
                    r.source_srid ? LR.source_srid.replace("{label}", SridLabel(L, r.source_srid)) : null,
                    LR.resampling.replace("{r}", L.raster.resamplings[r.resampling]),
                ].filter(Boolean).join(" · ")}
            </Typography>
            <Box sx={{ height: 320, position: "relative", borderRadius: 1, overflow: "hidden", border: 1, borderColor: "divider" }}>
                <MapView purpose="import" userLayers={layers} onMapChange={setMap} />
            </Box>
            <Box>
                <Button variant="outlined" startIcon={<Icon.OverlayData />} disabled={added || items.length >= OVERLAY_MAX} onClick={addOverlay}>
                    {added ? LR.overlaid : LR.overlay}
                </Button>
            </Box>
        </Stack>
    )
}
