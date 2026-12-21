// Golden test for the handling of users.pg_role that does not exist in PG (a DBA dropped it after the user was added) (RefreshUserRole of gateway/auth.ts and PG_ROLE_GATEWAY of router.ts).
// Regression: has_schema_privilege of VISIBLE_TABLES_SQL failed with "role does not exist" and GET /tables returned 500.
//
// - router: a user whose role is missing gets 403 except for /auth (PG_ROLE_GATEWAY). admin can use /system and /users too (/system/privileges is 403).
// - GET /auth/me returns pgRoleMissing and writes it back to the session. After the role is recreated, it clears from the next request.
// - a user whose pg_role is null does not get the flag. The list of GET /users has pg_role_missing.
//
//   cd api && npx tsx test/golden/pg_role_missing.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; default redis://localhost:6380/15; keys are prefixed with golden_pgrm: and removed at the end)

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "pg_role_missing.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const ROLE = "golden_pgrm_role"
const USER_UID = "GOLD-PGRM-USER-0001"
const ADMIN_UID = "GOLD-PGRM-ADMN-0001"
const PLAIN_UID = "GOLD-PGRM-USER-0002"
const UIDS = [USER_UID, ADMIN_UID, PLAIN_UID]

setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_pgrm:"

const { default: AppRouter } = await import("@src/router")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { createSession, getSession } = await import("@src/manager/session")

type Caller = Record<string, unknown>
const userOf = (uid: string, role: string, pgRole?: string): Caller =>
    ({ isApi: false, role, uid, provider: "password", subject: `${uid.toLowerCase()}@example.jp`, ...(pgRole ? { pgRole } : {}) })

/** Goes through the router (instead of express req and res; waits until the response ends). Only result, reason and position of the body, and pgRoleMissing for /auth/me, are looked at */
const route = (method: string, urlPath: string, sid: string) => new Promise<Record<string, unknown>>(resolve => {
    let status = 200
    let body: unknown
    const summary = (b: any) => {
        if (b?.result === undefined) { return b }
        const row = b.rows?.[0]
        return {
            result: b.result,
            ...(b.position ? { position: b.position, reason: b.reason } : {}),
            ...(urlPath === "/auth/me" && row ? { pgRoleMissing: row.pgRoleMissing ?? null } : {}),
            ...(urlPath === "/users" && row ? { users: row.users.filter((u: any) => UIDS.includes(u.uid)).map((u: any) => ({ uid: u.uid, pg_role: u.pg_role, pg_role_missing: u.pg_role_missing })) } : {}),
        }
    }
    const res: any = {
        status: (s: number) => { status = s; return res },
        json: (b: unknown) => { body = b; resolve({ status, body: summary(b) }); return res },
        send: (b: unknown) => { body = b; return res },
        set: () => res,
        cookie: () => res,
        redirect: () => res,
        end: () => { resolve({ status, body: summary(body) }); return res },
        writableEnded: false,
    }
    void (async () => {
        const session = await getSession(sid)
        const req: any = { method, path: urlPath, url: urlPath, cookies: { kazamap_sid: sid }, userInfo: { user: session?.user ?? { isApi: false, role: "guest" } }, query: {}, headers: {}, body: {} }
        await AppRouter(req, res)
    })()
})
const status = async (method: string, urlPath: string, sid: string) => {
    const r = await route(method, urlPath, sid)
    const b = r.body as any
    return b?.position ? `${r.status} ${b.position} ${b.reason}` : r.status
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

try {
    await admin.query(resetSql([ROLE]))
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, pg_role) VALUES
            ($1, 'password', 'gold-pgrm-user-0001@example.jp', 'u1@example.jp', 'x', 'u1', 'user', $4),
            ($2, 'password', 'gold-pgrm-admn-0001@example.jp', 'a1@example.jp', 'x', 'a1', 'admin', $4),
            ($3, 'password', 'gold-pgrm-user-0002@example.jp', 'u2@example.jp', 'x', 'u2', 'user', NULL)`,
        [USER_UID, ADMIN_UID, PLAIN_UID, ROLE],
    )
    await Redis.Clear()

    const userSid = await createSession({ user: userOf(USER_UID, "user", ROLE) as any })
    const adminSid = await createSession({ user: userOf(ADMIN_UID, "admin", ROLE) as any })
    const plainSid = await createSession({ user: userOf(PLAIN_UID, "user") as any })

    result["00 role exists"] = {
        "GET /tables": await status("GET", "/tables", userSid),
        "GET /auth/me": await route("GET", "/auth/me", userSid),
    }

    await admin.query(`DROP ROLE ${ROLE}`)
    result["01 after DROPping the role (user)"] = {
        "GET /tables": await status("GET", "/tables", userSid),
        "GET /system/env (not allowed for user)": await status("GET", "/system/env", userSid),
        "GET /auth/me (re-read and returned)": await route("GET", "/auth/me", userSid),
        "also written back to the session": (await getSession(userSid))?.user.pgRoleMissing ?? null,
        "GET /auth/password/policy is usable": await status("GET", "/auth/password/policy", userSid),
    }
    result["02 after DROPping the role (admin)"] = {
        "GET /tables": await status("GET", "/tables", adminSid),
        "GET /system/env": await status("GET", "/system/env", adminSid),
        "GET /system/privileges": await status("GET", "/system/privileges", adminSid),
        "GET /users": await route("GET", "/users", adminSid),
    }
    result["03 a user whose pg_role is null"] = {
        "GET /tables": await status("GET", "/tables", plainSid),
        "GET /auth/me": await route("GET", "/auth/me", plainSid),
    }

    await admin.query(`CREATE ROLE ${ROLE} NOLOGIN`)
    result["04 after recreating the role"] = {
        "GET /tables": await status("GET", "/tables", userSid),
        "GET /auth/me": await route("GET", "/auth/me", userSid),
        "also cleared from the session": (await getSession(userSid))?.user.pgRoleMissing ?? null,
    }
} finally {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS]).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
