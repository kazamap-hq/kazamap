// Golden test for no authentication (type: none in auth.yaml; noAuthUser in gateway/auth.ts).
//
// - Only when type: none is written, a request with neither session nor Authorization acts as the first admin (the local-admin row in users)
// - It stays a guest if auth.yaml is missing, type is not none, there is no local-admin row, or Authorization is present
// - No session is created. The router does not re-read (noAuth). The mark for "password change required" is not checked
//
//   cd api && npx tsx test/golden/auth_none.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL). The local-admin row is inserted here and removed at the end (stops without touching it if one already exists)

import "ansuko/plugins/prototype"
import { rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "auth_none.golden.json")

const ADMIN_UID = "GOLD-NONE-ADMN-0001"

setupConfig({ role_check_cache_sec: 0 })
const authPath = path.join(process.env.CONFIG_DIR!, "auth.yaml")
// GET /users reads Redis to decide about invited users (leftovers from earlier goldens may exist), so a setting is put in place (same as users.ts)
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_auth_none:"

const { default: AuthGateway } = await import("@src/gateway/auth")
const { default: AppRouter } = await import("@src/router")
const { Close } = await import("kazamap-shared/helpers/db")
const Config = await import("kazamap-shared/helpers/config")
const Redis = await import("kazamap-shared/helpers/redis")

/** Rewrites auth.yaml (removes it if null) and makes it re-read */
const setAuth = (auth: Record<string, unknown> | null) => {
    if (auth) { writeFileSync(authPath, yaml.dump(auth)) } else { rmSync(authPath, { force: true }) }
    Config.Get("auth", true)
}

/** The user after AuthGateway (uid only as present or absent) */
const gateway = async (headers: Record<string, string> = {}) => {
    const req: any = { method: "GET", path: "/tables", url: "/tables", cookies: {}, headers, query: {}, body: {} }
    let status: number | undefined
    const res: any = { status: (s: number) => { status = s; return res }, json: () => res, send: () => res, end: () => res, set: () => res }
    await new Promise<void>(resolve => { void AuthGateway(req, res, () => resolve()).then(() => resolve()) })
    const u = req.userInfo?.user
    return status ?? {
        role: u?.role ?? null, uid: u?.uid === ADMIN_UID ? "local-admin" : u?.uid ? "other" : null,
        noAuth: u?.noAuth ?? null, provider: u?.provider ?? null, passwordChangeRequired: u?.passwordChangeRequired ?? null,
    }
}

/** The status after AuthGateway -> router (with position if any) */
const route = (method: string, urlPath: string, headers: Record<string, string> = {}) => new Promise<unknown>(resolve => {
    let status = 200
    const done = (b: any) => resolve(b?.position ? `${status} ${b.position} ${b.reason}` : status)
    const res: any = {
        status: (s: number) => { status = s; return res },
        json: (b: unknown) => { done(b); return res },
        send: () => res, set: () => res, cookie: () => res, redirect: () => res,
        end: () => { done(undefined); return res },
        writableEnded: false,
    }
    const req: any = { method, path: urlPath, url: urlPath, cookies: {}, headers, query: {}, body: {} }
    void AuthGateway(req, res, () => { void AppRouter(req, res) })
})

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

try {
    const existing = await admin.query(`SELECT count(*)::int AS n FROM ${SYSTEM_SCHEMA}.users WHERE provider = 'local-admin'`)
    if (existing.rows[0].n > 0) { throw new Error("the golden DB already has a local-admin row; remove it before running this test") }

    const insertAdmin = () => admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, display_name, role) VALUES ($1, 'local-admin', 'admin', 'admin', 'admin')`, [ADMIN_UID],
    )

    // auth.yaml is missing (setupConfig does not write it). Losing the settings alone must not make everyone an admin
    await insertAdmin()
    result["00 no auth.yaml (the local-admin row exists)"] = {
        "user": await gateway(),
        "GET /tables": await route("GET", "/tables"),
    }
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1`, [ADMIN_UID])

    setAuth({ type: "none" })
    result["00b type: none, the local-admin row does not exist yet"] = {
        "user": await gateway(),
        "GET /tables": await route("GET", "/tables"),
    }

    await insertAdmin()
    result["01 type: none"] = {
        "user": await gateway(),
        "GET /tables": await route("GET", "/tables"),
        "GET /users (admin)": await route("GET", "/users"),
        "a request with Authorization is a guest": await gateway({ authorization: "Bearer anything" }),
        "GET /tables (with Authorization)": await route("GET", "/tables", { authorization: "Bearer anything" }),
    }

    setAuth({ type: "password", min_length: 12 })
    result["02 after changing to type: password"] = {
        "user": await gateway(),
        "GET /tables": await route("GET", "/tables"),
    }

    setAuth({ type: "none" })
    result["03 after returning to type: none"] = { "user": await gateway() }
} finally {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1`, [ADMIN_UID]).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Redis.Close().catch(() => undefined)
    await Close()
}

compareGolden(GOLDEN_PATH, result)
