// Golden test for the authorization server of the remote MCP (manager/mcp_oauth, service/oauth.ts, service/well_known.ts and kzat_ of AuthGateway).
//
// - metadata (RFC 8414, 9728), WWW-Authenticate (resource_metadata) of the 401 of /mcp, CORS
// - dynamic registration (filtering redirect URIs; the secret is stored only as SHA-256), authorize -> GET /oauth/request for the consent screen (checks client, redirect URI, PKCE and resource) -> consent
// - token endpoint: a PKCE failure counts the code as used; reusing a code revokes the whole connection; other clients; different redirect_uri; expiry;
//   refresh rotation; reusing a refresh token revokes the whole connection; authentication of clients with a secret; CIMD (the document is replaced)
// - using the token: treated like an API key (role fixed; key endpoints cannot be used; 401 if the role is removed; 403 if stopped; ai.mcp_oauth.access), and /mcp
// - revocation endpoint, connections on My account, redirect URIs in strict mode, local-admin, cleanup
// - for the screens: mcp_oauth of GET /ai/info (the My account section) and settings checks (the shape of ai.mcp_oauth in CheckAiConfig)
// - CIMD private_key_jwt (client_assertion checks, aud, exp, jti, key rotation, refresh, revocation endpoint) and the reasons for a closed ticket
//
//   cd api && npx tsx test/golden/mcp_oauth.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; keys are prefixed with golden_mcpo: and removed at the end). tile-server is a stub.

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import bodyParser from "body-parser"
import cookieParser from "cookie-parser"
import express from "express"
import * as yaml from "js-yaml"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "mcp_oauth.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
const ORIGIN = "https://kazamap.example.jp"
const RESOURCE = `${ORIGIN}/api/mcp`

const USER_UID = "GOLD-MCPO-USER-0001"
const OTHER_UID = "GOLD-MCPO-USER-0002"
const LOCAL_ADMIN_UID = "GOLD-MCPO-LADM-0001"
const UIDS = [USER_UID, OTHER_UID, LOCAL_ADMIN_UID]
const ROLE = "golden_mcpo_r"
const ROLE2 = "golden_mcpo_r2"
const CIMD_ID = "https://client.example.com/oauth/metadata.json"
/** A CIMD client that declares private_key_jwt */
const PK_ID = "https://pk.example.com/oauth/client.json"
const PK_JWKS = "https://pk.example.com/oauth/jwks.json"
/** jti of the client_assertion used in this golden (removed in cleanup) */
const usedJti: string[] = []

setupConfig({ tile_server_endpoint: "/tiles", sql_access: "user", role_check_cache_sec: 0, public_url: ORIGIN })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_mcpo:"

const stub = http.createServer((_req, res) => { res.writeHead(404, { "Content-Type": "application/json" }); res.end("{}") })
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { default: AppRouter } = await import("@src/router")
const { default: AuthGateway } = await import("@src/gateway/auth")
const { default: CsrfGateway } = await import("@src/gateway/csrf")
const { default: OauthOpenGateway } = await import("@src/gateway/oauth_open")
const { createSession, COOKIE_NAME } = await import("@src/manager/session")
const { ClearMcpJwksCache, SetMcpMetadataFetcher } = await import("@src/manager/mcp_oauth/clients")
const { CleanupMcpOauth, RevokeMcpConnectionsOlderThan } = await import("@src/manager/mcp_oauth/store")
const { GetMcpOauthConfig } = await import("@src/manager/mcp_oauth/policy")
const { CheckAiConfig } = await import("@src/manager/setup/ai")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")

// ---- api (real HTTP; of the order in app.ts, body, open OAuth endpoints, CSRF, authentication, router) ----
const app = express()
app.use(OauthOpenGateway)
app.use(bodyParser.urlencoded({ extended: true }))
app.use(bodyParser.json())
app.use(cookieParser())
app.use(CsrfGateway)
app.use(AuthGateway)
app.use(AppRouter)
const server = http.createServer(app)
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
const API = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

/** The browser marker authorize set (cookie kazamap_oauth_browser). This test has one browser; browser: false means another browser (no cookie) */
let browserCookie = ""
type Opts = { method?: string, headers?: Record<string, string>, form?: Record<string, string>, json?: unknown, sid?: string, bearer?: string, browser?: boolean }
const req = async (p: string, { method = "GET", headers = {}, form, json, sid, bearer, browser = true }: Opts = {}) => {
    const h: Record<string, string> = { ...headers }
    const cookies = [sid ? `${COOKIE_NAME}=${sid}` : "", browser && browserCookie ? `kazamap_oauth_browser=${browserCookie}` : ""].filter(Boolean)
    if (cookies.length) { h.cookie = cookies.join("; ") }
    if (bearer) { h.authorization = `Bearer ${bearer}` }
    let body: string | undefined
    if (form) { h["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(form).toString() }
    if (json !== undefined) { h["content-type"] = "application/json"; body = JSON.stringify(json) }
    const r = await fetch(`${API}${p}`, { method, headers: h, body, redirect: "manual" })
    const set = r.headers.getSetCookie().find(c => c.startsWith("kazamap_oauth_browser="))
    if (set) { browserCookie = set.split(";")[0].split("=")[1] }
    const text = await r.text()
    let parsed: any = null
    try { parsed = text ? JSON.parse(text) : null } catch { parsed = text }
    return { status: r.status, headers: r.headers, body: parsed }
}
/** Responses briefly (the OAuth error or the kazamap reason) */
const brief = (r: Awaited<ReturnType<typeof req>>) => r.body?.error ? `${r.status} ${r.body.error}` : r.body?.position ? `${r.status} ${r.body.position} ${r.body.reason}` : r.status

const sha = (v: string) => createHash("sha256").update(v).digest("hex")
const verifier = (n: number) => `golden-verifier-${n}-`.padEnd(50, "x")
const challenge = (v: string) => createHash("sha256").update(v).digest("base64url")

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const T = (t: string) => `${SYSTEM_SCHEMA}.${t}`
const cleanup = async () => {
    await admin.query(`DELETE FROM ${T("mcp_oauth_tokens")} WHERE grant_uid IN (SELECT uid FROM ${T("mcp_oauth_grants")} WHERE user_uid = ANY($1))`, [UIDS])
    await admin.query(`DELETE FROM ${T("mcp_oauth_grants")} WHERE user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${T("mcp_oauth_requests")} WHERE params->>'state' LIKE 'golden-%'`)
    await admin.query(`DELETE FROM ${T("mcp_oauth_clients")} WHERE client_name LIKE 'golden-%'`)
    await admin.query(`DELETE FROM ${T("mcp_oauth_assertions")} WHERE jti_hash = ANY($1)`, [usedJti.map(j => sha(`${PK_ID}\n${j}`))])
    await admin.query(`DELETE FROM ${T("user_api_keys")} WHERE user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${T("users")} WHERE uid = ANY($1)`, [UIDS])
}

try {
    await admin.query(resetSql([ROLE, ROLE2]))
    await cleanup()
    await admin.query(
        `INSERT INTO ${T("users")} (uid, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles) VALUES
            ($1, 'password', 'gold-mcpo-user-0001@example.jp', 'u1@example.jp', 'x', 'u1', 'user', $4, ARRAY[$4, $5]::text[]),
            ($2, 'password', 'gold-mcpo-user-0002@example.jp', 'u2@example.jp', 'x', 'u2', 'user', $4, ARRAY[$4]::text[]),
            ($3, 'local-admin', 'gold-mcpo-ladm', NULL, NULL, 'la', 'admin', NULL, ARRAY[]::text[])`,
        [...UIDS, ROLE, ROLE2],
    )
    await Redis.Clear()
    const userOf = (uid: string, role: string, extra: Record<string, unknown> = {}) =>
        ({ isApi: false, role, uid, provider: "password", subject: `${uid.toLowerCase()}@example.jp`, pgRole: ROLE, pgRoles: uid === USER_UID ? [ROLE, ROLE2] : [ROLE], ...extra })
    const userSid = await createSession({ user: userOf(USER_UID, "user") as any })
    const otherSid = await createSession({ user: userOf(OTHER_UID, "user") as any })
    const localAdminSid = await createSession({ user: { ...userOf(LOCAL_ADMIN_UID, "admin"), provider: "local-admin", subject: "gold-mcpo-ladm", pgRole: undefined, pgRoles: [] } as any })

    // ---------------------------------------------------------------- metadata
    const as = await req("/.well-known/oauth-authorization-server")
    const prm = await req("/.well-known/oauth-protected-resource/api/mcp")
    result["00 metadata"] = {
        "AS": { status: as.status, ...as.body },
        "PRM (path-inserted form)": { status: prm.status, ...prm.body },
        "PRM (at the origin root) is the same": _.isEqual((await req("/.well-known/oauth-protected-resource")).body, prm.body),
        "PRM with a different path is 404": (await req("/.well-known/oauth-protected-resource/api/other")).status,
        "CORS (*)": as.headers.get("access-control-allow-origin"),
        "OPTIONS preflight": (await req("/oauth/token", { method: "OPTIONS" })).status,
    }

    // ---------------------------------------------------------------- 401 of /mcp
    const mcpPost = (bearer?: string) => req("/mcp", { method: "POST", bearer, headers: { accept: "application/json, text/event-stream" }, json: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } })
    const www = async (bearer?: string) => { const r = await mcpPost(bearer); return { status: r.status, "WWW-Authenticate": r.headers.get("www-authenticate") } }
    result["01 401 from /mcp"] = {
        "no key": await www(),
        "wrong API key": await www("kz_golden_invalid_key"),
        "wrong access token": await www("kzat_golden_invalid"),
        "a refresh token cannot be used as Bearer": await www("kzrt_golden_invalid"),
    }

    // ---------------------------------------------------------------- dynamic registration
    const register = (body: unknown) => req("/oauth/register", { method: "POST", json: body })
    const pub = await register({
        client_name: "golden-public", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: ["http://localhost:8787/callback", "cursor://anysphere.cursor-mcp/oauth/callback", "https://app.example.com/cb", "http://evil.example.com/cb", "https://x.example.com/cb#f"],
    })
    const conf = await register({ client_name: "golden-confidential", redirect_uris: ["https://conf.example.com/cb"] })
    const confRow = (await admin.query(`SELECT client_secret, token_endpoint_auth_method FROM ${T("mcp_oauth_clients")} WHERE client_id = $1`, [conf.body.client_id])).rows[0]
    result["02 dynamic registration"] = {
        "public client": { status: pub.status, client_id: /^kzc_[A-Za-z0-9_-]{32}$/.test(pub.body.client_id), secret: "client_secret" in pub.body, ..._.omit(pub.body, ["client_id", "client_id_issued_at"]) },
        "default is client_secret_basic (the secret is shown only once)": {
            status: conf.status, method: conf.body.token_endpoint_auth_method, secret: typeof conf.body.client_secret === "string",
            "the table holds only the SHA-256": confRow.client_secret === sha(conf.body.client_secret),
        },
        "no redirect_uris": brief(await register({ client_name: "golden-x" })),
        "all rejected": brief(await register({ client_name: "golden-x", redirect_uris: ["cursor://x/cb", "http://evil.example.com/cb"] })),
        "unknown auth method": brief(await register({ client_name: "golden-x", redirect_uris: ["https://a.example.com/cb"], token_endpoint_auth_method: "private_key_jwt" })),
        "implicit": brief(await register({ client_name: "golden-x", redirect_uris: ["https://a.example.com/cb"], grant_types: ["implicit"] })),
        "response_types is token": brief(await register({ client_name: "golden-x", redirect_uris: ["https://a.example.com/cb"], response_types: ["token"] })),
    }
    const PUB = pub.body.client_id as string
    const CONF = conf.body.client_id as string
    const CONF_SECRET = conf.body.client_secret as string

    // ---------------------------------------------------------------- authorize -> consent screen
    let stateNo = 0
    const authorize = async (over: Record<string, string | undefined> = {}, n = 1) => {
        const q: Record<string, string> = _.pickBy({
            response_type: "code", client_id: PUB, redirect_uri: "http://localhost:8787/callback", state: `golden-${++stateNo}`,
            code_challenge: challenge(verifier(n)), code_challenge_method: "S256", resource: RESOURCE, scope: "mcp", ...over,
        }, v => v !== undefined) as Record<string, string>
        const r = await req(`/oauth/authorize?${new URLSearchParams(q)}`)
        const loc = r.headers.get("location") ?? ""
        return { status: r.status, loc, handle: new URL(loc, ORIGIN).searchParams.get("request") ?? "", state: q.state }
    }
    const a1 = await authorize()
    const stored = (await admin.query(`SELECT request_hash, params->>'client_id' AS client_id FROM ${T("mcp_oauth_requests")} WHERE params->>'state' = $1`, [a1.state])).rows[0]
    const firstCookie = browserCookie
    const a1b = await authorize()
    result["03 authorize"] = {
        status: a1.status,
        "browser marker cookie": { "shape": /^[A-Za-z0-9_-]{43}$/.test(firstCookie), "same the second time": browserCookie === firstCookie && !!a1b.handle },
        "to the consent screen": a1.loc.replace(a1.handle, "<handle>"),
        "the handle is stored only as SHA-256": stored?.request_hash === sha(a1.handle),
        "no client_id": (await req("/oauth/authorize?redirect_uri=https%3A%2F%2Fa.example.com%2Fcb")).status,
    }

    const info = (handle: string, o: Opts = {}) => req(`/oauth/request?request=${encodeURIComponent(handle)}`, o)
    const strip = (url: string | undefined) => url?.replace(/([?&])(code|request)=[^&]+/g, "$1$2=<value>")
    const errOf = (r: Awaited<ReturnType<typeof req>>) => ({ result: brief(r), redirect_to: strip(r.body?.detail?.redirect_to) ?? null })
    const i1 = await info(a1.handle, { sid: userSid })
    result["04 GET /oauth/request for the consent screen"] = {
        "not logged in": brief(await info(a1.handle)),
        "local-admin": brief(await info(a1.handle, { sid: localAdminSid })),
        "the owner": { status: i1.status, ..._.omit(i1.body?.rows?.[0] ?? i1.body, ["expires_at", "client_id"]) },
        "unknown client (does not redirect back)": errOf(await info((await authorize({ client_id: "kzc_golden_unknown" })).handle, { sid: userSid })),
        "redirect URI not registered": errOf(await info((await authorize({ redirect_uri: "https://other.example.com/cb" })).handle, { sid: userSid })),
        "loopback ignores the port": (await info((await authorize({ redirect_uri: "http://localhost:51234/callback" })).handle, { sid: userSid })).status,
        "loopback still does not match if the path differs": errOf(await info((await authorize({ redirect_uri: "http://localhost:8787/other" })).handle, { sid: userSid })),
        "no PKCE (redirects back)": errOf(await info((await authorize({ code_challenge: undefined })).handle, { sid: userSid })),
        "plain PKCE": errOf(await info((await authorize({ code_challenge_method: "plain" })).handle, { sid: userSid })),
        "different resource": errOf(await info((await authorize({ resource: "https://other.example.jp/api/mcp" })).handle, { sid: userSid })),
        "no resource": errOf(await info((await authorize({ resource: undefined })).handle, { sid: userSid })),
        "response_type is token": errOf(await info((await authorize({ response_type: "token" })).handle, { sid: userSid })),
        "unusable after an error": await (async () => { const a = await authorize({ code_challenge: undefined }); await info(a.handle, { sid: userSid }); return brief(await info(a.handle, { sid: userSid })) })(),
        "unknown handle": brief(await info("golden-unknown", { sid: userSid })),
        "another browser (no marker cookie)": brief(await info(a1b.handle, { sid: userSid, browser: false })),
        "a handle that could not be opened in another browser can be opened in the owner's browser": (await info(a1b.handle, { sid: userSid })).status,
    }

    // ---------------------------------------------------------------- consent
    const consent = (body: Record<string, unknown>, o: Opts = {}) => req("/oauth/consent", { method: "POST", json: body, sid: userSid, ...o })
    const codeOf = (r: Awaited<ReturnType<typeof req>>) => new URL(r.body.rows[0].redirect_to).searchParams.get("code")!
    const ready = async (over: Record<string, string | undefined> = {}, n = 1) => {
        const a = await authorize(over, n)
        await info(a.handle, { sid: userSid })
        return a
    }
    const aDeny = await ready()
    const aCsrf = await ready()
    const aNoCheck = await authorize()
    const aOk = await ready()
    const okR = await consent({ request: aOk.handle, approve: true, role: ROLE2 })
    result["05 consent"] = {
        "[Deny]": strip((await consent({ request: aDeny.handle, approve: false })).body?.rows?.[0]?.redirect_to),
        "from another origin (CSRF)": brief(await consent({ request: aCsrf.handle, approve: true }, { headers: { "sec-fetch-site": "cross-site" } })),
        "handle that did not go through GET /oauth/request": brief(await consent({ request: aNoCheck.handle, approve: true })),
        "another browser (cannot consent first even if the handle leaks)": brief(await consent({ request: aCsrf.handle, approve: true }, { sid: otherSid, browser: false })),
        "unusable role": brief(await consent({ request: aCsrf.handle, approve: true, role: "golden_mcpo_none" })),
        "write access (a user who cannot write)": brief(await consent({ request: aCsrf.handle, approve: true, sql_write: true })),
        "cannot consent with an API key": await (async () => {
            const k = await req("/auth/api_key", { method: "POST", sid: userSid, json: { label: "golden" } })
            return brief(await consent({ request: aCsrf.handle, approve: true }, { sid: undefined, bearer: k.body.rows[0].key }))
        })(),
        "[Allow]": { status: okR.status, redirect_to: strip(okR.body?.rows?.[0]?.redirect_to) },
        "cannot decide a second time": brief(await consent({ request: aOk.handle, approve: true })),
    }

    // ---------------------------------------------------------------- token endpoint (authorization_code)
    const token = (form: Record<string, string>, headers: Record<string, string> = {}) => req("/oauth/token", { method: "POST", form, headers })
    const exchange = (code: string, over: Record<string, string> = {}, n = 1, headers: Record<string, string> = {}) =>
        token({ grant_type: "authorization_code", code, redirect_uri: "http://localhost:8787/callback", code_verifier: verifier(n), client_id: PUB, resource: RESOURCE, ...over }, headers)
    const shapeOf = (r: Awaited<ReturnType<typeof req>>) => r.status === 200 ? {
        status: r.status,
        access: /^kzat_[A-Za-z0-9_-]{43}$/.test(r.body.access_token), refresh: /^kzrt_[A-Za-z0-9_-]{43}$/.test(r.body.refresh_token),
        token_type: r.body.token_type, expires_in: r.body.expires_in, scope: r.body.scope, "cache-control": r.headers.get("cache-control"),
    } : brief(r)
    const approve = async (over: Record<string, string | undefined> = {}, n = 1, body: Record<string, unknown> = {}) => {
        const a = await ready(over, n)
        return codeOf(await consent({ request: a.handle, approve: true, ...body }))
    }
    const c1 = codeOf(okR)
    const badVerifier = await exchange(c1, { code_verifier: verifier(9) })
    const afterBurn = await exchange(c1)
    const c2 = await approve()
    const c3 = await approve()
    const c4 = await approve()
    const c5 = await approve()
    const good = await exchange(c5)
    const goodRow = (await admin.query(`SELECT g.use_role, g.client_name, g.sql_write, g.resource, g.scope, (SELECT count(1)::int FROM ${T("mcp_oauth_tokens")} t WHERE t.grant_uid = g.uid) AS tokens
        FROM ${T("mcp_oauth_grants")} g JOIN ${T("mcp_oauth_requests")} r ON r.grant_uid = g.uid WHERE r.code_hash = $1`, [sha(c5)])).rows[0]
    const ACCESS = good.body.access_token as string
    const REFRESH = good.body.refresh_token as string
    const meOf = async (bearer: string) => { const r = await req("/auth/me", { bearer }); const u = r.body?.rows?.[0]; return u ? { status: r.status, uid: u.uid, isApi: u.isApi, mcpGrantUid: "mcpGrantUid" in u } : brief(r) }
    result["06 token endpoint (code)"] = {
        "different code_verifier": brief(badVerifier),
        "a failed code is no longer usable": brief(afterBurn),
        "different redirect_uri": brief(await exchange(c2, { redirect_uri: "http://localhost:9999/callback" })),
        "another client": brief(await exchange(c3, { client_id: CONF }, 1, { authorization: `Basic ${Buffer.from(`${CONF}:${CONF_SECRET}`).toString("base64")}` })),
        "different resource": brief(await exchange(c4, { resource: "https://other.example.jp/api/mcp" })),
        "valid one": shapeOf(good),
        "connection (the role is the chosen one)": goodRow,
        "the table holds only SHA-256 (both can be looked up)": (await admin.query(`SELECT count(1)::int AS n FROM ${T("mcp_oauth_tokens")} WHERE token_hash IN ($1, $2)`, [sha(ACCESS), sha(REFRESH)])).rows[0].n,
        "code reuse": brief(await exchange(c5)),
        "access token after reuse (the whole connection is revoked)": await meOf(ACCESS),
        "unknown grant_type": brief(await token({ grant_type: "password", client_id: PUB })),
        "expired code": await (async () => {
            const c = await approve()
            await admin.query(`UPDATE ${T("mcp_oauth_requests")} SET decided_at = decided_at - interval '6 minutes' WHERE code_hash = $1`, [sha(c)])
            return brief(await exchange(c))
        })(),
    }

    // ---------------------------------------------------------------- using the token
    const t1 = await exchange(await approve({}, 1, { role: ROLE2 }))
    const A1 = t1.body.access_token as string
    const R1 = t1.body.refresh_token as string
    const mcpTools = async (bearer: string) => {
        const r = await mcpPost(bearer)
        const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body)
        const data = JSON.parse(text.split("\n").find((l: string) => l.startsWith("data:"))?.slice(5) ?? text)
        return { status: r.status, tools: data?.result?.tools?.length ?? null }
    }
    const roles = await req("/auth/roles", { bearer: A1 })
    result["07 use with a token"] = {
        "GET /auth/me": await meOf(A1),
        "the current role is the one chosen at consent": roles.body?.rows?.[0]?.active ?? brief(roles),
        "tools/list of /mcp": await mcpTools(A1),
        "key endpoints are not usable": brief(await req("/auth/api_keys", { bearer: A1 })),
        "connection endpoints are not usable either": brief(await req("/auth/mcp_connections", { bearer: A1 })),
        "used before the cookie (another user)": (await req("/auth/me", { bearer: A1, sid: otherSid })).body?.rows?.[0]?.uid,
        "POST passes the CSRF check too (no cookie is used)": brief(await req("/oauth/consent", { method: "POST", bearer: A1, sid: otherSid, headers: { "sec-fetch-site": "cross-site" }, json: {} })),
        "last_used_at": (await admin.query(`SELECT last_used_at IS NOT NULL AS used FROM ${T("mcp_oauth_grants")} g JOIN ${T("mcp_oauth_tokens")} t ON t.grant_uid = g.uid WHERE t.token_hash = $1`, [sha(A1)])).rows[0]?.used,
    }

    // ---------------------------------------------------------------- refresh
    const refresh = (rt: string, over: Record<string, string> = {}) => token({ grant_type: "refresh_token", refresh_token: rt, client_id: PUB, ...over })
    const r2 = await refresh(R1)
    const A2 = r2.body.access_token as string
    const R2 = r2.body.refresh_token as string
    result["08 refresh"] = {
        "rotate": shapeOf(r2),
        "the new refresh token is a different value": R2 !== R1,
        "the previous access token is usable until it expires": (await meOf(A1) as any).status,
        "another client": brief(await refresh(R2, { client_id: CONF, client_secret: CONF_SECRET })),
        "different resource": brief(await refresh(R2, { resource: "https://other.example.jp/api/mcp" })),
        "reuse of the previous refresh token": brief(await refresh(R1)),
        "after reuse (the whole connection is revoked)": { access: await meOf(A2), refresh: brief(await refresh(R2)) },
        "expired access token": await (async () => {
            const t = await exchange(await approve())
            await admin.query(`UPDATE ${T("mcp_oauth_tokens")} SET expires_at = now() - interval '1 second' WHERE token_hash = $1`, [sha(t.body.access_token)])
            return { me: await meOf(t.body.access_token), mcp: await www(t.body.access_token) }
        })(),
    }

    // ---------------------------------------------------------------- clients with a secret
    const confCode = async () => approve({ client_id: CONF, redirect_uri: "https://conf.example.com/cb" }, 2)
    const confExchange = (code: string, extra: Record<string, string>, headers: Record<string, string> = {}) =>
        token({ grant_type: "authorization_code", code, redirect_uri: "https://conf.example.com/cb", code_verifier: verifier(2), ...extra }, headers)
    const basic = (id: string, secret: string) => ({ authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}` })
    const wrongBasic = await confExchange(await confCode(), {}, basic(CONF, "wrong"))
    result["09 client with a secret"] = {
        "no secret": brief(await confExchange(await confCode(), { client_id: CONF })),
        "different secret (Basic)": { result: brief(wrongBasic), "WWW-Authenticate": wrongBasic.headers.get("www-authenticate") },
        "Basic": shapeOf(await confExchange(await confCode(), {}, basic(CONF, CONF_SECRET))),
        "client_secret in the body": shapeOf(await confExchange(await confCode(), { client_id: CONF, client_secret: CONF_SECRET })),
        "a public client sends a secret": brief(await exchange(await approve(), { client_secret: "x" })),
        "PKCE is required even with a secret": brief(await confExchange(await confCode(), { client_id: CONF, client_secret: CONF_SECRET, code_verifier: verifier(9) })),
    }

    // ---------------------------------------------------------------- Client ID Metadata Document
    let doc: Record<string, unknown> = { client_id: CIMD_ID, client_name: "golden-cimd", redirect_uris: ["https://client.example.com/cb", "http://127.0.0.1/callback"], token_endpoint_auth_method: "none" }
    const fetched: string[] = []
    SetMcpMetadataFetcher(async url => { fetched.push(url); return doc })
    const cimdInfo = async () => info((await authorize({ client_id: CIMD_ID, redirect_uri: "http://127.0.0.1:40000/callback" }, 3)).handle, { sid: userSid })
    const ci = await cimdInfo()
    const fetchedBeforeToken = () => fetched.length
    const cimdCode = codeOf(await consent({ request: (await ready({ client_id: CIMD_ID, redirect_uri: "https://client.example.com/cb" }, 3)).handle, approve: true }))
    const cimdToken = (code: string, extra: Record<string, string> = {}) => token({ grant_type: "authorization_code", code, redirect_uri: "https://client.example.com/cb", code_verifier: verifier(3), client_id: CIMD_ID, ...extra })
    result["10 CIMD"] = {
        "consent screen": { status: ci.status, ..._.pick(ci.body?.rows?.[0] ?? {}, ["client_name", "client_kind", "redirect_host"]) },
        "URLs fetched": _.uniq(fetched),
        "token (the document is not fetched)": await (async () => { const n = fetchedBeforeToken(); const r = shapeOf(await cimdToken(cimdCode)); return { result: r, "fetch count": fetched.length - n } })(),
        "sends a secret": brief(await cimdToken(await approve({ client_id: CIMD_ID, redirect_uri: "https://client.example.com/cb" }, 3), { client_secret: "x" })),
        "the document client_id differs": await (async () => { doc = { ...doc, client_id: "https://client.example.com/other.json" }; return errOf(await cimdInfo()) })(),
        "private_key_jwt": await (async () => { doc = { ...doc, client_id: CIMD_ID, token_endpoint_auth_method: "private_key_jwt" }; return errOf(await cimdInfo()) })(),
        "cannot be fetched": await (async () => { SetMcpMetadataFetcher(async () => { throw new Error("x") }); return errOf(await cimdInfo()) })(),
        "a URL without a path is not CIMD": errOf(await info((await authorize({ client_id: "https://client.example.com" })).handle, { sid: userSid })),
    }
    SetMcpMetadataFetcher(null)

    // ---------------------------------------------------------------- revocation endpoint
    const tr = await exchange(await approve())
    const revoke = (t: string, extra: Record<string, string> = { client_id: PUB }) => req("/oauth/revoke", { method: "POST", form: { token: t, ...extra } })
    const revokeOther = await revoke(tr.body.access_token, { client_id: CONF, client_secret: CONF_SECRET })
    result["11 revocation endpoint"] = {
        "another client's token (200 and nothing happens)": { status: revokeOther.status, me: (await meOf(tr.body.access_token) as any).status },
        "access token": { status: (await revoke(tr.body.access_token)).status, me: brief({ status: (await req("/auth/me", { bearer: tr.body.access_token })).status } as any) },
        "refresh is still usable": await (async () => { const r = await refresh(tr.body.refresh_token); tr.body.refresh_token = r.body.refresh_token; tr.body.access_token = r.body.access_token; return r.status })(),
        "refresh token (the whole connection)": { status: (await revoke(tr.body.refresh_token)).status, access: (await req("/auth/me", { bearer: tr.body.access_token })).status, refresh: brief(await refresh(tr.body.refresh_token)) },
        "unknown token": (await revoke("kzat_golden_unknown")).status,
        "client authentication fails": brief(await revoke(tr.body.refresh_token, { client_id: "kzc_golden_unknown" })),
    }

    // ---------------------------------------------------------------- role, stopping, ai.mcp_oauth.access
    const tx = await exchange(await approve({}, 1, { role: ROLE2 }))
    const AX = tx.body.access_token as string
    const appConfig = GetConfig("app") as Record<string, any>
    result["12 owner state and the setting that stops access"] = {
        "401 when the role is removed": await (async () => {
            await admin.query(`UPDATE ${T("users")} SET pg_roles = ARRAY[$2]::text[] WHERE uid = $1`, [USER_UID, ROLE])
            const r = (await req("/auth/me", { bearer: AX })).status
            await admin.query(`UPDATE ${T("users")} SET pg_roles = ARRAY[$2, $3]::text[] WHERE uid = $1`, [USER_UID, ROLE, ROLE2])
            return { "removed": r, "restored": (await req("/auth/me", { bearer: AX })).status }
        })(),
        "403 when disabled": await (async () => {
            await admin.query(`UPDATE ${T("users")} SET disabled_at = now() WHERE uid = $1`, [USER_UID])
            const r = brief(await req("/auth/me", { bearer: AX }))
            await admin.query(`UPDATE ${T("users")} SET disabled_at = NULL WHERE uid = $1`, [USER_UID])
            return { "disabled": r, "restored": (await req("/auth/me", { bearer: AX })).status }
        })(),
        "access: admin (a user token is 403)": await (async () => {
            appConfig.ai = { mcp_oauth: { access: "admin" } }
            try { return { me: brief(await req("/auth/me", { bearer: AX })), "consent screen": brief(await info((await authorize()).handle, { sid: userSid })) } } finally { delete appConfig.ai }
        })(),
        "access: none (closes the endpoints)": await (async () => {
            appConfig.ai = { mcp_oauth: { access: "none" } }
            try {
                return {
                    metadata: (await req("/.well-known/oauth-authorization-server")).status,
                    prm: (await req("/.well-known/oauth-protected-resource/api/mcp")).status,
                    authorize: (await req(`/oauth/authorize?client_id=${PUB}&redirect_uri=x`)).status,
                    token: (await refresh(tx.body.refresh_token)).status,
                    register: (await register({ redirect_uris: ["https://a.example.com/cb"] })).status,
                    "access token": brief(await req("/auth/me", { bearer: AX })),
                    "401 from /mcp (no resource_metadata)": await www(),
                }
            } finally { delete appConfig.ai }
        })(),
        "a local-admin connection is not usable (even if created)": await (async () => {
            const g = (await admin.query(`INSERT INTO ${T("mcp_oauth_grants")} (user_uid, client_id, redirect_uri, resource) VALUES ($1, $2, 'http://localhost/cb', $3) RETURNING uid`, [LOCAL_ADMIN_UID, PUB, RESOURCE])).rows[0].uid
            await admin.query(`INSERT INTO ${T("mcp_oauth_tokens")} (token_hash, grant_uid, kind, expires_at) VALUES ($1, $2, 'access', now() + interval '1 hour')`, [sha("kzat_golden_local_admin"), g])
            return (await req("/auth/me", { bearer: "kzat_golden_local_admin" })).status
        })(),
    }

    // ---------------------------------------------------------------- redirect URIs in strict mode
    const dbConfig = GetConfig("db") as Record<string, any>
    dbConfig.sql_mode = "strict"
    try {
        const uris = ["https://claude.ai/api/mcp/auth_callback", "https://app.example.com/cb", "http://127.0.0.1:3333/callback"]
        const strictReg = async () => (await register({ client_name: "golden-strict", token_endpoint_auth_method: "none", redirect_uris: uris })).body?.redirect_uris ?? null
        result["13 redirect URIs in strict mode"] = {
            "default (the main ones and loopback)": await strictReg(),
            "allow_loopback: false": await (async () => { appConfig.ai = { mcp_oauth: { allow_loopback: false } }; try { return await strictReg() } finally { delete appConfig.ai } })(),
            "redirect_uris configured": await (async () => { appConfig.ai = { mcp_oauth: { redirect_uris: ["https://app.example.com/cb"] } }; try { return await strictReg() } finally { delete appConfig.ai } })(),
            "clients registered in simple mode are also checked with the current rules": errOf(await info((await authorize({ redirect_uri: "https://app.example.com/cb" })).handle, { sid: userSid })),
        }
    } finally {
        dbConfig.sql_mode = "simple"
    }

    // ---------------------------------------------------------------- connections on My account
    await exchange(await approve({}, 1, { role: ROLE2 }))
    const otherCode = codeOf(await consent({ request: (await (async () => { const a = await authorize(); await info(a.handle, { sid: otherSid }); return a })()).handle, approve: true }, { sid: otherSid }))
    const otherTok = await exchange(otherCode)
    const list = await req("/auth/mcp_connections", { sid: userSid })
    const rows = list.body?.rows ?? []
    const otherGrant = (await req("/auth/mcp_connections", { sid: otherSid })).body.rows[0].uid
    result["14 connections on the my page"] = {
        "list (the owner's live ones)": { status: list.status, count: rows.length, first: _.omit(rows[0] ?? {}, ["uid", "client_id", "created_at", "last_used_at"]), "no secrets": !JSON.stringify(rows).includes("kz") || !/kz(at|rt)_/.test(JSON.stringify(rows)) },
        "another user's connection cannot be cut": brief(await req(`/auth/mcp_connection/${otherGrant}`, { method: "DELETE", sid: userSid })),
        "cut one": await (async () => {
            const r = await req(`/auth/mcp_connection/${otherGrant}`, { method: "DELETE", sid: otherSid })
            return { status: r.status, access: (await req("/auth/me", { bearer: otherTok.body.access_token })).status, refresh: brief(await refresh(otherTok.body.refresh_token)) }
        })(),
        "cut all": await (async () => {
            const r = await req("/auth/mcp_connections", { method: "DELETE", sid: userSid })
            return { status: r.status, count: r.body?.rows?.[0]?.count ?? r.body?.count, after: (await req("/auth/mcp_connections", { sid: userSid })).body?.rows?.length }
        })(),
        "local-admin cannot proceed to the consent screen": brief(await consent({ request: (await ready()).handle, approve: true }, { sid: localAdminSid })),
        "a code consented before cutting all is not usable either": await (async () => {
            const pending = await approve()
            await req("/auth/mcp_connections", { method: "DELETE", sid: userSid })
            return brief(await exchange(pending))
        })(),
        "Firebase reconfiguration (cuts only connections before that time)": await (async () => {
            const before = await exchange(await approve())
            const pending = await approve()
            await new Promise(r => setTimeout(r, 20))
            // Take times from the DB clock (if the local and VM clocks drift, the order flips at a 20 ms interval)
            const at: Date = (await admin.query("SELECT pg_catalog.clock_timestamp() AS t")).rows[0].t
            await new Promise(r => setTimeout(r, 20))
            const after = await exchange(await approve())
            const n = await RevokeMcpConnectionsOlderThan(USER_UID, at, "password")
            return {
                "number cut": n,
                "earlier connection": (await req("/auth/me", { bearer: before.body.access_token })).status,
                "code consented earlier": brief(await exchange(pending)),
                "later connection": (await req("/auth/me", { bearer: after.body.access_token })).status,
            }
        })(),
    }

    // ---------------------------------------------------------------- cleanup
    await admin.query(`UPDATE ${T("mcp_oauth_requests")} SET created_at = created_at - interval '2 days' WHERE params->>'state' LIKE 'golden-%'`)
    await admin.query(`UPDATE ${T("mcp_oauth_grants")} SET revoked_at = revoked_at - interval '2 days' WHERE user_uid = ANY($1) AND revoked_at IS NOT NULL`, [UIDS])
    const left = async () => ({
        requests: (await admin.query(`SELECT count(1)::int AS n FROM ${T("mcp_oauth_requests")} WHERE params->>'state' LIKE 'golden-%'`)).rows[0].n,
        grants: (await admin.query(`SELECT count(1)::int AS n FROM ${T("mcp_oauth_grants")} WHERE user_uid = ANY($1)`, [UIDS])).rows[0].n,
    })
    const before = await left()
    const cleaned = await CleanupMcpOauth()
    result["15 cleanup"] = { before, after: await left(), "returns counts": Object.keys(cleaned).sort() }

    // ---------------------------------------------------------------- for the screens
    const mcpInfo = async (sid: string) => { const r = await req("/ai/info", { sid }); return r.status === 200 ? r.body?.rows?.[0]?.mcp_oauth ?? null : brief(r) }
    const withAccess = async <T,>(access: string, f: () => Promise<T>) => { appConfig.ai = { mcp_oauth: { access } }; try { return await f() } finally { delete appConfig.ai } }
    const check = (mcp_oauth: unknown) => CheckAiConfig({ mcp_oauth } as any, undefined as any)
    result["16 for the screen"] = {
        "mcp_oauth of GET /ai/info (whether to show the my page section)": {
            "user": await mcpInfo(userSid),
            "local-admin": await mcpInfo(localAdminSid),
            "user with access: admin": await withAccess("admin", () => mcpInfo(userSid)),
            "access: none": await withAccess("none", () => mcpInfo(userSid)),
        },
        "config shape (ai.mcp_oauth of CheckAiConfig)": {
            "absent": await check(undefined),
            "all valid": await check({ access: "admin", access_token_ttl_sec: 600, refresh_token_ttl_days: 7, redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1/cb"], allow_loopback: false }),
            "empty allow list": await check({ redirect_uris: [] }),
            "unknown access": await check({ access: "everyone" }),
            "lifetime is 0": await check({ access_token_ttl_sec: 0 }),
            "lifetime is a string": await check({ refresh_token_ttl_days: "30" }),
            "allow list is a string": await check({ redirect_uris: "https://claude.ai/api/mcp/auth_callback" }),
            "http redirect URI (not loopback)": await check({ redirect_uris: ["http://example.com/cb"] }),
            "with a fragment": await check({ redirect_uris: ["https://example.com/cb#x"] }),
            "allow_loopback is a string": await check({ allow_loopback: "false" }),
            "mcp_oauth is an array": await check([]),
            "lifetime is a decimal": await check({ access_token_ttl_sec: 0.5 }),
            "exactly the limit": await check({ access_token_ttl_sec: 86400, refresh_token_ttl_days: 3650 }),
            "access lifetime exceeds the limit": await check({ access_token_ttl_sec: 86401 }),
            "refresh lifetime exceeds the limit": await check({ refresh_token_ttl_days: 3651 }),
        },
    }

    // ---------------------------------------------------------------- fixes after review
    {
        const ttlOf = async (mcp_oauth: Record<string, unknown>) => { appConfig.ai = { mcp_oauth }; try { const c = GetMcpOauthConfig(); return [c.accessTtlSec, c.refreshTtlMs / 86400000] } finally { delete appConfig.ai } }
        const named = await register({ client_name: "golden-\u202Eevil\u0007name\u2066", token_endpoint_auth_method: "none", redirect_uris: ["https://named.example.com/cb"] })
        const review: Record<string, unknown> = {
            "the reading side also uses the default outside the range": { "decimal": await ttlOf({ access_token_ttl_sec: 0.5 }), "too large": await ttlOf({ access_token_ttl_sec: 1e13, refresh_token_ttl_days: 2e8 }), "exactly the limit": await ttlOf({ access_token_ttl_sec: 86400, refresh_token_ttl_days: 3650 }) },
            "control characters are removed from the claimed name": named.body?.client_name ?? brief(named),
        }
        dbConfig.sql_mode = "strict"
        try {
            appConfig.ai = { mcp_oauth: { redirect_uris: ["https://App.Example.com:443/cb"] } }
            const reg = await register({ client_name: "golden-review", token_endpoint_auth_method: "none", redirect_uris: ["https://app.example.com/cb"] })
            const a = await authorize({ client_id: reg.body?.client_id, redirect_uri: "https://app.example.com/cb" })
            const opened = await info(a.handle, { sid: userSid })
            review["the allow list is compared after normalizing as URLs"] = { "registration": reg.body?.redirect_uris ?? brief(reg), "consent screen": opened.status, strict: opened.body?.rows?.[0]?.strict ?? null }
            appConfig.ai = { mcp_oauth: { redirect_uris: [] } }
            review["removed from the allow list after opening the consent screen"] = {
                "[Allow]": errOf(await consent({ request: a.handle, approve: true, role: ROLE })),
                "no longer usable": brief(await consent({ request: a.handle, approve: true, role: ROLE })),
            }
        } finally {
            delete appConfig.ai
            dbConfig.sql_mode = "simple"
        }
        result["17 allow list edge cases"] = review
    }

    // ---------------------------------------------------------------- private_key_jwt and the reasons for a closed ticket
    {
        const k1 = await generateKeyPair("RS256", { extractable: true })
        const k2 = await generateKeyPair("RS256", { extractable: true })
        const kOther = await generateKeyPair("RS256", { extractable: true })
        const jwkOf = async (k: CryptoKeyPair, kid: string) => ({ ...(await exportJWK(k.publicKey)), kid, alg: "RS256", use: "sig" })
        let pkDoc: Record<string, unknown> = {
            client_id: PK_ID, client_name: "golden-pk", redirect_uris: ["https://pk.example.com/cb"],
            token_endpoint_auth_method: "private_key_jwt", jwks_uri: PK_JWKS, token_endpoint_auth_signing_alg: "RS256",
        }
        let jwks: { keys: unknown[] } = { keys: [await jwkOf(k1, "k1")] }
        const fetched: string[] = []
        SetMcpMetadataFetcher(async url => {
            fetched.push(url)
            if (url === PK_ID) { return pkDoc }
            if (url === PK_JWKS) { return jwks }
            throw new Error("unknown url")
        })
        ClearMcpJwksCache()
        const jwksFetches = () => fetched.filter(u => u === PK_JWKS).length
        const TOKEN_URL = `${ORIGIN}/api/oauth/token`
        let jtiNo = 0
        /** Builds a client_assertion (the default is the correct one: iss=sub=PK_ID, aud=token endpoint, exp 60 seconds, with jti) */
        const assertionOf = async (o: { key?: CryptoKeyPair, kid?: string, alg?: string, aud?: string | string[], iss?: string, sub?: string, expIn?: number, jti?: string | null } = {}) => {
            const jti = o.jti === undefined ? `golden-jti-${++jtiNo}` : o.jti
            if (jti) { usedJti.push(jti) }
            const now = Math.floor(Date.now() / 1000)
            const jwt = new SignJWT({ ...(jti ? { jti } : {}) })
                .setProtectedHeader({ alg: o.alg ?? "RS256", kid: o.kid ?? "k1" })
                .setIssuer(o.iss ?? PK_ID).setSubject(o.sub ?? PK_ID).setAudience(o.aud ?? TOKEN_URL)
                .setIssuedAt(now).setExpirationTime(now + (o.expIn ?? 60))
            return jwt.sign((o.key ?? k1).privateKey)
        }
        const withAssertion = (a: string, extra: Record<string, string> = {}) => ({ client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: a, ...extra })
        const pkApprove = () => approve({ client_id: PK_ID, redirect_uri: "https://pk.example.com/cb" }, 4)
        const pkExchange = (code: string, extra: Record<string, string>, headers: Record<string, string> = {}) =>
            token({ grant_type: "authorization_code", code, redirect_uri: "https://pk.example.com/cb", code_verifier: verifier(4), ...extra }, headers)
        const pkWith = async (o: Parameters<typeof assertionOf>[0] = {}, extra: Record<string, string> = {}) => brief(await pkExchange(await pkApprove(), withAssertion(await assertionOf(o), extra)))

        const pkInfo = await info((await authorize({ client_id: PK_ID, redirect_uri: "https://pk.example.com/cb" }, 4)).handle, { sid: userSid })
        const storedAuth = (await admin.query(`SELECT client->'auth' AS auth FROM ${T("mcp_oauth_requests")} WHERE params->>'client_id' = $1 AND checked_at IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [PK_ID])).rows[0]?.auth
        const fetchedBeforeToken = fetched.length
        const goodCode = await pkApprove()
        const good = await pkExchange(goodCode, withAssertion(await assertionOf()))
        const grantAuth = (await admin.query(`SELECT g.client_auth FROM ${T("mcp_oauth_grants")} g JOIN ${T("mcp_oauth_requests")} r ON r.grant_uid = g.uid WHERE r.code_hash = $1`, [sha(goodCode)])).rows[0]?.client_auth
        const noAssertionCode = await pkApprove()
        const sameJti = await assertionOf()
        result["18 private_key_jwt"] = {
            "consent screen": { status: pkInfo.status, ..._.pick(pkInfo.body?.rows?.[0] ?? {}, ["client_name", "client_kind", "redirect_host"]) },
            "key location kept on the handle": storedAuth,
            "valid client_assertion (aud is the token endpoint)": { result: shapeOf(good), "URLs fetched": _.uniq(fetched.slice(fetchedBeforeToken)) },
            "key location copied to the connection": grantAuth,
            "aud is the issuer": await pkWith({ aud: ORIGIN }),
            "aud is the revocation endpoint": await pkWith({ aud: `${ORIGIN}/api/oauth/revoke` }),
            "aud is an array (includes the issuer)": await pkWith({ aud: ["https://other.example.jp", ORIGIN] }),
            "client_id only (came as none)": brief(await pkExchange(noAssertionCode, { client_id: PK_ID })),
            "a failed code is no longer usable": brief(await pkExchange(noAssertionCode, withAssertion(await assertionOf()))),
            "aud is another server": await pkWith({ aud: "https://other.example.jp/api/oauth/token" }),
            "jti reuse": await (async () => {
                const first = brief(await pkExchange(await pkApprove(), withAssertion(sameJti)))
                return { "first": first, "second": brief(await pkExchange(await pkApprove(), withAssertion(sameJti))) }
            })(),
            "no jti": await pkWith({ jti: null }),
            "exp is 10 minutes ahead": await pkWith({ expIn: 600 }),
            "exp is 5 minutes ahead (accepted)": await pkWith({ expIn: 300 }),
            "expired": await pkWith({ expIn: -120 }),
            "signed with another key (same kid)": await pkWith({ key: kOther }),
            "unknown kid (refetched only once)": await (async () => { const n = jwksFetches(); const r = await pkWith({ key: kOther, kid: "unknown" }); return { result: r, "public key refetch count": jwksFetches() - n } })(),
            "HS256 (shared secret)": await (async () => {
                const now = Math.floor(Date.now() / 1000)
                const a = await new SignJWT({ jti: `golden-jti-hs-${++jtiNo}` }).setProtectedHeader({ alg: "HS256", kid: "k1" })
                    .setIssuer(PK_ID).setSubject(PK_ID).setAudience(TOKEN_URL).setIssuedAt(now).setExpirationTime(now + 60).sign(new TextEncoder().encode("x".repeat(32)))
                return brief(await pkExchange(await pkApprove(), withAssertion(a)))
            })(),
            "iss and sub differ": await pkWith({ sub: "https://pk.example.com/oauth/other.json" }),
            "client_id in the body differs": await pkWith({}, { client_id: CIMD_ID }),
            "also sends client_secret": await pkWith({}, { client_secret: "x" }),
            "also sends Basic": brief(await pkExchange(await pkApprove(), withAssertion(await assertionOf()), { authorization: `Basic ${Buffer.from(`${PK_ID}:x`).toString("base64")}` })),
            "different client_assertion_type": brief(await pkExchange(await pkApprove(), { ...withAssertion(await assertionOf()), client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:saml2-bearer" })),
            "not JWT-shaped": brief(await pkExchange(await pkApprove(), withAssertion("not-a-jwt"))),
            "key rotated (refetched with the new kid)": await (async () => {
                jwks = { keys: [await jwkOf(k2, "k2")] }
                const n = jwksFetches()
                const r = await pkWith({ key: k2, kid: "k2" })
                return { result: r, "public key refetch count": jwksFetches() - n, "old key": await pkWith({ key: k1, kid: "k1" }) }
            })(),
        }
        jwks = { keys: [await jwkOf(k2, "k2")] }
        const pk2 = (o: Parameters<typeof assertionOf>[0] = {}) => assertionOf({ key: k2, kid: "k2", ...o })

        // refresh and revocation endpoint
        const t = await pkExchange(await pkApprove(), withAssertion(await pk2()))
        const pkRefresh = (rt: string, extra: Record<string, string>) => token({ grant_type: "refresh_token", refresh_token: rt, ...extra })
        const noAssert = await pkRefresh(t.body.refresh_token, { client_id: PK_ID })
        const okRefresh = await pkRefresh(t.body.refresh_token, withAssertion(await pk2()))
        const pkRevoke = (tok: string, extra: Record<string, string>) => req("/oauth/revoke", { method: "POST", form: { token: tok, ...extra } })
        result["19 private_key_jwt refresh and revocation endpoint"] = {
            "refresh without client_assertion": brief(noAssert),
            "the refresh token is still usable afterwards (not revoked)": shapeOf(okRefresh),
            "refresh (aud is the issuer)": shapeOf(await pkRefresh(okRefresh.body.refresh_token, withAssertion(await pk2({ aud: ORIGIN }))).then(r => { okRefresh.body.refresh_token = r.body.refresh_token; return r })),
            "revocation endpoint without client_assertion": { result: brief(await pkRevoke(okRefresh.body.refresh_token, { client_id: PK_ID })), "still usable": (await req("/auth/me", { bearer: okRefresh.body.access_token })).status },
            "revocation endpoint (aud is the revocation endpoint)": { status: (await pkRevoke(okRefresh.body.refresh_token, withAssertion(await pk2({ aud: `${ORIGIN}/api/oauth/revoke` })))).status, access: (await req("/auth/me", { bearer: okRefresh.body.access_token })).status },
            "revoking an unknown token (200)": (await pkRevoke("kzat_golden_unknown", withAssertion(await pk2()))).status,
            "a none client sends client_assertion": await (async () => {
                SetMcpMetadataFetcher(async url => {
                    if (url === CIMD_ID) { return { client_id: CIMD_ID, client_name: "golden-cimd", redirect_uris: ["https://client.example.com/cb"], token_endpoint_auth_method: "none" } }
                    throw new Error("unknown url")
                })
                const code = await approve({ client_id: CIMD_ID, redirect_uri: "https://client.example.com/cb" }, 3)
                const a = await assertionOf({ key: k2, kid: "k2", iss: CIMD_ID, sub: CIMD_ID })
                return brief(await token({ grant_type: "authorization_code", code, redirect_uri: "https://client.example.com/cb", code_verifier: verifier(3), ...withAssertion(a) }))
            })(),
            "a dynamically registered client sends client_assertion": brief(await exchange(await approve(), withAssertion(await pk2({ iss: PUB, sub: PUB })))),
        }

        // Shape of the CIMD document (consent screen) and the reasons for a closed ticket
        const docInfo = async (d: Record<string, unknown> | null) => {
            SetMcpMetadataFetcher(async () => { if (!d) { throw new Error("x") } return d })
            const a = await authorize({ client_id: PK_ID, redirect_uri: "https://pk.example.com/cb" }, 4)
            const first = errOf(await info(a.handle, { sid: userSid }))
            return { "first": first, "second (same browser)": errOf(await info(a.handle, { sid: userSid })), "another browser": brief(await info(a.handle, { sid: userSid, browser: false })) }
        }
        const base = { client_id: PK_ID, client_name: "golden-pk", redirect_uris: ["https://pk.example.com/cb"], token_endpoint_auth_method: "private_key_jwt" }
        result["20 CIMD private_key_jwt document and the reason a handle is closed"] = {
            "no jwks_uri": await docInfo(base),
            "jwks_uri is http": await docInfo({ ...base, jwks_uri: "http://pk.example.com/jwks.json" }),
            "only jwks inside the document": await docInfo({ ...base, jwks: { keys: [] } }),
            "alg is HS256": await docInfo({ ...base, jwks_uri: PK_JWKS, token_endpoint_auth_signing_alg: "HS256" }),
            "alg is ES256 (accepted)": (await (async () => {
                SetMcpMetadataFetcher(async () => ({ ...base, jwks_uri: PK_JWKS, token_endpoint_auth_signing_alg: "ES256" }))
                return info((await authorize({ client_id: PK_ID, redirect_uri: "https://pk.example.com/cb" }, 4)).handle, { sid: userSid })
            })()).status,
            "declares client_secret_basic": await docInfo({ ...base, token_endpoint_auth_method: "client_secret_basic" }),
            "document cannot be fetched": await docInfo(null),
            "the error returned to the redirect URI is the same": await (async () => {
                SetMcpMetadataFetcher(async () => ({ ...base, jwks_uri: PK_JWKS }))
                const a = await authorize({ client_id: PK_ID, redirect_uri: "https://pk.example.com/cb", code_challenge: undefined }, 4)
                const first = errOf(await info(a.handle, { sid: userSid }))
                return { "first": first, "second": errOf(await info(a.handle, { sid: userSid })) }
            })(),
            "reading after a consented handle finds nothing": await (async () => {
                SetMcpMetadataFetcher(async () => ({ ...base, jwks_uri: PK_JWKS }))
                const a = await ready({ client_id: PK_ID, redirect_uri: "https://pk.example.com/cb" }, 4)
                await consent({ request: a.handle, approve: false })
                return brief(await info(a.handle, { sid: userSid }))
            })(),
        }

        // Cleanup: remove the jti one day after expiry
        await admin.query(`UPDATE ${T("mcp_oauth_assertions")} SET expires_at = expires_at - interval '2 days' WHERE jti_hash = ANY($1)`, [usedJti.map(j => sha(`${PK_ID}\n${j}`))])
        const leftJti = async () => (await admin.query(`SELECT count(1)::int AS n FROM ${T("mcp_oauth_assertions")} WHERE jti_hash = ANY($1)`, [usedJti.map(j => sha(`${PK_ID}\n${j}`))])).rows[0].n
        const beforeJti = await leftJti()
        const cleanedJti = await CleanupMcpOauth()
        result["21 jti cleanup"] = { "remained": beforeJti > 0, "after deletion": await leftJti(), "returns counts": "assertions" in cleanedJti }
        SetMcpMetadataFetcher(null)
        ClearMcpJwksCache()
    }
} finally {
    SetMcpMetadataFetcher(null)
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
    server.close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
process.exit(0)
