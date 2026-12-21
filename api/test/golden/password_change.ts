// Golden test for changing one's own password (manager/password_change.ts; POST /auth/password/change and GET /auth/password/policy of service/auth.ts) and for
// the mechanism that blocks everything else until it is changed, with password_change_required (users.properties) (RefreshUserRole of gateway/auth.ts and router.ts).
//
// - rules: users of type password follow auth.yaml; local-admin has only a length (12 characters); OIDC, API keys and guests get null
// - sign-in: with password_change_required set, the response and session carry passwordChangeRequired. passwordChangeable is only for password and local-admin.
// - router: a user with the flag gets 403 (PASSWORD_CHANGE_GATEWAY) except for the /auth endpoints listed (me, logout, password, sign-in). Setting it while signed in applies from the next request.
// - change: wrong current password, rules, same password, rate limit, type is not password, users who cannot change.
//   On success a version is added to users (local_admins for local-admin), the flag is cleared, all of that user's sessions are discarded and a new session is returned
//
//   cd api && npx tsx test/golden/password_change.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; default redis://localhost:6380/15; keys are prefixed with golden_pwc: and removed at the end)

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "password_change.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const FLAG_UID = "GOLD-PWC-USER-00001"
const PW_UID = "GOLD-PWC-USER-00002"
const ADMIN_UID = "GOLD-PWC-LOCALADMIN"
const OIDC_UID = "GOLD-PWC-OIDC-USER1"
const UIDS = [FLAG_UID, PW_UID, ADMIN_UID, OIDC_UID]

const OLD_PASSWORD = "old-password-1"
const NEW_PASSWORD = "new-password-2"
const ADMIN_OLD = "admin-old-password"
const ADMIN_NEW = "admin-new-password"

setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12, number_required: true }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_pwc:"

const { Services } = await import("@src/service/index")
const { default: AppRouter } = await import("@src/router")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { Put: PutConfig } = await import("kazamap-shared/helpers/config")
const { resetAuthConfigCache } = await import("@src/manager/auth_config")
const { hashPassword, verifyPassword } = await import("@src/manager/password")
const { createSession, getSession } = await import("@src/manager/session")
const { MAX_ATTEMPTS } = await import("@src/manager/signin_limit")
const { PasswordPolicyForUser } = await import("@src/manager/password_change")

type Caller = Record<string, unknown>
const pwUser = (uid: string, subject: string): Caller => ({ isApi: false, role: "user", uid, provider: "password", subject })
const ADMIN_USER: Caller = { isApi: false, role: "admin", uid: ADMIN_UID, provider: "local-admin", subject: "admin" }
const OIDC_USER: Caller = { isApi: false, role: "user", uid: OIDC_UID, provider: "https://idp.example.jp", subject: "sub-1" }

/** Calls the service directly (from the response, only the name and value of the cookie) */
const call = async (method: string, routePath: string[], user: Caller | undefined, data?: Record<string, unknown>) => {
    const def = Services.auth[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, queryString: {}, data }, { userInfo: { user } })
    if (res.statusCode && res.statusCode !== 200) { return { status: res.statusCode } }
    const body = res.body as any
    const out: Record<string, unknown> = body.result === false ? { result: false, reason: body.reason } : { result: true, ...(body.rows?.[0] ?? {}) }
    if (res.cookies?.length) { out.cookie = res.cookies.map((c: any) => ({ name: c.name, value: c.value ? "<SID>" : c.value })) }
    return out
}
const change = (user: Caller | undefined, current_password: unknown, password: unknown) =>
    call("post_password", ["change"], user, { current_password, password })
const sidOf = async (user: Caller, current: string, next: string) => {
    const def = Services.auth.post_password as [Function, unknown]
    const res = await def[0]({ path: ["change"], queryString: {}, data: { current_password: current, password: next } }, { userInfo: { user } })
    return res.cookies?.[0]?.value as string | undefined
}

/** Goes through the router (instead of express req and res; waits until the response ends) */
const route = (method: string, urlPath: string, sid: string) => new Promise<Record<string, unknown>>(resolve => {
    let status = 200
    let body: unknown
    const res: any = {
        status: (s: number) => { status = s; return res },
        json: (b: unknown) => { body = b; resolve({ status, body }); return res },
        send: (b: unknown) => { body = b; return res },
        set: () => res,
        cookie: () => res,
        redirect: () => res,
        end: () => {
            const b = body as any
            // From the response user, only the uid and the flag are looked at
            const row = b?.rows?.[0]
            resolve({ status, body: b?.result === undefined ? b : { result: b.result, reason: b.reason, ...(row ? { uid: row.uid, passwordChangeRequired: row.passwordChangeRequired ?? null } : {}) } })
            return res
        },
        writableEnded: false,
    }
    void (async () => {
        const session = await getSession(sid)
        const req: any = { method, path: urlPath, url: urlPath, cookies: { kazamap_sid: sid }, userInfo: { user: session?.user ?? { isApi: false, role: "guest" } }, query: {}, headers: {}, body: {} }
        await AppRouter(req, res)
    })()
})

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

const usersOf = async (uid: string) => (await admin.query(
    `SELECT properties, created_user_uid = uid AS by_self, password_hash FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1 ORDER BY created_at, id`, [uid],
)).rows
const liveOf = async (uid: string) => (await admin.query(
    `SELECT properties, updated_user_uid, password_hash FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [uid],
)).rows[0]

try {
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.local_admins WHERE uid = $1`, [ADMIN_UID])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
    const oldHash = await hashPassword(OLD_PASSWORD)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, properties) VALUES
            ($1, 'password', 'flag@example.jp', 'Flag@example.jp', $5, 'flag', 'user', '{"password_change_required": true, "failed_login_attempts": 2, "note": "keep"}'),
            ($2, 'password', 'pw@example.jp', 'pw@example.jp', $5, 'pw', 'user', '{"password_change_required": "true"}'),
            ($3, 'local-admin', 'admin', NULL, NULL, 'admin', 'admin', NULL),
            ($4, 'https://idp.example.jp', 'sub-1', 'oidc@example.jp', NULL, 'oidc', 'user', '{"password_change_required": true}')`,
        [FLAG_UID, PW_UID, ADMIN_UID, OIDC_UID, oldHash],
    )
    // Rows without two-factor authentication (rows with it need a code to sign in; that the secret and recovery codes remain after the change is case 06 of local_admin_mfa.ts)
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.local_admins (uid, password_hash) VALUES ($1, $2)`, [ADMIN_UID, await hashPassword(ADMIN_OLD)])
    await Redis.Clear()

    result["00 rules"] = {
        "password user (auth.yaml)": PasswordPolicyForUser(pwUser(PW_UID, "pw@example.jp") as any),
        "local-admin (length only)": PasswordPolicyForUser(ADMIN_USER as any),
        "OIDC": PasswordPolicyForUser(OIDC_USER as any),
        "API key": PasswordPolicyForUser({ ...pwUser(PW_UID, "pw@example.jp"), isApi: true } as any),
        "guest": PasswordPolicyForUser({ isApi: false, role: "guest" } as any),
        "GET /auth/password/policy": await call("get_password", ["policy"], pwUser(PW_UID, "pw@example.jp")),
        "GET /auth/password/x": await call("get_password", ["x"], pwUser(PW_UID, "pw@example.jp")),
    }

    const signin = (email: string, password: string) => call("post_signin", [], undefined, { email, password })
    result["01 sign-in"] = {
        "flag set (true)": await signin("flag@example.jp", OLD_PASSWORD),
        "the string \"true\" is not set": await signin("pw@example.jp", OLD_PASSWORD),
        "local-admin": await call("post_admin_signin", [], undefined, { username: "admin", password: ADMIN_OLD }),
    }

    // A session in the same shape as sign-in (the router looks up the user from the sid cookie; here getSession stands in for AuthGateway)
    const flagSession = await createSession({ user: { ...pwUser(FLAG_UID, "flag@example.jp"), passwordChangeRequired: true } as any })
    const pwSession = await createSession({ user: pwUser(PW_UID, "pw@example.jp") as any })
    result["02 router: a user with the flag cannot use anything but /auth"] = {
        "GET /tables": await route("GET", "/tables", flagSession),
        "GET /auth/password/policy is allowed": (await route("GET", "/auth/password/policy", flagSession)).status,
        "GET /auth/password/policy of a user without the flag": (await route("GET", "/auth/password/policy", pwSession)).status,
        // Only the listed endpoints within /auth (API keys come after the change, so someone who knows the temporary password cannot keep only a key)
        "GET /auth/me is allowed": (await route("GET", "/auth/me", flagSession)).status,
        "POST /auth/api_key": await route("POST", "/auth/api_key", flagSession),
        "GET /auth/api_keys": await route("GET", "/auth/api_keys", flagSession),
    }

    // If it is set while signed in (from the CLI, etc.), the next request re-reads it and blocks
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, properties)
         SELECT uid, provider, subject, email, password_hash, display_name, role, '{"password_change_required": true}'::json
         FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [PW_UID],
    )
    result["03 set while signed in"] = {
        "GET /auth/me (re-read and returned)": await route("GET", "/auth/me", pwSession),
        "written back to the session too": (await getSession(pwSession))?.user.passwordChangeRequired ?? null,
        "GET /tables": await route("GET", "/tables", pwSession),
    }

    const flag = pwUser(FLAG_UID, "flag@example.jp")
    const other = await createSession({ user: flag as any })
    result["04 cannot change"] = {
        "guest": await change(undefined, OLD_PASSWORD, NEW_PASSWORD),
        "OIDC": await change(OIDC_USER, OLD_PASSWORD, NEW_PASSWORD),
        "API key": await change({ ...flag, isApi: true }, OLD_PASSWORD, NEW_PASSWORD),
        "current password is empty": await change(flag, "", NEW_PASSWORD),
        "current password is wrong": await change(flag, "wrong-password-9", NEW_PASSWORD),
        "rules (too short)": await change(flag, OLD_PASSWORD, "short1"),
        "rules (no number)": await change(flag, OLD_PASSWORD, "no-number-password"),
        "same password": await change(flag, OLD_PASSWORD, OLD_PASSWORD),
        "no version added": (await usersOf(FLAG_UID)).length,
    }

    result["05 change"] = {
        "response (new session)": await change({ ...flag, passwordChangeRequired: true }, OLD_PASSWORD, NEW_PASSWORD),
        "previous sessions are discarded": [!!(await getSession(flagSession)), !!(await getSession(other))],
        "other people's sessions remain": !!(await getSession(pwSession)),
    }
    const live = await liveOf(FLAG_UID)
    result["06 after the change"] = {
        "properties (flag and count cleared, the rest kept)": live.properties,
        "the version was written by the user": live.updated_user_uid === FLAG_UID,
        "verifies with the new password": await verifyPassword(NEW_PASSWORD, live.password_hash),
        "does not verify with the previous password": await verifyPassword(OLD_PASSWORD, live.password_hash),
        "sign-in": await signin("FLAG@example.jp", NEW_PASSWORD),
    }

    // The new session is the user after the change (no flag)
    const newSid = await sidOf(flag, NEW_PASSWORD, "newer-password-3")
    result["07 new session"] = {
        "no flag on the session's user": newSid ? (await getSession(newSid))?.user.passwordChangeRequired ?? null : "no-sid",
        "passes the router (GET /auth/password/policy)": newSid ? (await route("GET", "/auth/password/policy", newSid)).status : "no-sid",
    }

    // A mistyped current password is added to the same count as sign-in
    const limited: unknown[] = []
    for (let i = 0; i <= MAX_ATTEMPTS; i++) { limited.push((await change(flag, "wrong-password-9", "another-password-4")).reason) }
    result["08 rate limit"] = {
        "last 2": limited.slice(-2),
        "sign-in is blocked too": (await signin("flag@example.jp", "newer-password-3")).reason,
    }

    result["09 local-admin"] = {
        "rules (under 12 characters)": await change(ADMIN_USER, ADMIN_OLD, "short-pass1"),
        "current password is wrong": await change(ADMIN_USER, "wrong-admin-pass", ADMIN_NEW),
        "change": await change(ADMIN_USER, ADMIN_OLD, ADMIN_NEW),
        "versions of local_admins": (await admin.query(
            `SELECT created_user_uid = uid AS by_self, totp_secret, last_password_change_at IS NOT NULL AS changed_at FROM ${SYSTEM_SCHEMA}.local_admins WHERE uid = $1 ORDER BY created_at, id`,
            [ADMIN_UID],
        )).rows,
        "sign-in with the new password": (await call("post_admin_signin", [], undefined, { username: "admin", password: ADMIN_NEW })).result,
        "cannot sign in with the previous password": (await call("post_admin_signin", [], undefined, { username: "admin", password: ADMIN_OLD })).reason,
    }

    // A user running as local-admin without authentication (type: none) gets no session even after changing
    result["09b local-admin (no authentication)"] = {
        "change (no cookie)": await change({ ...ADMIN_USER, noAuth: true }, ADMIN_NEW, "admin-noauth-password"),
    }

    PutConfig("auth", { type: "oidc", client_secret: "x", issuer_url: "https://idp.example.jp", client_id: "c" })
    resetAuthConfigCache()
    result["10 type is not password"] = {
        "password user": await change(pwUser(PW_UID, "pw@example.jp"), OLD_PASSWORD, NEW_PASSWORD),
        "rules": PasswordPolicyForUser(pwUser(PW_UID, "pw@example.jp") as any),
        "local-admin's rules do not change": PasswordPolicyForUser(ADMIN_USER as any),
    }
} finally {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.local_admins WHERE uid = $1`, [ADMIN_UID]).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS]).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
