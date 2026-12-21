// Golden test for the AI provider adapters (shared/ai).
//
// Points baseUrl at a fake server in this process (127.0.0.1, never leaves the machine) and runs one tool-calling round trip
// (reply -> tool call -> tool result -> reply) for each of four providers: Anthropic (Messages), OpenAI (Responses),
// Gemini (generateContent) and OpenAI-compatible (Chat Completions, e.g. ollama).
// Tools are the real definitions from shared/ai/tools run through RunAiTool; the kazamap API is a fake caller.
//
// - Request shape: URL, headers (direct-from-browser rules: Anthropic direct-browser; Gemini sends only x-goog-api-key and content-type), body
// - Reading replies: parallel calls; opaque reasoning data is passed back untouched; Gemini STOP is mapped to tool_calls; ollama calls without an id
// - Failure kinds: bad key, rate limit, timeout, abort, unreadable reply, unreachable. Failure messages never contain the key
//
//   cd api && npx tsx test/golden/ai_adapters.ts
//
// No DB or Redis.

import "ansuko/plugins/prototype"
import http from "node:http"
import { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import {
    AiChatError, AiChatToolsOf, ProviderChat, ToolResultPart,
    type AiAdapterConfig, type AiAdapterName, type AiChat, type AiChatRequest, type AiMessage, type AiPart,
} from "kazamap-shared/ai/index"
import { AI_TOOLS, AiToolByName, RunAiTool, type AiToolContext, type KazamapApiCaller } from "kazamap-shared/ai/tools/index"
import { GeminiAdapter } from "kazamap-shared/ai/gemini"
import { OpenAiCompatAdapter } from "kazamap-shared/ai/openai_compat"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "ai_adapters.golden.json")
const SECRET = "sk-golden-adapter-secret-0123456789"

// ------------------------------------------------------------------ Fake server

type Mode =
    | "ok" | "unauthorized" | "rate_limited" | "slow" | "refusal" | "max_tokens" | "broken_args" | "not_json" | "server_error"
    | "gemini_bad_key" | "too_long"
let mode: Mode = "ok"
const seen: { path: string, headers: Record<string, string>, body: any }[] = []

/** Headers that node's fetch adds by itself (not added by the adapter, so not checked) */
const FETCH_DEFAULT_HEADERS = ["host", "connection", "content-length", "user-agent", "accept", "accept-language", "accept-encoding", "sec-fetch-mode"]
const mask = <T>(v: T): T => JSON.parse(JSON.stringify(v).split(SECRET).join("<KEY>"))

const providerOf = (url: string): AiAdapterName =>
    url.startsWith("/v1/messages") ? "anthropic"
        : url.startsWith("/v1/responses") ? "openai"
        : url.startsWith("/v1beta/") ? "gemini"
        : "openai_compat"

/** Whether the request contains a tool result (the second request) */
const hasToolResults = (p: AiAdapterName, body: any): boolean => {
    const s = JSON.stringify(body)
    return p === "anthropic" ? s.includes("\"tool_result\"")
        : p === "openai" ? s.includes("\"function_call_output\"")
        : p === "gemini" ? s.includes("\"functionResponse\"")
        : (body.messages ?? []).some((m: any) => m.role === "tool")
}

const CALLS = [
    { name: "list_tables", input: { search: "park" } },
    // No uid (invalid input: RunAiTool returns invalid_input -> an is_error result)
    { name: "describe_table", input: {} },
]
const FINAL_TEXT = "There is one park table: public.parks (uid T1)."

const firstReply = (p: AiAdapterName, body: any) => {
    if (p === "anthropic") {
        return {
            id: "msg_1", type: "message", role: "assistant", model: body.model,
            content: [
                { type: "thinking", thinking: "The user wants park tables.", signature: "sig-anthropic-1" },
                { type: "text", text: "Let me look." },
                ...CALLS.map((c, i) => ({ type: "tool_use", id: `toolu_${i}`, name: c.name, input: c.input })),
            ],
            stop_reason: "tool_use", usage: { input_tokens: 1000, output_tokens: 80 },
        }
    }
    if (p === "openai") {
        return {
            id: "resp_1", object: "response", status: "completed", model: body.model,
            output: [
                { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc-openai-1" },
                ...CALLS.map((c, i) => ({ type: "function_call", id: `fc_${i}`, call_id: `call_${i}`, name: c.name, arguments: JSON.stringify(c.input), status: "completed" })),
            ],
            usage: { input_tokens: 1000, output_tokens: 80 },
        }
    }
    if (p === "gemini") {
        return {
            // finishReason is STOP even for a tool call. thoughtSignature is attached only to the first call
            candidates: [{
                content: {
                    role: "model",
                    parts: CALLS.map((c, i) => ({ functionCall: { id: `g${i}`, name: c.name, args: c.input }, ...(i === 0 ? { thoughtSignature: "sig-gemini-1" } : {}) })),
                },
                finishReason: "STOP",
            }],
            modelVersion: body.__model,
            usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 60, thoughtsTokenCount: 20 },
        }
    }
    // ollama: no id, arguments as an object, finish_reason is stop
    return {
        id: "chatcmpl-1", object: "chat.completion", model: body.model,
        choices: [{
            index: 0,
            message: { role: "assistant", content: "", tool_calls: CALLS.map(c => ({ function: { name: c.name, arguments: c.input } })) },
            finish_reason: "stop",
        }],
        usage: { prompt_tokens: 1000, completion_tokens: 80 },
    }
}

const finalReply = (p: AiAdapterName, body: any) => {
    if (p === "anthropic") {
        return { id: "msg_2", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: FINAL_TEXT }], stop_reason: "end_turn", usage: { input_tokens: 1200, output_tokens: 20 } }
    }
    if (p === "openai") {
        return {
            id: "resp_2", object: "response", status: "completed", model: body.model,
            output: [{ type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: FINAL_TEXT, annotations: [] }] }],
            usage: { input_tokens: 1200, output_tokens: 20 },
        }
    }
    if (p === "gemini") {
        return { candidates: [{ content: { role: "model", parts: [{ text: FINAL_TEXT }] }, finishReason: "STOP" }], modelVersion: body.__model, usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 20 } }
    }
    return { id: "chatcmpl-2", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: FINAL_TEXT }, finish_reason: "stop" }], usage: { prompt_tokens: 1200, completion_tokens: 20 } }
}

/** A reply that only carries the reason it stopped (refusal, max_tokens) */
const stopReply = (p: AiAdapterName, body: any, kind: "refusal" | "max_tokens") => {
    if (p === "anthropic") {
        return { id: "msg_s", type: "message", role: "assistant", model: body.model, content: kind === "refusal" ? [] : [{ type: "text", text: "There are" }], stop_reason: kind, usage: { input_tokens: 10, output_tokens: 1 } }
    }
    if (p === "openai") {
        return kind === "refusal"
            ? { id: "resp_s", status: "completed", model: body.model, output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] }] }
            : { id: "resp_s", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, model: body.model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "There are" }] }] }
    }
    if (p === "gemini") {
        return { candidates: [{ content: { role: "model", parts: kind === "refusal" ? [] : [{ text: "There are" }] }, finishReason: kind === "refusal" ? "SAFETY" : "MAX_TOKENS" }], modelVersion: body.__model }
    }
    return { id: "chatcmpl-s", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: kind === "refusal" ? null : "There are" }, finish_reason: kind === "refusal" ? "content_filter" : "length" }] }
}

const errorReply = (p: AiAdapterName, status: number, message: string) =>
    p === "anthropic" ? { type: "error", error: { type: status === 401 ? "authentication_error" : "rate_limit_error", message } }
        : p === "gemini" ? { error: { code: status, message, status: status === 429 ? "RESOURCE_EXHAUSTED" : "UNAUTHENTICATED" } }
        : p === "openai_compat" ? { error: message }
        : { error: { message, type: "invalid_request_error", code: status === 401 ? "invalid_api_key" : "rate_limit_exceeded" } }

const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", c => { raw += c })
    req.on("end", () => {
        const url = req.url ?? ""
        const p = providerOf(url)
        const body = JSON.parse(raw || "{}")
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(req.headers)) {
            if (!FETCH_DEFAULT_HEADERS.includes(k)) { headers[k] = String(v) }
        }
        seen.push({ path: url, headers, body })
        // Gemini carries the model in the URL
        if (p === "gemini") { body.__model = decodeURIComponent(url.split("/models/")[1]?.split(":")[0] ?? "") }
        const send = (status: number, v: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)) }
        if (mode === "unauthorized") { send(401, errorReply(p, 401, `invalid api key: ${SECRET}`)); return }
        if (mode === "gemini_bad_key") {
            send(400, { error: { code: 400, message: `API key not valid. key=${SECRET}`, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }] } })
            return
        }
        // The conversation sent is longer than the context window (a 400 from each provider)
        if (mode === "too_long") {
            send(400, p === "anthropic" ? { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 215000 tokens > 200000 maximum" } }
                : p === "openai" ? { error: { message: "Your input exceeds the context window of this model.", type: "invalid_request_error", code: "context_length_exceeded" } }
                : p === "gemini" ? { error: { code: 400, message: "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).", status: "INVALID_ARGUMENT" } }
                : { error: "the input length exceeds the context length" })
            return
        }
        if (mode === "rate_limited") { send(429, errorReply(p, 429, "too many requests")); return }
        if (mode === "server_error") { res.writeHead(500, { "content-type": "text/html" }); res.end("<html>oops</html>"); return }
        if (mode === "not_json") { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>not json</html>"); return }
        if (mode === "slow") { setTimeout(() => send(200, finalReply(p, body)), 1500); return }
        if (mode === "refusal" || mode === "max_tokens") { send(200, stopReply(p, body, mode)); return }
        if (mode === "broken_args") {
            send(200, { id: "resp_b", status: "completed", model: body.model, output: [{ type: "function_call", call_id: "call_b", name: "list_tables", arguments: "{\"search\": " }] })
            return
        }
        send(200, hasToolResults(p, body) ? finalReply(p, body) : firstReply(p, body))
    })
})
await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

// ------------------------------------------------------------------ Tools (the kazamap API is fake)

const fakeApi: KazamapApiCaller = {
    request: async (method, path) => {
        if (method === "GET" && path === "/tables") {
            return {
                status: 200,
                body: {
                    result: true,
                    rows: [
                        { uid: "T1", table_schema: "public", table_name: "parks", table_type: "BASE TABLE", geom_columns: [{ name: "geom", geom_type: "MULTIPOLYGON", srid: 6668 }], tags: [], is_writable: true },
                        { uid: "T2", table_schema: "public", table_name: "roads", table_type: "BASE TABLE", geom_columns: [], tags: [] },
                    ],
                },
            }
        }
        return { status: 404, body: null }
    },
}
const toolCtx: AiToolContext = { api: fakeApi, origin: "https://kazamap.example.jp", role: "kz_reader" }

const SYSTEM = "You are the kazamap assistant."
const MODELS: Record<AiAdapterName, string> = { anthropic: "claude-opus-5-5", openai: "gpt-golden", gemini: "gemini-golden-pro", openai_compat: "qwen3:8b" }
const configOf = (adapter: AiAdapterName, extra: Partial<AiAdapterConfig> = {}): AiAdapterConfig => ({
    adapter,
    apiKey: adapter === "openai_compat" ? null : SECRET,
    baseUrl: ["openai", "openai_compat"].includes(adapter) ? `${BASE}/v1` : BASE,
    ...extra,
})
const request = (adapter: AiAdapterName, messages: AiMessage[]): AiChatRequest =>
    ({ system: SYSTEM, messages, tools: AiChatToolsOf(AI_TOOLS), model: MODELS[adapter], maxTokens: 1024 })

/** The tool list in a request body is long, so keep only its count and the first one */
const summarizeTools = (tools: any[]) => ({ count: tools.length, first: tools[0] })
const summarizeBody = (body: any) => {
    const b = { ...body }
    delete b.__model
    if (Array.isArray(b.tools)) {
        b.tools = b.tools[0]?.functionDeclarations
            ? b.tools.map((t: any) => ({ functionDeclarations: summarizeTools(t.functionDeclarations) }))
            : summarizeTools(b.tools)
    }
    return b
}
const lastRequest = () => {
    const r = seen.at(-1)!
    return mask({ path: r.path, headers: r.headers, body: summarizeBody(r.body) })
}

/** Turns a failure into { reason, status, message } (key masked) */
const attempt = async (f: () => Promise<unknown>) => {
    try {
        const v = await f()
        return { ok: true, value: v }
    } catch (e) {
        return e instanceof AiChatError
            ? { ok: false, reason: e.reason, status: e.status, message: e.message }
            : { ok: false, unexpected: String(e) }
    }
}

/** One round trip of a tool-calling conversation */
const converse = async (adapter: AiAdapterName, extra: Partial<AiAdapterConfig> = {}) => {
    const chat: AiChat = ProviderChat(configOf(adapter, extra))
    const messages: AiMessage[] = [{ role: "user", parts: [{ type: "text", text: "Which park tables are there?" }] }]
    const first = await chat(request(adapter, messages))
    const firstRequest = lastRequest()
    messages.push(first.message)
    const results: AiPart[] = []
    for (const p of first.message.parts) {
        if (p.type !== "tool_call") { continue }
        const tool = AiToolByName(p.name)
        const outcome = tool
            ? await RunAiTool(tool, toolCtx, p.input)
            : { ok: false as const, error: { status: 400, reason: "unknown_tool", message: `No tool named ${p.name}.` } }
        results.push(ToolResultPart(p, outcome))
    }
    messages.push({ role: "user", parts: results })
    const second = await chat(request(adapter, messages))
    const secondRequest = lastRequest()
    return { messages, first, second, firstRequest, secondRequest }
}

const result: Record<string, unknown> = {}
try {
    // ---- 1. One round trip of a tool-calling conversation (four providers) ----
    const conversations: Record<string, Awaited<ReturnType<typeof converse>>> = {}
    for (const adapter of ["anthropic", "openai", "gemini", "openai_compat"] as const) {
        const c = await converse(adapter)
        conversations[adapter] = c
        result[`01 round trip: ${adapter}`] = mask({
            "first request": c.firstRequest,
            "first reply (neutral form)": c.first,
            "tool result (neutral form)": c.messages[2],
            "second request": c.secondRequest,
            "second reply (neutral form)": c.second,
        })
    }

    // ---- 2. Headers for direct-from-browser calls ----
    const headerNames = async (adapter: AiAdapterName, browser: boolean) => {
        await ProviderChat(configOf(adapter, { browser }))(request(adapter, [{ role: "user", parts: [{ type: "text", text: "hi" }] }]))
        return Object.keys(seen.at(-1)!.headers).sort()
    }
    const geminiBrowser = await headerNames("gemini", true)
    result["02 headers for direct browser calls"] = {
        "anthropic (browser)": await headerNames("anthropic", true),
        "anthropic (relay)": await headerNames("anthropic", false),
        "openai (browser)": await headerNames("openai", true),
        "gemini (browser)": geminiBrowser,
        "gemini sends only x-goog-api-key and content-type": geminiBrowser.every(h => ["x-goog-api-key", "content-type"].includes(h)),
        "openai_compat (browser) does not send": await attempt(() => ProviderChat(configOf("openai_compat", { browser: true }))(request("openai_compat", []))),
        "openai_compat has no baseUrl": await attempt(() => ProviderChat(configOf("openai_compat", { baseUrl: null }))(request("openai_compat", []))),
    }

    // ---- 3. Reasoning data is returned only for the provider it came from ----
    // Sending an Anthropic conversation (with thinking) to Gemini or OpenAI drops the thinking
    await ProviderChat(configOf("gemini"))(request("gemini", conversations.anthropic.messages))
    const toGemini = seen.at(-1)!.body
    await ProviderChat(configOf("openai"))(request("openai", conversations.anthropic.messages))
    const toOpenAi = seen.at(-1)!.body
    result["03 other providers' opaque is dropped"] = {
        "no thinking in the request to gemini": !JSON.stringify(toGemini).includes("sig-anthropic-1"),
        "contents sent to gemini": mask(toGemini.contents),
        "no thinking in the request to openai": !JSON.stringify(toOpenAi).includes("sig-anthropic-1"),
        "input sent to openai": mask(toOpenAi.input),
    }

    // ---- 4. Stop reasons ----
    const hi: AiMessage[] = [{ role: "user", parts: [{ type: "text", text: "hi" }] }]
    const stops: Record<string, unknown> = {}
    for (const m of ["refusal", "max_tokens"] as const) {
        mode = m
        for (const adapter of ["anthropic", "openai", "gemini", "openai_compat"] as const) {
            const r = await ProviderChat(configOf(adapter))(request(adapter, hi))
            stops[`${m}: ${adapter}`] = { stop: r.stop, parts: r.message.parts }
        }
    }
    mode = "ok"
    result["04 stop reasons"] = stops

    // ---- 5. Failure kinds (failure messages never contain the key) ----
    const failures: Record<string, unknown> = {}
    mode = "unauthorized"
    for (const adapter of ["anthropic", "openai", "gemini", "openai_compat"] as const) {
        failures[`wrong key: ${adapter}`] = await attempt(() => ProviderChat(configOf(adapter, adapter === "openai_compat" ? { apiKey: SECRET } : {}))(request(adapter, hi)))
    }
    mode = "gemini_bad_key"
    failures["wrong key: gemini (400 API_KEY_INVALID)"] = await attempt(() => ProviderChat(configOf("gemini"))(request("gemini", hi)))
    mode = "rate_limited"
    failures["rate limit: openai"] = await attempt(() => ProviderChat(configOf("openai"))(request("openai", hi)))
    mode = "too_long"
    for (const adapter of ["anthropic", "openai", "gemini", "openai_compat"] as AiAdapterName[]) {
        failures[`too long: ${adapter}`] = await attempt(() => ProviderChat(configOf(adapter, adapter === "openai_compat" ? { apiKey: SECRET } : {}))(request(adapter, hi)))
    }
    mode = "server_error"
    failures["500 (body is HTML): anthropic"] = await attempt(() => ProviderChat(configOf("anthropic"))(request("anthropic", hi)))
    mode = "not_json"
    failures["200 but not JSON: gemini"] = await attempt(() => ProviderChat(configOf("gemini"))(request("gemini", hi)))
    mode = "broken_args"
    failures["arguments are not JSON: openai"] = await attempt(() => ProviderChat(configOf("openai"))(request("openai", hi)))
    mode = "slow"
    failures["timeout (200ms): anthropic"] = await attempt(() => ProviderChat(configOf("anthropic", { timeoutMs: 200 }))(request("anthropic", hi)))
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    failures["abort (the caller's signal): openai"] = await attempt(() => ProviderChat(configOf("openai"))(request("openai", hi), controller.signal))
    mode = "ok"
    // A port that was just closed (unreachable)
    const closed = http.createServer()
    await new Promise<void>(r => closed.listen(0, "127.0.0.1", r))
    const closedPort = (closed.address() as AddressInfo).port
    await new Promise<void>(r => closed.close(() => r()))
    failures["unreachable: gemini"] = await attempt(() => ProviderChat(configOf("gemini", { baseUrl: `http://127.0.0.1:${closedPort}` }))(request("gemini", hi)))
    result["05 failure classification"] = failures

    // ---- 6. The key never appears in output (request header values were masked as <KEY> when recorded; here we check the unmasked failure messages and replies) ----
    result["06 no key in failure messages or replies"] = !JSON.stringify({ failures, stops, conversations: Object.values(conversations).map(c => [c.first, c.second]) }).includes(SECRET)

    // ---- 7. Ids assigned to calls without an id do not collide within a conversation; the models/ prefix of Gemini model names ----
    const turn = (n: number): AiChatRequest => ({ system: "", messages: Array.from({ length: n }, () => ({ role: "user" as const, parts: [{ type: "text" as const, text: "q" }] })), tools: [], model: "m" })
    const idsOf = (r: { message: AiMessage }) => r.message.parts.flatMap(p => p.type === "tool_call" ? [p.id] : [])
    const compatReply = { choices: [{ message: { content: null, tool_calls: [{ function: { name: "a", arguments: "{}" } }, { function: { name: "b", arguments: {} } }] }, finish_reason: "stop" }] }
    const geminiReply = { candidates: [{ content: { parts: [{ functionCall: { name: "a", args: {} } }, { functionCall: { name: "b", args: {} } }] }, finishReason: "STOP" }] }
    const localIds = {
        openai_compat: [1, 3].map(n => idsOf(OpenAiCompatAdapter.parseResponse(compatReply, turn(n)))),
        gemini: [1, 3].map(n => idsOf(GeminiAdapter.parseResponse(geminiReply, turn(n)))),
    }
    result["07 assigned ids and model names"] = {
        ids: localIds,
        ids_unique: Object.values(localIds).every(t => new Set(t.flat()).size === t.flat().length),
        gemini_models_prefix: GeminiAdapter.buildRequest({ adapter: "gemini", apiKey: "k" }, { ...turn(1), model: "models/gemini-x" }).url,
    }

    compareGolden(GOLDEN_PATH, result)
} finally {
    server.close()
}
process.exit(0)
