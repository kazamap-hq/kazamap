import { GRID_AUTO_HEIGHT_STYLE } from "@_components/grid_styles"
import { AppDataContext } from "@_src/data"
import { useImportLocale, useMainLocale, useRasterLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { KazamapGrid, type KazamapColumnDef } from "@kazamap/grid"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, MenuItem, Stack, TextField, Typography,
} from "@mui/material"
import _ from "ansuko"
import { LICENSE_ATTENTION_CLASSES } from "kazamap-shared/ingest/scenarios"
import type { LayerPmtilesJob, LayerPmtilesRequest } from "kazamap-shared/types/layers"
import { useContext, useMemo, useState } from "react"
import { CopyText } from "../../api_keys"
import { ApiCurlPanel, type SeedTarget, SeedTargetOf } from "../seed"
import { SEED_MAX_ZOOM, SeedJobStatus, type SeedStartResult, type SeedTargetKind } from "../seed/api"
import { TileShapeFields } from "../../raster/tiles"
import { DEFAULT_RASTER_SHAPE, ShapeBody, ShapeLabel, type TileShape, VECTOR_SHAPE, useRasterEnabled } from "../../raster/shape"
import { useTableSources } from "../../map/utils"
import { FormatDateTime } from "../../users/api"
import {
    PMTILES_VECTOR_SOURCE_KINDS, PmtilesCurl, PmtilesDownloadCurl, PmtilesDownloadUrl, useLayerPmtilesExports, usePmtilesDestinations, useStartPmtilesExport,
} from "./api"
import { Paren, RangeSeparator } from "@_locales/punct"

// "Export to PMTiles" in the layer menu (needs the export permission and a query layer; layer_panel.tsx).
//   Zoom and destination (default is served by the tile server = /pmtiles/... without authentication; download is fetched from the list; s3 and dir are registered by the administrator).
//   The extent is the whole data (tile-server computes it). tile-server rejects an uncached layer with 409 (export_not_applicable).
//   The api always goes to tile-server asynchronously, so it starts on the spot and the end is seen in the list (GET /layers/:uid/exports).
//   Also shows cURL (to start, and to download; the key is a reference to an environment variable) and the download URL.
//   Format: vector, PNG, WebP with resolution and color count (only when tile-server can render images). Images can be exported for direct layers (table layers) too,
//   so a layer that cannot export vector can choose only images. It is also opened from the map list menu (maps are image only)

/** Default zoom when opened (same as the default max_zoom of tile-server) */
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
    zoomField: {
        width: "6rem",
    },
    mono: {
        fontFamily: "monospace",
        fontSize: "0.75rem",
    },
} satisfies StyleSet

export const LayerPmtilesDialog = ({ target, onClose }: { target: SeedTarget, onClose: () => void }) => {
    const { layer_pmtiles: L } = useMainLocale()
    const R = useRasterLocale()
    const LI = useImportLocale()
    const { uid, name, kind } = SeedTargetOf(target)
    const isMap = kind === "maps"
    const layer = target.kind === "layers" ? target.layer : null
    const rasterEnabled = useRasterEnabled()
    // Only query layers can export vector (map and table layers are image only)
    const vector = !!layer && PMTILES_VECTOR_SOURCE_KINDS.includes(layer.source.kind)
    // Warning when exporting from data whose conditions must be read (non-commercial, inherited, etc.). Looked up from the table that was open when the layer was made. The attribution text is shown copyable (not put in tiles).
    // (It cannot be known when the SQL reads other tables.) It does not block (keeping the conditions is up to the user)
    // The attribution text also includes the one linked through the region master
    const tableEntry = useTableSources().get(layer?.table?.uid ?? "")
    const tableSource = tableEntry?.source ?? null
    const attribution = tableEntry?.attribution ?? null
    const [attributionCopied, setAttributionCopied] = useState(false)
    const licenseWarning = tableSource && LICENSE_ATTENTION_CLASSES.includes(tableSource.license_class)
        ? LI.table_source.export_warning
            .replace("{title}", () => tableSource.title)
            .replace("{class}", LI.reference.license_classes[tableSource.license_class])
            .replace("{warning}", (LI.reference.license_warnings as Partial<Record<string, string>>)[tableSource.license_class] ?? "")
        : null
    const { state: appState } = useContext(AppDataContext)
    const startExport = useStartPmtilesExport()
    const exports = useLayerPmtilesExports(uid, kind)
    const destinations = usePmtilesDestinations(uid, kind)

    const [minZoom, setMinZoom] = useState(String(DEFAULT_MIN_ZOOM))
    const [maxZoom, setMaxZoom] = useState(String(DEFAULT_MAX_ZOOM))
    // Destination name ("" is served by the tile server = not put in the body)
    const [destination, setDestination] = useState("")
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState<{ severity: "success" | "error", text: string } | null>(null)
    const [showCurl, setShowCurl] = useState(false)
    const [shape, setShape] = useState<TileShape>(vector ? VECTOR_SHAPE : DEFAULT_RASTER_SHAPE)

    const zMin = Number(minZoom)
    const zMax = Number(maxZoom)
    const zoomValid = minZoom !== "" && maxZoom !== "" && Number.isInteger(zMin) && Number.isInteger(zMax) && zMin >= 0 && zMin <= zMax && zMax <= SEED_MAX_ZOOM
    const body: LayerPmtilesRequest | null = zoomValid ? { min_zoom: zMin, max_zoom: zMax, ...(destination === "" ? {} : { destination }), ...ShapeBody(shape) } : null
    const destinationType = (destinations.data ?? []).find(d => d.name === destination)?.type
    const typeLabel = (type: string) => type in L.destination_types ? L.destination_types[type as keyof typeof L.destination_types] : type

    const errorText = (res: Extract<SeedStartResult, { ok: false }>) => {
        const text = res.reason in L.errors ? L.errors[res.reason as keyof typeof L.errors]
            : res.reason in R.errors ? R.errors[res.reason as keyof typeof R.errors] : L.errors.failed
        // The validation message (invalid_parameter) is tile-server's English text and says what is wrong
        return res.reason === "invalid_parameter" && res.message ? `${text}\n${res.message}` : text
    }

    const run = async () => {
        if (!body) { return }
        setBusy(true)
        setNotice(null)
        const res = await startExport(uid, body, kind)
        setBusy(false)
        if (res.ok) {
            setNotice({ severity: "success", text: L.started })
            void exports.refetch()
        } else {
            setNotice({ severity: "error", text: errorText(res) })
        }
    }

    return (
        <Dialog open onClose={onClose} maxWidth="md" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title}</DialogTitle>
            <DialogContent>
                <Stack spacing={2.5}>
                    <Typography variant="body2" sx={{ color: "text.secondary" }}>{(isMap ? R.map.pmtiles_intro : vector ? L.intro : R.pmtiles_intro_raster).replace("{name}", name)}</Typography>
                    {(!vector || rasterEnabled) && (
                        <TileShapeFields value={shape} onChange={s => { setShape(s); setNotice(null) }} vector={vector} />
                    )}
                    {licenseWarning && <Alert severity="warning" sx={{ py: 0, whiteSpace: "pre-line" }}>{licenseWarning}</Alert>}
                    {attribution && (
                        <Alert
                            severity="info"
                            sx={{ py: 0 }}
                            action={(
                                <Button color="inherit" size="small" startIcon={<Icon.Copy />} sx={{ whiteSpace: "nowrap" }} onClick={() => void CopyText(attribution).then(setAttributionCopied)}>
                                    {attributionCopied ? LI.table_source.copied : LI.table_source.copy}
                                </Button>
                            )}
                        >
                            {LI.table_source.export_attribution}
                            <Typography variant="body2" sx={{ wordBreak: "break-all", mt: 0.5 }}>{attribution}</Typography>
                        </Alert>
                    )}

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
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.limit_hint}</Typography>
                    </Box>

                    <Box style={styles.section}>
                        <Typography variant="subtitle2">{L.destination}</Typography>
                        {destinations.isError && <Alert severity="warning" sx={{ py: 0 }}>{L.destinations_failed}</Alert>}
                        <TextField
                            select
                            size="small"
                            value={destination}
                            onChange={e => { setDestination(e.target.value); setNotice(null) }}
                            sx={{ alignSelf: "flex-start", minWidth: "16rem" }}
                            // The default ("") item is also shown as the chosen value
                            slotProps={{ select: { displayEmpty: true } }}
                        >
                            <MenuItem value="">{L.destination_default}</MenuItem>
                            {(destinations.data ?? []).map(d => (
                                <MenuItem key={d.name} value={d.name}>{`${d.name}${Paren(typeLabel(d.type))}`}</MenuItem>
                            ))}
                        </TextField>
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                            {destination === "" ? L.destination_hint_default : destinationType === "download" ? L.destination_hint_download : L.destination_hint_external}
                        </Typography>
                    </Box>

                    {busy && <LinearProgress />}
                    {notice && <Alert severity={notice.severity} onClose={() => setNotice(null)} sx={{ whiteSpace: "pre-line" }}>{notice.text}</Alert>}

                    {showCurl && body && <PmtilesCurlPanel target={target} body={body} canIssue={appState.user?.apiKeyIssuable === true} />}

                    <PmtilesHistory uid={uid} kind={kind} exports={exports} />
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

/** cURL that starts an export (same component as seed; issues a key on the spot if there is none) */
const PmtilesCurlPanel = ({ target, body, canIssue }: { target: SeedTarget, body: LayerPmtilesRequest, canIssue: boolean }) => {
    const { layer_pmtiles: L } = useMainLocale()
    const { uid, name, kind } = SeedTargetOf(target)
    return <ApiCurlPanel name={name} curl={PmtilesCurl(uid, body, kind)} title={L.curl_title} canIssue={canIssue} />
}

/** Exports of this layer (map), newest first. Finished ones show the location (URL or place inside the destination), or the download button for download */
const PmtilesHistory = ({ uid, kind, exports }: { uid: string, kind: SeedTargetKind, exports: ReturnType<typeof useLayerPmtilesExports> }) => {
    const { layer_pmtiles: L } = useMainLocale()
    const R = useRasterLocale()
    const { state: appState } = useContext(AppDataContext)
    const [copied, setCopied] = useState<string | null>(null)
    const rows = useMemo(() => (exports.data ?? []).slice(0, HISTORY_ROWS), [exports.data])
    const me = appState.user

    const columns = useMemo<KazamapColumnDef<LayerPmtilesJob>[]>(() => {
        const copy = (key: string, text: string) => void CopyText(text).then(ok => setCopied(ok ? key : null))

        const statusCell = (s: LayerPmtilesJob) => {
            const status = SeedJobStatus(s)
            const color = status === "active" ? "success" : status === "error" ? "error" : status === "building" ? "info" : "default"
            const detail = status === "active"
                ? L.result.replace("{n}", Number(s.job?.tile_count ?? 0).toLocaleString())
                : status === "error" ? String(s.job?.error_message ?? "") : ""
            return (
                <Stack spacing={0.5}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                        <Chip size="small" color={color} variant={status === "building" ? "filled" : "outlined"} label={L.status[status]} />
                        {detail && <Typography variant="caption">{detail}</Typography>}
                    </Stack>
                    {status === "building" && <LinearProgress />}
                </Stack>
            )
        }

        const placeCell = (s: LayerPmtilesJob) => {
            const done = SeedJobStatus(s) === "active"
            const tileUrl = _.isString(s.job?.tile_url) ? s.job.tile_url : null
            // With no destination it is /pmtiles/... (served from the same origin as this screen); a destination with base_url registered is an absolute URL
            const url = tileUrl ? (tileUrl.startsWith("/") ? `${window.location.origin}${tileUrl}` : tileUrl) : null
            const location = _.isString(s.job?.location) ? s.job.location : null
            // Download destination (no location and no URL). Only the requester and admin can download (same as the api; this only decides whether to show the button, the api decides)
            const canDownload = done && !!s.request.destination && !location && !tileUrl
                && (me?.role === "admin" || (!!me?.uid && s.requested_by?.uid === me.uid))
            return (
                <Stack spacing={0.5} sx={{ alignItems: "flex-start" }}>
                    <Typography variant="body2">{s.request.destination ?? L.destination_default}</Typography>
                    {location && <Typography style={styles.mono}>{location}</Typography>}
                    {done && url && (
                        <Button size="small" startIcon={<Icon.Copy />} onClick={() => copy(s.job_uid, url)} sx={{ px: 0.5 }}>
                            {copied === s.job_uid ? L.copied : L.copy_url}
                        </Button>
                    )}
                    {canDownload && (
                        // Download, URL (browser session or API key) and cURL (the key is a reference to an environment variable)
                        <Stack direction="row" spacing={0.5}>
                            <Button size="small" startIcon={<Icon.Download />} component="a" href={PmtilesDownloadUrl(uid, s.job_uid, false, kind)} download sx={{ px: 0.5 }}>
                                {L.download}
                            </Button>
                            <Button size="small" startIcon={<Icon.Copy />} onClick={() => copy(`${s.job_uid}:url`, PmtilesDownloadUrl(uid, s.job_uid, true, kind))} sx={{ px: 0.5 }}>
                                {copied === `${s.job_uid}:url` ? L.copied : L.copy_url}
                            </Button>
                            <Button
                                size="small"
                                startIcon={<Icon.Copy />}
                                onClick={() => copy(`${s.job_uid}:curl`, PmtilesDownloadCurl(uid, s.job_uid, `${uid}-${s.job_uid}.pmtiles`, kind))}
                                sx={{ px: 0.5 }}
                            >
                                {copied === `${s.job_uid}:curl` ? L.copied : L.copy_curl}
                            </Button>
                        </Stack>
                    )}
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
            { id: "zoom", accessorFn: s => `${s.request.min_zoom ?? 0}–${s.request.max_zoom ?? DEFAULT_MAX_ZOOM}`, header: L.columns.zoom, size: 80 },
            { id: "format", accessorFn: s => ShapeLabel(s.request, R), header: R.history_format, size: 140 },
            {
                id: "destination", accessorFn: s => s.request.destination ?? L.destination_default, header: L.columns.destination, size: 320, wrap: true,
                cell: ({ row }) => placeCell(row.original),
            },
            { id: "status", accessorFn: s => SeedJobStatus(s), header: L.columns.status, size: 280, wrap: true, cell: ({ row }) => statusCell(row.original) },
        ]
    }, [L, R, copied, me, uid, kind])

    return (
        <Box style={styles.section}>
            <Typography variant="subtitle2">{kind === "maps" ? R.map.pmtiles_history : L.history}</Typography>
            {exports.isError && <Alert severity="error" sx={{ py: 0 }}>{L.history_failed}</Alert>}
            {exports.isPending && <LinearProgress />}
            {exports.isSuccess && _.isEmpty(rows) && <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.history_empty}</Typography>}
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
