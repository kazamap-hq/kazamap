import { RequestEvent, RequestParams } from "@src/app"
import { ExpressResponse, ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { AuditActorOf, AuditLog } from "@src/manager/audit_log"
import { CheckSameOriginRead } from "@src/gateway/csrf"
import { CanUseAi, CanUseAiUserKey, GetAiConfig, RelayAdapterConfig } from "@src/manager/ai/provider"
import { ForgetAiUserKey, GetAiUserKeySecret } from "@src/manager/ai/user_key"
import { McpOauthAllowedRole, McpOauthUrlsOf } from "@src/manager/mcp_oauth/policy"
import { ListMcpConnections, McpConsentDenied } from "@src/manager/mcp_oauth/store"
import { DeleteAiDraft, GetAiDraft, ListAiDrafts, MarkAiDraftExecuted, PutAiDraft } from "@src/manager/ai/draft"
import { HandleResponseRequestParams, HandleResponseServiceDef, ServiceDef } from "@src/router"
import { AiChatError, ProviderChat } from "kazamap-shared/ai"
import {
    InvalidRelayOpaque, ParseAiDraftExecuted, ParseAiDraftPut, ParseAiRelayRequest, type AiAccessInfo, type AiRelayErrorReason, type AiRelayIssue,
} from "kazamap-shared/types/ai"
import { ParseImportPlan, type ImportPlanIssue } from "kazamap-shared/types/import"
import { ParseImportScheduleDraft } from "kazamap-shared/types/import_schedule"
import { IsUid } from "kazamap-shared/uid"
import { ParseLayerStyle } from "./layers"

// Endpoints for in-screen conversations:
//   GET  /ai/info      whether the organization key (relay) and the user's own key can be used (AiAccessInfo; keys are not included)
//   POST /ai/messages  relay with the organization key (the body is the neutral shape of shared/ai without model; the reply is AiChatResult)
//   GET  /ai/user_key/secret  decryption secret of the user's own key (AiUserKeySecret; created if absent)
//   DELETE /ai/user_key/secret  the user deletes the decryption secret (ciphertext on every device becomes unusable)
//   PUT  /ai/drafts/:uid  place an AI-made draft / GET /ai/drafts/:uid  read it / POST /ai/drafts/:uid/executed  executed marker
//   GET  /ai/drafts  the user's drafts not run yet / DELETE /ai/drafts/:uid  discard one
//                    (authorization: see manager/ai/draft.ts; callable with an API key, since MCP places drafts)
//
// SECURITY (organization key relay):
// - The conversation loop and tool calls run in the browser. The api attaches the organization key, sends once to the provider with the shared/ai adapter and returns the reply as is
//   (no tool calls, no conversation storage, no body in logs, no retries).
// - Destination, model and key are decided only by ai in app.yaml (model in the body is rejected with 400). The key is used only inside provider.ts and shared/ai,
//   and is redacted from failure messages (RedactKey in shared/ai/chat.ts).
// - Callable by users with ai.access (same as the import AI assistant). Not callable with an API key (kz_; denyApiKey). /ai/info is the same (only the screen uses it).
// - The opaque field (reasoning data) in the body passes only the shapes the destination vendor adapter makes (IsRelayOpaque). Other shapes are 400.
// - Body size is limited by the bodyParser in app.ts (AI_RELAY_MAX_BODY_BYTES). Volume and rate limits belong upstream.
// - Failure responses carry only a reason, not the provider text (the text may contain an organization ID; it goes only to the api log with the key redacted).
// - When the browser abandons the request (the response connection closes), the request to the provider is also stopped.
// - The audit log ([AI_AUDIT]) has one line: who, with which role, to which destination and model, how many tokens (the reason on failure), and tool names
//   (results newly passed in this request = tool_result in the last user message, and tools the AI called in the reply). Bodies, tool inputs and result values are not logged.

const POSITION = "AI_RELAY"
const USER_KEY_POSITION = "AI_USER_KEY"
const DRAFT_POSITION = "AI_DRAFT"

/**
 * Runs the import draft plan (and schedule) through the same checks as the import endpoint (returns errors so the AI can fix them). Null when there are none.
 * The check runs only in the api, which has the packs (the MCP bundle does not include packs, so it cannot see scenario or region values).
 */
const importDraftIssues = (body: Record<string, unknown>): { reason: "invalid_plan" | "invalid_schedule", issues: ImportPlanIssue[] } | null => {
    const schedule = body.schedule as { pattern?: unknown, timezone?: unknown } | undefined
    if (schedule !== undefined) {
        const r = ParseImportScheduleDraft({ plan: body.plan, pattern: schedule?.pattern, timezone: schedule?.timezone })
        return r.ok ? null : { reason: "invalid_schedule", issues: r.issues }
    }
    const r = ParseImportPlan(body.plan)
    return r.ok ? null : { reason: "invalid_plan", issues: r.issues }
}

/**
 * Runs the style draft body (AiDraftStyleBody) through ParseLayerStyle, the same as saving a layer (the style of PUT /layers/:uid).
 * MapLibre format and mixed sublayers are accepted too, and the body stored is normalized to the kazamap format. Errors are 400 invalid_style (detail is StyleIssue[]);
 * a wrong shape is invalid_request. Whether the layer is visible or editable is not checked here (the tool looks with GET /layers/:uid; saving is checked by the usual PUT).
 */
const styleDraftBody = (body: Record<string, unknown>): { body: Record<string, unknown> } | { reason: "invalid_style" | "invalid_request", issues?: unknown[] } => {
    const keys = Object.keys(body)
    if (!IsUid(body.layer_uid) || typeof body.base_updated_at !== "string" || !body.base_updated_at
        || (body.map_uid !== undefined && !IsUid(body.map_uid))
        || keys.some(k => !["layer_uid", "map_uid", "base_updated_at", "style"].includes(k)) || body.style === null) {
        return { reason: "invalid_request" }
    }
    const parsed = ParseLayerStyle(body.style)
    if ("issues" in parsed) { return { reason: "invalid_style", issues: parsed.issues } }
    if ("invalid" in parsed || !parsed.style) { return { reason: "invalid_style" } }
    return { body: { layer_uid: body.layer_uid, ...(body.map_uid ? { map_uid: body.map_uid } : {}), base_updated_at: body.base_updated_at, style: parsed.style } }
}

/** Maximum number of share draft recipients (about what the share dialog can handle; a tool should use a few at a time). */
const SHARE_DRAFT_USERS_MAX = 100

/**
 * Checks the shape of the share draft body (AiDraftShareBody). Whether the recipients exist and whether sharing can be changed are not checked here
 * (the tool looks with GET .../share; saving is checked by the usual PUT .../share). hide_sql is for layers only, and everyone and adding recipients cannot be held at the same time (same as the dialog).
 */
const shareDraftIssues = (body: Record<string, unknown>): string | null => {
    const known = ["target", "uid", "all", "all_hide_sql", "add_users", "remove_users", "public_link"]
    if (Object.keys(body).some(k => !known.includes(k))) { return "unknown key" }
    if (!["map", "layer"].includes(body.target as string) || !IsUid(body.uid)) { return "target / uid" }
    if (body.all !== undefined && !["none", "view", "edit"].includes(body.all as string)) { return "all" }
    if (body.all_hide_sql !== undefined && (typeof body.all_hide_sql !== "boolean" || body.target !== "layer")) { return "all_hide_sql" }
    if (body.public_link !== undefined && !["enable", "regenerate", "disable"].includes(body.public_link as string)) { return "public_link" }
    const add = body.add_users
    if (add !== undefined) {
        if (!Array.isArray(add) || add.length > SHARE_DRAFT_USERS_MAX) { return "add_users" }
        for (const u of add as Record<string, unknown>[]) {
            if (!u || typeof u !== "object" || !IsUid(u.user_uid) || typeof u.name !== "string" || !(u.email === null || typeof u.email === "string")
                || !["view", "edit"].includes(u.access as string) || (u.hide_sql !== undefined && (typeof u.hide_sql !== "boolean" || body.target !== "layer"))
                || Object.keys(u).some(k => !["user_uid", "name", "email", "access", "hide_sql"].includes(k))) {
                return "add_users"
            }
        }
        if (add.length && ["view", "edit"].includes(body.all as string)) { return "all and add_users" }
    }
    const remove = body.remove_users
    if (remove !== undefined && (!Array.isArray(remove) || remove.length > SHARE_DRAFT_USERS_MAX || remove.some(u => !IsUid(u)))) { return "remove_users" }
    if (body.all === undefined && body.all_hide_sql === undefined && !(add as unknown[] | undefined)?.length && !(remove as unknown[] | undefined)?.length && body.public_link === undefined) {
        return "nothing to change"
    }
    return null
}

/** Whether the level below /ai/user_key is only secret (params.path is below /ai/user_key). */
const isSecretPath = (params: RequestParams) => { const p = params.path ?? []; return p.length === 1 && p[0] === "secret" }

const relayError = (reason: AiRelayErrorReason, statusCode: number, issues?: AiRelayIssue[]): ResponseData => ({
    ...ResponseApiError({ position: POSITION, reason, ...(issues ? { detail: issues } : {}) }),
    statusCode,
})

/**
 * Adapter failure -> response status code. An organization key error (ai_auth_failed) is not 401 (so the screen does not mistake it for an expired sign-in);
 * it is 502, same as the import AI assistant.
 */
const FAILURE_STATUS: Record<AiChatError["reason"], number> = {
    ai_auth_failed: 502,
    ai_rate_limited: 429,
    ai_timeout: 504,
    ai_aborted: 502,
    ai_invalid_output: 502,
    // In-screen conversations send the older part again as a batch
    ai_context_too_long: 413,
    ai_failed: 502,
}

const AiService = () => {

    /** GET /ai/info - whether the organization key and the user's own key can be used (keys are not included). */
    const get_info: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent) => {
            const user = event.userInfo?.user
            const role = user?.role
            const config = GetAiConfig()
            // Returns the URL (resource matching public_url) for people who can connect, and the number of remaining connections even for people who can no longer connect (to show the disconnect endpoint)
            const mcpEnabled = McpConsentDenied(user, McpOauthAllowedRole) === null
            const mcpConnections = user?.uid && !user.isApi ? (await ListMcpConnections(user.uid)).length : 0
            const info: AiAccessInfo = {
                org: CanUseAi(config, role)
                    ? { enabled: true, provider: config.provider, model: config.model }
                    : { enabled: false, provider: null, model: null },
                user_key: { enabled: CanUseAiUserKey(role) },
                mcp_oauth: { enabled: mcpEnabled, resource: mcpEnabled ? McpOauthUrlsOf(event).resource : null, connections: mcpConnections },
            }
            return ResponseJson(info)
        },
        { role: "user", denyApiKey: true },
    ]

    /** One round trip of the relay. signal is raised when the browser abandons the request. */
    const relay = async (params: RequestParams, event: RequestEvent, signal: AbortSignal): Promise<ResponseData> => {
        if ((params.path ?? []).length) { return ResponseStatusCode(404) }
        const config = GetAiConfig()
        if (!CanUseAi(config, event.userInfo?.user?.role)) {
            return relayError("ai_disabled", 403)
        }
        const parsed = ParseAiRelayRequest(params.data ?? {})
        if (!parsed.ok) {
            return relayError("invalid_request", 400, parsed.issues)
        }
        const adapter = RelayAdapterConfig(config)
        const opaque = InvalidRelayOpaque(adapter.adapter, parsed.request.messages)
        if (opaque.length) {
            return relayError("invalid_request", 400,
                opaque.map(([i, j]) => ({ path: ["messages", i, "parts", j, "value"], code: "opaque_not_allowed", message: "this opaque part cannot be relayed" })))
        }
        // The whole conversation is sent every time, so past results are not counted (the same name would pile up each time)
        const last = parsed.request.messages.at(-1)
        const target = {
            provider: config.provider,
            model: config.model,
            tool_results: last?.role === "user" ? last.parts.flatMap(p => p.type === "tool_result" ? [p.name] : []) : [],
        }
        try {
            const result = await ProviderChat(adapter)({ ...parsed.request, model: config.model }, signal)
            AuditLog("AI", "relay", AuditActorOf(event), {
                ...target,
                tool_calls: result.message.parts.flatMap(p => p.type === "tool_call" ? [p.name] : []),
                stop: result.stop, input_tokens: result.usage?.input ?? null, output_tokens: result.usage?.output ?? null,
            })
            return ResponseJson(result)
        } catch (e) {
            if (!(e instanceof AiChatError)) { throw e }
            AuditLog("AI", "relay_failed", AuditActorOf(event), { ...target, reason: e.reason, status: e.status })
            // The text has the key redacted (AdapterChat). It is not put in the response
            console.warn("[AI]", "relay failed", e.reason, e.status, e.message)
            return relayError(e.reason, FAILURE_STATUS[e.reason])
        }
    }

    /**
     * POST /ai/messages - relay with the organization key (one round trip). The reply is AiChatResult (the first of rows).
     * The response is written by this handler to learn that the connection closed (handleResponse; as in POST /setup of setup.ts, a close before writing finishes counts as an abort)
     */
    const post_messages: HandleResponseServiceDef = [
        async (params: HandleResponseRequestParams, event: RequestEvent) => {
            const res = params.response
            const abort = new AbortController()
            let completed = false
            res.on("close", () => {
                if (!completed) { abort.abort() }
            })
            const data = await relay(params, event, abort.signal)
            completed = true
            // After the connection is cut there is nowhere to write (the router only calls end)
            if (abort.signal.aborted) { return }
            ExpressResponse(res, data)
        },
        { role: "user", denyApiKey: true, handleResponse: true },
    ]

    /**
     * GET /ai/user_key/secret - decryption secret of the user's own key (manager/ai/user_key.ts). Only the user, not API keys, ai.user_key.access.
     * SECURITY (key material): the secret appears only in the response and never in logs. The audit log is written only when a new secret is created (user_key_created), not on every fetch.
     * Not cacheable. The level below /ai/user_key is split so other endpoints for the user's own key can be added later.
     */
    const get_user_key: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            if (!isSecretPath(params)) { return ResponseStatusCode(404) }
            const user = event.userInfo?.user
            if (!user?.uid || !CanUseAiUserKey(user.role)) {
                return { ...ResponseApiError({ position: USER_KEY_POSITION, reason: "ai_user_key_disabled" }), statusCode: 403 }
            }
            // A read, but pages from another origin must not read it (same check as the CSRF gateway)
            const site = CheckSameOriginRead(event.headers ?? {}, event.cookies)
            if (!site.ok) {
                console.warn("[AI]", "user_key secret: rejected", site.reason, event.headers?.["sec-fetch-site"] ?? "-", event.headers?.origin ?? "-")
                return { ...ResponseApiError({ position: USER_KEY_POSITION, reason: site.reason }), statusCode: 403 }
            }
            const { secret, created } = await GetAiUserKeySecret(user.uid)
            if (created) { AuditLog("AI", "user_key_created", AuditActorOf(event), { target_uid: user.uid }) }
            const data = ResponseJson(secret)
            return { ...data, headers: { ...data.headers, "Cache-Control": "no-store" } }
        },
        { role: "user", denyApiKey: true, enableSubPath: true },
    ]

    /**
     * DELETE /ai/user_key/secret - the user deletes the decryption secret (the "make keys on all devices unusable" action in My account). Not blocked by ai.user_key.access
     * (people who can no longer use it can still delete). A GET after deleting returns a new secret (key_id changes)
     */
    const delete_user_key: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            if (!isSecretPath(params)) { return ResponseStatusCode(404) }
            const uid = event.userInfo?.user?.uid
            if (!uid) { return ResponseStatusCode(404) }
            const deleted = await ForgetAiUserKey(uid)
            AuditLog("AI", "user_key_forgotten", AuditActorOf(event), { target_uid: uid, by: "self", deleted })
            return ResponseJson({})
        },
        { role: "user", denyApiKey: true, enableSubPath: true },
    ]

    /**
     * PUT /ai/drafts/:uid - place a draft (body AiDraftPutRequest, response AiDraftSummary). The uid is made by the tool side (clients generate IDs).
     * The same uid is replaced if it is the user's own; a clash with another person's uid is 404. Body size is limited by the bodyParser in app.ts (ai.draft.max_body_bytes) with 413.
     * The current role at call time (use_role for an API key) is recorded. The import plan and schedule are checked here (400 invalid_plan, invalid_schedule; detail is ImportPlanIssue[]).
     * style gets the same check as saving a layer (400 invalid_style). share is checked for shape only (400 invalid_request)
     */
    const put_drafts: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, ...rest] = params.path ?? []
            const user = event.userInfo?.user
            if (!IsUid(uid) || rest.length || !user?.uid) { return ResponseStatusCode(404) }
            const parsed = ParseAiDraftPut(params.data ?? {})
            if (!parsed.ok) {
                return { ...ResponseApiError({ position: DRAFT_POSITION, reason: "invalid_request", detail: parsed.issues }), statusCode: 400 }
            }
            const bad = parsed.request.kind === "import" ? importDraftIssues(parsed.request.body) : null
            if (bad) {
                return { ...ResponseApiError({ position: DRAFT_POSITION, reason: bad.reason, detail: bad.issues }), statusCode: 400 }
            }
            if (parsed.request.kind === "style") {
                const style = styleDraftBody(parsed.request.body)
                if (!("body" in style)) {
                    return { ...ResponseApiError({ position: DRAFT_POSITION, reason: style.reason, ...(style.issues ? { detail: style.issues } : {}) }), statusCode: 400 }
                }
                parsed.request.body = style.body
            }
            if (parsed.request.kind === "share") {
                const issue = shareDraftIssues(parsed.request.body)
                if (issue) {
                    return { ...ResponseApiError({ position: DRAFT_POSITION, reason: "invalid_request", detail: [{ path: [], message: issue }] }), statusCode: 400 }
                }
            }
            const pgRole = user.pgRole ?? null
            const draft = await PutAiDraft(uid, user.uid, pgRole, parsed.request)
            if (!draft) {
                // Clashed with another person's uid (the uid is random from the tool side, so this normally does not happen). Neither body nor owner is written
                AuditLog("AI", "draft_put_conflict", AuditActorOf(event), { draft_uid: uid })
                return ResponseStatusCode(404)
            }
            AuditLog("AI", "draft_put", AuditActorOf(event), { draft_uid: uid, draft_kind: draft.kind, draft_pg_role: pgRole })
            return ResponseJson(draft)
        },
        { role: "user", readOnly: true, enableSubPath: true },
    ]

    /**
     * GET /ai/drafts/:uid - the user's own unexpired draft (AiDraft). Someone else's, admin and expired are 404. Not cacheable.
     * GET /ai/drafts - the user's own unexpired drafts not run yet (AiDraftListItem[], without body), so that the screens can tell that a draft is waiting.
     * SECURITY (API keys): the list does not accept API keys or MCP tokens. A key narrowed to a role would otherwise find the uids of drafts
     * made with the owner's other roles, and read their bodies with GET /ai/drafts/:uid. When changing: keep the list to signed-in sessions
     */
    const get_drafts: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, ...rest] = params.path ?? []
            const userUid = event.userInfo?.user?.uid
            if (uid === undefined && userUid) {
                // Not denyApiKey: that would also close GET /ai/drafts/:uid
                if (event.userInfo?.user?.isApi) {
                    return { ...ResponseApiError({ position: "API_KEY_GATEWAY", reason: "api_key_not_allowed" }), statusCode: 403 }
                }
                const list = ResponseJson(await ListAiDrafts(userUid))
                return { ...list, headers: { ...list.headers, "Cache-Control": "no-store" } }
            }
            if (!IsUid(uid) || rest.length || !userUid) { return ResponseStatusCode(404) }
            const draft = await GetAiDraft(uid, userUid)
            if (!draft) { return ResponseStatusCode(404) }
            // Passed as a one-element array (so ResponseJson does not mistake the result of AiDraft for the result of the envelope)
            const data = ResponseJson([draft])
            return { ...data, headers: { ...data.headers, "Cache-Control": "no-store" } }
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * POST /ai/drafts/:uid/executed - marker after running on screen (body AiDraftExecuted, response AiDraftSummary). Only the user's own unexpired drafts (others 404).
     * Whether it really ran is not checked (a draft holds no privileges; the marker only lets the screen show "executed" when reopened)
     */
    const post_drafts: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, action, ...rest] = params.path ?? []
            const userUid = event.userInfo?.user?.uid
            if (!IsUid(uid) || action !== "executed" || rest.length || !userUid) { return ResponseStatusCode(404) }
            const parsed = ParseAiDraftExecuted(params.data ?? {})
            if (!parsed.ok) {
                return { ...ResponseApiError({ position: DRAFT_POSITION, reason: "invalid_request", detail: parsed.issues }), statusCode: 400 }
            }
            const draft = await MarkAiDraftExecuted(uid, userUid, parsed.request.result)
            if (!draft) { return ResponseStatusCode(404) }
            AuditLog("AI", "draft_executed", AuditActorOf(event), { draft_uid: uid, draft_kind: draft.kind })
            return ResponseJson(draft)
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * DELETE /ai/drafts/:uid - discard the user's own unexpired draft (others 404). Older unsaved style drafts for the same layer and map go with it (DeleteAiDraft).
     * Only the screens discard drafts, so API keys are not accepted
     */
    const delete_drafts: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, ...rest] = params.path ?? []
            const userUid = event.userInfo?.user?.uid
            if (!IsUid(uid) || rest.length || !userUid) { return ResponseStatusCode(404) }
            const deleted = await DeleteAiDraft(uid, userUid)
            if (!deleted.length) { return ResponseStatusCode(404) }
            AuditLog("AI", "draft_discarded", AuditActorOf(event), { draft_uid: uid, deleted: deleted.length })
            return ResponseJson({})
        },
        { role: "user", denyApiKey: true, enableSubPath: true },
    ]

    return { get_info, post_messages, get_user_key, delete_user_key, put_drafts, get_drafts, post_drafts, delete_drafts }
}

export default AiService
