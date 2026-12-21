import { useMainLocale } from "@_src/locales/helper"
import {
    Alert,
    Box,
    Button,
    Checkbox,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
    FormControlLabel,
    Radio,
    RadioGroup,
    Stack,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import type { Layer } from "kazamap-shared/types/layers"
import { useMemo, useState } from "react"
import { layerStyleOf } from "../map/utils"
import { useLayerColumns } from "../style_editor/layer_data"
import { OffTileStyleColumns } from "./off_tile_columns"

// Columns that go in tiles: tile_columns of the saved layer (null = all columns). Values of columns not put in tiles do not reach whoever reads the tiles.
// Opened from "Columns in tiles" in the layer menu, the publish confirmation ("Publish tiles" in the more menu), and "Narrow columns" of the public link. Permission is owner or admin.
// Saving is only tile_columns of PUT /layers/:uid (tile-server does not rebuild and raises cache_buster).
// If a column the style uses is removed, its color classes and labels stop showing -> only a notice (does not block; the UI only warns)

/** Colors do not depend on the column check (only the initial style's color) */
const ANY_COLOR = "#888888"

/**
 * "Columns in tiles" of the publish confirmation and the public link. columns null means it could not be looked up. With onEdit, "Narrow columns" is shown.
 * inline is for the public link section (it already says "You can read the values of these columns" above, so only the column names, short)
 */
export const TileColumnsSummary = ({ name, all, columns, inline = false, onEdit }: {
    /** Which layer, in a map's public link */
    name?: string
    all: boolean
    columns: readonly string[] | null
    inline?: boolean
    onEdit?: () => void
}) => {
    const { layer_panel: { tile_columns: L } } = useMainLocale()
    const list = columns?.join(L.list_separator) ?? ""
    const text = inline
        ? (columns === null ? L.inline_failed : columns.length === 0 ? L.inline_none : all ? L.inline_all.replace("{columns}", list) : list)
        : (columns === null ? L.summary_failed : columns.length === 0 ? L.summary_none : (all ? L.summary_all : L.summary).replace("{columns}", list))
    return (
        <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
            <Typography variant="body2" sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
                {name && <Box component="span" sx={{ fontWeight: 600 }}>{L.layer_label.replace("{name}", name)}</Box>}
                {text}
            </Typography>
            {onEdit && <Button size="small" sx={{ flexShrink: 0, py: 0 }} onClick={onEdit}>{L.edit}</Button>}
        </Stack>
    )
}

/** Columns that go in a layer's tiles (the overlap of the data's columns and tile_columns; undefined while reading columns, null if it cannot be read) */
const useLayerTileColumnNames = (layer: Layer): string[] | null | undefined => {
    const columns = useLayerColumns(layer)
    return useMemo(() => {
        if (columns.isError) { return null }
        if (!columns.data) { return undefined }
        const names = columns.data.map(c => c.name)
        return layer.tile_columns ? names.filter(n => layer.tile_columns!.includes(n)) : names
    }, [columns.data, columns.isError, layer.tile_columns])
}

/** Confirmation of "Publish tiles" in the more menu (the publish confirmation plus the columns that go in tiles and "Narrow columns") */
export const LayerPublishDialog = ({ layer, busy, onClose, onPublish, onEditColumns }: {
    layer: Layer
    busy: boolean
    onClose: () => void
    onPublish: () => void
    /** Only for the owner or admin (the publish menu is also owner-only, so it is always passed) */
    onEditColumns?: () => void
}) => {
    const { layer_panel: L } = useMainLocale()
    const names = useLayerTileColumnNames(layer)
    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogContent>
                <Stack spacing={1.5}>
                    <DialogContentText variant="body2">{L.make_public_confirm.replace("{name}", layer.name)}</DialogContentText>
                    {names === undefined
                        ? <CircularProgress size={18} />
                        : <TileColumnsSummary all={layer.tile_columns === null} columns={names} onEdit={onEditColumns} />}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{L.cancel}</Button>
                <Button variant="contained" disabled={busy} onClick={onPublish}>{L.make_public_ok}</Button>
            </DialogActions>
        </Dialog>
    )
}

type Choice = "all" | "pick"
const CHOICES: Choice[] = ["all", "pick"]

export const LayerTileColumnsDialog = ({ layer, busy, onClose, onSave }: {
    layer: Layer
    busy: boolean
    onClose: () => void
    /** PUT (true on success; the caller shows the failure notice) */
    onSave: (value: string[] | null) => Promise<boolean>
}) => {
    const { layer_panel: { tile_columns: L, cancel, save } } = useMainLocale()
    const columns = useLayerColumns(layer)
    const current = layer.tile_columns
    const [choice, setChoice] = useState<Choice>(current ? "pick" : "all")
    // When switched to "choose", start from everything chosen (choose what to remove). While null: "the current value (all if none)"
    const [picked, setPicked] = useState<string[] | null>(current)
    const names = useMemo(() => columns.data?.map(c => c.name) ?? [], [columns.data])
    // Names not in the data (the source table's columns changed after the record) are dropped. The order is the data's column order
    const selected = useMemo(() => names.filter(n => (picked ?? names).includes(n)), [names, picked])
    const value = choice === "all" ? null : _.sortBy(selected)
    const unchanged = value === null ? current === null : !!current && _.isEqual(value, _.sortBy(current))
    const style = useMemo(() => layerStyleOf(layer, ANY_COLOR), [layer])
    const offStyle = useMemo(() => OffTileStyleColumns(style, layer.source_layer, value), [style, layer.source_layer, value])

    const toggle = (name: string, on: boolean) => setPicked(on ? [...selected, name] : selected.filter(n => n !== name))
    const submit = async () => {
        if (await onSave(value)) { onClose() }
    }

    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5}>
                    <DialogContentText variant="body2">{L.intro}</DialogContentText>
                    <RadioGroup value={choice} onChange={e => setChoice(CHOICES.find(c => c === e.target.value) ?? "all")}>
                        {CHOICES.map(c => (
                            <Stack key={c} sx={{ mb: 0.5 }}>
                                <FormControlLabel value={c} disabled={busy} control={<Radio size="small" />} label={<Typography variant="body2">{L.choices[c]}</Typography>} />
                                <Typography variant="caption" sx={{ color: "text.secondary", ml: 4 }}>{L.hints[c]}</Typography>
                            </Stack>
                        ))}
                    </RadioGroup>
                    {choice === "pick" && (
                        columns.isPending ? <CircularProgress size={18} />
                            : columns.isError ? <Alert severity="error" sx={{ py: 0 }}>{L.load_failed}</Alert>
                                : (
                                    <Box>
                                        <Stack direction="row" spacing={1}>
                                            <Button size="small" disabled={busy} onClick={() => setPicked(names)}>{L.select_all}</Button>
                                            <Button size="small" disabled={busy} onClick={() => setPicked([])}>{L.select_none}</Button>
                                        </Stack>
                                        <Box sx={{ maxHeight: 280, overflowY: "auto", border: 1, borderColor: "divider", borderRadius: 1, px: 1 }}>
                                            {(columns.data ?? []).map(c => (
                                                <FormControlLabel
                                                    key={c.name}
                                                    sx={{ display: "flex", mr: 0 }}
                                                    disabled={busy}
                                                    control={<Checkbox size="small" checked={selected.includes(c.name)} onChange={(_e, on) => toggle(c.name, on)} />}
                                                    label={(
                                                        <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                                                            {c.name}
                                                            <Typography component="span" variant="caption" sx={{ color: "text.secondary", ml: 1 }}>{c.type}</Typography>
                                                        </Typography>
                                                    )}
                                                />
                                            ))}
                                        </Box>
                                    </Box>
                                )
                    )}
                    {choice === "pick" && columns.data && selected.length === 0 && <Alert severity="info" sx={{ py: 0 }}>{L.none_picked}</Alert>}
                    {offStyle.length > 0 && <Alert severity="warning" sx={{ py: 0 }}>{L.off_style.replace("{columns}", offStyle.join(L.list_separator))}</Alert>}
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.redraw_hint}</Typography>
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{cancel}</Button>
                <Button variant="contained" onClick={() => void submit()} disabled={busy || unchanged || (choice === "pick" && !columns.data)}>{save}</Button>
            </DialogActions>
        </Dialog>
    )
}
