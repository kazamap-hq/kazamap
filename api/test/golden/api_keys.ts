// Golden test for API keys (/auth/api_keys and /auth/api_key in manager/api_keys.ts, gateway/auth.ts and service/auth.ts).
//
// - Issue (the raw key appears once in the response; only its SHA-256 is stored) -> /auth/me with Authorization: Bearer kz_... -> revoke -> 401
// - Expired (checked with now() even if still live), invalid, and owner-less keys are 401 (never downgraded to guest)
// - Other users' keys are invisible and cannot be revoked (admin can). A key cannot manage keys (API_KEY_GATEWAY). GET is /auth/api_keys; POST and DELETE are /auth/api_key
// - Lowering the owner's role takes effect on the key immediately. The api_key query parameter no longer works. Per-user limit
// - Even an admin's key cannot use user management (/users), notifications (/system/notify), reading or writing settings, or connection tests (/setup). local-admin cannot have keys
// - In strict mode, write endpoints (PUT, POST, DELETE, PATCH that are not readOnly) called with a key that is not allowed to write get 403 api_key_write_not_allowed.
//   read_only in /auth/roles. Simple mode does not block them
// - api_key.access in app.yaml: a key whose owner's role is excluded gets 403 AUTH_GATEWAY api_key_not_allowed, and issuing gets 403.
//   The key stays and works again when the role is restored. Listing and revoking still work (apiKeysVisible and apiKeyIssuable in /auth/me). Unknown values are rejected by the setup check
//
//   cd api && npx tsx test/golden/api_keys.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL, default redis://localhost:6380/15; keys get the golden_apik: prefix and are removed at the end)

import "ansuko/plugins/prototype"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "api_keys.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const USER_UID = "GOLD-APIK-USER-0001"
const OTHER_UID = "GOLD-APIK-USER-0002"
const ADMIN_UID = "GOLD-APIK-ADMN-0001"
const LOCAL_ADMIN_UID = "GOLD-APIK-LADM-0001"
/** A user who checks the strict-mode write mark (role is STRICT_ROLE) */
const STRICT_UID = "GOLD-APIK-STRC-0001"
const STRICT_ROLE = "golden_apik_r"
/** An admin who checks api_key.access (ADMIN_UID is deleted midway, so keep a separate one) */
const ADMIN2_UID = "GOLD-APIK-ADMN-0002"
const UIDS = [USER_UID, OTHER_UID, ADMIN_UID, LOCAL_ADMIN_UID, STRICT_UID, ADMIN2_UID]

setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_apik:"

const { default: AppRouter } = await import("@src/router")
const { default: AuthGateway } = await import("@src/gateway/auth")
const { API_KEY_MAX_PER_USER } = await import("kazamap-shared/types/api_keys")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { createSession } = await import("@src/manager/session")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")

const userOf = (uid: string, role: string) =>
    ({ isApi: false, role, uid, provider: "password", subject: `${uid.toLowerCase()}@example.jp` })

type Call = { sid?: string, key?: string, authorization?: string, query?: Record<string, string>, body?: unknown }
type Reply = { status: number, body: any }

/** Runs a request through AuthGateway -> router (instead of express req and res; waits until the response ends) */
const call = (method: string, urlPath: string, { sid, key, authorization, query = {}, body = {} }: Call = {}) => new Promise<Reply>(resolve => {
    let status = 200
    let sent: unknown
    const res: any = {
        status: (s: number) => { status = s; return res },
        json: (b: unknown) => { resolve({ status, body: b }); return res },
        send: (b: unknown) => { sent = b; return res },
        set: () => res,
        cookie: () => res,
        redirect: () => res,
        end: () => { resolve({ status, body: sent }); return res },
        writableEnded: false,
    }
    const headers: Record<string, string> = {}
    if (key) { headers.authorization = `Bearer ${key}` }
    if (authorization) { headers.authorization = authorization }
    const req: any = { method, path: urlPath, url: urlPath, cookies: sid ? { kazamap_sid: sid } : {}, query, headers, body }
    void AuthGateway(req, res, () => AppRouter(req, res))
})

/** Shortens a response (status, plus position and reason from the body, or the first rows) */
const brief = (r: Reply) => {
    const b = r.body
    if (b?.position) { return `${r.status} ${b.position} ${b.reason}` }
    return r.status
}
/** Only the fields needed from /auth/me */
const me = async (c: Call) => {
    const r = await call("GET", "/auth/me", c)
    const u = r.body?.rows?.[0]
    return u ? { status: r.status, uid: u.uid ?? null, role: u.role, isApi: u.isApi } : brief(r)
}
/** The list (uids are replaced with names in issue order) */
const names = new Map<string, string>()
const listOf = (r: Reply) => r.status === 200
    ? (r.body.rows as any[]).map(k => ({ name: names.get(k.uid) ?? "?", label: k.label, user_uid: k.user_uid, has_key: "key" in k, expires: k.expires_at === null ? null : "set" }))
    : brief(r)

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const cleanup = async () => {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.user_api_keys WHERE user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
}

try {
    await cleanup()
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role) VALUES
            ($1, 'password', 'gold-apik-user-0001@example.jp', 'u1@example.jp', 'x', 'u1', 'user'),
            ($2, 'password', 'gold-apik-user-0002@example.jp', 'u2@example.jp', 'x', 'u2', 'user'),
            ($3, 'password', 'gold-apik-admn-0001@example.jp', 'a1@example.jp', 'x', 'a1', 'admin'),
            ($4, 'local-admin', 'gold-apik-ladm', NULL, NULL, 'la', 'admin')`,
        UIDS.slice(0, 4),
    )
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${STRICT_ROLE}') THEN CREATE ROLE ${STRICT_ROLE} NOLOGIN; END IF; END $$`)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles)
         VALUES ($1, 'password', 'gold-apik-strc-0001@example.jp', 's1@example.jp', 'x', 's1', 'user', $2, ARRAY[$2]::text[])`,
        [STRICT_UID, STRICT_ROLE],
    )
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role)
         VALUES ($1, 'password', 'gold-apik-admn-0002@example.jp', 'a2@example.jp', 'x', 'a2', 'admin')`,
        [ADMIN2_UID],
    )
    await Redis.Clear()
    const userSid = await createSession({ user: userOf(USER_UID, "user") as any })
    const otherSid = await createSession({ user: userOf(OTHER_UID, "user") as any })
    const adminSid = await createSession({ user: userOf(ADMIN_UID, "admin") as any })
    const localAdminSid = await createSession({ user: { ...userOf(LOCAL_ADMIN_UID, "admin"), provider: "local-admin", subject: "gold-apik-ladm" } as any })

    const issue = async (sid: string, name: string, body: unknown = { label: name }) => {
        const r = await call("POST", "/auth/api_key", { sid, body })
        const k = r.body?.rows?.[0]
        if (r.status === 200 && k?.uid) { names.set(k.uid, name) }
        return { r, k }
    }

    // ---------------------------------------------------------------- Issue
    const { r: r1, k: key1 } = await issue(userSid, "k1")
    const stored = await admin.query(`SELECT api_key, properties::text AS properties, created_user_uid FROM ${SYSTEM_SCHEMA}.user_api_keys WHERE uid = $1`, [key1.uid])
    result["00 issue"] = {
        status: r1.status,
        "key format (kz_ + 43 base64url chars)": /^kz_[A-Za-z0-9_-]{43}$/.test(key1.key),
        "prefix is the start of the key": key1.key.startsWith(key1.prefix) && key1.prefix.length === 7,
        label: key1.label,
        "owner": key1.user_uid,
        expires_at: key1.expires_at,
        "the table holds only the SHA-256": stored.rows[0].api_key === createHash("sha256").update(key1.key).digest("hex"),
        "the table has no raw key": !JSON.stringify(stored.rows[0]).includes(key1.key),
        "written by": stored.rows[0].created_user_uid,
    }

    // ---------------------------------------------------------------- Use with a key
    result["01 use with a Bearer key"] = {
        "GET /auth/me": await me({ key: key1.key }),
        "GET /maps": brief(await call("GET", "/maps", { key: key1.key })),
        "used before the cookie (another user)": await me({ key: key1.key, sid: otherSid }),
        "POST /auth/password/change (cannot be done with a key)": brief(await call("POST", "/auth/password/change", { key: key1.key, body: { current_password: "x", password: "y" } })),
    }
    result["02 a key cannot manage keys"] = {
        "GET /auth/api_keys": brief(await call("GET", "/auth/api_keys", { key: key1.key })),
        "POST /auth/api_key": brief(await call("POST", "/auth/api_key", { key: key1.key, body: {} })),
        "DELETE /auth/api_key/:uid": brief(await call("DELETE", `/auth/api_key/${key1.uid}`, { key: key1.key })),
    }
    result["03 things that do not work"] = {
        "nonexistent key": await me({ key: "kz_" + "A".repeat(43) }),
        "kz_ only": await me({ key: "kz_" }),
        "api_key in the query (old way of sending)": await me({ query: { api_key: key1.key } }),
        "api_key in the body (old way of sending)": brief(await call("POST", "/maps", { body: { api_key: key1.key } })),
        "with password auth, a JWT-shaped token stays guest": await me({ authorization: "Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0." }),
    }

    // ---------------------------------------------------------------- List
    const { k: key2 } = await issue(otherSid, "k2")
    result["04 list"] = {
        "own keys (no raw key)": listOf(await call("GET", "/auth/api_keys", { sid: userSid })),
        "?user= is self": listOf(await call("GET", "/auth/api_keys", { sid: userSid, query: { user: USER_UID } })),
        "?user= is another user (a user cannot see them)": listOf(await call("GET", "/auth/api_keys", { sid: userSid, query: { user: OTHER_UID } })),
        "admin sees another user's keys with ?user=": listOf(await call("GET", "/auth/api_keys", { sid: adminSid, query: { user: OTHER_UID } })),
        "admin's own keys (empty)": listOf(await call("GET", "/auth/api_keys", { sid: adminSid })),
        "not logged in": brief(await call("GET", "/auth/api_keys")),
    }

    // ---------------------------------------------------------------- Revoke
    result["05 revoke"] = {
        "another user's key is 404": brief(await call("DELETE", `/auth/api_key/${key2.uid}`, { sid: userSid })),
        "still usable after another user tries to revoke it": await me({ key: key2.key }),
        "nonexistent uid": brief(await call("DELETE", "/auth/api_key/XXXX-XXXX-XXXX-XXXX", { sid: userSid })),
        "the owner": brief(await call("DELETE", `/auth/api_key/${key1.uid}`, { sid: userSid })),
        "after revoking": await me({ key: key1.key }),
        "list after revoking": listOf(await call("GET", "/auth/api_keys", { sid: userSid })),
        "a second time is 404": brief(await call("DELETE", `/auth/api_key/${key1.uid}`, { sid: userSid })),
        "admin can revoke another user's key": brief(await call("DELETE", `/auth/api_key/${key2.uid}`, { sid: adminSid })),
        "after admin revoked it": await me({ key: key2.key }),
        "who wrote the revoking version": (await admin.query(`SELECT created_user_uid FROM ${SYSTEM_SCHEMA}.user_api_keys WHERE uid = $1 AND deleted_at IS NOT NULL`, [key2.uid])).rows.map(r => r.created_user_uid),
    }

    // ---------------------------------------------------------------- Expiry
    const soon = new Date(Date.now() + 1500).toISOString()
    const { k: key3 } = await issue(userSid, "k3", { label: " with expiry ", expires_at: soon })
    const before = await me({ key: key3.key })
    await sleep(2000)
    const inLive = (await admin.query(`SELECT count(1)::int AS n FROM ${SYSTEM_SCHEMA}.user_api_keys_live WHERE uid = $1`, [key3.uid])).rows[0].n
    result["06 expiry"] = {
        "the label is trimmed": key3.label,
        "before expiry": before,
        "still in live after expiry (judged by the REFRESH time)": inLive === 1,
        "after expiry": await me({ key: key3.key }),
        "list after expiry": listOf(await call("GET", "/auth/api_keys", { sid: userSid })),
        "expiry in the past": brief((await issue(userSid, "x", { expires_at: new Date(Date.now() - 1000).toISOString() })).r),
        "unparsable expiry": brief((await issue(userSid, "x", { expires_at: "tomorrow" })).r),
        "numeric expiry": brief((await issue(userSid, "x", { expires_at: 1 })).r),
        "label too long": brief((await issue(userSid, "x", { label: "x".repeat(101) })).r),
        "non-string label": brief((await issue(userSid, "x", { label: ["a"] })).r),
    }

    // ---------------------------------------------------------------- Query tab writes (allowed per key; not allowed by default)
    {
        /** A write statement (EXPLAIN goes through the write path and changes nothing). Not a write -> not_a_query */
        const tryWrite = async (c: Call) => {
            const r = await call("POST", "/queries/run", { ...c, body: { sql: "EXPLAIN SELECT 1" } })
            const row = r.body?.rows?.[0]
            return r.status === 200 ? { status: 200, kind: row?.kind ?? null } : { status: r.status, reason: r.body?.reason ?? null }
        }
        const allowed = async (c: Call) => (await call("GET", "/queries/settings", c)).body?.rows?.[0]?.sql_write?.allowed ?? null
        /** Returns api_key_uid from the write audit log ([QUERIES_AUDIT]) as names in issue order (null for a cookie) */
        const auditKeyOf = async (c: Call) => {
            const info = console.info
            const lines: unknown[][] = []
            console.info = (...args: unknown[]) => { lines.push(args) }
            try { await tryWrite(c) } finally { console.info = info }
            const line = lines.find(l => l[0] === "[QUERIES_AUDIT]")
            if (!line) { return "no audit" }
            const keyUid = JSON.parse(line[1] as string).api_key_uid
            return keyUid === null ? null : names.get(keyUid) ?? "?"
        }
        const { k: kwOff } = await issue(adminSid, "kw-off")
        const { k: kwOn } = await issue(adminSid, "kw-on", { label: "kw-on", sql_write: true })
        const setUserSqlWrite = (v: boolean) => admin.query(
            `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, sql_write)
             SELECT uid, provider, subject, email, password_hash, display_name, role, $2 FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1
             ORDER BY created_at DESC, id DESC LIMIT 1`, [USER_UID, v])
        result["12 writing in the query tab is allowed per key"] = {
            "wrong shape": brief((await issue(adminSid, "kw-bad", { sql_write: "yes" })).r),
            "a user who cannot write cannot create a key that allows writing": brief((await issue(userSid, "kw-user", { sql_write: true })).r),
            "sql_write in the list": (await call("GET", "/auth/api_keys", { sid: adminSid })).body?.rows?.filter((k: any) => k.label.startsWith("kw-")).map((k: any) => [k.label, k.sql_write]),
            "admin's cookie can write": await tryWrite({ sid: adminSid }),
            "a key that does not allow writing cannot write, even for admin": { settings: await allowed({ key: kwOff.key }), run: await tryWrite({ key: kwOff.key }) },
            "a key that allows writing can write": { settings: await allowed({ key: kwOn.key }), run: await tryWrite({ key: kwOn.key }) },
            "audit log: writing with an allowed key records the key uid": await auditKeyOf({ key: kwOn.key }),
            "audit log: null for a cookie": await auditKeyOf({ sid: adminSid }),
            "reading with an allowed key is unchanged": brief(await call("POST", "/queries/run", { key: kwOff.key, body: { sql: "SELECT 1" } })),
            "key of a user who has the permission": await (async () => {
                await setUserSqlWrite(true)
                const { r, k } = await issue(userSid, "kw-u", { label: "kw-u", sql_write: true })
                const granted = { issue: brief(r), run: await tryWrite({ key: k.key }) }
                await setUserSqlWrite(false)
                return { ...granted, "after removing the owner's permission, the key cannot write either": await tryWrite({ key: k.key }) }
            })(),
        }
    }

    // ---------------------------------------------------------------- The owner's role
    const { k: adminKey } = await issue(adminSid, "ka")
    result["10 even an admin key cannot use user management, notifications or settings"] = {
        "GET /users": brief(await call("GET", "/users", { key: adminKey.key })),
        "POST /users": brief(await call("POST", "/users", { key: adminKey.key, body: { email: "x@example.jp" } })),
        "POST /users/:uid/password_link": brief(await call("POST", `/users/${USER_UID}/password_link`, { key: adminKey.key, body: {} })),
        "DELETE /users/:uid": brief(await call("DELETE", `/users/${USER_UID}`, { key: adminKey.key })),
        "GET /system/notify": brief(await call("GET", "/system/notify", { key: adminKey.key })),
        "POST /system/notify": brief(await call("POST", "/system/notify", { key: adminKey.key, body: {} })),
        // Settings secrets: status, encrypt, turn on, swap keys
        "GET /system/config_secrets": brief(await call("GET", "/system/config_secrets", { key: adminKey.key })),
        "POST /system/config_secrets/encrypt": brief(await call("POST", "/system/config_secrets/encrypt", { key: adminKey.key, body: {} })),
        "POST /system/config_secrets/enable": brief(await call("POST", "/system/config_secrets/enable", { key: adminKey.key, body: {} })),
        "POST /system/config_secrets/rekey": brief(await call("POST", "/system/config_secrets/rekey", { key: adminKey.key, body: {} })),
        // Granting export privileges too (the layer_seed golden does not go through the router, so denyApiKey is checked here)
        "PUT /users/:uid/export_grant": brief(await call("PUT", `/users/${USER_UID}/export_grant`, { key: adminKey.key, body: { granted: true } })),
        // Writing settings and connection tests (admin-only after setup; 403 before reaching the handler)
        "PUT /setup": brief(await call("PUT", "/setup", { key: adminKey.key, body: {} })),
        "POST /setup/valid_db": brief(await call("POST", "/setup/valid_db", { key: adminKey.key, body: {} })),
        "POST /setup/inspect_db": brief(await call("POST", "/setup/inspect_db", { key: adminKey.key, body: {} })),
        "POST /setup/valid_redis": brief(await call("POST", "/setup/valid_redis", { key: adminKey.key, body: {} })),
        "POST /setup/check": brief(await call("POST", "/setup/check", { key: adminKey.key, body: {} })),
        "POST /setup/valid_auth": brief(await call("POST", "/setup/valid_auth", { key: adminKey.key, body: {} })),
        "POST /setup/valid_mail": brief(await call("POST", "/setup/valid_mail", { key: adminKey.key, body: {} })),
        "POST /setup/valid_ai": brief(await call("POST", "/setup/valid_ai", { key: adminKey.key, body: {} })),
        "GET /setup/current": brief(await call("GET", "/setup/current", { key: adminKey.key })),
        // Changing the DB connection
        "POST /setup/db_check": brief(await call("POST", "/setup/db_check", { key: adminKey.key, body: {} })),
        "POST /setup/db_switch": brief(await call("POST", "/setup/db_switch", { key: adminKey.key, body: {} })),
        "a cookie user cannot use POST /setup/db_check (excluded by role, falls to POST /setup and gives 409)": brief(await call("POST", "/setup/db_check", { sid: userSid, body: {} })),
        // Switching from simple to strict mode (check)
        "POST /setup/strict_check": brief(await call("POST", "/setup/strict_check", { key: adminKey.key, body: {} })),
        "a cookie user cannot use POST /setup/strict_check": brief(await call("POST", "/setup/strict_check", { sid: userSid, body: {} })),
        // Switching from simple to strict mode (switch)
        "POST /setup/strict_switch": brief(await call("POST", "/setup/strict_switch", { key: adminKey.key, body: {} })),
        "a cookie user cannot use POST /setup/strict_switch": brief(await call("POST", "/setup/strict_switch", { sid: userSid, body: {} })),
        "a cookie admin can use GET /setup/current": brief(await call("GET", "/setup/current", { sid: adminSid })),
        "a cookie user cannot use GET /setup/current": brief(await call("GET", "/setup/current", { sid: userSid })),
        "a cookie user cannot use POST /system/config_secrets/rekey": brief(await call("POST", "/system/config_secrets/rekey", { sid: userSid, body: {} })),
        "a cookie admin can use POST /setup/valid_db (400 because the body is empty)": brief(await call("POST", "/setup/valid_db", { sid: adminSid, body: {} })),
        "GET /system/map (usable unless it is admin-only)": brief(await call("GET", "/system/map", { key: adminKey.key })),
        "a cookie admin can use GET /users": brief(await call("GET", "/users", { sid: adminSid })),
    }
    // GET /users with an admin's key is 403 (API_KEY_GATEWAY); with a user's key it is 401 by role
    const asAdmin = { "GET /auth/me": await me({ key: adminKey.key }), "GET /users": brief(await call("GET", "/users", { key: adminKey.key })) }
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.users SET role = 'user' WHERE uid = $1`, [ADMIN_UID])
    result["07 lowering the owner's role also applies to the key"] = {
        "as admin": asAdmin,
        "after lowering to user": { "GET /auth/me": await me({ key: adminKey.key }), "GET /users": brief(await call("GET", "/users", { key: adminKey.key })) },
    }
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.users SET deleted_at = clock_timestamp() WHERE uid = $1`, [ADMIN_UID])
    result["08 key whose owner does not exist"] = await me({ key: adminKey.key })

    // ---------------------------------------------------------------- local-admin
    // Keys created earlier (inserted directly into the table) are rejected too
    const laKey = "kz_" + "L".repeat(43)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.user_api_keys (created_user_uid, user_uid, api_key, properties) VALUES ($1, $1, $2, '{}')`,
        [LOCAL_ADMIN_UID, createHash("sha256").update(laKey).digest("hex")],
    )
    const issuable = async (sid: string) => (await call("GET", "/auth/me", { sid })).body?.rows?.[0]?.apiKeyIssuable ?? null
    result["11 local-admin cannot have keys"] = {
        "issue": brief((await issue(localAdminSid, "la")).r),
        "key inserted directly into the table": await me({ key: laKey }),
        "the list can be viewed (to revoke other users' keys)": Array.isArray(listOf(await call("GET", "/auth/api_keys", { sid: localAdminSid, query: { user: OTHER_UID } }))),
        "apiKeyIssuable of GET /auth/me (local-admin)": await issuable(localAdminSid),
        "apiKeyIssuable of GET /auth/me (user)": await issuable(userSid),
    }

    // ---------------------------------------------------------------- Strict-mode write mark
    {
        const dbConfig = GetConfig("db") as Record<string, any>
        const strictSid = await createSession({ user: userOf(STRICT_UID, "user") as any })
        const FAKE = "GOLD-APIK-NONE-0001"
        /** Write endpoints (blocked by the router), and endpoints that only read even though they are PUT or POST (readOnly) */
        const probes: [string, string][] = [
            ["PUT", `/layers/${FAKE}`], ["DELETE", `/maps/${FAKE}`], ["PUT", `/tables/${FAKE}`], ["POST", `/tables/${FAKE}/rows`],
            ["DELETE", `/imports/${FAKE}`],
            ["PUT", `/ai/drafts/${FAKE}`], ["POST", "/queries/parse"], ["POST", "/imports/try_date_format"], ["GET", "/layers"],
        ]
        /** Whether it was stopped by API_KEY_GATEWAY (if not stopped it "passes"; the response beyond that is not checked) */
        const gate = async (key: string) => Object.fromEntries(await Promise.all(probes.map(async ([m, p]) => {
            const r = await call(m, p, { key, body: {} })
            return [`${m} ${p.replace(FAKE, ":uid")}`, r.body?.position === "API_KEY_GATEWAY" ? r.body.reason : "passes"]
        })))
        const readOnlyOf = async (c: Call) => (await call("GET", "/auth/roles", c)).body?.rows?.[0]?.read_only ?? null
        const { k: ksSimple } = await issue(strictSid, "ks-simple")
        dbConfig.sql_mode = "strict"
        try {
            const { r: rW, k: ksW } = await issue(strictSid, "ks-w", { label: "ks-w", sql_write: true })
            const { k: ksR } = await issue(strictSid, "ks-r")
            result["13 in strict mode, write endpoints are blocked for keys that do not allow writing"] = {
                "a user who cannot write in the query tab can still create a key that allows writing": brief(rW),
                "read_only of /auth/roles": {
                    "key that does not allow writing": await readOnlyOf({ key: ksR.key }),
                    "key created in simple mode (not allowing writing)": await readOnlyOf({ key: ksSimple.key }),
                    "key that allows writing": await readOnlyOf({ key: ksW.key }),
                    "cookie": await readOnlyOf({ sid: strictSid }),
                },
                "key that does not allow writing": await gate(ksR.key),
                "key that allows writing": await gate(ksW.key),
            }
        } finally {
            dbConfig.sql_mode = "simple"
        }
        result["14 not blocked in simple mode"] = {
            "read_only of /auth/roles": await readOnlyOf({ key: ksSimple.key }),
            "key that does not allow writing": await gate(ksSimple.key),
        }
    }

    // ---------------------------------------------------------------- api_key.access
    {
        const { CheckAppConfig } = await import("@src/manager/setup/app")
        const appConfig = GetConfig("app") as Record<string, any>
        const admin2Sid = await createSession({ user: userOf(ADMIN2_UID, "admin") as any })
        const { k: kU } = await issue(userSid, "acc-u")
        const { k: kU2 } = await issue(userSid, "acc-u2")
        const { k: kA } = await issue(admin2Sid, "acc-a")
        const flags = async (sid: string) => {
            const u = (await call("GET", "/auth/me", { sid })).body?.rows?.[0]
            return { apiKeysVisible: u?.apiKeysVisible ?? null, apiKeyIssuable: u?.apiKeyIssuable ?? null }
        }
        const state = async () => ({
            "user key": await me({ key: kU.key }),
            "admin key": await me({ key: kA.key }),
            "user issue": brief((await issue(userSid, "acc-x")).r),
            "admin issue": brief((await issue(admin2Sid, "acc-y")).r),
            "user /auth/me": await flags(userSid),
            "admin /auth/me": await flags(admin2Sid),
        })
        const at = async (access: unknown) => {
            appConfig.api_key = { access }
            try { return await state() } finally { delete appConfig.api_key }
        }
        const asAdmin = await at("admin")
        // Listing and revoking still work while blocked (cookie)
        appConfig.api_key = { access: "none" }
        let whileNone: Record<string, unknown>
        try {
            const listed = listOf(await call("GET", "/auth/api_keys", { sid: userSid }))
            whileNone = {
                ...(await state()),
                "the user's list has the stopped keys": Array.isArray(listed) && ["acc-u", "acc-u2"].every(n => listed.some(k => k.name === n)),
                "user revoke": (await call("DELETE", `/auth/api_key/${kU2.uid}`, { sid: userSid })).status,
            }
        } finally {
            delete appConfig.api_key
        }
        result["15 api_key.access"] = {
            "default (user)": await state(),
            "admin": asAdmin,
            "none": whileNone,
            "usable again after restoring (a revoked key does not come back)": { "user key": await me({ key: kU.key }), "revoked key": await me({ key: kU2.key }) },
            "an unknown value falls back to user": (await at("bogus"))["user key"],
            "setup check": Object.fromEntries(await Promise.all(["none", "admin", "user", "bogus", 1].map(async v =>
                [String(v), await CheckAppConfig({ cors: false, tile_server_endpoint: "/tiles", api_key: { access: v } } as any)]))),
        }
    }

    // ---------------------------------------------------------------- Limit
    const made: number[] = []
    for (let i = 0; i < API_KEY_MAX_PER_USER; i++) { made.push((await issue(otherSid, `n${i}`)).r.status) }
    result["09 limit"] = {
        "up to the limit": `${made.filter(s => s === 200).length} / ${API_KEY_MAX_PER_USER}`,
        "over the limit": brief((await issue(otherSid, "over")).r),
    }
} finally {
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
