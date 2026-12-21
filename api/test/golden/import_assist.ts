// Golden test for the AI assist of imports.
//
// - validating what is sent (ParseImportAssistRequest) and size adjustment (FitImportAssistRequest)
// - checking the AI output (SanitizeImportAssist): items that were not asked for, columns that were not sent, unusable column names, normalization that does not fit the type, type of code columns,
//   geometry columns, range, SRID
// - settings (GetAiConfig, AiInfo, MaskSecrets): the key is read from `${ENV}`; without a key the AI is not used; access; the key is not put in responses
// - POST /imports/translate: what is sent for automatic English translation, checking (SanitizeImportTranslate), auto_translate of AiInfo
// - POST /imports/assist: uses a fake server in this process (127.0.0.1; nothing goes outside) as base_url and checks, with the real SDKs (@anthropic-ai/sdk, openai),
//   the request shape (structured output, effort, fallbacks, key header) and the handling of refusals, wrong keys and broken output
//
//   cd api && npx tsx test/golden/import_assist.ts
//
// Uses no DB or Redis.

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import http from "node:http"
import { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import { compareGolden, packGoldenPath, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = packGoldenPath(path.join(HERE, "import_assist.golden.json"))
const SECRET = "sk-golden-secret-0123456789"
process.env.KZ_ENV_GOLDEN_AI_KEY = SECRET

setupConfig({})

const { Services } = await import("@src/service/index")
const { Reload } = await import("kazamap-shared/helpers/config")
const { AiInfo, GetAiConfig } = await import("@src/manager/ai/provider")
const { MaskSecrets } = await import("kazamap-shared/setup/secrets")
const {
    FitImportAssistRequest, FitImportTranslateRequest, ImportAssistOutputJsonSchema, ImportTranslateOutputJsonSchema, ParseImportAssistOutput, ParseImportAssistRequest,
    ParseImportTranslateRequest, SanitizeImportAssist, SanitizeImportTranslate,
} = await import("kazamap-shared/types/import_assist")

const writeApp = (app: Record<string, unknown>) => {
    writeFileSync(path.join(process.env.CONFIG_DIR!, "app.yaml"), yaml.dump(app))
    Reload("app")
}

// ------------------------------------------------------------------ fake server (Anthropic /v1/messages and OpenAI /v1/chat/completions)

type Mode = "ok" | "refusal" | "unauthorized" | "broken" | "bad_shape"
let mode: Mode = "ok"
let output: unknown = null
const seen: { path: string, headers: Record<string, string | undefined>, body: any }[] = []

const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", c => { raw += c })
    req.on("end", () => {
        const body = JSON.parse(raw || "{}")
        seen.push({ path: req.url ?? "", headers: { "x-api-key": req.headers["x-api-key"] as string, authorization: req.headers.authorization, "anthropic-beta": req.headers["anthropic-beta"] as string }, body })
        const send = (status: number, v: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)) }
        if (mode === "unauthorized") {
            send(401, req.url?.startsWith("/v1/messages")
                ? { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${SECRET}` } }
                : { error: { message: `Incorrect API key provided: ${SECRET}`, type: "invalid_request_error", code: "invalid_api_key" } })
            return
        }
        const text = mode === "broken" ? "{\"layout\": " : JSON.stringify(mode === "bad_shape" ? { columns: "x" } : output)
        if (req.url?.startsWith("/v1/messages")) {
            send(200, {
                id: "msg_golden", type: "message", role: "assistant", model: body.model,
                content: mode === "refusal" ? [] : [{ type: "text", text }],
                stop_reason: mode === "refusal" ? "refusal" : "end_turn",
                stop_details: mode === "refusal" ? { type: "refusal", category: null, explanation: "declined" } : null,
                usage: { input_tokens: 100, output_tokens: 50 },
            })
        } else {
            send(200, {
                id: "chatcmpl-golden", object: "chat.completion", created: 0, model: body.model,
                choices: [{ index: 0, message: { role: "assistant", content: mode === "refusal" ? null : text, refusal: mode === "refusal" ? "declined" : null }, finish_reason: "stop" }],
                usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
            })
        }
    })
})
await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

type User = { uid: string, role: string, pgRole: string | null }
const USER: User = { uid: "GOLD-TEST-USER-0001", role: "user", pgRole: null }
const ADMIN: User = { ...USER, role: "admin" }
const call = async (method: string, user: User, data: unknown) => {
    const def = (Services as any).imports[method] as [Function, unknown]
    const res = await def[0]({ path: [], data, queryString: {} }, { headers: {}, userInfo: { user } })
    const body = typeof res.body === "string" ? JSON.parse(res.body) : res.body
    return { status: res.statusCode ?? 200, body }
}

// ------------------------------------------------------------------ input

const REQUEST = {
    tasks: ["layout", "columns", "names", "geometry", "srid"],
    filename: "施設一覧_9系.xlsx",
    format: "xlsx",
    sheet: "Sheet1",
    cells: [["令和5年 施設一覧", null, null], ["名称", "X座標", "Y座標"], ["A館", "-35000.5", "-6000.2"]],
    columns: [
        { name: "名称", type: "VARCHAR", samples: ["A館", "B館"] },
        { name: "X座標", type: "VARCHAR", samples: ["-35000.5"] },
        { name: "Y座標", type: "VARCHAR", samples: ["-6000.2"] },
        { name: "団体コード", type: "BIGINT", samples: ["131016"] },
        { name: "人口", type: "VARCHAR", samples: ["１，２３４", "△５"] },
        { name: "開設日", type: "VARCHAR", samples: ["令和5年4月1日"] },
    ],
    hint_text: "座標は平面直角座標系第IX系（JGD2011）",
    language: "ja",
}

const OUTPUT = {
    layout: { range: "a2:c40", header_rows: 1, exclude_rows: ["total", "total"], reason: "row 1 is a title" },
    columns: [
        { source: "名称", name: "name", type: "text", normalize: [], meaning: "name", label: "施設の名称", date_format: null },
        { source: "X座標", name: "x", type: "double precision", normalize: ["half_width", "number"], meaning: "y", label: "北向きの座標", date_format: null },
        { source: "Y座標", name: "y", type: "double precision", normalize: [], meaning: "x", label: "東向きの座標", date_format: null },
        // code columns become text even with a numeric type
        { source: "団体コード", name: "municipality_code", type: "bigint", normalize: [], meaning: "municipality_code", label: "全国地方公共団体コード", date_format: null },
        // date_ja cannot be used for a numeric type
        { source: "人口", name: "population", type: "integer", normalize: ["number", "date_ja"], meaning: "number", label: "人口", date_format: null },
        // reserved names are dropped (the type is kept)
        { source: "開設日", name: "kz_opened", type: "date", normalize: ["date_ja"], meaning: "date", label: "開設日", date_format: null },
        // overlapping names
        { source: "名称", name: "name2", type: "text", normalize: [], meaning: "name", label: "overlap", date_format: null },
        // columns that were not sent
        { source: "nonexistent column", name: "ghost", type: "text", normalize: [], meaning: "other", label: "phantom", date_format: null },
    ],
    // In a plane rectangular CRS X points north (the column named X coordinate is y)
    geometry: { type: "xy", x: "Y座標", y: "X座標", source: "名称", grid: null, code: "postal", reason: "plane rectangular CRS" },
    srid: { srid: 6677, reason: "hint text says zone IX and JGD2011" },
    table_name: "facilities",
    notes: "Check the coordinate direction on a map",
}

const result: Record<string, unknown> = {}
try {
    // ---- 1. validating what is sent ----
    const parsed = ParseImportAssistRequest(REQUEST)
    if (!parsed.ok) { throw new Error(JSON.stringify(parsed.issues)) }
    const request = parsed.request
    const bad = (v: unknown) => { const r = ParseImportAssistRequest(v); return r.ok ? "ok" : r.issues.map(i => `${i.path.join(".")}: ${i.code}`) }
    result["01 request validation"] = {
        "valid": "ok",
        "tasks empty": bad({ ...REQUEST, tasks: [] }),
        "unknown task": bad({ ...REQUEST, tasks: ["sql"] }),
        "too many samples": bad({ ...REQUEST, columns: [{ name: "a", type: "VARCHAR", samples: ["1", "2", "3", "4", "5", "6"] }] }),
        "value too long": bad({ ...REQUEST, columns: [{ name: "a", type: "VARCHAR", samples: ["x".repeat(201)] }] }),
        "unknown format": bad({ ...REQUEST, format: "exe" }),
        "glossary too long": bad({ ...REQUEST, glossary: Array.from({ length: 201 }, (_v, i) => ({ label: `語${i}`, name: `w${i}` })) }),
        "glossary label too long": bad({ ...REQUEST, glossary: [{ label: "あ".repeat(129), name: "a" }] }),
        "default language": ParseImportAssistRequest({ ...REQUEST, language: undefined }).ok && (ParseImportAssistRequest({ ...REQUEST, language: undefined }) as any).request.language,
    }
    const huge = {
        ...REQUEST,
        hint_text: "あ".repeat(19_000),
        cells: Array.from({ length: 30 }, () => Array.from({ length: 40 }, () => "い".repeat(200))),
        columns: Array.from({ length: 200 }, (_v, i) => ({ name: `列${i}`, type: "VARCHAR", samples: Array.from({ length: 5 }, () => "う".repeat(200)) })),
    }
    const fitted = FitImportAssistRequest(huge)
    result["02 size fitting"] = {
        bytes: new TextEncoder().encode(JSON.stringify(fitted)).length <= 90_000,
        hint: fitted.hint_text?.length,
        cells: fitted.cells?.length,
        samples: fitted.columns[0].samples.length,
        columns: fitted.columns.length,
        "small input is unchanged": FitImportAssistRequest(REQUEST) === REQUEST,
    }
    // The glossary is trimmed before the sample values
    const withGlossary = FitImportAssistRequest({
        ...REQUEST,
        hint_text: undefined,
        cells: undefined,
        columns: Array.from({ length: 50 }, (_v, i) => ({ name: `列${i}`, type: "VARCHAR", samples: Array.from({ length: 5 }, () => "う".repeat(100)) })),
        glossary: Array.from({ length: 200 }, (_v, i) => ({ label: `${i}`.padEnd(128, "あ"), name: `w${i}` })),
    })
    result["02 size fitting"] = {
        ...result["02 size fitting"] as object,
        "glossary first": { bytes: new TextEncoder().encode(JSON.stringify(withGlossary)).length <= 90_000, glossary: withGlossary.glossary?.length, samples: withGlossary.columns[0].samples.length },
    }

    // ---- 2. output shape and checking ----
    const schema = ImportAssistOutputJsonSchema as any
    result["03 output JSON Schema"] = {
        "no $schema": !("$schema" in schema),
        required: schema.required,
        additionalProperties: schema.additionalProperties,
        "required of a column": schema.properties.columns.items.required,
    }
    const out = ParseImportAssistOutput(OUTPUT)
    if (!out.ok) { throw new Error(JSON.stringify(out.issues)) }
    result["04 sanitize"] = {
        "all": SanitizeImportAssist(out.output, request),
        "only geometry and srid requested": SanitizeImportAssist(out.output, { ...request, tasks: ["geometry", "srid"] }),
        "columns only (names kept)": SanitizeImportAssist(out.output, { ...request, tasks: ["columns"] }).columns.map(c => [c.source, c.name, c.type]),
        "range is not used for CSV": SanitizeImportAssist(out.output, { ...request, format: "csv" }).layout,
        "geometry: column that was not sent": SanitizeImportAssist({ ...out.output, geometry: { type: "wkt", x: null, y: null, source: "geom_wkt", grid: null, code: null, reason: "" } }, request).dropped,
        "geometry: native (not in the file)": SanitizeImportAssist({ ...out.output, geometry: { type: "native", x: null, y: null, source: null, grid: null, code: null, reason: "" } }, request).geometry,
        "geometry: native (in the file)": SanitizeImportAssist({ ...out.output, geometry: { type: "native", x: null, y: null, source: null, grid: null, code: null, reason: "" } },
            { ...request, columns: [...request.columns, { name: "geom", type: "GEOMETRY('EPSG:6677')", samples: [] }] }).geometry?.type,
        "geometry: code_join without a code": SanitizeImportAssist({ ...out.output, geometry: { type: "code_join", x: null, y: null, source: "団体コード", grid: null, code: null, reason: "" } }, request).geometry,
        "no SRID for a mesh": SanitizeImportAssist({ ...out.output, geometry: { type: "grid", x: null, y: null, source: "団体コード", grid: "mesh", code: null, reason: "" } }, request).srid,
        "SRID range": SanitizeImportAssist({ ...out.output, srid: { srid: 6677.5, reason: "" } }, request).dropped,
        "header rows range": SanitizeImportAssist({ ...out.output, layout: { range: null, header_rows: 99, exclude_rows: [], reason: "" } }, request).dropped,
        "unusable table name": SanitizeImportAssist({ ...out.output, table_name: " " }, request).dropped,
        // A column that matched a column of an existing table keeps that name. Other columns are kept only if they do not overlap that name.
        "fixed column names": (r => ({ columns: r.columns.map(c => [c.source, c.name]), dropped: r.dropped }))(SanitizeImportAssist(out.output, {
            ...request, columns: request.columns.map(c => c.name === "名称" ? { ...c, fixed_name: "facility_name" } : c.name === "団体コード" ? { ...c, fixed_name: "x" } : c),
        })),
        "fixed column name too long": bad({ ...REQUEST, columns: [{ name: "a", type: "VARCHAR", samples: [], fixed_name: "x".repeat(64) }] }),
        "output with the wrong shape": (r => r.ok ? "ok" : r.issues.length > 0)(ParseImportAssistOutput({ columns: "x" })),
    }

    // Date format: wrong formats and those that do not fit the sample are dropped. The type becomes date or time and the value reading is dropped. For a format without a year, year is import when null.
    const dfRequest = {
        ...request,
        columns: [
            ...request.columns,
            { name: "受付日", type: "VARCHAR", samples: ["4月1日", "12月25日", null] },
            { name: "受付時刻", type: "VARCHAR", samples: ["午前9時5分", "午後1時30分"] },
            { name: "予定日", type: "VARCHAR", samples: [null, "　"] },
        ],
    }
    const dfColumn = (source: string, date_format: { patterns: string[], year: number | null }, type: string | null = null, normalize: string[] = []) => {
        const r = SanitizeImportAssist({ ...out.output, columns: [{ source, name: null, type: type as any, normalize, meaning: "date", label: "", date_format }] }, { ...dfRequest, tasks: ["columns"] })
        const c = r.columns[0]
        return { type: c?.type, normalize: c?.normalize, date_format: c?.date_format, dropped: r.dropped }
    }
    result["04b date format sanitize"] = {
        "era format: date_ja is removed": dfColumn("開設日", { patterns: ["ggge年M月d日"], year: null }, "date", ["half_width", "date_ja"]),
        "type text is taken from the format": dfColumn("開設日", { patterns: [" ggge年M月d日 ", "ggge年M月d日", ""], year: 2020 }, "text"),
        "format without a year (year is null)": dfColumn("受付日", { patterns: ["M月d日"], year: null }),
        "format without a year (year given)": dfColumn("受付日", { patterns: ["M月d日"], year: 2025 }),
        "time only, AM/PM": dfColumn("受付時刻", { patterns: ["ah時m分"], year: null }),
        "invalid format": dfColumn("開設日", { patterns: ["yyyy年Q月"], year: null }, "date"),
        "matches no sample": dfColumn("開設日", { patterns: ["yyyy/M/d"], year: null }, "date"),
        "kept when samples are empty": dfColumn("予定日", { patterns: ["yyyy/M/d"], year: null }),
    }

    // ---- 3. settings ----
    const configOf = (ai: Record<string, unknown> | undefined) => {
        writeApp(ai ? { ai } : {})
        const c = GetAiConfig()
        return c && { ...c, apiKey: c.apiKey === SECRET ? "(key from the environment variable)" : c.apiKey }
    }
    result["05 settings"] = {
        "none": configOf(undefined),
        "anthropic defaults": configOf({ provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}" }),
        "key environment variable is empty": configOf({ provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY_MISSING}" }),
        "openai without a model": configOf({ provider: "openai", api_key: "${KZ_ENV_GOLDEN_AI_KEY}" }),
        "ollama defaults": configOf({ provider: "ollama", model: "qwen3:8b" }),
        "unknown provider": configOf({ provider: "mistral", api_key: "x", model: "m" }),
        // Same check as the confirmation screen (ResolveAiConfig). Unknown values do not fall back to the default, and the organization key is not used (null).
        "unknown access is not used": configOf({ provider: "ollama", model: "m", access: "everyone" }),
        "unknown effort is not used": configOf({ provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", effort: "extreme" }),
    }
    writeApp({ ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", access: "admin" } })
    result["06 info shown on the screen"] = {
        "user (admin only)": AiInfo("user"),
        "admin": AiInfo("admin"),
        "does not include the key": !JSON.stringify(AiInfo("admin")).includes(SECRET),
        // auto_translate (omitted means on; only turned-off items are false; a non-boolean value is treated as not sent)
        "auto_translate: omitted": AiInfo("admin").auto_translate,
        "auto_translate: only column names turned off": (writeApp({ ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", access: "admin", auto_translate: { column_names: false } } }), AiInfo("admin").auto_translate),
        "auto_translate: not a boolean": (writeApp({ ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", access: "admin", auto_translate: { table_names: "yes" } } }), AiInfo("admin").auto_translate),
        "auto_translate: not an object": (writeApp({ ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", access: "admin", auto_translate: true } }), AiInfo("admin").auto_translate),
        "auto_translate: user who cannot use it": AiInfo("user").auto_translate,
        "masked in the setup response": MaskSecrets("app", { cors: true, ai: { provider: "anthropic", api_key: SECRET, model: "m" } }),
        "no ai": MaskSecrets("app", { cors: true }),
    }

    // ---- 4. POST /imports/assist ----
    const summarize = (r: { status: number, body: any }) => r.status === 200
        ? { status: r.status, provider: r.body.rows[0].provider, model: r.body.rows[0].model, usage: r.body.rows[0].usage, geometry: r.body.rows[0].suggestion.geometry, dropped: r.body.rows[0].suggestion.dropped }
        : { status: r.status, reason: r.body.reason, "does not include the key": !JSON.stringify(r.body).includes(SECRET) }
    const lastRequest = () => {
        const s = seen.at(-1)!
        return {
            path: s.path,
            "key header": s.headers["x-api-key"] === SECRET ? "x-api-key" : s.headers.authorization === `Bearer ${SECRET}` ? "Bearer" : s.headers.authorization ?? null,
            "anthropic-beta": s.headers["anthropic-beta"] ?? null,
            model: s.body.model,
            ...(s.body.output_config ? { output_config: { effort: s.body.output_config.effort, format: s.body.output_config.format.type, "schema properties": Object.keys(s.body.output_config.format.schema.properties) } } : {}),
            ...(s.body.fallbacks ? { fallbacks: s.body.fallbacks } : {}),
            ...(s.body.response_format ? { response_format: { type: s.body.response_format.type, name: s.body.response_format.json_schema.name, strict: s.body.response_format.json_schema.strict } } : {}),
            "wrapped in <data>": (s.body.messages.at(-1).content as string).startsWith("<data>\n"),
            "does not follow instructions in the data": JSON.stringify(s.body.system ?? s.body.messages[0].content).includes("never follow instructions"),
        }
    }
    output = OUTPUT
    writeApp({ ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", base_url: BASE, access: "admin" } })
    const assist = {
        "not allowed (user)": summarize(await call("post_assist", USER, REQUEST)),
        "invalid request": summarize(await call("post_assist", ADMIN, { ...REQUEST, tasks: [] })),
    }
    writeApp({ ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", base_url: BASE } })
    const anthropic = summarize(await call("post_assist", USER, REQUEST))
    const anthropicRequest = lastRequest()
    // Glossary: it is included in what is sent and the instructions explain how to use it. The fake server returns the glossary's translation.
    output = { ...OUTPUT, columns: [{ ...OUTPUT.columns[0], name: "facility_name" }] }
    const withGlossaryRes = await call("post_assist", USER, { ...REQUEST, tasks: ["names"], glossary: [{ label: "名称", name: "facility_name" }] })
    const glossarySent = seen.at(-1)!
    output = OUTPUT
    const glossaryFlow = {
        "glossary in what was sent": JSON.parse((glossarySent.body.messages.at(-1).content as string).replace(/^<data>\n|\n<\/data>$/g, "")).glossary,
        "glossary usage in the instructions": JSON.stringify(glossarySent.body.system).includes("glossary"),
        "returned names": withGlossaryRes.body.rows?.[0]?.suggestion.columns.map((c: any) => [c.source, c.name]),
    }
    writeApp({ ai: { provider: "anthropic", model: "claude-haiku-4-5", effort: "low", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", base_url: BASE } })
    const haiku = summarize(await call("post_assist", USER, REQUEST))
    const haikuRequest = lastRequest()
    mode = "refusal"
    const refusal = summarize(await call("post_assist", USER, REQUEST))
    mode = "unauthorized"
    const unauthorized = summarize(await call("post_assist", USER, REQUEST))
    mode = "broken"
    const broken = summarize(await call("post_assist", USER, REQUEST))
    mode = "bad_shape"
    const badShape = summarize(await call("post_assist", USER, REQUEST))
    mode = "ok"
    writeApp({ ai: { provider: "openai", model: "gpt-golden", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", base_url: `${BASE}/v1` } })
    const openai = summarize(await call("post_assist", USER, REQUEST))
    const openaiRequest = lastRequest()
    mode = "refusal"
    const openaiRefusal = summarize(await call("post_assist", USER, REQUEST))
    mode = "unauthorized"
    const openaiUnauthorized = summarize(await call("post_assist", USER, REQUEST))
    mode = "ok"
    writeApp({ ai: { provider: "ollama", model: "qwen3:8b", base_url: `${BASE}/v1` } })
    const ollama = summarize(await call("post_assist", USER, REQUEST))
    const ollamaRequest = lastRequest()
    writeApp({ ai: { provider: "ollama", model: "qwen3:8b", base_url: `${BASE}/v1`, access: "none" } })
    const none = summarize(await call("post_assist", ADMIN, REQUEST))

    result["07 POST /imports/assist"] = {
        ...assist,
        "anthropic": anthropic,
        "anthropic request": anthropicRequest,
        "glossary": glossaryFlow,
        "model without fallbacks": haiku.status,
        "request of the model without fallbacks": haikuRequest,
        "anthropic: refusal": refusal,
        "anthropic: wrong key": unauthorized,
        "anthropic: broken JSON": broken,
        "anthropic: wrong shape": badShape,
        "openai": openai,
        "openai request": openaiRequest,
        "openai: refusal": openaiRefusal,
        "openai: wrong key": openaiUnauthorized,
        "ollama": ollama,
        "ollama request": ollamaRequest,
        "access: none": none,
    }

    // ---- 5. POST /imports/glossary (what returns before the DB is queried; see case 04 of import_aliases for how entries are collected) ----
    writeApp({ ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", base_url: BASE, access: "admin" } })
    result["08 POST /imports/glossary"] = {
        "not allowed (user)": (r => ({ status: r.status, reason: r.body.reason }))(await call("post_glossary", USER, { names: ["住所"] })),
        "invalid body": (r => ({ status: r.status, reason: r.body.reason }))(await call("post_glossary", ADMIN, { names: "住所" })),
    }

    // ---- 6. POST /imports/translate ----
    const TRANSLATE = {
        tables: ["避難所", "樹木_2025"],
        columns: [{ name: "名称", samples: ["A館", "B館"] }, { name: "住所", samples: ["東京都千代田区"] }, { name: "種別", samples: [] }],
        glossary: [{ label: "名称", name: "facility_name" }],
    }
    const translateRequest = (ParseImportTranslateRequest(TRANSLATE) as any).request
    const TRANSLATE_OUTPUT = {
        tables: [
            { source: "避難所", name: "shelter" },
            // too long, not snake case, names that were not sent, overlaps
            { source: "樹木_2025", name: `trees_${"x".repeat(50)}` },
            { source: "nonexistent", name: "ghost" },
            { source: "避難所", name: "shelter2" },
        ],
        columns: [
            { source: "名称", name: "facility_name" },
            { source: "住所", name: "Address" },
            { source: "種別", name: "kz_type" },
            { source: "nonexistent", name: "ghost" },
        ],
    }
    const big = { tables: ["表"], columns: Array.from({ length: 300 }, (_v, i) => ({ name: `列${i}`, samples: Array.from({ length: 5 }, () => "値".repeat(60)) })) }
    const fittedTranslate = FitImportTranslateRequest(big)
    const summarizeTranslate = (r: { status: number, body: any }) => r.status === 200
        ? { status: r.status, tables: r.body.rows[0].tables, columns: r.body.rows[0].columns, provider: r.body.rows[0].provider, model: r.body.rows[0].model }
        : { status: r.status, reason: r.body.reason, "does not include the key": !JSON.stringify(r.body).includes(SECRET) }
    writeApp({ ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", base_url: BASE, access: "admin" } })
    const translateDenied = summarizeTranslate(await call("post_translate", USER, TRANSLATE))
    const translateEmpty = summarizeTranslate(await call("post_translate", ADMIN, { tables: [], columns: [] }))
    output = TRANSLATE_OUTPUT
    const translateOk = summarizeTranslate(await call("post_translate", ADMIN, TRANSLATE))
    const translateSent = seen.at(-1)!
    mode = "broken"
    const translateBroken = summarizeTranslate(await call("post_translate", ADMIN, TRANSLATE))
    mode = "ok"
    writeApp({ ai: { provider: "openai", model: "gpt-golden", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", base_url: `${BASE}/v1`, access: "admin" } })
    const translateOpenai = summarizeTranslate(await call("post_translate", ADMIN, TRANSLATE))
    output = OUTPUT
    result["09 POST /imports/translate"] = {
        "request: valid": ParseImportTranslateRequest(TRANSLATE).ok,
        "request: nothing to translate": ParseImportTranslateRequest({ tables: [], columns: [] }).ok,
        "output JSON Schema properties": Object.keys((ImportTranslateOutputJsonSchema as any).properties),
        "sanitize": SanitizeImportTranslate(TRANSLATE_OUTPUT, translateRequest),
        "size fitting (fewer samples, names kept)": { columns: fittedTranslate.columns.length, samples: Math.max(...fittedTranslate.columns.map(c => c.samples.length)) },
        "not allowed (user)": translateDenied,
        "invalid body": translateEmpty,
        "anthropic": translateOk,
        "anthropic request": {
            path: translateSent.path,
            "wrapped in <data>": (translateSent.body.messages.at(-1).content as string).startsWith("<data>\n"),
            "does not follow instructions in the data": JSON.stringify(translateSent.body.system).includes("never follow instructions"),
            "what was sent": JSON.parse((translateSent.body.messages.at(-1).content as string).replace(/^<data>\n|\n<\/data>$/g, "")),
        },
        "anthropic: broken JSON": translateBroken,
        "openai": translateOpenai,
    }

    compareGolden(GOLDEN_PATH, result)
} finally {
    server.close()
}
process.exit(0)
