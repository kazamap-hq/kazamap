import Anthropic from "@anthropic-ai/sdk"
import OpenAI from "openai"
import _ from "ansuko"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AI_PROVIDERS, IsImportAssistProvider, type AiProvider, type ImportAiInfo } from "kazamap-shared/types/import_assist"
import type { AiAdapterConfig } from "kazamap-shared/ai"
import { ACCESS_ROLES, type SqlAccess } from "kazamap-shared/types/queries"
import { AI_EFFORTS, type AiConfig, type AiEffort, type AppConfig } from "kazamap-shared/types/setup"
import type { UserRole } from "kazamap-shared/types/auth"
import { IngestError } from "@src/manager/ingest/error"
import { ExpandEnv, MissingEnvOf } from "@src/manager/util"
import { AI_DEFAULT_ANTHROPIC_MODEL, AI_DEFAULT_OLLAMA_BASE_URL, AI_KEY_REQUIRED_PROVIDERS } from "kazamap-shared/setup/ai_models"

// AI provider abstraction: Anthropic, OpenAI and ollama.
// The import AI assist only asks for one structured (JSON Schema) output per call (GenerateStructured, sent with the SDKs). There is no
// conversation or tool use here. The in-screen chat relay (POST /ai/messages, service/ai.ts) takes the same settings through
// RelayAdapterConfig and passes them to the shared/ai adapters, without the SDKs. gemini is relay-only: CanUseImportAssist excludes it.
//
// SECURITY (AI key handling): one organization-wide key, configured in app.yaml.
// - The key is ai.api_key in app.yaml (usually `${KZ_ENV_ANTHROPIC_API_KEY}`, pointing at an environment variable). It is never stored in
//   the DB, Redis or the browser.
// - The key is only handed to the SDK client in this file. It must not appear in AiInfo (GET /imports/targets), error responses or logs.
//   SDK error messages do not contain the key, but the message returned in responses is still redacted as a precaution.
// - Requests go only to the provider / base_url the administrator wrote in app.yaml; users cannot choose the destination. The safe_fetch.ts
//   check is deliberately not applied, because ollama may run on the internal network. base_url is admin configuration, so it is not an SSRF entry point.
// - Who can use it is ai.access (same shape as sql_access; default user).

const DEFAULT_TIMEOUT_SEC = 120
/**
 * Models that get the server-side fallback (fallbacks: "default") when a request is refused. Other models must not get it
 * (they would return 400). The list may change, so membership is checked with includes.
 */
const ANTHROPIC_FALLBACK_MODELS = ["claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"]
const ANTHROPIC_FALLBACK_BETA = "server-side-fallback-2026-07-01"

export interface ResolvedAiConfig {
    provider: AiProvider
    model: string
    apiKey: string | null
    baseUrl: string | null
    access: SqlAccess
    timeoutMs: number
    effort: AiEffort
}

const isPositiveNumber = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0

const isHttpUrl = (value: string) => {
    try {
        return ["http:", "https:"].includes(new URL(value).protocol)
    } catch {
        return false
    }
}

/** ${NAME} references in the values that are expanded (api_key, base_url) that name environment variables missing from the api (AI_ENV_NOT_SET). */
export const MissingAiEnv = (config: AiConfig): string[] =>
    MissingEnvOf([config.api_key, config.base_url])

/**
 * Turns the organization-key part of ai (app.yaml) into a usable config, or returns a reason code if it cannot be used.
 * Shared by GetAiConfig and the settings screen's CheckAiConfig, so both judge the same way.
 * - NOT_DEFINED: no provider (the organization key is not used; not an error on the settings screen)
 * - invalid_parameter: unknown provider, effort or access, timeout_sec not a positive number, base_url not an http(s) URL, or model not a string
 * - AI_ENV_NOT_SET: a ${NAME} in a value is not an environment variable of the api (MissingAiEnv)
 * - AI_KEY_REQUIRED: the provider needs a key and it is empty. AI_MODEL_REQUIRED: the provider needs a model and it is empty
 * Unknown values never fall back to a default: a typo in access must not open the feature to user. Failures close it (not used).
 */
export const ResolveAiConfig = (config: AiConfig | undefined | null): ResolvedAiConfig | string => {
    if (!_.isPlainObject(config) || !config!.provider) { return "NOT_DEFINED" }
    const provider = config!.provider
    if (!AI_PROVIDERS.includes(provider)) { return "invalid_parameter" }
    if (!_.isNil(config!.model) && typeof config!.model !== "string") { return "invalid_parameter" }
    if (!_.isNil(config!.effort) && !AI_EFFORTS.includes(config!.effort)) { return "invalid_parameter" }
    if (!_.isNil(config!.access) && !(typeof config!.access === "string" && Object.hasOwn(ACCESS_ROLES, config!.access))) { return "invalid_parameter" }
    if (!_.isNil(config!.timeout_sec) && !isPositiveNumber(config!.timeout_sec)) { return "invalid_parameter" }
    if (MissingAiEnv(config!).length) { return "AI_ENV_NOT_SET" }
    const apiKey = config!.api_key ? ExpandEnv(String(config!.api_key)).trim() || null : null
    if (AI_KEY_REQUIRED_PROVIDERS.includes(provider) && !apiKey) { return "AI_KEY_REQUIRED" }
    const model = (config!.model ?? "").trim() || (provider === "anthropic" ? AI_DEFAULT_ANTHROPIC_MODEL : "")
    if (!model) { return "AI_MODEL_REQUIRED" }
    const baseUrl = config!.base_url ? ExpandEnv(String(config!.base_url)).trim() || null : null
    if (baseUrl && !isHttpUrl(baseUrl)) { return "invalid_parameter" }
    return {
        provider,
        model,
        apiKey,
        baseUrl: baseUrl ?? (provider === "ollama" ? AI_DEFAULT_OLLAMA_BASE_URL : null),
        access: config!.access ?? "user",
        timeoutMs: (config!.timeout_sec ?? DEFAULT_TIMEOUT_SEC) * 1000,
        effort: config!.effort ?? "medium",
    }
}

/** Reads ai from app.yaml. Returns null for an unusable config (the reason is logged unless there is simply no provider). */
export const GetAiConfig = (): ResolvedAiConfig | null => {
    const resolved = ResolveAiConfig((GetConfig<AppConfig>("app") || {}).ai)
    if (typeof resolved !== "string") { return resolved }
    if (resolved !== "NOT_DEFINED") {
        console.warn("[AI]", `ai in app.yaml is not usable (${resolved}); the organization key is not used`)
    }
    return null
}

/** Whether the role may use the organization-key AI (import AI assist and the chat relay), per ai.access. */
export const CanUseAi = (config: ResolvedAiConfig | null, role: UserRole | undefined): config is ResolvedAiConfig =>
    !!config && ACCESS_ROLES[config.access].includes(role ?? "guest")

/** Whether the import AI assist is usable: CanUseAi plus a provider with structured output support (gemini is not). */
export const CanUseImportAssist = (config: ResolvedAiConfig | null, role: UserRole | undefined): config is ResolvedAiConfig =>
    CanUseAi(config, role) && IsImportAssistProvider(config.provider)

/**
 * Automatic English translation (ai.auto_translate). On when omitted. A non-boolean value (hand-written app.yaml) is treated as off
 * so nothing is sent (the save endpoint rejects it; see CheckAiConfig).
 */
const autoTranslateOf = (): ImportAiInfo["auto_translate"] => {
    const auto: unknown = (GetConfig<AppConfig>("app") || {}).ai?.auto_translate
    const flag = (v: unknown) => _.isNil(v) || v === true
    if (_.isNil(auto)) { return { table_names: true, column_names: true } }
    if (!_.isPlainObject(auto)) { return { table_names: false, column_names: false } }
    const a = auto as Record<string, unknown>
    return { table_names: flag(a.table_names), column_names: flag(a.column_names) }
}

/** Information for the import screen (never includes the key). */
export const AiInfo = (role: UserRole | undefined): ImportAiInfo => {
    const config = GetAiConfig()
    // Same check as CanUseImportAssist, written out so the provider type narrows.
    return CanUseAi(config, role) && IsImportAssistProvider(config.provider)
        ? { enabled: true, provider: config.provider, model: config.model, auto_translate: autoTranslateOf() }
        : { enabled: false, provider: null, model: null, auto_translate: { table_names: false, column_names: false } }
}

/**
 * Whether the role may use its own key (ai.user_key.access; user when omitted; read even without ai.provider). An unknown value
 * (hand-written app.yaml) falls to none, the closed side (the save endpoint rejects it).
 */
export const CanUseAiUserKey = (role: UserRole | undefined): boolean => {
    const access: unknown = (GetConfig<AppConfig>("app") || {}).ai?.user_key?.access
    const resolved = _.isNil(access) ? "user" : typeof access === "string" && Object.hasOwn(ACCESS_ROLES, access) ? access as SqlAccess : "none"
    return ACCESS_ROLES[resolved].includes(role ?? "guest")
}

/**
 * Organization-key settings -> shared/ai adapter settings (for the relay; no browser headers). ollama uses the OpenAI-compatible
 * Chat Completions API. effort is the same value as for the import AI assist (only Anthropic uses it).
 */
export const RelayAdapterConfig = (config: ResolvedAiConfig): AiAdapterConfig => ({
    adapter: config.provider === "ollama" ? "openai_compat" : config.provider,
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    effort: config.effort,
})

// ------------------------------------------------------------------ structured output

export interface StructuredRequest {
    /** Name of the output shape (OpenAI json_schema.name; alphanumerics and _). */
    name: string
    system: string
    user: string
    /** JSON Schema of the output (every property required, additionalProperties: false). */
    schema: Record<string, unknown>
    maxTokens: number
    signal?: AbortSignal
}

export interface StructuredResult {
    /** The output parsed as JSON (shape validation is up to the caller). */
    value: unknown
    provider: AiProvider
    model: string
    usage: { input_tokens: number | null, output_tokens: number | null }
}

/** One request. Golden tests replace it with SetAiTransport so nothing leaves the machine. */
export type AiTransport = (config: ResolvedAiConfig, req: StructuredRequest) => Promise<StructuredResult>

const redact = (message: string, config: ResolvedAiConfig) =>
    config.apiKey ? message.split(config.apiKey).join("***") : message

const parseJson = (text: string): unknown => {
    try {
        return JSON.parse(text)
    } catch {
        throw new IngestError("ai_invalid_output", "the response is not JSON")
    }
}

const anthropicTransport: AiTransport = async (config, req) => {
    const client = new Anthropic({ apiKey: config.apiKey!, ...(config.baseUrl ? { baseURL: config.baseUrl } : {}), timeout: config.timeoutMs, maxRetries: 2 })
    const fallback = ANTHROPIC_FALLBACK_MODELS.includes(config.model)
    const params = {
        model: config.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [{ role: "user" as const, content: req.user }],
        output_config: { effort: config.effort, format: { type: "json_schema" as const, schema: req.schema } },
    }
    const res = fallback
        ? await client.beta.messages.create({ ...params, betas: [ANTHROPIC_FALLBACK_BETA], fallbacks: "default" }, { signal: req.signal })
        : await client.messages.create(params, { signal: req.signal })
    if (res.stop_reason === "refusal") {
        throw new IngestError("ai_refused", res.stop_details?.explanation ?? undefined)
    }
    if (res.stop_reason === "max_tokens") {
        throw new IngestError("ai_invalid_output", "the response was cut off (max_tokens)")
    }
    const text = res.content.map(b => b.type === "text" ? b.text : "").join("")
    return {
        value: parseJson(text),
        provider: config.provider,
        model: res.model,
        usage: { input_tokens: res.usage.input_tokens ?? null, output_tokens: res.usage.output_tokens ?? null },
    }
}

/** OpenAI and OpenAI-compatible APIs (ollama's /v1). */
const openaiTransport: AiTransport = async (config, req) => {
    const client = new OpenAI({
        // ollama ignores the key, but the SDK rejects an empty one, so a placeholder is used.
        apiKey: config.apiKey ?? "ollama",
        ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
        timeout: config.timeoutMs,
        maxRetries: 2,
    })
    const res = await client.chat.completions.create({
        model: config.model,
        max_completion_tokens: req.maxTokens,
        messages: [{ role: "system", content: req.system }, { role: "user", content: req.user }],
        response_format: { type: "json_schema", json_schema: { name: req.name, schema: req.schema, strict: true } },
    }, { signal: req.signal })
    const choice = res.choices[0]
    if (!choice) { throw new IngestError("ai_invalid_output", "no choices") }
    if (choice.message.refusal) { throw new IngestError("ai_refused", choice.message.refusal) }
    if (choice.finish_reason === "content_filter") { throw new IngestError("ai_refused") }
    if (choice.finish_reason === "length") { throw new IngestError("ai_invalid_output", "the response was cut off (length)") }
    return {
        value: parseJson(choice.message.content ?? ""),
        provider: config.provider,
        model: res.model,
        usage: { input_tokens: res.usage?.prompt_tokens ?? null, output_tokens: res.usage?.completion_tokens ?? null },
    }
}

const defaultTransport: AiTransport = (config, req) =>
    config.provider === "anthropic" ? anthropicTransport(config, req) : openaiTransport(config, req)

let transport: AiTransport = defaultTransport

/** For golden tests: replaces the request function (null restores the default). */
export const SetAiTransport = (t: AiTransport | null) => { transport = t ?? defaultTransport }

/** SDK error -> failure reason (the key is redacted). */
const aiFailed = (e: unknown, config: ResolvedAiConfig): IngestError => {
    if (e instanceof IngestError) { return e }
    const status = e instanceof Anthropic.APIError || e instanceof OpenAI.APIError ? e.status : undefined
    const message = redact(e instanceof Error ? e.message : String(e), config)
    if (status === 401 || status === 403) { return new IngestError("ai_auth_failed", message) }
    if (status === 429) { return new IngestError("ai_rate_limited", message) }
    return new IngestError("ai_failed", message)
}

/** Gets one structured output. Failures are thrown as IngestError (ai_*). */
export const GenerateStructured = async (config: ResolvedAiConfig, req: StructuredRequest): Promise<StructuredResult> => {
    try {
        return await transport(config, req)
    } catch (e) {
        throw aiFailed(e, config)
    }
}
