// Golden test for the authentication strength settings of OIDC sign-in (GET /auth/login and GET /auth/callback of service/auth.ts).
// See OidcAuthRequestParams and CheckOidcAssurance of manager/auth_config.ts.
//
// - login: require_acr is sent to the IdP as acr_values and max_age_seconds as max_age. Nothing is added without settings (require_mfa alone adds nothing either).
// - callback: if amr, acr and auth_time of the ID token do not satisfy the settings, go back to the sign-in screen with sso_error on the return URL (no session is created, the user is not registered, and the guest session from before sign-in is deleted). If satisfied: 302 and a new session.
// - require_acr is satisfied if it matches any of the space-separated values
// - when the IdP is unreachable (discovery fails), both login and callback go back to the sign-in screen with sso_error=idp_unavailable
// - when sign-in did not complete at the IdP (callback got an error, or the token exchange failed), go back to the sign-in screen with sso_error=idp_error
// - callback with no sign-in in progress (no cookie, expired, or signed in already): back to the sign-in screen, or to / when signed in; the session is kept
// - the reason is never added to a return URL that leaves the site after normalization (/.//host)
// - the same check for the Bearer JWT is in bearer_jwt.ts
// - public URL of the screens: the redirect_uri of login comes from public_url of app.yaml. Even if public_url changes while at the IdP, the token exchange of callback
//   sends the same redirect_uri as at login (RFC 6749 section 4.1.3)
//
//   cd api && npx tsx test/golden/oidc_login.ts
//
// The fake IdP is local https (discovery, JWKS and token endpoints; built like bearer_jwt.ts). The certificate is made with openssl every time, and certificate verification is turned off for this process only.
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; default redis://localhost:6380/15; keys are prefixed with golden_oidc: and removed at the end)

import "ansuko/plugins/prototype"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import https from "node:https"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "oidc_login.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
const CLIENT_ID = "golden-oidc-client"
const SUB_PREFIX = "gold-oidc-"
const ACR = "urn:golden:acr:2"

// Accept the self-signed certificate of the local fake IdP (the only outgoing https of this process is to the fake IdP)
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
process.env.API_BASE_URL = "http://localhost:3000/api"
const certDir = mkdtempSync(path.join(os.tmpdir(), "kz-golden-oidc-"))
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-keyout", path.join(certDir, "key.pem"), "-out", path.join(certDir, "cert.pem")], { stdio: "ignore" })
const tls = { key: readFileSync(path.join(certDir, "key.pem")), cert: readFileSync(path.join(certDir, "cert.pem")) }

const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true })
const jwk = { ...(await exportJWK(publicKey)), kid: "good-rs", alg: "RS256", use: "sig" }

/** The fake IdP (discovery, JWKS, token). The token endpoint returns the ID token of the claims set just before, and remembers the redirect_uri it was sent. */
const idp = { issuer: "", claims: {} as Record<string, unknown>, tokenRedirectUri: null as string | null }
const server = https.createServer(tls, async (req, res) => {
    const json = (body: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
    if (req.url === "/.well-known/openid-configuration") {
        return json({
            issuer: idp.issuer, jwks_uri: `${idp.issuer}/jwks`,
            authorization_endpoint: `${idp.issuer}/authorize`, token_endpoint: `${idp.issuer}/token`,
            response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
        })
    }
    if (req.url === "/jwks") { return json({ keys: [jwk] }) }
    if (req.url === "/token") {
        let body = ""
        for await (const chunk of req) { body += chunk }
        idp.tokenRedirectUri = new URLSearchParams(body).get("redirect_uri")
        const idToken = await new SignJWT(idp.claims).setProtectedHeader({ alg: "RS256", kid: "good-rs" })
            .setIssuer(idp.issuer).setAudience(CLIENT_ID).setIssuedAt().setExpirationTime("5m").sign(privateKey)
        return json({ access_token: "golden-access-token", token_type: "Bearer", expires_in: 300, id_token: idToken })
    }
    return json({}, 404)
})
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
idp.issuer = `https://127.0.0.1:${(server.address() as AddressInfo).port}`

const authYaml = { type: "oidc", issuer_url: idp.issuer, client_id: CLIENT_ID, client_secret: "x" }
setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump(authYaml))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_oidc:"

const { Services } = await import("@src/service/index")
const { Put: PutConfig } = await import("kazamap-shared/helpers/config")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { COOKIE_NAME, createSession, getSession } = await import("@src/manager/session")
const { SetUserDisabled } = await import("@src/manager/users")

const guest = { userInfo: { user: { isApi: false, role: "guest" } } }
const service = (name: string) => (Services.auth[name] as [Function, unknown])[0]

/** GET /auth/login. Of the URL sent to the IdP, the authentication strength parameters and the session cookie */
const login = async () => {
    const res = await service("get_login")({ path: ["login"], queryString: {} }, guest)
    const url = new URL(res.redirectTo)
    return { sid: res.cookies?.[0]?.value as string, state: url.searchParams.get("state")!, acr_values: url.searchParams.get("acr_values"), max_age: url.searchParams.get("max_age") }
}

/** GET /auth/login with a return URL */
const loginTo = async (returnTo: string) => {
    const res = await service("get_login")({ path: ["login"], queryString: { return_to: returnTo } }, guest)
    return { sid: res.cookies?.[0]?.value as string, state: new URL(res.redirectTo).searchParams.get("state")! }
}

/** login -> callback (the IdP returns an ID token of the claims). If it passes, the user of the new session */
const signIn = async (sub: string, claims: Record<string, unknown> = {}, returnTo?: string) => {
    const { sid, state } = returnTo ? await loginTo(returnTo) : await login()
    idp.claims = { sub: SUB_PREFIX + sub, email: `${sub}@example.jp`, name: sub, ...claims }
    const res = await service("get_callback")(
        { path: ["callback"], queryString: {}, url: `/auth/callback?code=golden-code&state=${encodeURIComponent(state)}` },
        { ...guest, cookies: { [COOKIE_NAME]: sid } })
    if (!res.redirectTo) { return { status: res.statusCode, body: res.body, cookie: !!res.cookies?.length } }
    if (!res.cookies?.length) { return { redirect: res.redirectTo, cookie: false, guest_session_left: !!(await getSession(sid)) } }
    const newSid = res.cookies?.[0]?.value as string
    const user = (await getSession(newSid))?.user
    return { redirect: res.redirectTo, new_sid: !!newSid && newSid !== sid, role: user?.role, uid: !!user?.uid }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const users = async () => (await admin.query(
    `SELECT subject, role FROM ${SYSTEM_SCHEMA}.users WHERE subject LIKE $1 ORDER BY subject`, [`${SUB_PREFIX}%`])).rows
const cleanup = () => admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE subject LIKE $1`, [`${SUB_PREFIX}%`])
const params = async () => { const { acr_values, max_age } = await login(); return { acr_values, max_age } }
const result: Record<string, unknown> = {}

try {
    await cleanup()
    await Redis.Clear()
    const nowSec = Math.floor(Date.now() / 1000)

    result["01 no settings"] = {
        "parameters sent to the IdP": await params(),
        "passes without amr, acr, auth_time": await signIn("plain"),
    }

    PutConfig("auth", { ...authYaml, require_mfa: true })
    result["02 require_mfa"] = {
        "parameters sent to the IdP (nothing added)": await params(),
        "no amr": await signIn("mfa-none"),
        "amr is only pwd": await signIn("mfa-pwd", { amr: ["pwd"] }),
        "amr has otp": await signIn("mfa-ok", { amr: ["pwd", "otp"] }),
    }

    PutConfig("auth", { ...authYaml, require_acr: ACR })
    result["03 require_acr"] = {
        "parameters sent to the IdP": await params(),
        "different acr": await signIn("acr-other", { acr: "urn:golden:acr:1" }),
        "same acr": await signIn("acr-ok", { acr: ACR }),
        "the reason is added even if the return URL has a query or #": await signIn("acr-return", { acr: "urn:golden:acr:1" }, "/table/abc?tab=history#x"),
    }

    PutConfig("auth", { ...authYaml, require_acr: `  urn:golden:acr:1 ${ACR} ` })
    result["03b require_acr with multiple values"] = {
        "parameters sent to the IdP (surrounding spaces removed, otherwise unchanged)": await params(),
        "none of them": await signIn("acrs-other", { acr: "urn:golden:acr:0" }),
        "first": await signIn("acrs-1", { acr: "urn:golden:acr:1" }),
        "second": await signIn("acrs-2", { acr: ACR }),
        "no acr": await signIn("acrs-none"),
    }

    PutConfig("auth", { ...authYaml, max_age_seconds: 600 })
    result["04 max_age_seconds"] = {
        "parameters sent to the IdP": await params(),
        "no auth_time": await signIn("age-none"),
        "auth_time is old": await signIn("age-old", { auth_time: nowSec - 3600 }),
        "auth_time is within range": await signIn("age-ok", { auth_time: nowSec - 60 }),
    }

    PutConfig("auth", { ...authYaml, require_mfa: true, require_acr: ACR, max_age_seconds: 600 })
    result["05 all three"] = {
        "parameters sent to the IdP": await params(),
        "only amr is satisfied": await signIn("all-amr", { amr: ["mfa"] }),
        "all satisfied": await signIn("all-ok", { amr: ["mfa"], acr: ACR, auth_time: nowSec - 60 }),
    }
    PutConfig("auth", authYaml)

    // A disabled user gets no session and goes back to the sign-in screen with the reason (sso_error=user_disabled). It is not recreated.
    const plainUid = (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.users_live WHERE subject = $1`, [`${SUB_PREFIX}plain`])).rows[0].uid as string
    result["05b disabled user"] = {
        "disable": await SetUserDisabled(plainUid, { disabled: true }, "golden"),
        "disabled user": await signIn("plain", {}, "/table/abc"),
        "re-enable": await SetUserDisabled(plainUid, { disabled: false }, "golden"),
        "re-enabled user": await signIn("plain"),
    }

    // When the IdP is unreachable (discovery fails), do not return a bare 502 but go back to the sign-in screen with the reason (sso_error=idp_unavailable)
    const unreachable = { ...authYaml, issuer_url: "https://idp.invalid" }
    const callbackAfter = async () => {
        const { sid, state } = await loginTo("/table/abc?tab=history")
        PutConfig("auth", unreachable)
        const res = await service("get_callback")(
            { path: ["callback"], queryString: {}, url: `/auth/callback?code=golden-code&state=${encodeURIComponent(state)}` },
            { ...guest, cookies: { [COOKIE_NAME]: sid } })
        return { redirect: res.redirectTo, cookie: !!res.cookies?.length, guest_session_left: !!(await getSession(sid)) }
    }
    const loginUnreachable = async (queryString: Record<string, string>) => {
        const res = await service("get_login")({ path: ["login"], queryString }, guest)
        return { status: res.statusCode, redirect: res.redirectTo, cookie: !!res.cookies?.length }
    }
    PutConfig("auth", unreachable)
    result["05c IdP unreachable"] = {
        "login": await loginUnreachable({}),
        "login (with return URL)": await loginUnreachable({ return_to: "/table/abc?tab=history#x" }),
        "login (a return URL on another site becomes /)": await loginUnreachable({ return_to: "//evil.example/" }),
        "callback (became unreachable after login)": await (async () => { PutConfig("auth", authYaml); return callbackAfter() })(),
    }
    PutConfig("auth", authYaml)

    // When sign-in did not complete at the IdP (callback got an error, or state does not match), do not return a bare 401 but go back with sso_error=idp_error
    // (otherwise cancelling in Cognito showed only the text "authentication failed")
    const callbackWith = async (query: (state: string) => string) => {
        const { sid, state } = await loginTo("/table/abc?tab=history")
        const res = await service("get_callback")(
            { path: ["callback"], queryString: {}, url: `/auth/callback?${query(state)}` },
            { ...guest, cookies: { [COOKIE_NAME]: sid } })
        return { status: res.statusCode, redirect: res.redirectTo, cookie: !!res.cookies?.length, guest_session_left: !!(await getSession(sid)) }
    }
    result["05d not completed at the IdP"] = {
        "error=access_denied (cancelled)": await callbackWith(state => `error=access_denied&error_description=cancelled&state=${encodeURIComponent(state)}`),
        "state does not match": await callbackWith(() => "code=golden-code&state=golden-wrong-state"),
    }

    // Going back to the IdP screen after a failed or finished sign-in calls callback with no sign-in in progress
    const callbackWithoutSignIn = async (sid?: string) => {
        const res = await service("get_callback")(
            { path: ["callback"], queryString: {}, url: "/auth/callback?code=golden-code&state=golden-state" },
            { ...guest, cookies: sid ? { [COOKIE_NAME]: sid } : {} })
        return { status: res.statusCode, redirect: res.redirectTo, cookie: !!res.cookies?.length, ...(sid ? { session_left: !!(await getSession(sid)) } : {}) }
    }
    const signedInSid = await createSession({ user: { isApi: false, role: "user" } })
    const noSignIn = {
        "no cookie": await callbackWithoutSignIn(),
        "the session is gone": await callbackWithoutSignIn("golden-no-such-session"),
        "signed in already": await callbackWithoutSignIn(signedInSid),
    }
    PutConfig("auth", { type: "password" })
    result["05e no sign-in in progress"] = { ...noSignIn, "not OIDC": await callbackWithoutSignIn() }
    PutConfig("auth", authYaml)

    // SECURITY (open redirect): dot segments that normalize to //host. The session is also written directly, so that ssoErrorBack is seen without SafeReturnTo
    const offSite = ["/.//evil.example", "/a/..//evil.example/x", "/%2e//evil.example", "/.\\\\evil.example"]
    const cancelled = async (sid: string, state: string) => (await service("get_callback")(
        { path: ["callback"], queryString: {}, url: `/auth/callback?error=access_denied&state=${encodeURIComponent(state)}` },
        { ...guest, cookies: { [COOKIE_NAME]: sid } })).redirectTo
    const offSiteResult: Record<string, unknown> = {}
    for (const value of offSite) {
        const { sid, state } = await loginTo(value)
        const rawSid = await createSession({ user: { isApi: false, role: "guest" }, oidcState: "golden-state", pkceVerifier: "golden-verifier", returnTo: value })
        offSiteResult[value] = { "via login": await cancelled(sid, state), "already in the session": await cancelled(rawSid, "golden-state") }
    }
    result["05f return URL that leaves the site after normalization"] = offSiteResult

    // The redirect_uri of login and the redirect_uri sent in the token exchange
    const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
    const appYaml = GetConfig<Record<string, unknown>>("app") || {}
    const urlsOfSignIn = async (sub: string, changeTo?: string) => {
        const res = await service("get_login")({ path: ["login"], queryString: {} }, guest)
        const url = new URL(res.redirectTo)
        const sid = res.cookies?.[0]?.value as string
        if (changeTo) { PutConfig("app", { ...appYaml, public_url: changeTo }) }
        idp.claims = { sub: SUB_PREFIX + sub, email: `${sub}@example.jp`, name: sub }
        idp.tokenRedirectUri = null
        const cb = await service("get_callback")(
            { path: ["callback"], queryString: {}, url: `/auth/callback?code=golden-code&state=${encodeURIComponent(url.searchParams.get("state")!)}` },
            { ...guest, cookies: { [COOKIE_NAME]: sid } })
        return { login: url.searchParams.get("redirect_uri"), token: idp.tokenRedirectUri, signed_in: !!cb.cookies?.length }
    }
    PutConfig("app", { ...appYaml, public_url: "https://map-a.example.jp" })
    result["07 screen URLs"] = {
        "from public_url": await urlsOfSignIn("url-a"),
        "public_url changed while at the IdP": await urlsOfSignIn("url-b", "https://map-b.example.jp"),
        "login after the change": await urlsOfSignIn("url-c"),
    }
    PutConfig("app", appYaml)

    result["06 registered users (only those who passed)"] = await users()
} finally {
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Close()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(certDir, { recursive: true, force: true })
}

compareGolden(GOLDEN_PATH, result)
