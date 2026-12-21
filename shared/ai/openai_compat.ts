// Adapter for OpenAI-compatible Chat Completions (POST {base_url}/chat/completions; ollama etc.).
// Used only by the organization key relay (API); never called directly from the browser (buildRequest rejects it).
// base_url goes up to /v1 like ai.base_url (e.g. "http://localhost:11434/v1"). The key is optional (ollama ignores it).

import { AI_DEFAULT_MAX_TOKENS, LocalCallId, ParseOpenAiModelList, ParseToolArguments, ToolErrorOutput, TrimBase, type AiAdapterConfig, type AiProviderAdapter } from "./chat"
import { AiChatError, type AiChatStop, type AiMessage, type AiPart } from "./types"

type ChatMessage = { role: string, [k: string]: unknown }

/** Destination (direct browser calls rejected; base_url required). For both sending and listing */
const baseOf = (config: AiAdapterConfig): string => {
    if (config.browser) { throw new AiChatError("ai_failed", 0, "an OpenAI-compatible endpoint is used only through the kazamap relay") }
    if (!config.baseUrl) { throw new AiChatError("ai_failed", 0, "base_url is required for an OpenAI-compatible endpoint") }
    return TrimBase(config.baseUrl)
}

const authHeaders = (config: AiAdapterConfig): Record<string, string> =>
    config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}

/** Neutral message -> messages. Tool results (role: tool) come first, then the text (tool messages must follow the call) */
const toMessages = (m: AiMessage): ChatMessage[] => {
    if (m.role === "user") {
        const results = m.parts.flatMap(p => p.type === "tool_result"
            ? [{ role: "tool", tool_call_id: p.id, content: JSON.stringify(ToolErrorOutput(p.output, p.is_error)) }]
            : [])
        const text = m.parts.flatMap(p => p.type === "text" ? [p.text] : []).join("\n\n")
        return [...results, ...(text ? [{ role: "user", content: text }] : [])]
    }
    const text = m.parts.flatMap(p => p.type === "text" ? [p.text] : []).join("")
    const calls = m.parts.flatMap(p => p.type === "tool_call"
        ? [{ id: p.id, type: "function", function: { name: p.name, arguments: JSON.stringify(p.input) } }]
        : [])
    return [{ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) }]
}

const STOPS: Record<string, AiChatStop> = { stop: "end", length: "max_tokens", content_filter: "refused" }

export const OpenAiCompatAdapter: AiProviderAdapter = {
    buildRequest: (config, req) => {
        return {
            url: `${baseOf(config)}/chat/completions`,
            headers: {
                "content-type": "application/json",
                ...authHeaders(config),
            },
            body: {
                model: req.model,
                messages: [...(req.system ? [{ role: "system", content: req.system }] : []), ...req.messages.flatMap(toMessages)],
                ...(req.tools.length
                    ? { tools: req.tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })) }
                    : {}),
                // max_tokens, because some ollama versions ignore max_completion_tokens
                max_tokens: req.maxTokens ?? AI_DEFAULT_MAX_TOKENS,
                stream: false,
            },
        }
    },
    parseResponse: (raw, req) => {
        const body = raw as {
            choices?: { message?: { content?: unknown, refusal?: unknown, tool_calls?: unknown }, finish_reason?: string }[],
            model?: string, usage?: { prompt_tokens?: number, completion_tokens?: number },
        } | null
        const choice = body?.choices?.[0]
        if (!choice?.message) { throw new AiChatError("ai_invalid_output", 0, "the response has no choices") }
        const msg = choice.message
        const parts: AiPart[] = []
        if (typeof msg.content === "string" && msg.content) { parts.push({ type: "text", text: msg.content }) }
        if (typeof msg.refusal === "string" && msg.refusal) { parts.push({ type: "text", text: msg.refusal }) }
        const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls as { id?: unknown, function?: { name?: unknown, arguments?: unknown } }[] : []
        calls.forEach((c, i) => {
            // Some ollama versions omit id or return arguments as an object
            parts.push({ type: "tool_call", id: typeof c.id === "string" && c.id ? c.id : LocalCallId("call_", req, i), name: String(c.function?.name ?? ""), input: ParseToolArguments(c.function?.arguments) })
        })
        const stop: AiChatStop = calls.length ? "tool_calls"
            : typeof msg.refusal === "string" && msg.refusal ? "refused"
            : STOPS[choice.finish_reason ?? ""] ?? "other"
        return {
            message: { role: "assistant", parts },
            stop,
            model: body?.model ?? req.model,
            ...(body?.usage ? { usage: { input: body.usage.prompt_tokens ?? 0, output: body.usage.completion_tokens ?? 0 } } : {}),
        }
    },
    // ollama's OpenAI-compatible GET /v1/models (the native /api/tags is not used because base_url goes up to /v1)
    buildListRequest: config => ({ url: `${baseOf(config)}/models`, headers: authHeaders(config) }),
    parseModelList: ParseOpenAiModelList,
}
