import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { FormatText, useRasterLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, MenuItem, Stack, TextField, ToggleButton, ToggleButtonGroup, Typography,
} from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { LAYER_RASTER_FORMATS, LAYER_RASTER_MAX_RATIO, type Layer } from "kazamap-shared/types/layers"
import type { MapRasterInfo } from "kazamap-shared/types/maps"
import _ from "ansuko"
import { useState } from "react"
import { CopyText } from "../api_keys"
import { absoluteTileUrl } from "../map/utils"
import { COLOR_STEPS, DEFAULT_RASTER_SHAPE, LayerRasterBase, RasterUrlOf, type TileFormat, type TileShape } from "./shape"

// Screen components for image (raster) tiles. Types, constants and whether tile-server can render are in raster_shape.ts
//   TileShapeFields: choice of format (vector / PNG / WebP), resolution and color count (shared by the seed, PMTiles and automatic dialogs)
//   RasterUrlDialog: XYZ URL of image tiles (layer menu and map list menu). For a map it also has updating the image and rebuilding the URL

const styles = {
    section: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    toggle: {
        alignSelf: "flex-start",
    },
    url: {
        margin: 0,
        padding: "0.5rem",
        borderRadius: "4px",
        fontFamily: "monospace",
        fontSize: "0.75rem",
        wordBreak: "break-all",
    },
} satisfies StyleSet

const TOGGLE_SX = { "& .MuiToggleButton-root": { py: 0.5, px: 1.5, textTransform: "none" } }

/**
 * Choice of format, resolution and color count. vector is whether vector (MVT) can be chosen (exporting maps and direct layers is image only).
 * Choosing an image shows the resolution, and for PNG the color count too. hint is the note "drawn with the saved look (bake again if changed)" (only when baking or exporting)
 */
export const TileShapeFields = ({ value, onChange, vector, disabled = false, hint = true }: {
    value: TileShape
    onChange: (shape: TileShape) => void
    vector: boolean
    disabled?: boolean
    hint?: boolean
}) => {
    const L = useRasterLocale()
    const formats: TileFormat[] = [...(vector ? ["pbf" as const] : []), ...LAYER_RASTER_FORMATS]
    const raster = value.format !== "pbf"
    return (
        <Box style={styles.section}>
            <Typography variant="subtitle2">{L.format}</Typography>
            <ToggleButtonGroup
                size="small"
                exclusive
                disabled={disabled}
                value={value.format}
                onChange={(_e, v: TileFormat | null) => {
                    if (!v || !formats.includes(v)) { return }
                    onChange({ ...value, format: v, colors: v === "png" ? value.colors : null })
                }}
                style={styles.toggle}
                sx={TOGGLE_SX}
            >
                {formats.map(f => <ToggleButton key={f} value={f}>{L.formats[f]}</ToggleButton>)}
            </ToggleButtonGroup>
            {raster && (
                <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", flexWrap: "wrap" }}>
                    <TextField
                        select
                        size="small"
                        label={L.ratio}
                        disabled={disabled}
                        value={value.ratio}
                        onChange={e => onChange({ ...value, ratio: Number(e.target.value) })}
                        sx={{ minWidth: "8rem" }}
                    >
                        {_.range(1, LAYER_RASTER_MAX_RATIO + 1).map(n => (
                            <MenuItem key={n} value={n}>{n === 1 ? L.ratio_standard : FormatText(L.ratio_n, { n: String(n) })}</MenuItem>
                        ))}
                    </TextField>
                    {value.format === "png" && (
                        <TextField
                            select
                            size="small"
                            label={L.colors}
                            disabled={disabled}
                            value={value.colors ?? 0}
                            onChange={e => onChange({ ...value, colors: Number(e.target.value) || null })}
                            sx={{ minWidth: "8rem" }}
                            helperText={L.colors_hint}
                        >
                            <MenuItem value={0}>{L.colors_full}</MenuItem>
                            {COLOR_STEPS.map(n => <MenuItem key={n} value={n}>{FormatText(L.colors_n, { n: String(n) })}</MenuItem>)}
                        </TextField>
                    )}
                </Stack>
            )}
            {raster && hint && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.raster_hint}</Typography>}
        </Box>
    )
}

/** Target for which the image tile URL is shown (a layer or a map) */
export type RasterUrlTarget = { kind: "layer", layer: Layer } | { kind: "map", uid: string, name: string }

/** Info of a map's image tiles (GET /maps/:uid/raster; owner and admin only) */
const mapRasterKey = (uid: string) => ["maps", uid, "raster"]

/**
 * URL of image tiles. The URL changes with the format, resolution and color count. For a map there are also "Update image" (raises cache_buster) and
 * "Rebuild URL" (only for an unguessable id; the previous URL stops working)
 */
export const RasterUrlDialog = ({ target, onClose }: { target: RasterUrlTarget, onClose: () => void }) => {
    const L = useRasterLocale()
    const { GetFirst, Post } = UseApiManager()
    const queryClient = useQueryClient()
    const [shape, setShape] = useState<TileShape>(DEFAULT_RASTER_SHAPE)
    const [copied, setCopied] = useState(false)
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState<{ severity: "success" | "error", text: string } | null>(null)
    const mapUid = target.kind === "map" ? target.uid : null
    const info = useQuery({
        queryKey: mapRasterKey(mapUid ?? ""),
        queryFn: () => GetFirst<MapRasterInfo>(`maps/${encodeURIComponent(mapUid!)}/raster`),
        enabled: !!mapUid,
    })

    const base = target.kind === "layer" ? LayerRasterBase(target.layer) : info.data?.tile_url ? absoluteTileUrl(info.data.tile_url) : null
    const url = base ? RasterUrlOf(base, shape) : null
    const name = target.kind === "layer" ? target.layer.name : target.name

    const errorText = (reason: string | undefined) => reason && reason in L.errors ? L.errors[reason as keyof typeof L.errors] : L.errors.failed

    /** Update the image / rebuild the URL (the response is the new info) */
    const refresh = async (regenerate: boolean) => {
        if (!mapUid) { return }
        if (regenerate && !await getDialog().confirm(L.url.regenerate_confirm, { okLabel: L.url.regenerate })) { return }
        setBusy(true)
        setNotice(null)
        try {
            const res = await Post<{ rows?: MapRasterInfo[], reason?: string }, true>(
                `maps/${encodeURIComponent(mapUid)}/raster/${regenerate ? "regenerate" : "refresh"}`, {}, { responseRaw: true, validateStatus: () => true },
            )
            const next = res.data?.rows?.[0]
            if (res.status === 200 && next) {
                queryClient.setQueryData(mapRasterKey(mapUid), next)
                setCopied(false)
                setNotice({ severity: "success", text: regenerate ? L.url.regenerated : L.url.refreshed })
            } else {
                setNotice({ severity: "error", text: errorText(res.data?.reason) })
            }
        } catch (e) {
            console.error("[RasterUrl]", "refresh", e)
            setNotice({ severity: "error", text: L.errors.failed })
        } finally {
            setBusy(false)
        }
    }

    return (
        <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{FormatText(L.url.title, { name })}</DialogTitle>
            <DialogContent>
                <Stack spacing={2.5}>
                    <Typography variant="body2" sx={{ color: "text.secondary" }}>{target.kind === "layer" ? L.url.intro_layer : L.url.intro_map}</Typography>
                    <TileShapeFields value={shape} onChange={s => { setShape(s); setCopied(false) }} vector={false} hint={false} />
                    {info.isFetching && <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.url.loading}</Typography>}
                    {info.isError && <Alert severity="error" sx={{ py: 0 }}>{L.errors.failed}</Alert>}
                    {mapUid && info.isSuccess && !base && <Alert severity="info" sx={{ py: 0 }}>{L.url.no_style}</Alert>}
                    {url && (
                        <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                            <Box component="pre" style={styles.url} sx={{ bgcolor: "action.hover", flex: 1, minWidth: 0, whiteSpace: "pre-wrap" }}>{url}</Box>
                            <Button size="small" startIcon={<Icon.Copy />} onClick={() => void CopyText(url).then(setCopied)} sx={{ flexShrink: 0 }}>
                                {copied ? L.url.copied : L.url.copy}
                            </Button>
                        </Stack>
                    )}
                    {mapUid && base && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.url.map_stale}</Typography>}
                    {busy && <LinearProgress />}
                    {notice && <Alert severity={notice.severity} onClose={() => setNotice(null)}>{notice.text}</Alert>}
                </Stack>
            </DialogContent>
            <DialogActions>
                {mapUid && info.isSuccess && (
                    <>
                        {/* Cannot be rebuilt when the setting makes the map's uid the URL (map_raster_url: map_uid) */}
                        {base && info.data?.url_id !== "map_uid" && (
                            <Button color="warning" disabled={busy} onClick={() => void refresh(true)}>{L.url.regenerate}</Button>
                        )}
                        <Button disabled={busy} onClick={() => void refresh(false)}>{L.url.refresh}</Button>
                    </>
                )}
                <Button onClick={onClose}>{L.url.close}</Button>
            </DialogActions>
        </Dialog>
    )
}
