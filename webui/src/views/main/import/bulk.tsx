import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogTitle, FormControlLabel, IconButton, MenuItem, Paper, Snackbar, TextField, Tooltip, Typography,
} from "@mui/material"
import _ from "ansuko"
import { type ReactNode, useState } from "react"
import { HasNonAscii } from "./auto_translate"
import { SridField } from "./geometry_settings"
import { InputReadKeysOf } from "./multi_plan"
import { ParseSrid, SridLabel } from "./plan"
import { PREVIEW_ENCODINGS } from "./preview"
import type { ImportState } from "./use_import_state"

// Bulk settings for step 3 (deciding the destination): "Bulk settings | Exclude from import" in the heading bar, and a panel from the right that covers the destinations.
// Only items that can be changed: table settings (destination table, convert to lat/lon, lowercase column names, keep original names) and file settings (encoding, CRS for files without .prj).
// Table settings apply to every table the selected files go into (the two column-name options are also per table). "Translate to English (AI)" for column names
// uses the bulk translation of names only, and is kept per table.

const styles = {
    panel: {
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        zIndex: 5,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
    },
    head: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.5rem 0.75rem 0.5rem 1rem",
    },
    body: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        padding: "1rem 1.5rem 2rem",
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
    row: {
        display: "grid",
        gridTemplateColumns: "minmax(7rem, 9rem) 1fr",
        alignItems: "start",
        gap: "1rem",
    },
    value: {
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: "0.25rem",
        minWidth: 0,
    },
} satisfies StyleSet

/** "(mixed)" / "(as detected per file)" options (do not collide with encoding or SRID values) */
const KEEP = "\u0000keep"
/** "More..." for the CRS */
const MORE = "\u0000more"
/** How many of the remaining file names to list (more are shown as "N more files") */
const REMAIN_NAMES = 2

/** How long to keep "Undo" after excluding from import */
const UNDO_MS = 8000

/** Request to exclude from import (removes inputs; done is called after removing: clears the selection and closes the panel) */
export interface ExcludeRequest {
    inputs: string[]
    done?: () => void
}

/**
 * Exclude from import: asks in a confirmation dialog, removes, then shows a snackbar with "Undo" (so that it does not disappear in an instant, which feels scary).
 * The caller owns request and clears it with onSettled once answered (the Snackbar state stays here)
 */
export const ExcludeConfirm = ({ s, request, onSettled }: { s: ImportState, request: ExcludeRequest | null, onSettled: () => void }) => {
    const P = useImportLocale().steps.bulk
    const [undo, setUndo] = useState<string[] | null>(null)
    const labelOf = (input: string) => s.multiInputs?.inputs.find(i => i.name === input)?.label ?? input
    const textOf = (inputs: string[], one: string, many: string) => inputs.length === 1 ? one.replace("{name}", labelOf(inputs[0])) : FormatText(many, { n: inputs.length })
    const confirm = () => {
        if (!request) { return }
        s.checkInputs(request.inputs, false)
        request.done?.()
        setUndo(request.inputs)
        onSettled()
    }
    return (
        <>
            <Dialog open={!!request} onClose={onSettled} maxWidth="xs" fullWidth>
                {request && <DialogTitle variant="body1" sx={{ overflowWrap: "anywhere" }}>{textOf(request.inputs, P.exclude_confirm_one, P.exclude_confirm)}</DialogTitle>}
                <DialogActions>
                    <Button onClick={onSettled}>{P.cancel}</Button>
                    <Button variant="contained" onClick={confirm} autoFocus>{P.remove}</Button>
                </DialogActions>
            </Dialog>
            <Snackbar
                open={!!undo}
                autoHideDuration={UNDO_MS}
                onClose={(_e, reason) => { if (reason !== "clickaway") { setUndo(null) } }}
                anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
                sx={{ bottom: { xs: 120, sm: 96 } }}
                message={undo ? textOf(undo, P.excluded_one, P.excluded) : ""}
                action={<Button color="inherit" size="small" onClick={() => { if (undo) { s.checkInputs(undo, true) } setUndo(null) }}>{P.undo}</Button>}
            />
        </>
    )
}

/** Bulk actions in the heading bar: with 2 or more, "Bulk settings | Exclude from import"; with 1, only "Exclude from import" (onOpen is null) */
export const BulkActions = ({ onOpen, onRemove }: { onOpen: (() => void) | null, onRemove: () => void }) => {
    const P = useImportLocale().steps.bulk
    return (
        <>
            <Typography component="span" sx={{ opacity: 0.5 }} aria-hidden>|</Typography>
            {onOpen && <Button size="small" onClick={onOpen}>{P.settings}</Button>}
            <Button size="small" onClick={onRemove}>{P.remove}</Button>
        </>
    )
}

/**
 * Bulk settings panel. inputs are the selected files (to be imported). With different destinations it shows "(mixed: shelter, road)" and "Make it one..." (onGather: the destination dialog);
 * if only some files of the same destination are selected, "2025/shelter.shp stays in shelter.". No intro text at the top
 */
export const BulkPanel = ({ s, inputs, narrow, onClose, onGather }: {
    s: ImportState, inputs: string[], narrow: boolean, onClose: () => void, onGather: (tableId: string) => void,
}) => {
    const L = useImportLocale()
    const P = L.steps.bulk
    const rows = s.multi?.rows.filter(r => inputs.includes(r.input)) ?? []
    const groups = s.listGroups.filter(g => rows.some(r => r.tableId === g.key))
    if (!rows.length || !groups.length) { return null }
    const ids = groups.map(g => g.key)
    const labelOf = (input: string) => s.multiInputs?.inputs.find(i => i.name === input)?.label ?? input
    const qualified = (g: typeof groups[number]) => `${g.schema}.${g.table}`
        // Files that remain when only some of the same destination are selected
    const remains = groups.flatMap(g => {
        const rest = g.rows.filter(x => x.row.checked && !inputs.includes(x.row.input)).map(x => labelOf(x.row.input))
        if (!rest.length) { return [] }
        const files = rest.length <= REMAIN_NAMES ? rest.join(L.list_separator) : FormatText(P.remain_more, { file: rest[0], n: rest.length - 1 })
        return [P.remain.replace("{files}", files).replace("{table}", g.table)]
    })
    return (
        <Paper elevation={8} square style={styles.panel} sx={{ width: narrow ? "100%" : "min(760px, 62%)", bgcolor: "background.paper" }} role="dialog" aria-label={P.title.replace("{n}", String(inputs.length))}>
            <Box style={styles.head} sx={{ borderBottom: 1, borderColor: "divider" }}>
                <Typography variant="subtitle1" sx={{ fontWeight: 700, flex: 1, minWidth: 0 }}>{P.title.replace("{n}", String(inputs.length))}</Typography>
                <Tooltip title={P.close}><IconButton onClick={onClose} aria-label={P.close}><Icon.Close /></IconButton></Tooltip>
            </Box>
            <Box style={styles.body}>
                <Head text={P.table_head} />
                <Row label={P.dest}>
                    <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
                        <Typography variant="body2" sx={groups.length > 1 ? { color: "text.secondary" } : { fontFamily: "monospace", fontWeight: 700 }}>
                            {groups.length > 1 ? P.mixed.replace("{list}", groups.map(g => g.table).join(L.list_separator)) : qualified(groups[0])}
                        </Typography>
                        <Button size="small" variant="outlined" onClick={() => onGather(rows[0].tableId)}>{P.gather}</Button>
                    </Box>
                    {remains.length > 0 && <Typography variant="caption" sx={{ color: "text.secondary" }}>{remains.join("")}</Typography>}
                </Row>
                <To4326Row s={s} groups={groups} inputs={inputs} />
                <Row label={P.names}>
                    <MixedCheck label={L.fields.snake} values={ids.map(s.snakeOf)} onChange={v => s.setTablesNaming(ids, { snake: v })} />
                    <MixedCheck label={L.fields.keep_labels} values={ids.map(s.keepLabelsOf)} onChange={v => s.setTablesNaming(ids, { keepLabels: v })} />
                    <TranslateButton s={s} groups={groups} />
                </Row>
                <FileRows s={s} inputs={inputs} />
            </Box>
        </Paper>
    )
}

/**
 * "Translate to English (AI)" for column names: only when AI is available and the new tables the selected files go into (those lowercasing column names; the translation is applied only then)
 * have Japanese column names. Sent as soon as it is pressed
 */
const TranslateButton = ({ s, groups }: { s: ImportState, groups: ImportState["listGroups"] }) => {
    const P = useImportLocale().steps.bulk
    const [busy, setBusy] = useState(false)
    const [failed, setFailed] = useState(false)
    const ids = groups.filter(g => g.dest === "new" && s.snakeOf(g.key)
        && g.rows.some(x => x.row.checked && s.prereadFactsOf(x.row.input)?.columns.some(c => HasNonAscii(c.name)))).map(g => g.key)
    if (!s.targets.data?.ai?.enabled || !ids.length) { return null }
    const run = async () => {
        setBusy(true)
        setFailed(false)
        const ok = await s.translateTablesColumns(ids)
        setBusy(false)
        setFailed(!ok)
    }
    return (
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            <Button size="small" startIcon={<Icon.AI fontSize="small" />} disabled={busy} onClick={() => void run()}>{P.translate}</Button>
            {busy && <CircularProgress size={14} />}
            {failed && <Typography variant="caption" sx={{ color: "error.main" }}>{P.translate_failed}</Typography>}
        </Box>
    )
}

const Head = ({ text }: { text: string }) => (
    <Typography variant="caption" sx={{ fontWeight: 700, color: "text.secondary", mt: 1 }}>{text}</Typography>
)

const Row = ({ label, note, children }: { label: string, note?: string, children: ReactNode }) => (
    <Box style={styles.row}>
        <Box>
            <Typography variant="body2" sx={{ pt: 0.75 }}>{label}</Typography>
            {note && <Typography variant="caption" sx={{ color: "text.secondary" }}>{note}</Typography>}
        </Box>
        <Box style={styles.value}>{children}</Box>
    </Box>
)

/** One checkbox for a per-table boolean (indeterminate when they differ; pressing turns all on) */
const MixedCheck = ({ label, values, onChange }: { label: string, values: boolean[], onChange: (v: boolean) => void }) => {
    const all = values.every(Boolean)
    const some = values.some(Boolean)
    return (
        <FormControlLabel
            sx={{ m: 0 }}
            control={<Checkbox size="small" checked={all} indeterminate={some && !all} onChange={() => onChange(!all)} />}
            label={<Typography variant="body2">{label}</Typography>}
        />
    )
}

/**
 * Convert to lat/lon (table setting): only for new tables with a position (an existing table uses that table's SRID). Shows "(mixed)" when tables differ
 */
const To4326Row = ({ s, groups, inputs }: { s: ImportState, groups: ImportState["listGroups"], inputs: string[] }) => {
    const P = useImportLocale().steps.bulk
    const targets = groups.flatMap(g => {
        const input = g.rows.find(x => inputs.includes(x.row.input))?.row.input
        const geometry = input ? s.destFormOf(input)?.geometry : null
        return g.dest === "new" && geometry && geometry.mode !== "none" ? [{ id: g.key, on: !!geometry.to4326 }] : []
    })
    if (!targets.length) { return null }
    const value = targets.every(t => t.on) ? "on" : targets.every(t => !t.on) ? "off" : KEEP
    return (
        <Row label={P.to4326}>
            <TextField select size="small" value={value} onChange={e => s.setTablesTo4326(targets.map(t => t.id), e.target.value === "on")} sx={{ minWidth: "16rem" }}>
                {value === KEEP && <MenuItem value={KEEP} dense disabled>{P.mixed_value}</MenuItem>}
                <MenuItem value="on" dense>{P.to4326_on}</MenuItem>
                <MenuItem value="off" dense>{P.to4326_off}</MenuItem>
            </TextField>
        </Row>
    )
}

/** File settings: encoding (only formats that have one) and CRS (only files without .prj) */
const FileRows = ({ s, inputs }: { s: ImportState, inputs: string[] }) => {
    const L = useImportLocale()
    const P = L.steps.bulk
    const [more, setMore] = useState(false)
    const format = s.base?.format
    const rows = s.multi?.rows.filter(r => inputs.includes(r.input)) ?? []
        // Encoding: what was decided per file (that value if all agree). The detection is the decided value, the table setting or the preread's detection
    const encodings = format && InputReadKeysOf(format).includes("encoding") ? rows.map(r => ({ set: r.reads?.encoding ?? null, seen: s.fileFixOf(r.input).encoding ?? s.prereadFactsOf(r.input)?.encoding?.encoding ?? null })) : null
    const encodingValue = encodings && encodings.every(e => e.set && e.set === encodings[0].set) ? encodings[0].set! : KEEP
        // CRS: what could not be told from the file (no .prj; the preread's recommendation or the decided one)
    const srids = s.listGroups.flatMap(g => g.rows).filter(x => inputs.includes(x.row.input) && x.srid.state === "unknown")
    const confirmed = srids.map(x => x.row.sridConfirmed ? ParseSrid(x.row.srid) : null)
    const sridValue = confirmed.length && confirmed.every(v => v !== null && v === confirmed[0]) ? String(confirmed[0]) : KEEP
    const candidates = _.uniq(srids.flatMap(x => x.srid.state === "unknown" && x.srid.srid ? [x.srid.srid] : []).concat(sridValue !== KEEP ? [Number(sridValue)] : []))
    const confirmSrid = (srid: number | null) => {
        const t = srids.map(x => x.row.input)
        if (srid && t.length) { s.confirmFileSrid(t[0], srid, t.slice(1)) }
    }
    if (!encodings && !srids.length) { return null }
    return (
        <>
            <Head text={P.file_head} />
            {encodings && (
                <Row label={P.encoding}>
                    <TextField select size="small" value={encodingValue} onChange={e => s.setInputsEncoding(inputs, e.target.value === KEEP ? null : e.target.value)} sx={{ minWidth: "16rem" }}>
                        <MenuItem value={KEEP} dense>{_.uniq(encodings.map(e => e.seen)).length > 1 ? P.keep_mixed : P.keep}</MenuItem>
                        {PREVIEW_ENCODINGS.map(e => <MenuItem key={e} value={e} dense>{e}</MenuItem>)}
                    </TextField>
                </Row>
            )}
            {srids.length > 0 && (
                <Row label={P.srid} note={P.srid_note}>
                    <TextField
                        select
                        size="small"
                        value={more ? MORE : sridValue}
                        onChange={e => { if (e.target.value === MORE) { setMore(true); return } setMore(false); confirmSrid(ParseSrid(e.target.value)) }}
                        sx={{ minWidth: "16rem" }}
                    >
                        <MenuItem value={KEEP} dense disabled={sridValue !== KEEP}>{P.keep}</MenuItem>
                        {candidates.map(c => <MenuItem key={c} value={String(c)} dense>{SridLabel(L, c)}</MenuItem>)}
                        <MenuItem value={MORE} dense>{P.srid_more}</MenuItem>
                    </TextField>
                    {more && <Box sx={{ width: "100%", maxWidth: "28rem" }}><SridField value="" onChange={v => { const n = ParseSrid(v); if (n) { setMore(false); confirmSrid(n) } }} /></Box>}
                </Row>
            )}
        </>
    )
}
