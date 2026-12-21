// Golden test for password reset (manager/password_token.ts, manager/password_reset.ts, /auth/password/* of service/auth.ts, and service/users.ts).
//
//
// - token: shape, lifetime, one use only, issuing a new one invalidates the previous one, expired and used are told apart, and used twice concurrently passes only once
// - "forgot password": the response does not change by whether the address exists or the user is of type password, rate limit, nothing is sent if there is no mail
// - setting the password: the link stays even if the rules reject it, a new version of users (the properties are cleared), all of that user's sessions are discarded, the count is cleared
// - the admin link: a URL to copy, sending, only for users of type password (local-admin and OIDC are excluded)
//
//   cd api && npx tsx test/golden/password_reset.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; default redis://localhost:6380/15; keys are prefixed with golden_pw: and removed at the end).
// Mail is replaced with SetMailTransport (nothing is sent). That response times are equal (sending happens after the response) is checked only structurally (deferred).

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "password_reset.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const PW_UID = "GOLD-PW-USER-000001"
const EN_UID = "GOLD-PW-USER-000002"
const ADMIN_UID = "GOLD-PW-LOCALADMIN1"
const OIDC_UID = "GOLD-PW-OIDC-USER01"
const UIDS = [PW_UID, EN_UID, ADMIN_UID, OIDC_UID]

const MAIL = { transport: "smtp", host: "smtp.example.jp", port: 587, from: "kazamap <noreply@example.jp>", default_locale: "ja_JP" }
setupConfig({ role_check_cache_sec: 0, mail: MAIL })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12, number_required: true }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_pw:"
process.env.API_BASE_URL = "https://kazamap.example.jp/api"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { Put: PutConfig } = await import("kazamap-shared/helpers/config")
const { SetMailTransport } = await import("@src/manager/mail")
const { resetAuthConfigCache } = await import("@src/manager/auth_config")
const { verifyPassword } = await import("@src/manager/password")
const { createSession, getSession } = await import("@src/manager/session")
const { CountSigninAttempt, SigninAttemptKey } = await import("@src/manager/signin_limit")
const Token = await import("@src/manager/password_token")
const { AcceptPasswordForgot, PasswordLinkMail } = await import("@src/manager/password_reset")

type Sent = { to: string[], subject: string, text: string }
const sent: Sent[] = []
SetMailTransport({ send: async (_mail, message) => { sent.push({ to: message.to, subject: message.subject, text: message.text }) } })

const call = async (service: string, method: string, routePath: string[], data?: Record<string, unknown>, queryString: Record<string, unknown> = {}) => {
    const def = Services[service][method] as [Function, unknown]
    const res = await def[0]({ path: routePath, queryString, data }, { userInfo: { user: { uid: "GOLD-PW-CALLER-0001", role: "admin" } } })
    const body = res.body as any
    if (res.statusCode && res.statusCode !== 200) { return { status: res.statusCode } }
    return body.result === false ? { result: false, reason: body.reason } : { result: true, ...(body.rows?.[0] ?? {}) }
}
const forgot = async (email: unknown) => {
    const n = sent.length
    const res = await call("auth", "post_password", ["forgot"], { email })
    // Sending happens after the response (deferred). The golden waits for it to finish.
    await new Promise(r => setTimeout(r, 300))
    return { response: res, sent_mails: sent.slice(n).map(maskMail) }
}
const setPassword = (token: unknown, password: unknown) => call("auth", "post_password", ["set"], { token, password })
const tokenState = (token: unknown) => call("auth", "post_password", ["token"], { token })
const passwordLink = (uid: string, send: boolean) => call("users", "post_index", [uid, "password_link"], { send })

const TOKEN_IN_URL = /https:\/\/kazamap\.example\.jp\/password\/set#token=([A-Za-z0-9_-]{43})/
const tokenOf = (s: Sent | string) => (typeof s === "string" ? s : s.text).match(TOKEN_IN_URL)?.[1] ?? null
const maskMail = (m: Sent) => ({ to: m.to, subject: m.subject, text: m.text.replace(TOKEN_IN_URL, "https://kazamap.example.jp/password/set#token=<TOKEN>").split("\n") })
const maskTime = (v: any) => v && typeof v === "object" && "expires_at" in v ? { ...v, expires_at: Number.isFinite(Date.parse(v.expires_at)) ? "<ISO>" : v.expires_at } : v

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

const SEED_SQL = `
DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid IN (${UIDS.map(u => `'${u}'`).join(",")});
INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, properties, default_locale) VALUES
    ('${PW_UID}', 'password', 'pw@example.jp', 'pw@example.jp', 'scrypt$old', 'pw', 'user', '{"password_change_required": true, "failed_login_attempts": 3, "locked_until": "2026-10-09T00:00:00Z", "note": "keep"}', NULL),
    ('${EN_UID}', 'password', 'en@example.jp', 'en@example.jp', 'scrypt$old', 'en', 'user', NULL, 'en_US'),
    ('${ADMIN_UID}', 'local-admin', 'admin', 'admin@example.jp', NULL, 'admin', 'admin', NULL, NULL),
    ('${OIDC_UID}', 'https://idp.example.jp', 'sub-1', 'oidc@example.jp', NULL, 'oidc', 'user', NULL, NULL);
`

try {
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(SEED_SQL)
    await Redis.Clear()

    result["00 constants"] = {
        lifetime: Token.PASSWORD_TOKEN_TTL_SEC,
        tombstone_time: Token.TOMBSTONE_SEC,
        default_rate_limit: Token.DEFAULT_RESET_LIMIT_PER_HOUR,
        rate_limit_key: Token.ResetRequestKey("PW@Example.jp"),
        rate_limit_key_ignores_case: Token.ResetRequestKey("PW@Example.jp") === Token.ResetRequestKey("pw@example.jp"),
    }

    result["01 what the sign-in screen shows"] = {
        "providers (with mail)": await call("auth", "get_providers", []),
        "provider (with mail)": await call("auth", "get_provider", []),
    }

    result["02 forgot: the response does not change by whether the address exists"] = {
        "wrong shape": await forgot("not-an-email"),
        "not registered": await forgot("nobody@example.jp"),
        "address of an OIDC user": await forgot("oidc@example.jp"),
        "address of a local-admin": await forgot("admin@example.jp"),
        "password user (surrounding spaces dropped)": await forgot("  pw@example.jp "),
        "English user": await forgot("en@example.jp"),
        "the acceptance shape is always the same (returns deferred)": await Promise.all(["nobody@example.jp", "x@example.jp"].map(async e => {
            const r = await AcceptPasswordForgot(e)
            return { result: r.result, deferred: typeof r.deferred }
        })),
    }

    // Rate limit: pw@example.jp has already been counted once. Up to 2 more are sent, and from the 4th nothing is sent (the response is the same).
    const limited = []
    for (let i = 0; i < 3; i++) { limited.push(await forgot("pw@example.jp")) }
    result["03 forgot: up to 3 per hour to the same address"] = limited.map(r => ({ response: r.response, sent_count: r.sent_mails.length }))

    // Case is ignored. The rate limit also counts it as the same address (used up above) -> clear it first
    result["03b forgot: case is ignored"] = { "same address after the limit is used up": (await forgot("PW@Example.jp")).sent_mails.length }
    await Redis.Clear()
    sent.length = 0
    result["03b forgot: case is ignored"]["sends (to the address as registered)"] = (await forgot("PW@Example.jp")).sent_mails.map((m: any) => m.to)

    // ---- token ----
    await Redis.Clear()
    sent.length = 0
    await forgot("pw@example.jp")
    const first = tokenOf(sent[0])!
    await forgot("pw@example.jp")
    const second = tokenOf(sent[1])!
    result["04 token state"] = {
        "shape (43 characters of base64url)": [first, second].map(t => /^[A-Za-z0-9_-]{43}$/.test(t)),
        "differs each time": first !== second,
        "the previous one (invalid after reissue)": await tokenState(first),
        "the latest one": maskTime(await tokenState(second)),
        "wrong shape": await tokenState("abc"),
        "none": await tokenState(undefined),
        "only hashes in Redis": (await Redis.Keys("pwtoken:*")).every(k => !k.includes(second) && /^pwtoken:[0-9a-f]{64}$/.test(k)),
    }

    // ---- setting the password ----
    const s1 = await createSession({ user: { isApi: false, role: "user", uid: PW_UID } })
    const s2 = await createSession({ user: { isApi: false, role: "user", uid: PW_UID } })
    const sOther = await createSession({ user: { isApi: false, role: "user", uid: EN_UID } })
    await CountSigninAttempt("password", "pw@example.jp")
    const NEW_PASSWORD = "new-password-2026"
    result["05 set"] = {
        "does not meet the rules (too short)": await setPassword(second, "short1"),
        "does not meet the rules (no number)": await setPassword(second, "no-number-password"),
        "no password": await setPassword(second, undefined),
        "the link is still usable after failing the rules": (await tokenState(second)).status,
        "set": await setPassword(second, NEW_PASSWORD),
        "again (already used)": await setPassword(second, NEW_PASSWORD),
        "state (used)": await tokenState(second),
        "the previous one (invalid)": await setPassword(first, NEW_PASSWORD),
    }
    const live = (await admin.query(`SELECT password_hash, properties, provider, subject, email, role, display_name, created_user_uid, updated_user_uid FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [PW_UID])).rows[0]
    result["06 after setting"] = {
        "verifies with the new password": await verifyPassword(NEW_PASSWORD, live.password_hash),
        "properties (cleared keys removed, the rest kept)": live.properties,
        "other columns unchanged": _.omit(live, ["password_hash", "properties"]),
        "number of versions": Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1`, [PW_UID])).rows[0].count),
        "the user's sessions are discarded": [!!(await getSession(s1)), !!(await getSession(s2))],
        "other people's sessions remain": !!(await getSession(sOther)),
        "the user's set of sids is removed too": await Redis.Exists(`user_sessions:${PW_UID}`),
        "the sign-in count is cleared too": await Redis.Exists(SigninAttemptKey("password", "pw@example.jp")),
    }

    // ---- expired (make expires_at of the value past) ----
    sent.length = 0
    await forgot("en@example.jp")
    const expiring = tokenOf(sent[0])!
    const stored = await Promise.all((await Redis.Keys("pwtoken:*")).map(async k => [k, await Redis.Get(k)] as const))
    const [expKey, expValue] = stored.find(([, v]) => v?.user_uid === EN_UID && !v?.used)!
    await Redis.Swap(expKey, { ...expValue, expires_at: new Date(Date.now() - 1000).toISOString() }, { existing: true })
    result["07 expired"] = {
        "state": await tokenState(expiring),
        "set": await setPassword(expiring, NEW_PASSWORD),
        "still expired after trying to set": await tokenState(expiring),
        "the lifetime remains (tombstone)": (await (await Redis.Client()).ttl(`golden_pw:${expKey}`)) > Token.TOMBSTONE_SEC - 10,
    }

    // ---- used twice concurrently ----
    const { token: race } = await Token.IssuePasswordToken(EN_UID, "reset")
    const raced = await Promise.all([Token.ConsumePasswordToken(race), Token.ConsumePasswordToken(race)])
    result["08 used twice concurrently, only one passes"] = raced.map(r => r.status).sort()

    // ---- admin link ----
    sent.length = 0
    const copy = await passwordLink(PW_UID, false)
    result["09 admin link"] = {
        "for copying": { ...maskTime(copy), url: TOKEN_IN_URL.test(copy.url) ? "https://kazamap.example.jp/password/set#token=<TOKEN>" : copy.url },
        "nothing is sent for copying": sent.length,
        "state of the link for copying": maskTime(await tokenState(tokenOf(copy.url))),
        "send": maskTime(await passwordLink(EN_UID, true)),
        "sent mail": sent.map(maskMail),
        "local-admin": await passwordLink(ADMIN_UID, false),
        "OIDC user": await passwordLink(OIDC_UID, true),
        "nobody": await passwordLink("GOLD-PW-NOBODY-0001", false),
    }

    // ---- no mail, or not a password user ----
    PutConfig("app", { role_check_cache_sec: 0 })
    sent.length = 0
    result["10 no mail"] = {
        "providers": await call("auth", "get_providers", []),
        "forgot": await forgot("pw@example.jp"),
        "admin link (copy) can be issued": (await passwordLink(PW_UID, false)).result,
        "admin link (send)": await passwordLink(PW_UID, true),
    }
    PutConfig("auth", { type: "oidc", client_secret: "x", issuer_url: "https://idp.example.jp", client_id: "c" })
    PutConfig("app", { role_check_cache_sec: 0, mail: MAIL })
    resetAuthConfigCache()
    const { token: oidcToken } = await Token.IssuePasswordToken(PW_UID, "reset")
    result["11 type is not password"] = {
        "providers": await call("auth", "get_providers", []),
        "forgot": await forgot("pw@example.jp"),
        "set": await setPassword(oidcToken, NEW_PASSWORD),
        "the link is not consumed even if setting fails": (await tokenState(oidcToken)).status,
        "admin link": await passwordLink(PW_UID, false),
    }

    result["12 wording"] = {
        "reset ja": PasswordLinkMail("reset", "ja_JP", "<URL>"),
        "reset en": PasswordLinkMail("reset", "en_US", "<URL>"),
        "invite ja": PasswordLinkMail("invite", "ja_JP", "<URL>"),
        "invite en": PasswordLinkMail("invite", "en_US", "<URL>"),
    }
} finally {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid IN (${UIDS.map(u => `'${u}'`).join(",")})`).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
    SetMailTransport(null)
}

compareGolden(GOLDEN_PATH, result)
