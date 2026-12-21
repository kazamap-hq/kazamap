// Golden test for Bearer JWTs (bearerVerifier in gateway/auth.ts).
//
// - Only the IdP in auth.yaml is trusted: the discovery issuer and jwks_uri, the configured client_id (audience), and the signing algorithms the IdP declares
// - Accepted tokens: registered automatically as role: user the first time, the same uid the second time. A non-string email claim is not used (registration still works)
// - Rejected tokens (all become guest, never 401): another IdP (its own key and JWKS; the api does not fetch from that IdP),
//   only iss is genuine but the key differs, another audience, expired, a signing algorithm the IdP does not declare, no sub
// - If auth.yaml is password, even a valid token is not used
//
//   cd api && npx tsx test/golden/bearer_jwt.ts
//
// The fake IdP runs on local https (openid-client discovery requires https). The certificate is generated with openssl each time, and certificate verification is turned off for this process only.
// Uses the dev DB (GOLDEN_SUPERUSER_URL). No Redis (this path does not go through cookie sessions)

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
const GOLDEN_PATH = path.join(HERE, "bearer_jwt.golden.json")
const CLIENT_ID = "golden-bjwt-client"
const SUB_PREFIX = "gold-bjwt-"

// Accept the fake IdP's self-signed certificate (the only outbound https in this process is to the fake IdP)
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
const certDir = mkdtempSync(path.join(os.tmpdir(), "kz-golden-bjwt-"))
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-keyout", path.join(certDir, "key.pem"), "-out", path.join(certDir, "cert.pem")], { stdio: "ignore" })
const tls = { key: readFileSync(path.join(certDir, "key.pem")), cert: readFileSync(path.join(certDir, "cert.pem")) }

type Key = { kid: string, alg: string, privateKey: CryptoKey, jwk: Record<string, unknown> }
const makeKey = async (kid: string, alg: string): Promise<Key> => {
    const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true })
    return { kid, alg, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg, use: "sig" } }
}

/** The fake IdP (discovery and JWKS only). hits counts the requests received */
const startIdp = async (keys: Key[], algs: string[]) => {
    const idp = { issuer: "", hits: 0, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
    const server = https.createServer(tls, (req, res) => {
        idp.hits++
        const body = req.url === "/.well-known/openid-configuration"
            ? {
                issuer: idp.issuer, jwks_uri: `${idp.issuer}/jwks`,
                authorization_endpoint: `${idp.issuer}/authorize`, token_endpoint: `${idp.issuer}/token`,
                response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: algs,
            }
            : req.url === "/jwks" ? { keys: keys.map(k => k.jwk) } : null
        res.writeHead(body ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}))
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    idp.issuer = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
    return idp
}

const rsa = await makeKey("good-rs", "RS256")
// A key that is in the real IdP's JWKS but not covered by the discovery's signing algorithms
const ec = await makeKey("good-ec", "ES256")
const evilKey = await makeKey("evil-rs", "RS256")
const good = await startIdp([rsa, ec], ["RS256"])
const evil = await startIdp([evilKey], ["RS256"])

const authYaml = { type: "oidc", issuer_url: good.issuer, client_id: CLIENT_ID, client_secret: "x" }
setupConfig({ role_check_cache_sec: 0 })
writeFileSync(path.join(process.env.CONFIG_DIR!, "auth.yaml"), yaml.dump(authYaml))

const { default: AppRouter } = await import("@src/router")
const { default: AuthGateway } = await import("@src/gateway/auth")
const { Put: PutConfig } = await import("kazamap-shared/helpers/config")
const { Close } = await import("kazamap-shared/helpers/db")
const { SetUserDisabled } = await import("@src/manager/users")

type Claims = { iss?: string, aud?: string, sub?: string, exp?: string, extra?: Record<string, unknown> }
const token = (key: Key, { iss = good.issuer, aud = CLIENT_ID, sub, exp = "5m", extra = {} }: Claims) => {
    const jwt = new SignJWT({ email: `${sub ?? "nosub"}@example.jp`, name: sub ?? "nosub", ...extra })
        .setProtectedHeader({ alg: key.alg, kid: key.kid }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp)
    return (sub ? jwt.setSubject(SUB_PREFIX + sub) : jwt).sign(key.privateKey)
}

/** GET /auth/me through AuthGateway -> router (uid only as present or absent) */
const me = (jwt: string) => new Promise<unknown>(resolve => {
    let status = 200
    let sent: unknown
    const done = (b: any) => {
        const u = b?.rows?.[0]
        resolve(u ? { status, role: u.role, uid: !!u.uid, isApi: u.isApi } : status)
    }
    const res: any = {
        status: (s: number) => { status = s; return res },
        json: (b: unknown) => { done(b); return res },
        send: (b: unknown) => { sent = b; return res },
        set: () => res, cookie: () => res, redirect: () => res,
        end: () => { done(sent); return res },
        writableEnded: false,
    }
    const req: any = { method: "GET", path: "/auth/me", url: "/auth/me", cookies: {}, query: {}, headers: { authorization: `Bearer ${jwt}` }, body: {} }
    void AuthGateway(req, res, () => AppRouter(req, res))
})

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const users = async () => (await admin.query(
    `SELECT subject, provider = $1 AS provider_is_issuer, email, display_name, role, pg_catalog.count(*) OVER (PARTITION BY subject)::int AS versions
     FROM ${SYSTEM_SCHEMA}.users WHERE subject LIKE $2 ORDER BY subject`, [good.issuer, `${SUB_PREFIX}%`])).rows
const cleanup = () => admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE subject LIKE $1`, [`${SUB_PREFIX}%`])
const result: Record<string, unknown> = {}

try {
    await cleanup()

    result["01 tokens that pass"] = {
        "first time (auto-registered)": await me(await token(rsa, { sub: "ok" })),
        "second time (same user)": await me(await token(rsa, { sub: "ok" })),
        "email claim is not a string (registered without using it)": await me(await token(rsa, { sub: "odd", extra: { email: { v: 1 }, name: 5 } })),
    }

    const evilHits = evil.hits
    result["02 tokens that do not pass (guest)"] = {
        "another IdP (its own key and JWKS)": await me(await token(evilKey, { iss: evil.issuer, sub: "evil" })),
        "the api does not fetch from another IdP": evil.hits === evilHits,
        "only iss is genuine, the key is different": await me(await token(evilKey, { sub: "forged" })),
        "different audience": await me(await token(rsa, { aud: "other-client", sub: "aud" })),
        "expired": await me(await token(rsa, { sub: "expired", exp: "-1m" })),
        "signing algorithm the IdP does not advertise (the JWKS has the key)": await me(await token(ec, { sub: "alg" })),
        "no sub": await me(await token(rsa, {})),
        "string that is not a JWT": await me("not-a-jwt"),
    }

    PutConfig("auth", { type: "password", min_length: 12 })
    result["03 auth.yaml is password"] = { "a valid token is not used": await me(await token(rsa, { sub: "pw" })) }
    PutConfig("auth", authYaml)
    result["04 back to oidc"] = { "passes again": await me(await token(rsa, { sub: "ok" })) }

    // Authentication strength settings (require_mfa, require_acr, max_age_seconds; CheckOidcAssurance in manager/auth_config.ts). A token that does not satisfy them is a guest and is not registered
    const nowSec = Math.floor(Date.now() / 1000)
    PutConfig("auth", { ...authYaml, require_mfa: true })
    result["05 require_mfa"] = {
        "no amr": await me(await token(rsa, { sub: "mfa-none" })),
        "amr is only pwd": await me(await token(rsa, { sub: "mfa-pwd", extra: { amr: ["pwd"] } })),
        "amr is not an array": await me(await token(rsa, { sub: "mfa-str", extra: { amr: "mfa" } })),
        "amr has otp": await me(await token(rsa, { sub: "mfa-ok", extra: { amr: ["pwd", "otp"] } })),
        "amr has mfa": await me(await token(rsa, { sub: "mfa-ok", extra: { amr: ["mfa"] } })),
    }
    PutConfig("auth", { ...authYaml, require_mfa: "false" })
    result["06 require_mfa is the string false"] = { "passes without amr": await me(await token(rsa, { sub: "ok" })) }
    PutConfig("auth", { ...authYaml, require_acr: "urn:golden:acr:2" })
    result["07 require_acr"] = {
        "no acr": await me(await token(rsa, { sub: "acr-none" })),
        "different acr": await me(await token(rsa, { sub: "acr-other", extra: { acr: "urn:golden:acr:1" } })),
        "same acr": await me(await token(rsa, { sub: "acr-ok", extra: { acr: "urn:golden:acr:2" } })),
    }
    PutConfig("auth", { ...authYaml, max_age_seconds: 600 })
    result["08 max_age_seconds"] = {
        "no auth_time": await me(await token(rsa, { sub: "age-none" })),
        "auth_time is old": await me(await token(rsa, { sub: "age-old", extra: { auth_time: nowSec - 3600 } })),
        "auth_time is a string": await me(await token(rsa, { sub: "age-str", extra: { auth_time: String(nowSec) } })),
        "auth_time is within range": await me(await token(rsa, { sub: "age-ok", extra: { auth_time: nowSec - 60 } })),
    }
    PutConfig("auth", authYaml)

    // A disabled user gets 403 user_disabled (not downgraded to guest, not recreated). Re-enabling makes it work again
    const okUid = (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.users_live WHERE subject = $1`, [`${SUB_PREFIX}ok`])).rows[0].uid as string
    result["08b disabled user"] = {
        "disable": await SetUserDisabled(okUid, { disabled: true }, "golden"),
        "disabled user": await me(await token(rsa, { sub: "ok" })),
        "re-enable": await SetUserDisabled(okUid, { disabled: false }, "golden"),
        "re-enabled user": await me(await token(rsa, { sub: "ok" })),
    }

    result["09 registered users"] = await users()
} finally {
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Close()
    await good.close()
    await evil.close()
    rmSync(certDir, { recursive: true, force: true })
}

compareGolden(GOLDEN_PATH, result)
