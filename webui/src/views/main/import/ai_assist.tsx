import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, Checkbox, Collapse, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, FormGroup, LinearProgress,
    TextField, Typography,
} from "@mui/material"
import type { AxiosError } from "axios"
import { IMPORT_TABULAR_FORMATS, type ImportPlanIssue } from "kazamap-shared/types/import"
import {
    ASSIST_CELL_COLUMNS, ASSIST_CELL_ROWS, ASSIST_COLUMNS_MAX, ASSIST_HINT_MAX, ASSIST_SAMPLE_ROWS, ASSIST_VALUE_MAX, FitImportAssistRequest,
    IMPORT_ASSIST_TASKS, type ImportAiInfo, type ImportAssistRequestInput, type ImportAssistResponse, type ImportAssistTask, type ImportGlossaryEntry,
    type ImportGlossaryResponse,
} from "kazamap-shared/types/import_assist"
import { useEffect, useMemo, useState } from "react"
import { ApplyAssistSuggestion, AssistItemKeys, GridLabel, type ImportFormState, ImportErrorText, NormalizerLabel, SridLabel } from "./plan"
import type { ImportPreview, PreviewOptions, PreviewResult } from "./preview"

// AI assist for imports.
//   Shown only when the rule-based guess is not confident (AssistReasons): offers "Ask AI for suggestions" -> shows exactly what will be sent
//   (the schema and a few sample rows) and asks for consent -> POST /imports/assist -> shows each suggestion and applies only the chosen ones
//   to the screen settings (it does not import).
// The key lives only in the server's app.yaml (it never reaches the browser). The provider and model it sends to come from GET /imports/targets (ai).

const styles = {
    payload: {
        margin: 0,
        padding: "0.5rem",
        maxHeight: "240px",
        overflow: "auto",
        fontSize: "11px",
        lineHeight: 1.4,
        whiteSpace: "pre-wrap",
        wordBreak: "break-all",
        borderRadius: "4px",
    },
    item: {
        display: "flex",
        flexDirection: "column",
        gap: "0.125rem",
        padding: "0.25rem 0",
    },
} satisfies StyleSet

/** Reasons to show the suggest button (where the rule-based guess is not confident). The set may grow or shrink, so test with includes */
export type AssistReason = "layout" | "geometry" | "srid" | "names"

/** Column names with characters other than ASCII letters, digits and symbols (Japanese, etc.) */
const NON_ASCII = /[^\x20-\x7e]/

/**
 * Where the rule-based guess has low confidence.
 * layout: a table whose header is not the first row, has several header rows or skipped rows (as guessed by GuessSheetLayout), or it was read as having no header (column0 ...) /
 * geometry: the file has no geometry and no coordinate columns could be guessed / srid: the SRID is unknown or the candidates are confusable /
 * names: there are non-ASCII column names (Japanese, etc.), shown regardless of the "lowercase column names" option
 */
export const AssistReasons = (p: {
    form: ImportFormState
    result: PreviewResult | null
    guessed: boolean | undefined
    needsSrid: boolean
    confirmNeeded: boolean
        /** Columns that matched a column of the existing table by name or alias (source column name -> column name). Translation is not requested for them */
    fixedNames?: Map<string, string>
}): AssistReason[] => {
    const { form, result } = p
    if (!result || form.reference) { return [] }
    const reasons: AssistReason[] = []
    const dataColumns = result.columns.filter(c => !c.geometry)
    if (IMPORT_TABULAR_FORMATS.includes(form.format)
        && (!!result.probe.suggestedRange || (dataColumns.length > 0 && dataColumns.every(c => /^column\d+$/i.test(c.name))))) {
        reasons.push("layout")
    }
    if (!result.columns.some(c => c.geometry) && p.guessed === false && form.geometry.mode === "none") { reasons.push("geometry") }
    if (p.needsSrid || p.confirmNeeded) { reasons.push("srid") }
    if (form.columns.some(c => c.include && !p.fixedNames?.has(c.source) && NON_ASCII.test(c.name))) { reasons.push("names") }
    return reasons
}

/** Reason -> what is asked by default */
const defaultTasks = (reasons: AssistReason[], format: ImportFormState["format"]): ImportAssistTask[] => {
    const t = new Set<ImportAssistTask>()
    if (reasons.includes("layout") && IMPORT_TABULAR_FORMATS.includes(format)) { t.add("layout") }
    if (reasons.includes("geometry")) { t.add("geometry"); t.add("srid") }
    if (reasons.includes("srid")) { t.add("srid") }
    if (reasons.includes("names")) { t.add("names") }
    t.add("columns")
    return IMPORT_ASSIST_TASKS.filter(x => t.has(x))
}

const clipValue = (v: unknown): string | null => {
    if (v === null || v === undefined || v === "") { return null }
    const s = String(v)
    return s.length > ASSIST_VALUE_MAX ? s.slice(0, ASSIST_VALUE_MAX) : s
}

export interface AiAssistProps {
    ai: ImportAiInfo | undefined
    reasons: AssistReason[]
    preview: ImportPreview
    options: PreviewOptions
    form: ImportFormState
    result: PreviewResult
        /** Original values of the grid (columns follow result.columns) */
    rawRows: unknown[][]
    onApply: (fn: (f: ImportFormState) => ImportFormState) => void
        /** Where suggestions go (the import target in the list). The notice is shown again for other targets even for the same file */
    scope?: string
        /** "Keep the original name" is on (the translation notice adds that the original name stays as the display name) */
    keepLabels: boolean
        /** Columns that matched a column of the existing table by name or alias (source column name -> column name). Sent as fixed_name on the columns so the AI returns that name unchanged */
    fixedNames: Map<string, string>
}

/** Notice and button above the settings fields (only when AI is available and there is a reason) */
export const AiAssist = (props: AiAssistProps) => {
    const L = useImportLocale()
    const [open, setOpen] = useState(false)
        // After suggestions are applied, hide the notice for the same file and the same target (reading another file changes preview, so it shows again)
    const [appliedFor, setAppliedFor] = useState<{ preview: ImportPreview, scope?: string } | null>(null)
    if (!props.ai?.enabled || props.reasons.length === 0 || (appliedFor?.preview === props.preview && appliedFor.scope === props.scope)) { return null }
        // The notice for Japanese column names is a separate sentence
    const others = props.reasons.filter(r => r !== "names")
    return (
        <>
            <Alert
                severity="info"
                icon={<Icon.AI fontSize="small" />}
                sx={{ m: 1, py: 0 }}
                action={<Button size="small" onClick={() => setOpen(true)}>{L.ai.suggest}</Button>}
            >
                {[
                    others.length ? L.ai.hint.replace("{reasons}", others.map(r => L.ai.reasons[r]).join(L.list_separator)) : null,
                    props.reasons.includes("names") ? `${L.ai.names_hint}${props.keepLabels ? L.ai.names_keep : ""}` : null,
                ].filter(Boolean).join(L.sentence_separator)}
            </Alert>
            {open && <AiAssistDialog {...props} onClose={() => setOpen(false)} onApplied={() => setAppliedFor({ preview: props.preview, scope: props.scope })} />}
        </>
    )
}

/**
 * Only the button, without the banner: "Translate to English (AI)" on the Columns tab and "Ask AI for suggestions" on the Position / Reading tabs.
 * reasons is only the reasons asked for in that tab (nothing is shown when empty)
 */
export const AiAssistButton = ({ label, ...props }: AiAssistProps & { label: string }) => {
    const [open, setOpen] = useState(false)
    if (!props.ai?.enabled || props.reasons.length === 0) { return null }
    return (
        <>
            <Button size="small" startIcon={<Icon.AI fontSize="small" />} onClick={() => setOpen(true)} sx={{ alignSelf: "flex-start" }}>{label}</Button>
            {open && <AiAssistDialog {...props} onClose={() => setOpen(false)} onApplied={() => {}} />}
        </>
    )
}

const AiAssistDialog = ({ ai, reasons, preview, options, form, result, rawRows, fixedNames, onApply, onClose, onApplied }: AiAssistProps & { onClose: () => void, onApplied: () => void }) => {
    const L = useImportLocale()
    const { PostFirst } = UseApiManager()
    const [tasks, setTasks] = useState<ImportAssistTask[]>(() => defaultTasks(reasons, form.format))
    const [hint, setHint] = useState(() => result.probe.prjText ?? "")
    const [cells, setCells] = useState<(string | null)[][] | null>(null)
    const [glossary, setGlossary] = useState<ImportGlossaryEntry[] | null>(null)
    const [showPayload, setShowPayload] = useState(false)
    const [sending, setSending] = useState(false)
    const [error, setError] = useState<{ reason: string | null, message: string | null } | null>(null)
    const [response, setResponse] = useState<ImportAssistResponse | null>(null)
    const [selected, setSelected] = useState<Set<string>>(new Set())

        // First cells of the table (sent only when layout is asked for)
    const tabular = IMPORT_TABULAR_FORMATS.includes(form.format)
    useEffect(() => {
        if (!tabular) { return }
        let cancelled = false
        preview.rawCells(options, ASSIST_CELL_ROWS, ASSIST_CELL_COLUMNS)
            .then(c => { if (!cancelled) { setCells(c) } })
            .catch(e => console.warn("IMPORT_AI_CELLS", e))
        return () => { cancelled = true }
    }, [preview, options, tabular])

        // Glossary (sent only when names is asked for): pairs of display name and column name of the existing table. Columns that matched the target's columns (fixedNames) are not looked up.
        // Suggestions work without it, so a failed lookup is treated as empty
    const wantsNames = tasks.includes("names")
    const glossaryNames = useMemo(() => result.columns.filter(c => !c.geometry && !fixedNames.has(c.name)).slice(0, ASSIST_COLUMNS_MAX).map(c => c.name),
        [result.columns, fixedNames])
    useEffect(() => {
        if (!wantsNames || !glossaryNames.length) { return }
        let cancelled = false
        PostFirst<ImportGlossaryResponse>("imports/glossary", { names: glossaryNames, ...(form.schema ? { schema: form.schema } : {}) })
            .then(res => { if (!cancelled) { setGlossary(res?.glossary ?? []) } })
            .catch(e => { console.warn("IMPORT_AI_GLOSSARY", e); if (!cancelled) { setGlossary([]) } })
        return () => { cancelled = true }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [wantsNames, glossaryNames, form.schema])

        // What will be sent (shown on screen as is to get consent)
    const request = useMemo<ImportAssistRequestInput>(() => FitImportAssistRequest({
        tasks,
        filename: preview.file.name.slice(0, 256),
        format: form.format,
        ...(form.sheet ? { sheet: form.sheet } : {}),
        ...(tasks.includes("layout") && cells?.length ? { cells } : {}),
        columns: result.columns.slice(0, ASSIST_COLUMNS_MAX).map((c, i) => ({
            name: c.name,
            type: c.duckType.slice(0, 64),
            samples: c.geometry ? [] : [...new Set(rawRows.map(r => clipValue(r[i])).filter((v): v is string => v !== null))].slice(0, ASSIST_SAMPLE_ROWS),
            ...(t => t ? { fixed_name: t } : {})(fixedNames.get(c.name)),
        })),
        ...(hint.trim() ? { hint_text: hint.trim().slice(0, ASSIST_HINT_MAX) } : {}),
        ...(wantsNames && glossary?.length ? { glossary } : {}),
        language: L.ai.language,
    }), [tasks, preview.file.name, form.format, form.sheet, cells, result.columns, rawRows, hint, L.ai.language, fixedNames, wantsNames, glossary])

    const send = async () => {
        setSending(true)
        setError(null)
        setResponse(null)
        try {
            const res = await PostFirst<ImportAssistResponse>("imports/assist", request)
            if (!res) { throw new Error("no response") }
            setResponse(res)
            setSelected(new Set(AssistItemKeys(res.suggestion)))
        } catch (e) {
            const data = (e as AxiosError<{ reason?: string, message?: string, detail?: ImportPlanIssue[] }>)?.response?.data
            setError({ reason: data?.reason ?? null, message: data?.message ?? (data ? null : String((e as Error)?.message ?? e)) })
        } finally {
            setSending(false)
        }
    }

    const apply = () => {
        if (!response) { return }
        onApply(f => ApplyAssistSuggestion(f, response.suggestion, selected))
        onApplied()
        onClose()
    }

    const toggle = (key: string) => setSelected(s => {
        const n = new Set(s)
        if (n.has(key)) { n.delete(key) } else { n.add(key) }
        return n
    })

    const s = response?.suggestion
    const keys = s ? AssistItemKeys(s) : []
    const item = (key: string, title: string, detail?: string | null) => (
        <Box key={key} style={styles.item}>
            <FormControlLabel
                control={<Checkbox size="small" checked={selected.has(key)} onChange={() => toggle(key)} />}
                label={<Typography variant="body2">{title}</Typography>}
            />
            {detail && <Typography variant="caption" sx={{ color: "text.secondary", pl: 4 }}>{detail}</Typography>}
        </Box>
    )

    return (
        <Dialog open onClose={sending ? undefined : onClose} maxWidth="md" fullWidth>
            <DialogTitle>{L.ai.title}</DialogTitle>
            <DialogContent dividers>
                <Typography variant="caption" component="div" sx={{ color: "text.secondary", mb: 1 }}>
                    {L.ai.to.replace("{provider}", ai?.provider ? L.ai.providers[ai.provider] : "").replace("{model}", ai?.model ?? "")}
                </Typography>
                {!response && (
                    <>
                        <Typography variant="subtitle2">{L.ai.tasks_label}</Typography>
                        <FormGroup sx={{ mb: 1 }}>
                            {IMPORT_ASSIST_TASKS.filter(t => t !== "layout" || tabular).map(t => (
                                <FormControlLabel
                                    key={t}
                                    control={<Checkbox size="small" checked={tasks.includes(t)} onChange={() => setTasks(ts => ts.includes(t) ? ts.filter(x => x !== t) : IMPORT_ASSIST_TASKS.filter(x => x === t || ts.includes(x)))} />}
                                    label={<Typography variant="body2">{L.ai.tasks[t]}</Typography>}
                                />
                            ))}
                        </FormGroup>
                        {(tasks.includes("srid") || tasks.includes("geometry")) && (
                            <TextField
                                size="small"
                                fullWidth
                                multiline
                                minRows={2}
                                maxRows={6}
                                label={L.ai.hint_text}
                                placeholder={L.ai.hint_text_placeholder}
                                value={hint}
                                onChange={e => setHint(e.target.value)}
                                sx={{ mb: 1 }}
                            />
                        )}
                        <Alert severity="warning" sx={{ py: 0, whiteSpace: "pre-line" }}>
                            {L.ai.consent.replace("{n}", String(ASSIST_SAMPLE_ROWS)).replace("{cells}", [
                                request.cells?.length ? L.ai.consent_cells : "",
                                request.glossary?.length ? FormatText(L.ai.consent_glossary, { n: request.glossary.length }) : "",
                            ].join(""))}
                        </Alert>
                        <Button size="small" onClick={() => setShowPayload(v => !v)} sx={{ mt: 0.5 }}>{L.ai.show_payload}</Button>
                        <Collapse in={showPayload}>
                            <Box component="pre" style={styles.payload} sx={{ bgcolor: "action.hover" }}>{JSON.stringify(request, null, 2)}</Box>
                        </Collapse>
                    </>
                )}
                {sending && <Box sx={{ mt: 1 }}><LinearProgress /><Typography variant="caption">{L.ai.sending}</Typography></Box>}
                {error && (
                    <Alert severity="error" sx={{ mt: 1, py: 0, whiteSpace: "pre-line" }}>
                        {error.reason ? ImportErrorText(L, error.reason) : L.errors.submit_failed}
                        {error.message && <Typography variant="caption" component="div">{error.message}</Typography>}
                    </Alert>
                )}
                {s && (
                    <Box>
                        <Typography variant="subtitle2" sx={{ mb: 0.5 }}>{L.ai.result_title}</Typography>
                        {keys.length === 0 && <Typography variant="body2">{L.ai.nothing}</Typography>}
                        {s.layout && item("layout",
                            L.ai.layout
                                .replace("{range}", s.layout.range ?? form.range ?? "")
                                .replace("{rows}", String(s.layout.header_rows ?? form.header_rows ?? ""))
                                .replace("{exclude}", s.layout.exclude_rows.length ? L.ai.layout_exclude.replace("{rows}", s.layout.exclude_rows.map(e => L.exclude_rows[e]).join(L.list_separator)) : ""),
                            s.layout.reason)}
                        {s.geometry && item("geometry",
                            L.ai.geometry
                                .replace("{mode}", L.geometry_modes[s.geometry.type].replace("{grid}", s.geometry.grid ? GridLabel(L, s.geometry.grid) : ""))
                                .replace("{detail}", s.geometry.type === "xy" ? FormatText(L.paren, { text: `X: ${s.geometry.x} / Y: ${s.geometry.y}` }) : s.geometry.source ? FormatText(L.paren, { text: s.geometry.source }) : ""),
                            s.geometry.reason)}
                        {s.srid && item("srid", L.ai.srid.replace("{name}", SridLabel(L, s.srid.srid)), `${s.srid.reason} ${L.ai.srid_confirm}`)}
                        {s.table_name && item("table_name", L.ai.table_name.replace("{name}", s.table_name))}
                        {s.columns.filter(c => keys.includes(`column:${c.source}`)).map(c => item(`column:${c.source}`,
                            [
                                L.ai.column.replace("{source}", c.source).replace("{name}", c.name ?? form.columns.find(x => x.source === c.source)?.name ?? c.source),
                                c.type ? L.ai.column_type.replace("{type}", c.type) : null,
                                c.normalize.length ? L.ai.column_normalize.replace("{list}", c.normalize.map(n => NormalizerLabel(L, n)).join(L.list_separator)) : null,
                                c.date_format ? L.ai.column_date_format.replace("{list}", c.date_format.patterns.join(L.list_separator))
                                    + (c.date_format.year !== undefined ? L.ai.column_date_format_year.replace("{year}", c.date_format.year === "import" ? L.ai.column_date_format_import_year : String(c.date_format.year)) : "") : null,
                            ].filter(Boolean).join(L.group_separator),
                            [L.ai.meanings[c.meaning], c.label].filter(Boolean).join(L.label_join)))}
                        {s.notes && <Alert severity="info" sx={{ mt: 1, py: 0 }}>{s.notes}</Alert>}
                        {s.dropped.length > 0 && <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 1 }}>{L.ai.dropped.replace("{list}", s.dropped.join(", "))}</Typography>}
                        <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 1 }}>
                            {L.ai.usage.replace("{model}", response.model).replace("{input}", String(response.usage.input_tokens ?? "-")).replace("{output}", String(response.usage.output_tokens ?? "-"))}
                        </Typography>
                    </Box>
                )}
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose} disabled={sending}>{L.ai.cancel}</Button>
                {response
                    ? <Button variant="contained" onClick={apply} disabled={selected.size === 0}>{L.ai.apply}</Button>
                    : <Button variant="contained" startIcon={<Icon.AI />} onClick={send} disabled={sending || tasks.length === 0 || (wantsNames && glossaryNames.length > 0 && glossary === null)}>{L.ai.send}</Button>}
            </DialogActions>
        </Dialog>
    )
}
