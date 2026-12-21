// Golden test for the organization-key relay (POST /ai/messages, GET /ai/info).
//
// Points ai.base_url in app.yaml at a fake server in this process (127.0.0.1, never leaves the machine) and calls the service functions directly, without the router.
// - Endpoint settings: both are role user + denyApiKey (not callable with an API key; denyApiKey itself is covered by the api_keys golden)
// - GET /ai/info: no ai, usable, ai.access, ai.user_key.access, gemini (the relay works but the import AI assist does not)
// - POST /ai/messages: for the four providers, destination, headers, body (model and effort come from the settings) and reply. Users who may not call get 403; a bad body shape gets 400
//   (sending model, empty messages, opaque data from a provider other than the destination). Opaque data from other providers is dropped before sending
// - Failures: bad key (502), rate limit (429), timeout (504). The key appears in no failure message, reply or audit log
// - Audit log ([AI_AUDIT]): who, role, provider, model, token counts (the reason for failures). The body is never logged
//
//   cd api && npx tsx test/golden/ai_relay.ts
//
// No DB or Redis.

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import http from "node:http"
import { AddressInfo } from "node:net"
import { Writable } from "node:stream"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import { captureAuditLogs, compareGolden, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "ai_relay.golden.json")
const SECRET = "sk-golden-relay-secret-0123456789"
process.env.KZ_ENV_GOLDEN_RELAY_KEY = SECRET

setupConfig({})

const { Services } = await import("@src/service/index")
const { Reload } = await import("kazamap-shared/helpers/config")
const { AI_RELAY_MAX_BODY_BYTES } = await import("kazamap-shared/types/ai")

const writeApp = (app: Record<string, unknown>) => {
    writeFileSync(path.join(process.env.CONFIG_DIR!, "app.yaml"), yaml.dump(app))
    Reload("app")
}

// ------------------------------------------------------------------ Fake server

type Mode = "ok" | "tool_call" | "unauthorized" | "rate_limited" | "slow"
let mode: Mode = "ok"
const seen: { path: string, headers: Record<string, string>, body: any }[] = []

/** Headers that node's fetch adds by itself (not added by the adapter, so not checked) */
const FETCH_DEFAULT_HEADERS = ["host", "connection", "content-length", "user-agent", "accept", "accept-language", "accept-encoding", "sec-fetch-mode"]
const mask = <T>(v: T): T => JSON.parse(JSON.stringify(v).split(SECRET).join("<KEY>"))

const replyOf = (url: string, body: any) => {
    if (url.startsWith("/v1/messages")) {
        return {
            id: "msg_1", type: "message", role: "assistant", model: body.model,
            content: [{ type: "thinking", thinking: "short", signature: "sig-1" }, { type: "text", text: "hello from anthropic" }],
            stop_reason: "end_turn", usage: { input_tokens: 120, output_tokens: 12 },
        }
    }
    if (url.startsWith("/v1/responses")) {
        return {
            id: "resp_1", object: "response", status: "completed", model: body.model,
            output: [
                { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc-1" },
                { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello from openai" }] },
            ],
            usage: { input_tokens: 130, output_tokens: 13 },
        }
    }
    if (url.startsWith("/v1beta/")) {
        return {
            candidates: [{ content: { role: "model", parts: [{ text: "hello from gemini", thoughtSignature: "gsig-1" }] }, finishReason: "STOP" }],
            modelVersion: "gemini-golden-pro", usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 14 },
        }
    }
    return {
        id: "chatcmpl-1", object: "chat.completion", model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "hello from ollama" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 150, completion_tokens: 15 },
    }
}

const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", c => { raw += c })
    req.on("end", () => {
        const body = JSON.parse(raw || "{}")
        const headers = Object.fromEntries(Object.entries(req.headers)
            .filter(([k]) => !FETCH_DEFAULT_HEADERS.includes(k))
            .map(([k, v]) => [k, String(v)]))
        seen.push({ path: req.url ?? "", headers, body })
        const send = (status: number, v: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)) }
        if (mode === "unauthorized") { send(401, { error: { message: `invalid api key ${SECRET}` } }); return }
        if (mode === "rate_limited") { send(429, { error: { message: "rate limited" } }); return }
        if (mode === "tool_call") {
            send(200, {
                id: "msg_2", type: "message", role: "assistant", model: body.model,
                content: [{ type: "tool_use", id: "toolu_9", name: "run_query", input: { sql: "select 1" } }],
                stop_reason: "tool_use", usage: { input_tokens: 300, output_tokens: 30 },
            })
            return
        }
        if (mode === "slow") { setTimeout(() => send(200, replyOf(req.url ?? "", body)), 1000); return }
        send(200, replyOf(req.url ?? "", body))
    })
})
await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

// ------------------------------------------------------------------ Calls

const USER = { isApi: false, role: "user", uid: "GOLD-AIRL-USER-0001", pgRole: "kz_reader" }
const ADMIN = { isApi: false, role: "admin", uid: "GOLD-AIRL-ADMN-0001", pgRole: "kz_admin" }

const call = async (method: string, user: unknown, data: unknown = {}) => {
    const r = await RunService((Services as any).ai[method], { path: [], data, queryString: {} }, { headers: {}, userInfo: { user } })
    const body = r.body as any
    return body?.position ? { status: r.statusCode, reason: body.reason, ...(body.message ? { message: body.message } : {}), ...(body.detail ? { detail: body.detail } : {}) }
        : { status: r.statusCode, rows: body?.rows }
}
const info = async (user: unknown) => (await call("get_info", user)).rows?.[0]

const aiOf = (provider: string, extra: Record<string, unknown> = {}) => ({
    provider,
    ...(provider === "ollama" ? {} : { api_key: "${KZ_ENV_GOLDEN_RELAY_KEY}" }),
    model: { anthropic: "claude-opus-5-5", openai: "gpt-golden", gemini: "gemini-golden-pro", ollama: "qwen3:8b" }[provider],
    base_url: ["openai", "ollama"].includes(provider) ? `${BASE}/v1` : BASE,
    ...extra,
})

const TOOL = { name: "list_tables", description: "List tables.", inputSchema: { type: "object", properties: { search: { type: "string" } } } }
const relayBody = (extra: Record<string, unknown> = {}) => ({
    system: "You are the kazamap assistant.",
    messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
    tools: [TOOL],
    maxTokens: 256,
    ...extra,
})
/** A conversation containing earlier replies (opaque data from the destination provider and from other providers) */
const withOpaque = (opaque: unknown[]) => relayBody({
    messages: [
        { role: "user", parts: [{ type: "text", text: "hi" }] },
        { role: "assistant", parts: [...opaque, { type: "text", text: "hello" }] },
        { role: "user", parts: [{ type: "text", text: "again" }] },
    ],
})

const audit = captureAuditLogs()
const result: Record<string, unknown> = {}

try {
    // ---- 1. Endpoint settings ----
    result["01 endpoint settings"] = Object.fromEntries(["get_info", "post_messages"].map(m => [m, ((Services as any).ai[m] as [unknown, unknown])[1]]))

    // ---- 2. GET /ai/info ----
    const infos: Record<string, unknown> = {}
    writeApp({})
    infos["no ai"] = await info(USER)
    writeApp({ ai: aiOf("anthropic") })
    infos["anthropic"] = await info(USER)
    writeApp({ ai: aiOf("anthropic", { access: "admin" }) })
    infos["access: admin, as user"] = await info(USER)
    infos["access: admin, as admin"] = await info(ADMIN)
    writeApp({ ai: aiOf("anthropic", { user_key: { access: "none" } }) })
    infos["user_key.access: none"] = await info(USER)
    writeApp({ ai: { user_key: { access: "admin" } } })
    infos["no provider, user_key.access: admin, as user"] = await info(USER)
    infos["no provider, user_key.access: admin, as admin"] = await info(ADMIN)
    writeApp({ ai: { provider: "gemini", api_key: "${KZ_ENV_GOLDEN_RELAY_KEY}" } })
    infos["gemini without a model (unusable setting)"] = await info(USER)
    writeApp({ ai: aiOf("gemini") })
    infos["gemini"] = await info(USER)
    result["02 GET /ai/info"] = infos

    // gemini cannot be used for the import AI assist (ai in GET /imports/targets and POST /imports/assist)
    const { AiInfo } = await import("@src/manager/ai/provider")
    const assist = await RunService((Services as any).imports.post_assist, { path: [], data: {}, queryString: {} }, { headers: {}, userInfo: { user: USER } })
    result["03 import AI assist with gemini"] = { info: AiInfo("user"), assist: { status: assist.statusCode, reason: (assist.body as any)?.reason } }

    // ---- 4. One round trip with each of the four providers ----
    const relays: Record<string, unknown> = {}
    for (const provider of ["anthropic", "openai", "gemini", "ollama"]) {
        writeApp({ ai: aiOf(provider) })
        seen.length = 0
        const reply = await call("post_messages", USER, relayBody())
        relays[provider] = { sent: mask(seen.map(s => ({ path: s.path, headers: s.headers, model: s.body.model ?? null, effort: s.body.output_config?.effort ?? null }))), reply }
    }
    result["04 relay round trips"] = relays

    // ---- 5. Users who may not call; body shape ----
    const denied: Record<string, unknown> = {}
    writeApp({})
    denied["no ai"] = await call("post_messages", USER, relayBody())
    writeApp({ ai: aiOf("anthropic", { access: "admin" }) })
    denied["access: admin, as user"] = await call("post_messages", USER, relayBody())
    writeApp({ ai: aiOf("anthropic", { access: "none" }) })
    denied["access: none, as admin"] = await call("post_messages", ADMIN, relayBody())
    writeApp({ ai: aiOf("anthropic") })
    seen.length = 0
    denied["sending a model"] = await call("post_messages", USER, relayBody({ model: "claude-other" }))
    denied["empty messages"] = await call("post_messages", USER, relayBody({ messages: [] }))
    denied["unknown part"] = await call("post_messages", USER, relayBody({ messages: [{ role: "user", parts: [{ type: "image", url: "https://example.jp/a.png" }] }] }))
    denied["adding a type to a tool (server tool)"] = await call("post_messages", USER, relayBody({ tools: [{ ...TOOL, type: "web_search_20250305" }] }))
    denied["tool name of 129 characters"] = await call("post_messages", USER, relayBody({ tools: [{ ...TOOL, name: "t".repeat(129) }] }))
    denied["inputSchema is not an object"] = await call("post_messages", USER, relayBody({ tools: [{ ...TOOL, inputSchema: { type: "string" } }] }))
    denied["document in anthropic opaque"] = await call("post_messages", USER, withOpaque([
        { type: "opaque", provider: "anthropic", value: { type: "document", source: { type: "file", file_id: "file_1" } } },
    ]))
    denied["extra field in anthropic thinking"] = await call("post_messages", USER, withOpaque([
        { type: "opaque", provider: "anthropic", value: { type: "thinking", thinking: "x", signature: "s", cache_control: { type: "ephemeral" } } },
    ]))
    writeApp({ ai: aiOf("openai") })
    denied["item_reference in openai opaque"] = await call("post_messages", USER, withOpaque([
        { type: "opaque", provider: "openai", value: { type: "item_reference", id: "msg_stored_1" } },
    ]))
    denied["openai reasoning without encrypted_content"] = await call("post_messages", USER, withOpaque([
        { type: "opaque", provider: "openai", value: { type: "reasoning", id: "rs_stored_1", summary: [] } },
    ]))
    writeApp({ ai: aiOf("gemini") })
    denied["fileData in gemini opaque"] = await call("post_messages", USER, withOpaque([
        { type: "opaque", provider: "gemini", value: { part: { thought: true, fileData: { fileUri: "https://generativelanguage.googleapis.com/v1beta/files/f1" } } } },
    ]))
    denied["nothing was sent"] = seen.length === 0
    result["05 users who cannot use it, and body shape"] = denied

    // ---- 6. Allowed opaque data is sent; opaque data from other providers is dropped ----
    const passed: Record<string, unknown> = {}
    const OTHER = { type: "opaque", provider: "openai", value: { type: "item_reference", id: "msg_stored_1" } }
    writeApp({ ai: aiOf("anthropic") })
    seen.length = 0
    passed["anthropic"] = {
        reply: (await call("post_messages", USER, withOpaque([{ type: "opaque", provider: "anthropic", value: { type: "thinking", thinking: "t", signature: "s" } }, OTHER]))).status,
        assistant: seen[0]?.body.messages?.[1]?.content,
    }
    writeApp({ ai: aiOf("openai") })
    seen.length = 0
    passed["openai"] = {
        reply: (await call("post_messages", USER, withOpaque([{ type: "opaque", provider: "openai", value: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e" } }, { ...OTHER, provider: "anthropic", value: { type: "document" } }]))).status,
        input: seen[0]?.body.input,
    }
    writeApp({ ai: aiOf("gemini") })
    seen.length = 0
    passed["gemini"] = {
        reply: (await call("post_messages", USER, withOpaque([{ type: "opaque", provider: "gemini", value: { thoughtSignature: "g" } }, OTHER]))).status,
        contents: seen[0]?.body.contents,
    }
    result["06 allowed opaque and other providers' opaque"] = passed

    // ---- 6b. Tool names in the audit log (only newly passed results, and the calls in the reply) ----
    writeApp({ ai: aiOf("anthropic") })
    mode = "tool_call"
    const toolRound = await call("post_messages", USER, relayBody({
        messages: [
            { role: "user", parts: [{ type: "text", text: "hi" }] },
            { role: "assistant", parts: [{ type: "tool_call", id: "a1", name: "list_tables", input: {} }] },
            { role: "user", parts: [{ type: "tool_result", id: "a1", name: "list_tables", output: { ok: true } }] },
            { role: "assistant", parts: [{ type: "tool_call", id: "b1", name: "get_rows", input: {} }, { type: "tool_call", id: "b2", name: "describe_table", input: {} }] },
            { role: "user", parts: [
                { type: "tool_result", id: "b1", name: "get_rows", output: { ok: true, value: { rows: [{ secret_value: "x" }] } } },
                { type: "tool_result", id: "b2", name: "describe_table", output: { ok: false, error: { reason: "invalid_input" } }, is_error: true },
            ] },
        ],
    }))
    mode = "ok"
    result["06b tool name round trip"] = { status: toolRound.status, stop: toolRound.rows?.[0]?.stop }

    // ---- 7. Failures ----
    const failures: Record<string, unknown> = {}
    writeApp({ ai: aiOf("anthropic") })
    mode = "unauthorized"
    failures["wrong key (passing a tool result): anthropic"] = await call("post_messages", USER, relayBody({
        messages: [
            { role: "user", parts: [{ type: "text", text: "hi" }] },
            { role: "assistant", parts: [{ type: "tool_call", id: "a1", name: "list_tables", input: {} }] },
            { role: "user", parts: [{ type: "tool_result", id: "a1", name: "list_tables", output: { ok: true } }] },
        ],
    }))
    failures["wrong key: anthropic"] = await call("post_messages", USER, relayBody())
    writeApp({ ai: aiOf("openai") })
    mode = "rate_limited"
    failures["rate limit: openai"] = await call("post_messages", USER, relayBody())
    writeApp({ ai: aiOf("gemini", { timeout_sec: 0.2 }) })
    mode = "slow"
    failures["timeout (timeout_sec: 0.2): gemini"] = await call("post_messages", USER, relayBody())
    mode = "ok"
    result["07 failures"] = failures

    // ---- 7b. When the browser abandons the request, the request to the provider is stopped too. The fake server replies after 1 second; the connection is cut at 200ms ----
    writeApp({ ai: aiOf("anthropic") })
    mode = "slow"
    seen.length = 0
    let written = false
    const sink: any = Object.assign(new Writable({ write(_c, _e, cb) { cb() } }), {
        status: () => sink, set: () => sink, cookie: () => sink, send: () => { written = true; return sink },
    })
    const started = Date.now()
    const pending = ((Services as any).ai.post_messages[0] as Function)({ path: [], data: relayBody(), queryString: {}, response: sink }, { headers: {}, userInfo: { user: USER } })
    setTimeout(() => sink.destroy(), 200)
    await pending
    result["07b stop when the connection drops"] = { not_written: !written, reached_provider: seen.length, "finished within 1 s": Date.now() - started < 900 }
    mode = "ok"

    // ---- 8. Audit log ----
    const audits = audit.take()
    result["08 audit log"] = audits

    // ---- 9. The key never appears in output (request header values were masked as <KEY> when recorded; here we check the unmasked responses and audit log) ----
    result["09 no key in responses or audit log"] = !JSON.stringify({ infos, relays, denied, passed, failures, audits }).includes(SECRET)
    result["09b no tool input or result values in the audit log"] = !JSON.stringify(audits).includes("secret_value") && !JSON.stringify(audits).includes("select 1")
    result["10 body size limit (bodyParser in app.ts)"] = AI_RELAY_MAX_BODY_BYTES

    compareGolden(GOLDEN_PATH, result)
} finally {
    server.close()
}
process.exit(0)
