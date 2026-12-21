// Adapter for the OpenAI Responses API (POST /v1/responses), used with the user's personal key.
// The whole conversation is always sent (store: false; previous_response_id is not used). Reasoning items are requested with
// encrypted_content and passed back as they are. strict is not used (strict: false is set explicitly).

import { AI_DEFAULT_MAX_TOKENS, ParseOpenAiModelList, ParseToolArguments, ToolErrorOutput, TrimBase, type AiProviderAdapter } from "./chat"
import { AiChatError, type AiChatStop, type AiMessage, type AiPart } from "./types"

/** baseUrl goes up to /v1 like the OpenAI SDK's baseURL (so ai.base_url of the organization key can be passed as is) */
const DEFAULT_BASE = "https://api.openai.com/v1"

type Item = { type?: string, [k: string]: unknown }

/** Neutral message -> input items (order kept; reasoning items go back before function_call) */
const toItems = (m: AiMessage): Item[] => m.parts.flatMap((p): Item[] => {
    if (p.type === "text") {
        return p.text ? [{ role: m.role, content: p.text }] : []
    }
    if (p.type === "tool_call") {
        return [{ type: "function_call", call_id: p.id, name: p.name, arguments: JSON.stringify(p.input) }]
    }
    if (p.type === "tool_result") {
        return [{ type: "function_call_output", call_id: p.id, output: JSON.stringify(ToolErrorOutput(p.output, p.is_error)) }]
    }
    return p.provider === "openai" ? [p.value as Item] : []
})

export const OpenAiAdapter: AiProviderAdapter = {
    buildRequest: (config, req) => ({
        url: `${TrimBase(config.baseUrl || DEFAULT_BASE)}/responses`,
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${config.apiKey ?? ""}`,
        },
        body: {
            model: req.model,
            ...(req.system ? { instructions: req.system } : {}),
            input: req.messages.flatMap(toItems),
            ...(req.tools.length
                ? { tools: req.tools.map(t => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema, strict: false })) }
                : {}),
            max_output_tokens: req.maxTokens ?? AI_DEFAULT_MAX_TOKENS,
            store: false,
            include: ["reasoning.encrypted_content"],
        },
    }),
    parseResponse: (raw, req) => {
        const body = raw as {
            output?: Item[], status?: string, incomplete_details?: { reason?: string } | null, model?: string,
            usage?: { input_tokens?: number, output_tokens?: number },
        } | null
        if (!body || !Array.isArray(body.output)) { throw new AiChatError("ai_invalid_output", 0, "the response has no output") }
        let refused = false
        const parts: AiPart[] = body.output.flatMap((item): AiPart[] => {
            if (item.type === "message") {
                const content = Array.isArray(item.content) ? item.content as Item[] : []
                return content.flatMap((c): AiPart[] => {
                    if (c.type === "output_text") { return [{ type: "text", text: String(c.text ?? "") }] }
                    if (c.type === "refusal") {
                        refused = true
                        return [{ type: "text", text: String(c.refusal ?? "") }]
                    }
                    return []
                })
            }
            if (item.type === "function_call") {
                return [{ type: "tool_call", id: String(item.call_id), name: String(item.name), input: ParseToolArguments(item.arguments) }]
            }
            // reasoning etc. Passed back to the next input unread
            return [{ type: "opaque", provider: "openai", value: item }]
        })
        const incomplete = body.status === "incomplete" ? body.incomplete_details?.reason : undefined
        const stop: AiChatStop = parts.some(p => p.type === "tool_call") ? "tool_calls"
            : refused || incomplete === "content_filter" ? "refused"
            : incomplete === "max_output_tokens" ? "max_tokens"
            : body.status === "completed" ? "end"
            : "other"
        return {
            message: { role: "assistant", parts },
            stop,
            model: body.model ?? req.model,
            ...(body.usage ? { usage: { input: body.usage.input_tokens ?? 0, output: body.usage.output_tokens ?? 0 } } : {}),
        }
    },
    // No paging (everything comes in one response). Non-chat models are included and not filtered
    buildListRequest: config => ({
        url: `${TrimBase(config.baseUrl || DEFAULT_BASE)}/models`,
        headers: { authorization: `Bearer ${config.apiKey ?? ""}` },
    }),
    parseModelList: ParseOpenAiModelList,
}
