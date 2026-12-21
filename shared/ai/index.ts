// Entry point of the AI provider adapters. The in-app chat (browser) and the organization key relay (API) import from here.

import { AdapterChat, AdapterListModels, type AiAdapterConfig, type AiModelInfo, type AiProviderAdapter } from "./chat"
import { AnthropicAdapter } from "./anthropic"
import { GeminiAdapter } from "./gemini"
import { OpenAiAdapter } from "./openai"
import { OpenAiCompatAdapter } from "./openai_compat"
import type { AiAdapterName, AiChat, AiChatTool, AiPart } from "./types"
import type { AiTool, AiToolOutcome } from "./tools/types"

export * from "./types"
export { AI_DEFAULT_MAX_TOKENS, RedactKey, type AiAdapterConfig, type AiHttpRequest, type AiModelInfo, type AiProviderAdapter } from "./chat"

const ADAPTERS: Record<AiAdapterName, AiProviderAdapter> = {
    anthropic: AnthropicAdapter,
    openai: OpenAiAdapter,
    gemini: GeminiAdapter,
    openai_compat: OpenAiCompatAdapter,
}

/** AiChat that sends directly to the provider (with the user's personal key in the browser, or as the destination of the API's relay) */
export const ProviderChat = (config: AiAdapterConfig): AiChat => AdapterChat(ADAPTERS[config.adapter], config)

/** The provider's model list (read only; null if there is no list endpoint). Used by the connection test */
export const ProviderListModels = (config: AiAdapterConfig, signal?: AbortSignal): Promise<AiModelInfo[] | null> =>
    AdapterListModels(ADAPTERS[config.adapter], config, signal)

/** Tool definitions -> the form passed to the AI (confirm, sends and run are not passed) */
export const AiChatToolsOf = (tools: AiTool[]): AiChatTool[] =>
    tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))

/** Result of running a tool (RunAiTool) -> tool_result for the next user message */
export const ToolResultPart = (call: { id: string, name: string }, outcome: AiToolOutcome): AiPart => ({
    type: "tool_result",
    id: call.id,
    name: call.name,
    output: outcome as unknown as Record<string, unknown>,
    ...(outcome.ok ? {} : { is_error: true }),
})
