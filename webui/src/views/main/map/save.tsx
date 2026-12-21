import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Stack, TextField, Typography } from "@mui/material"
import { LAYER_NAME_MAX_LENGTH } from "kazamap-shared/types/layers"
import { MAP_NAME_MAX_LENGTH } from "kazamap-shared/types/maps"
import { useState } from "react"
import type { LegendSymbol } from "kazamap-shared/style"
import { LayerSymbol } from "./legend_symbol"

// Save dialog of a map. Shown when asking for a name (save, save as) and when the item list has table rows that are not layers yet.
// Table rows are saved together as layers ("Make layers and save", on by default), and each name can be edited (default: the table's display name or table name).
// Unchecked rows are not saved with the map; they stay in the list and remain unsaved.

/** A table row to be made a layer (default name, and the color and shape of its mark) */
export interface MapSaveTable {
    uid: string
    name: string
    color: string
    geomType: string
    /** Mark of the row (the legend symbol of the simple color it is drawn with) */
    symbol: LegendSymbol | null
}

/** Result of the dialog */
export interface MapSaveResult {
    /** Only when a name was asked for */
    name: string | null
    /** Names of the rows to make layers (uid to name). Empty when "Make layers and save" is off */
    layers: Map<string, string>
}

const styles = {
    form: {
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        paddingTop: "0.5rem",
    },
} satisfies StyleSet

type Props = {
    title: string
    /** Default name (null: no name is asked for) */
    defaultName: string | null
    tables: MapSaveTable[]
    /** Reference labels are shown (the dialog says they are not saved) */
    note?: string | null
    onClose: (result: MapSaveResult | null) => void
}

/** The Dialog unmounts its contents when closed, so inputs return to defaults each time it opens (the caller mounts it each time it opens) */
export const MapSaveDialog = ({ title, defaultName, tables, note, onClose }: Props) => {
    const { maps: L } = useMainLocale()
    const [name, setName] = useState(defaultName ?? "")
    const [make, setMake] = useState(true)
    const [names, setNames] = useState(() => new Map(tables.map(t => [t.uid, t.name])))
    const nameOk = defaultName === null || !!name.trim()
    const namesOk = !make || [...names.values()].every(n => !!n.trim())
    const submit = () => {
        if (!nameOk || !namesOk) { return }
        onClose({
            name: defaultName === null ? null : name.trim(),
            layers: make ? new Map([...names].map(([uid, n]) => [uid, n.trim()])) : new Map(),
        })
    }
    return (
        <Dialog open onClose={() => onClose(null)} maxWidth="xs" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{title}</DialogTitle>
            <DialogContent>
                <Box component="form" style={styles.form} onSubmit={e => { e.preventDefault(); submit() }}>
                    {defaultName !== null && (
                        <TextField
                            autoFocus
                            size="small"
                            label={L.name}
                            value={name}
                            onChange={e => setName(e.target.value)}
                            slotProps={{ htmlInput: { maxLength: MAP_NAME_MAX_LENGTH } }}
                            helperText={note ?? undefined}
                        />
                    )}
                    {tables.length > 0 && (
                        <Stack spacing={1}>
                            <FormControlLabel
                                control={<Checkbox size="small" checked={make} onChange={e => setMake(e.target.checked)} />}
                                label={(
                                    <Typography variant="body2">
                                        {`${L.tables.title.replace("{n}", tables.length.toLocaleString())} → ${L.tables.make}`}
                                    </Typography>
                                )}
                            />
                            {!make && <Typography variant="caption" sx={{ color: "warning.main" }}>{L.tables.make_off}</Typography>}
                            {make && tables.map(t => (
                                <Stack key={t.uid} direction="row" spacing={1} sx={{ alignItems: "center", pl: 1 }}>
                                    <LayerSymbol symbol={t.symbol} color={t.color} geomType={t.geomType} size={22} temporary />
                                    <TextField
                                        size="small"
                                        fullWidth
                                        aria-label={L.tables.name}
                                        value={names.get(t.uid) ?? ""}
                                        onChange={e => setNames(prev => new Map(prev).set(t.uid, e.target.value))}
                                        slotProps={{ htmlInput: { maxLength: LAYER_NAME_MAX_LENGTH } }}
                                        error={!(names.get(t.uid) ?? "").trim()}
                                    />
                                </Stack>
                            ))}
                        </Stack>
                    )}
                    {/* So that Enter submits */}
                    <button type="submit" hidden />
                </Box>
            </DialogContent>
            <DialogActions>
                <Button onClick={() => onClose(null)}>{L.cancel}</Button>
                <Button variant="contained" disableElevation disabled={!nameOk || !namesOk} onClick={submit}>{L.save}</Button>
            </DialogActions>
        </Dialog>
    )
}
