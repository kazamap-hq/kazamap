// Types for the in-screen AI conversation endpoints, shared by the API and the web UI (must not depend on Node APIs).
//
//   GET  /ai/info      whether the organization key (relay) and the personal key are usable (never includes a key)
//   POST /ai/messages  relay with the organization key. Body is the neutral shape of shared/ai without model. Returns AiChatResult
//   GET  /ai/user_key/secret  decryption secret for the personal key (AiUserKeySecret) / DELETE /ai/user_key/secret  the user deletes it
//   PUT  /ai/drafts/:uid  store a draft made by the AI (AiDraftPutRequest -> AiDraftSummary) / GET /ai/drafts/:uid (AiDraft, owner only)
//   GET  /ai/drafts  the user's drafts not run yet (AiDraftListItem[]) / DELETE /ai/drafts/:uid  discard a draft (owner only)
//   POST /ai/drafts/:uid/executed  mark a draft as executed on the screen (AiDraftExecutedRequest -> AiDraftSummary)
//
// The conversation loop and tool calls run in the browser. The API only adds the organization key, sends the request to the provider
// once, and returns the reply as is (it calls no tools, stores no conversation, and logs no body).

import * as z from "zod"
import { AI_ADAPTERS, type AiAdapterName, type AiChatErrorReason, type AiChatRequest, type AiMessage } from "../ai/types"
import type { AiProvider } from "./import_assist"

/** GET /ai/info (never returns a key) */
export interface AiAccessInfo {
    /** Organization key (POST /ai/messages). enabled when ai in app.yaml is usable and the role is in ai.access */
    org: { enabled: boolean, provider: AiProvider | null, model: string | null }
    /** Personal key (browser to provider directly). enabled when the role is in ai.user_key.access */
    user_key: { enabled: boolean }
    /**
     * Connections from AI clients (OAuth for remote MCP). enabled when the role is in ai.mcp_oauth.access and the user is not local-admin.
     * resource is the URL to put in the AI client's connector (resource of McpOauthUrlsOf in the API; follows public_url).
     * connections is the number of remaining connections of the user, so users who lost access can still disconnect.
     */
    mcp_oauth: { enabled: boolean, resource: string | null, connections: number }
}

/** Providers usable with the personal key (called directly from the browser). openai_compat is not called from the browser. */
export const AI_USER_KEY_PROVIDERS = ["anthropic", "openai", "gemini"] as const satisfies readonly AiAdapterName[]
export type AiUserKeyProvider = (typeof AI_USER_KEY_PROVIDERS)[number]

/**
 * GET /ai/user_key/secret (cookie session of the user only). The browser encrypts the personal key with AES-GCM using secret and keeps it in IndexedDB.
 * secret is base64 of 32 random bytes. key_id identifies the secret and changes when it is deleted and recreated
 * (stored with the ciphertext; a mismatch means the ciphertext is not decrypted).
 */
export interface AiUserKeySecret {
    key_id: string
    secret: string
}

/**
 * Maximum body size of POST /ai/messages in bytes (bodyParser in app.ts). The whole conversation is sent every time, so this is sized to hold
 * several tool results (up to 30 rows x 40 columns x 200 characters). Limits on volume and rate are left to the upstream layer.
 */
export const AI_RELAY_MAX_BODY_BYTES = 4 * 1024 * 1024

/** Relay request. model is not sent: the destination and the model are decided only by the administrator's settings. */
export type AiRelayRequest = Omit<AiChatRequest, "model">

/**
 * Failure reasons of POST /ai/messages (position is AI_RELAY). ai_disabled: no organization key, or the role is not in ai.access (403).
 * invalid_request: wrong body shape (400, detail is AiRelayIssue[]). Others are adapter failures (AiChatError, message has the key masked).
 */
export type AiRelayErrorReason = "ai_disabled" | "invalid_request" | AiChatErrorReason

export interface AiRelayIssue {
    path: (string | number)[]
    code: string
    message: string
}

const object = z.record(z.string(), z.unknown())
/** Tool name and call id (every provider limits names to 64 characters). Names go to the audit log, so long strings are rejected. */
const toolName = z.string().min(1).max(128)
const callId = z.string().min(1).max(256)

const part = z.discriminatedUnion("type", [
    z.object({ type: z.literal("text"), text: z.string() }).strict(),
    z.object({ type: z.literal("tool_call"), id: callId, name: toolName, input: object }).strict(),
    z.object({ type: z.literal("tool_result"), id: callId, name: toolName, output: object, is_error: z.boolean().optional() }).strict(),
    z.object({ type: z.literal("opaque"), provider: z.enum(AI_ADAPTERS), value: z.unknown() }).strict(),
])

const message = z.object({ role: z.enum(["user", "assistant"]), parts: z.array(part) }).strict()

/** inputSchema is checked only for its outer shape (type: object, properties). The provider checks the inside. */
const tool = z.object({
    name: toolName,
    description: z.string(),
    inputSchema: z.object({ type: z.literal("object"), properties: object }).loose(),
}).strict()

const relayRequest = z.object({
    system: z.string(),
    messages: z.array(message).min(1),
    tools: z.array(tool),
    maxTokens: z.number().int().positive().optional(),
}).strict()

/** Checks the shape of the body, not its meaning. opaque parts are checked separately by IsRelayOpaque. */
export const ParseAiRelayRequest = (v: unknown): { ok: true, request: AiRelayRequest } | { ok: false, issues: AiRelayIssue[] } => {
    const res = relayRequest.safeParse(v)
    return res.success
        // The types inside inputSchema (AiSchemaValue) are not written in zod (see above), so only that part is reinterpreted.
        ? { ok: true, request: res.data as unknown as AiRelayRequest }
        : { ok: false, issues: issuesOf(res.error) }
}

const issuesOf = (error: z.ZodError): AiRelayIssue[] => error.issues.map(i => ({
    path: i.path.filter((p): p is string | number => typeof p !== "symbol"),
    code: i.code,
    message: i.message,
}))

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const keysWithin = (v: unknown, keys: string[]): v is Record<string, unknown> => isRecord(v) && Object.keys(v).every(k => keys.includes(k))

/**
 * Whether a value is acceptable as an opaque part (reasoning data) to pass to the provider as is through the relay. Only the shapes that adapters
 * make from replies pass: Anthropic thinking and redacted_thinking, Responses reasoning, Gemini thoughtSignature and thought parts.
 *
 * SECURITY (relay input): adapters send opaque parts without looking inside, so if the browser could put any shape here, it could send other kinds
 * of input with the organization key (Responses item_reference, which points to items stored in the organization's account, Anthropic file documents,
 * Gemini fileData, and so on). The relay narrows the shape here, only for the destination provider (adapters drop opaque parts of other providers,
 * so those are not checked). Not checked for the personal key. When changing: keep the allowed keys of each shape explicit.
 */
export const IsRelayOpaque = (adapter: AiAdapterName, value: unknown): boolean => {
    if (!isRecord(value)) { return false }
    if (adapter === "anthropic") {
        return (value.type === "thinking" && keysWithin(value, ["type", "thinking", "signature"]))
            || (value.type === "redacted_thinking" && keysWithin(value, ["type", "data"]))
    }
    if (adapter === "openai") {
        // A reasoning item without encrypted_content can point to an item in the organization's account by id alone (store: true), so it is rejected.
        // The adapter sends store: false and include reasoning.encrypted_content, so replies always carry it.
        return value.type === "reasoning" && keysWithin(value, ["type", "id", "summary", "content", "encrypted_content", "status"])
            && typeof value.encrypted_content === "string" && value.encrypted_content !== ""
    }
    if (adapter === "gemini") {
        return (keysWithin(value, ["thoughtSignature"]) && typeof value.thoughtSignature === "string")
            || (keysWithin(value, ["part"]) && keysWithin(value.part, ["text", "thought", "thoughtSignature"]) && value.part.thought === true)
    }
    // The openai_compat (Chat Completions) adapter makes no opaque parts.
    return false
}

/** Positions ([message index, part index]) of opaque parts of the destination provider that IsRelayOpaque rejects. */
export const InvalidRelayOpaque = (adapter: AiAdapterName, messages: AiMessage[]): [number, number][] =>
    messages.flatMap((m, i) => m.parts.flatMap((p, j): [number, number][] =>
        p.type === "opaque" && p.provider === adapter && !IsRelayOpaque(adapter, p.value) ? [[i, j]] : []))

// ------------------------------------------------------------------ Drafts (ai_drafts)

/** Draft kinds. A kind the screen cannot open is shown as "cannot open" on the screen. */
export const AI_DRAFT_KINDS = ["import", "sql", "style", "rows", "share"] as const
export type AiDraftKind = (typeof AI_DRAFT_KINDS)[number]

/** Default number of days a draft is kept (ai.draft.ttl_days) */
export const AI_DRAFT_DEFAULT_TTL_DAYS = 7
/** Default maximum body size of PUT /ai/drafts/:uid in bytes (ai.draft.max_body_bytes). 1 MB, the same as the limit of an import Plan. */
export const AI_DRAFT_DEFAULT_MAX_BODY_BYTES = 1024 * 1024

/**
 * Body of PUT /ai/drafts/:uid. The uid is made by the tool side (the client owns ID generation). The screen that opens each kind validates body
 * (a draft is only an initial value for the screen and carries no privileges; execution is checked by the usual API).
 * body_version is the version of the shape the tool made (older than the screen's version means "outdated shape").
 */
export interface AiDraftPutRequest {
    kind: AiDraftKind
    body: Record<string, unknown>
    body_version: number
}

/** Body of POST /ai/drafts/:uid/executed. result is what the screen needs to build a link to the result (such as an import id); its shape depends on kind. */
export interface AiDraftExecutedRequest {
    result: Record<string, unknown> | null
}

/** GET /ai/drafts/:uid (owner only, within the expiry; otherwise 404) */
export interface AiDraft {
    uid: string
    kind: AiDraftKind
    body: Record<string, unknown>
    body_version: number
    /** Active role when the draft was stored (use_role for an API key). null for users without a role. */
    pg_role: string | null
    created_at: string
    /** created_at plus the current ai.draft.ttl_days (not stored in the row, so it changes with the setting) */
    expires_at: string
    /** Set after execution on the screen (POST .../executed). Opening again shows "executed" and a link to the result. */
    executed_at: string | null
    result: Record<string, unknown> | null
}

/** Response of PUT and POST .../executed (body and result are not returned) */
export type AiDraftSummary = Omit<AiDraft, "body" | "result">

/** A row of GET /ai/drafts: a live draft of the user that has not been run yet. body is not returned. */
export interface AiDraftListItem extends AiDraftSummary {
    /** What a style draft is for (map_uid: a style used only in that map). null for the other kinds. */
    target: { layer_uid: string, map_uid: string | null } | null
}

/**
 * Version of the body shape per kind (the body_version a tool stores, and the version the screen can open).
 * 0 means the shape is not decided yet (no tool stores it and no screen opens it). A version newer than the screen is not opened;
 * an older one is opened with an "outdated shape" notice.
 */
export const AI_DRAFT_BODY_VERSIONS = { import: 1, sql: 1, style: 1, rows: 0, share: 1 } as const satisfies Record<AiDraftKind, number>

/** Body of an import draft (version 1). plan is an ImportPlan (the opening screen checks it with ParseImportPlan). With schedule, it is registered as a scheduled import. */
export interface AiDraftImportBody {
    plan: Record<string, unknown>
    schedule?: { pattern: string, timezone: string }
}

/** Body of a sql draft (version 1). search_path is the same as in POST /queries/run (the connection default when omitted). */
export interface AiDraftSqlBody {
    sql: string
    search_path?: string[]
}

/** Result after executing a sql draft (the screen sends it to POST .../executed). The part of QueryWriteInfo the AI and the screen need. */
export interface AiDraftSqlResult {
    command: string | null
    row_count: number | null
    /** The SQL of the draft was edited before running (the banner shows "edited and run") */
    edited?: true
}

/**
 * Body of a style draft (version 1). Replaces the whole style of a layer.
 * style is a LayerStyle (PUT /ai/drafts in the API validates it with ParseLayerStyle and normalizes it to the kazamap format).
 * base_updated_at is the layer version when the draft was stored (the screen shows "the layer changed after the draft" if it differs on opening).
 */
export interface AiDraftStyleBody {
    layer_uid: string
    /**
     * uid of the map when this is a map-specific style (an override of how a layer looks on a map).
     * The screen opens that map in the map section and puts the proposal in the layer's drawer (the map stays unsaved). base_updated_at is then the map's version.
     */
    map_uid?: string
    base_updated_at: string
    style: Record<string, unknown>
}

/** Result after saving a style draft: the saved layer's version (for a map-specific style, the saved map's version and map_uid). edited: saved after editing the proposal. */
export interface AiDraftStyleResult {
    layer_uid: string
    map_uid?: string
    updated_at: string
    edited?: true
}

/** A person in a share draft (draft_share resolved them to uid, name and email with GET /shares/users) */
export interface AiDraftShareUser {
    user_uid: string
    name: string
    email: string | null
    access: "view" | "edit"
    /** Layer shares only (hide the SQL) */
    hide_sql?: boolean
}

/**
 * Body of a share draft (version 1). A proposed change to the current sharing (omitted fields stay as they are).
 * The screen opens the share dialog with the proposal applied to the current sharing (unsaved). Saving (and public link operations) is done by the user.
 * all: share with everyone (none removes it). add_users: add people or change their access. remove_users: uids of people to remove.
 * public_link: proposed public link operation (the user presses it in the dialog).
 */
export interface AiDraftShareBody {
    target: "map" | "layer"
    uid: string
    all?: "none" | "view" | "edit"
    /** Hide the SQL in the share with everyone (layers only) */
    all_hide_sql?: boolean
    add_users?: AiDraftShareUser[]
    remove_users?: string[]
    public_link?: "enable" | "regenerate" | "disable"
}

/** Result after saving a share draft (edited: saved after editing the proposal; public_link: the public link operation done on the screen) */
export interface AiDraftShareResult {
    target: "map" | "layer"
    uid: string
    shared?: true
    public_link?: "enable" | "regenerate" | "disable"
    edited?: true
}

/** Result after executing an import draft (import id and schedule id, used for links to the result) */
export interface AiDraftImportResult {
    import_id?: string
    schedule_id?: string
}

/** Whether a key or string value contains NUL (PG jsonb rejects \u0000 and the request would fail with 500). Not recursive, so deep nesting cannot overflow the stack. */
const hasNul = (v: unknown): boolean => {
    const stack: unknown[] = [v]
    while (stack.length) {
        const cur = stack.pop()
        if (typeof cur === "string") {
            if (cur.includes("\u0000")) { return true }
        } else if (cur && typeof cur === "object") {
            for (const [k, x] of Object.entries(cur)) {
                if (k.includes("\u0000")) { return true }
                stack.push(x)
            }
        }
    }
    return false
}
/** Object to store in a jsonb column */
const jsonbObject = object.refine(v => !hasNul(v), { message: "NUL (\\u0000) is not allowed" })

const draftPut = z.object({
    kind: z.enum(AI_DRAFT_KINDS),
    body: jsonbObject,
    body_version: z.number().int().min(1).max(1_000_000),
}).strict()
const draftExecuted = z.object({ result: jsonbObject.nullable() }).strict()

/** Checks the body of PUT /ai/drafts/:uid (shape only; the meaning of body is checked by the screen that opens it) */
export const ParseAiDraftPut = (v: unknown): { ok: true, request: AiDraftPutRequest } | { ok: false, issues: AiRelayIssue[] } => {
    const res = draftPut.safeParse(v)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: issuesOf(res.error) }
}

/** Checks the body of POST /ai/drafts/:uid/executed (shape only) */
export const ParseAiDraftExecuted = (v: unknown): { ok: true, request: AiDraftExecutedRequest } | { ok: false, issues: AiRelayIssue[] } => {
    const res = draftExecuted.safeParse(v)
    return res.success ? { ok: true, request: res.data } : { ok: false, issues: issuesOf(res.error) }
}
