// Golden test for the connection test of the AI settings (POST /setup/valid_ai).
//
// Points ai.base_url at a fake server in this process (127.0.0.1; nothing goes out) and calls the service functions directly, not through the router.
// - Model list (default; nothing is sent): requests (path, headers) of the 4 providers; whether the given model is in the list (ollama :latest, Gemini models/);
//   Anthropic deprecation schedule and effort support; strings not shaped like an id and other fields of the list are not returned
// - Failures: wrong key (401, 403, Gemini 400 API_KEY_INVALID -> ai_auth_failed), rate limit, no list endpoint (404, not JSON -> ai_list_unavailable),
//   timeout (10 s), not following redirects, the destination's error text is cut to 1 line and 500 characters, configuration errors (AI_ENV_NOT_SET with missing_env, AI_KEY_REQUIRED, etc.)
// - Sending once (send: true): the body sent (max_tokens, effort); only usage is returned (not the reply body); failures are codes
// - Endpoints: before setup guests can read the list, send is 403, and the stored marker is not restored. After setup guests get 401, admin gets the marker restored, and a marker whose destination changed is not restored
// - No key in responses or logs
// That API keys cannot call this is checked in section 10 of api_keys.ts (it goes through the router)
//
//   cd api && node ../plugin-api/gen.mjs --none && npx tsx test/golden/setup_ai.ts; node ../plugin-api/gen.mjs
//   (the base build is the one without packs)
//
// Does not use DB or Redis.

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import { compareGolden, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_ai.golden.json")
const SECRET = "sk-golden-valid-ai-secret-0123456789"
process.env.KZ_ENV_GOLDEN_VALID_AI_KEY = SECRET
delete process.env.KZ_ENV_GOLDEN_VALID_AI_MISSING

setupConfig({})

const { Services } = await import("@src/service/index")
const { MaskSecrets } = await import("kazamap-shared/setup/secrets")

const service = (Services as any).setup
const writeApp = (app: Record<string, unknown>) => writeFileSync(path.join(process.env.CONFIG_DIR!, "app.yaml"), yaml.dump(app))
const REDIS_YAML = path.join(process.env.CONFIG_DIR!, "redis.yaml")
/** IsConfigured: whether the db, app and redis yaml files are all present. */
const setConfigured = (configured: boolean) => configured ? writeFileSync(REDIS_YAML, yaml.dump({ host: "127.0.0.1" })) : rmSync(REDIS_YAML, { force: true })

// Collects logs (console.warn) to check that the key does not appear
const warns: string[] = []
const origWarn = console.warn
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")) }

// ------------------------------------------------------------------ fake server

type Mode = "ok" | "unauthorized" | "forbidden" | "gemini_key_invalid" | "rate_limited" | "not_found" | "html" | "slow" | "redirect" | "log_injection"
let mode: Mode = "ok"
const seen: { method: string, path: string, headers: Record<string, string>, body?: any }[] = []

const FETCH_DEFAULT_HEADERS = ["host", "connection", "content-length", "user-agent", "accept", "accept-language", "accept-encoding", "sec-fetch-mode"]
const mask = <T>(v: T): T => JSON.parse(JSON.stringify(v).split(SECRET).join("<KEY>"))

/** List response. Also mixes in ids that are not shaped like ids (whitespace, too long) and other fields (description). */
const listOf = (url: string) => {
    if (url.startsWith("/anthropic/v1/models")) {
        return {
            data: [
                { id: "claude-opus-5-5", type: "model", display_name: "Opus", lifecycle: "active", capabilities: { effort: { low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } } } },
                { id: "claude-old-4", type: "model", lifecycle: "deprecated", retires_at: "2026-12-01T00:00:00Z", capabilities: { effort: { low: { supported: true }, medium: { supported: true } } } },
                { id: "claude-low-only", type: "model", lifecycle: "active", capabilities: { effort: { low: { supported: true }, medium: { supported: false } } } },
                { id: "claude-no-caps", type: "model" },
                { id: "internal secret page <html>", type: "model" },
                { id: "x".repeat(300), type: "model" },
            ],
            has_more: false,
        }
    }
    if (url.startsWith("/v1beta/models")) {
        return {
            models: [
                { name: "models/gemini-golden-pro", supportedGenerationMethods: ["generateContent", "countTokens"], description: "internal description" },
                { name: "models/embedding-golden", supportedGenerationMethods: ["embedContent"] },
            ],
        }
    }
    if (url.startsWith("/ollama/v1/models")) {
        return { object: "list", data: [{ id: "qwen3:8b", object: "model", owned_by: "library" }, { id: "llama3.2:latest", object: "model", owned_by: "library" }] }
    }
    return { object: "list", data: [{ id: "gpt-golden", object: "model", owned_by: "openai" }, { id: "text-embedding-golden", object: "model", owned_by: "openai" }] }
}

const replyOf = (url: string, body: any) => {
    if (url.includes("/v1/messages")) {
        return { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "OK secret reply" }], stop_reason: "max_tokens", usage: { input_tokens: 11, output_tokens: 32 } }
    }
    if (url.includes("/v1/responses")) {
        return { id: "resp_1", object: "response", status: "completed", model: body.model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK secret reply" }] }], usage: { input_tokens: 12, output_tokens: 2 } }
    }
    if (url.includes(":generateContent")) {
        return { candidates: [{ content: { role: "model", parts: [{ text: "OK secret reply" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 13, candidatesTokenCount: 2 } }
    }
    return { id: "c1", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "OK secret reply" }, finish_reason: "stop" }], usage: { prompt_tokens: 14, completion_tokens: 2 } }
}

const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", c => { raw += c })
    req.on("end", () => {
        const url = req.url ?? ""
        const headers = Object.fromEntries(Object.entries(req.headers)
            .filter(([k]) => !FETCH_DEFAULT_HEADERS.includes(k))
            .map(([k, v]) => [k, String(v)]))
        const body = raw ? JSON.parse(raw) : undefined
        seen.push({ method: req.method ?? "", path: url, headers, ...(body ? { body } : {}) })
        const send = (status: number, v: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)) }
        if (mode === "unauthorized") { send(401, { error: { message: `invalid x-api-key ${SECRET}` } }); return }
        if (mode === "forbidden") { send(403, { error: { message: "permission denied" } }); return }
        if (mode === "gemini_key_invalid") { send(400, { error: { code: 400, message: "API key not valid", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }); return }
        if (mode === "rate_limited") { send(429, { error: { message: "rate limited" } }); return }
        if (mode === "not_found") { send(404, { error: { message: "no such route" } }); return }
        if (mode === "html") { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>internal admin page</html>"); return }
        // Redirect to the same server on another origin (localhost). If followed, a second request would arrive
        if (mode === "redirect" && !url.startsWith("/redirected")) { res.writeHead(302, { location: `http://localhost:${(server.address() as AddressInfo).port}/redirected` }); res.end(); return }
        if (mode === "log_injection") { send(500, { error: { message: `bad\n[CONFIG_AUDIT] forged line\r\n${"y".repeat(600)}` } }); return }
        if (mode === "slow") { setTimeout(() => send(200, listOf(url)), 11_000); return }
        send(200, req.method === "GET" ? listOf(url) : replyOf(url, body))
    })
})
await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

// ------------------------------------------------------------------ calls

const ADMIN = { isApi: false, role: "admin", uid: "GOLD-VAI-ADMN-0001", pgRole: "kz_admin" }
const USER = { isApi: false, role: "user", uid: "GOLD-VAI-USER-0001", pgRole: "kz_reader" }
/** A null user is a guest (a default argument takes effect for undefined, so pass null). */
const eventOf = (user: unknown) => ({ headers: {}, userInfo: user ? { user } : {} })
const GUEST = null

/** The ai section per provider (pointing at the fake server). */
const aiOf = (provider: string, extra: Record<string, unknown> = {}) => ({
    provider,
    ...(provider === "ollama" ? {} : { api_key: "${KZ_ENV_GOLDEN_VALID_AI_KEY}" }),
    model: { anthropic: "claude-opus-5-5", openai: "gpt-golden", gemini: "gemini-golden-pro", ollama: "qwen3:8b" }[provider],
    base_url: { anthropic: `${BASE}/anthropic`, openai: `${BASE}/openai/v1`, gemini: BASE, ollama: `${BASE}/ollama/v1` }[provider],
    ...extra,
})

const valid = async (data: unknown, user: unknown = ADMIN) => {
    const r = await RunService(service.post_valid_ai, { path: [], data, queryString: {} }, eventOf(user))
    return r.statusCode && r.statusCode !== 200 ? { http: r.statusCode } : r.body
}
/** Calls, and returns together with the requests that reached the fake server (the key is <KEY>). */
const withSeen = async (data: unknown, user: unknown = ADMIN) => {
    seen.length = 0
    const result = await valid(data, user)
    return { result, requests: mask(seen.splice(0)) }
}

const result: Record<string, unknown> = {}
const outputs: unknown[] = []
const keep = <T>(v: T): T => { outputs.push(v); return v }

try {
    // ---- 1. endpoint settings ----
    result["01 endpoint settings"] = (service.post_valid_ai as [unknown, unknown])[1]

    // ---- 2. model list (admin after setup) ----
    setConfigured(true)
    const lists: Record<string, unknown> = {}
    for (const provider of ["anthropic", "openai", "gemini", "ollama"]) {
        lists[provider] = keep(await withSeen(aiOf(provider)))
    }
    lists["anthropic, model omitted (default claude-opus-5-5)"] = keep(await valid(_.omit(aiOf("anthropic"), ["model"])))
    lists["anthropic, scheduled for deprecation"] = keep(await valid(aiOf("anthropic", { model: "claude-old-4" })))
    lists["anthropic, does not support the omitted effort (medium)"] = keep(await valid(aiOf("anthropic", { model: "claude-low-only" })))
    lists["anthropic, supports effort low"] = keep(await valid(aiOf("anthropic", { model: "claude-low-only", effort: "low" })))
    lists["anthropic, no capabilities in the list (unknown = no warning)"] = keep(await valid(aiOf("anthropic", { model: "claude-no-caps", effort: "max" })))
    lists["anthropic, model not in the list"] = keep(await valid(aiOf("anthropic", { model: "claude-typo" })))
    lists["gemini, model with the models/ prefix"] = keep(await valid(aiOf("gemini", { model: "models/gemini-golden-pro" })))
    lists["gemini, model unusable for generateContent"] = keep(await valid(aiOf("gemini", { model: "embedding-golden" })))
    lists["ollama, name without a tag (:latest is added)"] = keep(await valid(aiOf("ollama", { model: "llama3.2" })))
    lists["ollama, name without a tag (no :latest)"] = keep(await valid(aiOf("ollama", { model: "qwen3" })))
    result["02 model list"] = lists

    // ---- 3. failures ----
    const failures: Record<string, unknown> = {}
    for (const [label, m, provider] of [
        ["401", "unauthorized", "anthropic"], ["403", "forbidden", "openai"], ["gemini 400 API_KEY_INVALID", "gemini_key_invalid", "gemini"],
        ["429", "rate_limited", "openai"], ["404 (no list endpoint)", "not_found", "openai"], ["200 that is not JSON", "html", "ollama"],
    ] as const) {
        mode = m
        failures[label] = keep(await valid(aiOf(provider)))
    }
    mode = "redirect"
    failures["not carried over a redirect (anthropic x-api-key)"] = keep(await withSeen(aiOf("anthropic")))
    mode = "log_injection"
    failures["destination's error text (log is 1 line, 500 characters)"] = keep(await valid(aiOf("openai")))
    mode = "slow"
    const started = Date.now()
    failures["timeout"] = keep(await valid(aiOf("ollama")))
    failures["timeout, cut at 10 s"] = Date.now() - started < 11_000
    mode = "ok"
    failures["environment variable missing"] = keep(await valid(aiOf("openai", { api_key: "${KZ_ENV_GOLDEN_VALID_AI_MISSING}" })))
    failures["empty key"] = keep(await valid(aiOf("openai", { api_key: "" })))
    failures["empty model (openai)"] = keep(await valid(aiOf("openai", { model: "" })))
    failures["wrong provider"] = keep(await valid(aiOf("openai", { provider: "openia" })))
    failures["base_url is not http(s)"] = keep(await valid(aiOf("openai", { base_url: "file:///etc/passwd" })))
    failures["no provider"] = keep(await valid({ user_key: { access: "none" } }))
    failures["body is an array"] = keep(await valid([]))
    failures["send is not a boolean"] = keep(await valid({ ...aiOf("openai"), send: "yes" }))
    result["03 failures"] = failures

    // ---- 4. sending once ----
    const sends: Record<string, unknown> = {}
    for (const provider of ["anthropic", "openai", "gemini", "ollama"]) {
        sends[provider] = keep(await withSeen({ ...aiOf(provider, provider === "anthropic" ? { effort: "low" } : {}), send: true }))
    }
    mode = "unauthorized"
    sends["wrong key"] = keep(await valid({ ...aiOf("anthropic"), send: true }))
    mode = "ok"
    result["04 sending once"] = sends

    // ---- 5. endpoints: after setup ----
    writeApp({ ai: aiOf("openai", { api_key: SECRET }) })
    const masked = MaskSecrets("ai", aiOf("openai", { api_key: SECRET }))
    const after: Record<string, unknown> = {}
    after["marker (the shape of GET /setup/current)"] = masked
    after["guest"] = await valid(aiOf("openai"), GUEST)
    after["user"] = await valid(aiOf("openai"), USER)
    after["admin, marker as is (restores the current key)"] = keep(await withSeen(masked))
    after["admin, marker with base_url changed"] = keep(await withSeen({ ...masked, base_url: `${BASE}/ollama/v1` }))
    after["admin, marker with provider changed"] = keep(await withSeen({ ...masked, provider: "ollama" }))
    result["05 endpoint (after setup)"] = after

    // ---- 6. endpoints: before setup (open to guests) ----
    setConfigured(false)
    const before: Record<string, unknown> = {}
    before["guest, list"] = keep(await valid(aiOf("ollama"), GUEST))
    before["guest, send is 403 (nothing is sent)"] = await withSeen({ ...aiOf("ollama"), send: true }, GUEST)
    before["guest, marker is not restored"] = keep(await withSeen(masked, GUEST))
    result["06 endpoint (before setup)"] = before

    // ---- 7. the key does not appear in responses or logs ----
    result["07 no key in responses"] = !JSON.stringify(outputs).includes(SECRET)
    result["07 no reply body or other list fields in responses"] = !JSON.stringify(outputs).includes("secret reply") && !JSON.stringify(outputs).includes("internal")
    result["07 no key in logs"] = !warns.join("\n").includes(SECRET)
    result["07 logs (AI ones)"] = warns.filter(w => w.startsWith("[AI]")).map(w => w.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>").replace(/y{20,}/g, m => `<y × ${m.length}>`))
    result["07 no line breaks in the AI log lines"] = warns.filter(w => w.startsWith("[AI]")).every(w => !/[\r\n]/.test(w))

    compareGolden(GOLDEN_PATH, mask(JSON.parse(JSON.stringify(result).split(BASE).join("<BASE>"))))
} finally {
    console.warn = origWarn
    server.close()
}
process.exit(0)
