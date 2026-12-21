import UseApiManager from "@_manager/api"
import { useMainLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
    FormControlLabel,
    ListItemIcon,
    ListItemText,
    Menu,
    MenuItem,
    Radio,
    RadioGroup,
    Stack,
    Tooltip,
    Typography,
} from "@mui/material"
import { useQueryClient } from "@tanstack/react-query"
import type { Layer } from "kazamap-shared/types/layers"
import { TABLE_OVERVIEW_SETTINGS, type TableDetail, type TableLayer, type TableMetaErrorReason, type TableMetaUpdate, type TableOverviewSetting } from "kazamap-shared/types/tables"
import { useState } from "react"
import { LabelSeparator } from "@_locales/punct"

// Zoom simplification: whether zoomed-out views (up to z9) are drawn as a heatmap of counts per grid cell (levels).
// The value is "on", "off" or absent (auto: on when the estimate is over 50,000 rows).
// - Table (OverviewSettingButton): held by the table (properties.overview of tables_info; affects everyone). It is in the toolbar of the table screen's map;
//   it can be changed by users who can edit the metadata (write_roles or admin); others only see the current value. Overlaid tables are drawn with the same value.
// - Saved layer (LayerOverviewDialog): held by the layer (properties.overview of map_layers). It is in the layer menu as "Zoom simplification".

type Choice = "auto" | TableOverviewSetting
const CHOICES: Choice[] = ["auto", "on", "off"]
const choiceOf = (v: TableOverviewSetting | null | undefined): Choice => v ?? "auto"
const valueOf = (c: Choice): TableOverviewSetting | null => c === "auto" ? null : c

/** How it is drawn now (from levels, being built, failed to build, or only the real data). The api rebuilds failed levels at the next start or data replacement. */
type Shown = "on" | "building" | "failed" | "off"
const shownOf = (levels: readonly { ready: boolean, building: boolean }[] | null | undefined): Shown =>
    !levels?.length ? "off" : levels.every(l => l.ready) ? "on" : levels.some(l => l.building) ? "building" : "failed"

const toolbarButtonSx = { py: 0.25, px: 1, textTransform: "none", fontSize: "0.75rem", whiteSpace: "nowrap", bgcolor: "background.paper", color: "text.primary" } as const

/** Button in the toolbar of the table screen's map (opens a menu of three choices). filtered means a filter is on (levels are not built). */
export const OverviewSettingButton = ({ detail, layer, filtered }: { detail: TableDetail, layer: TableLayer | undefined, filtered: boolean }) => {
    const { map: { overview: L } } = useMainLocale()
    const { Put } = UseApiManager()
    const queryClient = useQueryClient()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState<string | null>(null)
    const setting = (detail.properties?.overview ?? null) as TableOverviewSetting | null
    const current = choiceOf(TABLE_OVERVIEW_SETTINGS.includes(setting as TableOverviewSetting) ? setting : null)
    const shown = shownOf(layer?.overview)
    const estimate = layer?.row_count_estimate
    const state = filtered ? L.filtered : L.state[shown]

    const choose = async (c: Choice) => {
        setAnchor(null)
        if (c === current || !detail.can_edit_meta) { return }
        setBusy(true)
        setMessage(null)
        try {
            const res = await Put<{ reason?: TableMetaErrorReason, rows?: TableDetail[] }, true>(
                `tables/${encodeURIComponent(detail.uid)}`,
                { base_updated_at: detail.updated_at, overview: valueOf(c) } satisfies TableMetaUpdate,
                { responseRaw: true, validateStatus: s => [200, 400, 403, 404, 409].includes(s) },
            )
            const next = res.data?.rows?.[0]
            if (res.status === 200 && next) {
                queryClient.setQueryData(["table", detail.uid], next)
                void queryClient.invalidateQueries({ queryKey: ["tables"] })
                void queryClient.invalidateQueries({ queryKey: ["table", detail.uid, "history"] })
                // Re-register the table's layer (levels are built or not; overlaid tables use the same key)
                void queryClient.invalidateQueries({ queryKey: ["table_layer", detail.uid] })
                return
            }
            if (res.data?.reason === "conflict") { void queryClient.invalidateQueries({ queryKey: ["table", detail.uid] }) }
            setMessage(res.data?.reason === "conflict" ? L.conflict : res.data?.reason === "forbidden" ? L.forbidden : L.failed)
        } catch (e) {
            console.error("TABLE_OVERVIEW_SAVE", e)
            setMessage(L.failed)
        } finally {
            setBusy(false)
        }
    }

    return (
        <>
            <Tooltip title={<span style={{ whiteSpace: "pre-line" }}>{message ?? `${L.hint}\n${state}`}</span>}>
                <Button
                    size="small"
                    variant="contained"
                    color="inherit"
                    disabled={busy}
                    startIcon={<Icon.Density fontSize="small" />}
                    onClick={e => setAnchor(e.currentTarget)}
                    sx={{ ...toolbarButtonSx, ...(message ? { color: "error.main" } : {}) }}
                >
                    {`${L.button}${LabelSeparator()}${L.choices_short[current]}`}
                </Button>
            </Tooltip>
            <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)} slotProps={{ list: { dense: true, sx: { maxWidth: 360 } } }}>
                <MenuItem disabled sx={{ opacity: "1 !important", whiteSpace: "normal" }}>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.intro}</Typography>
                </MenuItem>
                {CHOICES.map(c => (
                    <MenuItem key={c} selected={c === current} disabled={!detail.can_edit_meta || busy} onClick={() => void choose(c)}>
                        <ListItemIcon>{c === current ? <Icon.Done fontSize="small" /> : null}</ListItemIcon>
                        <ListItemText
                            primary={L.choices[c]}
                            secondary={c === "auto" && estimate != null ? L.estimate.replace("{n}", estimate.toLocaleString()) : undefined}
                        />
                    </MenuItem>
                ))}
                <MenuItem disabled sx={{ opacity: "1 !important", whiteSpace: "normal" }}>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                        {state}{detail.can_edit_meta ? ` ${L.everyone}` : ` ${L.forbidden}`}
                    </Typography>
                </MenuItem>
            </Menu>
        </>
    )
}


/** Dialog for "Zoom simplification" in the layer menu (a saved layer; only overview of PUT /layers/:uid). */
export const LayerOverviewDialog = ({ layer, busy, onClose, onSave }: {
    layer: Layer
    busy: boolean
    onClose: () => void
    /** PUT (returns true on success; the caller shows the failure notice) */
    onSave: (value: TableOverviewSetting | null) => Promise<boolean>
}) => {
    const { map: { overview: L }, layer_panel: { cancel, save } } = useMainLocale()
    const current = choiceOf(layer.overview?.setting)
    const [choice, setChoice] = useState<Choice>(current)
    const shown = shownOf(layer.overview?.levels)

    const submit = async () => {
        if (await onSave(valueOf(choice))) { onClose() }
    }

    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5}>
                    <DialogContentText variant="body2">{L.intro}</DialogContentText>
                    <Alert severity={shown === "building" ? "info" : shown === "failed" ? "warning" : "success"} icon={false} sx={{ py: 0 }}>{L.state[shown]}</Alert>
                    <RadioGroup value={choice} onChange={e => setChoice(CHOICES.find(c => c === e.target.value) ?? "auto")}>
                        {CHOICES.map(c => (
                            <FormControlLabel
                                key={c}
                                value={c}
                                disabled={busy}
                                control={<Radio size="small" />}
                                label={<Typography variant="body2">{L.choices[c]}</Typography>}
                            />
                        ))}
                    </RadioGroup>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.layer_hint}</Typography>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.style_hint}</Typography>
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{cancel}</Button>
                <Button variant="contained" onClick={() => void submit()} disabled={busy || choice === current}>{save}</Button>
            </DialogActions>
        </Dialog>
    )
}
