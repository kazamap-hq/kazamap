import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, ButtonBase, CircularProgress, Divider, Paper, Stack, Typography } from "@mui/material"
import type { MapColors } from "kazamap-shared/types/map"
import type { TableListItem } from "kazamap-shared/types/tables"
import type { ReactNode } from "react"
import { slotColor } from "./layers"
import { type SelectedTable, slotLetter } from "./selection"

// Legend of the preview map in the data section, at the upper left of the map.
// Selected items (outline-only square + chip + name), the item being viewed (outlined filled square + name + count; no "Now viewing:" prefix), "x Clear all" and "Show the current map underneath".
// When there is nothing, only a small "Hover a row to show it here". The width fits the content, up to 300px

const styles = {
    root: {
        position: "absolute",
        top: "10px",
        // To the right of the search magnifier at the upper left (map_search.tsx; 10px + about 34px)
        insetInlineStart: "52px",
        zIndex: 2,
        maxWidth: "min(300px, calc(100% - 122px))",
        padding: "0.375rem 0.625rem",
    },
    swatch: {
        width: "14px",
        height: "14px",
        flexShrink: 0,
        borderRadius: "2px",
        boxSizing: "border-box",
        marginTop: "3px",
    },
    name: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    letter: {
        fontWeight: 700,
        fontSize: "0.6875rem",
        lineHeight: "20px",
        flexShrink: 0,
    },
} satisfies StyleSet

/** Table name (the display name if one is chosen, else the table name) */
const nameOf = (t: TableListItem) => t.display_name ?? t.table_name

export interface DataLegendActive {
    table: TableListItem
    /** Loading */
    loading: boolean
    /** Note such as the count ("showing m of about n") */
    lines: string[]
    /** Zero features (all geometries are NULL, etc.) */
    noFeatures: boolean
    /** While pinned with the anchor, the item being viewed is off screen (pressing it moves there) */
    outside: boolean
    onMove: () => void
}

export const DataLegend = ({ selected, active, colors, onClear, underlay }: {
    selected: SelectedTable[]
    active: DataLegendActive | null
    colors: MapColors
    onClear: () => void
    /** Chip for the underlay (the "show underneath: name" chip; same component as the SQL chip in map_preview.tsx) */
    underlay: ReactNode
}) => {
    const { data_legend: L } = useMainLocale()
    // If the item being viewed is a selected one, its row sample becomes the fill (no separate row; the map only changes how it is drawn)
    const activeSelected = active ? selected.find(s => s.table.uid === active.table.uid) : undefined
    const empty = !selected.length && !active
    if (empty) {
        return (
            <Paper elevation={1} style={styles.root}>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.empty}</Typography>
            </Paper>
        )
    }
    const outline = (color: string) => ({ ...styles.swatch, border: `2px solid ${color}`, boxShadow: `0 0 0 1px ${colors.halo}` })
    const filled = { ...styles.swatch, border: `2px solid ${colors.active}`, background: `${colors.active}55`, boxShadow: `0 0 0 1px ${colors.halo}` }
    const note = (a: DataLegendActive): ReactNode => (
        <>
            {a.loading && <CircularProgress size={10} sx={{ mr: 0.5 }} />}
            {a.lines.map(line => <Typography key={line} variant="caption" component="div" sx={{ color: "text.secondary" }}>{line}</Typography>)}
            {a.noFeatures && (
                <Typography variant="caption" component="div" sx={{ color: "warning.main", display: "flex", alignItems: "center", gap: 0.5 }}>
                    <Icon.Warning sx={{ fontSize: 14 }} />{L.no_features}
                </Typography>
            )}
            {a.outside && (
                <ButtonBase onClick={a.onMove} sx={{ typography: "caption", color: "warning.main", textAlign: "start" }}>{L.outside}</ButtonBase>
            )}
        </>
    )
    return (
        <Paper elevation={1} style={styles.root}>
            <Stack spacing={0.5}>
                {selected.length > 0 && (
                    <Stack direction="row" sx={{ justifyContent: "flex-end" }}>
                        <Button size="small" onClick={onClear} sx={{ py: 0, minWidth: 0, fontSize: "0.75rem" }}>{L.clear}</Button>
                    </Stack>
                )}
                {selected.map(s => {
                    const isActive = s === activeSelected
                    return (
                        <Stack key={s.table.uid} direction="row" spacing={0.75} sx={{ alignItems: "flex-start", minWidth: 0 }}>
                            <Box style={isActive ? filled : outline(slotColor(colors, s.slot))} />
                            <Typography component="span" style={styles.letter} sx={{ color: "text.secondary" }}>{slotLetter(s.slot)}</Typography>
                            <Box sx={{ minWidth: 0 }}>
                                <Typography variant="body2" style={styles.name} title={nameOf(s.table)}>{nameOf(s.table)}</Typography>
                                {isActive && active && note(active)}
                            </Box>
                        </Stack>
                    )
                })}
                {active && !activeSelected && (
                    <Stack direction="row" spacing={0.75} sx={{ alignItems: "flex-start", minWidth: 0 }}>
                        <Box style={filled} />
                        <Box sx={{ minWidth: 0 }}>
                            <Typography variant="body2" style={styles.name} title={nameOf(active.table)}>
                                {nameOf(active.table)}
                            </Typography>
                            {note(active)}
                        </Box>
                    </Stack>
                )}
                <Divider />
                {underlay}
            </Stack>
        </Paper>
    )
}
