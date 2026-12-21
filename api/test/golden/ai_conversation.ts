// Golden test for the in-screen conversation loop (shared/ai/conversation.ts).
//
// The destination is a fake AiChat that replies from a script; tools are the real definitions (list_tables, describe_table) run through a fake caller, plus tools made here.
// - Call tools and return their results until the model stops calling tools (parallel calls, unknown tools, tool failures)
// - Stop at the call limit -> continue as is, or on a new user message add "not run" results
// - Keep the conversation on abort (signal) or failure (AiChatError) so it can be retried
// - Long conversations: summarize older turns at a user-message boundary and prepend the summary to the kept part
// - Reads run in parallel; writes never change order relative to anything before or after them
// - If the provider says the conversation is too long, summarize and resend exactly once
// - Ask the user before running (beforeRun) and before sending (beforeSend); if declined, tool results are not sent
// - If aborted while tools run, the remaining batch (writes) is not run, results already produced are kept, and the rest get not_run
//
//   cd api && npx tsx test/golden/ai_conversation.ts
//
// No DB, Redis or network.

import "ansuko/plugins/prototype"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import { AiChatError, type AiChat, type AiChatRequest, type AiMessage, type AiPart } from "kazamap-shared/ai/index"
import {
    AI_TOOL_CALLS_PER_TURN, AppendUserParts, EmptyAiConversation, MessagesToSend, PendingToolCalls, RunAiTurn, ToolCallBatches, type AiConversation,
} from "kazamap-shared/ai/conversation"
import { AiToolByName, type AiTool, type AiToolContext, type KazamapApiCaller } from "kazamap-shared/ai/tools/index"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "ai_conversation.golden.json")

// ------------------------------------------------------------------ Fake API and tools

const apiCalls: string[] = []
const api: KazamapApiCaller = {
    request: async (method, p) => {
        apiCalls.push(`${method} ${p}`)
        if (p === "/tables") { return { status: 200, body: { result: true, rows: [{ uid: "T1", schema: "public", name: "towns", kind: "table", geometry_columns: [] }] } } }
        if (p === "/tables/T1") { return { status: 200, body: { result: true, rows: [{ uid: "T1", schema: "public", name: "towns", kind: "table", columns: [] }] } } }
        return { status: 404, body: { result: false, reason: "not_found" } }
    },
}
const ctx: AiToolContext = { api, origin: "https://kazamap.example", role: "editor" }

/** A tool that counts how many times it was called */
let counted = 0
const counter: AiTool<{ n?: number }> = {
    name: "count",
    description: "count",
    inputSchema: { type: "object", properties: { n: { type: "integer" } } },
    confirm: "none",
    sends: "meta",
    run: async (_c, { n }) => {
        counted++
        return { value: { n: n ?? null, counted } }
    },
}
const tools: AiTool[] = [AiToolByName("list_tables")!, AiToolByName("describe_table")!, counter]

// ------------------------------------------------------------------ Fake AiChat

type Reply = AiPart[] | ((req: AiChatRequest) => AiPart[]) | "fail" | "slow" | "too_long"
const seen: AiChatRequest[] = []
const scripted = (replies: Reply[]): AiChat => async (req, signal) => {
    seen.push(req)
    const r = replies.shift()
    if (r === undefined) { throw new Error("no more replies") }
    if (r === "fail") { throw new AiChatError("ai_rate_limited", 429, "too many") }
    if (r === "too_long") { throw new AiChatError("ai_context_too_long", 400, "prompt is too long") }
    if (r === "slow") {
        await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 5000)
            signal?.addEventListener("abort", () => {
                clearTimeout(t)
                reject(new AiChatError("ai_aborted", 0, "aborted"))
            })
        })
    }
    const parts = typeof r === "function" ? r(req) : r === "slow" ? [] : r
    return {
        message: { role: "assistant", parts },
        stop: parts.some(p => p.type === "tool_call") ? "tool_calls" : "end",
        model: req.model,
    }
}

let callSeq = 0
const callOf = (name: string, input: Record<string, unknown> = {}): AiPart => ({ type: "tool_call", id: `c${callSeq++}`, name, input })
const say = (text: string): AiPart[] => [{ type: "text", text }]

/** A short view of a conversation (tool results reduced to ok, reason and open_url) */
const brief = (messages: AiMessage[]) => messages.map(m => `${m.role}: ${m.parts.map(p => {
    if (p.type === "text") { return `text(${p.text.length > 60 ? `${p.text.slice(0, 60)}…` : p.text})` }
    if (p.type === "tool_call") { return `call ${p.name}${JSON.stringify(p.input)}` }
    if (p.type === "tool_result") {
        const o = p.output as { ok?: boolean, error?: { reason?: string }, open_url?: string, role?: string }
        return `result ${p.name} ${o.ok ? "ok" : `error:${o.error?.reason}`}${o.open_url ? ` ${o.open_url}` : ""}${o.role ? ` role=${o.role}` : ""}${p.is_error ? " (is_error)" : ""}`
    }
    return "opaque"
}).join(" | ")}`)

const start = (text: string, from: AiConversation = EmptyAiConversation()) => AppendUserParts(from, [{ type: "text", text }])

const run = async (chat: AiChat, conversation: AiConversation, extra: Partial<Parameters<typeof RunAiTurn>[0]> = {}) => {
    const changes: number[] = []
    const started: string[] = []
    const r = await RunAiTurn({
        chat, model: "mock", system: "sys", tools, ctx, conversation,
        onChange: c => changes.push(c.messages.length),
        onToolStart: c => started.push(c.name),
        ...extra,
    })
    return { ...r, changes, started }
}

const result: Record<string, unknown> = {}

// ---- 1. Call tools in a row (list -> details -> parallel calls -> text). Unknown tools and tool failures come back as error results and the loop continues ----
{
    seen.length = 0
    const chat = scripted([
        [callOf("list_tables")],
        [{ type: "text", text: "looking" }, callOf("describe_table", { uid: "T1" })],
        [callOf("count", { n: 1 }), callOf("no_such_tool"), callOf("describe_table", { uid: "NOPE" })],
        say("done"),
    ])
    const r = await run(chat, start("show tables"))
    result["01 calling tools in a row"] = {
        end: r.end,
        messages: brief(r.conversation.messages),
        tools_started: r.started,
        changes: r.changes,
        api_calls: apiCalls.splice(0),
        // The whole conversation is sent every time, along with the tool definitions
        sent_lengths: seen.map(s => s.messages.length),
        sent_tools: seen[0].tools.map(t => t.name),
        sent_system_and_model: [seen[0].system, seen[0].model],
    }
}

// ---- 2. Limit: stop before the call that would exceed it -> continue -> a new user message closes the stopped calls ----
{
    counted = 0
    const loop = () => [callOf("count")]
    const limited = await run(scripted([loop, loop, loop, loop]), start("loop"), { toolCallsLimit: 2 })
    const pending = PendingToolCalls(limited.conversation.messages).map(c => c.name)
    const countedBeforeResume = counted
    const resumed = await run(scripted([say("resumed")]), limited.conversation, { toolCallsLimit: 2 })
    const countedAfterResume = counted
    // Send a new user message while stopped at the limit
    const again = await run(scripted([loop, loop, loop]), start("loop again"), { toolCallsLimit: 1 })
    const next = AppendUserParts(again.conversation, [{ type: "text", text: "never mind" }])
    // The first batch runs even if it exceeds the limit
    const wide = await run(scripted([[callOf("count"), callOf("count"), callOf("count")], say("ok")]), start("wide"), { toolCallsLimit: 2 })
    result["02 limit"] = {
        default_limit: AI_TOOL_CALLS_PER_TURN,
        limited: { end: limited.end, pending, counted: countedBeforeResume },
        resumed: { end: resumed.end, last: brief(resumed.conversation.messages.slice(-2)), counted: countedAfterResume },
        closed_by_new_message: brief(next.messages.slice(-1)),
        first_batch_over_limit: { end: wide.end, started: wide.started },
    }
}

// ---- 3. Abort and failure: keep the conversation -> it can be retried ----
{
    const controller = new AbortController()
    const slow = run(scripted(["slow"]), start("slow"), { signal: controller.signal })
    setTimeout(() => controller.abort(), 50)
    const aborted = await slow
    // Aborted while a tool runs: the tool runs to the end, its result is kept, then the loop stops
    const c2 = new AbortController()
    const midTool: AiTool = { ...counter, name: "abort_me", run: async () => { c2.abort(); return { value: { ok: 1 } } } }
    const mid = await RunAiTurn({ chat: scripted([[callOf("abort_me")], say("unreachable")]), model: "mock", system: "", tools: [midTool], ctx, conversation: start("x"), signal: c2.signal, onChange: () => {} })
    const failed = await run(scripted(["fail"]), start("hello"))
    const retried = await run(scripted([say("hi")]), failed.conversation)
    result["03 abort and failure"] = {
        aborted: { end: aborted.end, messages: brief(aborted.conversation.messages) },
        aborted_in_tool: { end: mid.end, messages: brief(mid.conversation.messages) },
        // Adding a user message to a conversation left with a tool result after an abort merges into the same user message
        appended_after_abort: brief(AppendUserParts(mid.conversation, [{ type: "text", text: "go on" }]).messages.slice(-1)),
        failed: { end: failed.end, messages: brief(failed.conversation.messages) },
        retried: { end: retried.end, messages: brief(retried.conversation.messages) },
    }
}

// ---- 4. Long conversations: past the threshold, summarize at a user-message boundary ----
{
    seen.length = 0
    const big = "x".repeat(400)
    const chat = scripted([
        req => say(`SUMMARY(${req.messages.length} msg, tools=${req.tools.length}, system=${req.system.slice(0, 20)})`),
        say("answer fourth"),
    ])
    const long = start("fourth", { messages: conversationBefore(), summary: null })
    const r = await run(chat, long, { compactChars: 2000 })
    const summaryRequest = seen[0]
    result["04 long conversation"] = {
        end: r.end,
        summary: r.conversation.summary,
        // The conversation shown on screen is not trimmed
        kept_all_messages: r.conversation.messages.length,
        summary_request: {
            tools: summaryRequest.tools.length,
            max_tokens: summaryRequest.maxTokens,
            transcript_head: (summaryRequest.messages[0].parts[0] as { text: string }).text.slice(0, 120),
        },
        sent_after_summary: brief(seen[1].messages),
        // The next message reuses the same summary (no re-summarizing while within the threshold)
        to_send_next: brief(MessagesToSend(AppendUserParts(r.conversation, [{ type: "text", text: "fifth" }]))).slice(0, 1),
    }

    function conversationBefore(): AiMessage[] {
        const out: AiMessage[] = []
        for (const t of ["first", "second", "third"]) {
            out.push({ role: "user", parts: say(`${t} ${big}`) })
            out.push({ role: "assistant", parts: [callOf("count"), { type: "opaque", provider: "anthropic", value: { type: "thinking", thinking: "t", signature: "s" } }] })
            out.push({ role: "user", parts: [{ type: "tool_result", id: `c${callSeq - 1}`, name: "count", output: { ok: true, value: { big } } }] })
            out.push({ role: "assistant", parts: say(`answer ${t}`) })
        }
        return out
    }
}

// ---- 5. With no boundary to summarize at (the current message alone exceeds the limit), send as is without summarizing ----
{
    seen.length = 0
    const r = await run(scripted([say("ok")]), start("y".repeat(3000)), { compactChars: 2000 })
    result["05 no break point"] = { end: r.end, summary: r.conversation.summary, requests: seen.length }
}

// ---- 6. Reads run in parallel; writes never change order relative to anything before or after them ----
{
    const log: string[] = []
    const reader = (name: string): AiTool => ({
        ...counter, name,
        run: async () => {
            log.push(`start ${name}`)
            await new Promise(r => setTimeout(r, 30))
            log.push(`end ${name}`)
            return { value: { name } }
        },
    })
    const writer: AiTool = {
        ...counter, name: "write_w", confirm: "two_step",
        run: async () => {
            log.push("start write_w")
            await new Promise(r => setTimeout(r, 10))
            log.push("end write_w")
            return { value: { dry_run: true } }
        },
    }
    const ts = [reader("read_a"), reader("read_b"), reader("read_c"), writer]
    const calls = [callOf("read_a"), callOf("read_b"), callOf("write_w"), callOf("read_c"), callOf("unknown_x")]
    const ended: string[] = []
    const r = await RunAiTurn({
        chat: scripted([calls, say("ok")]), model: "mock", system: "", tools: ts, ctx, conversation: start("p"), onChange: () => {},
        onToolEnd: c => ended.push(c.name),
    })
    result["06 running side by side"] = {
        batches: ToolCallBatches(calls as never, ts).map(b => b.map(c => c.name)),
        log,
        ended,
        // Results are in call order
        results: brief(r.conversation.messages.slice(2, 3)),
    }
}

// ---- 7. If the provider says it is too long, summarize and resend exactly once ----
{
    seen.length = 0
    const turns: AiMessage[] = ["one", "two", "three"].flatMap(t => [
        { role: "user" as const, parts: say(`${t} ${"z".repeat(300)}`) },
        { role: "assistant" as const, parts: say(`answer ${t}`) },
    ])
    const conv = start("four", { messages: turns, summary: null })
    const retried = await run(scripted(["too_long", req => say(`SUMMARY(${req.messages.length})`), say("answer four")]), conv)
    const sent = seen.map(q => brief(q.messages).length)
    // With no boundary to summarize at, fail as is (no resend)
    seen.length = 0
    const noCut = await run(scripted(["too_long"]), start("alone"))
    const noCutRequests = seen.length
    // If it is still too long after resending, fail (only one resend)
    const twice = await run(scripted(["too_long", say("S"), "too_long"]), conv)
    result["07 when told it is too long"] = {
        retried: { end: retried.end, summary: retried.conversation.summary, sent_message_counts: sent, last: brief(retried.conversation.messages.slice(-1)) },
        no_cut: { end: noCut.end, requests: noCutRequests },
        twice: { end: twice.end, summary: twice.conversation.summary },
    }
}

// ---- 8. Ask the user before running and before sending: if declined, do not run / do not send; if results are not sent, the AI gets none of their contents ----
{
    counted = 0
    seen.length = 0
    const asked: string[] = []
    const chat = scripted([
        [callOf("count", { n: 1 }), callOf("count", { n: 2 }), callOf("list_tables")],
        say("ok"),
    ])
    const r = await run(chat, start("ask"), {
        beforeRun: async c => {
            asked.push(`run ${c.name}${JSON.stringify(c.input)}`)
            return (c.input as { n?: number }).n !== 1
        },
        beforeSend: async (c, _t, o) => {
            asked.push(`send ${c.name} ${o.ok ? "ok" : "error"}`)
            return c.name !== "list_tables"
        },
    })
    const sentResults = seen.at(-1)!.messages.at(-1)!.parts.flatMap(p => (p.type === "tool_result" ? [{ name: p.name, output: p.output }] : []))
    result["08 asking before running or sending"] = {
        end: r.end,
        messages: brief(r.conversation.messages),
        // Calls run in parallel, so sort the order of the questions before comparing
        asked: [...asked].sort(),
        counted,
        api_calls: apiCalls.splice(0),
        // The unsent list_tables result must not contain the table name (towns)
        sent_results: sentResults,
    }
}

// ---- 9. If aborted while tools run, the remaining batch is not run ----
{
    const log: string[] = []
    const controller = new AbortController()
    const reader: AiTool = {
        ...counter, name: "read_slow",
        run: async () => {
            log.push("read_slow")
            // The user aborted during execution
            controller.abort()
            return { value: { read: true } }
        },
    }
    const writer: AiTool = {
        ...counter, name: "write_after", confirm: "two_step",
        run: async () => {
            log.push("write_after")
            return { value: { written: true } }
        },
    }
    seen.length = 0
    const r = await RunAiTurn({
        chat: scripted([[callOf("read_slow"), callOf("write_after")], say("never")]), model: "mock", system: "", tools: [reader, writer], ctx,
        conversation: start("abort"), signal: controller.signal, onChange: () => {},
    })
    result["09 after an abort the rest of the batch is not run"] = {
        end: r.end,
        log,
        messages: brief(r.conversation.messages),
        // Nothing is sent to the AI after an abort
        requests: seen.length,
        // Do not leave calls without a result (the next message must not add not_run again)
        pending: PendingToolCalls(r.conversation.messages).length,
    }
}

compareGolden(GOLDEN_PATH, result)
process.exit(0)
