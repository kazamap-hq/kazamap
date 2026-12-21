// Calls the kazamap API from tools. Written with fetch only (available in browsers and Node 18+).
//
// The web UI's manager/api.ts (UseApiManager) is not used: it is a React hook that throws on failure and fires a page-wide error event.
// A tool failure is a result returned to the AI, not a toast on screen, and MCP on Node cannot use React hooks.

import { AiToolFailure, type KazamapApiCaller, type KazamapApiReply } from "./types"

export interface FetchApiCallerOptions {
    /** The user's API key (`kz_...`; MCP). Sent as Authorization: Bearer */
    apiKey?: string
    /** Extra headers (a firebase ID token, a cookie sent from Node, ...). Read on every call */
    headers?: () => Record<string, string> | Promise<Record<string, string>>
    /** Browser cookie session ("same-origin" for the same origin) */
    credentials?: "same-origin" | "include" | "omit"
}

/** Calls like `${base}/tables` (base is "/api" or "https://kazamap.example.jp/api", without a trailing /) */
export const FetchApiCaller = (base: string, options: FetchApiCallerOptions = {}): KazamapApiCaller => ({
    request: async (method, path, { query, body } = {}): Promise<KazamapApiReply> => {
        const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query).toString()}` : ""
        const headers: Record<string, string> = { accept: "application/json", ...(await options.headers?.() ?? {}) }
        if (options.apiKey) { headers.authorization = `Bearer ${options.apiKey}` }
        if (body !== undefined) { headers["content-type"] = "application/json" }
        let res: Response
        try {
            res = await fetch(`${base}${path}${qs}`, {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                credentials: options.credentials,
                // SECURITY (redirects): with a key (MCP) redirects are not followed. 307 and 308 would resend the body (SQL, row values, plan)
                // to the new destination and hand its response to the AI as kazamap's result (same as the API's relay)
                ...(options.apiKey ? { redirect: "error" as const } : {}),
            })
        } catch (e) {
            if (options.apiKey) {
                throw new AiToolFailure(0, "call_failed",
                    "Could not reach the kazamap API (redirects are not followed: if the server redirects, set KAZAMAP_API_URL to the final URL).", undefined, { cause: e })
            }
            throw e
        }
        const text = await res.text()
        let parsed: unknown = null
        try {
            parsed = text ? JSON.parse(text) : null
        } catch {
            parsed = null
        }
        return { status: res.status, body: parsed }
    },
})

/**
 * SECURITY (path injection): one path segment (uid, id), encoded so values with / or ? cannot reach another endpoint. Empty, "." and
 * ".." are rejected: the router drops empty segments and fetch collapses dots, so the call would reach the /tables/ list and act on
 * its first entry.
 */
export const PathSegment = (v: string) => {
    if (["", ".", ".."].includes(v.trim())) { throw new AiToolFailure(400, "invalid_input", "An uid or id is empty.") }
    return encodeURIComponent(v)
}

/**
 * Calls the API and returns rows. result: false is a failure even with 2xx. Failures are AiToolFailure (status, reason and position
 * as the API returned them; a 404 without a body is not_found, 401 unauthorized, 403 forbidden).
 */
export const CallApi = async <T = unknown>(
    api: KazamapApiCaller, method: "GET" | "POST" | "PUT" | "DELETE", path: string, options?: { query?: Record<string, string>, body?: unknown },
): Promise<T[]> => {
    const reply = await api.request(method, path, options)
    const body = (reply.body ?? null) as { result?: unknown, rows?: unknown, position?: unknown, reason?: unknown, message?: unknown, detail?: unknown } | null
    const ok = reply.status >= 200 && reply.status < 300 && body?.result !== false
    if (ok) { return (Array.isArray(body?.rows) ? body.rows : []) as T[] }
    const reason = typeof body?.reason === "string" ? body.reason : defaultReason(reply.status)
    const position = typeof body?.position === "string" ? body.position : undefined
    throw new AiToolFailure(reply.status, reason, failureMessage(reply.status, reason, body?.message, body?.detail), position)
}

/** For endpoints returning one item (GET /tables/:uid etc.). Empty rows means not_found */
export const CallApiFirst = async <T = unknown>(...args: Parameters<typeof CallApi>): Promise<T> => {
    const rows = await CallApi<T>(...args)
    if (!rows.length) { throw new AiToolFailure(404, "not_found", failureMessage(404, "not_found")) }
    return rows[0]
}

const defaultReason = (status: number) =>
    status === 404 ? "not_found" : status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status >= 500 ? "server_error" : "failed"

/** Maximum number of validation issues returned to the AI */
const ISSUES_MAX = 20

/** Joins validation issues (detail shaped as ImportPlanIssue[]) into one line */
const issuesMessage = (what: string, detail: unknown): string => {
    const issues = (Array.isArray(detail) ? detail : [])
        .filter((i): i is { path?: unknown, message?: unknown } => !!i && typeof i === "object")
        .map(i => `${Array.isArray(i.path) ? i.path.join(".") || "(root)" : "(root)"}: ${typeof i.message === "string" ? i.message : "invalid"}`)
    if (!issues.length) { return `${what} is invalid.` }
    return `${what} is invalid: ${issues.slice(0, ISSUES_MAX).join("; ")}` + (issues.length > ISSUES_MAX ? ` (and ${issues.length - ISSUES_MAX} more)` : "")
}

/**
 * Explanation for the AI (English; common reasons are rephrased, others pass reason as is). The PostgreSQL message is passed only for
 * query_error (it can contain row values, but tools that run SQL are already treated as sends: rows).
 */
const failureMessage = (status: number, reason: string, message?: unknown, detail?: unknown): string => {
    if (reason === "query_error" && typeof message === "string") {
        const at = (detail as { position?: unknown } | null)?.position
        return `PostgreSQL error: ${message}${typeof at === "number" ? ` (at character ${at})` : ""}`
    }
    if (reason === "invalid_plan") { return issuesMessage("plan", detail) }
    if (reason === "invalid_request") { return issuesMessage("input", detail) }
    if (reason === "invalid_schedule") { return issuesMessage("schedule", detail) }
    // Style issues (StyleIssue[]; layer is the sublayer index). Without contents it is a shape error
    if (reason === "invalid_style") {
        const issues = (Array.isArray(detail) ? detail : [])
            .filter((i): i is { layer?: unknown, path?: unknown, message?: unknown } => !!i && typeof i === "object")
            .map(i => `layers[${typeof i.layer === "number" ? i.layer : "?"}]${Array.isArray(i.path) && i.path.length ? `.${i.path.join(".")}` : ""}: ${typeof i.message === "string" ? i.message : "invalid"}`)
        if (!issues.length) { return "style is invalid (expected style layers, at most 100)." }
        return `style is invalid: ${issues.slice(0, ISSUES_MAX).join("; ")}` + (issues.length > ISSUES_MAX ? ` (and ${issues.length - ISSUES_MAX} more)` : "")
    }
    if (reason === "not_found") { return "Not found, or not visible with the current role." }
    if (reason === "role_required") { return "Strict mode requires a role. Ask the user to choose a role in the kazamap UI, then retry." }
    if (["role_not_configured", "sql_role_not_configured"].includes(reason)) { return "The current role has no login connection configured on the server (strict mode). Ask an administrator." }
    if (reason === "unauthorized") { return "Not signed in, or the API key is invalid or expired." }
    if (["forbidden", "permission_denied"].includes(reason)) { return "The current role is not allowed to do this." }
    if (reason === "statement_timeout") { return "The query timed out." }
    return `The kazamap API returned ${status} (${reason}).`
}
