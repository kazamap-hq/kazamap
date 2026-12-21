// Golden test for two-factor authentication (TOTP) of local-admin (manager/local_admin_mfa.ts; POST /auth/totp/* and POST /auth/admin_signin of service/auth.ts).
// The parts (RFC test values) are in totp.ts.
//
// - sign-in of a user who has not set it up stays as before (a code is ignored even if attached)
// - setup: needs the current password; the secret is only parked in Redis (no version added to the DB); only for local-admin
// - enable: setup_expired if nothing is parked; a wrong code does not enable it; on success adds a version, returns 10 recovery codes and a new session, and discards the previous session
// - sign-in: totp_required if no code (no session is created); a wrong code gives invalid_totp; a second use of the same code and the code of the previous time step do not pass
// - a recovery code works only once (separators and case are ignored)
// - rate limiting: even when the password is right, wrong codes are counted (not cleared until it passes)
// - changing the password keeps the secret and recovery codes; recreating recovery codes; disabling
// - localAdmin of GET /auth/me (local-admin only) and GET /system/local_admin (a section of system settings; admin only, not for API keys)
//
//   cd api && npx tsx test/golden/local_admin_mfa.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; default redis://localhost:6380/15; keys are prefixed with golden_mfa: and removed at the end)

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "local_admin_mfa.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const ADMIN_UID = "GOLD-MFA-LOCALADMIN"
const PW_UID = "GOLD-MFA-USER-00001"
const UIDS = [ADMIN_UID, PW_UID]
const USERNAME = "gold-mfa-admin"
const PASSWORD = "admin-mfa-password"
const NEW_PASSWORD = "admin-mfa-password-2"

setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_mfa:"
process.env.API_BASE_URL = "https://map.example.jp/api"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { hashPassword } = await import("@src/manager/password")
const { createSession, getSession } = await import("@src/manager/session")
const { MAX_ATTEMPTS, ResetSigninAttempts } = await import("@src/manager/signin_limit")
const { Base32Decode, TotpCode, TotpStepOf } = await import("@src/manager/totp")

type Caller = Record<string, unknown>
const ADMIN_USER: Caller = { isApi: false, role: "admin", uid: ADMIN_UID, provider: "local-admin", subject: USERNAME }
const PW_USER: Caller = { isApi: false, role: "admin", uid: PW_UID, provider: "password", subject: "mfa@example.jp" }

/** Calls the service directly. Secrets, recovery codes and cookies return raw values separately, and the golden gets only their shape */
const raw = async (method: string, routePath: string[], user: Caller | undefined, data?: Record<string, unknown>) => {
    const def = Services.auth[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, queryString: {}, data }, { userInfo: { user } })
    const body = res.body as any
    return { status: res.statusCode as number | undefined, body, row: body?.rows?.[0] as Record<string, any> | undefined, sid: res.cookies?.[0]?.value as string | undefined }
}
const call = async (method: string, routePath: string[], user: Caller | undefined, data?: Record<string, unknown>) => {
    const { status, body, row, sid } = await raw(method, routePath, user, data)
    if (status && status !== 200) { return { status } }
    if (body.result === false) { return { result: false, reason: body.reason, cookie: !!sid } }
    const out: Record<string, unknown> = { result: true, cookie: !!sid }
    if (row?.uid) { out.uid = row.uid }
    if (row?.secret) { out.secret = /^[A-Z2-7]{32}$/.test(row.secret) ? "<BASE32:32>" : row.secret }
    if (row?.uri) { out.uri = String(row.uri).replace(/secret=[A-Z2-7]+/, "secret=<SECRET>") }
    if (row?.recoveryCodes) {
        out.recoveryCodes = { count: row.recoveryCodes.length, shape: row.recoveryCodes.every((c: string) => /^([A-Z2-7]{4}-){3}[A-Z2-7]{4}$/.test(c)), distinct: new Set(row.recoveryCodes).size }
    }
    return out
}
const totp = (action: string, user: Caller | undefined, data?: Record<string, unknown>) => call("post_totp", [action], user, data)
const signin = (password: string, code?: unknown) => call("post_admin_signin", [], undefined, { username: USERNAME, password, ...(code === undefined ? {} : { code }) })
const me = async () => {
    const { row } = await raw("get_me", [], ADMIN_USER)
    return { localAdmin: row?.localAdmin ?? null, mfaEnabled: row?.mfaEnabled ?? null, recoveryCodesLeft: row?.recoveryCodesLeft ?? null }
}
/** GET /system/local_admin (only the rows of this golden; the dev DB has other local-admins too). Times are present/absent only */
const systemLocalAdmin = async (user: Caller | undefined = PW_USER) => {
    const def = Services.system.get_local_admin as [Function, unknown]
    const res = await def[0]({ path: [], queryString: {}, data: undefined }, { userInfo: { user } })
    if (res.statusCode && res.statusCode !== 200) { return { status: res.statusCode } }
    const rows = (res.body as any)?.rows?.[0]?.accounts as Record<string, unknown>[] | undefined
    return rows?.filter(a => a.uid === ADMIN_UID).map(a => ({ ...a, last_password_change_at: typeof a.last_password_change_at === "string" ? "<ISO>" : a.last_password_change_at }))
}

let secret = ""
/** The code shifted by d time steps from now */
const codeAt = (d = 0) => TotpCode(Base32Decode(secret)!, TotpStepOf() + d)
/** A wrong code (a 6-digit code different from all of those around now) */
const wrongCode = () => {
    const near = [-1, 0, 1].map(codeAt)
    return ["000000", "111111", "222222", "333333"].find(c => !near.includes(c))!
}
/** Clears the memory of the used time step (to use the same step's code in a row, besides checking reuse) */
const forgetStep = () => Redis.Delete(`totp_used:${ADMIN_UID}`)
const resetLimit = () => ResetSigninAttempts("local-admin", USERNAME)

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

const versions = async () => (await admin.query(
    `SELECT created_user_uid = uid AS by_self, totp_secret IS NOT NULL AS totp, totp_secret = $2 AS same_secret,
            pg_catalog.cardinality(recovery_codes) AS codes, (SELECT pg_catalog.bool_and(c ~ '^[0-9a-f]{64}$') FROM pg_catalog.unnest(recovery_codes) AS c) AS hashed
     FROM ${SYSTEM_SCHEMA}.local_admins WHERE uid = $1 ORDER BY created_at, id`, [ADMIN_UID, secret],
)).rows
const latest = async () => (await versions()).at(-1)

try {
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.local_admins WHERE uid = $1`, [ADMIN_UID])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role) VALUES
            ($1, 'local-admin', $3, NULL, NULL, 'admin', 'admin'),
            ($2, 'password', 'mfa@example.jp', 'mfa@example.jp', $4, 'pw', 'admin')`,
        [ADMIN_UID, PW_UID, USERNAME, await hashPassword(PASSWORD)],
    )
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.local_admins (uid, password_hash) VALUES ($1, $2)`, [ADMIN_UID, await hashPassword(PASSWORD)])
    await Redis.Clear()

    result["00 not set up"] = {
        "sign-in (password only)": await signin(PASSWORD),
        "a code is ignored even if attached": await signin(PASSWORD, "000000"),
        "GET /auth/me": await me(),
        "not in GET /auth/me of a password user": Object.keys((await raw("get_me", [], PW_USER)).row ?? {}).filter(k => /mfa|recovery|localAdmin/i.test(k)),
        "GET /system/local_admin": await systemLocalAdmin(),
        // The limit is checked by the router (here, the setting before the call is shown)
        "limit of GET /system/local_admin": (Services.system.get_local_admin as [Function, unknown])[1],
        "enable (nothing parked)": await totp("enable", ADMIN_USER, { code: "123456" }),
        "disable": await totp("disable", ADMIN_USER, { current_password: PASSWORD, code: "123456" }),
        "recovery_codes": await totp("recovery_codes", ADMIN_USER, { current_password: PASSWORD, code: "123456" }),
    }
    await resetLimit()

    result["01 setup"] = {
        "password user": await totp("setup", PW_USER, { current_password: PASSWORD }),
        "API key": await totp("setup", { ...ADMIN_USER, isApi: true }, { current_password: PASSWORD }),
        "current password is empty": await totp("setup", ADMIN_USER, {}),
        "current password is wrong": await totp("setup", ADMIN_USER, { current_password: "wrong-admin-pass" }),
        "unknown endpoint": await totp("unknown", ADMIN_USER, {}),
        "extra path": (await raw("post_totp", ["setup", "x"], ADMIN_USER, {})).status,
    }
    const setup = await raw("post_totp", ["setup"], ADMIN_USER, { current_password: PASSWORD })
    secret = setup.row?.secret ?? ""
    result["01 setup"] = {
        ...(result["01 setup"] as object),
        "passes": await totp("setup", ADMIN_USER, { current_password: PASSWORD }),
        "redoing changes the secret": (await raw("post_totp", ["setup"], ADMIN_USER, { current_password: PASSWORD })).row?.secret !== secret,
    }
    // The secret of the last setup is valid (the earlier parked one is discarded)
    const stale = secret
    secret = (await raw("post_totp", ["setup"], ADMIN_USER, { current_password: PASSWORD })).row?.secret ?? ""
    result["01 setup"] = {
        ...(result["01 setup"] as object),
        "no version added to the DB": (await versions()).length,
        "not enabled yet": await me(),
        "sign-in is password only too": (await signin(PASSWORD)).result,
    }

    const before = await createSession({ user: ADMIN_USER as any })
    const others = await createSession({ user: PW_USER as any })
    const staleCode = TotpCode(Base32Decode(stale)!, TotpStepOf())
    result["02 enable"] = {
        "wrong code": await totp("enable", ADMIN_USER, { code: wrongCode() }),
        "code of the earlier parked secret": staleCode === codeAt() ? "skip (same by chance)" : await totp("enable", ADMIN_USER, { code: staleCode }),
        "password user": await totp("enable", PW_USER, { code: codeAt() }),
        "not enabled yet": await me(),
    }
    await resetLimit()
    // A code with separators also passes (same normalization as sign-in)
    const enabled = await raw("post_totp", ["enable"], ADMIN_USER, { code: codeAt().replace(/^(\d{3})/, "$1 ") })
    const recovery: string[] = enabled.row?.recoveryCodes ?? []
    result["02 enable"] = {
        ...(result["02 enable"] as object),
        "passes": { result: enabled.body?.result, new_session: !!enabled.sid && enabled.sid !== before, recovery_codes: recovery.length },
        "the previous session is discarded": !!(await getSession(before)),
        "the new session is usable": !!(enabled.sid && await getSession(enabled.sid)),
        "other people's sessions remain": !!(await getSession(others)),
        "the parked secret is discarded": await Redis.Exists(`totp_pending:${ADMIN_UID}`),
        "versions of local_admins": await versions(),
        "GET /auth/me": await me(),
        "GET /system/local_admin": await systemLocalAdmin(),
        "enable again": await totp("enable", ADMIN_USER, { code: codeAt() }),
        "setup again": await totp("setup", ADMIN_USER, { current_password: PASSWORD }),
    }

    await forgetStep()
    result["03 sign-in"] = {
        "no code": await signin(PASSWORD),
        "code is empty": await signin(PASSWORD, "  "),
        "code is not a string": await signin(PASSWORD, 123456),
        "wrong code": await signin(PASSWORD, wrongCode()),
        "wrong password (the code is right)": await signin("wrong-admin-pass", codeAt()),
    }
    await forgetStep()
    const used = codeAt()
    result["03 sign-in"] = {
        ...(result["03 sign-in"] as object),
        "passes": await signin(PASSWORD, used),
        "second use of the same code": await signin(PASSWORD, used),
        "code of the previous time step": await signin(PASSWORD, codeAt(-1)),
        "code of the next time step passes": await signin(PASSWORD, ` ${codeAt(1)} `),
    }
    await forgetStep()
    result["03 sign-in"] = {
        ...(result["03 sign-in"] as object),
        "a code with separators and spaces passes as TOTP": await signin(PASSWORD, codeAt().replace(/^(\d{3})/, "$1 - ")),
    }
    await resetLimit()

    result["04 recovery codes"] = {
        "unknown code": await signin(PASSWORD, "AAAA-BBBB-CCCC-DDDD"),
        "symbols only": await signin(PASSWORD, "----"),
        "passes (lowercase, no separators)": await signin(PASSWORD, recovery[0].replace(/-/g, "").toLowerCase()),
        "second use of the same code": await signin(PASSWORD, recovery[0]),
        "the same code twice at once (only one passes)": (await Promise.all([signin(PASSWORD, recovery[2]), signin(PASSWORD, recovery[2])])).map(r => r.result).sort(),
        "remaining": await me(),
        "latest version of local_admins": await latest(),
    }
    await resetLimit()

    // Even if the password is right, a wrong code is counted
    const limited: unknown[] = []
    for (let i = 0; i <= MAX_ATTEMPTS; i++) { limited.push((await signin(PASSWORD, wrongCode())).reason) }
    await forgetStep()
    result["05 rate limit"] = {
        "wrong-code counting (last 2)": limited.slice(-2),
        "even a right code is blocked": await signin(PASSWORD, codeAt()),
        "blocked even without a code": await signin(PASSWORD),
        "disable is blocked too": await totp("disable", ADMIN_USER, { current_password: PASSWORD, code: codeAt() }),
    }
    await resetLimit()
    // totp_required does not clear the count (even with a stage where only the password was right in between, wrong codes pile up)
    const mixed: unknown[] = []
    for (let i = 0; i < MAX_ATTEMPTS; i++) { mixed.push((await signin(PASSWORD, i % 2 ? wrongCode() : undefined)).reason) }
    result["05 rate limit"] = {
        ...(result["05 rate limit"] as object),
        "piles up even with totp_required in between (after 10 times)": [mixed.slice(-2), (await signin(PASSWORD, wrongCode())).reason],
    }
    await resetLimit()

    await forgetStep()
    result["06 kept after a password change"] = {
        "change": (await call("post_password", ["change"], ADMIN_USER, { current_password: PASSWORD, password: NEW_PASSWORD })).result,
        "latest version of local_admins": await latest(),
        "new password only": await signin(NEW_PASSWORD),
        "new password and code": await signin(NEW_PASSWORD, codeAt()),
        "GET /system/local_admin (the change time is set)": await systemLocalAdmin(),
    }

    await forgetStep()
    result["07 recreating recovery codes"] = {
        "current password is wrong": await totp("recovery_codes", ADMIN_USER, { current_password: PASSWORD, code: codeAt() }),
        "wrong code": await totp("recovery_codes", ADMIN_USER, { current_password: NEW_PASSWORD, code: wrongCode() }),
        "password user": await totp("recovery_codes", PW_USER, { current_password: PASSWORD, code: codeAt() }),
    }
    await forgetStep()
    const regenerated = await raw("post_totp", ["recovery_codes"], ADMIN_USER, { current_password: NEW_PASSWORD, code: codeAt() })
    const recovery2: string[] = regenerated.row?.recoveryCodes ?? []
    result["07 recreating recovery codes"] = {
        ...(result["07 recreating recovery codes"] as object),
        "passes": { result: regenerated.body?.result, recovery_codes: recovery2.length, not_overlapping_previous: !recovery2.some(c => recovery.includes(c)) },
        "latest version of local_admins": await latest(),
        "previous recovery codes do not pass": await signin(NEW_PASSWORD, recovery[1]),
        "new recovery codes pass": await signin(NEW_PASSWORD, recovery2[0]),
    }
    await resetLimit()

    result["08 disable"] = {
        "current password is wrong": await totp("disable", ADMIN_USER, { current_password: PASSWORD, code: recovery2[1] }),
        "no code": await totp("disable", ADMIN_USER, { current_password: NEW_PASSWORD }),
        "disable with a recovery code": await totp("disable", ADMIN_USER, { current_password: NEW_PASSWORD, code: recovery2[1] }),
        "latest version of local_admins": await latest(),
        "GET /auth/me": await me(),
        "sign-in is password only": await signin(NEW_PASSWORD),
        "disable again": await totp("disable", ADMIN_USER, { current_password: NEW_PASSWORD, code: recovery2[2] }),
        "number of versions": (await versions()).length,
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
