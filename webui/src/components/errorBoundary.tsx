import { type CSSProperties, type PropsWithChildren, useEffect, useState } from "react"
import { ErrorBoundary, type FallbackProps } from "react-error-boundary"
import { ERROR_REPORT_COMMENT_MAX, type ErrorReportPreviewResult, type ErrorReportRef } from "kazamap-shared/types/error_report"
import {
    ErrorReportIssueUrlOf, ErrorReportJsonOf, PreviewErrorReport, RecordWebuiError, SendErrorReport, type ErrorReportSendFailure,
} from "@_manager/error_report"
import { CurrentTexts } from "@_locales/keys"
import type { LOCALES } from "@_locales/types"
import { Paren } from "@_locales/punct"

// Top-level error boundary that wraps the whole app.
// It sits outside the theme / locale / data Providers (main.tsx), so that it can still be shown when they are the cause of a crash;
// it therefore renders plain DOM with inline styles and does not depend on MUI or the locale Provider.
// A report number is recorded and shown only when the crash happens after the gateway (not before sign-in or in the middle of setup).
// "Send to developers" (when can_send) is plain DOM too. Its texts are the crash locale keys of the language shown last (CurrentTexts),
// so they can be read even if the locale Provider has crashed (English if the crash happens before a language is loaded).

type Text = LOCALES["crash"]

const buttonStyle: CSSProperties = { padding: "8px 20px", fontSize: 14, cursor: "pointer", border: "1px solid #d1d5db", borderRadius: 6, background: "#fff", color: "#1f2937" }
const primaryStyle: CSSProperties = { ...buttonStyle, border: "none", background: "#2563eb", color: "#fff" }

/** Send to developers (the same steps as ErrorReportSendDialog in components/error_report.tsx, without MUI). */
const SendPanel = ({ report, T }: { report: ErrorReportRef, T: Text }) => {
    const [comment, setComment] = useState("")
    const [preview, setPreview] = useState<ErrorReportPreviewResult>()
    const [sending, setSending] = useState(false)
    const [receipt, setReceipt] = useState<string>()
    const [failure, setFailure] = useState<ErrorReportSendFailure>()
    const [copied, setCopied] = useState(false)
    const [reload, setReload] = useState(0)
    const key = `${reload}\u0000${comment}`
    const [answered, setAnswered] = useState<string>()
    const loading = answered !== key

    useEffect(() => {
        if (receipt) { return }
        // Do not use a stale answer that arrives after the key changed (the user retyped)
        let alive = true
        const timer = setTimeout(() => {
            void PreviewErrorReport(report, comment).then(r => {
                if (!alive) { return }
                setAnswered(key)
                if (r.ok) { setPreview(r.value); setFailure(f => f === "changed" ? f : undefined) } else { setPreview(undefined); setFailure(r.reason) }
            })
        }, 400)
        return () => { alive = false; clearTimeout(timer) }
    }, [report, comment, receipt, key])

    const send = async () => {
        if (!preview) { return }
        setSending(true)
        const r = await SendErrorReport(report, comment, preview.preview_token)
        setSending(false)
        if (r.ok) { setReceipt(r.value.receipt); setFailure(undefined); return }
        setFailure(r.reason)
        if (r.reason === "changed") { setPreview(undefined); setReload(n => n + 1) }
    }

    const copy = async () => {
        if (!preview) { return }
        try {
            await navigator.clipboard.writeText(ErrorReportJsonOf(preview.payload))
            setCopied(true)
        } catch { /* without permission, the user selects the contents and copies them */ }
    }

    const box: CSSProperties = { width: "min(720px, 90vw)", textAlign: "left", display: "flex", flexDirection: "column", gap: 8, fontSize: 14 }
    if (receipt) { return <div style={box}><div style={{ color: "#166534" }}>{T.sent}<span style={{ fontFamily: "monospace", userSelect: "all" }}>{receipt}</span></div></div> }
    const blocked = failure === "disabled" || failure === "expired"
    return (
        <div style={box}>
            {failure && <div style={{ color: failure === "changed" ? "#92400e" : "#b91c1c" }}>{T[failure]}</div>}
            {!blocked && <>
                <div style={{ color: "#4b5563" }}>{T.send_intro}</div>
                <label style={{ display: "flex", flexDirection: "column", gap: 4, color: "#4b5563" }}>
                    {T.comment}{Paren(`${[...comment].length} / ${ERROR_REPORT_COMMENT_MAX}`)}
                    <textarea
                        value={comment}
                        onChange={e => setComment([...e.target.value].slice(0, ERROR_REPORT_COMMENT_MAX).join(""))}
                        rows={3}
                        disabled={sending}
                        style={{ fontSize: 14, padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontFamily: "inherit" }}
                    />
                </label>
                {preview
                    ? <pre style={{ margin: 0, padding: 12, maxHeight: "30vh", overflow: "auto", fontSize: 12, borderRadius: 6, background: "#f3f4f6", whiteSpace: "pre-wrap", wordBreak: "break-all", opacity: loading ? 0.5 : 1 }}>{ErrorReportJsonOf(preview.payload)}</pre>
                    : loading && <div style={{ color: "#6b7280" }}>{T.loading}</div>}
                <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
                    <button type="button" onClick={send} disabled={!preview || loading || sending} style={primaryStyle}>{sending ? T.sending : T.submit}</button>
                    {failure === "failed" && preview && <>
                        <button type="button" onClick={copy} style={buttonStyle}>{copied ? T.copied : T.copy}</button>
                        <a href={ErrorReportIssueUrlOf(preview.payload, T.issue_long)} target="_blank" rel="noopener noreferrer" style={{ color: "#2563eb" }}>{T.open_issue}</a>
                    </>}
                </div>
            </>}
        </div>
    )
}

const Fallback = ({ error, resetErrorBoundary }: FallbackProps) => {

    const isDev = import.meta.env.DEV
    const message = error instanceof Error ? error.message : String(error)
    const T = CurrentTexts().crash
    const [report, setReport] = useState<ErrorReportRef>()
    const [sendOpen, setSendOpen] = useState(false)
    useEffect(() => {
        let alive = true
        void RecordWebuiError(error, { count: false, boundary: "root" }).then(r => { if (alive) { setReport(r) } })
        return () => { alive = false }
    }, [error])

    return (
        <div
            role="alert"
            style={{
                position: "fixed",
                inset: 0,
                overflow: "auto",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 16,
                padding: 24,
                textAlign: "center",
                fontFamily: "system-ui, sans-serif",
                color: "#1f2937",
                background: "#f9fafb",
            }}
        >
            <div style={{ fontSize: 20, fontWeight: 700 }}>
                {T.title}
            </div>
            <div style={{ fontSize: 14, color: "#6b7280", maxWidth: 480 }}>
                {report ? T.report : T.hint}
            </div>
            {report && (
                <div style={{ fontSize: 14 }}>
                    {T.number}<span style={{ fontFamily: "monospace", userSelect: "all" }}>{report.uid}</span>
                </div>
            )}

            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", justifyContent: "center" }}>
                <button type="button" onClick={resetErrorBoundary} style={buttonStyle}>{T.retry}</button>
                <button type="button" onClick={() => window.location.reload()} style={primaryStyle}>{T.reload}</button>
                {report?.can_send && !sendOpen && <button type="button" onClick={() => setSendOpen(true)} style={buttonStyle}>{T.send}</button>}
            </div>
            {report?.can_send && sendOpen && <SendPanel report={report} T={T} />}

            {isDev && (
                <pre
                    style={{
                        marginTop: 8,
                        maxWidth: "90vw",
                        maxHeight: "40vh",
                        overflow: "auto",
                        textAlign: "left",
                        fontSize: 12,
                        padding: 12,
                        borderRadius: 6,
                        background: "#111827",
                        color: "#f87171",
                        whiteSpace: "pre-wrap",
                    }}
                >
                    {message}
                    {error instanceof Error && error.stack ? `\n\n${error.stack}` : ""}
                </pre>
            )}
        </div>
    )
}

/**
 * Default route error component of the router (tanstack router). Instead of stopping at the router's default error screen ("Something went wrong!") it rethrows
 * to RootErrorBoundary (report number, send to developers); used together with the router's disableGlobalCatchBoundary. Errors in a part of the screen are caught first by AreaErrorBoundary inside it.
 */
export const RethrowRouteError = ({ error }: { error: unknown }): never => { throw error }

export const RootErrorBoundary = ({ children }: PropsWithChildren) => (
    <ErrorBoundary
        FallbackComponent={Fallback}
        // Recording starts here. Fallback receives the same result (RecordWebuiError reuses the result for the same failure) and shows the number.
        // No SDK (Sentry etc.) is added.
        onError={(error, info) => {
            console.error("Uncaught error caught by RootErrorBoundary:", error, info)
            void RecordWebuiError(error, { boundary: "root" })
        }}
    >
        {children}
    </ErrorBoundary>
)
