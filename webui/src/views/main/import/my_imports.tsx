import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale, useMyPageLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, ButtonBase, Chip, IconButton, LinearProgress, Switch, Tooltip, Typography } from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { AxiosError } from "axios"
import { IMPORT_FINISHED_STATUSES, type ImportPlan, type ImportRecord, type ImportStatus } from "kazamap-shared/types/import"
import { IMPORT_SCHEDULE_PRESETS, IMPORT_SCHEDULE_RUN_FINISHED, type ImportSchedulePreset, type ImportScheduleRecord, type ImportScheduleRunAccepted } from "kazamap-shared/types/import_schedule"
import { useState } from "react"
import { FormatDateTime } from "../users/api"
import { ImportFailureActions } from "./failure_report"
import { ImportErrorText, LabelValue } from "./plan"
import { ScheduleRunDialog, ScheduleRunStageText, ScheduleTargetLabel } from "./schedule_run"

// "Imports" and "Schedules" sections of My account. Even for an admin, only the user's own.
//   Imports: GET /imports (no filter = those the user started; runs queued by a schedule also belong to the person who registered it). A row opens the job screen.
//     Under a failed row are the same "Send to the developer" and "Ask AI" as the job screen (failure_report.tsx; the row is one big button, so they cannot go inside it).
//   Schedules: GET /imports/schedules?mine=1. Only stop, resume and run now (changing the frequency and deleting are in the Info tab of the destination table = table_sync.tsx).
//     A run in progress shows its stage and counts in the row, and "View run" opens the run screen (schedule_run.tsx). After "Run now", the queued run is opened too

const POLL_MS = 2000
const SCHEDULE_PRESET_KEYS = Object.keys(IMPORT_SCHEDULE_PRESETS) as ImportSchedulePreset[]

const styles = {
    root: { position: "relative", display: "flex", flexDirection: "column", gap: "0.75rem" },
    progress: { position: "absolute", top: -8, left: 0, right: 0 },
    list: { display: "flex", flexDirection: "column" },
    item: {
        display: "flex",
        flexDirection: "column",
        alignItems: "stretch",
        gap: "0.25rem",
        width: "100%",
        padding: "0.5rem 0.5rem",
        textAlign: "left",
    },
    row: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap", minWidth: 0 },
    name: { minWidth: 0, overflowWrap: "anywhere" },
        // "Send to the developer" and "Ask AI" under a failed row (aligned with the row's padding)
    actions: { padding: "0 0.5rem 0.5rem" },
} satisfies StyleSet

/** Display name of the import source. For a URL only the host (the path and query may contain a key; decided the same way as notifications = notifySourceName of schedule.ts) */
const sourceLabel = (source: ImportPlan["source"], sourceName: string | null): string | null => {
    if (source.type !== "url") { return sourceName }
    try {
        return new URL(source.url).host
    } catch {
        return "URL"
    }
}

const formatAt = (iso: string | null) => iso ? FormatDateTime(iso) : "-"

const targetLabel = (schema: string | null, table: string | null) => schema && table ? `${schema}.${table}` : null

const StatusChip = ({ status }: { status: ImportStatus }) => {
    const L = useImportLocale()
    return (
        <Chip
            size="small"
            variant="outlined"
            label={L.sync.statuses[status]}
            color={status === "succeeded" ? "success" : status === "failed" ? "error" : status === "running" ? "primary" : "default"}
        />
    )
}

/** The user's own imports (newest first). A row opens the job screen (onOpenJob; the caller closes the dialog). onAskAi only when AI is available ("Ask AI" on a failed row) */
export const MyImportsPanel = ({ onOpenJob, onAskAi }: { onOpenJob: (importId: string) => void, onAskAi?: (prompt: string) => void }) => {
    const L = useMyPageLocale().imports
    const LI = useImportLocale()
    const { GetRows } = UseApiManager()
    const imports = useQuery({
        queryKey: ["imports", "mine"],
        queryFn: () => GetRows<ImportRecord>("imports"),
                // If any is running or waiting, fetch again until it finishes
        refetchInterval: q => (q.state.data ?? []).some(r => !IMPORT_FINISHED_STATUSES.includes(r.status)) ? POLL_MS : false,
    })
    const records = imports.data ?? []

    return (
        <Box style={styles.root}>
            {imports.isFetching && <LinearProgress style={styles.progress} />}
            {/* The explanation is the "?" in the heading of My account */}
            {imports.isError && <Alert severity="error">{L.load_failed}</Alert>}
            {imports.isSuccess && records.length === 0 && <Typography variant="body2" sx={{ color: "text.disabled" }}>{L.empty}</Typography>}
            <Box style={styles.list}>
                {records.map(r => {
                    const target = targetLabel(r.target_schema, r.target_table)
                    const source = sourceLabel(r.plan.source, r.source_name)
                    return (
                        <Box key={r.uid} sx={{ borderBottom: 1, borderColor: "divider" }}>
                        <ButtonBase
                            onClick={() => onOpenJob(r.uid)}
                            style={styles.item}
                            sx={{ "&:hover": { bgcolor: "action.hover" } }}
                        >
                            <Box style={styles.row}>
                                <StatusChip status={r.status} />
                                <Typography variant="body2" style={styles.name} sx={{ fontWeight: 700 }}>
                                    {target ?? (r.plan.kind === "raster" ? L.raster : "-")}
                                </Typography>
                                {r.schedule_uid && <Tooltip title={L.scheduled}><Icon.ScheduledRun fontSize="small" sx={{ color: "text.secondary" }} /></Tooltip>}
                            </Box>
                            <Box style={styles.row}>
                                <Typography variant="caption" color="text.secondary">{FormatDateTime(r.started_at ?? r.created_at)}</Typography>
                                {r.row_count !== null && <Typography variant="caption" color="text.secondary">{FormatText(LI.job.summary.rows, { n: r.row_count })}</Typography>}
                                {source && <Typography variant="caption" color="text.secondary" style={styles.name}>{source}</Typography>}
                            </Box>
                            {r.error && <Typography variant="caption" sx={{ color: r.status === "canceled" ? "text.secondary" : "error.main", whiteSpace: "pre-line" }}>{ImportErrorText(LI, r.error.reason)}</Typography>}
                        </ButtonBase>
                        {r.status === "failed" && (
                            <Box style={styles.actions}>
                                <ImportFailureActions importUid={r.uid} record={r} onAskAi={onAskAi} />
                            </Box>
                        )}
                        </Box>
                    )
                })}
            </Box>
        </Box>
    )
}

/** Schedules the user registered. Stop, resume, run now, view run. Opens the destination table (onOpenTable; Info tab) and the job screen of a run's import (onOpenJob) */
export const MySchedulesPanel = ({ onOpenTable, onOpenJob, onNotice }: {
    onOpenTable: (tableUid: string) => void, onOpenJob: (importId: string) => void, onNotice: (text: string) => void,
}) => {
    const L = useMyPageLocale().schedules
    const LI = useImportLocale()
    const S = LI.sync
    const { GetRows, PutFirst, PostFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
        /** The run screen that is open (a schedule's run, or one queued by "Run now"; null is the last run) */
    const [runDialog, setRunDialog] = useState<{ uid: string, runId: string | null } | null>(null)

    const schedules = useQuery({
        queryKey: ["imports", "schedules", "mine"],
        queryFn: () => GetRows<ImportScheduleRecord>("imports/schedules", { mine: "1" }),
                // If the previous run has not finished, fetch again until it does (the previous result, consecutive failures and the reason it stopped change)
        refetchInterval: q => (q.state.data ?? []).some(s => s.last_run && !IMPORT_SCHEDULE_RUN_FINISHED.includes(s.last_run.status)) ? POLL_MS : false,
    })
    const rows = schedules.data ?? []

    const run = async (fn: () => Promise<unknown>, success?: string) => {
        setBusy(true)
        setError(null)
        try {
            await fn()
            if (success) { onNotice(success) }
                        // The Info tab of the table (table_sync.tsx) and the imports section look at the same thing
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ["imports", "schedules"] }),
                queryClient.invalidateQueries({ queryKey: ["imports", "history"] }),
                queryClient.invalidateQueries({ queryKey: ["imports", "mine"] }),
            ])
        } catch (e) {
            const data = (e as AxiosError<{ reason?: string, message?: string }>)?.response?.data
            setError(S.reimport_failed.replace("{reason}", data?.reason ? ImportErrorText(LI, data.reason) : String((e as Error)?.message ?? e)))
        } finally {
            setBusy(false)
        }
    }
    const frequency = (pattern: string) => {
        const scenario = SCHEDULE_PRESET_KEYS.find(k => IMPORT_SCHEDULE_PRESETS[k] === pattern)
        return scenario ? S.frequencies[scenario] : LabelValue(LI, S.frequencies.custom, pattern)
    }

    return (
        <Box style={styles.root}>
            {(schedules.isFetching || busy) && <LinearProgress style={styles.progress} />}
            {/* The explanation is the "?" in the heading of My account */}
            {schedules.isError && <Alert severity="error">{L.load_failed}</Alert>}
            {error && <Alert severity="error" onClose={() => setError(null)} sx={{ whiteSpace: "pre-line" }}>{error}</Alert>}
            {schedules.isSuccess && rows.length === 0 && <Typography variant="body2" sx={{ color: "text.disabled" }}>{L.empty}</Typography>}
            <Box style={styles.list}>
                {rows.map(s => {
                    const target = ScheduleTargetLabel(LI, s)
                    const source = sourceLabel(s.source, s.source_name)
                    const stage = s.last_run ? ScheduleRunStageText(LI, s.last_run) : null
                    return (
                        <Box key={s.uid} style={styles.item} sx={{ borderBottom: 1, borderColor: "divider" }}>
                            <Box style={styles.row}>
                                <Tooltip title={S.enabled}>
                                    <Switch
                                        size="small"
                                        checked={s.enabled}
                                        disabled={busy}
                                        onChange={e => void run(() => PutFirst(`imports/schedules/${s.uid}`, { enabled: e.target.checked }))}
                                        slotProps={{ input: { "aria-label": S.enabled } }}
                                    />
                                </Tooltip>
                                <Typography variant="body2" style={styles.name} sx={{ fontWeight: 700, flex: 1 }}>{target ?? "-"}</Typography>
                                <Tooltip title={S.run_now}>
                                    <span>
                                        <IconButton
                                            size="small"
                                            disabled={busy}
                                            onClick={() => void run(async () => {
                                                const accepted = await PostFirst<ImportScheduleRunAccepted>(`imports/schedules/${s.uid}/run`)
                                                if (accepted) { setRunDialog({ uid: s.uid, runId: accepted.run_id }) }
                                            })}
                                            aria-label={S.run_now}
                                        >
                                            <Icon.Run fontSize="small" />
                                        </IconButton>
                                    </span>
                                </Tooltip>
                                <Tooltip title={S.run.open}>
                                    <IconButton size="small" onClick={() => setRunDialog({ uid: s.uid, runId: null })} aria-label={S.run.open} data-tour="my.schedule.runs">
                                        <Icon.History fontSize="small" />
                                    </IconButton>
                                </Tooltip>
                                {s.table_uid && (
                                    <Tooltip title={L.open_table}>
                                        <IconButton size="small" onClick={() => onOpenTable(s.table_uid!)} aria-label={L.open_table}>
                                            <Icon.OpenInApp fontSize="small" />
                                        </IconButton>
                                    </Tooltip>
                                )}
                            </Box>
                            <Box style={styles.row}>
                                <Typography variant="caption" color="text.secondary">{frequency(s.pattern)}</Typography>
                                {s.next_run_at && <Typography variant="caption" color="text.secondary">{S.next_run.replace("{at}", FormatDateTime(s.next_run_at))}</Typography>}
                                {s.last_run && (
                                    <Typography variant="caption" color={stage ? "primary" : "text.secondary"}>
                                        {S.last_run.replace("{at}", formatAt(s.last_run.finished_at ?? s.last_run.started_at)).replace("{status}", stage ?? S.statuses[s.last_run.status])}
                                    </Typography>
                                )}
                                {source && <Typography variant="caption" color="text.secondary" style={styles.name}>{source}</Typography>}
                            </Box>
                            {s.consecutive_failures > 0 && (
                                <Typography variant="caption" sx={{ color: "warning.main", whiteSpace: "pre-line" }}>
                                    {s.last_run?.error
                                        ? LabelValue(LI, FormatText(S.failures, { n: s.consecutive_failures }), ImportErrorText(LI, s.last_run.error.reason))
                                        : FormatText(S.failures, { n: s.consecutive_failures })}
                                </Typography>
                            )}
                            {s.disabled_reason && <Typography variant="caption" sx={{ color: "warning.main" }}>{S.disabled_reasons[s.disabled_reason]}</Typography>}
                        </Box>
                    )
                })}
            </Box>
            {(d => d && (
                <ScheduleRunDialog schedule={d.schedule} open initialRunId={d.runId} onClose={() => setRunDialog(null)} onOpenJob={id => { setRunDialog(null); onOpenJob(id) }} />
            ))(runDialog && (x => x ? { schedule: x, runId: runDialog.runId } : null)(rows.find(r => r.uid === runDialog.uid)))}
        </Box>
    )
}
