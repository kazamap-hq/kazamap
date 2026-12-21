import * as Icon from "@_resources/icons"
import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import {
    Alert, Autocomplete, Badge, Box, Chip, CircularProgress, IconButton, MenuItem, Popover, Tab, Tabs, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from "@mui/material"
import { useState } from "react"
import { NO_REF_LABEL, type RefLabel, hasRefLabel } from "./label"
import { LabelSeparator, ListSeparator, Paren } from "@_locales/punct"

// Reference labels of the map: a button at the top right and a tabbed panel to choose two things separately.
// - List text: the columns shown in the list of overlapping features and in the popup heading, instead of the key (several; joined with " / " in the order selected; the key goes in the tooltip)
// - Map text: the column drawn as text on the map (one; "None" is possible)
// The choice is kept only in the parent's useState (not remembered, not saved). The map text is a symbol layer for reference labels only, added to the source of the target layer
// and not mixed into the style (style.layers). Its color is fixed to a neutral one so it is told apart from data colors and is clearly not part of the style.
// One target layer at a time (in the table map's "overlay", the panel lets the user choose between the table and the query result).

const styles = {
    // Default is below the table map's overlay controls (top: 192px in overlay.tsx). The open map has none, so top moves it up
    button: {
        position: "absolute",
        top: "232px",
        insetInlineEnd: "10px",
        zIndex: 2,
    },
    panel: {
        width: "340px",
        maxWidth: "calc(100vw - 32px)",
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "0.75rem",
    },
} satisfies StyleSet

/** Target chosen in the panel (a table, a query result, ...) */
export interface RefLabelTarget {
    id: string
    /** Name of the target (shown in the panel and the chip) */
    name: string
    /** Columns that can be chosen (excluding geometry and keys). undefined while loading */
    columns: string[] | undefined
    /** The column list could not be read */
    columnsFailed?: boolean
    /** Column name to display name (table columns only). Only the column name is shown when missing */
    columnLabels?: ReadonlyMap<string, string>
    value: RefLabel
    onChange: (value: RefLabel) => void
    /** The current zoom draws the zoom-simplified display (no text appears) */
    belowMinzoom: boolean
}

type PanelTab = "list" | "map"

/** Button and panel at the top right. Not shown without targets. top is the button position (default: below the overlay controls) */
export const MapLabelControl = ({ targets, top }: { targets: RefLabelTarget[], top?: string }) => {
    const { map: { ref_label: L } } = useMainLocale()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    const [tab, setTab] = useState<PanelTab>("list")
    // The selected target (falls back to the last one when it is gone)
    const [chosen, setChosen] = useState<string | null>(null)
    const target = targets.find(t => t.id === chosen) ?? targets.at(-1)
    if (!target) { return null }
    const shown = targets.some(t => hasRefLabel(t.value))
    const columns = target.columns ?? []
    // A column with a display name is shown as "display name (column name)" (the value chosen stays the column name)
    const columnText = (c: string) => {
        const label = target.columnLabels?.get(c)
        return label ? `${label}${Paren(c)}` : c
    }
    return (
        <>
            <Tooltip title={L.button} placement="left">
                <IconButton
                    size="small"
                    onClick={e => setAnchor(e.currentTarget)}
                    style={top ? { ...styles.button, top } : styles.button}
                    sx={{ bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                    aria-label={L.button}
                >
                    <Badge variant="dot" color="primary" invisible={!shown}>
                        <Icon.RefLabel fontSize="small" />
                    </Badge>
                </IconButton>
            </Tooltip>
            <Popover
                open={!!anchor}
                anchorEl={anchor}
                onClose={() => setAnchor(null)}
                anchorOrigin={{ vertical: "top", horizontal: "left" }}
                transformOrigin={{ vertical: "top", horizontal: "right" }}
            >
                <Box style={styles.panel}>
                    <Box>
                        <Typography variant="subtitle2">{L.title}</Typography>
                        {/* Always right below the heading, to say this is a reference label that is not saved */}
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.not_saved}</Typography>
                    </Box>
                    {targets.length > 1 ? (
                        <ToggleButtonGroup
                            size="small"
                            exclusive
                            fullWidth
                            value={target.id}
                            onChange={(_e, v: string | null) => { if (v) { setChosen(v) } }}
                            sx={{ "& .MuiToggleButton-root": { py: 0.25, textTransform: "none", fontSize: "0.75rem" } }}
                        >
                            {targets.map(t => <ToggleButton key={t.id} value={t.id}>{t.name}</ToggleButton>)}
                        </ToggleButtonGroup>
                    ) : (
                        <Typography variant="body2" noWrap title={target.name}>{`${L.target}${LabelSeparator()}${target.name}`}</Typography>
                    )}
                    <Tabs value={tab} onChange={(_e, v: PanelTab) => setTab(v)} variant="fullWidth" sx={{ minHeight: 36, "& .MuiTab-root": { minHeight: 36, py: 0.5 } }}>
                        <Tab value="list" label={L.tab_list} />
                        <Tab value="map" label={L.tab_map} />
                    </Tabs>
                    {target.columns === undefined && !target.columnsFailed && <CircularProgress size={20} sx={{ alignSelf: "center" }} />}
                    {target.columnsFailed && <Alert severity="error" sx={{ py: 0 }}>{L.load_failed}</Alert>}
                    {target.columns !== undefined && tab === "list" && (
                        <Autocomplete
                            multiple
                            size="small"
                            options={columns}
                            value={target.value.list}
                            getOptionLabel={columnText}
                            filterSelectedOptions
                            noOptionsText={L.no_columns}
                            onChange={(_e, v) => target.onChange({ ...target.value, list: v })}
                            renderInput={params => <TextField {...params} label={L.list_label} helperText={L.list_hint} slotProps={{ ...params.slotProps, formHelperText: { sx: { whiteSpace: "pre-line" } } }} />}
                        />
                    )}
                    {target.columns !== undefined && tab === "map" && (
                        <TextField
                            select
                            size="small"
                            label={L.map_label}
                            value={target.value.map ?? ""}
                            onChange={e => target.onChange({ ...target.value, map: e.target.value || null })}
                            helperText={L.map_hint}
                            slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
                        >
                            <MenuItem value="" dense><em>{L.map_none}</em></MenuItem>
                            {columns.map(c => <MenuItem key={c} value={c} dense>{columnText(c)}</MenuItem>)}
                        </TextField>
                    )}
                    {target.belowMinzoom && <Alert severity="info" sx={{ py: 0 }}>{L.below_minzoom}</Alert>}
                </Box>
            </Popover>
        </>
    )
}

/** Chip "Reference label: ..." at the bottom of the map (one per target showing text; the x turns it off) */
export const MapLabelNotice = ({ targets }: { targets: RefLabelTarget[] }) => {
    const { map: { ref_label: L } } = useMainLocale()
    const active = targets.filter(t => hasRefLabel(t.value))
    if (!active.length) { return null }
    return (
        <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5 }}>
            {active.map(t => {
                const name = (c: string) => t.columnLabels?.get(c) ?? c
                const parts = [
                    ...(t.value.list.length ? [L.chip_list.replace("{columns}", t.value.list.map(name).join(" / "))] : []),
                    ...(t.value.map !== null ? [L.chip_map.replace("{column}", name(t.value.map))] : []),
                ].join(ListSeparator())
                const text = L.chip.replace("{text}", active.length > 1 || targets.length > 1 ? `${t.name}${Paren(parts)}` : parts)
                return (
                    <Tooltip key={t.id} title={L.chip_clear}>
                        <Chip
                            size="small"
                            label={text}
                            onDelete={() => t.onChange(NO_REF_LABEL)}
                            sx={{ bgcolor: "background.paper", boxShadow: 1, maxWidth: 360 }}
                        />
                    </Tooltip>
                )
            })}
        </Box>
    )
}
