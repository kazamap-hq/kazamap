// Golden test for disabling and re-enabling users (SetUserDisabled in manager/users.ts, PUT /users/:uid/disabled in service/users.ts, gateway/auth.ts, service/auth.ts).
// - Endpoint: body shape; one's own row cannot be disabled (403); the local-admin row cannot be disabled (403); unknown user is 404; the same value adds no version
// - After disabling: the list shows the disabled time; all of the user's sessions are removed; API keys get 403 user_disabled (the keys stay);
//   a password login gets 403 user_disabled only when the password is right (a wrong one stays invalid_credentials);
//   a session that failed to be removed gets 403 user_disabled when re-read (RefreshUserRole), and that session is removed
// - Other admin operations (role, sql_write, export_grant, pg_roles, password versions) copy the disabled mark (they do not clear it)
// - After re-enabling: keys and login work again. role etc. are what was changed while disabled
// - Records: disabled of [USERS_AUDIT] (who disabled whom); disabled_user_blocked of [AUTH_AUDIT] (an attempt to get in; API keys at most once per minute)
// Bearer JWT, firebase and the OIDC callback are covered by the bearer_jwt, firebase_session and oidc_login goldens.
//
//   cd api && npx tsx test/golden/user_disabled.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; default redis://localhost:6380/15; keys get the golden_udis: prefix and are removed at the end).

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, captureAuditLogs, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "user_disabled.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const USER_UID = "GOLD-UDIS-USER-0001"
const ADMIN_UID = "GOLD-UDIS-ADMN-0001"
const LOCAL_ADMIN_UID = "GOLD-UDIS-LADM-0001"
const UIDS = [USER_UID, ADMIN_UID, LOCAL_ADMIN_UID]
const USER_EMAIL = "gold-udis-user@example.jp"
const PASSWORD = "golden-udis-password"

setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_udis:"

const { default: AppRouter } = await import("@src/router")
const { default: AuthGateway } = await import("@src/gateway/auth")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { createSession, getSession } = await import("@src/manager/session")
const { hashPassword } = await import("@src/manager/password")
const { WritePasswordVersion } = await import("@src/manager/password_reset")

const userOf = (uid: string, role: string) =>
    ({ isApi: false, role, uid, provider: "password", subject: uid === USER_UID ? USER_EMAIL : `${uid.toLowerCase()}@example.jp` })

type Call = { sid?: string, key?: string, body?: unknown }
type Reply = { status: number, body: any }

/** Goes through AuthGateway -> router (stands in for express's req and res; waits until the response ends). */
const call = (method: string, urlPath: string, { sid, key, body = {} }: Call = {}) => new Promise<Reply>(resolve => {
    let status = 200
    let sent: unknown
    const res: any = {
        status: (s: number) => { status = s; return res },
        json: (b: unknown) => { resolve({ status, body: b }); return res },
        send: (b: unknown) => { sent = b; return res },
        set: () => res,
        cookie: () => res,
        clearCookie: () => res,
        redirect: () => res,
        end: () => { resolve({ status, body: sent }); return res },
        writableEnded: false,
    }
    const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {}
    const req: any = { method, path: urlPath, url: urlPath, cookies: sid ? { kazamap_sid: sid } : {}, query: {}, headers, body }
    void AuthGateway(req, res, () => AppRouter(req, res))
})

/** Shortens the response (status, and the body's position and reason, or only status on success). */
const brief = (r: Reply) => r.body?.position ? `${r.status} ${r.body.position} ${r.body.reason}` : r.status
const me = async (c: Call) => {
    const r = await call("GET", "/auth/me", c)
    const u = r.body?.rows?.[0]
    return u ? { status: r.status, uid: u.uid ?? null, role: u.role } : brief(r)
}
const setDisabled = async (uid: string, disabled: unknown, sid: string) => brief(await call("PUT", `/users/${uid}/disabled`, { sid, body: { disabled } }))
const signin = async (password: string) => brief(await call("POST", "/auth/signin", { body: { email: USER_EMAIL, password } }))

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const cleanup = async () => {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.user_api_keys WHERE user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
}
/** A row of the list golden (the disabled time is shown only as presence). */
const listed = async (sid: string) => {
    const r = await call("GET", "/users", { sid })
    return (r.body?.rows?.[0]?.users as any[] ?? []).filter(u => UIDS.includes(u.uid))
        .map(u => ({ uid: u.uid, kind: u.kind, role: u.role, state: u.state, disabled: u.disabled_at === null ? null : typeof u.disabled_at === "string" && Number.isFinite(Date.parse(u.disabled_at)) }))
}
/** USER versions (newest first; whether the disabled mark is set, and role). */
const versions = async () => (await admin.query(
    `SELECT role, sql_write, disabled_at IS NOT NULL AS disabled FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1 ORDER BY created_at DESC, id DESC`, [USER_UID],
)).rows

const audits = captureAuditLogs()
try {
    // After replaying versions the owner of live may be superuser, so return it to kazamap_app.
    await admin.query(resetSql(["golden_udis_none"]))
    await cleanup()
    const hash = await hashPassword(PASSWORD)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role) VALUES
            ($1, 'password', $4, $4, $5, 'u1', 'user'),
            ($2, 'password', 'gold-udis-admn-0001@example.jp', 'a1@example.jp', $5, 'a1', 'admin'),
            ($3, 'local-admin', 'gold-udis-ladm', NULL, NULL, 'la', 'admin')`,
        [...UIDS, USER_EMAIL, hash],
    )
    await Redis.Clear()
    const adminSid = await createSession({ user: userOf(ADMIN_UID, "admin") as any })
    const userSid = await createSession({ user: userOf(USER_UID, "user") as any })
    const userSid2 = await createSession({ user: userOf(USER_UID, "user") as any })
    const issued = await call("POST", "/auth/api_key", { sid: userSid, body: { label: "udis" } })
    const key = issued.body?.rows?.[0]?.key as string
    const adminKey = (await call("POST", "/auth/api_key", { sid: adminSid, body: { label: "udis-admin" } })).body?.rows?.[0]?.key as string
    audits.take()

    result["00 before disabling"] = {
        "list": await listed(adminSid),
        "session": await me({ sid: userSid }),
        "API key": await me({ key }),
        "login": await signin(PASSWORD),
    }

    result["01 endpoint checks"] = {
        "no body": await setDisabled(USER_UID, undefined, adminSid),
        "body is a string": await setDisabled(USER_UID, "true", adminSid),
        "one's own row cannot be disabled": await setDisabled(ADMIN_UID, true, adminSid),
        "re-enabling one's own row is 403 too": await setDisabled(ADMIN_UID, false, adminSid),
        "local-admin cannot be disabled": await setDisabled(LOCAL_ADMIN_UID, true, adminSid),
        "re-enabling local-admin is 403 too (no version added)": await setDisabled(LOCAL_ADMIN_UID, false, adminSid),
        "person who does not exist": await setDisabled("GOLD-UDIS-NONE-0001", true, adminSid),
        "user cannot use it": await setDisabled(ADMIN_UID, true, userSid),
        "an admin's API key cannot use it either": brief(await call("PUT", `/users/${USER_UID}/disabled`, { key: adminKey, body: { disabled: true } })),
        "re-enabling someone not disabled (no version added)": await setDisabled(USER_UID, false, adminSid),
        "number of versions": (await versions()).length,
    }

    result["02 disable"] = {
        "PUT": await setDisabled(USER_UID, true, adminSid),
        "again (no version added)": await setDisabled(USER_UID, true, adminSid),
        "versions": await versions(),
        "list": await listed(adminSid),
        "session removed": { 1: await getSession(userSid) === null, 2: await getSession(userSid2) === null },
        "/auth/me with a removed session": await me({ sid: userSid }),
        "API key": await me({ key }),
        "another endpoint with the API key": brief(await call("GET", "/maps", { key })),
        "the key remains": Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.user_api_keys_live WHERE user_uid = $1`, [USER_UID])).rows[0].count),
        "login: wrong password (does not reveal the disabling)": await signin("golden-udis-wrong-pass"),
        "login: right password": await signin(PASSWORD),
    }

    // A session created after disabling (one that failed to be removed) gets 403 user_disabled when re-read. That session is removed, so afterwards it is a guest.
    const leftover = await createSession({ user: userOf(USER_UID, "user") as any })
    result["03 a session that failed to be removed"] = {
        "/auth/me": await me({ sid: leftover }),
        "session removed": await getSession(leftover) === null,
        "again (guest)": await me({ sid: leftover }),
        "GET /maps with another session": brief(await call("GET", "/maps", { sid: await createSession({ user: userOf(USER_UID, "user") as any }) })),
    }

    result["04 stays disabled through other admin operations"] = {
        "role to admin": brief(await call("PUT", `/users/${USER_UID}/role`, { sid: adminSid, body: { role: "admin" } })),
        "role to user": brief(await call("PUT", `/users/${USER_UID}/role`, { sid: adminSid, body: { role: "user" } })),
        "sql_write": brief(await call("PUT", `/users/${USER_UID}/sql_write`, { sid: adminSid, body: { enabled: true } })),
        "export_grant": brief(await call("PUT", `/users/${USER_UID}/export_grant`, { sid: adminSid, body: { granted: true } })),
        "pg_roles": brief(await call("PUT", `/users/${USER_UID}/pg_roles`, { sid: adminSid, body: { pg_roles: [], pg_role: null } })),
        "password version": await (async () => {
            const row = (await admin.query(
                `SELECT uid, properties, tags, status, subject, email, display_name, role, pg_role, pg_roles, sql_write, default_locale FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [USER_UID],
            )).rows[0]
            await WritePasswordVersion(row, PASSWORD)
            return "written"
        })(),
        "versions": await versions(),
        "login": await signin(PASSWORD),
    }

    result["05 re-enable"] = {
        "PUT": await setDisabled(USER_UID, false, adminSid),
        "list": await listed(adminSid),
        "API key (the same key works again)": await me({ key }),
        "login": await signin(PASSWORD),
        "newest version": (await versions())[0],
    }

    result["06 records"] = audits.take()

    // Adding another version (role, password) at the same moment as disabling must not undo the disabling (uid lock).
    // Without the lock both read the same old version, and the later writer copies the version from before disabling (without the lock, disabling was lost 38 times out of 300 runs; at 40 runs, a miss is under 1 %).
    const { SetUserDisabled, SetUserRole } = await import("@src/manager/users")
    const passwordRow = (await admin.query(
        `SELECT uid, properties, tags, status, subject, email, display_name, role, pg_role, pg_roles, sql_write, default_locale FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [USER_UID],
    )).rows[0]
    const rounds: string[] = []
    for (let i = 0; i < 40; i++) {
        await SetUserDisabled(USER_UID, { disabled: false }, ADMIN_UID)
        await Promise.all([
            SetUserDisabled(USER_UID, { disabled: true }, ADMIN_UID),
            SetUserRole(USER_UID, { role: i % 2 ? "user" : "admin" }, ADMIN_UID),
            WritePasswordVersion(passwordRow, PASSWORD),
        ])
        const live = (await admin.query(`SELECT disabled_at IS NOT NULL AS disabled FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [USER_UID])).rows[0]
        rounds.push(live?.disabled ? "disabled" : "lost")
    }
    result["07 versions at the same moment"] = { "stayed disabled all 40 times": rounds.every(r => r === "disabled") ? true : rounds }
} finally {
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await Redis.Clear().catch(() => undefined)
    await admin.end()
    await Close()
    await Redis.Close()
}

compareGolden(GOLDEN_PATH, result)
