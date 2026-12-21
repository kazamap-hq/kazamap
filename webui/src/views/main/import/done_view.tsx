import _ from "ansuko"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, CircularProgress, LinearProgress, Paper, Stack, Typography } from "@mui/material"
import { ImportFailureActions } from "./failure_report"
import { ImportErrorText } from "./plan"
import { FileStem } from "./auto_translate"
import { SaveScenarioButton, type SaveScenarioChoice, WholeScenarioTablesOf } from "./user_scenarios"
import type { BatchResult, ImportState, UnconfirmedSrid } from "./use_import_state"
import { CanSaveScenario } from "./user_scenarios_query"

// Step 4, done: the result of an import chosen from a list. Per-table progress (stage of the server job) and result;
// for a failed table, the reason (including the PG error text) and a link back to step 3 (after going back, only the failed tables are selected).
// Below, only what is needed: created as name_1, contents replaced, imported with a guessed CRS. Excluded files are at the top (from the job record).
// The result of a file with a single input is on the job screen (job.tsx)

const styles = {
    root: {
        maxWidth: "720px",
        margin: "0 auto",
        padding: "1.5rem 1rem 2rem",
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
    head: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
    row: {
        padding: "0.625rem 0.75rem 0.625rem 1rem",
        display: "flex",
        flexDirection: "column",
        gap: "0.375rem",
    },
    rowHead: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        flexWrap: "wrap",
    },
} satisfies StyleSet

/** Number of inputs to name in one result row (when many inputs were merged, the rest is shown as a count) */
const BATCH_INPUTS_SHOWN = 3
/** Number of names to show in "Files not imported" */
const EXCLUDED_SHOWN = 5

/** Text for the files excluded on the screen (source.excluded_entries of the Plan), or null if none (also used on the job screen) */
export const ExcludedEntriesText = (L: ReturnType<typeof useImportLocale>, entries: string[]) => entries.length
    ? L.steps.done.excluded.replace("{files}", entries.slice(0, EXCLUDED_SHOWN).join(L.list_separator)
        + (entries.length > EXCLUDED_SHOWN ? FormatText(L.multi.results_more, { n: entries.length - EXCLUDED_SHOWN }) : ""))
    : null

/** Text for a file imported without fixing its datum (also used on the job screen of a file with a single input) */
export const UnconfirmedSridText = (L: ReturnType<typeof useImportLocale>, u: UnconfirmedSrid) =>
    (u.input ? L.steps.done.unconfirmed : L.steps.done.unconfirmed_single).replace("{input}", u.input ?? "").replace("{srid}", u.srid ? String(u.srid) : "?")

/** Overall progress while importing: how many of how many are done (those that could not start, failed or were cancelled are counted separately). When done, the counts go in the heading and description */
const BatchProgress = ({ batch, succeeded, failed }: { batch: BatchResult[], succeeded: number, failed: number }) => {
    const L = useImportLocale()
    const done = succeeded + failed
    return (
        <Box>
            <LinearProgress variant="determinate" value={batch.length ? done / batch.length * 100 : 0} />
            <Typography variant="caption" sx={{ color: failed ? "warning.main" : "text.secondary" }}>
                {L.multi.results_progress.replace("{n}", String(succeeded)).replace("{total}", String(batch.length))}
                {failed ? L.multi.results_failed.replace("{n}", String(failed)) : ""}
            </Typography>
        </Box>
    )
}

/**
  * Tables that can be chosen in "Keep as a scenario": tables that were imported successfully and can become a scenario (the order of step 4).
  * The default name is the zip name (the last part for a URL). It cannot be pressed if a table failed or a table's column names could not be read (when there are 2 or more tables)
 */
const saveChoicesOf = (L: ReturnType<typeof useImportLocale>, s: ImportState, batch: BatchResult[], failed: number) => {
    const choices = batch.flatMap((r): SaveScenarioChoice[] => {
        const res = s.resultOf(r.key)
        const plan = res?.record?.plan
        return res?.state === "succeeded" && CanSaveScenario(plan)
            ? [{ key: r.key, label: r.label, plan, usedScenario: r.usedScenario, usedWhole: r.usedWhole, rule: r.scenarioRule, match: r.scenarioMatch }]
            : []
    })
    const source = choices[0]?.plan.source
    const name = source?.type === "upload" ? source.filename : source?.type === "url" ? urlPathOf(source.url) : ""
    const skipped = choices.length > 1 ? WholeScenarioTablesOf(choices).skipped : []
    const disabledReason = failed ? L.user_scenario.save_blocked_failed
        : skipped.length ? FormatText(L.user_scenario.save_blocked_columns, { tables: skipped.join(L.list_separator) }) : null
    return { choices, wholeTitle: FileStem(name), disabledReason }
}

/** Path of a URL (does not show a Japanese file name as %E3...; as is if it cannot be decoded) */
const urlPathOf = (url: string) => {
    const path = new URL(url).pathname
    try { return decodeURIComponent(path) } catch { return path }
}

/** Result of one table: stage, row count, open the table / the failure reason and "Fix in step 3", created as name_1, replaced, guessed CRS */
const ResultRow = ({ s, r, onOpenTable, onAskAi }: { s: ImportState, r: BatchResult, onOpenTable: (uid: string) => void, onAskAi?: (prompt: string) => void }) => {
    const L = useImportLocale()
    const D = L.steps.done
    const res = s.resultOf(r.key)
    const record = res?.record ?? null
    const state = res?.state ?? "running"
        // Same as "Open table" on the job screen. For append, show the latest version (_live) first
    const live = record?.plan.kind === "table" && record.plan.table_mode === "append" ? record.summary?.live_uid : null
    const tableUid = live ?? record?.table_uid
    const progress = record?.progress
    const ratio = progress?.total_rows ? Math.min(1, (progress.processed_rows ?? 0) / progress.total_rows) : null
        // Do not show "Fix in step 3" for the result of a deleted table
    const fixable = !!s.multi?.tables.some(t => t.id === r.key)
    return (
        <Paper variant="outlined" style={styles.row} sx={{ borderColor: state === "failed" ? "error.main" : "divider" }}>
            <Box style={styles.rowHead}>
                {state === "succeeded" ? <Icon.Success fontSize="small" color="success" />
                    : state === "failed" ? <Icon.Error fontSize="small" color="error" />
                        : <CircularProgress size={16} />}
                <Typography variant="body2" sx={{ fontFamily: "monospace", fontWeight: 700, overflowWrap: "anywhere", flex: 1, minWidth: 0 }}>{r.label}</Typography>
                {state === "succeeded" && record?.row_count != null && (
                    <Typography variant="caption" sx={{ color: "text.secondary", fontFamily: "monospace" }}>{FormatText(L.job.summary.rows, { n: record.row_count })}</Typography>
                )}
            </Box>
            <Typography variant="caption" component="div" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
                {r.inputs.slice(0, BATCH_INPUTS_SHOWN).join(L.steps.fix.list_join)}
                {r.inputs.length > BATCH_INPUTS_SHOWN ? L.multi.results_more.replace("{n}", String(r.inputs.length - BATCH_INPUTS_SHOWN)) : ""}
            </Typography>
            {state === "running" && (
                <Box>
                    <LinearProgress variant={ratio === null ? "indeterminate" : "determinate"} value={(ratio ?? 0) * 100} />
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                        {!record || record.status === "queued" ? L.job.queued : progress ? L.job.stages[progress.stage] : L.job.running}
                        {progress?.stage === "writing" && progress.total_rows
                            ? ` · ${FormatText(L.job.rows, { n: (progress.processed_rows ?? 0), total: progress.total_rows })}`
                            : ""}
                    </Typography>
                </Box>
            )}
            {state === "failed" && (
                <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>
                    {/* For one that could not start (could not be sent), the reason at the time of sending; for one that started, the job's reason and the server (PG) text */}
                    {!r.importId ? r.error ?? ""
                        : record?.status === "canceled" ? L.job.canceled
                            : ImportErrorText(L, record?.error?.reason, record?.plan)}
                    {record?.error?.message && (
                        <Typography variant="caption" component="div" sx={{ mt: 0.5, fontFamily: "monospace", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                            {`${L.job.detail}: ${record.error.message}`}
                        </Typography>
                    )}
                </Alert>
            )}
            {/* Where to fix goes in a separate frame from the failure text (next to the text it would get wrapped into the middle of the text) */}
            {state === "failed" && fixable && (
                <Box>
                    <Button size="small" variant="outlined" color="warning" startIcon={<Icon.Edit />} onClick={() => s.backToSettings(r.key)}>{D.fix_table}</Button>
                </Box>
            )}
            {/* Send to the developer / Ask AI. Only when a job that started failed (one that could not be sent or was cancelled cannot be recorded) */}
            {state === "failed" && r.importId && record?.status === "failed" && <ImportFailureActions importUid={r.importId} record={record} onAskAi={onAskAi} />}
            {state === "succeeded" && r.shadows && (
                <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{D.shadows.replace("{table}", r.label).replace("{shadows}", r.shadows)}</Typography>
            )}
            {state === "succeeded" && r.replacedRows !== undefined && (
                <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>
                    {r.replacedRows !== null && r.replacedRows >= 0
                        ? FormatText(D.replaced, { table: r.label, rows: Math.round(r.replacedRows) }) : D.replaced_unknown.replace("{table}", r.label)}
                </Typography>
            )}
            {state === "succeeded" && r.unconfirmed.map((u, k) => (
                <Typography key={k} variant="caption" component="div" sx={{ color: "warning.main" }}>{UnconfirmedSridText(L, u)}</Typography>
            ))}
            {(state === "succeeded" || r.importId) && (
                <Stack direction="row" spacing={1} sx={{ justifyContent: "flex-end" }}>
                    {r.importId && <Button size="small" onClick={() => s.setImportId(r.importId)}>{L.dock.open_job}</Button>}
                    {state === "succeeded" && !record?.raster_uid && tableUid && (
                        <Button size="small" variant="contained" startIcon={<Icon.OpenInApp />} onClick={() => onOpenTable(tableUid)}>{live ? L.job.open_live : L.job.open}</Button>
                    )}
                </Stack>
            )}
        </Paper>
    )
}

/**
  * The whole of step 4: heading (importing, N tables imported, partly failed), files not imported, overall progress while importing, a link back to step 3 if there are failures,
  * results per table, and importing other files. For successful tables, "Open table" checks them on a map and a table (the table view)
 */
export const DoneStep = ({ s, batch, onOpenTable, onAskAi }: { s: ImportState, batch: BatchResult[], onOpenTable: (uid: string) => void, onAskAi?: (prompt: string) => void }) => {
    const L = useImportLocale()
    const D = L.steps.done
    const states = batch.map(r => s.resultOf(r.key)?.state ?? "running")
    const succeeded = states.filter(x => x === "succeeded").length
    const failed = states.filter(x => x === "failed").length
    const running = states.length - succeeded - failed
        // The row count is shown only when it is known for all the successful tables (rasters and jobs that could not be read have none)
    const counts = batch.flatMap(r => s.resultOf(r.key)?.state === "succeeded" ? [s.resultOf(r.key)?.record?.row_count ?? null] : [])
    const rows = counts.every(n => n != null) ? counts.reduce<number>((a, n) => a + (n ?? 0), 0) : null
    const title = running ? D.title_running : failed ? (succeeded ? D.title_failed : D.title_failed_all)
        : FormatText(rows !== null ? D.title_done : D.title_done_tables, { n: succeeded, rows: rows ?? 0 })
    const lead = running ? D.lead_running : failed ? (succeeded ? FormatText(D.lead_failed, { failed, n: succeeded }) : FormatText(D.lead_failed_all, { failed })) : null
        // Excluded files come from the job record (source of the Plan). The same list is in every Plan
    const save = running ? null : saveChoicesOf(L, s, batch, failed)
    const excluded = ExcludedEntriesText(L, _.uniq(batch.flatMap(r => {
        const source = s.resultOf(r.key)?.record?.plan.source
        return source?.type === "upload" ? source.excluded_entries ?? [] : []
    })))
    return (
        <Box style={styles.root}>
            <Box style={styles.head}>
                {!running && (failed ? <Icon.Error color="error" /> : <Icon.Success color="success" />)}
                <Typography variant="h6">{title}</Typography>
            </Box>
            {excluded && <Typography variant="body2" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>{excluded}</Typography>}
            {lead && <Typography variant="body2" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{lead}</Typography>}
            {running > 0 && <BatchProgress batch={batch} succeeded={succeeded} failed={failed} />}
            {s.scheduleError && <Alert severity="warning" sx={{ py: 0, whiteSpace: "pre-line" }}>{L.sync.schedule_failed.replace("{reason}", s.scheduleError)}</Alert>}
            {failed > 0 && (
                <Box>
                    <Button variant="contained" startIcon={<Icon.Edit />} onClick={() => s.backToSettings()}>{D.retry}</Button>
                </Box>
            )}
            {batch.map(r => <ResultRow key={r.key} s={s} r={r} onOpenTable={onOpenTable} onAskAi={onAskAi} />)}
            <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap" }}>
                {/* One button at the bottom left instead of a button per table. With 2 or more, choose all or one table */}
                {save && save.choices.length > 0 && (
                    <SaveScenarioButton choices={save.choices} rules={s.resultRules} wholeTitle={save.wholeTitle} disabledReason={save.disabledReason} size="medium" variant="outlined" />
                )}
                <Button variant={failed ? "outlined" : "contained"} startIcon={<Icon.Import />} onClick={s.again}>{L.multi.again}</Button>
                {!failed && s.preview && <Button onClick={() => s.backToSettings()}>{D.back}</Button>}
            </Stack>
        </Box>
    )
}
