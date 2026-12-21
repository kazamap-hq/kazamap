import { RequestEvent, RequestParams } from "@src/app"
import { ResponseApiError, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { AuditActorOf, AuditLog } from "@src/manager/audit_log"
import {
    AddErrorReportCount, CanSendErrorReport, DeleteErrorReport, ErrorReportRefOf, ErrorReportSendModeOf, GetErrorReport, ListErrorReports, PreviewErrorReport,
    ReadSendToken, RecordErrorReport, RevokeSendToken, SendErrorReport, ServerErrorEnv, ServerStackOf,
} from "@src/manager/error_report"
import { RecordImportErrorReport } from "@src/manager/error_report_import"
import { ERROR_REPORT_COMMENT_MAX } from "kazamap-shared/types/error_report"
import { ServiceDef } from "@src/router"
import { IsUid } from "kazamap-shared/uid"

// Local records of errors.
//   POST   /error_reports        record an error that happened on screen (signed-in users; the response is ErrorReportRef). With import_uid in the body, an import failure is recorded
//                                (the api builds it from imports; only the user's own failed imports)
//   POST   /error_reports/:uid/count  add the second and later counts batched by the screen (body ErrorReportCountRequest; only the owner of the ticket)
//   POST   /error_reports/:uid/preview  the payload to send and preview_token (body ErrorReportPreviewRequest; ticket owner or admin; sends nothing)
//   POST   /error_reports/:uid/send     verify preview_token and send to the receiver (body ErrorReportSendRequest; the response is ErrorReportSendResult)
//   GET    /error_reports        admin list (?limit=, ?offset=; most recently occurred first)
//   GET    /error_reports/:uid   admin detail
//   DELETE /error_reports/:uid   an admin deletes a local record
// Nothing is recorded before sign-in or during setup (the router returns 401). The sending endpoints work only when error_report.send in app.yaml is users (403 when off).

const POSITION = "ERROR_REPORTS"
const LIST_DEFAULT = 100
const LIST_MAX = 500

const badRequest = () => ({ ...ResponseApiError({ position: POSITION, reason: "invalid_request" }), statusCode: 400 })

const intParam = (v: unknown, def: number, max: number) => {
    const n = Number(v)
    return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : def
}

const ErrorReportsService = () => {

    /**
     * POST /error_reports - records a screen error (body ErrorReportCreateRequest). The api redacts again and fixes source to webui.
     * When server_send_token is the user's own ticket, the stack of that record (an api 5xx) is added to server_stack (only for the same user).
     * A wrong shape is 400. Only the screen calls it, so API keys get 403.
     * With import_uid, an import failure is recorded: the payload is ignored and the api builds it from imports. Someone else's import is 403 forbidden,
     * an import that did not fail (succeeded, cancelled, running) is 409 not_failed, a missing one (or a malformed uid) is 404
     */
    const post_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const userUid = event.userInfo?.user?.uid
            if (!userUid) { return ResponseStatusCode(401) }
            const [target, action, ...rest] = params.path ?? []
            if (target !== undefined) {
                if (!IsUid(target) || rest.length) { return ResponseStatusCode(404) }
                if (action === "count") { return postCount(target, params, userUid) }
                if (action === "preview" || action === "send") { return postSend(target, action, params, event) }
                return ResponseStatusCode(404)
            }
            if (params.data?.import_uid !== undefined) { return postImport(params.data.import_uid, { uid: userUid, role: event.userInfo?.user?.role }) }
            const payload = params.data?.payload
            if (!payload || typeof payload !== "object" || Array.isArray(payload)) { return badRequest() }
            const serverUid = await ReadSendToken(params.data?.server_send_token, userUid)
            const serverStack = serverUid ? await ServerStackOf(serverUid) : undefined
            // server_stack is only what was looked up from the ticket (anything the screen sent is overwritten and dropped). For env, only browser and OS come from the screen;
            // the server environment (PG, PostGIS, authentication, mode) is filled in by the api
            const clientEnv = (payload as { env?: unknown }).env
            const { browser, os } = clientEnv && typeof clientEnv === "object" ? clientEnv as Record<string, unknown> : {} as Record<string, unknown>
            const env = { browser, os, ...await ServerErrorEnv() }
            const uid = await RecordErrorReport({ ...payload, source: "webui", env, server_stack: serverStack }, userUid)
            if (!uid) { return badRequest() }
            return ResponseJson(await ErrorReportRefOf(uid, userUid))
        },
        // Pass the paths below (/:uid/count, preview, send) through the router
        { role: "user", denyApiKey: true, enableSubPath: true },
    ]

    /** POST /error_reports with import_uid (an import failure). Only the user's own failed imports (admins may record others'). Returns ErrorReportRef (with a ticket) when recorded. */
    const postImport = async (importUid: unknown, user: { uid: string, role?: string }) => {
        if (typeof importUid !== "string") { return badRequest() }
        const outcome = await RecordImportErrorReport(importUid, user)
        if (outcome.ok) { return ResponseJson(await ErrorReportRefOf(outcome.uid, user.uid)) }
        if (outcome.reason === "not_found") { return ResponseStatusCode(404) }
        if (outcome.reason === "invalid") { return badRequest() }
        return { ...ResponseApiError({ position: POSITION, reason: outcome.reason }), statusCode: outcome.reason === "forbidden" ? 403 : 409 }
    }

    /** POST /error_reports/:uid/count. A wrong ticket and a missing record are not told apart: both are 404. */
    const postCount = async (uid: string, params: RequestParams, userUid: string) => {
        const n = params.data?.n
        if (!Number.isSafeInteger(n) || n < 1) { return badRequest() }
        return await AddErrorReportCount(uid, n, params.data?.send_token, userUid) ? ResponseJson({}) : ResponseStatusCode(404)
    }

    /**
     * POST /error_reports/:uid/preview and send. Allowed only when send is users (403 send_disabled when off; the setting is re-read every time),
     * and only for the ticket owner or an admin (another person's record and a wrong ticket are 404, not told apart from a missing record). The comment is up to 500 characters (400 beyond).
     * with_origin and with_raw_message (import failures only) stay in the payload only when true (non-boolean is 400).
     * send: a payload that differs from preview (changed comment, changed checks, a new month) is 409 preview_mismatch, an old mark is 409 preview_expired,
     * and unreachable or receiver errors are 502 send_failed
     */
    const postSend = async (uid: string, action: "preview" | "send", params: RequestParams, event: RequestEvent) => {
        const user = { uid: event.userInfo!.user!.uid!, role: event.userInfo!.user!.role }
        if (ErrorReportSendModeOf() !== "users") {
            return { ...ResponseApiError({ position: POSITION, reason: "send_disabled" }), statusCode: 403 }
        }
        const data = params.data ?? {}
        const comment = data.comment ?? ""
        if (typeof comment !== "string" || [...comment].length > ERROR_REPORT_COMMENT_MAX) { return badRequest() }
        const flag = (v: unknown) => v === undefined || typeof v === "boolean"
        if (!flag(data.with_origin) || !flag(data.with_raw_message)) { return badRequest() }
        const options = { with_origin: data.with_origin === true, with_raw_message: data.with_raw_message === true }
        if (!await CanSendErrorReport(uid, data.send_token, user)) { return ResponseStatusCode(404) }
        if (action === "preview") {
            const preview = await PreviewErrorReport(uid, comment, options)
            return preview ? ResponseJson(preview) : ResponseStatusCode(404)
        }
        const outcome = await SendErrorReport(uid, comment, data.preview_token, user.uid, options)
        if (outcome.ok) {
            // Who sent what and when is kept in the send history (error_report_sends). The log has only the number
            AuditLog(POSITION, "error_report_send", AuditActorOf(event), { report_uid: uid, receipt: outcome.result.receipt })
            if (typeof data.send_token === "string") { await RevokeSendToken(data.send_token).catch(() => undefined) }
            return ResponseJson(outcome.result)
        }
        if (outcome.reason === "not_found") { return ResponseStatusCode(404) }
        // Only the fact that sending failed is kept (neither the payload nor the receiver response text). Unreachable and wrong destinations are also kept in the send history
        AuditLog(POSITION, "error_report_send_failed", AuditActorOf(event), { report_uid: uid, reason: outcome.reason, ...(outcome.why ? { why: outcome.why } : {}) })
        const statusCode = ["preview_mismatch", "preview_expired"].includes(outcome.reason) ? 409 : 502
        return { ...ResponseApiError({ position: POSITION, reason: outcome.reason }), statusCode }
    }

    /** GET /error_reports (list) and /error_reports/:uid (detail; 404 when absent). */
    const get_index: ServiceDef = [
        async (params: RequestParams) => {
            const [uid, ...rest] = params.path ?? []
            if (rest.length) { return ResponseStatusCode(404) }
            if (uid !== undefined) {
                if (!IsUid(uid)) { return ResponseStatusCode(404) }
                const report = await GetErrorReport(uid)
                return report ? ResponseJson([report]) : ResponseStatusCode(404)
            }
            const q = params.queryString ?? {}
            return ResponseJson(await ListErrorReports(intParam(q.limit, LIST_DEFAULT, LIST_MAX) || LIST_DEFAULT, intParam(q.offset, 0, Number.MAX_SAFE_INTEGER)))
        },
        { role: "admin" },
    ]

    /** DELETE /error_reports/:uid - deletes a local record (404 when absent). */
    const delete_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, ...rest] = params.path ?? []
            if (!IsUid(uid) || rest.length) { return ResponseStatusCode(404) }
            if (!await DeleteErrorReport(uid)) { return ResponseStatusCode(404) }
            AuditLog(POSITION, "error_report_delete", AuditActorOf(event), { report_uid: uid })
            return ResponseJson({})
        },
        { role: "admin" },
    ]

    return { post_index, get_index, delete_index }
}

export default ErrorReportsService
