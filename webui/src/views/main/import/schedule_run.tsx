import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, MenuItem, Step, StepLabel, Stepper, TextField, Tooltip, Typography,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import {
    IMPORT_SCHEDULE_RUN_FINISHED, type ImportScheduleRecord, type ImportScheduleRun, type ImportScheduleRunImport, type ImportScheduleRunRecord, type ImportScheduleRunStage,
} from "kazamap-shared/types/import_schedule"
import { IMPORT_FINISHED_STATUSES } from "kazamap-shared/types/import"
import { useState } from "react"
import { FormatBytes } from "../common/format_bytes"
import { FormatDateTime } from "../users/api"
import { ImportErrorText } from "./plan"

// Screen of a scheduled import run: a dialog opened from a schedule row in My account and from the schedule in the table's Info tab.
// Shows the stages of the run (fetch -> preread -> sorting -> import), progress, the tables it was sorted into with links to each import's job screen, and the files not imported.
// The dropdown at the top also shows earlier runs (the latest 20, newest first). After "Run now" it opens the run that was queued

const POLL_MS = 2000
const RUNS_SHOWN = 20
const FILES_SHOWN = 5
const WHOLE_STAGES: ImportScheduleRunStage[] = ["downloading", "reading", "grouping", "importing"]

const styles = {
    body: { display: "flex", flexDirection: "column", gap: "0.75rem" },
    row: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap", minWidth: 0 },
    item: { display: "flex", flexDirection: "column", gap: "0.125rem", padding: "0.375rem 0" },
    name: { minWidth: 0, overflowWrap: "anywhere" },
} satisfies StyleSet

type L = ReturnType<typeof useImportLocale>

/** List of names (with many, "n more") */
const filesText = (L: L, files: string[]) =>
    files.slice(0, FILES_SHOWN).join(L.list_separator) + (files.length > FILES_SHOWN ? FormatText(L.multi.results_more, { n: files.length - FILES_SHOWN }) : "")

/** Display of a schedule's destination (a whole-scenario schedule is "schema (whole: n tables)") */
export const ScheduleTargetLabel = (L: L, s: Pick<ImportScheduleRecord, "targets" | "target_schema" | "target_table">) =>
    s.targets ? FormatText(L.sync.whole_target, { schema: s.targets.schema, n: s.targets.tables.length })
        : s.target_schema && s.target_table ? `${s.target_schema}.${s.target_table}` : null

/**
  * Current stage and counts of a run in progress (the rows of My account and the Info tab, and the run screen). Fetch is bytes, preread is the number of files, import is the number of finished tables.
  * null for a finished run
 */
export const ScheduleRunStageText = (L: L, run: Pick<ImportScheduleRun, "status" | "stage" | "progress" | "imports">): string | null => {
    const R = L.sync.run
    if (IMPORT_SCHEDULE_RUN_FINISHED.includes(run.status)) { return null }
    const p = run.progress
    if (p?.stage === "downloading") {
        return p.total_bytes ? FormatText(R.downloading_total, { done: FormatBytes(p.processed_bytes), total: FormatBytes(p.total_bytes) }) : FormatText(R.downloading, { done: FormatBytes(p.processed_bytes) })
    }
    if (p?.stage === "reading") { return FormatText(R.reading, { done: p.done, total: p.total }) }
    if (run.stage === "grouping") { return R.grouping }
    if (run.stage === "importing" && run.imports.total > 0) {
        return FormatText(R.importing, { done: run.imports.finished, total: run.imports.total }) + (run.imports.failed ? FormatText(R.importing_failed, { n: run.imports.failed }) : "")
    }
    return run.stage ? R.stages[run.stage] : R.waiting
}

/** Run record -> material for the row's stage display */
const runOfRecord = (r: ImportScheduleRunRecord) => ({
    status: r.status, stage: r.stage, progress: r.progress,
    imports: {
        total: r.imports.length,
        finished: r.imports.filter(i => IMPORT_FINISHED_STATUSES.includes(i.status)).length,
        failed: r.imports.filter(i => i.status === "failed").length,
    },
})

const StatusChip = ({ status }: { status: ImportScheduleRunRecord["status"] | ImportScheduleRunImport["status"] }) => {
    const L = useImportLocale()
    return (
        <Chip size="small" variant="outlined" label={L.sync.statuses[status]}
            color={status === "succeeded" ? "success" : status === "failed" ? "error" : status === "running" ? "primary" : "default"} />
    )
}

/**
  * Run screen. Fetches the runs of the schedule, newest first, and shows initialRunId (e.g. a run queued by "Run now") or the last run. onOpenJob opens the job screen (the caller closes the dialog)
 */
export const ScheduleRunDialog = ({ schedule, open, initialRunId = null, onClose, onOpenJob }: {
    schedule: ImportScheduleRecord
    open: boolean
    initialRunId?: string | null
    onClose: () => void
    onOpenJob: (importId: string) => void
}) => {
    const L = useImportLocale()
    const S = L.sync
    const R = S.run
    const { GetRows, GetFirst } = UseApiManager()
    const [runId, setRunId] = useState<string | null>(initialRunId)
        // When reopened or when the queued run changes, show that run (the last if none) again (compared with the previous one while rendering, not in an effect)
    const [opened, setOpened] = useState({ open, initialRunId })
    if (opened.open !== open || opened.initialRunId !== initialRunId) {
        setOpened({ open, initialRunId })
        if (open) { setRunId(initialRunId) }
    }

    const runs = useQuery({
        queryKey: ["imports", "schedules", schedule.uid, "runs"],
        queryFn: () => GetRows<ImportScheduleRunRecord>(`imports/schedules/${schedule.uid}/runs`, { limit: String(RUNS_SHOWN) }),
        enabled: open,
        refetchInterval: q => (q.state.data ?? []).some(r => !IMPORT_SCHEDULE_RUN_FINISHED.includes(r.status)) ? POLL_MS : false,
    })
    const shownId = runId ?? runs.data?.[0]?.run_id ?? null
    const run = useQuery({
        queryKey: ["imports", "schedules", schedule.uid, "runs", shownId],
        queryFn: () => GetFirst<ImportScheduleRunRecord>(`imports/schedules/${schedule.uid}/runs/${shownId}`).then(r => r ?? null),
        enabled: open && !!shownId,
        refetchInterval: q => q.state.data && !IMPORT_SCHEDULE_RUN_FINISHED.includes(q.state.data.status) ? POLL_MS : false,
    })
    const record = run.data ?? null
    const whole = !!schedule.targets
    const options = runs.data ?? []
        // A run just queued by "Run now" may not be in the list until it is reloaded
    const listed = !shownId || options.some(r => r.run_id === shownId)

    return (
                // data-tour is what the guide's capture points at (the MUI slotProps type has no data- attribute, so it is spread in)
        <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth slotProps={{ paper: { ...{ "data-tour": "schedule.run" } } }}>
            <DialogTitle>
                {R.title}
                <Typography variant="body2" component="div" sx={{ color: "text.secondary", fontFamily: "monospace", overflowWrap: "anywhere" }}>
                    {ScheduleTargetLabel(L, schedule) ?? "-"}
                </Typography>
            </DialogTitle>
            <DialogContent>
                <Box style={styles.body}>
                    {/* Only the first load (not shown on the reload every 2 seconds of a run in progress, because it would flicker) */}
                    {(runs.isLoading || run.isLoading) && <LinearProgress />}
                    {(runs.isError || run.isError) && <Alert severity="error">{R.load_failed}</Alert>}
                    {runs.isSuccess && options.length === 0 && !shownId && <Typography variant="body2" sx={{ color: "text.disabled" }}>{R.empty}</Typography>}
                    {shownId && (
                        <TextField select size="small" label={R.select} value={listed ? shownId : ""} onChange={e => setRunId(e.target.value)} sx={{ mt: 1 }}>
                            {options.map(r => (
                                <MenuItem key={r.run_id} value={r.run_id} dense>
                                    {FormatText(R.option, { at: FormatDateTime(r.started_at ?? r.created_at), status: S.statuses[r.status] })}
                                    {r.manual ? FormatText(L.paren, { text: R.manual }) : ""}
                                </MenuItem>
                            ))}
                        </TextField>
                    )}
                    {record && <RunBody record={record} whole={whole} onOpenJob={onOpenJob} />}
                </Box>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{R.close}</Button>
            </DialogActions>
        </Dialog>
    )
}

/** Contents of a run: state, stage, progress, failure, the tables it was sorted into, and the files not imported */
const RunBody = ({ record, whole, onOpenJob }: { record: ImportScheduleRunRecord, whole: boolean, onOpenJob: (importId: string) => void }) => {
    const L = useImportLocale()
    const R = L.sync.run
    const running = !IMPORT_SCHEDULE_RUN_FINISHED.includes(record.status)
    const stageText = ScheduleRunStageText(L, runOfRecord(record))
    const p = record.progress
    const ratio = p?.stage === "downloading" ? (p.total_bytes ? p.processed_bytes / p.total_bytes : null)
        : p?.stage === "reading" ? (p.total ? p.done / p.total : null)
            : record.stage === "importing" && record.imports.length ? record.imports.filter(i => IMPORT_FINISHED_STATUSES.includes(i.status)).length / record.imports.length : null
    const importOf = new Map(record.imports.map(i => [i.import_id, i]))
    const summary = record.summary
        // For a run with no sorting result (a schedule of one table, or a run that failed before sorting), list the queued imports as they are
    const rows = summary
        ? summary.tables.map(t => ({ key: t.import_id, i: importOf.get(t.import_id) ?? null, label: t.table, created: t.created, files: t.files }))
        : record.imports.map(i => ({ key: i.import_id, i, label: i.target_schema && i.target_table ? `${i.target_schema}.${i.target_table}` : "-", created: false, files: [] as string[] }))
    const schemaOf = (i: ImportScheduleRunImport | null) => i?.target_schema ? `${i.target_schema}.` : ""
    return (
        <>
            <Box style={styles.row}>
                <StatusChip status={record.status} />
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                    {[FormatDateTime(record.started_at ?? record.created_at), record.finished_at ? FormatDateTime(record.finished_at) : null].filter(Boolean).join(" → ")}
                    {record.manual ? FormatText(L.paren, { text: R.manual }) : ""}
                </Typography>
            </Box>
            {whole && (
                                // A successful run has every stage done. A run in progress, failed or cancelled goes up to the stage where it stopped (later stages are not marked done)
                <Stepper activeStep={record.status === "succeeded" ? WHOLE_STAGES.length : Math.max(0, WHOLE_STAGES.indexOf(record.stage ?? "downloading"))} alternativeLabel>
                    {WHOLE_STAGES.map(s => (
                        <Step key={s}>
                            <StepLabel error={record.status === "failed" && record.stage === s}>{R.stages[s]}</StepLabel>
                        </Step>
                    ))}
                </Stepper>
            )}
            {running && stageText && (
                <Box>
                    <LinearProgress variant={ratio === null ? "indeterminate" : "determinate"} value={(ratio ?? 0) * 100} />
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{stageText}</Typography>
                </Box>
            )}
            {record.error && (
                <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>
                    {ImportErrorText(L, record.error.reason)}
                    {record.error.message && <Typography variant="caption" component="div" sx={{ fontFamily: "monospace", overflowWrap: "anywhere" }}>{`${L.job.detail}: ${record.error.message}`}</Typography>}
                </Alert>
            )}
            {summary && <Typography variant="caption" sx={{ color: "text.secondary" }}>{FormatText(R.files, { n: summary.files })}</Typography>}
            {rows.length > 0 && (
                <Box>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{R.tables}</Typography>
                    {rows.map(r => (
                        <Box key={r.key} style={styles.item} sx={{ borderBottom: 1, borderColor: "divider" }}>
                            <Box style={styles.row}>
                                {!r.i || !IMPORT_FINISHED_STATUSES.includes(r.i.status) ? <CircularProgress size={14} />
                                    : r.i.status === "succeeded" ? <Icon.Success fontSize="small" color="success" />
                                        : r.i.status === "failed" ? <Icon.Error fontSize="small" color="error" /> : <Icon.Error fontSize="small" color="disabled" />}
                                <Typography variant="body2" style={styles.name} sx={{ fontFamily: "monospace", fontWeight: 700, flex: 1 }}>
                                    {summary ? `${schemaOf(r.i)}${r.label}` : r.label}
                                </Typography>
                                {r.created && <Chip size="small" color="info" variant="outlined" label={R.created} />}
                                {r.i?.row_count != null && <Typography variant="caption" sx={{ color: "text.secondary" }}>{FormatText(L.job.summary.rows, { n: r.i.row_count })}</Typography>}
                                {r.i && <Button size="small" onClick={() => onOpenJob(r.i!.import_id)}>{R.open_job}</Button>}
                            </Box>
                            {r.files.length > 0 && (
                                <Tooltip title={r.files.join("\n")} slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}>
                                    <Typography variant="caption" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
                                        {`${FormatText(R.table_files, { n: r.files.length })}${L.list_separator}${filesText(L, r.files)}`}
                                    </Typography>
                                </Tooltip>
                            )}
                            {r.i?.status === "failed" && r.i.error && (
                                <Typography variant="caption" sx={{ color: "error.main", whiteSpace: "pre-line" }}>
                                    {ImportErrorText(L, r.i.error.reason)}{r.i.error.message ? FormatText(L.paren, { text: r.i.error.message }) : ""}
                                </Typography>
                            )}
                        </Box>
                    ))}
                </Box>
            )}
            {summary && summary.unmatched.length > 0 && (
                <Box>
                    <Typography variant="caption" sx={{ color: "warning.main" }}>{R.unmatched}</Typography>
                    {summary.unmatched.map((u, k) => (
                        <Box key={k} style={styles.item}>
                            <Typography variant="body2" style={styles.name} sx={{ fontFamily: "monospace" }}>{filesText(L, u.files)}</Typography>
                            <Typography variant="caption" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
                                {R.unmatched_reasons[u.reason]}{u.message ? FormatText(L.paren, { text: u.message }) : ""}
                            </Typography>
                        </Box>
                    ))}
                </Box>
            )}
            {summary && summary.excluded.length > 0 && (
                <Typography variant="caption" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>{FormatText(R.excluded, { files: filesText(L, summary.excluded) })}</Typography>
            )}
        </>
    )
}
