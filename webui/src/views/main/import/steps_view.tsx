import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, ButtonBase, Checkbox, Chip, CircularProgress, FormControlLabel, LinearProgress, Link, MenuItem, Paper, Snackbar, Table, TableBody, TableCell, TableContainer,
    TableHead, TableRow, TextField, type Theme, Tooltip, Typography, useMediaQuery, useTheme,
} from "@mui/material"
import _ from "ansuko"
import { ScenarioTitle } from "kazamap-shared/ingest/scenarios"
import { ImportSeriesRulesSchema } from "kazamap-shared/ingest/series"
import { type ScoredSridCandidate, SridCandidateKey } from "kazamap-shared/ingest/srid"
import { DefsWithPackOf, Packs, TableReaderOf } from "kazamap-shared/plugin/registry"
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { FormatBytes } from "../common/format_bytes"
import { ImportMap } from "./import_map"
import { ApplyGuess, EffectiveSwap, PackText, ParseSrid, RegionName, SridLabel } from "./plan"
import { type PrereadInput, PrereadSampleOf, type PrereadSnapshot } from "./preread"
import {
    CollectFileIssues, type FileFix, FileFolds, type FileFold, type FileIssue, type FileNeed, type FileState, IMPORT_STEPS, type ImportStep,
    IsSelectableFile, NextOpenFile, PrereadFileStatus, type PrereadScenarios, SameJudgementFiles, SkipsFileStep, StepIndex, ToggleFileSelection,
} from "./steps"
import type { ImportState } from "./use_import_state"
import { Paren } from "@_locales/punct"

// Screens of the import steps: the step list (ImportStepper), step 1 preread (preread progress) and step 2 file selection (folding switch).
// Step 3 (destination) is detail_view.tsx (it lends the parts for re-editing a file's detail: FileReedit, the former missing-information parts), and step 4 (done) is the result screen.
// Step calculations are in steps.ts, and the state (step, fileSelection) in use_import_state.ts.

const styles = {
    stepperRow: {
        display: "flex",
        alignItems: "center",
        paddingRight: "0.75rem",
    },
    stepper: {
        flex: 1,
        minWidth: 0,
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        padding: "0.375rem 0.75rem",
        overflowX: "auto",
    },
    /** On a narrow screen (375 etc.) squeeze so that the 4 steps and the sending marker fit on one line */
    stepperNarrow: {
        padding: "0.375rem 0.5rem",
        gap: "0.125rem",
    },
    step: {
        display: "flex",
        alignItems: "center",
        gap: "0.375rem",
        padding: "0.25rem 0.625rem",
        borderRadius: "999px",
        flexShrink: 0,
    },
    stepNarrow: {
        padding: "0.25rem 0.375rem",
    },
    send: {
        paddingLeft: "0.25rem",
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        flexShrink: 0,
    },
    sendBar: {
        width: "64px",
        height: "4px",
        borderRadius: "2px",
    },
    num: {
        width: "1.375rem",
        height: "1.375rem",
        borderRadius: "50%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: "0.75rem",
        fontWeight: 700,
    },
    pane: {
        maxWidth: "880px",
        margin: "0 auto",
        padding: "1.25rem 1rem 0",
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        minHeight: "100%",
    },
    head: {
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "space-between",
        gap: "0.75rem",
        flexWrap: "wrap",
    },
    list: {
        display: "flex",
        flexDirection: "column",
        gap: "0.375rem",
    },
    row: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.375rem 0.75rem 0.375rem 0.25rem",
        borderRadius: "10px",
    },
    rowMain: {
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        gap: "0.125rem",
    },
    rowName: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        flexWrap: "wrap",
        minWidth: 0,
    },
    rowSide: {
        textAlign: "right",
        flexShrink: 0,
    },
    foldHead: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        flex: 1,
        minWidth: 0,
        justifyContent: "flex-start",
        textAlign: "left",
        padding: "0.125rem 0.25rem",
        borderRadius: "6px",
    },
    foldBody: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
        padding: "0 0 0.375rem 1.75rem",
    },
    fixPanes: {
        display: "flex",
        gap: "0.75rem",
        alignItems: "stretch",
        minHeight: 0,
    },
    fixList: {
        width: "300px",
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        gap: "0.375rem",
    },
    fixListNarrow: {
        display: "flex",
        flexDirection: "column",
        gap: "0.375rem",
    },
    fixItem: {
        display: "flex",
        flexDirection: "column",
        alignItems: "stretch",
        gap: "0.25rem",
        padding: "0.5rem 0.625rem",
        borderRadius: "10px",
    },
    fixDetail: {
        flex: 1,
        minWidth: 0,
        display: "flex",
    },
    fixDetailBody: {
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        padding: "0.875rem 1rem",
    },
    fixSection: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    sectionHead: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        flexWrap: "wrap",
    },
    chips: {
        display: "flex",
        alignItems: "center",
        gap: "0.375rem",
        flexWrap: "wrap",
    },
    band: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.5rem",
        padding: "0.25rem 0.625rem",
        borderRadius: "6px",
    },
    legend: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        flexWrap: "wrap",
    },
    confirmBar: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        flexWrap: "wrap",
        paddingTop: "0.75rem",
    },
    footer: {
        position: "sticky",
        bottom: 0,
        // Above the step 3 map button (zIndex 2)
        zIndex: 3,
        marginTop: "auto",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.75rem",
        padding: "0.75rem 0",
    },
} satisfies StyleSet


/**
 * The step list: for a single non-zip file, step 2 is shown faintly as "1 file" and cannot be pressed. Finished or reached steps can be pressed to go back.
 * importId: the job being viewed (step 5: whether the result / job screen is shown, which is not a step state)
 */
export const ImportStepper = ({ s, importId }: { s: ImportState, importId: string | null }) => {
    const L = useImportLocale()
    const S = L.steps
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("md"))
    const shown: ImportStep = s.batch || importId ? "done" : s.step
    const skipFiles = !!s.preview && SkipsFileStep(s.preview.file)
    const go = (step: ImportStep) => {
        // Step 5 views the previous result (from step 4)
        if (step === "done") { s.showResults(); return }
        // When returning from step 5, close the result screen (for a list, the same as "Back to step 4"; for one job, the same as "Fix settings")
        if (s.batch) { s.backToSettings() }
        if (importId) { s.setImportId(null) }
        s.goStep(step)
    }
    return (
        <Box style={styles.stepperRow} sx={{ borderBottom: 1, borderColor: "divider", bgcolor: "background.paper" }}>
            <Box component="nav" aria-label={S.nav_label} style={narrow ? { ...styles.stepper, ...styles.stepperNarrow } : styles.stepper}>
                {IMPORT_STEPS.map((step, k) => {
                    const current = step === shown
                    const skipped = skipFiles && step === "files"
                    const done = k < StepIndex(shown) || skipped
                    // Step 5 can be reached only after importing (after going back to step 4, view the previous result)
                    const can = !current && !skipped && (step === "done" ? s.hasResults : k <= StepIndex(s.reachedStep) || shown === "done")
                    const label = S.names[step]
                    const body = (
                        <>
                            <Box component="span" style={styles.num} sx={{
                                bgcolor: current ? "primary.main" : done ? "success.main" : "action.selected",
                                color: current || done ? "primary.contrastText" : "text.secondary",
                            }}>{done ? "✓" : k + 1}</Box>
                            {(!narrow || current) && <Typography component="span" variant="body2" sx={{ fontWeight: current ? 700 : 500, color: current ? "text.primary" : "text.secondary" }}>{label}</Typography>}
                        </>
                    )
                    const stepStyle = narrow ? { ...styles.step, ...styles.stepNarrow } : styles.step
                    return (
                        <Fragment key={step}>
                            {k > 0 && <Icon.Forward fontSize="small" sx={{ color: "text.disabled", flexShrink: 0 }} />}
                            {can
                                ? <Tooltip title={narrow ? label : ""}><ButtonBase style={stepStyle} sx={{ "&:hover, &.Mui-focusVisible": { bgcolor: "action.hover" } }} onClick={() => go(step)} aria-label={label}>{body}</ButtonBase></Tooltip>
                                : <Tooltip title={skipped ? S.skipped_single_file : narrow ? label : ""}><Box style={stepStyle} sx={{ opacity: skipped ? 0.45 : 1 }} aria-current={current ? "step" : undefined} aria-label={skipped ? `${label}${Paren(S.skipped_single_file)}` : label}>{body}</Box></Tooltip>}
                        </Fragment>
                    )
                })}
            </Box>
            <SendStatus s={s} narrow={narrow} />
            {/* The assist hints could not be fetched (continues with the preread values) */}
            <Snackbar open={s.hintNotice} message={L.steps.send.hint_failed} autoHideDuration={5000} onClose={s.closeHintNotice} anchorOrigin={{ vertical: "bottom", horizontal: "left" }} />
        </Box>
    )
}

/** How sending is shown on the right of the header: progress of sending, in the background after step 2, only the entries the selected files need (small) */
const SendStatus = ({ s, narrow }: { s: ImportState, narrow: boolean }) => {
    const L = useImportLocale()
    const S = L.steps.send
    const p = s.sendProgress
    if (!p || p.total === 0) { return null }
    const percent = Math.floor(p.sent / p.total * 100)
    const [icon, text, tip, color] = p.failed ? [<Icon.SendFailed key="i" fontSize="small" />, S.failed, S.tooltip_failed, "warning.main"]
        : p.sending ? [<Icon.DropFile key="i" fontSize="small" />, S.sending.replace("{percent}", String(percent)), S.tooltip.replace("{sent}", FormatBytes(p.sent)).replace("{total}", FormatBytes(p.total)), "text.secondary"]
            : [<Icon.Sent key="i" fontSize="small" />, S.sent, S.tooltip_sent.replace("{total}", FormatBytes(p.total)), "success.main"]
    return (
        <Tooltip title={tip} slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}>
            <Box role="status" style={styles.send} sx={{ color }}>
                {icon}
                {(!narrow || p.sending) && <Typography component="span" variant="caption" sx={{ whiteSpace: "nowrap" }}>{narrow ? `${percent}%` : text}</Typography>}
                {/* Progress bar (only while sending) */}
                {p.sending && <LinearProgress variant="determinate" value={percent} style={narrow ? { ...styles.sendBar, width: "40px" } : styles.sendBar} aria-hidden />}
            </Box>
        </Tooltip>
    )
}

/** "Back" and "Next" under the steps */
const StepFooter = ({ back, next }: { back?: { label: string, onClick: () => void }, next: { label: string, onClick: () => void, disabled?: boolean, note?: string } }) => (
    <Box style={styles.footer} sx={{ borderTop: 1, borderColor: "divider", bgcolor: "background.default" }}>
        {back ? <Button onClick={back.onClick}>{back.label}</Button> : <span />}
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            {next.note && <Typography variant="caption" sx={{ color: "text.secondary" }}>{next.note}</Typography>}
            {/* data-tour is targeted by the guide's screenshots (docs-site/scripts/shots/list.mts) */}
            <Button variant="contained" disabled={next.disabled} onClick={next.onClick} data-tour="import.step.next">{next.label}</Button>
        </Box>
    </Box>
)

/** Format tag (a Shapefile inside a zip is "Shapefile"; for a region pack reader, the pack's name) */
const useFormatLabel = () => {
    const L = useImportLocale()
    return (format: string | null) => {
        if (!format) { return null }
        if (format === "shapefile") { return L.steps.format_shapefile }
        return Object.hasOwn(L.formats, format) ? L.formats[format as keyof typeof L.formats] : PackText(L, TableReaderOf(format)?.label) || format.toUpperCase()
    }
}

/** Color of the state tag */
const stateColor = (k: FileState | FileNeed): "default" | "success" | "warning" | "error" | "info" =>
    k === "ready" ? "success" : (["encoding", "srid", "position"] as string[]).includes(k) ? "warning" : k === "failed" ? "error" : k === "reading" ? "info" : "default"

/** State tag of one file. Things to check and ready are not tags but the red/yellow counts (IssueBadges). Formats that cannot be imported say "Cannot import this format". */
const StatusChips = ({ input }: { input: PrereadInput }) => {
    const L = useImportLocale()
    const status = PrereadFileStatus(input)
    if (["needs", "ready"].includes(status.state)) { return null }
    const cannot = ["not_gis", "unsupported"].includes(status.state)
    return <Chip size="small" variant="outlined" color={cannot ? "error" : stateColor(status.state)} label={cannot ? L.steps.states.cannot : L.steps.states[status.state]} sx={{ height: 20, fontSize: "0.6875rem" }} />
}

/** Red and yellow of step 2 (what preread found: undecided encoding is red; CRS and position columns are yellow; same ownership as encoding and srid_unconfirmed of step 3) */
const prereadIssuesOf = (input: PrereadInput): { level: "stop" | "warn" }[] =>
    PrereadFileStatus(input).needs.map(need => ({ level: need === "encoding" ? "stop" as const : "warn" as const }))

/** Count circle (red or yellow) */
export const CountBadge = ({ n, color, small = false }: { n: number, color: "error" | "warning", small?: boolean }) => (
    <Box component="span" sx={{
        minWidth: small ? 18 : 22, height: small ? 18 : 22, px: 0.5, borderRadius: 999, display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
        bgcolor: `${color}.main`, color: "background.paper", fontSize: small ? "0.6875rem" : "0.75rem", fontWeight: 700, lineHeight: 1,
    }}>{n}</Box>
)

/** Counts of red and yellow issues (not shown if none) */
export const IssueBadges = ({ issues, small = false }: { issues: readonly { level: "stop" | "warn" }[], small?: boolean }) => {
    const stops = issues.filter(i => i.level === "stop").length
    const warns = issues.length - stops
    if (!issues.length) { return null }
    return (
        <Box component="span" sx={{ display: "inline-flex", gap: 0.5, flexShrink: 0 }}>
            {stops > 0 && <CountBadge n={stops} color="error" small={small} />}
            {warns > 0 && <CountBadge n={warns} color="warning" small={small} />}
        </Box>
    )
}

/** File name of a path, and the folder before it */
export const SplitPath = (path: string) => {
    const i = path.lastIndexOf("/")
    return i < 0 ? { dir: "", name: path } : { dir: path.slice(0, i + 1), name: path.slice(i + 1) }
}

/** Shape, count and number of columns (only what is known) */
const useFactsText = () => {
    const L = useImportLocale()
    return (input: PrereadInput) => {
        const f = input.facts
        if (!f) { return { side: null, cols: null } }
        const side = [f.shape ? L.multi.shapes[f.shape] : null, f.rows !== null ? FormatText(L.steps.rows, { n: f.rows }) : null].filter(Boolean).join(" · ")
        return { side: side || null, cols: f.columns.length ? FormatText(L.steps.columns, { n: f.columns.length }) : null }
    }
}

/** Names of scenarios matched by preread (those of packs first) */
const useScenarioNames = () => {
    const L = useImportLocale()
    return (found: PrereadScenarios) => [...found.pack ? [ScenarioTitle(found.pack, L.pack_text_locale)] : [], ...found.users.map(r => r.title)]
}

/** "Scenario: name" of a step 2 row (when a scenario matches; usable per destination in step 3) */
const ScenarioChip = ({ found }: { found: PrereadScenarios }) => {
    const L = useImportLocale()
    const F = L.steps.files
    const names = useScenarioNames()(found)
    if (!names.length) { return null }
    const label = names.length === 1 ? FormatText(F.scenario, { title: names[0] }) : FormatText(F.scenario, { title: FormatText(F.scenario_more, { title: names[0], n: names.length - 1 }) })
    return (
        <Tooltip title={names.join(L.list_separator)}>
            <Chip size="small" color="info" variant="outlined" label={label} sx={{ height: 20, fontSize: "0.6875rem", maxWidth: 240 }} />
        </Tooltip>
    )
}

/** File row of steps 2 and 3. Without onCheck, no checkbox is shown. */
const FileRow = ({ input, checked, onCheck, dense, scenarios }: {
    input: PrereadInput, checked?: boolean, onCheck?: (on: boolean) => void, dense?: boolean, scenarios?: PrereadScenarios,
}) => {
    const L = useImportLocale()
    const formatLabel = useFormatLabel()
    const factsText = useFactsText()
    const { dir, name } = SplitPath(input.input)
    const { side, cols } = factsText(input)
    const selectable = IsSelectableFile(input)
    return (
        <Paper variant="outlined" style={styles.row} sx={{
            borderColor: checked ? "primary.main" : "divider",
            bgcolor: checked ? "action.selected" : "background.paper",
            opacity: selectable ? 1 : 0.7,
            py: dense ? 0.25 : undefined,
        }}>
            {onCheck
                ? <Checkbox size="small" checked={!!checked} disabled={!selectable} onChange={e => onCheck(e.target.checked)} slotProps={{ input: { "aria-label": L.steps.files.check.replace("{input}", input.input) } }} />
                : <Box sx={{ width: 8 }} />}
            {input.format && <Chip size="small" label={formatLabel(input.format)} sx={{ height: 20, fontSize: "0.6875rem", fontWeight: 700, flexShrink: 0 }} />}
            <Box style={styles.rowMain}>
                <Box style={styles.rowName}>
                    <Typography variant="body2" sx={{ fontFamily: "monospace", overflowWrap: "anywhere" }}>
                        {dir && <Box component="span" sx={{ color: "text.secondary" }}>{dir}</Box>}
                        <Box component="span" sx={{ fontWeight: 700 }}>{name}</Box>
                    </Typography>
                    <StatusChips input={input} />
                    {scenarios && <ScenarioChip found={scenarios} />}
                </Box>
                {cols && <Typography variant="caption" sx={{ color: "text.secondary" }}>{cols}</Typography>}
            </Box>
            <IssueBadges issues={prereadIssuesOf(input)} />
            {side && <Typography variant="caption" style={styles.rowSide} sx={{ color: "text.secondary", fontFamily: "monospace" }}>{side}</Typography>}
        </Paper>
    )
}

/** Progress of preread ("12 / 40 files judged", "3 / 300 files scored", "5 / 40 files loaded") */
const PrereadProgress = ({ snapshot }: { snapshot: PrereadSnapshot }) => {
    const L = useImportLocale()
    const D = L.steps.drop
    // During scoring and loading, count again by the number of those inputs ("3 / 300 files scored")
    const { done, total } = snapshot.phase === "scoring" && snapshot.scoring ? snapshot.scoring : snapshot.phase === "loading" && snapshot.loading ? snapshot.loading : snapshot
    const text = snapshot.finished
        ? FormatText(D.finished, { total: snapshot.total, seconds: ((snapshot.elapsed ?? 0) / 1000).toFixed(1) })
        : FormatText(snapshot.phase === "scoring" ? D.scoring : snapshot.phase === "loading" ? D.loading : D.reading, { done, total })
    const progress = total ? done / total * 100 : snapshot.finished ? 100 : 0
    return (
        <Box>
            <LinearProgress
                variant="determinate"
                value={progress}
                color={snapshot.finished ? "success" : "primary"}
            />
            <Typography variant="caption" role="status" sx={{ color: "text.secondary" }}>{text}</Typography>
        </Box>
    )
}

/** Step 1: the place to drop files (drop; the one in index.tsx; until a file is opened) and the preread progress of the opened file. When preread finishes, go to the next step (use_import_state.ts). */
export const DropStep = ({ s, drop }: { s: ImportState, drop: ReactNode }) => {
    const L = useImportLocale()
    const D = L.steps.drop
    const formatLabel = useFormatLabel()
    const snapshot = s.preread
    const file = s.preview?.file
    // Number per format of the files inside ("Shapefile 3 - CSV 1 - Other 1")
    const kinds = useMemo(() => {
        if (!snapshot) { return "" }
        const counts = _.countBy(snapshot.inputs, i => i.kind === "data" && i.format ? formatLabel(i.format) ?? "" : D.other)
        return Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(" · ")
    }, [snapshot, formatLabel, D.other])
    const next: ImportStep = file && SkipsFileStep(file) ? "dest" : "files"
    return (
        <Box style={styles.pane}>
            {/* Once a file is opened, show the preread screen (if the drop place stayed, dropping again would look like adding to what was read. For another file use "Choose another file" above) */}
            <Box>
                <Typography variant="h6">{D.title}</Typography>
                {!file && <Typography variant="body2" sx={{ color: "text.secondary" }}>{D.hint}</Typography>}
            </Box>
            {!file && drop}
            {file && (
                <Paper variant="outlined" sx={{ p: 1.5, display: "flex", flexDirection: "column", gap: 1 }}>
                    <Typography variant="body2" sx={{ fontWeight: 700, fontFamily: "monospace", overflowWrap: "anywhere" }}>{file.name}</Typography>
                    {snapshot && <Typography variant="caption" sx={{ color: "text.secondary" }}>{FormatText(D.contains, { n: snapshot.inputs.length, kinds })}</Typography>}
                    {snapshot ? <PrereadProgress snapshot={snapshot} /> : <LinearProgress />}
                    {snapshot?.finished && !s.tablesReady && <LinearProgress />}
                    {snapshot && snapshot.inputs.length > 1 && (
                        <Box style={styles.list} sx={{ maxHeight: 320, overflow: "auto" }}>
                            {snapshot.inputs.map(i => <FileRow key={i.input} input={i} dense scenarios={s.prereadScenarios.get(i.input)} />)}
                        </Box>
                    )}
                </Paper>
            )}
            {file && (
                <StepFooter next={{ label: next === "dest" ? L.steps.files.next : D.next, disabled: !snapshot?.finished || !s.tablesReady, onClick: () => s.goStep(next) }} />
            )}
        </Box>
    )
}

/**
 * Row of a series: the heading checkbox checks or unchecks all files inside (partial shows an intermediate mark and "(N will not be imported)"),
 * "> Files inside" opens them to uncheck one file at a time. Red and yellow counts on the row and the files inside. Files with problems come first.
 */
const FoldRows = ({ fold, selected, toggle, open, setOpen, scenariosOf }: {
    fold: FileFold, selected: Set<string>, toggle: (inputs: string[], on: boolean) => void, open: boolean, setOpen: (v: boolean) => void,
    scenariosOf: (input: string) => PrereadScenarios | undefined,
}) => {
    const L = useImportLocale()
    const F = L.steps.files
    const formatLabel = useFormatLabel()
    const selectable = fold.inputs.filter(IsSelectableFile).map(i => i.input)
    const n = selectable.filter(i => selected.has(i)).length
    const names = _.uniq(fold.inputs.map(i => SplitPath(i.input).name))
    const label = names.length === 1 ? names[0] : fold.label || F.root_folder
    const issues = fold.inputs.filter(i => selected.has(i.input)).flatMap(prereadIssuesOf)
    const rows = fold.inputs.filter(i => selected.has(i.input)).reduce((a, i) => a + (i.facts?.rows ?? 0), 0)
    const format = fold.inputs[0]?.format ?? null
    const inner = _.sortBy(fold.inputs, i => prereadIssuesOf(i).length ? 0 : 1)
    return (
        <Box>
            <Paper variant="outlined" style={styles.row} sx={{ borderColor: n ? "primary.main" : "divider", bgcolor: n ? "action.selected" : "background.paper" }}>
                <Checkbox
                    size="small"
                    checked={selectable.length > 0 && n === selectable.length}
                    indeterminate={n > 0 && n < selectable.length}
                    disabled={selectable.length === 0}
                    onChange={e => toggle(selectable, e.target.checked)}
                    slotProps={{ input: { "aria-label": F.check_all.replace("{label}", label) } }}
                />
                {format && <Chip size="small" label={formatLabel(format)} sx={{ height: 20, fontSize: "0.6875rem", fontWeight: 700, flexShrink: 0 }} />}
                <Box style={styles.rowMain}>
                    <Typography variant="body2" sx={{ fontFamily: "monospace", overflowWrap: "anywhere" }}>
                        <Box component="span" sx={{ fontWeight: 700 }}>{label}</Box>
                        <Box component="span" sx={{ color: "text.secondary" }}> × {FormatText(F.fold_files, { n: fold.inputs.length })}{n > 0 && n < selectable.length ? F.fold_off.replace("{n}", String(selectable.length - n)) : ""}</Box>
                        <Link component="button" variant="caption" onClick={() => setOpen(!open)} aria-expanded={open} sx={{ ml: 1, verticalAlign: "baseline" }}>{open ? F.fold_close : F.fold_open}</Link>
                    </Typography>
                </Box>
                <IssueBadges issues={issues} />
                <Typography variant="caption" style={styles.rowSide} sx={{ color: "text.secondary", fontFamily: "monospace" }}>{FormatText(L.steps.rows, { n: rows })}</Typography>
            </Paper>
            {open && (
                <Box style={styles.foldBody}>
                    {inner.map(i => <FileRow key={i.input} input={i} checked={selected.has(i.input)} onCheck={on => toggle([i.input], on)} dense scenarios={scenariosOf(i.input)} />)}
                </Box>
            )}
        </Box>
    )
}

/**
 * "Load grouping rules" of step 2 (only for this import). Choosing a JSON (ImportSeriesRulesSchema) redoes the default selection of step 2 and the first split.
 * When there are rules from a loaded file or from the scenario chosen at the entry, its name and "Remove" are shown.
 */
const SeriesRulesBar = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const R = L.steps.files.rules
    const input = useRef<HTMLInputElement>(null)
    const [error, setError] = useState<string | null>(null)
    const load = async (file: File) => {
        setError(null)
        try {
            const parsed = ImportSeriesRulesSchema.safeParse(JSON.parse(await file.text()))
            if (!parsed.success) {
                const issue = parsed.error.issues[0]
                setError(R.invalid.replace("{reason}", issue ? `${issue.path.join(".") || "/"}: ${issue.message}` : ""))
                return
            }
            s.loadSeriesRules({ rules: parsed.data, name: file.name })
        } catch (e) {
            setError(R.invalid.replace("{reason}", String((e as Error)?.message ?? e)))
        }
    }
    return (
        <Box>
            <input ref={input} type="file" accept=".json,application/json" hidden
                onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) { void load(f) } }} />
            {s.seriesRules
                ? (
                    <Alert severity="info" sx={{ py: 0 }} action={<Button size="small" color="inherit" onClick={() => s.loadSeriesRules(null)}>{R.remove}</Button>}>
                        {R.using.replace("{name}", s.seriesRules.name)}
                    </Alert>
                )
                : <Button size="small" onClick={() => input.current?.click()}>{R.load}</Button>}
            {error && <Alert severity="error" sx={{ py: 0, mt: 0.5 }} onClose={() => setError(null)}>{error}</Alert>}
        </Box>
    )
}

/** Step 2 file selection: lists everything inside a zip with checkboxes for what to import. A series is one row (the folder folding switch was removed). */
export const FilesStep = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const F = L.steps.files
    const snapshot = s.preread
    const [opened, setOpened] = useState<Record<string, boolean>>({})
    const mergeSrid = !!s.base?.geometry.to4326
    const rules = s.seriesRules?.rules ?? null
    // If fold (the default folding) of the grouping rules is folder, fold by folders inside the zip (there is no switch part)
    const folds = useMemo(() => snapshot ? FileFolds(snapshot, rules?.fold ?? "series", { mergeSrid, rules }) : [], [snapshot, mergeSrid, rules])
    if (!snapshot) { return null }
    const selection = s.fileSelection ?? []
    const selected = new Set(selection)
    const toggle = (inputs: string[], on: boolean) => s.selectFiles(ToggleFileSelection(snapshot, selection, inputs, on))
    const rows = snapshot.inputs.filter(i => selected.has(i.input)).reduce((a, i) => a + (i.facts?.rows ?? 0), 0)
    const formats = _.uniq(snapshot.inputs.filter(IsSelectableFile).map(i => i.format))
    return (
        <Box style={styles.pane}>
            <Box style={styles.head}>
                <Box>
                    <Typography variant="h6">{F.title}</Typography>
                    <Typography variant="body2" sx={{ color: "text.secondary" }}>{F.hint}</Typography>
                </Box>
                <Chip color={selection.length ? "primary" : "default"} variant="outlined" label={FormatText(F.selected, { n: selection.length, rows })} />
            </Box>
            {formats.length > 1 && <Alert severity="info" sx={{ py: 0 }}>{F.one_format}</Alert>}
            <SeriesRulesBar s={s} />
            <Box style={styles.list}>
                {folds.map(f => f.label === null && f.inputs.length === 1
                    ? <FileRow key={f.key} input={f.inputs[0]} checked={selected.has(f.inputs[0].input)} onCheck={on => toggle([f.inputs[0].input], on)} scenarios={s.prereadScenarios.get(f.inputs[0].input)} />
                    : <FoldRows key={f.key} fold={f} selected={selected} toggle={toggle} open={opened[f.key] ?? false} setOpen={v => setOpened(o => ({ ...o, [f.key]: v }))} scenariosOf={i => s.prereadScenarios.get(i)} />)}
            </Box>
            <StepFooter
                back={{ label: L.steps.back, onClick: () => s.goStep("drop") }}
                next={{ label: F.next, disabled: selection.length === 0, onClick: () => s.goStep("dest"), note: selection.length === 0 ? F.none : undefined }}
            />
        </Box>
    )
}

// Parts of the missing-information step (checking encoding, CRS, position columns). Used in the file detail of step 3 (FileReedit).
/** Number of head rows shown in the step 3 grid ("first 5 rows") */
const FIX_SAMPLE_ROWS = 5
/** Height of the step 3 map (small, always shown) */
const FIX_MAP_HEIGHT = 260
/** Colors of candidates overlaid on the step 3 map (in pressed order; the candidate the confirm button points to uses the theme's primary color) */
const OVERLAY_COLORS = ["#e65100", "#6a1b9a", "#00838f", "#c2185b", "#558b2f", "#5d4037"]
/** Color of other files overlaid on the step 3 map */
const OTHERS_COLOR = "#546e7a"
/** A score at or above this means "read correctly" (same as the lower bound of preread confidence) */
const ENCODING_OK_SCORE = 0.9
/** Number of CRS candidate chips (same as the candidate list of the map dialog) */
const SRID_CHIPS = 6
/** If the ratio inside the region's range is at or above this, the CRS bar gets the "looks right" color */
const SRID_OK_IN_REGION = 0.9

/** Name of a pack (id -> name in the screen locale; the id if not found) */
const usePackName = () => {
    const L = useImportLocale()
    return (id: string) => { const p = Packs().find(x => x.manifest.id === id); return p ? L.with_detail.replace("{text}", PackText(L, p.manifest.name)).replace("{detail}", id) : id }
}

/** Grid of the head rows (encoding check of step 3, sample of a file with nothing missing, source data of the detail panel) */
export const SampleGrid = ({ columns, rows }: { columns: string[], rows: (string | null)[][] }) => (
    <TableContainer component={Paper} variant="outlined" sx={{ maxHeight: 220 }}>
        <Table size="small" stickyHeader>
            <TableHead>
                <TableRow>
                    <TableCell sx={{ width: 36, color: "text.secondary" }}>#</TableCell>
                    {columns.map((c, j) => <TableCell key={j} sx={{ fontWeight: 700, whiteSpace: "nowrap" }}>{c}</TableCell>)}
                </TableRow>
            </TableHead>
            <TableBody>
                {rows.map((r, i) => (
                    <TableRow key={i}>
                        <TableCell sx={{ color: "text.secondary", fontFamily: "monospace" }}>{i + 1}</TableCell>
                        {columns.map((_c, j) => (
                            <TableCell key={j} sx={{ whiteSpace: "nowrap", maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", color: r[j] === null ? "text.disabled" : undefined }}>
                                {r[j] ?? "NULL"}
                            </TableCell>
                        ))}
                    </TableRow>
                ))}
            </TableBody>
        </Table>
    </TableContainer>
)

/** Status bar (below the grid and map; green for ok, yellow otherwise) */
/** Selection shown instead of the chips on a narrow screen (the chosen one is checked) */
export const ChoiceSelect = ({ value, options, onChange, label }: { value: string | null, options: { value: string, label: ReactNode }[], onChange: (v: string) => void, label: string }) => (
    <TextField
        select
        size="small"
        fullWidth
        value={value ?? ""}
        onChange={e => onChange(e.target.value)}
        slotProps={{ htmlInput: { "aria-label": label }, select: { renderValue: v => options.find(o => o.value === v)?.label ?? "" } }}
    >
        {options.map(o => (
            <MenuItem key={o.value} value={o.value} sx={{ gap: 1 }}>
                <Icon.Done fontSize="small" sx={{ visibility: o.value === value ? "visible" : "hidden" }} />
                {o.label}
            </MenuItem>
        ))}
    </TextField>
)

const StatusBand = ({ ok, text, side }: { ok: boolean, text: string, side?: string }) => (
    <Box style={styles.band} sx={{ bgcolor: ok ? "success.light" : "warning.light", color: ok ? "success.contrastText" : "warning.contrastText" }}>
        <Typography variant="caption" sx={{ fontWeight: 600 }}>{text}</Typography>
        {side && <Typography variant="caption" sx={{ fontFamily: "monospace", whiteSpace: "nowrap", flexShrink: 0 }}>{side}</Typography>}
    </Box>
)

/** State of the file's checks ("Check encoding >", "Shift_JIS (applied to all)", "Ready") */
const FixState = ({ issue, fix }: { issue: FileIssue, fix: FileFix }) => {
    const L = useImportLocale()
    const X = L.steps.fix
    const open = issue.needs.find(n => n.state === "open")
    if (open) { return <Typography variant="caption" sx={{ color: "warning.main", fontWeight: 700 }}>{X.action[open.need]}</Typography> }
    if (!issue.input.facts) { return <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.steps.states.unread}</Typography> }
    const done = issue.needs.map(n => {
        const value = n.need === "encoding" ? fix.encoding : n.need === "srid" ? (fix.srid ? `EPSG:${fix.srid}` : null) : X.position_done
        return n.state === "bulk" ? X.bulk_done.replace("{value}", value ?? "") : value
    }).filter(Boolean)
    return <Typography variant="caption" sx={{ color: "success.main", fontWeight: 700 }}>✓ {done.length ? done.join(X.list_join) : L.steps.states.ready}</Typography>
}

/**
 * Right side: checks of the selected file. Heading (name, state, format, shape, count, columns) and a section of things to check. With nothing to check, "No missing information" and a sample.
 * embedded: "re-edit the earlier step's settings" in the step 4 file detail. It shows neither the heading nor "Next", and the encoding can be chosen again even with nothing to check.
 */
const FixDetail = ({ s, issue, files, onNext, embedded = false }: {
    s: ImportState, issue: FileIssue, files: FileIssue[], onNext?: (from: string, done?: readonly string[]) => void, embedded?: boolean,
}) => {
    const L = useImportLocale()
    const X = L.steps.fix
    const formatLabel = useFormatLabel()
    const factsText = useFactsText()
    const input = issue.input
    const facts = input.facts
    const { side, cols } = factsText(input)
    const has = (need: FileNeed) => issue.needs.some(n => n.need === need)
    // CRS and position columns come after the shown input has been read (uses the current read and candidate calculation)
    const shown = !s.listMode || s.previewing === input.input
    const ready = shown && !!s.form && !!s.shownResult && !s.reading
    // A table whose position columns were chosen also checks the CRS if candidates are ambiguous (preread did not know the position, so the step 2 tag does not show it)
    const g = s.form?.geometry
    const sridAfterPosition = has("position") && ready && !!g && ["xy", "wkt", "wkb", "geojson"].includes(g.mode) && s.assist.sridAmbiguous === true
    // Count it among the "remaining": keep the result when shown and read as a marker (also counted while another file is shown)
    useEffect(() => {
        if (ready && has("position")) { s.markSridAfter(input.input, sridAfterPosition) }
        // Only when the judgment changes
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, sridAfterPosition, input.input])
    // Preread found position columns but the destination geometry is missing (a CSV zip with files of different column names. The geometry is shared in the list,
    // so if the file shown first lacks the columns it returns to "none"): put the preread guess into this file's destination (same value as the step 4 settings; once per file)
    const guess = facts?.geometry ?? null
    const deferred = s.fileFixOf(input.input).position && g?.mode === "none"
    const applyGuess = ready && g?.mode === "none" && !!guess && !deferred
    const { update } = s
    useEffect(() => {
        if (applyGuess && guess) { update(f => f.geometry.mode === "none" ? { ...f, geometry: ApplyGuess(guess, f.geometry) } : f) }
        // Once per shown file (when reading finishes)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [applyGuess, input.input])
    const showEncoding = has("encoding") || (embedded && !!facts?.encoding)
    return (
        <Box style={embedded ? { ...styles.fixDetailBody, padding: 0 } : styles.fixDetailBody}>
            {!embedded && <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1, pb: 1.5, borderBottom: 1, borderColor: "divider" }}>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
                        <Typography variant="subtitle1" sx={{ fontFamily: "monospace", fontWeight: 700, overflowWrap: "anywhere" }}>{input.input}</Typography>
                        <FixState issue={issue} fix={s.fileFixOf(input.input)} />
                    </Box>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{[formatLabel(input.format), side, cols].filter(Boolean).join(" · ")}</Typography>
                </Box>
            </Box>}
            {!facts && <Alert severity="info" sx={{ py: 0 }}>{X.unread}</Alert>}
            {facts && showEncoding && <EncodingFix s={s} issue={issue} files={files} onNext={onNext} />}
            {facts && has("position") && <PositionFix s={s} issue={issue} ready={ready} />}
            {facts && (has("srid") || sridAfterPosition) && <SridFix s={s} issue={issue} files={files} ready={ready} onNext={onNext} />}
            {facts && !issue.needs.length && !embedded && (
                <>
                    <Alert severity="success" sx={{ py: 0 }}>{X.nothing}</Alert>
                    {facts.sample.length > 0 && <SampleGrid columns={facts.columns.map(c => c.name)} rows={facts.sample.slice(0, FIX_SAMPLE_ROWS)} />}
                </>
            )}
        </Box>
    )
}

/** Confirm buttons: if already confirmed, "Next item to check"; otherwise (with the apply-to-all checkbox) "Confirm" and "Confirm and next" */
const ConfirmBar = ({ confirmed, confirmedText, same, bulk, setBulk, onConfirm, onNext, last, pickNote, disabled }: {
    confirmed: boolean
    /** No other files remain to check (instead of "Next item to check", "All checks done > Detailed settings") */
    last: boolean
    confirmedText: string
    same: number
    bulk: boolean
    setBulk: (v: boolean) => void
    onConfirm: (andNext: boolean) => void
    /** Without it, "Next" is not shown (the step 4 file detail) */
    onNext?: () => void
    pickNote?: ReactNode
    disabled?: boolean
}) => {
    const X = useImportLocale().steps.fix
    return (
        <Box style={styles.confirmBar} sx={{ borderTop: 1, borderColor: "divider" }}>
            {confirmed ? (
                <>
                    <Typography variant="caption" sx={{ color: "success.main", fontWeight: 700, flex: 1 }}>✓ {confirmedText}</Typography>
                    {onNext && <Button variant="contained" size="small" color={last ? "success" : "primary"} onClick={onNext}>{last ? X.go_detail : X.go_next}</Button>}
                </>
            ) : (
                <>
                    <Box sx={{ flex: 1, display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
                        {pickNote}
                        {same > 0 && (
                            <FormControlLabel
                                control={<Checkbox size="small" checked={bulk} onChange={e => setBulk(e.target.checked)} />}
                                label={<Typography variant="caption">{FormatText(X.apply_same, { n: same })}</Typography>}
                            />
                        )}
                    </Box>
                    <Button variant={onNext ? "outlined" : "contained"} size="small" disabled={disabled} onClick={() => onConfirm(false)}>{X.confirm}</Button>
                    {onNext && <Button variant="contained" size="small" disabled={disabled} onClick={() => onConfirm(true)}>{X.confirm_next}</Button>}
                </>
            )}
        </Box>
    )
}

/**
 * Encoding: candidate chips (score, "auto detected" marker, source pack) + the first 5 rows read with that encoding + status bar.
 * Pressing a chip re-reads the bytes preread read and shows them (not re-read with DuckDB), and "Confirm" decides. bare: no heading (read settings tab of the detail panel; the heading is the field name).
 */
export const EncodingFix = ({ s, issue, files, onNext, bare = false }: {
    s: ImportState, issue: FileIssue, files: FileIssue[], onNext?: (from: string, done?: readonly string[]) => void, bare?: boolean,
}) => {
    const L = useImportLocale()
    const X = L.steps.fix
    const packName = usePackName()
    const facts = issue.input.facts!
    const judged = facts.encoding
    const fix = s.fileFixOf(issue.input.input)
    const [chosen, setChosen] = useState<string>(fix.encoding ?? judged?.encoding ?? "utf-8")
    const [bulk, setBulk] = useState(true)
    const scores = judged?.scores ?? []
    const score = scores.find(x => x.encoding === chosen) ?? null
    const sample = PrereadSampleOf(facts, chosen, FIX_SAMPLE_ROWS)
    const packsOf = useMemo(() => {
        const m = new Map<string, string[]>()
        for (const d of DefsWithPackOf(p => p.encodings)) { m.set(d.def, [...m.get(d.def) ?? [], d.pack]) }
        return m
    }, [])
    const sources = _.uniq(scores.flatMap(x => packsOf.get(x.encoding) ?? []))
    const same = SameJudgementFiles(files, issue.input.input, "encoding")
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("sm"))
    const ok = !!score && score.replaced === 0 && score.score >= ENCODING_OK_SCORE
    const band = !score ? X.encoding.unknown
        : score.replaced > 0 ? FormatText(X.encoding.replaced, { n: score.replaced })
            : score.suspicious > 0 && !ok ? FormatText(X.encoding.suspicious, { n: Math.ceil(score.suspicious) })
                : X.encoding.ok.replace("{p}", String(Math.round(score.score * 100)))
    /** Names and scores of encoding candidates (same for the chips and the dropdown) */
    const encodingLabel = (x: typeof scores[number]) => (
        <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
            <Box component="span" sx={{ fontFamily: "monospace", fontWeight: x.encoding === judged?.encoding ? 700 : 400 }}>{x.encoding}</Box>
            <Box component="span" sx={{ fontSize: "0.6875rem", opacity: 0.85 }}>
                {x.encoding === judged?.encoding ? X.encoding.auto.replace("{p}", String(Math.round(x.score * 100)))
                    : x.replaced > 0 ? X.encoding.error : `${Math.round(x.score * 100)}%`}
            </Box>
        </Box>
    )
    const confirm = (andNext: boolean) => {
        s.confirmFileEncoding(issue.input.input, chosen, bulk ? same : [])
        if (andNext && onNext) { onNext(issue.input.input, bulk ? same : []) }
    }
    return (
        <Box style={styles.fixSection}>
            <Box style={styles.sectionHead}>
                {!bare && <Typography variant="subtitle2">{X.encoding.title}</Typography>}
                {sources.map(id => <Chip key={id} size="small" color="secondary" variant="outlined" label={X.language_pack.replace("{name}", packName(id))} sx={{ height: 20, fontSize: "0.6875rem" }} />)}
                {!bare && <Typography variant="caption" sx={{ color: "text.secondary", ml: "auto" }}>{X.encoding.hint}</Typography>}
            </Box>
            {narrow
                ? <ChoiceSelect value={chosen} options={scores.map(x => ({ value: x.encoding, label: encodingLabel(x) }))} onChange={setChosen} label={X.encoding.title} />
                : (
                    <Box style={styles.chips}>
                        {scores.map(x => {
                            const from = packsOf.get(x.encoding)
                            return (
                                <Tooltip key={x.encoding} title={from ? X.from_pack.replace("{name}", from.map(packName).join(X.list_join)) : ""}>
                                    <Chip
                                        clickable
                                        color={chosen === x.encoding ? "primary" : "default"}
                                        variant={chosen === x.encoding ? "filled" : "outlined"}
                                        onClick={() => setChosen(x.encoding)}
                                        aria-pressed={chosen === x.encoding}
                                        label={encodingLabel(x)}
                                    />
                                </Tooltip>
                            )
                        })}
                    </Box>
                )}
            <Box sx={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 1 }}>
                <Typography variant="caption" sx={{ fontWeight: 700 }}>{FormatText(X.sample_head, { n: FIX_SAMPLE_ROWS })}</Typography>
                <Typography variant="caption" sx={{ color: "text.secondary", fontFamily: "monospace" }}>{chosen}</Typography>
            </Box>
            {sample ? <SampleGrid columns={sample.columns} rows={sample.rows} /> : <Alert severity="info" sx={{ py: 0 }}>{X.encoding.no_sample}</Alert>}
            <StatusBand ok={ok} text={band} side={facts.rows !== null ? FormatText(L.steps.rows, { n: facts.rows }) : undefined} />
            <ConfirmBar
                confirmed={fix.encoding === chosen}
                confirmedText={X.encoding.confirmed.replace("{value}", chosen)}
                same={same.length}
                bulk={bulk}
                setBulk={setBulk}
                onConfirm={confirm}
                onNext={onNext && (() => onNext(issue.input.input))}
                last={!NextOpenFile(files, issue.input.input)}
            />
        </Box>
    )
}

/**
 * Position columns (CSV etc.): choose the longitude and latitude (X, Y) columns. If they cannot be decided, another method (address, code, WKT) may be chosen in step 4.
 * What is decided is the destination geometry of the shown input (same value as the step 4 settings).
 */
const PositionFix = ({ s, issue, ready }: { s: ImportState, issue: FileIssue, ready: boolean }) => {
    const L = useImportLocale()
    const X = L.steps.fix.position
    const facts = issue.input.facts!
    const g = s.form?.geometry
    const fix = s.fileFixOf(issue.input.input)
    const columns = facts.columns.map(c => c.name)
    const numeric = facts.columns.filter(c => ["DOUBLE", "FLOAT", "DECIMAL", "INTEGER", "BIGINT", "SMALLINT", "HUGEINT"].some(t => c.type.toUpperCase().startsWith(t))).map(c => c.name)
    const [x, setX] = useState<string>(g?.mode === "xy" && g.x ? g.x : numeric[0] ?? "")
    const [y, setY] = useState<string>(g?.mode === "xy" && g.y ? g.y : numeric[1] ?? "")
    const apply = () => s.update(f => ({ ...f, geometry: { ...f.geometry, mode: "xy", x, y, srid: "", sridConfirmed: false } }))
    const deferred = fix.position && g?.mode === "none"
    if (!ready) { return <Box style={styles.fixSection}><Typography variant="subtitle2">{X.title}</Typography><LinearProgress /></Box> }
    return (
        <Box style={styles.fixSection}>
            <Box style={styles.sectionHead}>
                <Typography variant="subtitle2">{X.title}</Typography>
                <Typography variant="caption" sx={{ color: "text.secondary", ml: "auto" }}>{X.hint}</Typography>
            </Box>
            {g && g.mode !== "none" && (
                <Alert severity="success" sx={{ py: 0 }}>
                    {g.mode === "xy" ? X.xy.replace("{x}", g.x ?? "").replace("{y}", g.y ?? "") : X.other.replace("{mode}", L.geometry_modes[g.mode as keyof typeof L.geometry_modes] ?? g.mode)}
                </Alert>
            )}
            {deferred && <Alert severity="info" sx={{ py: 0 }} action={<Button size="small" onClick={() => s.deferFilePosition(issue.input.input, false)}>{X.undo}</Button>}>{X.deferred}</Alert>}
            <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap", alignItems: "center" }}>
                <TextField select size="small" label={X.x} value={x} onChange={e => setX(e.target.value)} sx={{ minWidth: 160 }}>
                    {columns.map(c => <MenuItem key={c} value={c} dense>{c}</MenuItem>)}
                </TextField>
                <TextField select size="small" label={X.y} value={y} onChange={e => setY(e.target.value)} sx={{ minWidth: 160 }}>
                    {columns.map(c => <MenuItem key={c} value={c} dense>{c}</MenuItem>)}
                </TextField>
                <Button variant="contained" size="small" disabled={!x || !y || x === y} onClick={apply}>{X.apply}</Button>
                {g?.mode === "none" && !deferred && <Button size="small" onClick={() => s.deferFilePosition(issue.input.input, true)}>{X.defer}</Button>}
            </Box>
        </Box>
    )
}

/**
 * CRS: candidate chips (recommended marker, source pack) only overlay the map (pressing gives that color; pressing several overlays them to compare).
 * The confirm button points to the last pressed candidate (can be chosen again while several are overlaid), and the data placed with that candidate is drawn in the primary color.
 * Switching candidates does not move the map (it fits everything shown by "View all"). For a bigger view, use the map dialog.
 */
const SridFix = ({ s, issue, files, ready, onNext }: {
    s: ImportState, issue: FileIssue, files: FileIssue[], ready: boolean, onNext?: (from: string, done?: readonly string[]) => void,
}) => {
    const L = useImportLocale()
    const X = L.steps.fix.srid
    const F = L.steps.fix
    const theme = useTheme()
    const packName = usePackName()
    const fix = s.fileFixOf(issue.input.input)
    const [overlays, setOverlays] = useState<string[]>([])
    const [bulk, setBulk] = useState(true)
    const packsOf = useMemo(() => {
        const m = new Map<number, string[]>()
        for (const d of DefsWithPackOf(p => p.srid?.srids?.map(e => e.srid))) { m.set(d.def, [...m.get(d.def) ?? [], d.pack]) }
        return m
    }, [])
    const g = s.form?.geometry
    const candidates = s.assist.candidates
    const xy = g?.mode === "xy"
    const flipped = candidates?.flipped ?? false
    const ranked = (candidates?.result?.ranking.ranked ?? []).filter(c => xy || !EffectiveSwap(c, flipped))
    const bases = ranked.filter(c => !c.variantOf).slice(0, SRID_CHIPS)
    const keyOf = (c: ScoredSridCandidate) => SridCandidateKey(c)
    const srid = g ? ParseSrid(g.srid) : null
    // The candidate the confirm button points to (the SRID of the current geometry; the xy direction was handled by swapping the columns when chosen)
    const active = bases.find(c => c.srid === srid && !EffectiveSwap(c, flipped)) ?? null
    const activeKey = active ? keyOf(active) : null
    const pick = (c: ScoredSridCandidate) => {
        const swap = xy && EffectiveSwap(c, flipped)
        s.update(f => ({ ...f, geometry: { ...f.geometry, srid: String(c.srid), sridConfirmed: false, ...(swap ? { x: f.geometry.y, y: f.geometry.x } : {}) } }))
    }
    /** Pressing a chip: overlay it (the confirm button points to it) or remove it (if it was the one pointed to, to the last pressed of the rest) */
    const toggle = (c: ScoredSridCandidate) => {
        const k = keyOf(c)
        if (overlays.includes(k)) {
            const rest = overlays.filter(x => x !== k)
            setOverlays(rest)
            const last = bases.find(b => keyOf(b) === rest.at(-1))
            if (k === activeKey && last) { pick(last) }
            return
        }
        setOverlays([...overlays, k])
        if (k !== activeKey) { pick(c) }
    }
    const colorOf = (k: string) => k === activeKey ? theme.palette.primary.main : OVERLAY_COLORS[overlays.indexOf(k) % OVERLAY_COLORS.length]
    // The candidate the confirm button points to is drawn as the data to import, so only the other overlaid candidates get colors (React Compiler memoizes it)
    const ghostColors: Record<string, string> = Object.fromEntries(overlays.filter(k => k !== activeKey).map(k => [k, colorOf(k)]))
    const others = useMemo(() => {
        const features = s.fixOthers ? s.overlayFiles.flatMap(f => f.features?.fc.features ?? []) : []
        return features.length ? { type: "FeatureCollection" as const, features } : null
    }, [s.fixOthers, s.overlayFiles])
    const otherLoading = s.fixOthers && s.overlayFiles.some(f => f.state === "loading")
    const sources = _.uniq(bases.flatMap(c => packsOf.get(c.srid) ?? []))
    const same = s.probes ? SameJudgementFiles(files, issue.input.input, "srid") : []
    const confirm = (andNext: boolean) => {
        if (!srid) { return }
        s.confirmFileSrid(issue.input.input, srid, bulk ? same : [])
        if (andNext && onNext) { onNext(issue.input.input, bulk ? same : []) }
    }
    if (!ready || !g) { return <Box style={styles.fixSection}><Typography variant="subtitle2">{X.title}</Typography><LinearProgress /><Typography variant="caption" sx={{ color: "text.secondary" }}>{X.loading}</Typography></Box> }
    const inRegion = active ? Math.round(active.inRegion * 100) : null
    const shownOverlays = overlays.filter(k => bases.some(b => keyOf(b) === k))
    return (
        <Box style={styles.fixSection}>
            <Box style={styles.sectionHead}>
                <Typography variant="subtitle2">{X.title}</Typography>
                {sources.map(id => <Chip key={id} size="small" color="success" variant="outlined" label={F.crs_pack.replace("{name}", packName(id))} sx={{ height: 20, fontSize: "0.6875rem" }} />)}
                <Typography variant="caption" sx={{ color: "text.secondary", ml: "auto" }}>{X.hint}</Typography>
            </Box>
            {candidates?.computing && <LinearProgress />}
            {candidates?.error && <Alert severity="error" sx={{ py: 0 }}>{candidates.error}</Alert>}
            <Box style={styles.chips}>
                {bases.map((c, i) => {
                    const k = keyOf(c)
                    const on = overlays.includes(k)
                    const color = on ? colorOf(k) : undefined
                    const from = packsOf.get(c.srid)
                    return (
                        <Tooltip key={k} title={[L.candidates.in_region.replace("{region}", RegionName(L, c.srid)).replace("{p}", String(Math.round(c.inRegion * 100))), from ? F.from_pack.replace("{name}", from.map(packName).join(F.list_join)) : ""].filter(Boolean).join(" / ")}>
                            <Chip
                                clickable
                                variant="outlined"
                                onClick={() => toggle(c)}
                                aria-pressed={on}
                                sx={on ? { borderColor: color, color, boxShadow: `0 0 0 1px ${color}` } : undefined}
                                label={(
                                    <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
                                        {on && <Box component="span" sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: color }} />}
                                        <Box component="span" sx={{ fontWeight: i === 0 ? 700 : 400 }}>{SridLabel(L, c.srid)}{EffectiveSwap(c, flipped) ? ` ${X.swapped}` : ""}</Box>
                                        {i === 0 && <Box component="span" sx={{ fontSize: "0.6875rem", color: "success.main", fontWeight: 700 }}>{X.recommended}</Box>}
                                    </Box>
                                )}
                            />
                        </Tooltip>
                    )
                })}
                {g.mode === "none" && <Typography variant="caption" sx={{ color: "text.secondary" }}>{X.no_position}</Typography>}
                {g.mode !== "none" && candidates && !candidates.computing && bases.length === 0 && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.candidates.none.replace("{region}", RegionName(L))}</Typography>}
            </Box>
            {s.listMode && s.overlayFiles.length > 0 && (
                <Box style={styles.chips}>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{X.also}</Typography>
                    <Chip
                        size="small"
                        clickable
                        variant="outlined"
                        onClick={() => s.setFixOthers(!s.fixOthers)}
                        aria-pressed={s.fixOthers}
                        icon={otherLoading ? <CircularProgress size={12} /> : undefined}
                        sx={s.fixOthers ? { borderColor: OTHERS_COLOR, color: OTHERS_COLOR, boxShadow: `0 0 0 1px ${OTHERS_COLOR}` } : undefined}
                        label={X.others.replace("{n}", String(s.overlayFiles.length))}
                    />
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{X.tables_hint}</Typography>
                </Box>
            )}
            <Box sx={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 1 }}>
                <Typography variant="caption" sx={{ fontWeight: 700 }}>{X.map_title}</Typography>
                <Button size="small" onClick={() => s.openMap()} sx={{ flexShrink: 0, whiteSpace: "nowrap" }}>{X.large}</Button>
            </Box>
            <Box sx={{ height: FIX_MAP_HEIGHT, borderRadius: 1, overflow: "hidden", border: 1, borderColor: "divider" }}>
                <ImportMap
                    preview={s.preview}
                    features={s.assist.features}
                    ghosts={s.ghosts}
                    ghostColors={ghostColors}
                    others={others}
                    othersColor={OTHERS_COLOR}
                    notices={[]}
                    loading={s.reading || s.assist.featuresLoading}
                    fitKey={issue.input.input}
                    fitAll
                />
            </Box>
            <Box style={styles.legend}>
                {srid && <LegendDot color={theme.palette.primary.main} label={X.legend_data.replace("{name}", SridLabel(L, srid))} />}
                {shownOverlays.filter(k => k !== activeKey).map(k => {
                    const c = bases.find(b => keyOf(b) === k)!
                    return <LegendDot key={k} color={colorOf(k)} label={SridLabel(L, c.srid)} />
                })}
                {others && <LegendDot color={OTHERS_COLOR} label={X.others_legend} />}
            </Box>
            {active && inRegion !== null && (
                <StatusBand
                    ok={active.inRegion >= SRID_OK_IN_REGION}
                    text={(active.inRegion >= SRID_OK_IN_REGION ? X.fits : X.off).replace("{name}", SridLabel(L, active.srid)).replace("{region}", RegionName(L, active.srid)).replace("{p}", String(inRegion))}
                    side={candidates?.result ? FormatText(L.candidates.points, { n: candidates.result.points }) : undefined}
                />
            )}
            <Typography variant="caption" sx={{ color: "text.secondary" }}>{X.unconfirmed_hint}</Typography>
            <ConfirmBar
                confirmed={!!srid && fix.srid === srid && !!g.sridConfirmed}
                confirmedText={X.confirmed.replace("{name}", srid ? SridLabel(L, srid) : "")}
                same={same.length}
                bulk={bulk}
                setBulk={setBulk}
                onConfirm={confirm}
                onNext={onNext && (() => onNext(issue.input.input))}
                last={!NextOpenFile(files, issue.input.input)}
                disabled={!srid}
                pickNote={shownOverlays.length > 1 ? (
                    <TextField
                        select
                        size="small"
                        label={X.pick}
                        value={activeKey ?? ""}
                        onChange={e => { const c = bases.find(b => keyOf(b) === e.target.value); if (c) { pick(c) } }}
                        sx={{ minWidth: 200 }}
                    >
                        {shownOverlays.map(k => { const c = bases.find(b => keyOf(b) === k)!; return <MenuItem key={k} value={k} dense>{SridLabel(L, c.srid)}</MenuItem> })}
                    </TextField>
                ) : undefined}
            />
        </Box>
    )
}

const LegendDot = ({ color, label }: { color: string, label: string }) => (
    <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.5 }}>
        <Box component="span" sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: color, display: "inline-block" }} />
        <Typography variant="caption" sx={{ color: "text.secondary" }}>{label}</Typography>
    </Box>
)

/**
 * "Re-edit the earlier step's settings" in the step 4 file detail: the same parts as step 3 (encoding, position columns, CRS). input is the preread input.
 * CRS and position columns come after the shown input has been read.
 */
export const FileReedit = ({ s, input }: { s: ImportState, input: PrereadInput }) => {
    const { files } = CollectFileIssues([input], s.fileFixOf)
    return <FixDetail s={s} issue={files[0]} files={files} embedded />
}

/** Whether to show the step screens (URL, open data and raster stay as they are; only a file drop becomes steps) */
export const UsesSteps = (s: ImportState) => !!s.preview && !s.urlSource && !s.raster
