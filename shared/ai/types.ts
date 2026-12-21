// Provider-neutral shapes for the AI adapters.
//
// Conversation contents (messages, tool calls, results) are kept in kazamap's shape; only the adapters (anthropic.ts etc.) convert
// to each vendor's shape. The browser (directly to the provider with the user's personal key) and the API (organization key relay)
// share this code, so it must not depend on Node APIs or SDKs (fetch only).

import type { AiSchemaObject } from "./tools/types"

/** Adapter kinds. openai is the Responses API; openai_compat is Chat Completions (ollama etc.; used only by the relay) */
export const AI_ADAPTERS = ["anthropic", "openai", "gemini", "openai_compat"] as const
export type AiAdapterName = (typeof AI_ADAPTERS)[number]

type AnyObject = Record<string, unknown>

export type AiPart =
    | { type: "text", text: string }
    /** input is always an object (the adapter JSON.parses OpenAI's string) */
    | { type: "tool_call", id: string, name: string, input: AnyObject }
    /** Holds name and an object for Gemini. is_error goes to Anthropic as is; for OpenAI and Gemini, output becomes { error: output } unless it has an error field */
    | { type: "tool_result", id: string, name: string, output: AnyObject, is_error?: boolean }
    /**
     * Data passed back unread on the next turn, such as reasoning data (Anthropic's thinking, Responses' reasoning, Gemini's
     * thoughtSignature). Only that provider's adapter reads or writes it; it is dropped when sending to another vendor.
     */
    | { type: "opaque", provider: AiAdapterName, value: unknown }

/** system is held separately in AiChatRequest. Tool results go in user messages (results of parallel calls are combined into one) */
export interface AiMessage {
    role: "user" | "assistant"
    parts: AiPart[]
}

/** Tool passed to the AI (name, description, inputSchema of AiTool; built by AiChatToolsOf) */
export interface AiChatTool {
    name: string
    description: string
    inputSchema: AiSchemaObject
}

export interface AiChatRequest {
    system: string
    /** The whole conversation is always sent (it lives only in the tab's memory; Responses' previous_response_id is not used) */
    messages: AiMessage[]
    tools: AiChatTool[]
    model: string
    /** Default 4096 */
    maxTokens?: number
}

/** Why the model stopped. Always tool_calls when there is a tool_call (Gemini may return STOP even for tool calls, so it is corrected) */
export type AiChatStop = "tool_calls" | "end" | "max_tokens" | "refused" | "other"

export interface AiChatResult {
    message: AiMessage & { role: "assistant" }
    stop: AiChatStop
    /** Model that actually answered (the requested model if the response does not say) */
    model: string
    usage?: { input: number, output: number }
}

/** One round trip (send messages and tool definitions, receive the reply and tool calls). Destinations (direct, relay, a future in-browser model) replace this */
export type AiChat = (req: AiChatRequest, signal?: AbortSignal) => Promise<AiChatResult>

/**
 * Failure reasons, split the same way as the import AI assist (aiFailed in the API's provider.ts):
 * authentication failure, rate limit, timeout, aborted (the caller's signal), unreadable response, other.
 * ai_context_too_long: the conversation sent is longer than the model's context (the in-app chat summarizes older turns and resends).
 * A refusal is not a failure but stop: refused in AiChatResult (it arrives as a reply).
 */
export const AI_CHAT_ERRORS = ["ai_auth_failed", "ai_rate_limited", "ai_timeout", "ai_aborted", "ai_invalid_output", "ai_context_too_long", "ai_failed"] as const
export type AiChatErrorReason = (typeof AI_CHAT_ERRORS)[number]

/** Adapter failure. SECURITY (secrets): message never contains the key value (redact before building it). status is the provider's HTTP status (0 if unreachable) */
// Fields are not parameter properties (the web UI's erasableSyntaxOnly rejects them)
export class AiChatError extends Error {
    readonly reason: AiChatErrorReason
    readonly status: number
    constructor(reason: AiChatErrorReason, status: number, message: string) {
        super(message)
        this.name = "AiChatError"
        this.reason = reason
        this.status = status
    }
}
