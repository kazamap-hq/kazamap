// Golden test for Firebase sign-in (the firebase part of GET /auth/provider and POST /auth/firebase/session in service/auth.ts,
// and VerifyIdToken in gateway/auth.ts).
//
// - GET /auth/provider: providers (google when omitted; unknown names and duplicates are dropped), allow_signup (only when password is present),
//   matching ?firebase_project_id= against project_id in auth.yaml. It does not return firebase unless the type is firebase
// - POST /auth/firebase/session: a valid token creates a session (created as user the first time; the same uid the second time; the previous session is deleted; email_verified is not checked).
//   An invalid token (another project, another issuer, expired, another key, anonymous, not a JWT) gets 401 and creates no session
// - Sign-in methods: anonymous tokens and tokens without a firebase claim are not used. Methods not in providers (such as github) pass. Bearer is the same
// - While waiting for the first admin: a new user is held and gets first_admin; an existing user with no intent gets signed_in; an existing user with intent gets first_admin. Claiming with the hold makes admin
// - GET /auth/login is 400 for firebase
// - If the screen sends an apiKey, read the password-change time with accounts:lookup and delete the decryption key of AI keys created before it
//   (nothing happens if it cannot be read, the apiKey has the wrong shape, or it is not sent)
// - new_user: role, pg_role and pg_roles are attached only when creating (whether usable is not checked); existing users are not changed; Bearer is the same;
//   with the wrong shape no user is created (503; existing users can sign in); GET /users/pg_roles and POST /setup/valid_new_user return roles that cannot be used; CheckAuthConfig gives INVALID_NEW_USER
//
//   cd api && npx tsx test/golden/firebase_session.ts
//
// Firebase's public keys (the googleapis JWKS) are not fetched: fetch is replaced to return a locally generated key.
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; keys get the golden_firebase: prefix and are removed at the end).
// first_admin_claims is emptied at the start and end (same as first_admin.ts)

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "firebase_session.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
const PROJECT_ID = "golden-fb-project"
const ISSUER = `https://securetoken.google.com/${PROJECT_ID}`
const SUB_PREFIX = "gold-fb-"
const FIREBASE_JWKS_URI = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"

const makeKey = async (kid: string) => {
    const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true })
    return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } }
}
const good = await makeKey("fb-good")
const evil = await makeKey("fb-evil")

// Only the Firebase JWKS is replaced (other fetches are unchanged). jose's createRemoteJWKSet uses the global fetch on every call
let jwksHits = 0
const LOOKUP_PREFIX = "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key="
/** A fake accounts:lookup reply (passwordUpdatedAt in milliseconds; null is left out of the reply; "fail" is a 500) */
let lookupReply: number | null | "fail" = null
const lookupHits: { key: string, token_sent: boolean }[] = []
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url === FIREBASE_JWKS_URI) {
        jwksHits++
        return new Response(JSON.stringify({ keys: [good.jwk] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (url.startsWith(LOOKUP_PREFIX)) {
        lookupHits.push({ key: decodeURIComponent(url.slice(LOOKUP_PREFIX.length)), token_sent: typeof JSON.parse(String(init?.body ?? "{}")).idToken === "string" })
        if (lookupReply === "fail") { return new Response("{}", { status: 500 }) }
        const user = lookupReply === null ? {} : { passwordUpdatedAt: lookupReply }
        return new Response(JSON.stringify({ users: [user] }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return realFetch(input, init)
}) as typeof fetch

const authYaml = { type: "firebase", project_id: PROJECT_ID, api_key: "golden-api-key", providers: ["google", "password"] }
setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump(authYaml))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_firebase:"

const { Services } = await import("@src/service/index")
const { default: AppRouter } = await import("@src/router")
const { default: AuthGateway } = await import("@src/gateway/auth")
const { Put: PutConfig } = await import("kazamap-shared/helpers/config")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { COOKIE_NAME, createSession, getSession } = await import("@src/manager/session")
const { IssueFirstAdminSetup } = await import("@src/manager/first_admin")
const { CheckAuthConfig } = await import("@src/manager/setup/auth")
const { SetUserDisabled } = await import("@src/manager/users")

const guest = { userInfo: { user: { isApi: false, role: "guest" } } }
const service = (name: string) => (Services.auth[name] as [Function, unknown])[0]

type Claims = { sub?: string, iss?: string, aud?: string, exp?: string, provider?: string | null, extra?: Record<string, unknown> }
/** The shape of a Firebase ID token (firebase.sign_in_provider, email_verified) */
const idToken = (key = good, { sub, iss = ISSUER, aud = PROJECT_ID, exp = "5m", provider = "google.com", extra = {} }: Claims = {}) => {
    const jwt = new SignJWT({
        email: `${sub ?? "nosub"}@example.jp`, name: sub ?? "nosub", email_verified: false,
        ...(provider === null ? {} : { firebase: { sign_in_provider: provider, identities: {} } }),
        ...extra,
    }).setProtectedHeader({ alg: "RS256", kid: key.kid }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp)
    return (sub ? jwt.setSubject(SUB_PREFIX + sub) : jwt).sign(key.privateKey)
}

const provider = async (query: Record<string, unknown> = {}) => (await service("get_provider")({ path: [], queryString: query }, guest)).body?.rows

/** POST /auth/firebase/session. The status, one line of the response or the reason, and the new session's contents (uid only as present or absent) */
const exchange = async (data: unknown, cookieSid?: string) => {
    const res = await service("post_firebase")({ path: ["session"], data }, { ...guest, cookies: cookieSid ? { [COOKIE_NAME]: cookieSid } : {} })
    const status = res.statusCode ?? 200
    if (res.body?.result === false) { return { out: { status, reason: res.body.reason, cookie: !!res.cookies?.length } } }
    const sid = res.cookies?.[0]?.value as string | undefined
    const session = sid ? await getSession(sid) : null
    return {
        out: {
            status, row: res.body?.rows,
            session: session ? {
                role: session.user?.role, uid: !!session.user?.uid, provider_is_issuer: session.user?.provider === ISSUER,
                id_token_kept: !!session.idToken,
                pending: session.pendingFirstAdmin ? { ...session.pendingFirstAdmin, iss: session.pendingFirstAdmin.iss === ISSUER ? "<issuer>" : "other" } : undefined,
            } : null,
            old_session_left: cookieSid ? !!(await getSession(cookieSid)) : undefined,
        },
        sid,
        uid: session?.user?.uid,
    }
}

/** GET /auth/me through AuthGateway -> router (a Bearer JWT). uid only as present or absent */
const me = (jwt: string) => new Promise<unknown>(resolve => {
    let status = 200
    let sent: unknown
    const done = (b: any) => {
        const u = b?.rows?.[0]
        resolve(u ? { status, role: u.role, uid: !!u.uid } : status)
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
     FROM ${SYSTEM_SCHEMA}.users WHERE subject LIKE $2 ORDER BY subject, created_at`, [ISSUER, `${SUB_PREFIX}%`])).rows
const cleanup = async () => {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.first_admin_claims`)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.ai_user_keys WHERE user_uid IN (SELECT uid FROM ${SYSTEM_SCHEMA}.users WHERE subject LIKE $1)`, [`${SUB_PREFIX}%`])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE subject LIKE $1`, [`${SUB_PREFIX}%`])
    await admin.query(`REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.users_live`)
}
const result: Record<string, unknown> = {}

try {
    await cleanup()
    await Redis.Clear()

    PutConfig("auth", { type: "firebase", project_id: PROJECT_ID, api_key: "k" })
    const omitted = {
        "providers omitted (google only), same projectId": await provider({ firebase_project_id: PROJECT_ID }),
        "different projectId": await provider({ firebase_project_id: "other-project" }),
        "projectId not sent": await provider(),
        "projectId is an array": await provider({ firebase_project_id: [PROJECT_ID] }),
    }
    PutConfig("auth", { ...authYaml, providers: ["password", "google", "bogus", "google", 5], allow_signup: true })
    const listed = { "unknown names and duplicates dropped, allow_signup": await provider({ firebase_project_id: PROJECT_ID }) }
    PutConfig("auth", { ...authYaml, providers: ["google", "github"], allow_signup: true })
    const noPassword = { "allow_signup is false without password": await provider({ firebase_project_id: PROJECT_ID }) }
    PutConfig("auth", { type: "password", min_length: 12 })
    const notFirebase = { "password (does not return firebase)": await provider({ firebase_project_id: PROJECT_ID }) }
    result["01 GET /auth/provider"] = { ...omitted, ...listed, ...noPassword, ...notFirebase }

    result["02 not firebase"] = { "POST /auth/firebase/session": (await exchange({ id_token: await idToken(good, { sub: "pw" }) })).out }
    PutConfig("auth", authYaml)

    result["03 wrong way of sending"] = {
        "no body": (await exchange(undefined)).out,
        "id_token is empty": (await exchange({ id_token: "" })).out,
        "id_token is not a string": (await exchange({ id_token: 1 })).out,
        "wrong path (404)": (await service("post_firebase")({ path: ["other"], data: {} }, guest)).statusCode,
    }

    const hitsBefore = jwksHits
    const first = await exchange({ id_token: await idToken(good, { sub: "google" }) })
    const second = await exchange({ id_token: await idToken(good, { sub: "google" }) }, first.sid)
    result["04 tokens that pass"] = {
        "first time (created as user; passes even if email_verified is false)": first.out,
        "second time (the previous session is deleted)": second.out,
        "same uid": first.uid === second.uid,
        "email and password (password in providers)": (await exchange({ id_token: await idToken(good, { sub: "password", provider: "password" }) })).out,
        "a method not in providers (github) passes too": (await exchange({ id_token: await idToken(good, { sub: "github", provider: "github.com" }) })).out,
        "phone": (await exchange({ id_token: await idToken(good, { sub: "phone", provider: "phone" }) })).out,
        "read the Firebase JWKS": jwksHits > hitsBefore,
    }

    const keep = await createSession({ user: { isApi: false, role: "guest" } })
    result["05 tokens that fail (401, no session created)"] = {
        "another project (audience)": (await exchange({ id_token: await idToken(good, { sub: "aud", aud: "other-project" }) })).out,
        "another issuer": (await exchange({ id_token: await idToken(good, { sub: "iss", iss: "https://securetoken.google.com/other-project" }) })).out,
        "expired": (await exchange({ id_token: await idToken(good, { sub: "expired", exp: "-1m" }) })).out,
        "another key": (await exchange({ id_token: await idToken(evil, { sub: "evil" }) })).out,
        "anonymous": (await exchange({ id_token: await idToken(good, { sub: "anon", provider: "anonymous" }) })).out,
        "no firebase claim": (await exchange({ id_token: await idToken(good, { sub: "noprov", provider: null }) })).out,
        "no sub": (await exchange({ id_token: await idToken(good) })).out,
        "a string that is not a JWT": (await exchange({ id_token: "not-a-jwt" })).out,
        "if it fails, the previous session is kept": (await exchange({ id_token: "not-a-jwt" }, keep)).out,
        "still there": !!(await getSession(keep)),
    }

    result["06 Bearer JWT does not use anonymous either"] = {
        "google": await me(await idToken(good, { sub: "google" })),
        "anonymous (guest)": await me(await idToken(good, { sub: "anon-bearer", provider: "anonymous" })),
    }

    const login = await service("get_login")({ path: ["login"], queryString: {} }, guest)
    result["07 GET /auth/login is 400 for firebase"] = { status: login.statusCode }

    await IssueFirstAdminSetup("setup")
    const pendingNew = await exchange({ id_token: await idToken(good, { sub: "fa-new" }) })
    const ticketRes = await service("post_first_admin")({ path: ["ticket"], data: { setup: "wrong" } }, guest)
    result["08 while waiting for the first admin"] = {
        "new person (not created; held, gets first_admin)": pendingNew.out,
        "existing person with no intent (signed_in as is)": (await exchange({ id_token: await idToken(good, { sub: "google" }) })).out,
        "existing person with intent (first_admin)": (await exchange({ id_token: await idToken(good, { sub: "google" }), first_admin: true })).out,
        "first_admin as the string true (not counted as intent)": (await exchange({ id_token: await idToken(good, { sub: "google" }), first_admin: "true" })).out,
        "no ticket with a wrong setup right": ticketRes.body?.reason,
    }
    const setup = await IssueFirstAdminSetup("setup")
    const pending = await exchange({ id_token: await idToken(good, { sub: "fa-admin" }), first_admin: true })
    const ticket = (await service("post_first_admin")({ path: ["ticket"], data: { setup } }, guest)).body?.rows?.[0]?.ticket as string
    const claimed = await service("post_first_admin")({ path: ["claim"], data: { ticket } }, { ...guest, cookies: { [COOKIE_NAME]: pending.sid } })
    const claimedSid = claimed.cookies?.[0]?.value as string | undefined
    result["09 claim with the hold"] = {
        "hold": pending.out,
        "claim": { status: claimed.statusCode ?? 200, role: claimed.body?.rows?.[0]?.role, new_session_role: claimedSid ? (await getSession(claimedSid))?.user?.role : null, control_session_left: !!(await getSession(pending.sid!)) },
        "not waiting afterwards (a new person is created as user)": (await exchange({ id_token: await idToken(good, { sub: "after" }) })).out,
    }

    result["10 registered users"] = await users()

    // new_user: roles that do not exist in PG are attached without checking (golden_fb_missing is not created)
    const adminEvent = { userInfo: { user: { isApi: false, role: "admin", uid: "golden" } } }
    const newUserRows = async (subs: string[]) => (await admin.query(
        `SELECT subject, role, pg_role, pg_roles FROM ${SYSTEM_SCHEMA}.users_live WHERE subject = ANY($1::text[]) ORDER BY subject`,
        [subs.map(x => `${SUB_PREFIX}${x}`)])).rows
    PutConfig("auth", { ...authYaml, new_user: { role: "admin", pg_roles: ["golden_fb_missing", "golden_fb_other"], pg_role: "golden_fb_missing" } })
    await admin.query(`REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.users_live`)
    const nuNew = await exchange({ id_token: await idToken(good, { sub: "nu-new" }) })
    const nuExisting = await exchange({ id_token: await idToken(good, { sub: "google" }) })
    const nuBearer = await me(await idToken(good, { sub: "nu-bearer" }))
    const pgRoles = (await (Services.users.get_pg_roles as [Function, unknown])[0]({ path: [] }, adminEvent)).body?.rows?.[0]
    const validNewUser = (await (Services.setup.post_valid_new_user as [Function, unknown])[0](
        { path: [], data: { new_user: { pg_roles: ["golden_fb_missing"] } } }, adminEvent)).body?.rows?.[0]
    PutConfig("auth", { ...authYaml, new_user: { role: "system" } })
    const nuInvalid = await exchange({ id_token: await idToken(good, { sub: "nu-invalid" }) })
    const nuInvalidExisting = await exchange({ id_token: await idToken(good, { sub: "google" }) })
    const pgRolesInvalid = (await (Services.users.get_pg_roles as [Function, unknown])[0]({ path: [] }, adminEvent)).body?.rows?.[0]
    PutConfig("auth", { ...authYaml, new_user: { pg_roles: ["golden_fb_a"] } })
    const nuSetOnly = await exchange({ id_token: await idToken(good, { sub: "nu-set-only" }) })
    PutConfig("auth", authYaml)
    await admin.query(`REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.users_live`)
    result["11 new_user"] = {
        "created as admin with 2 roles": nuNew.out,
        "existing person is not changed": nuExisting.out,
        "Bearer JWT is the same": nuBearer,
        "new_user of GET /users/pg_roles": pgRoles?.new_user,
        "POST /setup/valid_new_user": { status: validNewUser?.status, unusable: validNewUser?.unusable, candidates_is_array: Array.isArray(validNewUser?.candidates) },
        "wrong shape (role: system) is not created": nuInvalid.out,
        "existing person can sign in even with the wrong shape": nuInvalidExisting.out,
        "GET /users/pg_roles with the wrong shape": pgRolesInvalid?.new_user,
        "pg_roles only (no default role)": nuSetOnly.out,
        "CheckAuthConfig": {
            "role: system": await CheckAuthConfig({ ...authYaml, new_user: { role: "system" } }),
            "pg_role is not in the set": await CheckAuthConfig({ ...authYaml, new_user: { pg_roles: ["a"], pg_role: "b" } }),
            "pg_roles is a string": await CheckAuthConfig({ ...authYaml, new_user: { pg_roles: "a" } }),
            "unusable roles pass": await CheckAuthConfig({ ...authYaml, new_user: { role: "admin", pg_roles: ["golden_fb_missing"] } }),
        },
        "created rows": await newUserRows(["nu-new", "google", "nu-bearer", "nu-invalid", "nu-set-only"]),
    }

    // The key is made as if created an hour ago and compared with the password-change time
    const kr2 = await exchange({ id_token: await idToken(good, { sub: "kr2" }) })
    const putKey = (ageSec: number) => admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.ai_user_keys (user_uid, key_id, secret, created_at) VALUES ($1, 'golden', '\\x00', pg_catalog.clock_timestamp() - make_interval(secs => $2))
         ON CONFLICT (user_uid) DO UPDATE SET created_at = EXCLUDED.created_at`, [kr2.uid, ageSec])
    const hasKey = async () => (await admin.query(`SELECT 1 FROM ${SYSTEM_SCHEMA}.ai_user_keys WHERE user_uid = $1`, [kr2.uid])).rowCount === 1
    const kr2Login = async (data: Record<string, unknown> = {}) => {
        await exchange({ id_token: await idToken(good, { sub: "kr2" }), ...data })
        return hasKey()
    }
    const API_KEY = "AIzaGoldenGoldenGoldenGoldenGolden-123"
    await putKey(3600)
    lookupReply = Date.now() - 2 * 86400_000
    const olderChange = await kr2Login({ api_key: API_KEY })
    lookupReply = "fail"
    const failed = await kr2Login({ api_key: API_KEY })
    lookupReply = null
    const kr2NoPassword = await kr2Login({ api_key: API_KEY })
    lookupReply = Date.now()
    const notSent = await kr2Login()
    const badKey = await kr2Login({ api_key: "short" })
    const newerChange = await kr2Login({ api_key: API_KEY })
    result["12 a Firebase password change deletes the AI key"] = {
        "created": kr2.out.status,
        "a change before the key keeps it": olderChange,
        "unreadable (500) keeps it": failed,
        "a login without a password keeps it": kr2NoPassword,
        "not read if apiKey is not sent": notSent,
        "not read if apiKey has the wrong shape": badKey,
        "a change after the key deletes it": newerChange,
        "lookup calls": lookupHits.map(h => ({ ...h, key: h.key === API_KEY })),
    }

    // A disabled user gets 403 user_disabled through both the exchange endpoint and Bearer. It is not recreated (the number of versions does not change). Sessions are deleted when disabled
    const disabledUid = (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.users_live WHERE subject = $1`, [`${SUB_PREFIX}google`])).rows[0].uid as string
    const versionsOf = async () => Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1`, [disabledUid])).rows[0].count)
    const live = await exchange({ id_token: await idToken(good, { sub: "google" }) })
    const disabledAt = await SetUserDisabled(disabledUid, { disabled: true }, "golden")
    const versionsBefore = await versionsOf()
    result["13 a disabled person"] = {
        "disable": disabledAt,
        "sessions from before disabling are gone": !(await getSession(live.sid!)),
        "exchange endpoint": (await exchange({ id_token: await idToken(good, { sub: "google" }) })).out,
        "exchange endpoint with intent": (await exchange({ id_token: await idToken(good, { sub: "google" }), first_admin: true })).out,
        "Bearer JWT": await me(await idToken(good, { sub: "google" })),
        "not recreated (same number of versions)": (await versionsOf()) === versionsBefore,
        "re-enable": await SetUserDisabled(disabledUid, { disabled: false }, "golden"),
        "exchange endpoint after re-enabling": (await exchange({ id_token: await idToken(good, { sub: "google" }) })).out,
        "Bearer after re-enabling": await me(await idToken(good, { sub: "google" })),
    }
} finally {
    globalThis.fetch = realFetch
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Close()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
}

compareGolden(GOLDEN_PATH, result)
