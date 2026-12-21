// The in-app chat loop.
//
// Send to the AI -> run its tool calls with RunAiTool -> send the results, repeated until the AI stops calling tools.
// The destination (directly with the user's personal key, or the organization key relay) comes in as an AiChat. The conversation lives
// only in the tab's memory (this module holds no state; the caller holds the AiConversation).
// Kept in shared because it does not depend on the UI (golden tests pass a fake AiChat).

import { AiChatToolsOf, ToolResultPart } from "./index"
import { RunAiTool } from "./tools/index"
import { AiChatError, type AiChat, type AiChatStop, type AiMessage, type AiPart } from "./types"
import type { AiTool, AiToolContext, AiToolOutcome } from "./tools/types"

/** Maximum tool calls per user message. Beyond it the loop stops and asks "continue?" (continuing allows another round of the same size) */
export const AI_TOOL_CALLS_PER_TURN = 20

/**
 * Target size of the conversation sent (JSON characters). Beyond it, older turns are summarized.
 * Sized to fit vendors' contexts (around 200k tokens) with room for tool definitions and the reply; far below the relay's body limit (4 MB).
 */
export const AI_COMPACT_CHARS = 300_000

/** Length (characters) of tool inputs and results included in the text to summarize */
const SUMMARY_INPUT_CHARS = 500
const SUMMARY_RESULT_CHARS = 2000
const SUMMARY_MAX_TOKENS = 2048

/**
 * A conversation. messages is everything shown on screen (nothing is dropped). With summary, only messages[summary.from] onward are
 * sent to the AI, and summary.text is attached to the first of them (a user message).
 */
export interface AiConversation {
    messages: AiMessage[]
    summary: { text: string, from: number } | null
}

export const EmptyAiConversation = (): AiConversation => ({ messages: [], summary: null })

/** How the loop ended. limit: stopped at the maximum (the last reply's tool calls have not run yet). error and aborted keep the conversation as is (can be retried) */
export type AiTurnEnd =
    | { type: "end", stop: AiChatStop }
    | { type: "limit" }
    | { type: "aborted" }
    /** reason is AiChatError's reason, message its text (relay failures carry the reason name, e.g. ai_disabled). Keys are already redacted */
    | { type: "error", reason: string, status: number, message: string }

export interface RunAiTurnOptions {
    chat: AiChat
    model: string
    system: string
    tools: AiTool[]
    ctx: AiToolContext
    /** Conversation with the user's message appended (AppendUserParts). If the last message is a reply with tool calls, continues from those calls ("continue?") */
    conversation: AiConversation
    signal?: AbortSignal
    /** Called whenever the conversation grows (reply, tool results, summary). The screen redraws with it */
    onChange: (conversation: AiConversation) => void
    /** Right before and after running a tool (the screen shows "running"; reads run in parallel, so several can start at once) */
    onToolStart?: (call: { id: string, name: string }) => void
    onToolEnd?: (call: { id: string, name: string }) => void
    /**
     * SECURITY (user confirmation): right before running a tool (in strict mode the second call of two_step needs the user's button).
     * false skips the run and returns a "the user did not run it" result (AI_TOOL_USER_DECLINED). On abort the caller must return false.
     */
    beforeRun?: (call: AiToolCallPart, tool: AiTool) => Promise<boolean>
    /**
     * SECURITY (data sent to the AI): right before sending a tool result to the AI (tools that return rows ask the user after running
     * and before sending). false discards the result and returns a "the user did not send it" result (AI_TOOL_USER_WITHHELD).
     * On abort the caller must return false.
     */
    beforeSend?: (call: AiToolCallPart, tool: AiTool, outcome: AiToolOutcome) => Promise<boolean>
    maxTokens?: number
    /** Default AI_TOOL_CALLS_PER_TURN */
    toolCallsLimit?: number
    /** Default AI_COMPACT_CHARS (golden tests make it small) */
    compactChars?: number
}

export type AiToolCallPart = Extract<AiPart, { type: "tool_call" }>
type ToolCall = AiToolCallPart

/** Result reasons when the user did not run or did not send (the screen shows the row differently by reason) */
export const AI_TOOL_USER_DECLINED = "user_declined"
export const AI_TOOL_USER_WITHHELD = "user_withheld"

/** Tool calls of the last reply that have no result yet */
export const PendingToolCalls = (messages: AiMessage[]): ToolCall[] => {
    const last = messages.at(-1)
    return last?.role === "assistant" ? last.parts.filter((p): p is ToolCall => p.type === "tool_call") : []
}

/**
 * Appends the user's message (including the text describing the screen state). Tool calls left by the limit or an abort first get a
 * "not run" result (every vendor needs results in the user message after the calls). If the last message is a user message
 * (an abort left it with tool results), the parts are added to it.
 */
export const AppendUserParts = (conversation: AiConversation, parts: AiPart[]): AiConversation => {
    const messages = conversation.messages
    const skipped: AiPart[] = PendingToolCalls(messages).map(call => ToolResultPart(call, {
        ok: false, error: { status: 0, reason: "not_run", message: "Not run: the user stopped before this call and sent a new message." },
    }))
    const last = messages.at(-1)
    const next = last?.role === "user"
        ? [...messages.slice(0, -1), { role: "user" as const, parts: [...last.parts, ...parts] }]
        : [...messages, { role: "user" as const, parts: [...skipped, ...parts] }]
    return { ...conversation, messages: next }
}

/**
 * Splits calls into batches that may run in parallel. Consecutive reads (confirm: none) form one batch; a write, a draft or an
 * unknown tool is a batch of its own (never reordered with the reads around it: "fix -> read" in one reply fixes first, then reads).
 */
export const ToolCallBatches = (calls: ToolCall[], tools: AiTool[]): ToolCall[][] => {
    const batches: ToolCall[][] = []
    let reads: ToolCall[] = []
    for (const call of calls) {
        if (tools.find(t => t.name === call.name)?.confirm === "none") {
            reads.push(call)
            continue
        }
        if (reads.length) { batches.push(reads) }
        reads = []
        batches.push([call])
    }
    if (reads.length) { batches.push(reads) }
    return batches
}

/** The form sent to the AI (with a summary, its text is attached to the first kept user message) */
export const MessagesToSend = (conversation: AiConversation): AiMessage[] => {
    const { messages, summary } = conversation
    if (!summary) { return messages }
    const [first, ...rest] = messages.slice(summary.from)
    if (!first) { return [] }
    const note: AiPart = {
        type: "text",
        text: `[Summary of the earlier part of this conversation (dropped to save space)]\n${summary.text}\n[End of summary]`,
    }
    return [{ ...first, parts: [note, ...first.parts] }, ...rest]
}

const sizeOf = (messages: AiMessage[]) => JSON.stringify(messages).length

/** Whether the message starts with the user's text (messages with only tool results are not boundaries) */
const isUtterance = (m: AiMessage) => m.role === "user" && m.parts.some(p => p.type === "text") && !m.parts.some(p => p.type === "tool_result")

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…(cut)` : s)

/** Text to have summarized (vendor-specific and reasoning data dropped; tool inputs and results truncated) */
const transcriptOf = (messages: AiMessage[]): string => messages.flatMap(m => m.parts.flatMap((p): string[] => {
    if (p.type === "text") { return [`${m.role === "user" ? "User" : "Assistant"}: ${p.text}`] }
    if (p.type === "tool_call") { return [`Assistant called ${p.name}(${clip(JSON.stringify(p.input), SUMMARY_INPUT_CHARS)})`] }
    if (p.type === "tool_result") { return [`${p.name} returned${p.is_error ? " an error" : ""}: ${clip(JSON.stringify(p.output), SUMMARY_RESULT_CHARS)}`] }
    return []
})).join("\n")

const SUMMARY_SYSTEM = [
    "You summarize the earlier part of a conversation between a user and an assistant that operates kazamap (a PostGIS map server) with tools.",
    "Write a concise summary (in the user's language) that keeps what the assistant needs to continue: the user's goals and requests,",
    "decisions, names and uids of tables / layers / imports / drafts, results that matter, and what is still to do. Do not invent anything.",
].join(" ")

/**
 * If the conversation to send exceeds compactChars, summarizes the older part at a user-message boundary.
 * The kept part starts at the oldest boundary that fits (or at the current message if even that alone exceeds). No boundary: nothing happens.
 */
export const CompactAiConversation = async (
    conversation: AiConversation, chat: AiChat, model: string, compactChars: number, signal?: AbortSignal,
): Promise<AiConversation> => {
    if (sizeOf(MessagesToSend(conversation)) <= compactChars) { return conversation }
    const { messages, summary } = conversation
    const start = summary?.from ?? 0
    const cuts = messages.flatMap((m, i) => (i > start && isUtterance(m) ? [i] : []))
    if (!cuts.length) { return conversation }
    // Keep up to half the target (so it does not summarize on every send). If none fits, the last boundary
    const cut = cuts.find(i => sizeOf(messages.slice(i)) <= compactChars / 2) ?? cuts.at(-1)!
    const earlier = [
        ...(summary ? [`[Summary of the conversation before this]\n${summary.text}`] : []),
        transcriptOf(messages.slice(start, cut)),
    ].join("\n\n")
    const result = await chat({
        system: SUMMARY_SYSTEM,
        messages: [{ role: "user", parts: [{ type: "text", text: `Summarize this conversation:\n\n${earlier}` }] }],
        tools: [],
        model,
        maxTokens: SUMMARY_MAX_TOKENS,
    }, signal)
    const text = result.message.parts.flatMap(p => (p.type === "text" ? [p.text] : [])).join("\n").trim()
    if (!text) { throw new AiChatError("ai_invalid_output", 0, "the summary was empty") }
    return { messages, summary: { text, from: cut } }
}

/**
 * The loop for one request. Starts from the conversation with the user's message appended (or one stopped at the limit or after a
 * failure) and runs until the AI stops calling tools, or the limit, an abort or a failure stops it. Read tools run in parallel;
 * writes and drafts run one at a time without reordering. Results are in call order. If the provider says the conversation is too
 * long (ai_context_too_long), the older part is summarized and resent once.
 */
export const RunAiTurn = async (o: RunAiTurnOptions): Promise<{ conversation: AiConversation, end: AiTurnEnd }> => {
    let conversation = o.conversation
    const limit = o.toolCallsLimit ?? AI_TOOL_CALLS_PER_TURN
    const chatTools = AiChatToolsOf(o.tools)
    let calls = 0
    const update = (next: AiConversation) => {
        conversation = next
        o.onChange(next)
    }
    const role = o.ctx.role === undefined ? {} : { role: o.ctx.role }
    const runTool = async (call: ToolCall, tool: AiTool | undefined): Promise<AiToolOutcome> => {
        if (!tool) { return { ok: false, error: { status: 400, reason: "unknown_tool", message: `There is no tool named ${call.name}.` } } }
        if (o.beforeRun && !await o.beforeRun(call, tool)) {
            return { ok: false, ...role, error: { status: 0, reason: AI_TOOL_USER_DECLINED, message: "Not run: the user chose not to run this call. Do not retry it unless the user asks." } }
        }
        const outcome = await RunAiTool(tool, o.ctx, call.input)
        if (o.beforeSend && !await o.beforeSend(call, tool, outcome)) {
            return {
                ok: false, ...role,
                error: { status: 0, reason: AI_TOOL_USER_WITHHELD, message: "The tool ran, but the user chose not to send its result to you. Do not call it again for the same data unless the user asks; continue without it or ask the user." },
            }
        }
        return outcome
    }
    try {
        for (;;) {
            const pending = PendingToolCalls(conversation.messages)
            if (pending.length) {
                // The first batch runs even beyond the limit (otherwise the loop could never progress)
                if (calls > 0 && calls + pending.length > limit) { return { conversation, end: { type: "limit" } } }
                const runOne = async (call: ToolCall): Promise<AiPart> => {
                    o.onToolStart?.(call)
                    const tool = o.tools.find(t => t.name === call.name)
                    const outcome = await runTool(call, tool)
                    o.onToolEnd?.(call)
                    return ToolResultPart(call, outcome)
                }
                const results: AiPart[] = []
                for (const batch of ToolCallBatches(pending, o.tools)) {
                    // After an abort the remaining batches do not run (no write runs after an abort). Results that ran are kept and
                    // the rest get not_run (a finished write is never reported as not run, and no call is left without a result)
                    if (o.signal?.aborted) {
                        results.push(...batch.map(call => ToolResultPart(call, {
                            ok: false, error: { status: 0, reason: "not_run", message: "Not run: the user stopped before this call." },
                        })))
                        continue
                    }
                    results.push(...await Promise.all(batch.map(runOne)))
                }
                calls += pending.length
                update({ ...conversation, messages: [...conversation.messages, { role: "user", parts: results }] })
                if (o.signal?.aborted) { return { conversation, end: { type: "aborted" } } }
            }
            const compacted = await CompactAiConversation(conversation, o.chat, o.model, o.compactChars ?? AI_COMPACT_CHARS, o.signal)
            if (compacted !== conversation) { update(compacted) }
            const send = () => o.chat({
                system: o.system,
                messages: MessagesToSend(conversation),
                tools: chatTools,
                model: o.model,
                ...(o.maxTokens ? { maxTokens: o.maxTokens } : {}),
            }, o.signal)
            let result: Awaited<ReturnType<AiChat>>
            try {
                result = await send()
            } catch (e) {
                if (!(e instanceof AiChatError) || e.reason !== "ai_context_too_long") { throw e }
                // Too long for the model even within the target: summarize again to half the size just sent and resend once (fails if there is no boundary)
                const shrunk = await CompactAiConversation(conversation, o.chat, o.model, Math.floor(sizeOf(MessagesToSend(conversation)) / 2), o.signal)
                if (shrunk === conversation) { throw e }
                update(shrunk)
                result = await send()
            }
            update({ ...conversation, messages: [...conversation.messages, result.message] })
            if (result.stop !== "tool_calls") { return { conversation, end: { type: "end", stop: result.stop } } }
            if (o.signal?.aborted) { return { conversation, end: { type: "aborted" } } }
        }
    } catch (e) {
        if (e instanceof AiChatError) {
            return { conversation, end: e.reason === "ai_aborted" ? { type: "aborted" } : { type: "error", reason: e.reason, status: e.status, message: e.message } }
        }
        throw e
    }
}
