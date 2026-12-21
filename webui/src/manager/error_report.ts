import { isAxiosError } from "axios"
import { BuildErrorPayload, ErrorFingerprintKey, WebuiFrameFileOf } from "kazamap-shared/helpers/error_redact"
import {
    ERROR_REPORT_ISSUE_URL,
    type ErrorReportCountRequest, type ErrorReportCreateRequest, type ErrorReportEnv, type ErrorReportPayload, type ErrorReportPreviewRequest,
    type ErrorReportBoundary, type ErrorReportPreviewResult, type ErrorReportRef, type ErrorReportSendRequest, type ErrorReportSendResult,
} from "kazamap-shared/types/error_report"
import { API_BASE_URL, WEBUI_BUILD_ID } from "./api"

// Records errors that happen on the screen to the local error report store.
// Only errors after passing the gateway (after sign-in and setup) are recorded. Sending outside is done by the api (this file only calls the api's preview and send).
// Also called from outside the providers (RootErrorBoundary), so it depends on neither React nor the shared API hook (UseApiManager).

/** What can be read from an API error response (the api's ResponseApiError and the report of a 5xx) */
export interface ApiErrorInfo {
    status?: number
    position?: string
    reason?: string
    code?: string
    message?: string
    detail?: unknown
    /** On a 5xx, the api's own record (report reference) */
    report?: ErrorReportRef
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown) => typeof v === "string" ? v : undefined

/** The report of a response (discarded if the shape is wrong) */
const reportOf = (v: unknown): ErrorReportRef | undefined => {
    if (!isRecord(v) || typeof v.uid !== "string") { return undefined }
    return { uid: v.uid, can_send: v.can_send === true, ...(typeof v.send_token === "string" ? { send_token: v.send_token } : {}) }
}

/** Extracts reason, report reference and so on from an API error (thrown by axios on non-2xx). Returns undefined if it is not an API error. */
export const ApiErrorOf = (e: unknown): ApiErrorInfo | undefined => {
    if (!isAxiosError(e)) { return undefined }
    const data: unknown = e.response?.data
    const body = isRecord(data) ? data : {}
    return {
        status: e.response?.status,
        position: str(body.position),
        reason: str(body.reason),
        code: str(body.code),
        message: str(body.message),
        detail: body.detail,
        report: reportOf(body.report),
    }
}

/** Report reference of an API error (only for api 5xx) */
export const ApiErrorReportOf = (e: unknown): ErrorReportRef | undefined => ApiErrorOf(e)?.report

// ------------------------------------------------------------------ Recording

/** Whether the gateway has been passed (after sign-in and setup; nothing is recorded before sign-in or during setup). Set by views/app.tsx when it renders. */
let enabled = false
/** URL pattern of the current screen ("/table/:uid"). Set by routes.tsx. */
let currentRoute: string | undefined

/** Turns recording on or off (on once the gateway is passed). */
export const SetErrorReportEnabled = (v: boolean) => { enabled = v }

/** Sets the current route, converting a tanstack router route id ("/table/$uid", "/$") to a URL pattern ("/table/:uid", "/*"). */
export const SetErrorReportRoute = (routeId: string | undefined) => {
    currentRoute = routeId?.replace(/\/\$(?=\/|$)/g, "/*").replace(/\$([a-z][a-z_]*)/g, ":$1")
}

/** Browser and OS family with the major version ("Chrome 141", "macOS") */
const browserEnv = (): ErrorReportEnv => {
    const ua = typeof navigator === "undefined" ? "" : navigator.userAgent
    const browser = [
        ["Edge", /Edg\/(\d+)/], ["Firefox", /Firefox\/(\d+)/], ["Chrome", /Chrome\/(\d+)/], ["Safari", /Version\/(\d+).*Safari/],
    ].map(([name, re]) => (m => m ? `${name as string} ${m[1]}` : undefined)(ua.match(re as RegExp))).find(Boolean)
    const os = /Windows/.test(ua) ? "Windows" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android"
        : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : undefined
    return { ...(browser ? { browser } : {}), ...(os ? { os } : {}) }
}

/**
 * Errors that are not recorded: API 4xx, unreachable (no response; not a bug), and chunk load failures after a new version was deployed
 * (version mismatch is reported by build_mismatch). The api records its own 5xx, but the screen failure is recorded too
 * (server_send_token adds the api's stack).
 */
const IGNORED_MESSAGES = ["Failed to fetch dynamically imported module", "Importing a module script failed", "error loading dynamically imported module"]
const shouldRecord = (error: unknown): boolean => {
    if (!error) { return false }
    if (isAxiosError(error)) { return (error.response?.status ?? 0) >= 500 }
    const message = str((error as Error)?.message) ?? ""
    return !IGNORED_MESSAGES.some(m => message.includes(m))
}

/**
 * The same bug (same fingerprint source) is sent to the store once while this page is open; from the second time only a count is kept and sent in a batch.
 * The result (report reference) is shared by ErrorBoundary and window. ref is set after recording succeeds (so the count can be sent on page close without waiting).
 */
interface Recorded {
    result: Promise<ErrorReportRef | undefined>
    ref?: ErrorReportRef
    /** Occurrences from the second one on that have not been sent yet */
    pending: number
}
const recorded = new Map<string, Recorded>()

/** Interval to send counts in a batch (milliseconds). Counts are also sent on page close (pagehide). */
const COUNT_FLUSH_MS = 60_000
let flushTimer: ReturnType<typeof setTimeout> | undefined

const postJson = (url: string, body: unknown, keepalive = false) => fetch(`${API_BASE_URL}/${url}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive,
})

const post = async (body: ErrorReportCreateRequest): Promise<ErrorReportRef | undefined> => {
    try {
        const res = await postJson("error_reports", body)
        if (!res.ok) { return undefined }
        return reportOf(((await res.json()) as { rows?: unknown[] })?.rows?.[0])
    } catch {
        return undefined
    }
}

/**
 * Sends the unsent counts with POST /error_reports/:uid/count (using the token from when it was recorded). Counts of a record without a token (no Redis) cannot be sent and are dropped.
 * If sending fails (token expired, signed out, ...), the remembered record is forgotten and the next occurrence records from scratch (the count advances by 1).
 */
const flushCounts = (keepalive = false) => {
    clearTimeout(flushTimer)
    flushTimer = undefined
    for (const [key, entry] of recorded) {
        if (!entry.pending || !entry.ref) { continue }
        const n = entry.pending
        entry.pending = 0
        const token = entry.ref.send_token
        if (!token) { continue }
        void postJson(`error_reports/${encodeURIComponent(entry.ref.uid)}/count`, { n, send_token: token } satisfies ErrorReportCountRequest, keepalive)
            .then(res => res.ok, () => false)
            .then(ok => { if (!ok && recorded.get(key) === entry) { recorded.delete(key) } })
    }
}

/**
 * Records a screen error to the local store and returns the report reference. Returns undefined for errors that are not recorded, inside the gateway, or when recording fails. Never throws.
 * The content is rebuilt and redacted with shared BuildErrorPayload (a preliminary pass; the api redacts again and is authoritative). boundary is where it was caught (root, area, window).
 */
export const RecordWebuiError = (error: unknown, { count = true, boundary }: { count?: boolean, boundary?: ErrorReportBoundary } = {}): Promise<ErrorReportRef | undefined> => {
    if (!shouldRecord(error)) { return Promise.resolve(undefined) }
    const payload = BuildErrorPayload({
        source: "webui",
        version: { build: WEBUI_BUILD_ID || "dev" },
        error,
        fileOf: WebuiFrameFileOf(window.location.origin),
        route: currentRoute,
        boundary,
        env: browserEnv(),
    })
    if (!payload) { return Promise.resolve(undefined) }
    const key = ErrorFingerprintKey(payload)
    // If already recorded, return the same result even after leaving the gateway (RootErrorBoundary records in onError and shows the number on the fallback screen).
    // count: false only looks up the number (the ErrorBoundary card; onError counts the occurrence).
    const hit = recorded.get(key)
    if (hit) {
        if (count && enabled) {
            hit.pending += 1
            flushTimer ??= setTimeout(() => flushCounts(), COUNT_FLUSH_MS)
        }
        return hit.result
    }
    if (!enabled) { return Promise.resolve(undefined) }
    const serverSendToken = ApiErrorReportOf(error)?.send_token
    const entry: Recorded = { result: post({ payload, ...(serverSendToken ? { server_send_token: serverSendToken } : {}) }), pending: 0 }
    recorded.set(key, entry)
    // A record that failed is tried again the next time it happens
    void entry.result.then(ref => {
        if (ref) { entry.ref = ref } else if (recorded.get(key) === entry) { recorded.delete(key) }
    })
    return entry.result
}

/**
 * Records window error and unhandledrejection events (recording only; nothing is shown on screen). Counts are sent on page close.
 * Only errors carrying an Error are recorded (cross-origin "Script error." and ResizeObserver notices have no Error). Returns a function that removes the listeners.
 */
export const InstallWindowErrorRecording = (): (() => void) => {
    const onError = (e: ErrorEvent) => { if (e.error instanceof Error) { void RecordWebuiError(e.error, { boundary: "window" }) } }
    const onRejection = (e: PromiseRejectionEvent) => { if (e.reason instanceof Error) { void RecordWebuiError(e.reason, { boundary: "window" }) } }
    // On page close or navigation, send the unsent counts (keepalive; the response cannot be awaited)
    const onPageHide = () => flushCounts(true)
    window.addEventListener("error", onError)
    window.addEventListener("unhandledrejection", onRejection)
    window.addEventListener("pagehide", onPageHide)
    return () => {
        window.removeEventListener("error", onError)
        window.removeEventListener("unhandledrejection", onRejection)
        window.removeEventListener("pagehide", onPageHide)
    }
}

// ------------------------------------------------------------------ Sending to the developers
// The screen shows the content returned by the api's preview as is, and send only returns the same preview_token (the api rebuilds the content and compares).
// Called from both RootErrorBoundary (outside the providers) and MUI dialogs, so this also uses plain fetch only.

/**
 * Why the send steps failed (selects the screen text). disabled: an administrator turned it off. expired: the token (30 minutes) expired or the user may not send.
 * changed: differs from the content shown (show it again). failed: unreachable or an error at the receiving end.
 */
export type ErrorReportSendFailure = "disabled" | "expired" | "changed" | "failed"
/** Result of a preview or send call: the value, or the failure reason. */
export type ErrorReportCall<T> = { ok: true, value: T } | { ok: false, reason: ErrorReportSendFailure }

const callSend = async <T>(uid: string, action: "preview" | "send", body: ErrorReportPreviewRequest | ErrorReportSendRequest): Promise<ErrorReportCall<T>> => {
    try {
        const res = await postJson(`error_reports/${encodeURIComponent(uid)}/${action}`, body)
        if (res.ok) {
            const value = ((await res.json()) as { rows?: T[] })?.rows?.[0]
            return value ? { ok: true, value } : { ok: false, reason: "failed" }
        }
        return { ok: false, reason: res.status === 403 ? "disabled" : res.status === 404 || res.status === 401 ? "expired" : res.status === 409 ? "changed" : "failed" }
    } catch {
        return { ok: false, reason: "failed" }
    }
}

/** Options for sending an import failure (both off by default). Pass the same ones to preview and send (the api checks them against a marker of the content). */
export type ErrorReportSendOptions = Pick<ErrorReportPreviewRequest, "with_origin" | "with_raw_message">

/** Has the api build the content to be sent (nothing is sent). */
export const PreviewErrorReport = (ref: ErrorReportRef, comment: string, options: ErrorReportSendOptions = {}): Promise<ErrorReportCall<ErrorReportPreviewResult>> =>
    callSend(ref.uid, "preview", { ...(ref.send_token ? { send_token: ref.send_token } : {}), comment, ...options })

/** Sends the content that was shown (preview_token is from the preview response; pass the same comment and options). */
export const SendErrorReport = (
    ref: ErrorReportRef, comment: string, previewToken: string, options: ErrorReportSendOptions = {},
): Promise<ErrorReportCall<ErrorReportSendResult>> =>
    callSend(ref.uid, "send", { ...(ref.send_token ? { send_token: ref.send_token } : {}), comment, preview_token: previewToken, ...options })

/**
 * Records an import failure to the local store and gets a report reference (with token). Called only when the user presses "send to developers" on a failed card.
 * The api builds the content from imports. Returns undefined if it is not the user's own failed import (403, 404, 409).
 */
export const RecordImportErrorReport = async (importUid: string): Promise<ErrorReportRef | undefined> => post({ import_uid: importUid })

/** The shape shown and copied (indented for readability) */
export const ErrorReportJsonOf = (payload: ErrorReportPayload): string => JSON.stringify(payload, null, 2)

/** Maximum body length in a GitHub URL (too long a URL cannot be opened, so then the user pastes the content instead) */
const ISSUE_URL_MAX = 7000

/**
 * URL of the page where the user creates an issue themselves when sending failed. The title has only the kind and code; the body is the content to be sent (after redaction).
 * If too long, the content is left out (noteWhenLong becomes the body and the user copies and pastes the content).
 */
export const ErrorReportIssueUrlOf = (payload: ErrorReportPayload, noteWhenLong: string): string => {
    const title = `[error report] ${payload.kind}${payload.code ? ` ${payload.code}` : ""}`
    const url = (body: string) => `${ERROR_REPORT_ISSUE_URL}?${new URLSearchParams({ title, body }).toString()}`
    const full = url(`\`\`\`json\n${ErrorReportJsonOf(payload)}\n\`\`\``)
    return full.length <= ISSUE_URL_MAX ? full : url(noteWhenLong)
}
