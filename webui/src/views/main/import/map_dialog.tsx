import { useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Checkbox, CircularProgress, Dialog, IconButton, ListItemIcon, ListItemText, Menu, MenuItem, type Theme, Tooltip, Typography, useMediaQuery } from "@mui/material"
import { useMemo, useState } from "react"
import { CandidateList, SridField } from "./geometry_settings"
import { ImportMap } from "./import_map"
import { SridLabel } from "./plan"
import type { ImportState } from "./use_import_state"

// Map dialog: the map is not always shown; it opens in a large dialog only when checking.
//   Header: name of the open file, CRS state, other files to overlay (what is chosen is the CRS; the file is not switched here. Other files are read in the background and can be chosen once read)
//   Map: data to import (normal color), other files (gray), positions of unchosen CRS candidates (gray dashed frame and points), existing tables / saved layers
//   Right: CRS candidates (only when the file does not decide it). Choosing a candidate does not confirm it; "Confirm this CRS" confirms and closes (the warning in the list turns into a check)

const styles = {
    paper: {
        height: "88vh",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
    },
    head: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        padding: "0.5rem 0.5rem 0.5rem 1rem",
    },
    body: {
        flex: 1,
        minHeight: 0,
        display: "flex",
    },
    map: {
        position: "relative",
        flex: 1,
        minWidth: 0,
    },
    side: {
        width: "360px",
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
    },
    sideBody: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        padding: "0.75rem 1rem",
    },
    sideFoot: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.75rem 1rem",
    },
} satisfies StyleSet

/** One line for the CRS state of the file being shown (the Position row on the right and the header of the map dialog) */
export const SridStatusLine = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const status = s.sridStatus
    if (!status) { return null }
    const tone = status.kind === "probing" ? "text.secondary" : ["confirm", "undecided"].includes(status.kind) ? "warning.main" : "success.main"
    return (
        <Typography variant="body2" sx={{ color: tone, fontWeight: 500 }}>
            {L.pane.position[status.kind].replace("{name}", status.srid ? SridLabel(L, status.srid) : "")}
        </Typography>
    )
}

export const MapDialog = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const D = L.map_dialog
        // Other files are overlaid only when the user chooses them (overlaying by default would be confused with the data to import). The set of input names
    const [shownOthers, setShownOthers] = useState<Set<string>>(new Set())
    const [othersMenu, setOthersMenu] = useState<HTMLElement | null>(null)
    const others = useMemo(() => {
        const features = s.overlayFiles.flatMap(f => f.features && shownOthers.has(f.input) ? f.features.fc.features : [])
        return features.length ? { type: "FeatureCollection" as const, features } : null
    }, [s.overlayFiles, shownOthers])
        // On a narrow width it fills the screen, with the CRS choice stacked under the map
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("md"))
    const { preview, form } = s
    if (!preview || !form) { return null }
    const g = form.geometry
    const candidates = !form.reference && g.mode !== "none" ? s.assist.candidates : null
        // The CRS decided from the file (can be chosen again; saved when confirmed)
    const fileSrid = !form.reference && g.mode === "native" ? s.fileSrid.srid : null
        // A candidate chosen on the map is not a confirmation (the button confirms)
    const select = (patch: Partial<typeof g>) => s.update(f => ({ ...f, geometry: { ...f.geometry, ...patch, sridConfirmed: false } }))
    const labels = s.multiInputs ? new Map(s.multiInputs.inputs.map(i => [i.name, i.label])) : null
    return (
        <Dialog open={s.mapOpen} onClose={s.closeMap} fullWidth maxWidth="xl" fullScreen={narrow} slotProps={{ paper: { style: narrow ? { ...styles.paper, height: "100%" } : styles.paper } }} aria-labelledby="import-map-dialog-title">
            <Box style={styles.head} sx={{ borderBottom: 1, borderColor: "divider", flexWrap: narrow ? "wrap" : undefined }}>
                <Typography id="import-map-dialog-title" variant="subtitle1" sx={{ fontWeight: 700, flexShrink: 0 }}>{D.title}</Typography>
                {/* What is chosen on the map is the CRS (SRID). The file is not switched here (the open file is what is looked at) */}
                <Typography variant="body2" noWrap sx={{ fontWeight: 600, fontFamily: "monospace", flexShrink: 0, maxWidth: "16rem" }} title={s.previewing ?? preview.file.name}>
                    {(s.previewing && labels?.get(s.previewing)) ?? s.previewing ?? preview.file.name}
                </Typography>
                <Box sx={{ flex: 1, minWidth: 0 }}><SridStatusLine s={s} /></Box>
                {s.listMode && s.overlayFiles.length > 0 && <OthersMenu s={s} shown={shownOthers} setShown={setShownOthers} anchor={othersMenu} setAnchor={setOthersMenu} />}
                <IconButton onClick={s.closeMap} aria-label={D.close} sx={{ flexShrink: 0 }}><Icon.Close /></IconButton>
            </Box>
            <Box style={styles.body} sx={narrow ? { flexDirection: "column" } : undefined}>
                <Box style={styles.map}>
                    <ImportMap
                        preview={preview}
                        features={s.assist.features}
                        ghosts={s.ghosts}
                        ghostOutline
                        others={others}
                        notices={others ? [...s.notices, D.others_note] : s.notices}
                        loading={s.reading || s.assist.featuresLoading}
                                                // The view is fitted only when a file is opened (switching the SRID does not move the current view)
                        fitKey={s.previewing ?? preview.file.name}
                    />
                </Box>
                {(candidates || fileSrid) && (
                    <Box style={narrow ? { ...styles.side, width: "100%", maxHeight: "50%" } : styles.side} sx={{ [narrow ? "borderTop" : "borderLeft"]: 1, borderColor: "divider", bgcolor: "background.paper" }}>
                        <Box style={styles.sideBody}>
                            <Typography variant="subtitle2">{D.resolve_title}</Typography>
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>{D.resolve_hint}</Typography>
                            {/* CRS hint: the CRS of the other files of the same import. A guide only, never decided automatically */}
                            {s.sridHints.length > 0 && (
                                <Alert severity="info" sx={{ py: 0 }}>
                                    <Typography variant="caption">
                                        {D.srid_hint.replace("{list}", s.sridHints.map(h => D.srid_hint_item.replace("{srid}", String(h.srid)).replace("{inputs}", h.inputs.join(L.list_separator))).join(L.group_separator))}
                                    </Typography>
                                </Alert>
                            )}
                            {fileSrid && (
                                <Alert
                                    severity={g.srid ? "warning" : "success"}
                                    sx={{ py: 0 }}
                                    action={g.srid ? <Button size="small" onClick={() => select({ srid: "" })}>{D.reset_file}</Button> : undefined}
                                >
                                    <Typography variant="caption">{D.file_srid.replace("{name}", SridLabel(L, fileSrid))}</Typography>
                                </Alert>
                            )}
                            {/* The explanation of the gray dashed line goes in the note under the map. If it is still the file's value, it is shown as if the candidate of the file's value were chosen */}
                            {candidates && <CandidateList geometry={!g.srid && fileSrid ? { ...g, srid: String(fileSrid) } : g} setGeometry={select} candidates={candidates} hint="" />}
                            <SridField value={g.srid} onChange={srid => select({ srid })} label={D.search} />
                        </Box>
                        <Box style={styles.sideFoot} sx={{ borderTop: 1, borderColor: "divider" }}>
                            <Typography variant="caption" sx={{ flex: 1, color: s.confirmNeeded ? "warning.main" : "text.secondary" }}>
                                {s.confirmNeeded ? D.must_confirm : s.fileSridPending ? D.pending_save : g.sridConfirmed ? D.confirmed : ""}
                            </Typography>
                            <Button variant="contained" disabled={!g.srid && !fileSrid} onClick={s.confirmSrid}>{D.confirm}</Button>
                        </Box>
                    </Box>
                )}
            </Box>
        </Dialog>
    )
}

/**
  * Choice of other files to overlay. They are read in the background while the dialog is open, and can be chosen once read.
  * Those that cannot be chosen are grayed, with the reason (loading, position not decided, could not be read) in the tooltip
 */
const OthersMenu = ({ s, shown, setShown, anchor, setAnchor }: {
    s: ImportState, shown: Set<string>, setShown: (v: Set<string>) => void, anchor: HTMLElement | null, setAnchor: (v: HTMLElement | null) => void,
}) => {
    const D = useImportLocale().map_dialog
    const ready = s.overlayFiles.filter(f => f.state === "ready")
    const count = ready.filter(f => shown.has(f.input)).length
    const allShown = ready.length > 0 && count === ready.length
    const toggle = (input: string) => setShown(new Set(shown.has(input) ? [...shown].filter(i => i !== input) : [...shown, input]))
    return (
        <>
            <Button size="small" startIcon={<Icon.Layer />} onClick={e => setAnchor(e.currentTarget)} sx={{ flexShrink: 0 }} aria-haspopup="menu">
                {count ? D.others_count.replace("{n}", String(count)) : D.others}
            </Button>
            <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)} slotProps={{ paper: { sx: { maxHeight: "60vh", maxWidth: "26rem" } } }}>
                <MenuItem dense disabled={!ready.length} onClick={() => setShown(new Set(allShown ? [] : ready.map(f => f.input)))}>
                    <ListItemIcon><Checkbox size="small" edge="start" checked={allShown} indeterminate={count > 0 && !allShown} tabIndex={-1} disableRipple /></ListItemIcon>
                    <ListItemText primary={D.others_all} />
                </MenuItem>
                {s.overlayFiles.map(f => {
                    const item = (
                        <MenuItem key={f.input} dense disabled={f.state !== "ready"} onClick={() => toggle(f.input)}>
                            <ListItemIcon>
                                {f.state === "loading"
                                    ? <CircularProgress size={16} sx={{ ml: 0.25 }} />
                                    : <Checkbox size="small" edge="start" checked={shown.has(f.input) && f.state === "ready"} tabIndex={-1} disableRipple />}
                            </ListItemIcon>
                            <ListItemText primary={f.label} slotProps={{ primary: { noWrap: true, sx: { fontFamily: "monospace" } } }} />
                        </MenuItem>
                    )
                                        // A disabled item gets no pointer events, so the tooltip is attached to the outer element
                    return f.state === "ready" ? item : (
                        <Tooltip key={f.input} title={D.others_reason[f.state]} placement="left">
                            <Box>{item}</Box>
                        </Tooltip>
                    )
                })}
            </Menu>
        </>
    )
}
