// AiChat that sends directly to the provider (used both with the user's personal key in the browser and by the API's organization key relay).
// Adapters (anthropic.ts etc.) convert to each vendor's shape; sending, timeouts, classifying failures and redacting keys live here in one place.
//
// SECURITY (AI keys): the key is only put in request headers. The key string is redacted from failure messages (AiChatError.message).
// Request and response bodies are not kept (not logged either). The header rules for direct browser calls are in each adapter's buildRequest.
// When changing: never put the key in a URL, a log or an error message, and keep credentials: "omit" and redirect: "error" below.

import { AiChatError, type AiAdapterName, type AiChat, type AiChatErrorReason, type AiChatRequest, type AiChatResult } from "./types"

export interface AiAdapterConfig {
    adapter: AiAdapterName
    /** The user's personal key or the organization key. Optional for openai_compat (ollama) */
    apiKey?: string | null
    /**
     * Destination (each vendor's official URL if absent). Same meaning as ai.base_url in app.yaml: up to /v1 for openai and
     * openai_compat, up to just before /v1 for anthropic and gemini. Required for openai_compat (e.g. "http://localhost:11434/v1").
     */
    baseUrl?: string | null
    /** Called directly from the browser (adds Anthropic's direct-browser header; openai_compat is not accepted) */
    browser?: boolean
    /** Default 120 seconds (same as the AI assist's timeout_sec) */
    timeoutMs?: number
    /** Anthropic's output_config.effort (ai.effort of the organization key; omitted if absent) */
    effort?: string
}

export interface AiHttpRequest {
    url: string
    headers: Record<string, string>
    body: unknown
}

export interface AiProviderAdapter {
    buildRequest: (config: AiAdapterConfig, req: AiChatRequest) => AiHttpRequest
    /** Reads a 2xx response body. Throws AiChatError (ai_invalid_output) if unreadable */
    parseResponse: (body: unknown, req: AiChatRequest) => AiChatResult
    /** Decides the reason of a non-2xx response from the vendor's body (e.g. Gemini's 400 API_KEY_INVALID). undefined: decided by status */
    classifyError?: (status: number, body: unknown) => AiChatErrorReason | undefined
    /** Request for the model list (GET, no body; used by the connection test). Read only, no charge */
    buildListRequest: (config: AiAdapterConfig) => Omit<AiHttpRequest, "body">
    /** List body (2xx) -> models. null if it is not a list */
    parseModelList: (body: unknown) => AiModelInfo[] | null
}

/** One entry of the model list. lifecycle, retiresAt and efforts are Anthropic only (other vendors' lists lack them) */
export interface AiModelInfo {
    id: string
    lifecycle?: string
    retiresAt?: string | null
    /** Supported efforts (supported ones in capabilities.effort). undefined if not listed (unknown) */
    efforts?: string[]
}

const DEFAULT_TIMEOUT_MS = 120_000
export const AI_DEFAULT_MAX_TOKENS = 4096

/** SECURITY (AI keys): redacts the key from a failure message (same as redact in provider.ts) */
export const RedactKey = (message: string, apiKey?: string | null) =>
    apiKey ? message.split(apiKey).join("***") : message

/** Maximum length of a failure message (it is logged and includes text returned by the destination) */
const MAX_ERROR_MESSAGE = 500

/**
 * SECURITY (AI keys, log injection): failure message for AiChatError. Redacts the key, then joins into one line, then truncates.
 * One line so the destination cannot forge log lines with newlines. When changing: keep this order; truncating before redacting
 * could leave part of the key.
 */
const failureMessage = (message: string, apiKey?: string | null) =>
    RedactKey(message, apiKey).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, MAX_ERROR_MESSAGE)

/** Message in a vendor's error body ({ error: { message } }, ollama's { error: "..." }) */
const errorMessageOf = (body: unknown): string | null => {
    const error = (body as { error?: unknown } | null)?.error
    if (typeof error === "string") { return error }
    const message = (error as { message?: unknown } | null)?.message
    return typeof message === "string" ? message : null
}

/**
 * Whether the conversation sent was longer than the context (vendors' 400 messages, OpenAI's code): Anthropic "prompt is too long",
 * OpenAI "context_length_exceeded", Gemini "exceeds the maximum number of tokens", OpenAI-compatible "context length".
 * It matches text, so if a vendor changes the wording it becomes ai_failed (the chat just does not summarize and resend).
 */
const CONTEXT_TOO_LONG_RE = /prompt is too long|context[ _-]?length|context window|maximum context|exceeds the maximum number of tokens|too many tokens/i
const isContextTooLong = (status: number, body: unknown, message: string | null) =>
    [400, 413].includes(status)
    && ((body as { error?: { code?: unknown } } | null)?.error?.code === "context_length_exceeded" || CONTEXT_TOO_LONG_RE.test(message ?? ""))

const reasonOfStatus = (status: number): AiChatErrorReason =>
    [401, 403].includes(status) ? "ai_auth_failed" : status === 429 ? "ai_rate_limited" : "ai_failed"

/** Reads the response as JSON (null if unreadable) */
const readJson = async (res: Response): Promise<unknown> => {
    const text = await res.text()
    try {
        return text ? JSON.parse(text) : null
    } catch {
        return null
    }
}

/** Builds an AiChat from an adapter and config. No retries (the chat loop shows the failure to the user, who retries) */
export const AdapterChat = (adapter: AiProviderAdapter, config: AiAdapterConfig): AiChat => async (req, signal) => {
    const http = adapter.buildRequest(config, req)
    const timeout = AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const fail = (reason: AiChatErrorReason, status: number, message: string) =>
        new AiChatError(reason, status, failureMessage(message, config.apiKey))
    let res: Response
    let body: unknown
    try {
        res = await fetch(http.url, {
            method: "POST",
            headers: http.headers,
            body: JSON.stringify(http.body),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            // SECURITY (credentials): no credentials besides the key (browser cookies are not sent to the provider)
            credentials: "omit",
            // kazamap's URL (which can contain table names etc.) is not sent to the provider
            referrerPolicy: "no-referrer",
            // SECURITY (AI keys): redirects are not followed. Authorization is dropped on cross-origin redirects, but x-api-key and x-goog-api-key would reach the new destination
            redirect: "error",
        })
        body = await readJson(res)
    } catch (e) {
        if (signal?.aborted) { throw fail("ai_aborted", 0, "aborted") }
        if (timeout.aborted) { throw fail("ai_timeout", 0, "the provider did not answer in time") }
        // Redirects land here, and so do browser CORS failures (their details are not visible)
        throw fail("ai_failed", 0, `could not reach the provider${e instanceof Error && e.message ? ` (${e.message})` : ""}`)
    }
    if (!res.ok) {
        const message = errorMessageOf(body)
        const reason = adapter.classifyError?.(res.status, body)
            ?? (isContextTooLong(res.status, body, message) ? "ai_context_too_long" : reasonOfStatus(res.status))
        throw fail(reason, res.status, message ?? `the provider returned ${res.status}`)
    }
    try {
        return adapter.parseResponse(body, req)
    } catch (e) {
        if (e instanceof AiChatError) { throw fail(e.reason, res.status, e.message) }
        throw fail("ai_invalid_output", res.status, "the response could not be read")
    }
}

/** Statuses treated as "no list endpoint" (when base_url points to a destination without a model list) */
const LIST_UNAVAILABLE_STATUSES = [404, 405, 501]

/**
 * Reads the model list (GET; used by the connection test). Failures are classified and keys redacted the same way as AdapterChat.
 * null if there is no list endpoint (404, 405, 501) or a 2xx body is not a list (whether the key and destination work is then unknown).
 */
export const AdapterListModels = async (adapter: AiProviderAdapter, config: AiAdapterConfig, signal?: AbortSignal): Promise<AiModelInfo[] | null> => {
    const http = adapter.buildListRequest(config)
    const timeout = AbortSignal.timeout(config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const fail = (reason: AiChatErrorReason, status: number, message: string) =>
        new AiChatError(reason, status, failureMessage(message, config.apiKey))
    let res: Response
    let body: unknown
    try {
        res = await fetch(http.url, {
            method: "GET",
            headers: http.headers,
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            credentials: "omit",
            referrerPolicy: "no-referrer",
            redirect: "error",
        })
        body = await readJson(res)
    } catch (e) {
        if (signal?.aborted) { throw fail("ai_aborted", 0, "aborted") }
        if (timeout.aborted) { throw fail("ai_timeout", 0, "the provider did not answer in time") }
        throw fail("ai_failed", 0, `could not reach the provider${e instanceof Error && e.message ? ` (${e.message})` : ""}`)
    }
    if (LIST_UNAVAILABLE_STATUSES.includes(res.status)) { return null }
    if (!res.ok) {
        const reason = adapter.classifyError?.(res.status, body) ?? reasonOfStatus(res.status)
        throw fail(reason, res.status, errorMessageOf(body) ?? `the provider returned ${res.status}`)
    }
    return adapter.parseModelList(body)
}

/** OpenAI-style list ({ data: [{ id }] }; OpenAI and OpenAI-compatible, i.e. ollama) */
export const ParseOpenAiModelList = (raw: unknown): AiModelInfo[] | null => {
    const data = (raw as { data?: unknown } | null)?.data
    if (!Array.isArray(data)) { return null }
    return data.flatMap(m => typeof m?.id === "string" ? [{ id: m.id }] : [])
}

/** Reads tool call arguments (a JSON string). ai_invalid_output if not an object */
export const ParseToolArguments = (raw: unknown): Record<string, unknown> => {
    let v = raw
    if (typeof raw === "string") {
        try {
            v = raw.trim() ? JSON.parse(raw) : {}
        } catch {
            throw new AiChatError("ai_invalid_output", 0, "a tool call had arguments that are not JSON")
        }
    }
    if (v === null || v === undefined) { return {} }
    if (typeof v !== "object" || Array.isArray(v)) {
        throw new AiChatError("ai_invalid_output", 0, "a tool call had arguments that are not an object")
    }
    return v as Record<string, unknown>
}

/**
 * For vendors without an error flag on results (OpenAI, Gemini), wraps an error as { error: ... }. RunAiTool failures already have
 * error and stay as they are (not used for Anthropic, which has is_error).
 */
export const ToolErrorOutput = (output: Record<string, unknown>, isError?: boolean): Record<string, unknown> =>
    isError && !Object.hasOwn(output, "error") ? { error: output } : output

/**
 * id that the adapter assigns to calls without one. Counting from 0 per reply would repeat ids within the conversation, and
 * Anthropic and others return 400 when the destination is switched mid-conversation, so the number of request messages
 * (which grows with each reply) is included.
 */
export const LocalCallId = (prefix: string, req: AiChatRequest, i: number) => `${prefix}${req.messages.length}_${i}`

/** Drops the trailing / of a URL */
export const TrimBase = (url: string) => url.replace(/\/+$/, "")
