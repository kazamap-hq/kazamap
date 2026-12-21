import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, IconButton, MenuItem, Paper, Radio, RadioGroup, Snackbar, Stack,
    type SxProps, TextField, type Theme, Tooltip, Typography,
} from "@mui/material"
import { useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import type { AxiosError } from "axios"
import type { ImportTablePlan } from "kazamap-shared/types/import"
import type { ImportSeriesRules } from "kazamap-shared/ingest/series"
import {
    ExportUserScenario, ScenarioPlanOf, USER_SCENARIO_HINT_MAX, USER_SCENARIO_TITLE_MAX, type ScenarioTableDef, type ScenarioTableMatchDef, type UserScenarioRecord,
    type UserScenarioScheduleUse,
} from "kazamap-shared/types/user_scenarios"
import { useState } from "react"
import { ImportErrorText } from "./plan"
import type { ImportState } from "./use_import_state"
import { USER_SCENARIOS_QUERY_KEY, useUserScenarios } from "./user_scenarios_query"

// User scenarios.
//   SaveScenarioButton: "Keep as a scenario" from the import result (step 4, job screen) and the Info tab. A template made from the Plan without the file and destination is
//     either kept as new or overwrites the user's own (editable) scenario (all written items are fixed).
//   UserScenariosDialog: list of saved scenarios. Rename and delete (the creator and admin), and export (the pack definition as JSON).
//     It is opened from the saved scenario field of the entry (scenario_entry.tsx). "Import with this scenario" is of two kinds: scenarios that match a dropped file are shown
//     in steps 1 to 3 (use_import_state.ts), and one chosen at the entry

const styles = {
    item: { padding: "0.625rem 0.75rem", display: "flex", alignItems: "flex-start", gap: "0.5rem" },
    itemBody: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: "0.125rem" },
    list: { display: "flex", flexDirection: "column", gap: "0.5rem" },
} satisfies StyleSet

const reasonOf = (e: unknown) => (e as AxiosError<{ reason?: string }>)?.response?.data?.reason ?? null
/** Items with problems in the save check (400 invalid_plan) (the path of detail; the leading plan is removed) */
const failedItemsOf = (e: unknown): string[] => {
    const detail = (e as AxiosError<{ detail?: unknown }>)?.response?.data?.detail
    if (!Array.isArray(detail)) { return [] }
    const paths = detail.map(i => Array.isArray(i?.path) ? (i.path as unknown[]).filter((p, n) => !(n === 0 && p === "plan")).join(".") : "").filter(p => p)
    return [...new Set(paths)]
}

/** Tables that can be chosen in "Keep as a scenario" (the button at the bottom left of step 4 lists the tables that were imported successfully) */
export interface SaveScenarioChoice {
    key: string
        /** Name shown in the dropdown and the note (schema.table) */
    label: string
    plan: ImportTablePlan
        /** uid of the saved scenario applied in this import. If it is editable, it opens with overwrite chosen */
    usedScenario?: string | null
        /** usedScenario is a whole scenario. It is the default for overwrite only when keeping the whole (overwriting with one table would turn it back into a one-table scenario) */
    usedWhole?: boolean
        /** How the whole scenario was applied (scenarioRule and scenarioMatch of BatchResult) */
    rule?: number | null
    match?: ScenarioTableMatchDef | null
}

/** Scope to keep: the whole, or one table (key of SaveScenarioChoice) */
const WHOLE = "\u0000whole"

/**
  * tables of the whole scenario. A table made by a rule is rule, others are match.
  * - If several tables have the same rule, only the first; the later ones are noted as sameAs if their format is the same as the first, otherwise moved to match
  * - match is in order of more columns (the one that matches in finer detail first; matching goes in order, so that one is not taken by one with fewer columns). Those with the same format and columns are both included
  * - A table with neither rule nor match (column names could not be read) is skipped (the whole cannot be kept; the button of step 4 is disabled)
 */
export const WholeScenarioTablesOf = (choices: SaveScenarioChoice[]) => {
    const firstOf = new Map<number, { label: string, format: string }>()
    const ruled: ScenarioTableDef[] = []
    const matched: ScenarioTableDef[] = []
    const sameAs: { table: string, first: string }[] = []
    const skipped: string[] = []
    for (const c of choices) {
        const plan = ScenarioPlanOf(c.plan)
        const first = c.rule != null ? firstOf.get(c.rule) : undefined
        if (c.rule != null && !first) {
            firstOf.set(c.rule, { label: c.label, format: plan.format })
            ruled.push({ rule: c.rule, match: null, plan })
        } else if (first && first.format === plan.format) {
            sameAs.push({ table: c.label, first: first.label })
        } else if (c.match) {
            matched.push({ rule: null, match: c.match, plan })
        } else {
            skipped.push(c.label)
        }
    }
    return { tables: [...ruled, ..._.sortBy(matched, t => -(t.match?.columns.length ?? 0))], sameAs, skipped }
}

/**
  * "Keep as a scenario" button and dialog. With one choice, it is a one-table scenario of that table (no grouping rule is attached).
  * With 2 or more (bottom left of step 4), the "Scope to keep" dropdown chooses the whole (grouping rule + reading of all tables) or one table
  * (the default is the whole). Overwrite is in the same dialog: overwriting with the whole makes it a whole scenario, and overwriting with one table makes it a one-table scenario
 */
export const SaveScenarioButton = ({ choices, rules = null, wholeTitle, size = "small", variant = "text", disabledReason = null }: {
    choices: SaveScenarioChoice[],
        /** Why it cannot be pressed (in step 4, when there is a failed table or a table whose column names could not be read). Disables the button and shows it on hover */
    disabledReason?: string | null,
        /** Grouping rule to keep in the whole scenario (the one used by the import) */
    rules?: ImportSeriesRules | null,
        /** Default name of the whole scenario (the zip name) */
    wholeTitle?: string,
    size?: "small" | "medium",
    variant?: "text" | "outlined",
}) => {
    const L = useImportLocale()
    const U = L.user_scenario
    const { GetRows, PostFirst, PutFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const [open, setOpen] = useState(false)
    const [scope, setScope] = useState(WHOLE)
    const [mode, setMode] = useState<"new" | "overwrite">("new")
    const [title, setTitle] = useState("")
    const [hint, setHint] = useState("")
    const [target, setTarget] = useState("")
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState<{ severity: "success" | "error", text: string } | null>(null)
    const list = useUserScenarios(open)
    const multiple = choices.length > 1
    const whole = multiple && scope === WHOLE
    const chosen = whole ? null : choices.find(c => c.key === scope) ?? choices[0]
    const wholeTables = whole ? WholeScenarioTablesOf(choices) : null
        // When overwriting with the whole, a one-table scenario used by a schedule cannot be chosen (a schedule takes only a one-table scenario; overwriting would make it fail from the next run)
    const blocked = (r: UserScenarioRecord) => whole && r.plan !== null && r.schedule_count > 0
    const editable = (list.data ?? []).filter(r => r.editable)

        /** When the scope is chosen again, the default name and overwrite target also become those of that scope */
    const reset = (next: string) => {
        const c = next === WHOLE ? null : choices.find(x => x.key === next) ?? choices[0]
                // Whole: the whole scenario that was applied, if there is one. One table: the one-table scenario applied to that table
        const wholeUsed = _.uniq(choices.flatMap(x => x.usedWhole && x.usedScenario ? [x.usedScenario] : []))
        const used = c ? (c.usedWhole ? null : c.usedScenario ?? null) : wholeUsed.length === 1 ? wholeUsed[0] : null
        setScope(next)
        setMode(used ? "overwrite" : "new")
        setTitle(c ? c.plan.target.label ?? c.plan.target.table : wholeTitle ?? "")
        setTarget(used ?? "")
    }
    const start = () => {
        reset(multiple ? WHOLE : choices[0].key)
        setHint("")
        setMessage(null)
        setOpen(true)
    }
    /**
          * Before overwriting, lists and confirms the schedules of other people that use this scenario (changing it changes them from the next run; telling them is left to the user).
          * Not saved if cancelled
     */
    const confirmOverwrite = async () => {
        const uses = await GetRows<UserScenarioScheduleUse>(`scenarios/user/${target}/schedules`) ?? []
        if (!uses.length) { return true }
        const lines = uses.map(u => FormatText(U.overwrite_uses_row, { owner: u.owner_name ?? U.unknown_user, table: `${u.target_schema}.${u.target_table}` }))
        return await getDialog().confirm([U.overwrite_uses_lead, "", ...lines].join("\n"), { title: U.overwrite_uses_title, okLabel: U.overwrite_uses_ok, cancelLabel: U.cancel })
    }
    const save = async () => {
        setBusy(true)
        setMessage(null)
        try {
            if (mode === "overwrite" && !await confirmOverwrite()) { return }
                        // The whole sends tables and the rule (if there is no rule, null is sent so an overwrite does not keep the previous rule); one table sends only plan
            const body = wholeTables ? { tables: wholeTables.tables, series_rules: rules } : { plan: ScenarioPlanOf(chosen!.plan) }
            const saved = mode === "new"
                ? await PostFirst<UserScenarioRecord>("scenarios/user", { ...body, title, hint: hint || null })
                : await PutFirst<UserScenarioRecord>(`scenarios/user/${target}`, body)
            await queryClient.invalidateQueries({ queryKey: USER_SCENARIOS_QUERY_KEY })
            setOpen(false)
            setMessage({ severity: "success", text: U.saved.replace("{title}", saved?.title ?? title) })
        } catch (e) {
            const items = failedItemsOf(e)
            setMessage({ severity: "error", text: U.save_failed.replace("{reason}", ImportErrorText(L, reasonOf(e))) + (items.length ? U.failed_items.replace("{items}", items.join(", ")) : "") })
        } finally {
            setBusy(false)
        }
    }
        // If the applied scenario cannot be edited (someone else's), was deleted, or cannot be chosen for the whole, go back to saving as new once the list arrives
        // (updated during render, not inside an effect; react-hooks/set-state-in-effect)
    if (open && list.data && target && !editable.some(r => r.uid === target && !(whole && r.plan !== null && r.schedule_count > 0))) {
        setTarget("")
        setMode("new")
    }
    const ready = (mode === "new" ? title.trim().length > 0 : !!target) && (!wholeTables || wholeTables.tables.length > 0)

    return (
        <>
            <Tooltip title={disabledReason ?? ""}>
                {/* A disabled button does not receive pointer enter and leave, so it is wrapped in a span to show the reason */}
                <span><Button size={size} variant={variant} startIcon={<Icon.Save />} disabled={!!disabledReason} onClick={start} data-tour="scenario.save">{U.save}</Button></span>
            </Tooltip>
            <Snackbar open={!!message && message.severity === "success" && !open} autoHideDuration={6000} onClose={() => setMessage(null)}>
                <Alert severity="success" onClose={() => setMessage(null)}>{message?.text}</Alert>
            </Snackbar>
            {/* data-tour is what the guide's capture points at (the MUI slotProps type has no data- attribute, so it is spread in) */}
            <Dialog open={open} onClose={busy ? undefined : () => setOpen(false)} maxWidth="sm" fullWidth slotProps={{ paper: { ...{ "data-tour": "scenario.save.dialog" } } }}>
                <DialogTitle>{U.save_title}</DialogTitle>
                <DialogContent>
                    <Stack spacing={1.5} sx={{ pt: 0.5 }}>
                        {multiple && (
                            <TextField select size="small" label={U.scope} value={scope} onChange={e => reset(e.target.value)} sx={{ mt: 1 }}>
                                <MenuItem value={WHOLE}>{FormatText(U.scope_whole, { n: choices.length })}</MenuItem>
                                {choices.map(c => <MenuItem key={c.key} value={c.key} sx={{ fontFamily: "monospace" }}>{c.label}</MenuItem>)}
                            </TextField>
                        )}
                        <Typography variant="body2" sx={{ color: "text.secondary" }}>
                            {wholeTables ? (rules ? U.save_lead_whole : U.save_lead_whole_auto) : U.save_lead}
                        </Typography>
                        {wholeTables?.sameAs.map(x => (
                            <Typography key={x.table} variant="caption" sx={{ color: "text.secondary" }}>{FormatText(U.whole_same_as, { table: x.table, first: x.first })}</Typography>
                        ))}
                        {editable.length > 0 && (
                            <RadioGroup row value={mode} onChange={e => setMode(e.target.value as "new" | "overwrite")}>
                                <FormControlLabel value="new" control={<Radio size="small" />} label={U.mode_new} />
                                <FormControlLabel value="overwrite" control={<Radio size="small" />} label={U.mode_overwrite} />
                            </RadioGroup>
                        )}
                        {mode === "new"
                            ? (
                                <>
                                    <TextField size="small" label={U.name} value={title} onChange={e => setTitle(e.target.value)} autoFocus
                                        slotProps={{ htmlInput: { maxLength: USER_SCENARIO_TITLE_MAX } }} />
                                    <TextField size="small" label={U.hint} value={hint} onChange={e => setHint(e.target.value)} multiline minRows={2}
                                        slotProps={{ htmlInput: { maxLength: USER_SCENARIO_HINT_MAX } }} />
                                </>
                            )
                            : (
                                <TextField select size="small" label={U.overwrite_target} value={target} onChange={e => setTarget(e.target.value)}
                                    helperText={editable.some(blocked) ? U.overwrite_blocked : undefined}>
                                    {editable.map(r => <MenuItem key={r.uid} value={r.uid} disabled={blocked(r)}>{r.title}</MenuItem>)}
                                </TextField>
                            )}
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{U.shared_note}</Typography>
                        {message?.severity === "error" && <Alert severity="error" sx={{ py: 0 }}>{message.text}</Alert>}
                    </Stack>
                </DialogContent>
                <DialogActions>
                    <Button disabled={busy} onClick={() => setOpen(false)}>{U.cancel}</Button>
                    <Button variant="contained" disabled={busy || !ready} onClick={() => void save()}>{U.save_button}</Button>
                </DialogActions>
            </Dialog>
        </>
    )
}

/**
  * The whole scenario shown above the list of step 3 (it is about the whole zip, so one above the list, not in a table's detail):
  * either the applied whole scenario (number of tables applied, tables that did not match, and "Stop" to go back to before applying), or the candidates of whole scenarios that match (the sorting is redone,
  * so they are applied after confirmation)
 */
export const WholeScenarioNotices = ({ s, sx }: { s: ImportState, sx?: SxProps<Theme> }) => {
    const L = useImportLocale()
    const U = L.user_scenario
    const apply = async (r: UserScenarioRecord) => {
        const ok = await getDialog().confirm(FormatText(U.whole_confirm, { title: r.title }), { title: U.whole_confirm_title, okLabel: U.whole_confirm_ok, cancelLabel: U.cancel })
        if (ok) { s.applyWholeLater(r) }
    }
    if (!s.wholeScenario && !s.wholeCandidates.length) { return null }
    return (
        <Stack spacing={1} sx={sx}>
            {s.wholeScenario && (
                <Alert severity="success" sx={{ py: 0 }} action={<Button size="small" onClick={s.cancelWholeScenario}>{U.use_plain}</Button>}>
                    {FormatText(U.whole_using, { title: s.wholeScenario.title, n: s.wholeScenario.applied })}
                    {s.wholeScenario.missed.length > 0 && (
                        <Typography variant="caption" component="div">{FormatText(U.whole_missed, { tables: s.wholeScenario.missed.join(L.list_separator) })}</Typography>
                    )}
                </Alert>
            )}
            {s.wholeCandidates.map(({ scenario: r, hits }) => (
                <Alert key={r.uid} severity="info" sx={{ py: 0 }} action={<Button size="small" onClick={() => void apply(r)}>{U.whole_use}</Button>}>
                    {FormatText(U.whole_detected, { title: r.title, name: r.created_user_name ?? U.unknown_user, n: hits })}
                </Alert>
            ))}
        </Stack>
    )
}

/** Button to keep as a one-table scenario (job screen, Info tab; an import of a single table) */
export const SaveTableScenarioButton = ({ plan, size, usedScenario }: { plan: ImportTablePlan, size?: "small" | "medium", usedScenario?: string | null }) =>
    <SaveScenarioButton choices={[{ key: "table", label: `${plan.target.schema}.${plan.target.table}`, plan, usedScenario }]} size={size} />

/** Summary of a whole scenario shown in the saved scenario list and at the entry (number of tables, number of rule lines; null for a one-table scenario) */
export const WholeScenarioSummary = (U: ReturnType<typeof useImportLocale>["user_scenario"], r: Pick<UserScenarioRecord, "tables" | "series_rules">) => !r.tables ? null
    : r.series_rules?.groups?.length
        ? FormatText(U.whole_summary, { n: r.tables.length, rules: r.series_rules.groups.length })
        : FormatText(U.whole_summary_auto, { n: r.tables.length })

/** Export: downloads the pack definition (ScenarioDef) as JSON (missing fields are left empty) */
const downloadScenario = (r: UserScenarioRecord, locale: string) => {
    const json = JSON.stringify(ExportUserScenario(r, locale), null, 2) + "\n"
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }))
    const a = document.createElement("a")
    a.href = url
    a.download = `${r.plan?.defaultTable || "scenario"}.scenario.json`
    a.click()
    URL.revokeObjectURL(url)
}

/** List of "Saved scenario" at the entry */
export const UserScenariosDialog = ({ open, onClose }: { open: boolean, onClose: () => void }) => {
    const L = useImportLocale()
    const U = L.user_scenario
    const { PutFirst, Delete } = UseApiManager()
    const queryClient = useQueryClient()
    const list = useUserScenarios(open)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const run = async (fn: () => Promise<unknown>) => {
        setBusy(true)
        setError(null)
        try {
            await fn()
            await queryClient.invalidateQueries({ queryKey: USER_SCENARIOS_QUERY_KEY })
        } catch (e) {
            setError(U.failed.replace("{reason}", ImportErrorText(L, reasonOf(e))))
        } finally {
            setBusy(false)
        }
    }
    const rename = async (r: UserScenarioRecord) => {
        const next = (await getDialog().prompt(U.name, { title: U.rename, defaultValue: r.title }))?.trim()
        if (next && next !== r.title) { await run(() => PutFirst(`scenarios/user/${r.uid}`, { title: next })) }
    }
    const remove = async (r: UserScenarioRecord) => {
                // If a schedule refers to it, also say that it will stop (those are affected too)
        const message = [U.delete_confirm.replace("{title}", r.title), r.schedule_count > 0 ? FormatText(U.delete_confirm_schedules, { n: r.schedule_count }) : null].filter(Boolean).join("\n")
        if (await getDialog().confirm(message)) {
            await run(() => Delete(`scenarios/user/${r.uid}`))
            if (r.schedule_count > 0) { void queryClient.invalidateQueries({ queryKey: ["imports", "schedules"] }) }
        }
    }
    const rows = list.data ?? []

    return (
        <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
            <DialogTitle>{U.list_title}</DialogTitle>
            <DialogContent>
                <Box style={styles.list}>
                    {error && <Alert severity="error" sx={{ py: 0 }} onClose={() => setError(null)}>{error}</Alert>}
                    {list.isSuccess && rows.length === 0 && <Typography variant="body2" sx={{ color: "text.secondary" }}>{U.empty}</Typography>}
                    {rows.map(r => (
                        <Paper key={r.uid} variant="outlined" style={styles.item}>
                            <Box style={styles.itemBody}>
                                <Typography variant="subtitle2" sx={{ overflowWrap: "anywhere" }}>{r.title}</Typography>
                                {r.hint && <Typography variant="body2" sx={{ color: "text.secondary", whiteSpace: "pre-line", overflowWrap: "anywhere" }}>{r.hint}</Typography>}
                                {r.tables && <Typography variant="caption" sx={{ color: "text.secondary" }}>{WholeScenarioSummary(U, r)}</Typography>}
                                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                                    {FormatText(U.by, { name: r.created_user_name ?? U.unknown_user, date: new Date(r.updated_at).toLocaleDateString() })}
                                </Typography>
                            </Box>
                            <Tooltip title={U.export}>
                                <IconButton size="small" aria-label={U.export} onClick={() => downloadScenario(r, L.pack_text_locale)}><Icon.Export fontSize="small" /></IconButton>
                            </Tooltip>
                            {r.editable && (
                                <>
                                    <Tooltip title={U.rename}>
                                        <span><IconButton size="small" aria-label={U.rename} disabled={busy} onClick={() => void rename(r)}><Icon.Rename fontSize="small" /></IconButton></span>
                                    </Tooltip>
                                    <Tooltip title={U.delete}>
                                        <span><IconButton size="small" aria-label={U.delete} disabled={busy} onClick={() => void remove(r)}><Icon.Delete fontSize="small" /></IconButton></span>
                                    </Tooltip>
                                </>
                            )}
                        </Paper>
                    ))}
                </Box>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{U.close}</Button>
            </DialogActions>
        </Dialog>
    )
}
