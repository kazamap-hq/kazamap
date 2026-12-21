import { GRID_AUTO_HEIGHT_STYLE } from "@_components/grid_styles"
import UseApiManager from "@_manager/api"
import { AppDataContext } from "@_src/data"
import { useApiKeysLocale, useMainLocale, useRasterLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { KazamapGrid, type KazamapColumnDef } from "@kazamap/grid"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, MenuItem, Stack, TextField, ToggleButton,
    ToggleButtonGroup, Tooltip, Typography,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import { CountTiles } from "kazamap-shared/helpers/tile_grid"
import type { Layer, LayerExtent, LayerSeedJob, LayerSeedRequest } from "kazamap-shared/types/layers"
import type { CreateApiKeyResult } from "kazamap-shared/types/api_keys"
import { useContext, useMemo, useState } from "react"
import { IssuedApiKey, CopyText } from "../../api_keys"
import { API_KEY_ENV, useApiKeys, useCreateApiKey } from "../../api_keys/api"
import { FormatBytes } from "../../common/format_bytes"
import { FormatDateTime } from "../../users/api"
import {
    NormalizeSeedBbox, SEED_MAX_ZOOM, type SeedBbox, SeedCurl, SeedJobCounts, SeedJobStatus, type SeedStartResult, type SeedTargetKind, useLayerDestinations,
    useLayerSeeds, useStartSeed,
} from "./api"
import { TileShapeFields } from "../../raster/tiles"
import { DEFAULT_RASTER_SHAPE, ShapeBody, ShapeLabel, type TileShape, VECTOR_SHAPE, useRasterEnabled } from "../../raster/shape"
import { type LonLatBoxes, SplitBBox } from "kazamap-shared/helpers/lonlat_box"
import { Paren, RangeSeparator } from "@_locales/punct"

// "Tiles" -> "Generate tiles (seed)" in the layer menu.
//   Range: the current view extent, a rectangle drawn on the map (rectangle of @kazamap/draw; map_preview.tsx), or the whole layer
//   Estimate: number of grid tiles (same CountTiles as tile-server; for the whole layer, a rough value from GET /layers/:uid/extent). Limits on count and capacity are checked by tile-server when it starts
//   Run on the spot (async; progress is in the list of GET /layers/:uid/seeds) and cURL (Accept: text/plain, curl -N; the key is a reference to an environment variable)
//   Destination: the default is the tile server cache (LocalFS). Destinations registered by the administrator (GET /layers/:uid/destinations) can be chosen
//   Format: vector, PNG, WebP with resolution and color count (only when tile-server can render images). It is also opened from the map list menu (maps are image only;
//   "whole" is the union of the extents of the layers on the map = computed by tile-server, and no estimate is shown)

/** Target of seed and export (a layer or a map) */
export type SeedTarget = { kind: "layers", layer: Layer } | { kind: "maps", uid: string, name: string }

/** uid, name and api endpoint kind of the target */
export const SeedTargetOf = (target: SeedTarget): { uid: string, name: string, kind: SeedTargetKind } =>
    target.kind === "layers" ? { uid: target.layer.uid, name: target.layer.name, kind: "layers" } : { uid: target.uid, name: target.name, kind: "maps" }

type RangeKind = "view" | "rect" | "layer"
const RANGE_KINDS: RangeKind[] = ["view", "rect", "layer"]

/** Default zoom when opened */
const DEFAULT_MIN_ZOOM = 0
const DEFAULT_MAX_ZOOM = 14

/** Number of rows shown in the list (the api returns up to 50) */
const HISTORY_ROWS = 20

const styles = {
    section: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    bbox: {
        fontFamily: "monospace",
        fontSize: "0.75rem",
    },
    zoomField: {
        width: "6rem",
    },
    curl: {
        margin: 0,
        padding: "0.5rem",
        borderRadius: "4px",
        fontSize: "0.75rem",
        overflowX: "auto",
        whiteSpace: "pre",
    },
} satisfies StyleSet

/** One box (east +360 if it crosses the antimeridian), or an array of boxes requested via the API (request.bbox of the record) */
const formatBbox = (b: SeedBbox | LonLatBoxes) =>
    (typeof b[0] === "number" ? [b as SeedBbox] : b as LonLatBoxes).map(x => x.map(v => v.toFixed(4)).join(", ")).join(" / ")

export const LayerSeedDialog = ({ target, onClose, getBounds, pickRect }: {
    target: SeedTarget
    onClose: () => void
    /** Current extent of the right map ([west, south, east, north]; longitude stays wrapped). null if there is no map yet */
    getBounds: () => SeedBbox | null
    /** Have the right map draw a rectangle (null to stop) */
    pickRect: () => Promise<SeedBbox | null>
}) => {
    const { layer_seed: L } = useMainLocale()
    const R = useRasterLocale()
    const { GetFirst } = UseApiManager()
    const { state: appState } = useContext(AppDataContext)
    const startSeed = useStartSeed()
    const { uid, name, kind } = SeedTargetOf(target)
    const isMap = kind === "maps"
    const seeds = useLayerSeeds(uid, kind)
    const destinations = useLayerDestinations(uid, kind)
    const rasterEnabled = useRasterEnabled()

    const [range, setRange] = useState<RangeKind>("view")
    const [viewBbox, setViewBbox] = useState<SeedBbox | null>(getBounds)
    const [rectBbox, setRectBbox] = useState<SeedBbox | null>(null)
    const [picking, setPicking] = useState(false)
    const [minZoom, setMinZoom] = useState(String(DEFAULT_MIN_ZOOM))
    const [maxZoom, setMaxZoom] = useState(String(DEFAULT_MAX_ZOOM))
    // Number of parallel bakes (omitted if empty = tile-server's TILE_SEED_CONCURRENCY). The maximum (TILE_SEED_MAX_THREADS) exists only in tile-server, so beyond it the 422 detail is shown
    const [threads, setThreads] = useState("")
    // Destination name ("" is the tile server cache = not put in the body)
    const [destination, setDestination] = useState("")
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState<{ severity: "success" | "error", text: string } | null>(null)
    const [showCurl, setShowCurl] = useState(false)
    // Format (maps are image only; layers default to vector)
    const [shape, setShape] = useState<TileShape>(isMap ? DEFAULT_RASTER_SHAPE : VECTOR_SHAPE)

    // Rough estimate for the whole layer (with the owner's permission; for tables from statistics; same endpoint as "Open" of a map)
    const extent = useQuery({
        queryKey: ["layers", uid, "extent"],
        queryFn: () => GetFirst<LayerExtent>(`layers/${encodeURIComponent(uid)}/extent`).then(r => r?.extent ?? null),
        // The whole map (union of the extents of the layers on it) is computed only by tile-server (no estimate is shown)
        enabled: range === "layer" && !isMap,
    })

    const picked = range === "view" ? viewBbox : range === "rect" ? rectBbox : null
    // A range that crosses the antimeridian is sent as one box with east +360 (tile-server splits it into two)
    const bbox = picked ? NormalizeSeedBbox(picked) : null
    const zMin = Number(minZoom)
    const zMax = Number(maxZoom)
    const zoomValid = minZoom !== "" && maxZoom !== "" && Number.isInteger(zMin) && Number.isInteger(zMax) && zMin >= 0 && zMin <= zMax && zMax <= SEED_MAX_ZOOM
    // Whole layer omits bbox (tile-server computes the data extent)
    const nThreads = Number(threads)
    const threadsValid = threads === "" || (Number.isInteger(nThreads) && nThreads >= 1)
    const ready = zoomValid && threadsValid && (range === "layer" || !!bbox)
    const body: LayerSeedRequest | null = ready
        ? {
            min_zoom: zMin, max_zoom: zMax, ...(range === "layer" ? {} : { bbox: bbox! }), ...(threads === "" ? {} : { threads: nThreads }),
            ...(destination === "" ? {} : { destination }), ...ShapeBody(shape),
        }
        : null

    // Estimate per box (same CountTiles as tile-server; a range that crosses the antimeridian has two boxes: the east end and the west end)
    const estimateBoxes = range === "layer" ? (isMap ? null : extent.data ?? null) : bbox ? SplitBBox(bbox) : null
    const estimate = useMemo(() => {
        if (!zoomValid || !estimateBoxes) { return null }
        return { total: CountTiles(estimateBoxes, zMin, zMax), byZoom: _.range(zMin, zMax + 1).map(z => ({ z, n: CountTiles(estimateBoxes, z, z) })) }
    }, [zoomValid, estimateBoxes, zMin, zMax])

    const pick = async () => {
        setPicking(true)
        try {
            const b = await pickRect()
            if (b) { setRectBbox(b) }
        } finally {
            setPicking(false)
        }
    }

    const errorText = (res: Extract<SeedStartResult, { ok: false }>) => {
        const d = res.detail ?? {}
        const n = (key: string) => Number(d[key] ?? 0)
        switch (res.reason) {
            case "invalid_parameter":
                if (d.max_threads !== undefined) { return L.errors.too_many_threads.replace("{max}", String(n("max_threads"))) }
                break
            case "seed_too_large":
                return L.errors.seed_too_large.replace("{total}", n("total_estimate").toLocaleString()).replace("{limit}", n("limit").toLocaleString())
            case "seed_exceeds_cache":
                return L.errors.seed_exceeds_cache.replace("{bytes}", FormatBytes(n("estimated_bytes"))).replace("{cache}", FormatBytes(n("cache_bytes")))
        }
        const text = res.reason in L.errors ? L.errors[res.reason as keyof typeof L.errors]
            : res.reason in R.errors ? R.errors[res.reason as keyof typeof R.errors] : L.errors.failed
        // The validation message (invalid_parameter) is tile-server's English text and says what is wrong
        return res.reason === "invalid_parameter" && res.message ? `${text}\n${res.message}` : text
    }

    const run = async () => {
        if (!body) { return }
        setBusy(true)
        setNotice(null)
        const res = await startSeed(uid, body, kind)
        setBusy(false)
        if (res.ok) {
            setNotice({ severity: "success", text: L.started })
            void seeds.refetch()
        } else {
            setNotice({ severity: "error", text: errorText(res) })
        }
    }

    return (
        // Closed while drawing a rectangle (the contents are kept; reopened when drawing ends)
        <Dialog open={!picking} onClose={onClose} maxWidth="md" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title}</DialogTitle>
            <DialogContent>
                <Stack spacing={2.5}>
                    <Typography variant="body2" sx={{ color: "text.secondary" }}>{(isMap ? R.map.seed_intro : L.intro).replace("{name}", name)}</Typography>

                    {(isMap || rasterEnabled) && <TileShapeFields value={shape} onChange={s => { setShape(s); setNotice(null) }} vector={!isMap} />}

                    <Box style={styles.section}>
                        <Typography variant="subtitle2">{L.range}</Typography>
                        <ToggleButtonGroup
                            size="small"
                            exclusive
                            value={range}
                            onChange={(_e, v: RangeKind | null) => { if (v && RANGE_KINDS.includes(v)) { setRange(v); setNotice(null) } }}
                            sx={{ "& .MuiToggleButton-root": { py: 0.5, px: 1.5, textTransform: "none" } }}
                        >
                            {RANGE_KINDS.map(k => <ToggleButton key={k} value={k}>{isMap && k === "layer" ? R.map.whole : L.ranges[k]}</ToggleButton>)}
                        </ToggleButtonGroup>
                        {range === "view" && (
                            <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                                {viewBbox
                                    ? <Typography style={styles.bbox}>{formatBbox(viewBbox)}</Typography>
                                    : <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.view_unavailable}</Typography>}
                                <Button size="small" startIcon={<Icon.Reload />} onClick={() => setViewBbox(getBounds())} sx={{ flexShrink: 0 }}>{L.view_again}</Button>
                            </Stack>
                        )}
                        {range === "rect" && (
                            <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                                {rectBbox && <Typography style={styles.bbox}>{formatBbox(rectBbox)}</Typography>}
                                <Button size="small" variant={rectBbox ? "text" : "outlined"} startIcon={<Icon.DrawRectangle />} onClick={() => void pick()}>
                                    {rectBbox ? L.draw_again : L.draw}
                                </Button>
                            </Stack>
                        )}
                        {range === "rect" && !rectBbox && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.draw_hint}</Typography>}
                        {range === "layer" && <Typography variant="caption" sx={{ color: "text.secondary" }}>{isMap ? R.map.whole_hint : L.layer_hint}</Typography>}
                    </Box>

                    <Box style={styles.section}>
                        <Typography variant="subtitle2">{L.zoom}</Typography>
                        <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                            <TextField
                                size="small"
                                type="number"
                                label={L.min_zoom}
                                value={minZoom}
                                onChange={e => { setMinZoom(e.target.value); setNotice(null) }}
                                style={styles.zoomField}
                                slotProps={{ htmlInput: { min: 0, max: SEED_MAX_ZOOM, step: 1 } }}
                            />
                            <Typography>{RangeSeparator()}</Typography>
                            <TextField
                                size="small"
                                type="number"
                                label={L.max_zoom}
                                value={maxZoom}
                                onChange={e => { setMaxZoom(e.target.value); setNotice(null) }}
                                style={styles.zoomField}
                                slotProps={{ htmlInput: { min: 0, max: SEED_MAX_ZOOM, step: 1 } }}
                            />
                        </Stack>
                        {!zoomValid && <Typography variant="caption" color="error">{L.zoom_invalid.replace("{max}", String(SEED_MAX_ZOOM))}</Typography>}
                    </Box>

                    {/* If no destination is usable (none registered, or none matches access), only the cache remains, so it is not shown */}
                    {(!_.isEmpty(destinations.data) || destinations.isError) && (
                        <Box style={styles.section}>
                            <Typography variant="subtitle2">{L.destination}</Typography>
                            {destinations.isError
                                ? <Alert severity="warning" sx={{ py: 0 }}>{L.destinations_failed}</Alert>
                                : (
                                    <TextField
                                        select
                                        size="small"
                                        value={destination}
                                        onChange={e => { setDestination(e.target.value); setNotice(null) }}
                                        sx={{ alignSelf: "flex-start", minWidth: "16rem" }}
                                        // The default ("") item is also shown as the chosen value
                                        slotProps={{ select: { displayEmpty: true } }}
                                    >
                                        <MenuItem value="">{L.destination_cache}</MenuItem>
                                        {(destinations.data ?? []).map(d => (
                                            <MenuItem key={d.name} value={d.name}>
                                                {`${d.name}${Paren(d.type in L.destination_types ? L.destination_types[d.type as keyof typeof L.destination_types] : d.type)}`}
                                            </MenuItem>
                                        ))}
                                    </TextField>
                                )}
                            <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>
                                {destination === "" ? L.destination_hint_cache : L.destination_hint_external}
                            </Typography>
                        </Box>
                    )}

                    <Box style={styles.section}>
                        <Typography variant="subtitle2">{L.threads}</Typography>
                        <TextField
                            size="small"
                            type="number"
                            label={L.threads_label}
                            placeholder={L.threads_default}
                            value={threads}
                            onChange={e => { setThreads(e.target.value); setNotice(null) }}
                            style={styles.zoomField}
                            error={!threadsValid}
                            slotProps={{ htmlInput: { min: 1, step: 1 }, inputLabel: { shrink: true } }}
                        />
                        <Typography variant="caption" sx={{ color: threadsValid ? "text.secondary" : "error.main", whiteSpace: "pre-line" }}>{threadsValid ? L.threads_hint : L.threads_invalid}</Typography>
                    </Box>

                    <Box style={styles.section}>
                        {estimate
                            ? (
                                <Tooltip title={<Box component="span" sx={{ whiteSpace: "pre-line" }}>{estimate.byZoom.map(e => L.estimate_by_zoom.replace("{z}", String(e.z)).replace("{n}", e.n.toLocaleString())).join("\n")}</Box>}>
                                    <Typography variant="body2" sx={{ alignSelf: "flex-start" }}>{L.estimate.replace("{n}", estimate.total.toLocaleString())}</Typography>
                                </Tooltip>
                            )
                            : zoomValid && range === "layer" && !isMap && (
                                <Typography variant="body2" sx={{ color: "text.secondary" }}>{extent.isFetching ? L.estimate_loading : L.estimate_unknown}</Typography>
                            )}
                        <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{destination === "" ? L.estimate_cache : L.estimate_external}</Typography>
                    </Box>

                    {busy && <LinearProgress />}
                    {notice && <Alert severity={notice.severity} onClose={() => setNotice(null)} sx={{ whiteSpace: "pre-line" }}>{notice.text}</Alert>}

                    {showCurl && body && (
                        <SeedCurlPanel target={target} body={body} canIssue={appState.user?.apiKeyIssuable === true} />
                    )}

                    <SeedHistory seeds={seeds} isMap={isMap} />
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{L.close}</Button>
                <Button onClick={() => setShowCurl(v => !v)} disabled={!body} variant={showCurl ? "outlined" : "text"}>{L.curl}</Button>
                <Button variant="contained" onClick={() => void run()} disabled={!body || busy}>{L.run}</Button>
            </DialogActions>
        </Dialog>
    )
}

/** cURL of the seed (the text is built from props; passing the body to a function inside render would stop React Compiler from optimizing the estimate's useMemo) */
const SeedCurlPanel = ({ target, body, canIssue }: { target: SeedTarget, body: LayerSeedRequest, canIssue: boolean }) => {
    const { layer_seed: L } = useMainLocale()
    const { uid, name, kind } = SeedTargetOf(target)
    return <ApiCurlPanel name={name} curl={SeedCurl(uid, body, kind)} title={L.curl_title} canIssue={canIssue} />
}

/**
 * cURL, issuing a key on the spot if there is none (reuses IssuedApiKey; the raw key is shown only once, when issued).
 * Shared by seed and PMTiles export (layer_pmtiles/). The key in cURL is a reference to an environment variable, so no secret is embedded
 */
export const ApiCurlPanel = ({ name, curl, title, canIssue }: { name: string, curl: string, title: string, canIssue: boolean }) => {
    const { layer_seed: L } = useMainLocale()
    const LK = useApiKeysLocale()
    const keys = useApiKeys(canIssue)
    const createKey = useCreateApiKey()
    const [issued, setIssued] = useState<CreateApiKeyResult | null>(null)
    const [issueError, setIssueError] = useState<string | null>(null)
    const [copied, setCopied] = useState(false)

    const issue = async () => {
        setIssueError(null)
        const res = await createKey({ label: L.curl_key_label.replace("{name}", name) })
        if (res.ok) {
            setIssued(res.data)
            void keys.refetch()
        } else {
            setIssueError(res.reason)
        }
    }

    return (
        <Box style={styles.section}>
            <Typography variant="subtitle2">{title}</Typography>
            <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                <Box component="pre" style={styles.curl} sx={{ bgcolor: "action.hover", flex: 1, minWidth: 0 }}>{curl}</Box>
                <Button size="small" startIcon={<Icon.Copy />} onClick={() => void CopyText(curl).then(setCopied)} sx={{ flexShrink: 0 }}>
                    {copied ? L.copied : L.copy}
                </Button>
            </Stack>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.curl_key_env.replace("{env}", API_KEY_ENV)}</Typography>
            {!canIssue && <Alert severity="info" sx={{ py: 0 }}>{L.curl_no_issuable}</Alert>}
            {canIssue && keys.isSuccess && _.isEmpty(keys.data) && !issued && (
                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                    <Typography variant="body2" sx={{ flex: 1 }}>{L.curl_no_key}</Typography>
                    <Button size="small" variant="outlined" onClick={() => void issue()}>{L.curl_issue}</Button>
                </Stack>
            )}
            {issueError && <Alert severity="error" sx={{ py: 0 }}>{LK.errors[issueError as keyof typeof LK.errors] ?? LK.errors.system_error}</Alert>}
            {issued && <IssuedApiKey issued={issued} />}
        </Box>
    )
}

/** Seeds of this layer (map), newest first. Running ones show the phase and counts; finished ones show baked, already existing and skipped counts; failures show tile-server's text */
const SeedHistory = ({ seeds, isMap }: { seeds: ReturnType<typeof useLayerSeeds>, isMap: boolean }) => {
    const { layer_seed: L } = useMainLocale()
    const R = useRasterLocale()
    const rows = useMemo(() => (seeds.data ?? []).slice(0, HISTORY_ROWS), [seeds.data])

    const columns = useMemo<KazamapColumnDef<LayerSeedJob>[]>(() => {
        const statusCell = (s: LayerSeedJob) => {
            const status = SeedJobStatus(s)
            const c = SeedJobCounts(s)
            const color = status === "active" ? "success" : status === "error" ? "error" : status === "building" ? "info" : "default"
            const phase = String(s.job?.phase ?? "")
            const detail = status === "building"
                ? [
                    phase in L.phases ? L.phases[phase as keyof typeof L.phases] : null,
                    c.total ? L.progress.replace("{done}", c.done.toLocaleString()).replace("{total}", c.total.toLocaleString())
                        .replace("{pct}", String(Math.min(100, Math.floor(c.done / c.total * 100)))) : null,
                ].filter(Boolean).join(" ")
                : status === "active"
                    ? L.result.replace("{rendered}", c.rendered.toLocaleString()).replace("{cached}", c.cached.toLocaleString()).replace("{skipped}", c.skipped.toLocaleString())
                    : status === "error" ? String(s.job?.error_message ?? "") : ""
            return (
                <Stack spacing={0.5}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                        <Chip size="small" color={color} variant={status === "building" ? "filled" : "outlined"} label={L.status[status]} />
                        {detail && <Typography variant="caption">{detail}</Typography>}
                    </Stack>
                    {status === "building" && c.total ? <LinearProgress variant="determinate" value={Math.min(100, c.done / c.total * 100)} /> : null}
                </Stack>
            )
        }
        return [
            { id: "created_at", accessorFn: s => s.created_at, header: L.columns.created_at, size: 130, cell: ({ row }) => FormatDateTime(row.original.created_at) },
            {
                id: "requested_by", accessorFn: s => s.requested_by?.display_name ?? L.unknown_user, header: L.columns.requested_by, size: 170,
                cell: ({ row, getValue }) => (
                    <>
                        {getValue()}
                        {row.original.via_api_key && <Chip size="small" variant="outlined" label={L.via_api_key} sx={{ ml: 1 }} />}
                    </>
                ),
            },
            { id: "zoom", accessorFn: s => `${s.request.min_zoom ?? 0}–${s.request.max_zoom}`, header: L.columns.zoom, size: 80 },
            { id: "format", accessorFn: s => ShapeLabel(s.request, R), header: R.history_format, size: 140 },
            {
                id: "range", accessorFn: s => s.request.bbox ? formatBbox(s.request.bbox) : isMap ? R.map.whole : L.whole_layer, header: L.columns.range, size: 240,
                cell: ({ row, getValue }) => row.original.request.bbox ? <Typography component="span" style={styles.bbox}>{getValue()}</Typography> : getValue(),
            },
            // Requested number of parallel jobs (job row; omitted means the default)
            { id: "threads", accessorFn: s => String(s.job?.threads ?? s.request.threads ?? L.threads_default), header: L.columns.threads, size: 80 },
            // Destination name and the location inside it (location of the job row; set once baking starts)
            {
                id: "destination", accessorFn: s => s.request.destination ?? L.destination_cache, header: L.columns.destination, size: 180,
                secondary: s => s.request.destination && !_.isNil(s.job?.location) ? <span style={styles.bbox}>{String(s.job.location)}</span> : null,
            },
            { id: "status", accessorFn: s => SeedJobStatus(s), header: L.columns.status, size: 320, wrap: true, cell: ({ row }) => statusCell(row.original) },
        ]
    }, [L, R, isMap])

    return (
        <Box style={styles.section}>
            <Typography variant="subtitle2">{isMap ? R.map.seed_history : L.history}</Typography>
            {seeds.isError && <Alert severity="error" sx={{ py: 0 }}>{L.history_failed}</Alert>}
            {seeds.isPending && <LinearProgress />}
            {seeds.isSuccess && _.isEmpty(rows) && <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.history_empty}</Typography>}
            {!_.isEmpty(rows) && (
                // When narrow, scroll sideways inside the grid (do not widen the dialog)
                <KazamapGrid
                    mode="entity"
                    data={rows}
                    columns={columns}
                    getRowId={s => s.job_uid}
                    toolbar={false}
                    enableFloatingFilter={false}
                    enableColumnsToolPanel={false}
                    virtualized={false}
                    style={GRID_AUTO_HEIGHT_STYLE}
                    aria-label={L.history}
                />
            )}
        </Box>
    )
}
