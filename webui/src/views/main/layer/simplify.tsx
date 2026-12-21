import { useMainLocale } from "@_src/locales/helper"
import {
    Alert,
    Button,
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
import type { Layer, LayerSimplify } from "kazamap-shared/types/layers"
import { useState } from "react"
import { geomKind } from "./default_layers"

// "Simplification" in the layer menu: per polygon (default), or merged as tiling polygons (ST_CoverageSimplify). Both table layers and query layers.
// Permission is update permission on the layer (owner or admin).
// Saving is only simplify of PUT /layers/:uid (tile-server does not rebuild and raises cache_buster). If the DB's GEOS is old, tile-server falls back to the default,
// so when it was requested but the default is drawn, the user is told (Layer.simplify.effective)

type Choice = "default" | LayerSimplify
const CHOICES: Choice[] = ["default", "coverage"]

const valueOf = (choice: Choice): LayerSimplify | null => choice === "default" ? null : choice

export const LayerSimplifyDialog = ({ layer, busy, onClose, onSave }: {
    layer: Layer
    busy: boolean
    onClose: () => void
    /** PUT (true on success; the caller shows the failure notice) */
    onSave: (value: LayerSimplify | null) => Promise<boolean>
}) => {
    const { layer_panel: { simplify: L, cancel, save } } = useMainLocale()
    const current = layer.simplify.setting
    const effective = layer.simplify.effective
    const [choice, setChoice] = useState<Choice>(current ?? "default")
    const value = valueOf(choice)
    // Choosing merged simplification for a point or line layer has no effect (the result is per-polygon simplification; the notice is shown for point and line layers; columns of unknown type give no notice)
    const kind = geomKind(layer.geom_type ?? "Geometry")
    const notPolygon = choice === "coverage" && (kind === "point" || kind === "line")

    const submit = async () => {
        if (await onSave(value)) { onClose() }
    }

    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5}>
                    <DialogContentText variant="body2" sx={{ whiteSpace: "pre-line" }}>{L.intro}</DialogContentText>
                    {effective === null && <Alert severity="warning" sx={{ py: 0 }}>{L.unknown}</Alert>}
                    {current === "coverage" && effective === "default" && <Alert severity="warning" sx={{ py: 0 }}>{L.fallback}</Alert>}
                    <RadioGroup value={choice} onChange={e => setChoice(CHOICES.find(c => c === e.target.value) ?? "default")}>
                        {CHOICES.map(c => (
                            <Stack key={c} sx={{ mb: 0.5 }}>
                                <FormControlLabel
                                    value={c}
                                    disabled={busy}
                                    control={<Radio size="small" />}
                                    label={<Typography variant="body2">{L.choices[c]}</Typography>}
                                />
                                <Typography variant="caption" sx={{ color: "text.secondary", ml: 4 }}>{L.hints[c]}</Typography>
                            </Stack>
                        ))}
                    </RadioGroup>
                    {notPolygon && <Alert severity="info" sx={{ py: 0, whiteSpace: "pre-line" }}>{L.not_polygon}</Alert>}
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.redraw_hint}</Typography>
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{cancel}</Button>
                <Button variant="contained" onClick={() => void submit()} disabled={busy || value === current}>{save}</Button>
            </DialogActions>
        </Dialog>
    )
}
