import { AnyObject } from "kazamap-shared/types"
import _ from "ansuko"
import { ACCESS_ROLES } from "kazamap-shared/types/queries"
import type { AiConfig, ValidAiResult } from "kazamap-shared/types/setup"
import type { AiProvider } from "kazamap-shared/types/import_assist"
import { AiChatError, ProviderChat, ProviderListModels, type AiModelInfo } from "kazamap-shared/ai"
import { CheckConfigFunc, SetupFunc } from "./type"
import { MissingAiEnv, RelayAdapterConfig, ResolveAiConfig } from "@src/manager/ai/provider"
import { ParseRedirectUri } from "@src/manager/mcp_oauth/policy"
import { MCP_OAUTH_MAX_ACCESS_TOKEN_TTL_SEC, MCP_OAUTH_MAX_REFRESH_TOKEN_TTL_DAYS } from "kazamap-shared/types/mcp_oauth"

// AI settings (ai in app.yaml). The POST /setup and PUT /setup bodies have it as top-level ai; it is written to ai in app.yaml
// (FoldAiIntoApp, built like mail). Empty means no organization key is used. user_key and draft work even without a provider.

const isPositiveNumber = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0

/**
 * Check (POST /setup/check, the first step of InitialSetup, PUT /setup). Only the shape is checked (no connection is made).
 * - The organization key fields use the same check as GetAiConfig (ResolveAiConfig). Without a provider they are not checked (not used)
 * - The shape of user_key.access, draft.ttl_days, draft.max_body_bytes and auto_translate (booleans)
 * - mcp_oauth: access, lifetimes (integers from 1 up to the maximum), redirect_uris (an array of strings accepted as redirect URIs,
 *   i.e. https or loopback) and allow_loopback (boolean)
 * Plaintext keys are accepted: strict mode and simple mode with encryption on write them to app.yaml as ciphertext,
 * and for simple mode with encryption off the screen shows a warning.
 */
export const CheckAiConfig: CheckConfigFunc = async (config) => {
    if (!_.isPlainObject(config) || _.isEmpty(config)) { return true }
    const userKey = config.user_key
    if (!_.isNil(userKey) && !(_.isPlainObject(userKey) && (_.isNil(userKey.access) || (typeof userKey.access === "string" && Object.hasOwn(ACCESS_ROLES, userKey.access))))) {
        return "invalid_parameter"
    }
    const draft = config.draft
    if (!_.isNil(draft) && !(_.isPlainObject(draft) && (_.isNil(draft.ttl_days) || isPositiveNumber(draft.ttl_days))
        && (_.isNil(draft.max_body_bytes) || (Number.isInteger(draft.max_body_bytes) && draft.max_body_bytes > 0)))) {
        return "invalid_parameter"
    }
    const auto = config.auto_translate
    if (!_.isNil(auto) && !(_.isPlainObject(auto) && [auto.table_names, auto.column_names].every(v => _.isNil(v) || typeof v === "boolean"))) {
        return "invalid_parameter"
    }
    if (!mcpOauthValid(config.mcp_oauth)) { return "invalid_parameter" }
    const resolved = ResolveAiConfig(config)
    if (typeof resolved === "string" && resolved !== "NOT_DEFINED") { return resolved }
    return true
}

/** Lifetimes are integers from 1 up to max: too large overflows PG's interval and the token endpoint returns 500; fractional seconds truncate to 0. */
const ttlValid = (v: unknown, max: number) => Number.isInteger(v) && (v as number) > 0 && (v as number) <= max

/** The shape of ai.mcp_oauth (absent is fine). The reader GetMcpOauthConfig falls back to defaults on typos, so they are stopped before saving. */
const mcpOauthValid = (v: unknown): boolean => {
    if (_.isNil(v)) { return true }
    if (!_.isPlainObject(v)) { return false }
    const c = v as AnyObject
    return (_.isNil(c.access) || (typeof c.access === "string" && Object.hasOwn(ACCESS_ROLES, c.access)))
        && (_.isNil(c.access_token_ttl_sec) || ttlValid(c.access_token_ttl_sec, MCP_OAUTH_MAX_ACCESS_TOKEN_TTL_SEC))
        && (_.isNil(c.refresh_token_ttl_days) || ttlValid(c.refresh_token_ttl_days, MCP_OAUTH_MAX_REFRESH_TOKEN_TTL_DAYS))
        && (_.isNil(c.redirect_uris) || (Array.isArray(c.redirect_uris) && c.redirect_uris.every(u => ParseRedirectUri(u) !== null)))
        && (_.isNil(c.allow_loopback) || typeof c.allow_loopback === "boolean")
}

/** ai is written into app.yaml, so this does nothing. It exists only to show a progress line (the processes of InitialSetup and UpdateSetup). */
export const NoopAi: SetupFunc = async () => true

/**
 * Puts the body's ai into app's ai (one place in app.yaml). If ai is empty, app is returned as is (ai written directly in app's YAML,
 * and the ai: null the settings screen sends for "do not use", are kept). The body is not modified (returns a copy).
 */
export const FoldAiIntoApp = (app: AnyObject | undefined, ai: AnyObject | undefined): AnyObject | undefined => {
    if (_.isNil(app)) { return app }
    const copied = _.cloneDeep(app)
    return _.isPlainObject(ai) && !_.isEmpty(ai) ? { ...copied, ai: _.cloneDeep(ai) } : copied
}

// ------------------------------------------------------------------ Connection test (POST /setup/valid_ai)
//
// SECURITY (AI connection test, billing abuse, SSRF, secrets):
// - By default only the model list is read (GET, no charge). send makes one real request (charged), so the endpoint
//   (service/setup.ts) allows it only to admin and system after setup.
// - The key is only put in the request headers (the adapters in shared/ai). The response has only a code, model ids and token usage;
//   the provider's response text and reply body are never returned. Log messages are the ones the adapters redacted (RedactKey).
// - The destination (base_url) comes from the body. Before setup this is open to guests, so it is a way to send GETs to internal servers
//   (same as valid_mail's host). Destinations are not restricted (ollama is often on the internal network). Instead only strings shaped
//   like ids are taken from the list response (MODEL_ID_RE), so internal servers' contents are not returned.
// When changing: keep send limited to admin/system after setup, and never return provider response text or anything but id-shaped strings.

/** Wait for the connection test (not timeout_sec, since this is a connection test) */
const LIST_TIMEOUT_MS = 10 * 1000
/** Wait for the one test request (longer than the list: ollama on CPU takes time to load the model) */
const SEND_TIMEOUT_MS = 30 * 1000
/** The prompt and output limit (the reply is not read; OpenAI's Responses API needs 16 or more) */
const SEND_PROMPT = "Reply with OK."
const SEND_MAX_TOKENS = 32
/** Shape and count of the model ids returned (other parts of the list response and long strings are not returned) */
const MODEL_ID_RE = /^[\w.:/@+-]{1,200}$/
const MAX_MODELS = 1000

/** Normalized form for comparing with the list (Gemini drops the leading models/, ollama adds :latest to untagged names) */
const modelKey = (provider: AiProvider, id: string): string => {
    const name = provider === "gemini" ? id.replace(/^models\//, "") : id
    return provider === "ollama" && !name.includes(":") ? `${name}:latest` : name
}

/** What the list tells: whether the model exists, planned retirement, effort support (the last two only for Anthropic) */
const modelChecks = (provider: AiProvider, model: string, effort: string, models: AiModelInfo[]): Partial<ValidAiResult> => {
    const found = models.find(m => modelKey(provider, m.id) === modelKey(provider, model))
    if (!found) { return { model_found: false } }
    return {
        model_found: true,
        ...(found.lifecycle === "deprecated" ? { model_deprecated: { retires_at: found.retiresAt ?? null } } : {}),
        ...(found.efforts && !found.efforts.includes(effort) ? { effort_unsupported: true } : {}),
    }
}

const failedCode = (e: unknown, step: string): string => {
    const reason = e instanceof AiChatError ? e.reason : "ai_failed"
    // The message is already redacted by the adapter. Not put in the response
    console.warn("[AI]", `valid_ai ${step} failed`, reason, e instanceof AiChatError ? e.status : "", e instanceof Error ? e.message : String(e))
    return reason
}

/**
 * Connection test of the AI settings (the ai section, marks already restored). By default reads the model list (sends nothing).
 * With send, makes one request (only for callers the endpoint allowed). If the settings are unusable, returns ResolveAiConfig's code
 * (with missing_env for AI_ENV_NOT_SET).
 */
export const VerifyAi = async (config: AiConfig, send = false): Promise<ValidAiResult> => {
    const resolved = ResolveAiConfig(config)
    if (typeof resolved === "string") {
        return { status: resolved, ...(resolved === "AI_ENV_NOT_SET" ? { missing_env: MissingAiEnv(config) } : {}) }
    }
    if (send) {
        try {
            const result = await ProviderChat({ ...RelayAdapterConfig(resolved), timeoutMs: SEND_TIMEOUT_MS })({
                system: "",
                messages: [{ role: "user", parts: [{ type: "text", text: SEND_PROMPT }] }],
                tools: [],
                model: resolved.model,
                maxTokens: SEND_MAX_TOKENS,
            })
            // Neither the reply nor the stop reason (even max_tokens) is checked; only that the request went through
            return { status: true, ...(result.usage ? { usage: result.usage } : {}) }
        } catch (e) {
            return { status: failedCode(e, "send") }
        }
    }
    let models: AiModelInfo[] | null
    try {
        models = await ProviderListModels({ ...RelayAdapterConfig(resolved), timeoutMs: LIST_TIMEOUT_MS })
    } catch (e) {
        return { status: failedCode(e, "list") }
    }
    if (!models) { return { status: "ai_list_unavailable" } }
    const listed = models.filter(m => MODEL_ID_RE.test(m.id))
    return {
        status: true,
        models: listed.slice(0, MAX_MODELS).map(m => m.id),
        ...modelChecks(resolved.provider, resolved.model, resolved.effort, listed),
    }
}
