// Golden test for re-reading settings. No DB or Redis.
//
// Uses a temp directory as CONFIG_DIR and reads it from this process and from another process (fixtures/config_reload/child.ts, standing in for another api replica):
// - One side's Put reaches the other side's Get after CONFIG_RECHECK_MS (the previous value within the interval; the writer sees it immediately)
// - A direct rewrite of the file (an overwrite with the same size and the same ino) also takes effect after the interval
// - If nothing was re-read, Get returns the same object (regions.ts, cors.ts and auth_config.ts use this as the cue to rebuild)
// - While a write is in progress (empty), on a syntax error, or when the file is gone, the previous value keeps being used and the file is read again once fixed
// - Only keys whose CONFIG_APPLY is immediate (app, auth) are re-read. db and redis keep their startup values
// - auth: on re-read, drop the expanded values and the discovery result (firebase does not go through discovery, so check the Configuration's client_id)
// - cors: rebuild when the cors in app.yaml is re-read
// - public_url: the public_url in app.yaml wins over the API_BASE_URL environment variable; removing it falls back to the environment variable;
//   only ${KZ_ENV_PUBLIC_URL} is expanded (other ${...} and non-origin values are treated as absent and fall back to the environment variable). The save check (CheckAppConfig) rejects them
//
//   cd api && npx tsx test/golden/config_reload.ts

import { fork } from "node:child_process"
import { mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "config_reload.golden.json")

const CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-config-reload-"))
process.env.CONFIG_DIR = CONFIG_DIR

const { Get, Put } = await import("kazamap-shared/helpers/config")
const { CONFIG_RECHECK_MS } = await import("kazamap-shared/types/config_apply")
const { getAuthConfig, getOidcConfig } = await import("@src/manager/auth_config")
const { default: CorsGateway } = await import("@src/gateway/cors")
const { AppTopUrl, DefaultPostLogoutRedirectUri, OidcRedirectUri, PasswordSetUrl } = await import("@src/manager/auth_config")
const { AppOrigin, PublicUrlEnvOf } = await import("@src/manager/public_url")
const { FirstAdminSetupUrl } = await import("@src/manager/first_admin")
const { CheckAppConfig } = await import("@src/manager/setup/app")
const { OidcRegisterUrlsOf, PublicUrlError } = await import("kazamap-shared/setup/public_url")
const { ApplyOidcPreset, OIDC_PRESETS, RebuildOidcLogoutUrl } = await import("kazamap-shared/setup/oidc_presets")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

const yamlPath = (key: string) => path.join(CONFIG_DIR, `${key}.yaml`)
/** Rewrites the file directly (overwrites, not rename; the ino does not change) */
const writeByHand = (key: string, text: string) => writeFileSync(yamlPath(key), text, "utf-8")
const waitRecheck = () => new Promise(r => setTimeout(r, CONFIG_RECHECK_MS + 200))

const child = fork(path.join(HERE, "fixtures", "config_reload", "child.ts"), [], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    env: { ...process.env, CONFIG_DIR },
})
const childGet = (key: string) => new Promise<{ value: unknown, same: boolean }>(resolve => {
    child.once("message", m => resolve(m as { value: unknown, same: boolean }))
    child.send({ key })
})

const run = async () => {
    // ------------------------------------------------------------------ 1. A Put from another process

    Put("app", { import: { concurrency: 1 } })
    const first = await childGet("app")
    const firstAgain = await childGet("app")
    result["1 first"] = { child: first.value, same_object_while_unchanged: firstAgain.same }
    check("1: the child reads the first app.yaml", (first.value as { import: { concurrency: number } }).import.concurrency === 1)
    check("1: Get returns the same object while unchanged", firstAgain.same)

    Put("app", { import: { concurrency: 2 } })
    const within = await childGet("app")
    const self = Get<{ import: { concurrency: number } }>("app")
    await waitRecheck()
    const after = await childGet("app")
    result["1 after Put"] = { writer: self, child_within_interval: within.value, child_after_interval: after.value, child_reloaded_object: !after.same }
    check("1: the writer sees its own Put at once", self !== false && self.import.concurrency === 2)
    check("1: the other process keeps the old value within the interval", (within.value as { import: { concurrency: number } }).import.concurrency === 1)
    check("1: the other process reloads after the interval", (after.value as { import: { concurrency: number } }).import.concurrency === 2 && !after.same)
    // Its own writes are not re-read (same object)
    await waitRecheck()
    check("1: the writer does not reload its own Put", Get("app") === self)

    // ------------------------------------------------------------------ 2. YAML fixed by hand (same size, same ino)

    const ino = statSync(yamlPath("app")).ino
    writeByHand("app", "import:\n  concurrency: 3\n")
    check("2: the hand edit keeps the inode", statSync(yamlPath("app")).ino === ino)
    await waitRecheck()
    const handChild = await childGet("app")
    const handSelf = Get<{ import: { concurrency: number } }>("app")
    result["2 edited by hand"] = { child: handChild.value, self: handSelf }
    check("2: the other process reads the hand edit", (handChild.value as { import: { concurrency: number } }).import.concurrency === 3)
    check("2: the writer reads the hand edit", handSelf !== false && handSelf.import.concurrency === 3)

    // ------------------------------------------------------------------ 3. Half-written, wrong, or gone: use the previous value

    const broken: Record<string, unknown> = {}
    for (const [label, change] of [
        ["empty", () => writeByHand("app", "")],
        ["comment only", () => writeByHand("app", "# editing\n")],
        ["syntax error", () => writeByHand("app", "import: [\n")],
        ["removed", () => unlinkSync(yamlPath("app"))],
    ] as const) {
        change()
        await waitRecheck()
        const c = await childGet("app")
        broken[label] = { child: c.value }
        check(`3: ${label} keeps the previous value`, (c.value as { import: { concurrency: number } }).import?.concurrency === 3)
    }
    writeByHand("app", "import:\n  concurrency: 4\n")
    await waitRecheck()
    const fixed = await childGet("app")
    broken["fixed"] = { child: fixed.value }
    result["3 half-written, wrong, removed"] = broken
    check("3: reads again once fixed", (fixed.value as { import: { concurrency: number } }).import.concurrency === 4)

    // ------------------------------------------------------------------ 4. db and redis are not re-read

    Put("db", { host: "db-a", port: 5432 })
    Put("redis", { host: "redis-a", port: 6379 })
    const dbBefore = await childGet("db")
    const redisBefore = await childGet("redis")
    writeByHand("db", "host: db-b\nport: 5432\n")
    writeByHand("redis", "host: redis-b\nport: 6379\n")
    await waitRecheck()
    const dbAfter = await childGet("db")
    const redisAfter = await childGet("redis")
    result["4 db and redis"] = { db: [dbBefore.value, dbAfter.value], redis: [redisBefore.value, redisAfter.value] }
    check("4: db is not reloaded", (dbAfter.value as { host: string }).host === "db-a" && dbAfter.same)
    check("4: redis is not reloaded", (redisAfter.value as { host: string }).host === "redis-a" && redisAfter.same)

    // ------------------------------------------------------------------ 5. auth: drop the expanded values and the discovery result

    writeByHand("auth", "type: firebase\nproject_id: proj-a\n")
    const authA = getAuthConfig()
    const oidcA = await getOidcConfig()
    const oidcAagain = await getOidcConfig()
    writeByHand("auth", "type: firebase\nproject_id: proj-b\n")
    const authWithin = getAuthConfig()
    await waitRecheck()
    const authB = getAuthConfig()
    const oidcB = await getOidcConfig()
    const oidcOf = (c: typeof oidcA) => ({ client_id: c.clientMetadata().client_id, issuer: c.serverMetadata().issuer })
    result["5 auth"] = {
        before: { auth: authA, oidc: oidcOf(oidcA) },
        within_interval: authWithin,
        after: { auth: authB, oidc: oidcOf(oidcB) },
    }
    check("5: the discovery result is cached while unchanged", oidcA === oidcAagain)
    check("5: auth keeps the cache within the interval", authWithin === authA)
    check("5: auth is reloaded after the interval", (authB as { project_id?: string }).project_id === "proj-b")
    check("5: the discovery result is dropped", oidcB !== oidcA && oidcB.clientMetadata().client_id === "proj-b")

    // ------------------------------------------------------------------ 6. cors: rebuild when the cors in app.yaml is re-read

    const corsHeader = () => {
        const headers: Record<string, string> = {}
        const req = { method: "GET", headers: { origin: "https://a.example" } }
        const res = {
            setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v },
            getHeader: (k: string) => headers[k.toLowerCase()],
        }
        let passed = false
        CorsGateway(req, res, () => { passed = true })
        return { allow_origin: headers["access-control-allow-origin"] ?? null, passed }
    }
    writeByHand("app", "cors:\n  origin: https://a.example\n")
    await waitRecheck()
    const corsA = corsHeader()
    writeByHand("app", "cors:\n  origin: https://b.example\n")
    await waitRecheck()
    const corsB = corsHeader()
    result["6 cors"] = { before: corsA, after: corsB }
    check("6: cors uses app.yaml", corsA.allow_origin === "https://a.example" && corsA.passed)
    check("6: cors is rebuilt after the reload", corsB.allow_origin === "https://b.example" && corsB.passed)

    // ------------------------------------------------------------------ 7. public_url

    process.env.API_BASE_URL = "http://env.example:8080/api"
    // draft: the "value to register with the IdP" that the web UI builds from the draft public_url (the same function as the api's hints)
    const urls = (value?: unknown) => ({
        draft: OidcRegisterUrlsOf(value, PublicUrlEnvOf()),
        oidc_redirect_uri: OidcRedirectUri(),
        post_logout_redirect_uri: DefaultPostLogoutRedirectUri(),
        app_top: AppTopUrl(),
        password_set: PasswordSetUrl("tok"),
        first_admin: FirstAdminSetupUrl("s"),
        origin: AppOrigin() ?? null,
    })
    const publicUrl: Record<string, unknown> = {}
    const withPublicUrl = (value: unknown) => {
        Put("app", value === undefined ? {} : { public_url: value })
        return urls(value)
    }
    publicUrl["none (environment variable)"] = withPublicUrl(undefined)
    publicUrl["https://map.example.jp/"] = withPublicUrl("https://map.example.jp/")
    process.env.KZ_ENV_PUBLIC_URL = "https://from-env.example.jp"
    publicUrl["${KZ_ENV_PUBLIC_URL}"] = withPublicUrl("${KZ_ENV_PUBLIC_URL}")
    process.env.KZ_ENV_PUBLIC_URL = "https://from-env.example.jp/sub"
    publicUrl["${KZ_ENV_PUBLIC_URL} (with a path)"] = withPublicUrl("${KZ_ENV_PUBLIC_URL}")
    delete process.env.KZ_ENV_PUBLIC_URL
    process.env.KZ_ENV_GOLDEN_OTHER = "https://other.example.jp"
    publicUrl["${KZ_ENV_GOLDEN_OTHER}"] = withPublicUrl("${KZ_ENV_GOLDEN_OTHER}")
    delete process.env.KZ_ENV_GOLDEN_OTHER
    publicUrl["with a path"] = withPublicUrl("https://map.example.jp/kazamap")
    publicUrl["removed"] = withPublicUrl(undefined)
    delete process.env.API_BASE_URL
    publicUrl["neither"] = urls()
    result["7 public_url"] = publicUrl
    const at = (k: string) => publicUrl[k] as ReturnType<typeof urls>
    check("7: API_BASE_URL is used without public_url", at("none (environment variable)").oidc_redirect_uri === "http://env.example:8080/api/auth/callback")
    check("7: public_url wins over API_BASE_URL", at("https://map.example.jp/").oidc_redirect_uri === "https://map.example.jp/api/auth/callback"
        && at("https://map.example.jp/").password_set.startsWith("https://map.example.jp/password/set#"))
    check("7: ${KZ_ENV_PUBLIC_URL} is expanded", at("${KZ_ENV_PUBLIC_URL}").origin === "https://from-env.example.jp")
    check("7: an expanded value with a path falls back", at("${KZ_ENV_PUBLIC_URL} (with a path)").origin === "http://env.example:8080")
    check("7: other KZ_ENV_ names fall back", at("${KZ_ENV_GOLDEN_OTHER}").origin === "http://env.example:8080")
    check("7: a public_url with a path falls back", at("with a path").origin === "http://env.example:8080")
    check("7: removing public_url goes back to API_BASE_URL", at("removed").origin === "http://env.example:8080")
    check("7: the draft urls (webui) match the api", Object.values(publicUrl).every(u => {
        const { draft, oidc_redirect_uri, post_logout_redirect_uri } = u as ReturnType<typeof urls>
        return draft.redirectUri === oidc_redirect_uri && draft.postLogout === post_logout_redirect_uri
    }))
    check("7: neither gives paths only", at("neither").origin === null && at("neither").first_admin.startsWith("/first-admin/setup#"))

    // Rebuild Cognito's logout_url from the new screen URL (used by the web UI's app form)
    const cognitoBefore = "http://localhost:5174/", cognitoAfter = "https://map.example.jp/"
    const cognito = ApplyOidcPreset({ type: "oidc", client_id: "abc" }, OIDC_PRESETS.find(p => p.id === "cognito")!,
        { user_pool_id: "ap-northeast-1_GOLDEN", domain: "ex.auth.ap-northeast-1.amazoncognito.com" }, { postLogoutRedirectUri: cognitoBefore })
    const rebuilt = {
        built: cognito.logout_url ?? null,
        rebuilt: RebuildOidcLogoutUrl(cognito, cognitoBefore, cognitoAfter) ?? null,
        hand_edited: RebuildOidcLogoutUrl({ ...cognito, logout_url: `${cognito.logout_url}&x=1` }, cognitoBefore, cognitoAfter) ?? null,
        explicit_post_logout: RebuildOidcLogoutUrl({ ...cognito, post_logout_redirect_uri: "https://x.example/" }, cognitoBefore, cognitoAfter) ?? null,
        auth0: RebuildOidcLogoutUrl({ type: "oidc", issuer_url: "https://a.auth0.com/", logout_url: "https://a.example/logout" }, cognitoBefore, cognitoAfter) ?? null,
    }
    result["7 Cognito logout_url"] = rebuilt
    check("7: the Cognito logout_url is rebuilt with the new public_url", !!rebuilt.rebuilt?.endsWith(`logout_uri=${encodeURIComponent(cognitoAfter)}`))
    check("7: a hand-edited or non-Cognito logout_url is left alone", rebuilt.hand_edited === null && rebuilt.explicit_post_logout === null && rebuilt.auth0 === null)

    const base = { cors: true, tile_server_endpoint: "/tiles" }
    const saveCases = ["https://map.example.jp", "http://localhost:5174/", "${KZ_ENV_PUBLIC_URL}", "", null, "${KZ_ENV_GOLDEN_OTHER}", "https://${KZ_ENV_PUBLIC_URL}",
        "https://map.example.jp/kazamap", "https://map.example.jp?x=1", "https://map.example.jp/#", "https://user:pw@map.example.jp", "ftp://map.example.jp", "map.example.jp", 1]
    const saved = await Promise.all(saveCases.map(async value => ({ value, error: PublicUrlError(value), check: await CheckAppConfig({ ...base, public_url: value }) })))
    result["7 saving public_url"] = saved
    check("7: CheckAppConfig accepts origins and ${KZ_ENV_PUBLIC_URL}", saved.slice(0, 5).every(r => r.check === true))
    check("7: CheckAppConfig refuses the rest", saved.slice(5).every(r => r.check === "invalid_parameter"))
}

try {
    await run()
} finally {
    child.kill()
    rmSync(CONFIG_DIR, { recursive: true, force: true })
}

compareGolden(GOLDEN_PATH, result)
if (failures.length) {
    console.error("[FAIL]", failures.join("\n"))
    process.exit(1)
}
console.info("[OK] config_reload")
