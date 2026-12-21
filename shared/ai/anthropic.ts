// Adapter for the Anthropic Messages API (POST /v1/messages).
// When called directly from the browser, anthropic-dangerous-direct-browser-access: true is sent (CORS headers are returned only then).

import { AI_DEFAULT_MAX_TOKENS, ParseToolArguments, TrimBase, type AiAdapterConfig, type AiModelInfo, type AiProviderAdapter } from "./chat"
import { AiChatError, type AiChatStop, type AiMessage, type AiPart } from "./types"

const DEFAULT_BASE = "https://api.anthropic.com"
const VERSION = "2023-06-01"

type Block = { type: string, [k: string]: unknown }

/** Authentication and version headers (for both sending and listing) */
const authHeaders = (config: AiAdapterConfig): Record<string, string> => ({
    "x-api-key": config.apiKey ?? "",
    "anthropic-version": VERSION,
    ...(config.browser ? { "anthropic-dangerous-direct-browser-access": "true" } : {}),
})

/** One list entry (data[] of GET /v1/models). effort comes from capabilities.effort, shaped { low: { supported }, ... } */
const toModelInfo = (m: { id?: unknown, lifecycle?: unknown, retires_at?: unknown, capabilities?: { effort?: unknown } }): AiModelInfo[] => {
    if (typeof m?.id !== "string") { return [] }
    const effort = m.capabilities?.effort
    return [{
        id: m.id,
        ...(typeof m.lifecycle === "string" ? { lifecycle: m.lifecycle } : {}),
        ...(typeof m.retires_at === "string" ? { retiresAt: m.retires_at } : {}),
        ...(effort && typeof effort === "object"
            ? { efforts: Object.entries(effort).flatMap(([k, v]) => (v as { supported?: unknown } | null)?.supported === true ? [k] : []) }
            : {}),
    }]
}

/** Neutral message -> content blocks. Results (tool_result) come first (Anthropic's rule). Empty text is not sent (it causes 400) */
const toBlocks = (m: AiMessage): Block[] => {
    const results: Block[] = []
    const rest: Block[] = []
    for (const p of m.parts) {
        if (p.type === "tool_result") {
            results.push({ type: "tool_result", tool_use_id: p.id, content: JSON.stringify(p.output), ...(p.is_error ? { is_error: true } : {}) })
        } else if (p.type === "text") {
            if (p.text) { rest.push({ type: "text", text: p.text }) }
        } else if (p.type === "tool_call") {
            rest.push({ type: "tool_use", id: p.id, name: p.name, input: p.input })
        } else if (p.provider === "anthropic") {
            // thinking, redacted_thinking, etc. Returned untouched (including the signature)
            rest.push(p.value as Block)
        }
    }
    return [...results, ...rest]
}

/** tool_use maps to tool_calls only when there is a call block (parseResponse below) */
const STOPS: Record<string, AiChatStop> = {
    end_turn: "end",
    stop_sequence: "end",
    max_tokens: "max_tokens",
    model_context_window_exceeded: "max_tokens",
    refusal: "refused",
}

export const AnthropicAdapter: AiProviderAdapter = {
    buildRequest: (config, req) => ({
        url: `${TrimBase(config.baseUrl || DEFAULT_BASE)}/v1/messages`,
        headers: {
            "content-type": "application/json",
            ...authHeaders(config),
        },
        body: {
            model: req.model,
            max_tokens: req.maxTokens ?? AI_DEFAULT_MAX_TOKENS,
            ...(req.system ? { system: req.system } : {}),
            messages: req.messages.map(m => ({ role: m.role, content: toBlocks(m) })).filter(m => m.content.length),
            ...(req.tools.length
                ? { tools: req.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) }
                : {}),
            ...(config.effort ? { output_config: { effort: config.effort } } : {}),
        },
    }),
    parseResponse: (raw, req) => {
        const body = raw as { content?: Block[], stop_reason?: string, model?: string, usage?: { input_tokens?: number, output_tokens?: number } } | null
        if (!body || !Array.isArray(body.content)) { throw new AiChatError("ai_invalid_output", 0, "the response has no content") }
        const parts: AiPart[] = body.content.map((b): AiPart => {
            if (b.type === "text") { return { type: "text", text: String(b.text ?? "") } }
            if (b.type === "tool_use") { return { type: "tool_call", id: String(b.id), name: String(b.name), input: ParseToolArguments(b.input) } }
            return { type: "opaque", provider: "anthropic", value: b }
        })
        const stop: AiChatStop = parts.some(p => p.type === "tool_call") ? "tool_calls" : STOPS[body.stop_reason ?? ""] ?? "other"
        return {
            message: { role: "assistant", parts },
            stop,
            model: body.model ?? req.model,
            ...(body.usage ? { usage: { input: body.usage.input_tokens ?? 0, output: body.usage.output_tokens ?? 0 } } : {}),
        }
    },
    // limit is 1-1000 (default 20). 1000 gets everything in one request (has_more paging is ignored)
    buildListRequest: config => ({
        url: `${TrimBase(config.baseUrl || DEFAULT_BASE)}/v1/models?limit=1000`,
        headers: authHeaders(config),
    }),
    parseModelList: raw => {
        const data = (raw as { data?: unknown } | null)?.data
        return Array.isArray(data) ? data.flatMap(toModelInfo) : null
    },
}
