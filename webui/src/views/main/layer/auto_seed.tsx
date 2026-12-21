import { useMainLocale, useRasterLocale } from "@_src/locales/helper"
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
    Radio,
    RadioGroup,
    Stack,
    TextField,
    Typography,
} from "@mui/material"
import { LAYER_AUTO_SEED_MAX_ZOOM, type Layer, type LayerAutoSeedMaxZoom, type LayerAutoSeedRun, type LayerRasterShape } from "kazamap-shared/types/layers"
import _ from "ansuko"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { FormatDateTime } from "../users/api"
import { TileShapeFields } from "../raster/tiles"
import { DEFAULT_RASTER_SHAPE, RasterShapeOf, TileShapeOf, type TileShape, useRasterEnabled } from "../raster/shape"

// "Automatic seed" in the layer menu (query layers only): every time the cache generation changes, tile-server bakes z0 to the chosen zoom.
// Permission is update permission on the layer (owner or admin; separate from the export permission). Saving is only auto_seed_max_zoom of PUT /layers/:uid
// (tile-server does not rebuild, and when the zoom changes it queues an automatic seed of the current generation at once). The state of the last automatic seed comes from the tile-server's layer row.
// Baking images too (auto_seed_raster) can be chosen only when tile-server can render images (a saved setting is kept even if it cannot render)

/** Interval for refetching the state while running (same as layer_auto_pmtiles) */
const POLL_MS = 2000

type Choice = "default" | "off" | "zoom"
const CHOICES: Choice[] = ["default", "off", "zoom"]

const choiceOf = (v: LayerAutoSeedMaxZoom): Choice => v === null ? "default" : v === false ? "off" : "zoom"

/** Value from the input (undefined unless zoom is an integer from 0 to 24) */
const valueOf = (choice: Choice, zoom: string): LayerAutoSeedMaxZoom | undefined => {
    if (choice === "default") { return null }
    if (choice === "off") { return false }
    const n = Number(zoom)
    return zoom.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= LAYER_AUTO_SEED_MAX_ZOOM ? n : undefined
}

/** Heading of the state of the last automatic seed (reuses the state wording of layer_seed) */
const RUN_STATUSES = ["building", "active", "error"] as const
type RunStatus = typeof RUN_STATUSES[number] | "unknown"
const runStatus = (run: LayerAutoSeedRun): RunStatus => RUN_STATUSES.find(s => s === run.status) ?? "unknown"

export const LayerAutoSeedDialog = ({ layer, busy, onClose, onSave }: {
    layer: Layer
    busy: boolean
    onClose: () => void
    /** PUT (true on success; the caller shows the failure notice). raster is the image shape (null means MVT only) */
    onSave: (value: LayerAutoSeedMaxZoom, raster: LayerRasterShape | null) => Promise<boolean>
}) => {
    const { layer_panel: { auto_seed: L, cancel, save }, layer_seed: LSeed } = useMainLocale()
    const R = useRasterLocale()
    const rasterEnabled = useRasterEnabled()
    const current = layer.auto_seed?.max_zoom ?? null
    const currentRaster = layer.auto_seed?.raster ?? null
    const server = layer.auto_seed?.server ?? null
    const [choice, setChoice] = useState<Choice>(choiceOf(current))
    const [zoom, setZoom] = useState(typeof current === "number" ? String(current) : "")
    const [rasterOn, setRasterOn] = useState(!!currentRaster)
    const [rasterShape, setRasterShape] = useState<TileShape>(currentRaster ? TileShapeOf(currentRaster) : DEFAULT_RASTER_SHAPE)
    const value = valueOf(choice, zoom)
    const raster = rasterOn ? RasterShapeOf(rasterShape) : null
    const last = server?.last ?? null
    const rasterLast = server?.raster_last ?? null
    const queryClient = useQueryClient()
    const running = last?.status === "building" || rasterLast?.status === "building"

    // While running, refetch the list (['layers']). The caller passes the new row from the list as layer (same as layer_auto_pmtiles)
    useEffect(() => {
        if (!running) { return }
        const timer = setInterval(() => void queryClient.invalidateQueries({ queryKey: ["layers"] }), POLL_MS)
        return () => clearInterval(timer)
    }, [running, queryClient])

    // Only when following the default can the value resolved by tile-server (the env default) be known
    const defaultNow = current === null && server
        ? server.effective_max_zoom === null ? L.default_now_off : L.default_now.replace("{zoom}", String(server.effective_max_zoom))
        : ""

    const submit = async () => {
        if (value === undefined) { return }
        if (await onSave(value, raster)) { onClose() }
    }

    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5}>
                    <DialogContentText variant="body2">{L.intro}</DialogContentText>
                    {!server && <Alert severity="warning" sx={{ py: 0 }}>{L.unknown}</Alert>}
                    {server?.strategy === "direct" && <Alert severity="warning" sx={{ py: 0 }}>{L.direct}</Alert>}
                    {server && server.strategy === null && <Alert severity="info" sx={{ py: 0 }}>{L.building}</Alert>}
                    <RadioGroup value={choice} onChange={e => setChoice(CHOICES.find(c => c === e.target.value) ?? "default")}>
                        {CHOICES.map(c => (
                            <FormControlLabel
                                key={c}
                                value={c}
                                disabled={busy}
                                control={<Radio size="small" />}
                                label={<Typography variant="body2">{L.choices[c]}{c === "default" ? defaultNow : ""}</Typography>}
                            />
                        ))}
                    </RadioGroup>
                    {choice === "zoom" && (
                        <TextField
                            size="small"
                            type="number"
                            label={L.zoom_label}
                            value={zoom}
                            disabled={busy}
                            onChange={e => setZoom(e.target.value)}
                            error={value === undefined}
                            helperText={value === undefined ? L.zoom_invalid.replace("{max}", String(LAYER_AUTO_SEED_MAX_ZOOM)) : " "}
                            slotProps={{ htmlInput: { min: 0, max: LAYER_AUTO_SEED_MAX_ZOOM, step: 1 } }}
                            sx={{ width: 160, ml: 4 }}
                        />
                    )}
                    {choice !== "off" && (rasterEnabled || rasterOn) && (
                        <>
                            <FormControlLabel
                                disabled={busy}
                                control={<Checkbox size="small" checked={rasterOn} onChange={e => setRasterOn(e.target.checked)} />}
                                label={<Typography variant="body2">{R.auto_seed_raster}</Typography>}
                            />
                            {rasterOn && (
                                <>
                                    <TileShapeFields value={rasterShape} onChange={setRasterShape} vector={false} disabled={busy} hint={false} />
                                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{R.auto_seed_raster_hint}</Typography>
                                </>
                            )}
                        </>
                    )}
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.limit_hint}</Typography>
                    {server && (
                        <Stack spacing={0.5}>
                            <Typography variant="body2" sx={{ fontWeight: 600 }}>{L.last}</Typography>
                            {last
                                ? (
                                    <>
                                        <Typography variant="body2">
                                            {L.last_row
                                                .replace("{status}", LSeed.status[runStatus(last)])
                                                .replace("{zoom}", String(last.max_zoom))
                                                .replace("{time}", FormatDateTime(last.built_at ?? last.created_at))}
                                        </Typography>
                                        {last.error_message && (
                                            <Typography variant="caption" sx={{ color: "error.main", wordBreak: "break-word" }}>{last.error_message}</Typography>
                                        )}
                                    </>
                                )
                                : <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.last_none}</Typography>}
                            {rasterLast && (
                                <>
                                    <Typography variant="body2" sx={{ fontWeight: 600, pt: 0.5 }}>{R.auto_seed_raster}</Typography>
                                    <Typography variant="body2">
                                        {L.last_row
                                            .replace("{status}", LSeed.status[runStatus(rasterLast)])
                                            .replace("{zoom}", String(rasterLast.max_zoom))
                                            .replace("{time}", FormatDateTime(rasterLast.built_at ?? rasterLast.created_at))}
                                    </Typography>
                                    {rasterLast.error_message && (
                                        <Typography variant="caption" sx={{ color: "error.main", wordBreak: "break-word" }}>{rasterLast.error_message}</Typography>
                                    )}
                                </>
                            )}
                        </Stack>
                    )}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{cancel}</Button>
                <Button variant="contained" onClick={() => void submit()} disabled={busy || value === undefined || (value === current && _.isEqual(raster, currentRaster))}>{save}</Button>
            </DialogActions>
        </Dialog>
    )
}
