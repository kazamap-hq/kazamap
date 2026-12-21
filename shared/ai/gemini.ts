// Adapter for Gemini generateContent (POST /v1beta/models/{model}:generateContent).
// Headers are only x-goog-api-key and content-type (adding others makes the browser's preflight fail with 403).
// Tool definitions are passed as parameters (an OpenAPI subset) unchanged; the syntax used for tool definitions is accepted.
//
// thoughtSignature (Gemini 3+ returns 400 unless it is sent back) is stored as opaque { thoughtSignature } right before the part it
// was attached to, and reattached to the next part when sending. Thought parts (thought summaries) are passed back as opaque { part }.

import { AI_DEFAULT_MAX_TOKENS, LocalCallId, ParseToolArguments, ToolErrorOutput, TrimBase, type AiProviderAdapter } from "./chat"
import { AiChatError, type AiChatStop, type AiMessage, type AiPart } from "./types"

const DEFAULT_BASE = "https://generativelanguage.googleapis.com"
/** id the adapter assigns to calls of older models without one (not sent). Includes the number of request messages so ids do not repeat in the conversation (LocalCallId) */
const LOCAL_ID_PREFIX = "kz-gemini-"

type GPart = { [k: string]: unknown }
type Opaque = { thoughtSignature?: string, part?: GPart }

const toContent = (m: AiMessage) => {
    const parts: GPart[] = []
    let signature: string | undefined
    const push = (p: GPart) => {
        parts.push(signature ? { ...p, thoughtSignature: signature } : p)
        signature = undefined
    }
    for (const p of m.parts) {
        if (p.type === "opaque") {
            if (p.provider !== "gemini") { continue }
            const v = p.value as Opaque
            if (v.part) { parts.push(v.part) } else if (v.thoughtSignature) { signature = v.thoughtSignature }
        } else if (p.type === "text") {
            if (p.text || signature) { push({ text: p.text }) }
        } else if (p.type === "tool_call") {
            push({ functionCall: { ...(p.id.startsWith(LOCAL_ID_PREFIX) ? {} : { id: p.id }), name: p.name, args: p.input } })
        } else {
            push({ functionResponse: { ...(p.id.startsWith(LOCAL_ID_PREFIX) ? {} : { id: p.id }), name: p.name, response: ToolErrorOutput(p.output, p.is_error) } })
        }
    }
    return { role: m.role === "assistant" ? "model" : "user", parts }
}

const REFUSED = ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"]

export const GeminiAdapter: AiProviderAdapter = {
    buildRequest: (config, req) => ({
        // Like the official SDK, a leading models/ in the model name is accepted (encoding it as %2F gives 404)
        url: `${TrimBase(config.baseUrl || DEFAULT_BASE)}/v1beta/models/${encodeURIComponent(req.model.replace(/^models\//, ""))}:generateContent`,
        headers: {
            "content-type": "application/json",
            "x-goog-api-key": config.apiKey ?? "",
        },
        body: {
            ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
            contents: req.messages.map(toContent).filter(c => c.parts.length),
            ...(req.tools.length
                ? { tools: [{ functionDeclarations: req.tools.map(t => ({ name: t.name, description: t.description, parameters: t.inputSchema })) }] }
                : {}),
            generationConfig: { maxOutputTokens: req.maxTokens ?? AI_DEFAULT_MAX_TOKENS },
        },
    }),
    parseResponse: (raw, req) => {
        const body = raw as {
            candidates?: { content?: { parts?: GPart[] }, finishReason?: string }[],
            promptFeedback?: { blockReason?: string },
            modelVersion?: string,
            usageMetadata?: { promptTokenCount?: number, candidatesTokenCount?: number, thoughtsTokenCount?: number },
        } | null
        const candidate = body?.candidates?.[0]
        const usage = body?.usageMetadata
            ? { usage: { input: body.usageMetadata.promptTokenCount ?? 0, output: (body.usageMetadata.candidatesTokenCount ?? 0) + (body.usageMetadata.thoughtsTokenCount ?? 0) } }
            : {}
        const model = body?.modelVersion ?? req.model
        if (!candidate) {
            // The input itself was blocked (promptFeedback.blockReason)
            if (body?.promptFeedback?.blockReason) { return { message: { role: "assistant", parts: [] }, stop: "refused", model, ...usage } }
            throw new AiChatError("ai_invalid_output", 0, "the response has no candidates")
        }
        let localId = 0
        const parts: AiPart[] = (candidate.content?.parts ?? []).flatMap((g): AiPart[] => {
            if (g.thought === true) { return [{ type: "opaque", provider: "gemini", value: { part: g } satisfies Opaque }] }
            const sig: AiPart[] = typeof g.thoughtSignature === "string"
                ? [{ type: "opaque", provider: "gemini", value: { thoughtSignature: g.thoughtSignature } satisfies Opaque }]
                : []
            const call = g.functionCall as { id?: unknown, name?: unknown, args?: unknown } | undefined
            if (call) {
                const id = typeof call.id === "string" && call.id ? call.id : LocalCallId(LOCAL_ID_PREFIX, req, localId++)
                return [...sig, { type: "tool_call", id, name: String(call.name ?? ""), input: ParseToolArguments(call.args) }]
            }
            if (typeof g.text === "string") { return [...sig, { type: "text", text: g.text }] }
            return [...sig, { type: "opaque", provider: "gemini", value: { part: g } satisfies Opaque }]
        })
        const reason = candidate.finishReason ?? ""
        const stop: AiChatStop = parts.some(p => p.type === "tool_call") ? "tool_calls"
            : REFUSED.includes(reason) ? "refused"
            : reason === "MAX_TOKENS" ? "max_tokens"
            : reason === "STOP" ? "end"
            : "other"
        return { message: { role: "assistant", parts }, stop, model, ...usage }
    },
    // A wrong key comes back as 400 INVALID_ARGUMENT (reason API_KEY_INVALID in details)
    classifyError: (status, raw) => {
        const details = (raw as { error?: { details?: { reason?: unknown }[] } } | null)?.error?.details
        return status === 400 && Array.isArray(details) && details.some(d => d?.reason === "API_KEY_INVALID") ? "ai_auth_failed" : undefined
    },
    // pageSize defaults to 50, max 1000. 1000 gets everything in one request (nextPageToken is ignored)
    buildListRequest: config => ({
        url: `${TrimBase(config.baseUrl || DEFAULT_BASE)}/v1beta/models?pageSize=1000`,
        headers: { "x-goog-api-key": config.apiKey ?? "" },
    }),
    // name has the form models/... (the prefix is removed). Only models usable with generateContent
    parseModelList: raw => {
        const models = (raw as { models?: unknown } | null)?.models
        if (!Array.isArray(models)) { return null }
        return models.flatMap(m => typeof m?.name === "string" && Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent")
            ? [{ id: m.name.replace(/^models\//, "") }]
            : [])
    },
}
