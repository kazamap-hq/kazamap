// Golden test for the switch from simple mode to strict mode itself (SwitchStrict of POST /setup/strict_switch).
// **It really COMMITs role creation, GRANT, ownership transfer and the admin password change, so a human review is expected.** Runs on the cluster of GOLDEN_SUPERUSER_URL.
//
// Needs (names starting with golden_ssr_; recreated per scene and dropped at the end)
// - A superuser golden_ssr_admin in place of the bundled admin user (so that the password of the golden cluster's superuser is not changed; the password changes at the end of the switch)
// - Database golden_ssr_db (postgis). kazamap (schema golden_ssr_kz) is migrated as golden_ssr_admin = the simple default "app user = admin user"
// - Data created in simple mode (serial tables and MVIEWs in public), the tile-server schema and cache tables, users (the admin themself, a user without a role, a user with a role)
// - The tile-server is fake (GET /connection, PUT /setup, POST /setup/revert, POST /setup/encrypt_secrets, PATCH /layers/:id). On PUT /setup it really tries to connect with the received
//   user and login roles, like the real one
//
// What it checks
// - 01 cannot wait for the table lock: with STRICT_SWITCH_LOCK_TIMEOUT neither roles nor owners change (only encryption stays on)
// - 02 the tile-server does not accept the replacement: the DB stays changed (db_changed, left_roles), db.yaml stays simple, and the record is failed
// - 02b the tile-server becomes unreachable after check and before running the SQL: STRICT_SWITCH_TILE_SERVER_UNREACHABLE, and the DB does not change at all
// - 03 bundled and not split: passes. db.yaml (strict, the app user after splitting, owner role, roles, ciphertext), what was sent to the tile-server, owners,
//   connecting with the app user and login roles, the admin's old password no longer works and the new one does, the admin's and others' roles, records, already strict
//   Re-saving layers and scheduled imports without a recorded role: the admin's readable query layers are recorded with the chosen role and the tile-server is PATCHed;
//   unreadable ones (missing tables) and those of people without a role are left and listed in resaved; recorded ones are untouched; scheduled imports are the same
// - 04 existing DB: no roles are created; only sql_mode and roles in db.yaml; the tile-server is not sent user; the admin's role
// - The created password does not appear in logs
//
//   cd api && npx tsx test/golden/strict_switch_run.ts

import http from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "strict_switch_run.golden.json")

const P = "golden_ssr_"
const DB = `${P}db`
const SCHEMA = `${P}kz`
const TILE = `${P}tile`
const CACHE = `${TILE}_cache`
const ADMIN = `${P}admin`
const ADMIN_PASSWORD = "golden-ssr-admin-pass-1"
const APP_USER = `${P}app`
const EXT = `${P}ext`
const EXT_LOGIN = `${P}ext_login`
const EXT_PASSWORD = "golden-ssr-ext-pass-2"
const TILE_KEY = "golden-tile-key-ssr"
const SELF_UID = "GOLD-SSRN-ADMN-0001"
const NOROLE_UID = "GOLD-SSRN-USER-0002"
const HASROLE_UID = "GOLD-SSRN-USER-0003"
const LAYER_OK = "GOLD-SSRN-LAYR-0001"
const LAYER_BROKEN = "GOLD-SSRN-LAYR-0002"
const LAYER_NOROLE = "GOLD-SSRN-LAYR-0003"
const LAYER_RECORDED = "GOLD-SSRN-LAYR-0004"
/** The admin's table layer. read_roles of tables_info is still the simple-mode scan record (admin user), so unless the switch rescans it stays as 404. */
const LAYER_TABLE = "GOLD-SSRN-LAYR-0005"
const SCHEDULE_SELF = "GOLD-SSRN-SCHD-0001"
const SCHEDULE_NOROLE = "GOLD-SSRN-SCHD-0002"
const SCHEDULE_RECORDED = "GOLD-SSRN-SCHD-0003"
const VIEWER = `${P}viewer`
const EDITOR = `${P}editor`

const su = new URL(SUPERUSER_URL)
const conn = { host: su.hostname, port: Number(su.port || 5432) }
const urlFor = (database: string, user?: string, password?: string) => {
    const u = new URL(SUPERUSER_URL)
    u.pathname = `/${database}`
    if (user) { u.username = encodeURIComponent(user); u.password = encodeURIComponent(password ?? "") }
    return u.toString()
}

/** Whether SELECT current_user works after connecting (password check). */
const canConnect = async (user: string, password: string | undefined, database = DB): Promise<boolean> => {
    const c = new pg.Client({ host: conn.host, port: conn.port, database, user, password, connectionTimeoutMillis: 5000 })
    c.on("error", () => undefined)
    try {
        await c.connect()
        await c.query("SELECT current_user")
        return true
    } catch {
        return false
    } finally {
        await c.end().catch(() => undefined)
    }
}

// ------------------------------------------------------------------ fake tile-server

const tile = {
    user: ADMIN,
    /** sql_mode of GET /connection (replaced by PUT /setup like the real one. After the switch the api looks at this to let layer writes through). */
    sqlMode: "simple",
    putFail: false,
    /** How many times GET /connection answers (503 beyond that; null is unlimited). Used by 02b to make it unreachable only after check and before the SQL. */
    connectionsLeft: null as number | null,
    puts: [] as unknown[],
    reverts: [] as unknown[],
    encrypts: 0,
    /** What PATCH /layers/:id (re-save) received. */
    patches: [] as unknown[],
}
const readBody = (req: http.IncomingMessage) => new Promise<Record<string, any>>(resolve => {
    let text = ""
    req.on("data", c => { text += c })
    req.on("end", () => resolve(text ? JSON.parse(text) : {}))
})
const stub = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json")
    if (req.headers.authorization !== `Bearer ${TILE_KEY}`) { res.statusCode = 401; return res.end("{}") }
    if (req.method === "GET" && req.url === "/connection") {
        if (tile.connectionsLeft !== null && tile.connectionsLeft-- <= 0) { res.statusCode = 503; return res.end("{}") }
        const target = { host: conn.host, port: conn.port, database: DB, user: tile.user }
        return res.end(JSON.stringify({ result: true, rows: [{ sql_mode: tile.sqlMode, user: tile.user, target }] }))
    }
    if (req.method === "PUT" && req.url === "/setup") {
        const body = await readBody(req)
        const db = body.db ?? {}
        // Like the real tile-server, tries to connect with the received user (the current user if not written) and login roles
        const connects = {
            user: db.user ? await canConnect(db.user, db.password) : "kept",
            roles: Object.fromEntries(await Promise.all(Object.entries((db.roles ?? {}) as Record<string, { user: string, password: string }>)
                .map(async ([r, rc]) => [r, await canConnect(rc.user, rc.password)]))),
        }
        tile.puts.push({ body: maskTileBody(body), connects })
        if (tile.putFail) { res.statusCode = 422; return res.end(JSON.stringify({ reason: "db_role_connect_error" })) }
        if (db.user) { tile.user = db.user }
        if (db.sql_mode) { tile.sqlMode = db.sql_mode }
        return res.end(JSON.stringify({ result: true, rows: [{ revision: `rev-${tile.puts.length}` }] }))
    }
    if (req.method === "POST" && req.url === "/setup/revert") {
        tile.reverts.push(await readBody(req))
        tile.sqlMode = "simple"
        return res.end(JSON.stringify({ result: true, rows: [{}] }))
    }
    const layer = req.url?.match(/^\/layers\/([^/?]+)$/)
    if (req.method === "PATCH" && layer) {
        const body = await readBody(req)
        // Only look at rebuilds (the ones that send sql). Settings-only PATCHes that come later (resending the raster style) reorder by time, so they are not counted
        if (body.sql) tile.patches.push({
            layer_id: layer[1], pg_role: body.pg_role, role_login: body.role_login ?? null, cache_mode: body.cache_mode, bump_cache_buster: body.bump_cache_buster,
            sql: body.sql, search_path: body.search_path,
        })
        return res.end(JSON.stringify({ result: true, rows: [{ layer_id: layer[1], status: "active", row_count_estimate: 0 }] }))
    }
    if (req.method === "POST" && req.url === "/setup/encrypt_secrets") {
        tile.encrypts++
        return res.end(JSON.stringify({ result: true, rows: [{ status: "written", files: [] }] }))
    }
    res.statusCode = 404
    res.end("{}")
})
/** What was sent to the tile-server (passwords only by length). */
const maskTileBody = (body: Record<string, any>) => JSON.parse(JSON.stringify(body, (k, v) => k === "password" && typeof v === "string" ? `<password:${v.length}>` : v))
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = TILE_KEY
process.env.TILE_SERVER_SYSTEM_SCHEMA = TILE
for (const k of ["KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_AUTOGEN"]) { delete process.env[k] }
process.env.KZ_CONFIG_KEY_FILE = path.join(mkdtempSync(path.join(tmpdir(), "kazamap-golden-ssr-key-")), "config.key")

// ------------------------------------------------------------------ collect logs (to check that the password does not appear)

const logs: string[] = []
const print = (...args: unknown[]) => process.stdout.write(args.join(" ") + "\n")
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    console[level] = (...args: unknown[]) => { logs.push(args.map(a => a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === "string" ? a : JSON.stringify(a)).join(" ")) }
}

// ------------------------------------------------------------------ prepare the DB (recreated per scene)

const cluster = new pg.Client({ connectionString: SUPERUSER_URL })
await cluster.connect()
const cleanup = async () => {
    await cluster.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
    const { rows } = await cluster.query<{ name: string }>(`SELECT rolname AS name FROM pg_roles WHERE rolname LIKE 'golden\\_ssr\\_%' ORDER BY 1`)
    for (const r of rows) { await cluster.query(`DROP ROLE ${pg.escapeIdentifier(r.name)}`) }
}

const { Close, Reload: ReloadDb, GetSqlMode } = await import("kazamap-shared/helpers/db")
const { Peek: PeekConfig, Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { ResetConfigKeyring } = await import("kazamap-shared/helpers/config_secret")

/** Rewrites db.yaml and rebuilds the api pool (the app user of db.yaml is the admin user = the simple default). */
const writeDb = async (db: Record<string, unknown> = {}) => {
    await Close().catch(() => undefined)
    setupConfig({}, { host: conn.host, port: conn.port, database: DB, user: ADMIN, password: ADMIN_PASSWORD, system_schema: SCHEMA, ...db })
    ResetConfigKeyring()
    // Re-read the remembered db.yaml (what the switch wrote in the previous scene)
    GetConfig("db", true)
    await ReloadDb()
}

/** Recreates the simple bundled DB. */
const prepareDb = async () => {
    await writeDb()
    await cleanup()
    await cluster.query(`CREATE ROLE ${ADMIN} SUPERUSER LOGIN PASSWORD '${ADMIN_PASSWORD}'`)
    await cluster.query(`CREATE ROLE ${EXT} NOLOGIN`)
    await cluster.query(`CREATE ROLE ${EXT_LOGIN} LOGIN PASSWORD '${EXT_PASSWORD}' IN ROLE ${EXT}`)
    await cluster.query(`CREATE DATABASE ${DB} OWNER ${ADMIN}`)
    const admin = new pg.Client({ connectionString: urlFor(DB, ADMIN, ADMIN_PASSWORD) })
    await admin.connect()
    try {
        await admin.query("CREATE EXTENSION IF NOT EXISTS postgis")
        await admin.query(`CREATE SCHEMA ${SCHEMA}`)
        const { Migrate } = await import("../../src/migrate")
        await Migrate({ client: admin })
        await admin.query(`
            CREATE TABLE public.golden_points (id serial PRIMARY KEY, name text, geom geometry(Point, 4326));
            CREATE MATERIALIZED VIEW public.golden_points_mv AS SELECT id FROM public.golden_points;
            CREATE SCHEMA ${TILE};
            CREATE TABLE ${TILE}.layers (id int);
            CREATE SCHEMA ${CACHE};
            CREATE TABLE ${CACHE}.c_abc (id int);
        `)
        await admin.query(`INSERT INTO ${SCHEMA}.users (uid, provider, subject, display_name, role) VALUES
            ('${SELF_UID}', 'password', 'self@example.jp', 'Self', 'admin'),
            ('${NOROLE_UID}', 'password', 'norole@example.jp', 'No role', 'user')`)
        await admin.query(`INSERT INTO ${SCHEMA}.users (uid, provider, subject, display_name, role, pg_role, pg_roles) VALUES
            ('${HASROLE_UID}', 'password', 'hasrole@example.jp', 'Has role', 'user', 'someone', ARRAY['someone'])`)
        // Layers without a recorded role: a query the admin can read, a query the admin cannot read (missing table), and one of a person without a role. Recorded ones are untouched
        for (const [uid, owner, query, role] of [
            [LAYER_OK, SELF_UID, "SELECT id, name, ST_SetSRID(ST_MakePoint(139, 35), 4326) AS geom FROM public.golden_points", null],
            [LAYER_BROKEN, SELF_UID, "SELECT 1 AS id, ST_SetSRID(ST_MakePoint(139, 35), 4326) AS geom FROM public.golden_missing", null],
            [LAYER_NOROLE, NOROLE_UID, "SELECT 1 AS id, ST_SetSRID(ST_MakePoint(139, 35), 4326) AS geom", null],
            [LAYER_RECORDED, HASROLE_UID, "SELECT 1 AS id, ST_SetSRID(ST_MakePoint(139, 35), 4326) AS geom", "someone"],
        ]) {
            await admin.query(`INSERT INTO ${SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column, pg_role, properties)
                VALUES ($1, $2, $5, 'query', $3, '{"geom_column":"geom"}', $4, '{"overview":"off"}')`, [uid, owner, query, role, uid])
        }
        // Table layer: points at tables_info scanned in simple mode (read_roles is the admin user)
        await admin.query("BEGIN")
        await ScanTables(admin, null, SELF_UID, { excludeSchemas: [TILE, CACHE], systemSchema: SCHEMA, systemPrefix: "" })
        await admin.query("COMMIT")
        await admin.query(`INSERT INTO ${SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, table_uid, geom_column, properties)
            SELECT $1, $2, $3, 'table', uid, '{"geom_column":"geom"}', '{"overview":"off"}'
              FROM ${SCHEMA}.tables_info_live WHERE table_schema = 'public' AND table_name = 'golden_points'`, [LAYER_TABLE, SELF_UID, LAYER_TABLE])
        for (const [uid, owner, role] of [[SCHEDULE_SELF, SELF_UID, null], [SCHEDULE_NOROLE, NOROLE_UID, null], [SCHEDULE_RECORDED, HASROLE_UID, "someone"]]) {
            await admin.query(`INSERT INTO ${SCHEMA}.import_schedules (uid, created_user_uid, source, target, pg_role, pattern, timezone, enabled, target_schema, target_table)
                VALUES ($1, $2, '{}', '{"schema":"public","table":"golden_points"}', $3, '0 0 * * *', 'Asia/Tokyo', true, 'public', 'golden_points')`, [uid, owner, role])
        }
    } finally {
        await admin.end()
    }
    tile.user = ADMIN
    tile.sqlMode = "simple"
    tile.putFail = false
    tile.connectionsLeft = null
    tile.puts = []
    tile.reverts = []
    tile.encrypts = 0
    tile.patches = []
}

const { SwitchStrict, CheckStrictSwitch } = await import("@src/manager/setup/strict_switch")
const { ScanTables } = await import("@src/manager/table_scan")

/** Runs the switch and returns how the stage codes progressed and the result. */
const runSwitch = async (body: unknown, options: Record<string, unknown> = {}) => {
    const steps: Record<string, string>[] = []
    const outcome = await SwitchStrict(body, SELF_UID, s => steps.push({ ...s }), { appUser: APP_USER, waitMs: 1000, cancelWaitMs: 1000, ...options })
    // Runs of the same stage are merged (only the last shape would suffice in some cases, but the order is examined)
    return { outcome, steps }
}

/** State of the DB now (owners, roles, db.yaml, records). */
const roleNames = async () => (await cluster.query<{ name: string }>(
    `SELECT rolname AS name FROM pg_roles WHERE rolname LIKE 'golden\\_ssr\\_%' ORDER BY 1`)).rows.map(r => r.name)
const dbState = async () => {
    const c = new pg.Client({ connectionString: urlFor(DB) })
    await c.connect()
    try {
        const owners = (await c.query(`
            SELECT n.nspname || '.' || c.relname AS name, pg_get_userbyid(c.relowner) AS owner
              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE (n.nspname IN ('${TILE}', '${CACHE}') OR (n.nspname = 'public' AND c.relname LIKE 'golden%')) AND c.relkind IN ('r', 'm', 'S')
             ORDER BY 1`)).rows
        const system = (await c.query(`
            SELECT pg_get_userbyid(c.relowner) AS owner, count(*)::int AS n
              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${SCHEMA}' GROUP BY 1 ORDER BY 1`)).rows
        const schemas = (await c.query(`
            SELECT nspname AS name, pg_get_userbyid(nspowner) AS owner FROM pg_namespace
             WHERE nspname IN ('public', '${SCHEMA}', '${TILE}', '${CACHE}') ORDER BY 1`)).rows
        const changes = (await c.query(`
            SELECT kind, section, keys, db_case, db_stage, db_before, db_after FROM ${SCHEMA}.config_changes WHERE kind = 'strict_switch' ORDER BY id`)).rows
        const users = (await c.query(`
            SELECT uid, pg_role, pg_roles FROM ${SCHEMA}.users_live ORDER BY uid`)).rows
        const layers = (await c.query(`
            SELECT uid, pg_role, (SELECT count(*)::int FROM ${SCHEMA}.map_layers v WHERE v.uid = l.uid) AS versions, search_path
              FROM ${SCHEMA}.map_layers_live l ORDER BY uid`)).rows
        const schedules = (await c.query(`
            SELECT uid, pg_role, updated_user_uid, (SELECT count(*)::int FROM ${SCHEMA}.import_schedules v WHERE v.uid = s.uid) AS versions
              FROM ${SCHEMA}.import_schedules_live s ORDER BY uid`)).rows
        return { owners, system, schemas, changes, users, layers, schedules }
    } finally {
        await c.end()
    }
}
const yamlState = () => {
    const db = (PeekConfig("db") || {}) as Record<string, any>
    const raw = readFileSync(path.join(process.env.CONFIG_DIR!, "db.yaml"), "utf8")
    return {
        user: db.user,
        sql_mode: db.sql_mode ?? null,
        system_role: db.system_role ?? null,
        encrypt_secrets: db.encrypt_secrets ?? null,
        roles: db.roles ? Object.fromEntries(Object.entries(db.roles as Record<string, any>).map(([k, v]) => [k, { user: v.user, password: typeof v.password }])) : null,
        // The file has no plain-text password (it was written as ciphertext)
        plain_password_in_file: raw.includes(String(db.password)) || Object.values((db.roles ?? {}) as Record<string, any>).some(v => raw.includes(String(v.password))),
    }
}

const roles = [{ pg_role: VIEWER, access: "read" }, { pg_role: EDITOR, access: "write" }]
const self = { pg_roles: [EDITOR, VIEWER], default_pg_role: EDITOR }
const builtinBody = (over: Record<string, unknown> = {}) => ({ create_roles: roles, self, others_pg_role: VIEWER, ...over })

/** The created password (not shown in logs or golden; if it appears it is replaced by a marker so it can be found). */
const generated: string[] = []
const maskGenerated = (value: unknown): unknown => {
    let text = JSON.stringify(value ?? null)
    for (const pw of generated) { text = text.replaceAll(pw, "<generated>") }
    return JSON.parse(text)
}

const out: Record<string, unknown> = {}
try {
    // ---------------------------------------------------------------- 01 cannot wait for the lock (nothing changes)
    process.env.BUILTIN_DB_INTERNAL_URL = urlFor(DB, ADMIN, ADMIN_PASSWORD)
    await prepareDb()
    {
        const holder = new pg.Client({ connectionString: urlFor(DB) })
        await holder.connect()
        await holder.query("BEGIN")
        await holder.query("LOCK TABLE public.golden_points IN ACCESS SHARE MODE")
        const run = await runSwitch(builtinBody(), { lockTimeout: "1s" })
        await holder.query("ROLLBACK")
        await holder.end()
        out["01 cannot wait for the lock -> STRICT_SWITCH_LOCK_TIMEOUT (nothing changes)"] = {
            ...run,
            roles: await roleNames(),
            yaml: yamlState(),
            tile: { puts: tile.puts.length, encrypts: tile.encrypts },
            db: await dbState(),
        }
    }

    // ---------------------------------------------------------------- 02 the tile-server does not accept it (the DB stays changed)
    await prepareDb()
    tile.putFail = true
    {
        const run = await runSwitch(builtinBody())
        out["02 tile-server does not accept the replacement -> db_changed (the config stays simple)"] = {
            ...run,
            roles: await roleNames(),
            yaml: yamlState(),
            tile: { puts: tile.puts, reverts: tile.reverts },
            sql_mode: GetSqlMode(),
            db: await dbState(),
        }
    }

    // ---------------------------------------------------------------- 02b the tile-server is unreachable just before running the SQL (nothing changes)
    await prepareDb()
    tile.connectionsLeft = 1
    {
        const run = await runSwitch(builtinBody())
        out["02b tile-server is unreachable just before running the SQL -> STRICT_SWITCH_TILE_SERVER_UNREACHABLE (the DB does not change)"] = {
            ...run,
            roles: await roleNames(),
            yaml: yamlState(),
            tile: { puts: tile.puts.length, reverts: tile.reverts.length },
            db: await dbState(),
        }
    }
    tile.connectionsLeft = null

    // ---------------------------------------------------------------- 03 bundled and not split (passes)
    await prepareDb()
    {
        const run = await runSwitch(builtinBody())
        const done = run.outcome.done
        const db = (PeekConfig("db") || {}) as Record<string, any>
        for (const r of done?.created_roles ?? []) { generated.push(r.password) }
        if (done?.admin_password) { generated.push(done.admin_password) }
        if (db.password) { generated.push(String(db.password)) }
        const appConnect = await canConnect(APP_USER, db.password)
        const loginConnect = Object.fromEntries(await Promise.all((done?.created_roles ?? []).map(async r => [r.user, await canConnect(r.user, r.password)])))
        // As the app user (after splitting) the kazamap schema can be read; data is read after SET ROLE
        const app = new pg.Client({ connectionString: urlFor(DB, APP_USER, db.password) })
        await app.connect()
        const behaviour: unknown[] = []
        for (const sql of [
            `SELECT count(*)::int AS n FROM ${SCHEMA}.users_live`,
            `SELECT count(*)::int AS n FROM public.golden_points`,
            `SET ROLE ${EDITOR}`,
            `INSERT INTO public.golden_points (name) VALUES ('x') RETURNING id`,
            `REFRESH MATERIALIZED VIEW public.golden_points_mv`,
            `SET ROLE ${VIEWER}`,
            `SELECT count(*)::int AS n FROM public.golden_points`,
            `INSERT INTO public.golden_points (name) VALUES ('y')`,
            "RESET ROLE",
        ]) {
            try {
                behaviour.push({ sql, ok: true, rows: (await app.query(sql)).rows })
            } catch (e) {
                behaviour.push({ sql, ok: false, error: (e as Error).message })
            }
        }
        await app.end()
        out["03 bundled, not split (passes)"] = maskGenerated({
            outcome: { ...run.outcome, done: done && {
                ...done,
                created_roles: done.created_roles?.map(r => ({ ...r, password: r.password.length >= 16 ? "<generated>" : r.password })),
                admin_password: done.admin_password && done.admin_password.length >= 16 ? "<generated>" : done.admin_password,
            } },
            steps: run.steps,
            roles: await roleNames(),
            yaml: yamlState(),
            sql_mode: GetSqlMode(),
            tile: { puts: tile.puts, reverts: tile.reverts, encrypts: tile.encrypts, user: tile.user, patches: tile.patches },
            connects: {
                app: appConnect,
                logins: loginConnect,
                "admin user's old password": await canConnect(ADMIN, ADMIN_PASSWORD),
                "admin user's new password": done?.admin_password ? await canConnect(ADMIN, done.admin_password) : null,
            },
            behaviour,
            db: await dbState(),
            "check again -> STRICT_SWITCH_ALREADY_STRICT": (await CheckStrictSwitch(builtinBody(), SELF_UID, { appUser: APP_USER })).status,
        })
    }
    // Wait for the re-run startup check (does not wait) to settle, then recreate
    await new Promise(resolve => setTimeout(resolve, 1000))

    // ---------------------------------------------------------------- 04 existing DB (no roles are created)
    await prepareDb()
    delete process.env.BUILTIN_DB_INTERNAL_URL
    await writeDb()
    {
        const body = { roles: { [EXT]: { user: EXT_LOGIN, password: EXT_PASSWORD } }, self: { pg_roles: [EXT], default_pg_role: EXT } }
        const run = await runSwitch(body)
        out["04 existing DB (passes)"] = {
            ...run,
            roles: await roleNames(),
            yaml: yamlState(),
            sql_mode: GetSqlMode(),
            tile: { puts: tile.puts, reverts: tile.reverts },
            db: await dbState(),
        }
    }
    await new Promise(resolve => setTimeout(resolve, 1000))

    // ---------------------------------------------------------------- the created password does not appear
    const outputs = logs.join("\n")
    out["05 no password appears in the logs"] = {
        generated: generated.length,
        "created passwords": !generated.some(pw => outputs.includes(pw)),
        "admin user and existing roles": !outputs.includes(ADMIN_PASSWORD) && !outputs.includes(EXT_PASSWORD),
    }
} finally {
    await Close().catch(() => undefined)
    await cleanup().catch(e => print("cleanup error", (e as Error).message))
    await cluster.end().catch(() => undefined)
    stub.close()
}

console.info = (...args: unknown[]) => print(...args)
console.error = (...args: unknown[]) => print(...args)
compareGolden(GOLDEN_PATH, out)
process.exit(0)
