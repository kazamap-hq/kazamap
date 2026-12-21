import { type PropsWithChildren, type ReactNode, useEffect, useRef, useState } from "react"
import { ErrorBoundary, type FallbackProps } from "react-error-boundary"
import { Alert, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Link, Stack, TextField, Typography } from "@mui/material"
import * as Icon from "@_resources/icons"
import { ERROR_REPORT_COMMENT_MAX, type ErrorReportPayload, type ErrorReportPreviewResult, type ErrorReportRef } from "kazamap-shared/types/error_report"
import { useLocale } from "@_src/locales/helper"
import { Paren } from "@_locales/punct"
import { getDialog } from "./useDialog"
import {
    ApiErrorReportOf, ErrorReportIssueUrlOf, ErrorReportJsonOf, PreviewErrorReport, RecordWebuiError, SendErrorReport, type ErrorReportSendFailure, type ErrorReportSendOptions,
} from "@_manager/error_report"

// UI pieces for error reports: the "send to developers" dialog, report number lines, and per-area error boundaries.
// "Send to developers" is shown only when can_send (the administrator set send to users, and there is a ticket).
// The top-level error screen (RootErrorBoundary) is outside the Providers, so it has its own plain-DOM version in errorBoundary.tsx.

/** How long to wait after the user stops typing the comment (milliseconds). */
const PREVIEW_DELAY_MS = 400

/** Checkboxes shown for an import failure report (both off by default). origin: the source URL exists; raw_message: the failure message exists. */
export interface ErrorReportImportChoices { origin?: boolean, raw_message?: boolean }

/**
 * Has the AI draft the comment (views/main/import/failure_ai_draft.ts). payload is the contents being shown (after redaction).
 * rawMessage is the checkbox "also give the failure message (with column names and values) to the AI" (on by default; when off, only the redacted message is used).
 * On ok, text goes into the comment field (cleaned and limited to 500 characters). A null message means the user cancelled (nothing is shown).
 */
export type ErrorReportAiDrafter = (payload: ErrorReportPayload, rawMessage: boolean, signal: AbortSignal) => Promise<{ ok: true, text: string } | { ok: false, message: string | null }>

/**
 * Dialog that sends a report to developers. Shows the contents made by the api as they are, and the user adds a comment and sends. Changing the comment re-previews (the api verifies it).
 * If sending fails, it shows a copy of the contents and a URL to the GitHub new-issue screen (the user pastes it themselves). From the administrator's list it opens with a report that has no ticket.
 * importChoices (import failures): shows the checkboxes "include the source (URL)" and "include the failure message as it is" (off by default; changing them re-previews.
 * The choice is passed the same to preview and send, and the api verifies it against the contents marker).
 * onAiDraft: shows the [Draft with AI] button and puts the result into the comment field (the user reads and edits it before sending; the comment changes, so it re-previews).
 * When there is a failure message, a checkbox "also give the failure message (with column names and values) to the AI" is shown next to it (on by default; separate from the checkboxes for the receiver).
 */
export const ErrorReportSendDialog = ({ report, open, onClose, importChoices, onAiDraft }: {
    report: ErrorReportRef
    open: boolean
    onClose: () => void
    importChoices?: ErrorReportImportChoices
    onAiDraft?: ErrorReportAiDrafter
}) => {
    const L = useLocale().errorReport
    const [comment, setComment] = useState("")
    // AI draft (while writing, and the one-line result; aborted when closed)
    const [drafting, setDrafting] = useState(false)
    const [draftNote, setDraftNote] = useState<{ error: boolean, text: string }>()
    const draftAbort = useRef<AbortController | null>(null)
    useEffect(() => () => draftAbort.current?.abort(), [])
    // Whether to also give the unredacted failure message to the AI (on by default; not shown without a message)
    const [aiRawMessage, setAiRawMessage] = useState(true)
    const [withOrigin, setWithOrigin] = useState(false)
    const [withRawMessage, setWithRawMessage] = useState(false)
    const options: ErrorReportSendOptions = { with_origin: withOrigin, with_raw_message: withRawMessage }
    const [preview, setPreview] = useState<ErrorReportPreviewResult>()
    const [sending, setSending] = useState(false)
    const [receipt, setReceipt] = useState<string>()
    const [failure, setFailure] = useState<ErrorReportSendFailure>()
    const [copied, setCopied] = useState(false)
    // Re-preview (when send returns "contents changed")
    const [reload, setReload] = useState(0)
    // While the comment is being typed, wait before re-previewing (only the result of the last request is used). If there is no answer for the current key yet, it is still being made. Changing a checkbox re-previews too.
    const key = `${reload}\u0000${withOrigin ? 1 : 0}${withRawMessage ? 1 : 0}\u0000${comment}`
    const [answered, setAnswered] = useState<string>()
    const loading = answered !== key

    useEffect(() => {
        if (!open || receipt) { return }
        // Do not use a stale answer that arrives after the key changed (the user retyped)
        let alive = true
        const timer = setTimeout(() => {
            void PreviewErrorReport(report, comment, { with_origin: withOrigin, with_raw_message: withRawMessage }).then(r => {
                if (!alive) { return }
                setAnswered(key)
                if (r.ok) { setPreview(r.value); setFailure(f => f === "changed" ? f : undefined) } else { setPreview(undefined); setFailure(r.reason) }
            })
        }, PREVIEW_DELAY_MS)
        return () => { alive = false; clearTimeout(timer) }
    }, [open, report, comment, withOrigin, withRawMessage, receipt, key])

    const send = async () => {
        if (!preview) { return }
        setSending(true)
        const r = await SendErrorReport(report, comment, preview.preview_token, options)
        setSending(false)
        if (r.ok) { setReceipt(r.value.receipt); setFailure(undefined); return }
        setFailure(r.reason)
        // Differs from what was shown (the month changed, or it is stale): preview again
        if (r.reason === "changed") { setPreview(undefined); setReload(n => n + 1) }
    }

    const draft = async () => {
        if (!onAiDraft || !preview || drafting) { return }
        if (comment.trim() && !await getDialog().confirm(L.ai_draft_replace)) { return }
        const controller = new AbortController()
        draftAbort.current = controller
        setDrafting(true)
        setDraftNote(undefined)
        const r = await onAiDraft(preview.payload, aiRawMessage && !!importChoices?.raw_message, controller.signal)
        // Drop results that arrive after closing
        if (draftAbort.current !== controller) { return }
        draftAbort.current = null
        setDrafting(false)
        if (r.ok) { setComment([...r.text].slice(0, ERROR_REPORT_COMMENT_MAX).join("")); setDraftNote({ error: false, text: L.ai_draft_done }) }
        else if (r.message) { setDraftNote({ error: true, text: L.ai_draft_failed.replace("{reason}", r.message) }) }
    }

    const copy = async () => {
        if (!preview) { return }
        try {
            await navigator.clipboard.writeText(ErrorReportJsonOf(preview.payload))
            setCopied(true)
        } catch { /* without permission, the user selects the contents and copies them */ }
    }

    const json = preview ? ErrorReportJsonOf(preview.payload) : ""
    const blocked = failure === "disabled" || failure === "expired"
    return (
        <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
            <DialogTitle>{L.send_title}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5}>
                    {receipt ? <Alert severity="success">{L.sent.replace("{receipt}", receipt)}</Alert> : <>
                        {failure && <Alert severity={failure === "changed" ? "warning" : "error"}>{L[failure]}</Alert>}
                        {!blocked && <>
                            <Typography variant="body2">{L.send_intro}</Typography>
                            <TextField
                                label={L.comment_label}
                                helperText={`${L.comment_hint}${Paren(`${[...comment].length} / ${ERROR_REPORT_COMMENT_MAX}`)}`}
                                value={comment}
                                onChange={e => setComment([...e.target.value].slice(0, ERROR_REPORT_COMMENT_MAX).join(""))}
                                multiline
                                minRows={2}
                                maxRows={6}
                                size="small"
                                disabled={sending || drafting}
                            />
                            {onAiDraft && (
                                <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
                                    <Button size="small" variant="outlined" startIcon={<Icon.AI />} onClick={() => void draft()} disabled={!preview || sending || drafting}>{L.ai_draft}</Button>
                                    {importChoices?.raw_message && (
                                        <FormControlLabel
                                            sx={{ mr: 0 }}
                                            control={<Checkbox size="small" checked={aiRawMessage} onChange={e => setAiRawMessage(e.target.checked)} disabled={sending || drafting} sx={{ py: 0.25 }} />}
                                            label={<Typography variant="body2">{L.ai_draft_raw}</Typography>}
                                        />
                                    )}
                                    {drafting && <><CircularProgress size={14} /><Typography variant="caption" color="text.secondary">{L.ai_draft_running}</Typography></>}
                                    {draftNote && !drafting && <Typography variant="caption" color={draftNote.error ? "error" : "text.secondary"}>{draftNote.text}</Typography>}
                                </Stack>
                            )}
                            {importChoices && (importChoices.origin || importChoices.raw_message) && (
                                <Stack>
                                    {importChoices.origin && (
                                        <ImportChoice label={L.with_origin} hint={L.with_origin_hint} checked={withOrigin} onChange={setWithOrigin} disabled={sending} />
                                    )}
                                    {importChoices.raw_message && (
                                        <ImportChoice label={L.with_raw_message} hint={L.with_raw_message_hint} checked={withRawMessage} onChange={setWithRawMessage} disabled={sending} />
                                    )}
                                </Stack>
                            )}
                            <Typography variant="subtitle2">{L.payload_label}</Typography>
                            {preview ? (
                                <Box component="pre" sx={{
                                    m: 0, p: 1.5, maxHeight: 320, overflow: "auto", fontSize: 12, borderRadius: 1, bgcolor: "action.hover",
                                    whiteSpace: "pre-wrap", wordBreak: "break-all", opacity: loading ? 0.5 : 1,
                                }}>{json}</Box>
                            ) : loading && (
                                <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                                    <CircularProgress size={16} /><Typography variant="body2" color="text.secondary">{L.loading}</Typography>
                                </Box>
                            )}
                            {failure === "failed" && preview && (
                                <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
                                    <Button size="small" variant="outlined" onClick={copy}>{copied ? L.copied : L.copy}</Button>
                                    <Link href={ErrorReportIssueUrlOf(preview.payload, L.issue_long)} target="_blank" rel="noopener noreferrer" variant="body2">{L.open_issue}</Link>
                                </Stack>
                            )}
                        </>}
                    </>}
                    <ErrorReportNumber report={report} sendable={false} />
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{receipt || blocked ? L.close : L.cancel}</Button>
                {!receipt && !blocked && (
                    <Button variant="contained" onClick={send} disabled={!preview || loading || sending}>{sending ? L.sending : L.submit}</Button>
                )}
            </DialogActions>
        </Dialog>
    )
}

/** One checkbox of an import failure (with an explanation). */
const ImportChoice = ({ label, hint, checked, onChange, disabled }: { label: string, hint: string, checked: boolean, onChange: (v: boolean) => void, disabled: boolean }) => (
    <FormControlLabel
        sx={{ alignItems: "flex-start", mr: 0 }}
        control={<Checkbox size="small" checked={checked} onChange={e => onChange(e.target.checked)} disabled={disabled} sx={{ py: 0.25 }} />}
        label={<Box sx={{ pt: 0.25 }}><Typography variant="body2">{label}</Typography><Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{hint}</Typography></Box>}
    />
)

/** The "send to developers" button and dialog (only when can_send). */
const SendButton = ({ report, small = false }: { report?: ErrorReportRef | null, small?: boolean }) => {
    const L = useLocale().errorReport
    const [open, setOpen] = useState(false)
    if (!report?.can_send) { return null }
    return <>
        <Button size="small" variant={small ? "text" : "outlined"} onClick={() => setOpen(true)} title={L.send}
            sx={small ? { minWidth: 0, py: 0, fontSize: "0.75rem" } : undefined}>{small ? L.submit : L.send}</Button>
        {open && <ErrorReportSendDialog report={report} open onClose={() => setOpen(false)} />}
    </>
}

/** One line with the report number (clicking the number selects all of it, so the user can tell the administrator). With sendable, also shows "send to developers" (when can_send). */
export const ErrorReportNumber = ({ report, hint = false, sendable = true }: { report?: ErrorReportRef | null, hint?: boolean, sendable?: boolean }) => {
    const L = useLocale().errorReport
    if (!report) { return null }
    const [before, after] = L.number.split("{uid}")
    return (
        <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 0.5 }}>
            {before}<Box component="span" sx={{ fontFamily: "monospace", userSelect: "all" }}>{report.uid}</Box>{after}
            {hint && <Box component="span" sx={{ display: "block" }}>{L.number_hint}</Box>}
            {sendable && report.can_send && <Box component="span" sx={{ display: "block", mt: 0.5 }}><SendButton report={report} /></Box>}
        </Typography>
    )
}

/** Report number of an API error (shown only for api 5xx). Added inside the existing error display (an Alert, etc.). */
export const ApiErrorReportNumber = ({ error }: { error: unknown }) => <ErrorReportNumber report={ApiErrorReportOf(error)} hint />

/** Waits for the report number (recording and counting is done by the ErrorBoundary onError; this only looks up the number of the same record). */
const useRecordedReport = (error: unknown) => {
    const [report, setReport] = useState<ErrorReportRef>()
    useEffect(() => {
        let alive = true
        void RecordWebuiError(error, { count: false, boundary: "area" }).then(r => { if (alive) { setReport(r) } })
        return () => { alive = false }
    }, [error])
    return report
}

/**
 * Small marker for a part of the screen ("could not be displayed", the report number and retry in one line). row goes in place of one row of a list; overlay sits at the bottom left of the map
 * (parts on the map are absolutely positioned inside the map, so it cannot be shown where the failed part was).
 */
const SmallFallback = ({ error, resetErrorBoundary, variant }: FallbackProps & { variant: "row" | "overlay" }) => {
    const L = useLocale().errorReport
    const report = useRecordedReport(error)
    return (
        <Box role="alert" sx={{
            display: "flex", alignItems: "center", gap: 0.75, px: 1, py: 0.5, color: "text.secondary",
            ...(variant === "overlay" ? { position: "absolute", left: 8, bottom: 32, zIndex: 2, bgcolor: "background.paper", borderRadius: 1, boxShadow: 1, maxWidth: "calc(100% - 16px)" } : {}),
        }}>
            <Icon.Error color="error" sx={{ fontSize: 16 }} />
            <Typography variant="caption">{L.area_failed}</Typography>
            {report && (
                <Typography variant="caption" sx={{ fontFamily: "monospace", userSelect: "all" }} title={L.number_hint}>{report.uid}</Typography>
            )}
            <Button size="small" sx={{ minWidth: 0, py: 0, fontSize: "0.75rem" }} onClick={resetErrorBoundary}>{L.retry}</Button>
            <SendButton report={report} small />
        </Box>
    )
}

/** Card for "could not be displayed" of a part of the screen. */
const AreaFallback = ({ error, resetErrorBoundary, onClose }: FallbackProps & { onClose?: () => void }) => {
    const L = useLocale().errorReport
    const report = useRecordedReport(error)
    const body = (
        <Box role="alert" sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 1, p: 3, textAlign: "center", height: onClose ? undefined : "100%" }}>
            <Icon.Error color="error" sx={{ fontSize: 36 }} />
            <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>{L.area_failed}</Typography>
            <Typography variant="body2" sx={{ color: "text.secondary", maxWidth: 420 }}>{L.area_hint}</Typography>
            {!onClose && <Stack direction="row" spacing={1}>
                <Button size="small" variant="outlined" onClick={resetErrorBoundary}>{L.retry}</Button>
                <SendButton report={report} />
            </Stack>}
            <ErrorReportNumber report={report} hint sendable={!!onClose} />
        </Box>
    )
    if (!onClose) { return body }
    // Reset on close (parts that stay mounted after closing, such as the AI sheet and My account, are rendered again the next time they open)
    const close = () => {
        onClose()
        resetErrorBoundary()
    }
    return (
        <Dialog open onClose={close} maxWidth="xs" fullWidth>
            <DialogContent>{body}</DialogContent>
            <DialogActions>
                <Button size="small" onClick={resetErrorBoundary}>{L.retry}</Button>
                <Button size="small" variant="contained" onClick={close}>{L.close}</Button>
            </DialogActions>
        </Dialog>
    )
}

/**
 * ErrorBoundary per screen part. When a part crashes, only that part is replaced by a card and the rest stays usable.
 * Resets when resetKeys change (switching the left pane, switching the open table, etc.).
 * With onClose it is treated as dialog contents and the card is shown in the dialog (onClose is called on close).
 * variant: row is for one row of a list or a small part (a one-line marker); overlay is for parts on the map (a one-line marker at the bottom left; the map keeps working).
 */
export const AreaErrorBoundary = ({ children, resetKeys, onClose, variant }: PropsWithChildren<{
    resetKeys?: unknown[]
    onClose?: () => void
    variant?: "row" | "overlay"
}>): ReactNode => (
    <ErrorBoundary
        resetKeys={resetKeys}
        fallbackRender={props => variant ? <SmallFallback {...props} variant={variant} /> : <AreaFallback {...props} onClose={onClose} />}
        onError={(error, info) => {
            console.error("[ErrorBoundary]", error, info.componentStack)
            void RecordWebuiError(error, { boundary: "area" })
        }}
    >
        {children}
    </ErrorBoundary>
)
