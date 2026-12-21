import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Chip, IconButton, MenuItem, Switch, TextField, Tooltip, Typography } from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { AxiosError } from "axios"
import {
    IMPORT_FINISHED_STATUSES, type ImportIfExists, type ImportRecord, type ImportTablePlan, ParseImportPlan,
} from "kazamap-shared/types/import"
import {
    IMPORT_SCHEDULE_PRESETS, IMPORT_SCHEDULE_RUN_FINISHED, type ImportSchedulePreset, type ImportScheduleRecord, type ImportScheduleRunAccepted, ScheduleBlocker, ScheduleSourceTargetOf,
} from "kazamap-shared/types/import_schedule"
import { ScenarioPlanOf, USER_SCENARIO_TITLE_MAX, type UserScenarioRecord } from "kazamap-shared/types/user_scenarios"
import { getDialog } from "@_components/useDialog"
import type { TableDetail } from "kazamap-shared/types/tables"
import { useRef, useState } from "react"
import { ImportErrorText, ImportSyncText, LabelValue } from "./plan"
import { LocalTimeZone } from "./plan"
import { useImportSubmit } from "./upload"
import { SaveTableScenarioButton } from "./user_scenarios"
import { ScheduleRunDialog, ScheduleRunStageText } from "./schedule_run"
import { useNavigate } from "@tanstack/react-router"
import { CanSaveScenario, USER_SCENARIOS_QUERY_KEY } from "./user_scenarios_query"

// "Import" in the table's Info tab: the history of imports into this table, importing again with the same settings, and schedules (Sync tables).
// The history and schedules are visible only to the person who imported / registered and to an API admin (GET /imports?table= / GET /imports/schedules?table=).
// Importing again uses the previous Plan as is, changing only target.if_exists to replace (if it was error, replace).
// A schedule refers to a scenario. If the previous Plan was an automatic fetch of a pack, that scenario; otherwise the previous settings are saved as a scenario (asking for a name).
// Uploaded files do not remain on the server, so the user chooses the file again and it is sent with the same Plan (the format must be the same as last time).
// A whole-scenario schedule can also be reached from any of its destination tables and has the same actions (it shows "Update together with n other tables").
// A run in progress shows its stage and counts, and "View run" opens the run screen (schedule_run.tsx). After "Run now", the queued run is opened too

const styles = {
    row: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" },
    item: { display: "flex", flexDirection: "column", gap: "0.125rem", padding: "0.375rem 0" },
    list: { display: "flex", flexDirection: "column" },
} satisfies StyleSet

const HISTORY_SHOWN = 10
const SCHEDULE_PRESET_KEYS = Object.keys(IMPORT_SCHEDULE_PRESETS) as ImportSchedulePreset[]

/** Turns the previous Plan into one that imports again (replaces a table of the same name; the schema already exists, so it is not created) */
const reimportPlan = (plan: ImportTablePlan, filename?: string): ImportTablePlan => ({
    ...plan,
    ...(filename && plan.source.type === "upload" ? { source: { ...plan.source, filename } } : {}),
    target: { ...plan.target, create_schema: false, if_exists: plan.target.if_exists === "error" ? "replace" : plan.target.if_exists },
})

export const TableImportSection = ({ detail, enabled, formatDate }: {
    detail: TableDetail
        /** Fetched when the Info tab is opened */
    enabled: boolean
    formatDate: (v: string | null | undefined) => string
}) => {
    const L = useImportLocale()
    const S = L.sync
    const { GetRows, GetFirst, PostFirst, PutFirst, Delete } = UseApiManager()
    const submitImport = useImportSubmit()
    const queryClient = useQueryClient()
    const fileRef = useRef<HTMLInputElement>(null)
    const [message, setMessage] = useState<{ severity: "success" | "error", text: string } | null>(null)
    const [busy, setBusy] = useState(false)
        /** The run screen that is open (a schedule's run, or one queued by "Run now"; null is the last run) */
    const [runDialog, setRunDialog] = useState<{ uid: string, runId: string | null } | null>(null)
    const navigate = useNavigate()

    const history = useQuery({
        queryKey: ["imports", "history", detail.uid],
        queryFn: () => GetRows<ImportRecord>("imports", { table: detail.uid }),
        enabled,
                // If any is running, fetch again until it finishes
        refetchInterval: q => (q.state.data ?? []).some(r => !IMPORT_FINISHED_STATUSES.includes(r.status)) ? 2000 : false,
    })
    const schedules = useQuery({
        queryKey: ["imports", "schedules", detail.uid],
        queryFn: () => GetRows<ImportScheduleRecord>("imports/schedules", { table: detail.uid }),
        enabled,
                // If the previous run has not finished, fetch again until it does (the previous result, consecutive failures and the reason it stopped change)
        refetchInterval: q => (q.state.data ?? []).some(s => s.last_run && !IMPORT_SCHEDULE_RUN_FINISHED.includes(s.last_run.status)) ? 2000 : false,
    })
    const targets = useQuery({ queryKey: ["imports", "targets"], queryFn: () => GetFirst<{ sync: { enabled: boolean } }>("imports/targets").then(r => r ?? null), enabled })

    const records = history.data ?? []
        // The import of a whole-scenario schedule's run is one that put the file the run fetched (source.type: upload), so it is not used as the source of importing again
        // (the user would have to choose the file again). The original URL import is used
    const last = records.find(r => r.status === "succeeded" && r.plan.kind === "table" && !(r.schedule_uid && r.plan.source.type === "upload"))
    const plan = last?.plan.kind === "table" ? reimportPlan(last.plan) : null
        // Whether it passes the current validation (the Plan version went up, append has no key, etc.). If not, issues
    const parsed = plan ? ParseImportPlan(plan) : null
    const planIssues = parsed && !parsed.ok ? parsed.issues : null
    const scheduleBlocker = plan ? ScheduleBlocker(plan) : null
    const refresh = () => Promise.all([
        queryClient.invalidateQueries({ queryKey: ["imports", "history", detail.uid] }),
        queryClient.invalidateQueries({ queryKey: ["imports", "schedules", detail.uid] }),
    ])
    const failure = (e: unknown) => {
        const data = (e as AxiosError<{ reason?: string, message?: string }>)?.response?.data
        setMessage({ severity: "error", text: S.reimport_failed.replace("{reason}", data?.reason ? ImportErrorText(L, data.reason) : String((e as Error)?.message ?? e)) })
    }
    const run = async (fn: () => Promise<unknown>, success?: string) => {
        setBusy(true)
        setMessage(null)
        try {
            await fn()
            if (success) { setMessage({ severity: "success", text: success }) }
            await refresh()
        } catch (e) {
            failure(e)
        } finally {
            setBusy(false)
        }
    }

        /** Imports again with the same settings (URL and scenario as they are; an upload with the chosen file) */
    const reimport = (file?: File) => run(async () => {
        if (!plan) { return }
                // The file is put with a resumable upload (tus) and then sent
        await submitImport(file ? reimportPlan(plan, file.name) : plan, file ?? null)
    }, S.reimport_started)

    const addSchedule = async () => {
        const sourceTarget = plan ? ScheduleSourceTargetOf(plan) : null
        if (!plan || !sourceTarget) { return }
        const pack = plan.source.type === "scenario" && plan.scenario ? { id: plan.scenario.id } : null
        const name = pack ? null : (await getDialog().prompt(S.schedule_prompt, {
            title: S.add_schedule, defaultValue: plan.target.label ?? plan.target.table, inputProps: { label: S.schedule_scenario_name, slotProps: { htmlInput: { maxLength: USER_SCENARIO_TITLE_MAX } } },
        }))?.trim()
        if (!pack && !name) { return }
        await run(async () => {
            const scenario = pack ?? { uid: (await PostFirst<UserScenarioRecord>("scenarios/user", { title: name, plan: ScenarioPlanOf(plan) }))!.uid }
            if (!pack) { void queryClient.invalidateQueries({ queryKey: USER_SCENARIOS_QUERY_KEY }) }
            await PostFirst("imports/schedules", { scenario, ...sourceTarget, pattern: IMPORT_SCHEDULE_PRESETS.daily, timezone: LocalTimeZone() })
        })
    }
    const updateSchedule = (s: ImportScheduleRecord, change: { enabled?: boolean, pattern?: string }) => run(() => PutFirst(`imports/schedules/${s.uid}`, change))
    const runSchedule = (s: ImportScheduleRecord) => run(async () => {
        const accepted = await PostFirst<ImportScheduleRunAccepted>(`imports/schedules/${s.uid}/run`)
        if (accepted) { setRunDialog({ uid: s.uid, runId: accepted.run_id }) }
    })
    const deleteSchedule = (s: ImportScheduleRecord) => {
        if (window.confirm(S.delete_confirm)) { void run(() => Delete(`imports/schedules/${s.uid}`)) }
    }

        // Not shown if the record cannot be seen (not the person who imported, not an admin, or made by a path other than kazamap)
    if (!enabled || (history.isSuccess && records.length === 0 && (schedules.data ?? []).length === 0)) {
        return history.isSuccess ? <Typography variant="body2" sx={{ color: "text.disabled" }}>{S.no_history}</Typography> : null
    }

    const mode = (ifExists: ImportIfExists) => S.if_exists[ifExists]
    const sourceLabel = plan?.source.type === "url" ? plan.source.url : plan?.source.type === "scenario" ? plan.scenario?.id : plan?.source.type === "upload" ? plan.source.filename : null
    const scenarioOf = (pattern: string) => SCHEDULE_PRESET_KEYS.find(k => IMPORT_SCHEDULE_PRESETS[k] === pattern)

    return (
        <Box style={styles.list}>
            {message && <Alert severity={message.severity} sx={{ py: 0, mb: 1, whiteSpace: "pre-line" }} onClose={() => setMessage(null)}>{message.text}</Alert>}
            {plan && (
                <Box style={styles.item}>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{S.source}</Typography>
                    <Typography variant="body2" sx={{ wordBreak: "break-all" }}>{sourceLabel ?? "-"}</Typography>
                    <Box style={styles.row} sx={{ mt: 0.5 }}>
                        {plan.source.type === "upload"
                            ? (
                                <>
                                    <input ref={fileRef} type="file" hidden onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) { void reimport(f) } }} />
                                    <Button size="small" variant="outlined" startIcon={<Icon.Import />} disabled={busy || !!planIssues} onClick={() => fileRef.current?.click()}>{S.reimport_file}</Button>
                                </>
                            )
                            : <Button size="small" variant="outlined" startIcon={<Icon.Reload />} disabled={busy || !!planIssues} onClick={() => reimport()}>{S.reimport}</Button>}
                        {targets.data?.sync.enabled && !scheduleBlocker && !planIssues && (schedules.data ?? []).length === 0 && (
                            <Button size="small" variant="outlined" startIcon={<Icon.ScheduledRun />} disabled={busy} onClick={() => void addSchedule()}>{S.add_schedule}</Button>
                        )}
                        {last?.plan.kind === "table" && CanSaveScenario(last.plan) && !planIssues && <SaveTableScenarioButton plan={last.plan} />}
                    </Box>
                    <Typography variant="caption" sx={{ color: planIssues ? "warning.main" : "text.secondary" }}>
                        {planIssues
                            ? planIssues.map(i => i.reason && Object.hasOwn(L.issues, i.reason) ? L.issues[i.reason as keyof typeof L.issues] : i.message).join(" / ")
                            : S.reimport_hint.replace("{mode}", mode(plan.target.if_exists))}
                    </Typography>
                </Box>
            )}

            {(schedules.data ?? []).length > 0 && (
                <Box style={styles.item}>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{S.schedules}</Typography>
                    {schedules.data!.map(s => (
                        <Box key={s.uid} style={styles.item} sx={{ borderBottom: 1, borderColor: "divider" }}>
                            <Box style={styles.row}>
                                <Tooltip title={S.enabled}>
                                    <Switch size="small" checked={s.enabled} disabled={busy} onChange={e => updateSchedule(s, { enabled: e.target.checked })} />
                                </Tooltip>
                                <TextField
                                    select
                                    size="small"
                                    value={scenarioOf(s.pattern) ?? "custom"}
                                    disabled={busy}
                                    onChange={e => { const k = e.target.value as ImportSchedulePreset; if (IMPORT_SCHEDULE_PRESETS[k]) { void updateSchedule(s, { pattern: IMPORT_SCHEDULE_PRESETS[k] }) } }}
                                    sx={{ minWidth: "12rem" }}
                                >
                                    {SCHEDULE_PRESET_KEYS.map(k => <MenuItem key={k} value={k} dense>{S.frequencies[k]}</MenuItem>)}
                                    <MenuItem value="custom" dense disabled>{LabelValue(L, S.frequencies.custom, s.pattern)}</MenuItem>
                                </TextField>
                                <Tooltip title={S.run_now}>
                                    <span><IconButton size="small" disabled={busy} onClick={() => runSchedule(s)} aria-label={S.run_now}><Icon.Run fontSize="small" /></IconButton></span>
                                </Tooltip>
                                <Tooltip title={S.run.open}>
                                    <IconButton size="small" onClick={() => setRunDialog({ uid: s.uid, runId: null })} aria-label={S.run.open}><Icon.History fontSize="small" /></IconButton>
                                </Tooltip>
                                <Tooltip title={S.delete}>
                                    <span><IconButton size="small" disabled={busy} onClick={() => deleteSchedule(s)} aria-label={S.delete}><Icon.Delete fontSize="small" /></IconButton></span>
                                </Tooltip>
                            </Box>
                            <Typography variant="caption" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
                                {s.scenario_title ? FormatText(S.scenario, { title: s.scenario_title }) : S.scenario_missing}
                            </Typography>
                            {s.targets && s.target_tables.length > 1 && (
                                <Typography variant="caption" sx={{ color: "text.secondary" }}>{FormatText(S.whole_together, { n: s.target_tables.length - 1 })}</Typography>
                            )}
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>
                                {[
                                    s.next_run_at ? S.next_run.replace("{at}", formatDate(s.next_run_at)) : null,
                                    s.last_run ? S.last_run.replace("{at}", formatDate(s.last_run.finished_at ?? s.last_run.started_at))
                                        .replace("{status}", ScheduleRunStageText(L, s.last_run) ?? S.statuses[s.last_run.status]) : null,
                                    s.timezone !== LocalTimeZone() ? s.timezone : null,
                                ].filter(Boolean).join(L.list_separator)}
                            </Typography>
                            {s.consecutive_failures > 0 && (
                                <Typography variant="caption" sx={{ color: "warning.main", whiteSpace: "pre-line" }}>
                                    {s.last_run?.error
                                        ? LabelValue(L, FormatText(S.failures, { n: s.consecutive_failures }), ImportErrorText(L, s.last_run.error.reason))
                                        : FormatText(S.failures, { n: s.consecutive_failures })}
                                </Typography>
                            )}
                            {s.disabled_reason && <Typography variant="caption" sx={{ color: "warning.main" }}>{S.disabled_reasons[s.disabled_reason]}</Typography>}
                        </Box>
                    ))}
                </Box>
            )}
            {(x => x && (
                <ScheduleRunDialog schedule={x} open initialRunId={runDialog!.runId} onClose={() => setRunDialog(null)}
                    onOpenJob={id => { setRunDialog(null); void navigate({ to: "/import/$id", params: { id } }) }} />
            ))(runDialog ? (schedules.data ?? []).find(r => r.uid === runDialog.uid) : undefined)}

            <Box style={styles.item}>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{S.history}</Typography>
                {records.slice(0, HISTORY_SHOWN).map(r => (
                    <Box key={r.uid} style={styles.item} sx={{ borderBottom: 1, borderColor: "divider" }}>
                        <Box style={styles.row}>
                            <Chip
                                size="small"
                                variant="outlined"
                                label={S.statuses[r.status]}
                                color={r.status === "succeeded" ? "success" : r.status === "failed" ? "error" : "default"}
                            />
                            {r.schedule_uid && <Tooltip title={S.schedules}><Icon.ScheduledRun fontSize="small" sx={{ color: "text.secondary" }} /></Tooltip>}
                            <Typography variant="caption">{formatDate(r.finished_at ?? r.created_at)}</Typography>
                            {r.row_count !== null && <Typography variant="caption" sx={{ color: "text.secondary" }}>{FormatText(L.job.summary.rows, { n: r.row_count })}</Typography>}
                        </Box>
                        {r.summary?.sync && <Typography variant="caption" sx={{ color: "text.secondary" }}>{ImportSyncText(L, r.summary.sync)}</Typography>}
                        {r.error && (
                            <Typography variant="caption" sx={{ color: r.status === "canceled" ? "text.secondary" : "error.main", whiteSpace: "pre-line" }}>
                                {ImportErrorText(L, r.error.reason)}{r.error.message ? FormatText(L.paren, { text: r.error.message }) : ""}
                            </Typography>
                        )}
                    </Box>
                ))}
            </Box>
        </Box>
    )
}
