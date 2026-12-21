import { useMainLocale, useRasterLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Button,
    Checkbox,
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
    FormControlLabel,
    MenuItem,
    Radio,
    RadioGroup,
    Stack,
    TextField,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import { LAYER_AUTO_PMTILES_MAX_ZOOM, type Layer, type LayerAutoPmtilesRun, type LayerAutoPmtilesSetting } from "kazamap-shared/types/layers"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { CopyText } from "../api_keys"
import { usePmtilesDestinations } from "./pmtiles/api"
import { TileShapeFields } from "../raster/tiles"
import { DEFAULT_RASTER_SHAPE, RasterShapeOf, TileShapeOf, type TileShape, useRasterEnabled } from "../raster/shape"
import { FormatDateTime } from "../users/api"
import { Paren } from "@_locales/punct"

// "Automatic PMTiles export" in the layer menu (query layers only): every time the cache generation changes, tile-server writes z0 to the chosen zoom
// to PMTiles and points the fixed name (latest.pmtiles) at the latest (the previous generation is deleted).
// Setting or changing it needs the export permission (export.access and the destination's access); stopping needs update permission on the layer (owner or admin).
// Saving is only auto_pmtiles of PUT /layers/:uid (tile-server does not rebuild, and when the setting changes it queues an export of the current generation at once). The state comes from the tile-server's layer row.
// Raster (image) PMTiles can also be exported only when tile-server can render images (a saved setting is kept even if it cannot render)

type Choice = "off" | "on"
const CHOICES: Choice[] = ["off", "on"]

/** Destination kinds that cannot be used for automatic export (download is for the requester to download; nobody would in automatic mode. The API rejects it too) */
const EXCLUDED_DESTINATION_TYPES = ["download"]

/** Interval for refetching the layer list while an export is running (same as the list in layer_pmtiles) */
const POLL_MS = 2000

/** Default zoom when opened (same as the manual export) */
const DEFAULT_MAX_ZOOM = 14

const styles = {
    mono: {
        fontFamily: "monospace",
        fontSize: "0.75rem",
        wordBreak: "break-all",
    },
} satisfies StyleSet

/** Value from the input (undefined unless zoom is an integer from 0 to 24). raster is the image shape (null means MVT only) */
const valueOf = (choice: Choice, zoom: string, destination: string, raster: TileShape | null): LayerAutoPmtilesSetting | null | undefined => {
    if (choice === "off") { return null }
    const n = Number(zoom)
    if (zoom.trim() === "" || !Number.isInteger(n) || n < 0 || n > LAYER_AUTO_PMTILES_MAX_ZOOM) { return undefined }
    const shape = raster ? RasterShapeOf(raster) : null
    return { max_zoom: n, destination: destination === "" ? null : destination, ...(shape ? { raster: shape } : {}) }
}

/** Heading of the state (reuses the state wording of layer_pmtiles) */
const RUN_STATUSES = ["building", "active", "error"] as const
type RunStatus = typeof RUN_STATUSES[number] | "unknown"
const runStatus = (run: LayerAutoPmtilesRun): RunStatus => RUN_STATUSES.find(s => s === run.status) ?? "unknown"

/** The default location is /pmtiles/... (served from the same origin as this screen); a destination with base_url registered is an absolute URL (same as layer_pmtiles) */
const absoluteUrl = (tileUrl: string | null): string | null =>
    tileUrl ? (tileUrl.startsWith("/") ? `${window.location.origin}${tileUrl}` : tileUrl) : null

export const LayerAutoPmtilesDialog = ({ layer, busy, canExport, onClose, onSave }: {
    layer: Layer
    busy: boolean
    /** Export permission (canExport from /auth/me). Without it the user can only stop */
    canExport: boolean
    onClose: () => void
    /** PUT (true on success; the caller shows the failure notice) */
    onSave: (value: LayerAutoPmtilesSetting | null) => Promise<boolean>
}) => {
    const { layer_panel: { auto_pmtiles: L, cancel, save }, layer_pmtiles: LPm } = useMainLocale()
    const R = useRasterLocale()
    const rasterEnabled = useRasterEnabled()
    const current = layer.auto_pmtiles?.setting ?? null
    const server = layer.auto_pmtiles?.server ?? null
    const destinations = usePmtilesDestinations(canExport ? layer.uid : null)
    const [choice, setChoice] = useState<Choice>(current ? "on" : "off")
    const [zoom, setZoom] = useState(String(current?.max_zoom ?? DEFAULT_MAX_ZOOM))
    // Destination name ("" is the default = served by the tile server)
    const [destination, setDestination] = useState(current?.destination ?? "")
    const [copied, setCopied] = useState<string | null>(null)
    // Whether to also export raster PMTiles, and its shape
    const [rasterOn, setRasterOn] = useState(!!current?.raster)
    const [rasterShape, setRasterShape] = useState<TileShape>(current?.raster ? TileShapeOf(current.raster) : DEFAULT_RASTER_SHAPE)
    const value = valueOf(choice, zoom, destination, rasterOn ? rasterShape : null)
    const last = server?.last ?? null
    const latest = server?.latest ?? null
    const latestUrl = absoluteUrl(latest?.tile_url ?? null)
    const rasterLatest = server?.raster_latest ?? null
    const rasterLatestUrl = absoluteUrl(rasterLatest?.tile_url ?? null)
    const queryClient = useQueryClient()
    const running = last?.status === "building" || server?.raster_last?.status === "building"

    // While running, refetch the list (['layers']). The caller passes the new row from the list as layer
    useEffect(() => {
        if (!running) { return }
        const timer = setInterval(() => void queryClient.invalidateQueries({ queryKey: ["layers"] }), POLL_MS)
        return () => clearInterval(timer)
    }, [running, queryClient])

    const usable = (destinations.data ?? []).filter(d => !EXCLUDED_DESTINATION_TYPES.includes(d.type))
    // Also show a saved destination that is not in the list (removed from registration or its permission was revoked) as the current value
    const options = current?.destination && !usable.some(d => d.name === current.destination)
        ? [...usable, { name: current.destination, type: "" }]
        : usable
    const typeLabel = (type: string) => type in LPm.destination_types ? `${Paren(LPm.destination_types[type as keyof typeof LPm.destination_types])}` : ""

    const copy = async (key: string, text: string) => {
        if (await CopyText(text)) {
            setCopied(key)
            setTimeout(() => setCopied(null), 1500)
        }
    }

    const submit = async () => {
        if (value === undefined) { return }
        if (await onSave(value)) { onClose() }
    }

    const runLine = (run: LayerAutoPmtilesRun) => L.run_row
        .replace("{status}", LPm.status[runStatus(run)])
        .replace("{zoom}", String(run.max_zoom))
        .replace("{generation}", String(run.generation))
        .replace("{time}", FormatDateTime(run.built_at ?? run.created_at))

    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5}>
                    <DialogContentText variant="body2">{L.intro}</DialogContentText>
                    {!server && <Alert severity="warning" sx={{ py: 0 }}>{L.unknown}</Alert>}
                    {server?.strategy === "direct" && <Alert severity="warning" sx={{ py: 0 }}>{L.direct}</Alert>}
                    {server && server.strategy === null && <Alert severity="info" sx={{ py: 0 }}>{L.building}</Alert>}
                    {!canExport && <Alert severity="info" sx={{ py: 0 }}>{L.no_permission}</Alert>}
                    <RadioGroup value={choice} onChange={e => setChoice(CHOICES.find(c => c === e.target.value) ?? "off")}>
                        {CHOICES.map(c => (
                            <FormControlLabel
                                key={c}
                                value={c}
                                disabled={busy || (c === "on" && !canExport)}
                                control={<Radio size="small" />}
                                label={<Typography variant="body2">{L.choices[c]}</Typography>}
                            />
                        ))}
                    </RadioGroup>
                    {choice === "on" && (
                        <Stack spacing={1.5} sx={{ ml: 4 }}>
                            <TextField
                                size="small"
                                type="number"
                                label={L.zoom_label}
                                value={zoom}
                                disabled={busy || !canExport}
                                onChange={e => setZoom(e.target.value)}
                                error={value === undefined}
                                helperText={value === undefined ? L.zoom_invalid.replace("{max}", String(LAYER_AUTO_PMTILES_MAX_ZOOM)) : " "}
                                slotProps={{ htmlInput: { min: 0, max: LAYER_AUTO_PMTILES_MAX_ZOOM, step: 1 } }}
                                sx={{ width: 160 }}
                            />
                            {destinations.isError && <Alert severity="warning" sx={{ py: 0 }}>{LPm.destinations_failed}</Alert>}
                            <TextField
                                select
                                size="small"
                                label={LPm.destination}
                                value={destination}
                                disabled={busy || !canExport}
                                onChange={e => setDestination(e.target.value)}
                                // The default ("") item is also shown as the chosen value
                                slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
                            >
                                <MenuItem value="">{LPm.destination_default}</MenuItem>
                                {options.map(d => <MenuItem key={d.name} value={d.name}>{`${d.name}${typeLabel(d.type)}`}</MenuItem>)}
                            </TextField>
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>
                                {destination === "" ? L.destination_hint_default : L.destination_hint_external}
                            </Typography>
                            {(rasterEnabled || rasterOn) && (
                                <>
                                    <FormControlLabel
                                        disabled={busy || !canExport}
                                        control={<Checkbox size="small" checked={rasterOn} onChange={e => setRasterOn(e.target.checked)} />}
                                        label={<Typography variant="body2">{R.auto_pmtiles_raster}</Typography>}
                                    />
                                    {rasterOn && (
                                        <>
                                            <TileShapeFields value={rasterShape} onChange={setRasterShape} vector={false} disabled={busy || !canExport} hint={false} />
                                            <Typography variant="caption" sx={{ color: "text.secondary" }}>{R.auto_pmtiles_raster_hint}</Typography>
                                        </>
                                    )}
                                </>
                            )}
                        </Stack>
                    )}
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.limit_hint}</Typography>
                    {server && (
                        <Stack spacing={0.5}>
                            <Typography variant="body2" sx={{ fontWeight: 600 }}>{L.latest}</Typography>
                            {latest
                                ? (
                                    <>
                                        <Typography variant="body2">{runLine(latest)}</Typography>
                                        {latest.location && <Typography style={styles.mono}>{latest.location}</Typography>}
                                        {latestUrl && (
                                            <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                                                <Typography style={styles.mono}>{latestUrl}</Typography>
                                                <Button size="small" startIcon={<Icon.Copy />} onClick={() => void copy("vector", latestUrl)} sx={{ px: 0.5, flexShrink: 0 }}>
                                                    {copied === "vector" ? LPm.copied : LPm.copy_url}
                                                </Button>
                                            </Stack>
                                        )}
                                    </>
                                )
                                : <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.none}</Typography>}
                            {rasterLatest && (
                                <>
                                    <Typography variant="body2" sx={{ fontWeight: 600, pt: 0.5 }}>{R.raster_latest}</Typography>
                                    <Typography variant="body2">{runLine(rasterLatest)}</Typography>
                                    {rasterLatest.location && <Typography style={styles.mono}>{rasterLatest.location}</Typography>}
                                    {rasterLatestUrl && (
                                        <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                                            <Typography style={styles.mono}>{rasterLatestUrl}</Typography>
                                            <Button size="small" startIcon={<Icon.Copy />} onClick={() => void copy("raster", rasterLatestUrl)} sx={{ px: 0.5, flexShrink: 0 }}>
                                                {copied === "raster" ? LPm.copied : LPm.copy_url}
                                            </Button>
                                        </Stack>
                                    )}
                                </>
                            )}
                            {/* Shown only when the last one queued differs from the finished one (running or failed) */}
                            {last && last.job_uid !== latest?.job_uid && (
                                <>
                                    <Typography variant="body2" sx={{ fontWeight: 600, pt: 0.5 }}>{L.last}</Typography>
                                    <Typography variant="body2">{runLine(last)}</Typography>
                                    {last.error_message && (
                                        <Typography variant="caption" sx={{ color: "error.main", wordBreak: "break-word" }}>{last.error_message}</Typography>
                                    )}
                                </>
                            )}
                        </Stack>
                    )}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{cancel}</Button>
                <Button variant="contained" onClick={() => void submit()} disabled={busy || value === undefined || _.isEqual(value, current)}>{save}</Button>
            </DialogActions>
        </Dialog>
    )
}
