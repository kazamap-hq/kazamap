// Golden test for the current role (like Snowflake GRANT ROLE / USE ROLE).
//
// - Allowed role set (users.pg_roles) and default role (users.pg_role): checks of PUT /users/:uid/pg_roles (default is inside the set, candidates only, shape),
//   rows of earlier versions (pg_roles NULL) become [pg_role] in users_live
// - Current role: GET /auth/roles and PUT /auth/role (only inside the set; null resets to the default; stored in the session); RefreshUserRole resets a role removed from the set
//   to the default
// - API keys: pinned to the current role at creation (or role in the body) (use_role); 401 once removed from the set
// - Permission to write in the query tab (users.sql_write): RefreshUserRole re-reads it (granting or revoking takes effect from the next request);
//   with sql_write_access: none nothing can be written even with permission; API keys need both the owner's permission and the key's permission (writing by key is in the api_keys golden)
// The 403 role_required when no role exists in strict mode is checked in tables_strict (view)
//
//   cd api && npx tsx test/golden/roles.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; keys are prefixed golden_roles: and removed at the end)

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "roles.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const USER_UID = "GOLD-RO-USER-000001"
const LEGACY_UID = "GOLD-RO-LEGACY-0001"
const ADMIN_UID = "GOLD-RO-ADMIN-00001"
const SEED_UIDS = [USER_UID, LEGACY_UID, ADMIN_UID]
/** Two roles the connection role (kazamap_app) is a member of, and a role it is not. */
const R1 = "golden_roles_r1"
const R2 = "golden_roles_r2"
const OTHER = "golden_roles_other"

setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_roles:"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { createSession, getSession, COOKIE_NAME } = await import("@src/manager/session")
const { RefreshUserRole, default: AuthGateway } = await import("@src/gateway/auth")
const { CreateApiKey } = await import("@src/manager/api_keys")
const { CloseIngestQueue } = await import("@src/manager/ingest/queue")
const { ScheduleRunAs } = await import("@src/manager/ingest/schedule")
const { OwnerLayerRole } = await import("@src/manager/layer_owner_role")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { PgRoleCandidates } = await import("@src/manager/users")
const { WarnRoleLogins } = await import("kazamap-shared/helpers/role_check")
const { HidesUserTables } = await import("@src/manager/role_conn")

const adminEvent = { userInfo: { user: { uid: ADMIN_UID, role: "admin", isApi: false } } }
const call = async (service: string, method: string, routePath: string[], data: unknown, event: unknown) => {
    const def = Services[service][method] as [Function, unknown]
    const res = await def[0]({ path: routePath, queryString: {}, data }, event)
    const body = res.body as any
    if (res.statusCode && res.statusCode !== 200) { return { status: res.statusCode, reason: body?.reason } }
    return body.result === false ? { result: false, reason: body.reason } : { result: true, ...(body.rows?.[0] ?? {}) }
}
/** Count from GET /tables (call returns only the first row, so this is for counting). */
const tableCount = async (event: unknown) => {
    const res = await (Services.tables.get_index as [Function, unknown])[0]({ path: [], queryString: {}, data: undefined }, event)
    return (res.body as any)?.rows?.length ?? res.statusCode
}
const setRoles = (uid: string, data: unknown) => call("users", "put_index", [uid, "pg_roles"], data, adminEvent)
const listed = async () => {
    const res = await call("users", "get_index", [], undefined, adminEvent)
    return (res.users as any[]).filter(u => SEED_UIDS.includes(u.uid)).map(u => ({ uid: u.uid, pg_role: u.pg_role, pg_roles: u.pg_roles }))
}

/** Request by a user with a session (reads again with RefreshUserRole first, like the router). */
const request = async (sid: string) => {
    const session = await getSession(sid)
    const req: any = { userInfo: { user: session!.user }, cookies: { [COOKIE_NAME]: sid } }
    await RefreshUserRole(req)
    return req
}
const asUser = async (sid: string, method: "get_roles" | "put_role", data?: unknown) => call("auth", method, [], data, await request(sid))
const sessionRole = async (sid: string) => {
    const u = (await getSession(sid))!.user!
    return { pgRole: u.pgRole ?? null, activeRole: u.activeRole ?? null, pgRoles: u.pgRoles ?? null }
}

/** Status and effective role when passing through AuthGateway with an API key. */
const viaKey = async (key: string) => {
    const req: any = { headers: { authorization: `Bearer ${key}` }, cookies: {} }
    let status = 200
    const res: any = { status: (s: number) => { status = s; return res }, send: () => res, set: () => res, cookie: () => res, end: () => res }
    await AuthGateway(req, res, () => undefined)
    return status === 200 ? { status, pgRole: req.userInfo?.user?.pgRole ?? null } : { status }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
/** What section 10 creates (candidate markers, strict-mode login roles). */
const APP_OWNER = "golden_roles_appowner"
const TILE_OWNER = "golden_roles_x_tile"
const SU = "golden_roles_su"
const LOGIN1 = "golden_roles_login1"
const LOGIN2 = "golden_roles_login2"
const EXTRA_ROLES = [APP_OWNER, TILE_OWNER, SU, LOGIN1, LOGIN2]
const extraCleanupSql = `
DROP SCHEMA IF EXISTS golden_roles_otherapp, golden_roles_tile2 CASCADE;
${EXTRA_ROLES.map(r => `DROP ROLE IF EXISTS ${r};`).join("\n")}
`
const cleanupSql = () => `
DELETE FROM ${SYSTEM_SCHEMA}.user_api_keys WHERE user_uid IN (${SEED_UIDS.map(u => `'${u}'`).join(",")});
DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid IN (${SEED_UIDS.map(u => `'${u}'`).join(",")});
`

try {
    await admin.query(resetSql([R1, R2, OTHER]))
    await admin.query(`GRANT ${R1}, ${R2} TO kazamap_app`)
    await admin.query(`REVOKE ${OTHER} FROM kazamap_app`)
    await admin.query(cleanupSql())
    await admin.query(`
INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role, pg_role, pg_roles) VALUES
    ('${USER_UID}', 'password', 'golden-roles-user', 'golden-roles-user@example.jp', 'user', 'user', '${R1}', ARRAY['${R1}', '${R2}']),
    ('${LEGACY_UID}', 'password', 'golden-roles-legacy', 'golden-roles-legacy@example.jp', 'legacy', 'user', '${R1}', NULL),
    ('${ADMIN_UID}', 'password', 'golden-roles-admin', 'golden-roles-admin@example.jp', 'admin', 'admin', NULL, NULL);
`)
    await Redis.Clear()

    result["00 list (rows of earlier versions are [pg_role]; a user without a role is empty)"] = await listed()

    result["01 changing the set and the default role: checks"] = {
        "default is not in the set": await setRoles(USER_UID, { pg_roles: [R1], pg_role: R2 }),
        "role the connection role is not a member of": await setRoles(USER_UID, { pg_roles: [R1, OTHER], pg_role: R1 }),
        "starts with pg_": await setRoles(USER_UID, { pg_roles: ["pg_read_all_data"], pg_role: null }),
        "not an array": await setRoles(USER_UID, { pg_roles: R1, pg_role: R1 }),
        "empty name": await setRoles(USER_UID, { pg_roles: [" "], pg_role: null }),
        "nonexistent user": await setRoles("GOLD-RO-NOBODY-0001", { pg_roles: [R1], pg_role: R1 }),
        "unchanged": await listed(),
    }
    result["02 adding a set to a row of an earlier version (R1, R2; default R2)"] = {
        "response": await setRoles(LEGACY_UID, { pg_roles: [R1, R2, R1], pg_role: R2 }),
        "list": (await listed()).filter(u => u.uid === LEGACY_UID),
    }

    // ---- current role ----
    const sid = await createSession({ user: { uid: USER_UID, role: "user", isApi: false, pgRole: R1 } as any })
    result["03 after login (default role)"] = {
        "GET /auth/roles": await asUser(sid, "get_roles"),
    }
    result["04 choosing the current role"] = {
        "choose R2": await asUser(sid, "put_role", { role: R2 }),
        "session": await sessionRole(sid),
        "still R2 on the next request": await asUser(sid, "get_roles"),
        "role not in the set": await asUser(sid, "put_role", { role: OTHER }),
        "wrong shape": await asUser(sid, "put_role", { role: 1 }),
        "still R2": await sessionRole(sid),
    }
    result["05 reset to the default (null)"] = {
        "response": await asUser(sid, "put_role", { role: null }),
        "session": await sessionRole(sid),
    }

    // After choosing R2, admin removes R2 from the set -> the next request falls back to the default (R1)
    await asUser(sid, "put_role", { role: R2 })
    await setRoles(USER_UID, { pg_roles: [R1], pg_role: R1 })
    result["06 the chosen role was removed from the set"] = {
        "GET /auth/roles": await asUser(sid, "get_roles"),
        "session (the chosen role is dropped too)": await sessionRole(sid),
    }
    await setRoles(USER_UID, { pg_roles: [R1, R2], pg_role: R1 })

    // One role in the set and no default: that one is the current role (do not run as the connection role). With 2 there is no default, so null
    await setRoles(USER_UID, { pg_roles: [R1], pg_role: null })
    const soleGet = await asUser(sid, "get_roles")
    const soleSession = await sessionRole(sid)
    await setRoles(USER_UID, { pg_roles: [R1, R2], pg_role: null })
    result["06b one role in the set and no default"] = {
        "GET /auth/roles": soleGet,
        "session": soleSession,
        "two roles and no default": await asUser(sid, "get_roles"),
    }

    // A regular user with 2 roles in the set, no default and no choice yet is not run as the connection role even in simple mode (403 role_required)
    {
        const ev = async () => request(sid)
        const reasonOf = (r: any) => r?.reason ?? r?.status ?? r?.result ?? null
        const unchosen = {
            "table rows (WithUserTable)": reasonOf(await call("tables", "get_index", ["GOLD-RO-NOTABLE-0001", "rows"], undefined, await ev())),
            "import (POST /imports)": reasonOf(await call("imports", "post_index", [], {}, await ev())),
            "registering a scheduled import": reasonOf(await call("imports", "post_schedules", [], {}, await ev())),
            "locating reference data": reasonOf(await call("imports", "post_locate", [], { points: [] }, await ev())),
            "SQL completion candidates": reasonOf(await call("queries", "get_catalog", [], undefined, await ev())),
            "query tab": reasonOf(await call("queries", "post_run", [], { sql: "SELECT 1" }, await ev())),
            "API key (a key without a role is not created)": await CreateApiKey(USER_UID, USER_UID, { label: "none" }, { role: "user", pgRoles: [R1, R2] }),
            "owner of a scheduled import (earlier version with no record)": (await ScheduleRunAs({ created_user_uid: USER_UID, pg_role: null }))?.pgRole ?? "undefined",
            "owner of a scheduled import (recorded role R2)": (await ScheduleRunAs({ created_user_uid: USER_UID, pg_role: R2 }))?.pgRole ?? "undefined",
            "owner of a saved layer (earlier version with no record)": (await OwnerLayerRole(USER_UID, null))?.pgRole ?? "undefined",
            "owner of a saved layer (recorded role R2)": (await OwnerLayerRole(USER_UID, R2))?.pgRole ?? "undefined",
            // Do not show tables visible to the connection role or schemas it can create (regular users only; admin as before)
            "table list (count)": await tableCount(await ev()),
            "table detail (404 even for a nonexistent table)": reasonOf(await call("tables", "get_index", ["GOLD-RO-NOTABLE-0001"], undefined, await ev())),
            "updating metadata": reasonOf(await call("tables", "put_index", ["GOLD-RO-NOTABLE-0001"], {}, await ev())),
            // 403 role_required
            "re-reading the DB (whole; POST /tables/scan)": reasonOf(await call("tables", "post_scan", [], undefined, await ev())),
            "import glossary (POST /imports/glossary)": reasonOf(await call("imports", "post_glossary", [], { names: ["a"] }, await ev())),
            "creatable schemas (GET /system/privileges)": await call("system", "get_privileges", [], undefined, await ev()).then((r: any) => ({ schemas: r.creatable_schemas, can_create_table: r.can_create_table })),
            "import destination candidates (creatable schemas, references)": await call("imports", "get_targets", [], undefined, await ev()).then((r: any) => ({ schemas: r.schemas, references: Object.keys(r.references ?? {}).length })),
            // The golden DB has no visible tables, so the checks themselves are listed
            "whether to hide (HidesUserTables)": {
                "regular user who has not chosen": HidesUserTables({ role: "user", pgRole: null, pgRoles: [R1, R2] }),
                "admin who has not chosen (as before)": HidesUserTables({ role: "admin", pgRole: null, pgRoles: [R1, R2] }),
                "regular user with an empty set (simple mode stays on the connection role)": HidesUserTables({ role: "user", pgRole: null, pgRoles: [] }),
                "regular user who chose a role": HidesUserTables({ role: "user", pgRole: R1, pgRoles: [R1, R2] }),
            },
        }
        await asUser(sid, "put_role", { role: R2 })
        const chosen = {
            "GET /auth/roles": await asUser(sid, "get_roles"),
            "table rows (404 because the table does not exist)": reasonOf(await call("tables", "get_index", ["GOLD-RO-NOTABLE-0001", "rows"], undefined, await ev())),
        }
        await asUser(sid, "put_role", { role: null })
        // admin works as before even with 2 roles and no default (connection role, no required)
        await setRoles(ADMIN_UID, { pg_roles: [R1, R2], pg_role: null })
        const adminSid = await createSession({ user: { uid: ADMIN_UID, role: "admin", isApi: false } as any })
        const adminRoles = await asUser(adminSid, "get_roles")
        await setRoles(ADMIN_UID, { pg_roles: [], pg_role: null })
        // With one role in the set and no default, the owner is also that one (layers without a record and scheduled imports resolve to R1 via EffectiveRole)
        await setRoles(USER_UID, { pg_roles: [R1], pg_role: null })
        const sole = {
            "owner of a scheduled import (earlier version with no record)": (await ScheduleRunAs({ created_user_uid: USER_UID, pg_role: null }))?.pgRole ?? "undefined",
            "owner of a saved layer (earlier version with no record)": (await OwnerLayerRole(USER_UID, null))?.pgRole ?? "undefined",
        }
        result["06c two roles in the set, no default, none chosen"] = {
            "not chosen": unchosen,
            "chose R2": chosen,
            "admin as before": adminRoles,
            "one role in the set": sole,
        }
    }
    await setRoles(USER_UID, { pg_roles: [R1, R2], pg_role: R1 })

    // ---- API keys ----
    const owner = { pgRoles: [R1, R2], pgRole: R1 }
    const keyNow = await CreateApiKey(USER_UID, USER_UID, { label: "now" }, owner) as any
    const keyR2 = await CreateApiKey(USER_UID, USER_UID, { label: "r2", role: R2 }, owner) as any
    result["07 role of an API key"] = {
        "created with the current role (R1)": keyNow.role,
        "choose R2 in the body": keyR2.role,
        "role not in the set": await CreateApiKey(USER_UID, USER_UID, { label: "x", role: OTHER }, owner),
        "use with the R1 key": await viaKey(keyNow.key),
        "use with the R2 key": await viaKey(keyR2.key),
    }
    await setRoles(USER_UID, { pg_roles: [R1], pg_role: R1 })
    result["08 the key role was removed from the set"] = {
        "R2 key": await viaKey(keyR2.key),
        "the R1 key still works": await viaKey(keyNow.key),
    }

    // ---- permission to write in the query tab ----
    {
        const appConfig = GetConfig("app") as Record<string, any>
        const setSqlWrite = (enabled: boolean) => call("users", "put_index", [USER_UID, "sql_write"], { enabled }, adminEvent)
        const allowed = async () => ((await call("queries", "get_settings", [], undefined, await request(sid))) as any).sql_write
        /** A write statement (EXPLAIN goes through the write path and changes nothing). not_a_query if it cannot be written. */
        const tryWrite = async () => {
            const r: any = await call("queries", "post_run", [], { sql: "EXPLAIN SELECT 1" }, await request(sid))
            return r.result === false || r.status ? { reason: r.reason } : { kind: r.kind, command: r.command }
        }
        result["09 permission to write in the query tab"] = {
            "no permission": { settings: await allowed(), run: await tryWrite() },
            "grant": await setSqlWrite(true),
            "writable from the next request": { settings: await allowed(), run: await tryWrite(), session: (await getSession(sid))!.user!.sqlWrite ?? null },
            "API key needs both the owner's and the key's permission (key without permission)": await (async () => {
                const req: any = { headers: { authorization: `Bearer ${keyNow.key}` }, cookies: {} }
                const res: any = { status: () => res, send: () => res, set: () => res, cookie: () => res, end: () => res }
                await AuthGateway(req, res, () => undefined)
                return { sqlWrite: req.userInfo?.user?.sqlWrite ?? null, apiKeySqlWrite: req.userInfo?.user?.apiKeySqlWrite ?? null }
            })(),
            "none: cannot write even with permission": await (async () => {
                appConfig.sql_write_access = "none"
                try { return { settings: await allowed(), run: await tryWrite() } } finally { delete appConfig.sql_write_access }
            })(),
            "revoke": await setSqlWrite(false),
            "not writable from the next request": { settings: await allowed(), run: await tryWrite(), session: (await getSession(sid))!.user!.sqlWrite ?? null },
        }
    }

    // ---- 10. kazamap markers excluded from candidates, and the strict-mode login role warning ----
    {
        await admin.query(extraCleanupSql)
        await admin.query(`
            CREATE ROLE ${APP_OWNER} NOLOGIN;
            CREATE ROLE ${TILE_OWNER} NOLOGIN;
            GRANT ${APP_OWNER}, ${TILE_OWNER} TO kazamap_app;
            -- another app made with the same migrate tool (only the versions table)
            CREATE SCHEMA golden_roles_otherapp AUTHORIZATION ${APP_OWNER};
            CREATE TABLE golden_roles_otherapp.db_versions (major int, minor int, patch int, version text, started_at timestamptz, finished_at timestamptz, status text);
            -- schema of a tile-server with a different name (system_schema changed from the default; the api does not receive the name)
            CREATE SCHEMA golden_roles_tile2 AUTHORIZATION ${TILE_OWNER};
            CREATE TABLE golden_roles_tile2.db_versions (major int, minor int, patch int, version text, started_at timestamptz, finished_at timestamptz, status text);
            CREATE TABLE golden_roles_tile2.map_configs (layer_id text);
        `)
        const candidates = async () => (await PgRoleCandidates()).roles.map(r => r.name).filter(n => n.startsWith("golden_roles_"))
        result["10 kazamap markers excluded from candidates"] = {
            "candidates (owners of other apps are listed; owners of a differently named tile-server are not)": await candidates(),
            "can choose the owner of another app": await setRoles(USER_UID, { pg_roles: [R1, APP_OWNER], pg_role: R1 }),
            "cannot choose the owner of a differently named tile-server": await setRoles(USER_UID, { pg_roles: [R1, TILE_OWNER], pg_role: R1 }),
        }
        await setRoles(USER_UID, { pg_roles: [R1], pg_role: R1 })

        // Strict mode: from login role LOGIN1 of pg_role R1, a superuser role and another pg_role (R2) are reachable through R1.
        // R2 is reachable from its own pg_role (R1), so it is not listed as another pg_role (pg_role chains stack).
        // LOGIN2 (login role of R2) can move to kazamap's connection user, and from there reach R1 too (it does not pass through its own pg_role, so it is listed)
        await admin.query(`
            CREATE ROLE ${SU} NOLOGIN SUPERUSER;
            CREATE ROLE ${LOGIN1} LOGIN IN ROLE ${R1};
            CREATE ROLE ${LOGIN2} LOGIN IN ROLE ${R2}, kazamap_app;
            GRANT ${SU}, ${R2} TO ${R1};
        `)
        const dbConfig = GetConfig("db") as Record<string, any>
        const warnings: string[] = []
        const warn = console.warn
        dbConfig.sql_mode = "strict"
        dbConfig.roles = { [R1]: { user: LOGIN1, password: "x" }, [R2]: { user: LOGIN2, password: "x" } }
        console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
        try {
            await WarnRoleLogins("golden")
        } finally {
            console.warn = warn
            dbConfig.sql_mode = "simple"
            delete dbConfig.roles
        }
        // Split the one-line warning at ";" and list it (easier to read)
        result["11 warning about strict-mode login roles"] = warnings.filter(w => w.startsWith("[SECURITY]"))
            .flatMap(w => w.replace(/^\[SECURITY\] golden: strict mode relies on each login role \(db\.yaml roles\) reaching only its own pg_role\. /, "").replace(/\. User code can switch back to the login role.*$/, "").split("; "))

        // Strict mode, roles without a login connection: db.yaml roles has only R1.
        // R2 in the set goes into not_configured_roles, and choosing R2 gives not_configured. Adding a connection for R2 clears both
        await setRoles(USER_UID, { pg_roles: [R1, R2], pg_role: R1 })
        dbConfig.sql_mode = "strict"
        dbConfig.roles = { [R1]: { user: LOGIN1, password: "x" } }
        try {
            const scene: Record<string, unknown> = {}
            scene["default (R1; has a connection)"] = await asUser(sid, "get_roles")
            scene["choose R2 (no connection)"] = await asUser(sid, "put_role", { role: R2 })
            dbConfig.roles[R2] = { user: LOGIN2, password: "x" }
            scene["R2 connection added"] = await asUser(sid, "get_roles")
            // Do not show tables visible to the connection role to someone without a role in strict mode (admin as before)
            scene["whether to hide (regular user without a role, admin)"] = [
                HidesUserTables({ role: "user", pgRole: null, pgRoles: [] }), HidesUserTables({ role: "admin", pgRole: null, pgRoles: [] }),
            ]
            result["12 strict mode: roles without a login connection (not_configured, not_configured_roles)"] = scene
        } finally {
            await asUser(sid, "put_role", { role: null }).catch(() => undefined)
            dbConfig.sql_mode = "simple"
            delete dbConfig.roles
            await setRoles(USER_UID, { pg_roles: [R1], pg_role: R1 })
        }
    }
} finally {
    await admin.query(extraCleanupSql).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(cleanupSql()).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`REVOKE ${R1}, ${R2} FROM kazamap_app`).catch(() => undefined)
    await admin.end()
    // Registering a scheduled import (POST /imports/schedules) starts the import worker, so close it (the process would not exit if left open)
    await CloseIngestQueue().catch(e => console.error("[GOLDEN] queue close failed", e))
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
