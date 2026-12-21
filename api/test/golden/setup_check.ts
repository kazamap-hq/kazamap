// Golden test for the first stage of the setup check (manager/setup/index.ts).
//
// - BuildSetupConfigs: when tile_server's db is not given, it reuses the api's db without system_schema, system_prefix and system_role.
//   When given, it is used. Other tile_server keys (redis, etc.) are kept. The body is not rewritten
// - BuildSetupConfigs (continued): when the admin user and app user are split, the owner role of the reused tile db is the api's owner role + _tile
// - CheckSetupConfigs: codes for inputs that fail before connecting (missing values, missing sections, system_schema public, missing system_schema). A missing section is NOT_DEFINED (tile_server may be absent).
//   When tile_server reuses the api's db, it does not connect (only a different DB is connected)
// - EffectiveOwnerRole: default of the owner role
// - ai: BuildSetupConfigs folds the ai in the body into the app's ai, and what is checked is the ai written in app.yaml (including one written directly in the app YAML).
//   CheckAiConfig checks only shape (provider, effort, access, user_key.access, draft.ttl_days, auto_translate, timeout_sec, wrong base_url, missing key, model, environment variable).
//   A plain api_key passes even in strict mode (it is written as ciphertext, so AI_KEY_PLAINTEXT was dropped). Defaults of ResolveAiConfig (the same decision as GetAiConfig)
// - public_url: absent in the first setup (initial) or empty -> app gets PUBLIC_URL_REQUIRED. May be absent in later saves. Wrong shapes are invalid_parameter in both
//
//   cd api && npx tsx test/golden/setup_check.ts
//
// Does not use DB or Redis (no input that would connect). Connection failures (DB_CONNECT_ERROR, etc.) are checked on the dev environment screens.

import path from "node:path"
import { fileURLToPath } from "node:url"
import _ from "ansuko"
import { compareGolden } from "./common"
import { BuildSetupConfigs, CheckSetupConfigs } from "@src/manager/setup"
import { EffectiveOwnerRole } from "kazamap-shared/helpers/owner_role"
import { ResolveAiConfig } from "@src/manager/ai/provider"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_check.golden.json")

const builtinDb = {
    host: "db",
    user: "kazamap",
    password: "kazamap_init",
    su_user: "kazamap",
    su_password: "kazamap_init",
    port: 5432,
    database: "kazamap",
    system_schema: "kazamap",
}

const externalDb = {
    host: "byo-db",
    user: "kz_app",
    password: "apppw",
    su_user: "byo_admin",
    su_password: "adminpw",
    port: 5432,
    database: "gis",
    system_schema: "kazamap_ab12cd",
}

const buildCases: [string, Record<string, unknown>][] = [
    ["default (empty tile_server) -> reuses the api db and drops the api-only keys", { db: builtinDb, tile_server: {} }],
    ["no tile_server", { db: { ...builtinDb, system_prefix: "kz_", system_role: "kazamap_system" } }],
    ["a different DB specified", { db: builtinDb, tile_server: { db: { host: "tile-db", user: "tile", database: "tiles", system_schema: "tiles" } } }],
    ["keys other than db (redis) are kept, db is reused", { db: builtinDb, tile_server: { redis: { host: "redis-tile2" } } }],
    ["admin user and app user split -> tile's owner role is the api's owner role + _tile", { db: externalDb }],
    ["split with system_role written -> that + _tile", { db: { ...externalDb, system_role: "kz_owner" } }],
]

// How ai is folded. Returns the app's ai and the ai that is checked
const aiBuildCases: [string, Record<string, unknown>][] = [
    ["folds the body's ai into app's ai", { app: { cors: true, tile_server_endpoint: "/tiles" }, ai: { provider: "ollama", model: "qwen2.5:7b" } }],
    ["the body's ai takes precedence over the ai in app's YAML", { app: { cors: true, tile_server_endpoint: "/tiles", ai: { provider: "openai", model: "x" } }, ai: { provider: "ollama", model: "qwen2.5:7b" } }],
    ["if the body's ai is empty, checks the ai in app's YAML", { app: { cors: true, tile_server_endpoint: "/tiles", ai: { provider: "openai", model: "x" } }, ai: {} }],
    ["no app -> checks the body's ai", { ai: { provider: "ollama", model: "qwen2.5:7b" } }],
]

// EffectiveOwnerRole (shared/helpers/owner_role.ts): default only when split (the same name as the schema). public is undefined
const ownerRoleCases: [string, Record<string, unknown>][] = [
    ["bundled (user = su_user)", builtinDb],
    ["split, schema with a hash", externalDb],
    ["split, system_role written", { ...externalDb, system_role: " kz_owner " }],
    ["split, public", { ...externalDb, system_schema: "public" }],
    ["split, no system_schema (default public)", _.omit(externalDb, ["system_schema"])],
    ["no su_user", { host: "db", user: "kazamap", database: "kazamap", system_schema: "kz" }],
]

const valid = {
    app: { cors: true, tile_server_endpoint: "/tiles" },
    auth: { type: "password" },
}

process.env.KZ_ENV_GOLDEN_AI_KEY = "golden-ai-key-from-env"
process.env.KZ_ENV_GOLDEN_AI_URL = "http://gpu01:11434/v1"
const strictDb = { ...builtinDb, sql_mode: "strict" }
const aiCheckCases: [string, Record<string, unknown>][] = [
    ["no ai -> true", { ...valid }],
    ["only user_key and draft (no provider) -> true", { ...valid, ai: { user_key: { access: "none" }, draft: { ttl_days: 3 } } }],
    ["anthropic, key from an environment variable, model omitted -> true", { ...valid, ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}" } }],
    ["ollama passes without a key", { ...valid, ai: { provider: "ollama", model: "qwen2.5:7b", base_url: "http://gpu01:11434/v1" } }],
    ["misspelled provider -> invalid_parameter", { ...valid, ai: { provider: "antropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}" } }],
    ["wrong effort -> invalid_parameter", { ...valid, ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", effort: "hihg" } }],
    ["wrong access -> invalid_parameter (does not fall back to user)", { ...valid, ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", access: "admn" } }],
    ["access is __proto__ -> invalid_parameter", { ...valid, ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", access: "__proto__" } }],
    ["wrong user_key.access -> invalid_parameter", { ...valid, ai: { user_key: { access: "everyone" } } }],
    ["draft.ttl_days is 0 -> invalid_parameter", { ...valid, ai: { draft: { ttl_days: 0 } } }],
    ["one of auto_translate omitted -> true", { ...valid, ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", auto_translate: { column_names: false } } }],
    ["auto_translate is not a boolean -> invalid_parameter", { ...valid, ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", auto_translate: { table_names: "no" } } }],
    ["auto_translate is not an object -> invalid_parameter", { ...valid, ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", auto_translate: false } }],
    ["timeout_sec is a string -> invalid_parameter", { ...valid, ai: { provider: "ollama", model: "m", timeout_sec: "60" } }],
    ["base_url is not http(s) -> invalid_parameter", { ...valid, ai: { provider: "ollama", model: "m", base_url: "file:///etc/passwd" } }],
    ["openai without model -> AI_MODEL_REQUIRED", { ...valid, ai: { provider: "openai", api_key: "${KZ_ENV_GOLDEN_AI_KEY}" } }],
    ["anthropic without a key -> AI_KEY_REQUIRED", { ...valid, ai: { provider: "anthropic" } }],
    ["the key's environment variable is missing -> AI_ENV_NOT_SET", { ...valid, ai: { provider: "gemini", model: "gemini-3.8-flash", api_key: "${KZ_ENV_GOLDEN_AI_MISSING}" } }],
    ["names not starting with KZ_ENV_ are not expanded -> AI_ENV_NOT_SET", { ...valid, ai: { provider: "openai", model: "x", api_key: "${OPENAI_API_KEY}" } }],
    ["also checks the ai written directly in app's YAML -> invalid_parameter", { ...valid, app: { ...valid.app, ai: { provider: "antropic" } } }],
    ["simple mode: plaintext key -> true", { ...valid, db: builtinDb, ai: { provider: "anthropic", api_key: "sk-plain" } }],
    ["strict mode: plaintext key -> true (written as ciphertext)", { ...valid, db: strictDb, ai: { provider: "anthropic", api_key: "sk-plain" } }],
    ["strict mode: name mixed with text -> true", { ...valid, db: strictDb, ai: { provider: "anthropic", api_key: "sk-${KZ_ENV_GOLDEN_AI_KEY}" } }],
    ["strict mode: environment variable only -> true", { ...valid, db: strictDb, ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}" } }],
    ["strict mode: plaintext key even without provider -> true", { ...valid, db: strictDb, ai: { api_key: "sk-plain" } }],
    ["strict mode: ollama without a key -> true", { ...valid, db: strictDb, ai: { provider: "ollama", model: "m" } }],
]

// Defaults of ResolveAiConfig (the same decision as GetAiConfig). The key is not output
const resolveCases: [string, unknown][] = [
    ["none", undefined],
    ["anthropic defaults (model, effort, access, timeout)", { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}" }],
    ["ollama default base_url", { provider: "ollama", model: "qwen2.5:7b" }],
    ["whitespace around model is dropped; whitespace only is the same as none", { provider: "openai", api_key: "k", model: "  " }],
    ["expands the environment variable in base_url", { provider: "openai", api_key: "k", model: "x", base_url: "${KZ_ENV_GOLDEN_AI_URL}" }],
]

const checkCases: [string, Record<string, unknown>, string?][] = [
    ["all sections missing", {}],
    ["no su_user in db, no host in redis", { ...valid, db: { host: "db", user: "kazamap", database: "kazamap" }, redis: { port: 6379 } }],
    ["no cors in app, unknown auth type", { app: { tile_server_endpoint: "/tiles" }, auth: { type: "ldap" } }],
    ["admin user and app user split, public -> db_system_schema_public", { ...valid, db: { ...externalDb, system_schema: "public" } }],
    ["public is rejected even when not split (also in upper case) -> db_system_schema_public", { ...valid, db: { ...builtinDb, system_schema: " Public " } }],
    ["no system_schema -> invalid_parameter (does not default to public)", { ...valid, db: _.omit(builtinDb, ["system_schema"]) }],
    ["$user -> db_system_schema_reserved (special in search_path)", { ...valid, db: { ...builtinDb, system_schema: "$user" } }],
    ["name starting with pg_ (also in upper case) -> db_system_schema_reserved", { ...valid, db: { ...builtinDb, system_schema: "PG_temp" } }],
    ["with tile-server: tile's system_schema starts with pg_ -> db_system_schema_reserved", { ...valid, tile_server: { db: { host: "tile-db", user: "tile", database: "tiles", system_schema: "pg_kazamap" } } }, "http://tile-server:3001"],
    ["with tile-server: tile's system_schema is public -> db_system_schema_public", { ...valid, tile_server: { db: { host: "tile-db", user: "tile", database: "tiles", system_schema: "public" } } }, "http://tile-server:3001"],
    ["system_role without splitting -> db_owner_role_needs_separate_user (there would be no way to upgrade)", { ...valid, db: { host: "db", user: "kazamap", su_user: "kazamap", database: "kazamap", system_schema: "kz", system_role: "kz_owner" } }],
    ["oidc without client_secret", { ...valid, auth: { type: "oidc", issuer_url: "https://example.com" } }],
    ["with tile-server: a different DB without database", { ...valid, tile_server: { db: { host: "tile-db", user: "tile" } } }, "http://tile-server:3001"],
    ["with tile-server: reuses the api db -> true without connecting tile (checking db is enough)", { ...valid, db: { host: "db", user: "kazamap", database: "kazamap" } }, "http://tile-server:3001"],
    ["no tile-server (empty TILE_SERVER_INTERNAL_URL): tile_server is not checked", { ...valid, tile_server: { db: { host: "tile-db", user: "tile" } } }, ""],
]

const run = async () => {
    const build = buildCases.map(([label, body]) => {
        const before = _.cloneDeep(body)
        const configs = BuildSetupConfigs(body)
        return { label, tile_server: configs.tile_server, body_unchanged: _.isEqual(before, body) }
    })

    // Check*Config logs errors, but golden does not look at them
    const consoleError = console.error
    console.error = () => {}
    const check = []
    try {
        for (const [label, body, tileServerUrl] of checkCases) {
            process.env.TILE_SERVER_INTERNAL_URL = tileServerUrl ?? ""
            check.push({ label, result: await CheckSetupConfigs(BuildSetupConfigs(body)) })
        }
    } finally {
        console.error = consoleError
    }

    const ownerRole = ownerRoleCases.map(([label, db]) => ({ label, role: EffectiveOwnerRole(db, "public") ?? null }))

    const aiBuild = aiBuildCases.map(([label, body]) => {
        const before = _.cloneDeep(body)
        const configs = BuildSetupConfigs(body)
        return { label, app_ai: configs.app?.ai ?? null, ai: configs.ai, body_unchanged: _.isEqual(before, body) }
    })
    const aiCheck = []
    console.error = () => {}
    try {
        process.env.TILE_SERVER_INTERNAL_URL = ""
        for (const [label, body] of aiCheckCases) {
            aiCheck.push({ label, ai: (await CheckSetupConfigs(BuildSetupConfigs(body))).ai })
        }
    } finally {
        console.error = consoleError
    }
    const aiResolve = resolveCases.map(([label, config]) => {
        const r = ResolveAiConfig(config as any)
        return { label, result: typeof r === "string" ? r : { ...r, apiKey: r.apiKey ? "<key>" : null } }
    })

    const publicUrlCheck = []
    console.error = () => {}
    try {
        for (const [label, publicUrl, initial] of [
            ["first time, none -> PUBLIC_URL_REQUIRED", undefined, true],
            ["first time, empty -> PUBLIC_URL_REQUIRED", "", true],
            ["first time, origin -> true", "https://map.example.jp", true],
            ["first time, ${KZ_ENV_PUBLIC_URL} -> true", "${KZ_ENV_PUBLIC_URL}", true],
            ["first time, with a path -> invalid_parameter", "https://map.example.jp/x", true],
            ["later save, none -> true", undefined, false],
            ["later save, another KZ_ENV_ -> invalid_parameter", "${KZ_ENV_GOLDEN_AI_KEY}", false],
        ] as const) {
            const body = { ...valid, app: { ...valid.app, ...(publicUrl === undefined ? {} : { public_url: publicUrl }) } }
            publicUrlCheck.push({ label, app: (await CheckSetupConfigs(BuildSetupConfigs(body), undefined, { initial })).app })
        }
    } finally {
        console.error = consoleError
    }

    compareGolden(GOLDEN_PATH, { build, check, ownerRole, aiBuild, aiCheck, aiResolve, publicUrlCheck })
}

run().catch(e => { console.error(e); process.exit(1) })
