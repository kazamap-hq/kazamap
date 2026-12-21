// Golden test for changing the DB connection. Runs against a real DB (the cluster of GOLDEN_SUPERUSER_URL).
//
// What is prepared (names start with golden_sw_; removed before and after)
// - The app user golden_sw_app, and kazamap created in a schema owned by it, golden_sw_kz (in the golden DB) (no split; db.yaml is golden_sw_app)
// - kazamap is also created with the same schema in golden_sw_copy (another database) (a different kazamap = a different start time). Midway the start times are made equal,
//   and the newest version's row is deleted to make "the same kazamap restored from an old snapshot"
// - golden_sw_empty and golden_sw_empty2 (other databases with no kazamap schema = a move (new)). Owner roles golden_sw_owner and golden_sw_owner2
// - In users of golden_sw_kz, the admin to switch (password; checked by signing in)
// - tile-server is a fake (records GET /connection, PUT /setup, POST /setup/revert)
// - Redis (GOLDEN_REDIS_URL; keys get the golden_sw: prefix and are removed at the end; sessions disappear on a move; sign-in)
//
// What is checked
// - db_check: wrong shape, unchanged, unreachable, a move (no schema, or another kazamap) is rejected, the same DB with a changed password is same,
//   if the previous DB is unreachable it passes only when the user is an admin with the same uid,
//   a masked password goes back to the current value when the destination is the same (changing it gives SECRET_REENTER_REQUIRED), versions that are too new or that crashed midway are rejected, and with a split setup an old DB needs su
// - db_switch: if running connections cannot be waited out and there is no consent, it is rejected (db.yaml does not change) and other requests get 503 db_switching while waiting.
//   With consent, it stops them with pg_cancel_backend and switches (same). An old DB is migrated and then switched, and tile-server is swapped too (outdated).
//   If the tile-server check fails, the api does not change either. It does not switch to a DB that is too new
// - Move (new): new needs su, the owner role's shape is checked as in setup, the owner role cannot be chosen for the same kazamap, and non-admins are rejected.
//   If it fails midway (tile-server), the previous DB stays, what was created in the new DB (schema, copied admin) remains, and retrying gives other.
//   If the owner role is used in another database, check rejects it and the new DB stays empty. Moving to a blank DB creates the schema, the owner role,
//   the copied admin (can sign in with the same password) and local-admin, deletes sessions, and also sends initialize to tile-server.
//   other is rejected unless the user is an admin at the destination, and switches if so (system_role follows the destination). If the destination's owner
//   cannot be used as an owner role (it can sign in), or system_role differs from the schema owner, check rejects it
// - After switching: db.yaml (.bak is the previous one), the pool uses the new connection, and the record (config_changes; only the before and after destinations and the case)
// - Of the response, SSE, logs, records and bodies sent to tile-server, neither the old nor the new password appears except the password in tile-server's PUT
// That non-admins and admin API keys are rejected is checked in section 10 of api_keys.ts (it goes through the router)
//
//   cd api && npx tsx test/golden/db_switch.ts

import http from "node:http"
import type { AddressInfo } from "node:net"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, RunService, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "db_switch.golden.json")

const P = "golden_sw_"
const APP = `${P}app`
const SCHEMA = `${P}kz`
const COPY_DB = `${P}copy`
const EMPTY_DB = `${P}empty`
const EMPTY2_DB = `${P}empty2`
const OWNER = `${P}owner`
const OWNER2 = `${P}owner2`
/** A role that can sign in (made the owner of the destination schema for other, to check it cannot be used as an owner role) */
const LOGIN_ROLE = `${P}login`
/** An app user that does not exist yet (check only) */
const APP2 = `${P}app2`
const APP2_PASSWORD = "golden-sw-app2-pass-5"
const ADMIN_UID = "GOLD-DBSW-ADMN-0001"
/** The uid of the same person's row in golden_sw_copy (other) */
const COPY_ADMIN_UID = "GOLD-DBSW-ADMN-0002"
const ADMIN_EMAIL = "golden-sw-admin@example.jp"
const ADMIN_PASSWORD = "golden-sw-admin-pass-4"
const TILE_KEY = "golden-tile-key-sw"
// Strings that must not appear anywhere in responses, logs or records
const PASSWORDS = { old: "golden-sw-pass-old-1", new: "golden-sw-pass-new-2", wrong: "golden-sw-pass-wrong-3" }

const su = new URL(SUPERUSER_URL)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }
/** The admin user for a move (new) (the golden DB's superuser) */
const SU_DB = { su_user: decodeURIComponent(su.username), su_password: decodeURIComponent(su.password) }
const suUrlFor = (database: string) => { const u = new URL(SUPERUSER_URL); u.pathname = `/${database}`; return u.toString() }

// ------------------------------------------------------------------ Fake tile-server

type StubMode = "ok" | "fail"
const tile = {
    mode: "ok" as StubMode,
    target: { host: conn.host, port: conn.port, database: conn.database, user: APP },
    requests: [] as unknown[],
}
const stub = http.createServer((req, res) => {
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
        const authorized = req.headers.authorization === `Bearer ${TILE_KEY}`
        const data = body ? JSON.parse(body) : undefined
        // The record does not keep the password (only whether a new password was sent; for su, only whether it was sent)
        const db = data?.db ? {
            ...data.db,
            password: data.db.password === PASSWORDS.new ? "<new>" : data.db.password ? "<other>" : null,
            ...(data.db.su_password ? { su_password: "<su>" } : {}),
        } : undefined
        tile.requests.push({
            method: req.method, url: req.url, authorized, ...(db ? { db } : {}), ...(data?.revision ? { revision: data.revision } : {}),
            ...(data?.initialize ? { initialize: data.initialize } : {}),
        })
        res.setHeader("Content-Type", "application/json")
        if (!authorized) { res.statusCode = 401; return res.end("{}") }
        if (req.method === "GET" && req.url === "/connection") {
            // Like the real tile-server, return the ResponseJson shape ({ result, rows: [contents] })
            return res.end(JSON.stringify({ result: true, rows: [{ sql_mode: "simple", user: tile.target.user, target: tile.target }] }))
        }
        if (req.method === "PUT" && req.url === "/setup") {
            if (tile.mode === "fail") { res.statusCode = 422; return res.end(JSON.stringify({ result: false, position: "SETUP", reason: "connection_error" })) }
            tile.target = { host: data.db.host, port: data.db.port, database: data.db.database, user: data.db.user }
            return res.end(JSON.stringify({ result: true, rows: [{ revision: "golden-rev" }] }))
        }
        if (req.method === "POST" && req.url === "/setup/revert") { return res.end("{}") }
        res.statusCode = 404
        res.end("{}")
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = TILE_KEY

// ------------------------------------------------------------------ Capture logs (check that no password appeared; not shown in the table)

const logs: string[] = []
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    console[level] = (...args: unknown[]) => { logs.push(args.map(a => a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === "string" ? a : JSON.stringify(a)).join(" ")) }
}
const print = (...args: unknown[]) => process.stdout.write(args.join(" ") + "\n")

// ------------------------------------------------------------------ Prepare the DB

const superClient = async (database = conn.database) => {
    const c = new pg.Client({ connectionString: suUrlFor(database) })
    await c.connect()
    return c
}

const admin = await superClient()
const cleanup = async () => {
    for (const db of [COPY_DB, EMPTY_DB, EMPTY2_DB]) {
        await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`)
    }
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
    // What the owner role owns exists only in the destination database (dropped above)
    for (const role of [OWNER, OWNER2, LOGIN_ROLE, APP, APP2]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${role}`)
            await admin.query(`DROP ROLE ${role}`)
        }
    }
}
await cleanup()
await admin.query(`CREATE ROLE ${APP} LOGIN PASSWORD '${PASSWORDS.old}'`)
await admin.query(`CREATE SCHEMA ${SCHEMA} AUTHORIZATION ${APP}`)

// Migrate and the db helper read db.yaml in CONFIG_DIR (no split; app user = schema owner)
// Idle connections in the pool live for 10 minutes (a connection made with the previous password keeps being used after the password is changed)
setupConfig({ cors: false, tile_server_endpoint: "/tiles", role_check_cache_sec: 0 }, { user: APP, password: PASSWORDS.old, system_schema: SCHEMA, pool_options: { idle_timeout_sec: 600 } })
const configDir = process.env.CONFIG_DIR!
// Sessions and sign-in (sessions disappear on a move; the copied admin can sign in)
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password" }))
process.env.REDIS_PREFIX = "golden_sw:"
const readDbYaml = (file = "db.yaml") => yaml.load(readFileSync(path.join(configDir, file), "utf-8")) as Record<string, any>

const { Migrate, CheckDbVersionAt } = await import("../../src/migrate")
const { WithOwnerRole } = await import("kazamap-shared/helpers/owner_role")
const { default: SetupService } = await import("@src/service/setup")
const { SwitchDb, CheckDbSwitch } = await import("@src/manager/setup/db_switch")
const { default: DbSwitchGateway } = await import("@src/gateway/db_switch")
const { Client: PoolClient, First, Close, Reload: ReloadDb } = await import("kazamap-shared/helpers/db")
const { Put: PutConfig } = await import("kazamap-shared/helpers/config")
const Redis = await import("kazamap-shared/helpers/redis")
const { createSession, getSession } = await import("@src/manager/session")
const { hashPassword } = await import("@src/manager/password")
const { default: AuthService } = await import("@src/service/auth")

/** Creates kazamap in golden_sw_kz (SET ROLE to the app user and migrate; the owner becomes the app user) */
const createKazamap = async (client: pg.Client) => {
    await WithOwnerRole(client, APP, () => Migrate({ client }))
}
await createKazamap(admin)
const latest = (await CheckDbVersionAt(admin, SCHEMA, "")).db!
// The admin to switch (password)
const ADMIN_HASH = await hashPassword(ADMIN_PASSWORD)
await admin.query(
    `INSERT INTO ${SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role) VALUES ($1, 'password', $2, $2, $3, 'Golden Admin', 'admin')`,
    [ADMIN_UID, ADMIN_EMAIL, ADMIN_HASH],
)
/** The version one before the newest (the version when golden_sw_copy was made old; not replaced until decided) */
let previous = "-"

// Another database (another kazamap) and a database without kazamap
await admin.query(`CREATE DATABASE ${COPY_DB}`)
await admin.query(`CREATE DATABASE ${EMPTY_DB}`)
await admin.query(`CREATE DATABASE ${EMPTY2_DB}`)
const copy = await superClient(COPY_DB)
await copy.query(`CREATE EXTENSION IF NOT EXISTS postgis; CREATE SCHEMA ${SCHEMA} AUTHORIZATION ${APP}`)
await createKazamap(copy)

const service = SetupService()
const adminEvent = { userInfo: { user: { isApi: false, role: "admin", uid: ADMIN_UID } } }

// ------------------------------------------------------------------ How to call, and the shape kept in the golden

/** Replaces connection values with names (so it stays the same when the golden's destination or version numbers change) */
const normalize = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)
    .replaceAll(`"${conn.host}"`, '"<host>"')
    .replaceAll(`"port":${conn.port}`, '"port":"<port>"')
    .replaceAll(`"${conn.database}"`, '"<golden_db>"')
    .replaceAll(`"${latest}"`, '"<latest>"')
    .replaceAll(`"${previous}"`, '"<previous>"'))

const dbBody = (over: Record<string, unknown> = {}) => ({ db: { host: conn.host, port: conn.port, database: conn.database, user: APP, password: PASSWORDS.new, ...over } })

const check = async (body: unknown) => normalize((await RunService(service.post_db_check, { data: body }, adminEvent)).body.rows[0])

/** Streams SSE and returns the state changes per stage (consecutive identical ones count once) and the last event */
const parseSse = (text: string) => {
    const events = text.split("\n\n").filter(Boolean)
    const steps: unknown[] = []
    let last: unknown = null
    for (const e of events) {
        if (e.startsWith("data: ")) {
            const s = JSON.parse(e.slice(6))
            if (JSON.stringify(steps.at(-1)) !== JSON.stringify(s)) { steps.push(s) }
        } else {
            const [head, data] = e.split("\n")
            last = { event: head.replace(/^event: /, ""), ...JSON.parse(data.replace(/^data: /, "")) }
        }
    }
    return { steps, last }
}
const sseTexts: string[] = []
const switchViaService = async (body: unknown) => {
    const r = await RunService(service.post_db_switch, { data: body }, adminEvent)
    sseTexts.push(r.text!)
    return normalize(parseSse(r.text!))
}

/** The database and user the current connection (pool) is connected to */
const poolTarget = async () => normalize(await First("SELECT current_database() AS database, current_user AS user"))

const changes = async (client: pg.Client) => normalize((await client.query(
    `SELECT kind, section, keys, created_user_uid, db_case, db_stage, db_before, db_after
     FROM ${SCHEMA}.config_changes WHERE created_user_uid = ANY($1) ORDER BY id`, [[ADMIN_UID, COPY_ADMIN_UID]])).rows)

/** The kazamap user at the destination (whether the uid equals the switching admin's) */
const usersOf = async (client: pg.Client) => (await client.query(
    `SELECT provider, subject, role, uid = $1 AS same_uid, password_hash = $2 AS same_hash
     FROM ${SCHEMA}.users_live ORDER BY provider, subject`, [ADMIN_UID, ADMIN_HASH])).rows

/** Signs in as the copied admin (password; whether a session cookie is issued) */
const signin = async () => {
    const r = await RunService(AuthService().post_signin, { data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } }, {}) as any
    return { result: r.body?.result ?? null, reason: r.body?.reason ?? null, uid_same: r.body?.rows?.[0]?.uid === ADMIN_UID || r.body?.uid === ADMIN_UID }
}

/** Passes through a fake gateway (whether next was called, and the 503 body) */
const throughGateway = () => new Promise<unknown>(resolve => {
    const res: any = {
        headers: {} as Record<string, string>,
        setHeader(k: string, v: string) { this.headers[k] = v },
        status(code: number) { return { json: (body: unknown) => resolve({ status: code, body, retry_after: res.headers["Retry-After"] }) } },
    }
    DbSwitchGateway({} as any, res, () => resolve("next"))
})

const run = async () => {
    const out: Record<string, unknown> = {}

    out["01 db_check: shape, unchanged, cannot connect"] = {
        "no host": await check({ db: { database: conn.database, user: APP } }),
        "no db": await check({}),
        "ssl is a string": await check(dbBody({ ssl: "yes" })),
        "same as now": await check(dbBody({ password: PASSWORDS.old })),
        "wrong password": await check(dbBody({ password: PASSWORDS.wrong })),
    }

    out["02 db_check: what is missing for a switch"] = {
        "no kazamap schema (no su)": await check(dbBody({ database: EMPTY_DB, password: PASSWORDS.old })),
        "a different kazamap (the user is not an admin there)": await check(dbBody({ database: COPY_DB, password: PASSWORDS.old })),
    }

    // Password rotation. Before changing it, make two connections in the pool with the previous password (one keeps running a long statement = a running one,
    // one is idle = reads the previous DB's marker). After the change, a new connection cannot be made with the previous password (same as a real rotation)
    const held = await PoolClient()
    const spare = await PoolClient()
    spare.release()
    await admin.query(`ALTER ROLE ${APP} PASSWORD '${PASSWORDS.new}'`)
    const sleeping = held.query("SELECT pg_sleep(30)").then(() => "finished", (e: any) => e?.code ?? String(e))
    // Return immediately once stopped (the switch is waiting for the connections to return)
    void sleeping.then(() => held.release())

    out["03 db_check: the same DB with a changed password (same)"] = await check(dbBody())
    out["04 db_check: placeholder password"] = {
        "same destination restores the current value (previous password in db.yaml) = unchanged": await check(dbBody({ password: { $secret: "password" } })),
        "a changed destination requires entering it again": await check(dbBody({ host: "127.0.0.2", password: { $secret: "password" } })),
    }

    // ---------------------------------------------------------------- Waiting for running ones
    const statuses: unknown[] = []
    const busy = SwitchDb(dbBody(), ADMIN_UID, s => { statuses.push(s) }, { waitMs: 1500, cancelWaitMs: 5000 })
    // Other requests are rejected while waiting
    await new Promise(resolve => setTimeout(resolve, 700))
    const gatewayWhileWaiting = await throughGateway()
    const refused = await busy
    out["05 db_switch: cannot wait, no consent"] = {
        outcome: normalize(refused),
        "gateway while waiting": gatewayWhileWaiting,
        "gateway after it ends": await throughGateway(),
        "password in db.yaml is unchanged": readDbYaml().password === PASSWORDS.old,
    }

    // With consent: stop them and switch (the same DB; only the password changes). The manager is called directly to shorten the wait
    const consented = await SwitchDb({ ...dbBody(), cancel_running: true }, ADMIN_UID, s => { statuses.push(s) }, { waitMs: 1000, cancelWaitMs: 5000 })
    out["06 db_switch: with consent, stops and switches (same)"] = {
        outcome: normalize(consented),
        "the statement that was stopped": await sleeping,
        "password in db.yaml is new": readDbYaml().password === PASSWORDS.new,
        ".bak has the previous password": readDbYaml("db.yaml.bak").password === PASSWORDS.old,
        "pool": await poolTarget(),
        "nothing is sent to tile-server (no change)": tile.requests.filter((r: any) => r.method !== "GET"),
    }
    tile.requests = []
    sseTexts.push(JSON.stringify(statuses))

    // When the previous DB is unreachable (rebuild the pool with a wrong in-memory password in db.yaml): the marker cannot be checked, but if the user who switched is an admin with the same uid,
    // it can switch. If not, it is rejected (for another kazamap the protection in other is skipped)
    const good = readDbYaml()
    PutConfig("db", { ...good, password: PASSWORDS.wrong })
    await ReloadDb()
    out["07 db_check: the previous DB is unreachable (the marker cannot be verified)"] = {
        "the user is an admin with the same uid": await check(dbBody({ host: "127.0.0.1" })),
        "the user does not exist": normalize(await CheckDbSwitch(dbBody({ host: "127.0.0.1" }), "GOLD-DBSW-NONE-0001")),
    }
    PutConfig("db", good)
    await ReloadDb()

    // Even in strict mode, tile-server's DB user may differ from the api's (the old "same DB user required" check was removed.
    // It used to stop with DB_SWITCH_TILE_USER_MISMATCH)
    {
        const tileUser = tile.target.user
        tile.target.user = "golden_sw_tile_user"
        PutConfig("db", { ...good, sql_mode: "strict" })
        await ReloadDb()
        out["07b db_check: passes in strict mode even when the tile-server's DB user differs"] = await check(dbBody({ host: "127.0.0.1" }))
        tile.target.user = tileUser
        PutConfig("db", good)
        await ReloadDb()
    }

    // ---------------------------------------------------------------- The same kazamap restored from an old snapshot (outdated)
    // Make golden_sw_copy's start time equal and delete the newest version's row (that version's SQL can be run again)
    // Copy times as strings (making them JS Dates would drop the microseconds)
    const started = (await admin.query(`SELECT started_at::text AS t FROM ${SCHEMA}.db_versions WHERE major = 0 AND minor = 0 AND patch = 0`)).rows[0].t
    await copy.query(`UPDATE ${SCHEMA}.db_versions SET started_at = $1::timestamptz WHERE major = 0 AND minor = 0 AND patch = 0`, [started])
    const copyVersions = `${SCHEMA}.db_versions`
    await copy.query(`DELETE FROM ${copyVersions} WHERE format('%s.%s.%s', major, minor, patch) = $1`, [latest])
    previous = (await CheckDbVersionAt(copy, SCHEMA, "")).db!

    out["08 db_check: the same kazamap with an old version (outdated)"] = await check({ ...dbBody({ database: COPY_DB }), tile_server: { enabled: true } })

    // Too new, or crashed midway
    await copy.query(`INSERT INTO ${copyVersions} (major, minor, patch, started_at, finished_at) VALUES (99, 0, 0, now(), now())`)
    const tooNew = await check(dbBody({ database: COPY_DB }))
    const tooNewSwitch = await switchViaService(dbBody({ database: COPY_DB }))
    await copy.query(`DELETE FROM ${copyVersions} WHERE major = 99`)
    await copy.query(`INSERT INTO ${copyVersions} (major, minor, patch, started_at) VALUES (0, 0, 1, now())`)
    const incomplete = await check(dbBody({ database: COPY_DB }))
    await copy.query(`DELETE FROM ${copyVersions} WHERE major = 0 AND minor = 0 AND patch = 1 AND finished_at IS NULL`)
    out["09 a DB that is too new or failed midway is rejected"] = {
        "too new (check)": tooNew,
        "too new (switch)": tooNewSwitch,
        "failed midway": incomplete,
        "db.yaml is unchanged": readDbYaml().database === conn.database,
    }

    // An old DB with a split setup: su is needed (pretend db.yaml has system_role; check only)
    const plain = readDbYaml()
    PutConfig("db", { ...plain, system_role: `${P}owner` })
    out["10 db_check: with a split configuration an old DB needs the admin user"] = {
        "no su": await check(dbBody({ database: COPY_DB })),
        "su is the app user": await check(dbBody({ database: COPY_DB, su_user: APP, su_password: PASSWORDS.new })),
    }
    PutConfig("db", plain)

    // If the tile-server check fails, the api does not change either
    tile.mode = "fail"
    const tileFailed = await switchViaService({ ...dbBody({ database: COPY_DB }), tile_server: { enabled: true } })
    tile.mode = "ok"
    out["11 db_switch: fails at the tile-server verification"] = {
        sse: tileFailed,
        "db.yaml is unchanged": readDbYaml().database === conn.database,
        "version of the new DB (migrate runs before the tile-server)": normalize((await CheckDbVersionAt(copy, SCHEMA, "")).status),
        "requests to tile-server": normalize(tile.requests.filter((r: any) => r.method !== "GET")),
    }
    tile.requests = []
    // Migrate ran, so make it old again
    await copy.query(`DELETE FROM ${copyVersions} WHERE format('%s.%s.%s', major, minor, patch) = $1`, [latest])

    const toCopy = await switchViaService({ ...dbBody({ database: COPY_DB }), tile_server: { enabled: true } })
    out["12 db_switch: to the same kazamap with an old version (migrate and tile-server too)"] = {
        sse: toCopy,
        "db.yaml": normalize({ database: readDbYaml().database, user: readDbYaml().user, system_schema: readDbYaml().system_schema }),
        "pool": await poolTarget(),
        "version of the new DB": (await CheckDbVersionAt(copy, SCHEMA, "")).status,
        "requests to tile-server": normalize(tile.requests.filter((r: any) => r.method !== "GET")),
        "tile-server's connection target": normalize(tile.target),
    }
    tile.requests = []

    // Restore (the same kazamap, and the latest version)
    const back = await switchViaService({ ...dbBody(), tile_server: { enabled: true } })
    out["13 db_switch: back to the original DB"] = { sse: back, "pool": await poolTarget() }

    tile.requests = []

    // ---------------------------------------------------------------- A move
    const newBody = (database: string, systemRole: string) => dbBody({ database, ...SU_DB, system_role: systemRole })
    out["14 db_check: a blank DB (new)"] = {
        "with su": await check(newBody(EMPTY_DB, OWNER)),
        "the owner role is the admin user itself": await check(newBody(EMPTY_DB, SU_DB.su_user)),
        // The app user cannot connect, so look with the admin user. If blank, it is new (InitialDB creates it; not created here because this is only a check)
        "the app user does not exist yet (can be created)": await check(dbBody({ database: EMPTY_DB, user: APP2, password: APP2_PASSWORD, ...SU_DB, system_role: OWNER })),
        "the app user does not exist yet and no su": await check(dbBody({ database: EMPTY_DB, user: APP2, password: APP2_PASSWORD })),
        "no role was created": (await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [APP2])).rowCount === 0,
        "the owner role cannot be chosen in the same kazamap": await check(dbBody({ host: "127.0.0.1", system_role: OWNER })),
        "a non-admin": normalize(await CheckDbSwitch(newBody(EMPTY_DB, OWNER), "GOLD-DBSW-NONE-0001")),
    }

    // Fails midway (the tile-server check): the previous DB stays. What was created in the new DB (schema, copied admin) is not removed
    tile.mode = "fail"
    const failedNew = await switchViaService(newBody(EMPTY2_DB, OWNER2))
    tile.mode = "ok"
    const empty2 = await superClient(EMPTY2_DB)
    out["15 db_switch: fails midway in new"] = {
        sse: failedNew,
        "db.yaml is unchanged": readDbYaml().database === conn.database,
        "pool": await poolTarget(),
        "version of the new DB": (await CheckDbVersionAt(empty2, SCHEMA, "")).status,
        "users of the new DB (the copied admin remains)": await usersOf(empty2),
        "retrying gives other (the user exists)": await check(newBody(EMPTY2_DB, OWNER2)),
        "requests to tile-server": normalize(tile.requests.filter((r: any) => r.method !== "GET")),
    }
    await empty2.end()
    tile.requests = []

    // The owner role owns things in another database (golden_sw_empty2): check rejects it first, and the new DB stays empty
    const empty = await superClient(EMPTY_DB)
    out["16 db_switch: the owner role is used in another database"] = {
        check: await check(newBody(EMPTY_DB, OWNER2)),
        sse: await switchViaService(newBody(EMPTY_DB, OWNER2)),
        "db.yaml is unchanged": readDbYaml().database === conn.database,
        "version of the new DB": (await CheckDbVersionAt(empty, SCHEMA, "")).status,
    }

    // Move to a blank DB
    const sid = await createSession({ user: { uid: ADMIN_UID, role: "admin", isApi: false } })
    const toNew = await switchViaService(newBody(EMPTY_DB, OWNER))
    const yamlNew = readDbYaml()
    out["17 db_switch: switch to a blank DB (new)"] = {
        sse: toNew,
        "db.yaml": normalize({ database: yamlNew.database, user: yamlNew.user, system_schema: yamlNew.system_schema, system_role: yamlNew.system_role, pool_options: yamlNew.pool_options }),
        ".bak has the previous connection target": normalize(readDbYaml("db.yaml.bak").database),
        "pool": await poolTarget(),
        "version of the new DB": (await CheckDbVersionAt(empty, SCHEMA, "")).status,
        "schema owner": (await empty.query("SELECT pg_catalog.pg_get_userbyid(nspowner) AS owner FROM pg_catalog.pg_namespace WHERE nspname = $1", [SCHEMA])).rows[0]?.owner,
        "users of the new DB (the copied admin and local-admin)": await usersOf(empty),
        "the session is removed": (await getSession(sid)) === null,
        "can sign in as the copied admin": await signin(),
        "requests to tile-server": normalize(tile.requests.filter((r: any) => r.method !== "GET")),
    }
    tile.requests = []

    // Another kazamap (golden_sw_copy; its start time differs from the current golden_sw_empty)
    out["18 db_check: a different kazamap (other)"] = { "the user does not exist": await check(dbBody({ database: COPY_DB })) }
    // Owner role checks: reject if the destination schema's owner is a role that can sign in, and reject if system_role differs from the owner
    await admin.query(`CREATE ROLE ${LOGIN_ROLE} LOGIN`)
    // The app user stays the table owner. USAGE on the schema is lost when the owner changes, so grant it (versions and markers can be read)
    await copy.query(`ALTER SCHEMA ${SCHEMA} OWNER TO ${LOGIN_ROLE}; GRANT USAGE ON SCHEMA ${SCHEMA} TO ${APP}`)
    out["18 db_check: a different kazamap (other)"] = {
        ...out["18 db_check: a different kazamap (other)"] as object,
        "the schema owner is a role that can log in": await check(dbBody({ database: COPY_DB })),
    }
    await copy.query(`ALTER SCHEMA ${SCHEMA} OWNER TO ${APP}`)
    out["18 db_check: a different kazamap (other)"] = {
        ...out["18 db_check: a different kazamap (other)"] as object,
        "system_role differs from the schema owner": await check(dbBody({ database: COPY_DB, system_role: OWNER })),
    }
    await copy.query(
        `INSERT INTO ${SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role) VALUES ($1, 'password', $2, $2, $3, 'Golden Admin (copy)', 'admin')`,
        [COPY_ADMIN_UID, ADMIN_EMAIL, ADMIN_HASH],
    )
    out["18 db_check: a different kazamap (other)"] = {
        ...out["18 db_check: a different kazamap (other)"] as object,
        "the user is an admin": await check(dbBody({ database: COPY_DB })),
    }
    const sid2 = await createSession({ user: { uid: ADMIN_UID, role: "admin", isApi: false } })
    const toOther = await switchViaService(dbBody({ database: COPY_DB }))
    const yamlOther = readDbYaml()
    out["19 db_switch: switch to a different kazamap (other)"] = {
        sse: toOther,
        "db.yaml (system_role is dropped to match the destination)": normalize({ database: yamlOther.database, system_role: yamlOther.system_role ?? null }),
        "pool": await poolTarget(),
        "the session is removed": (await getSession(sid2)) === null,
        "requests to tile-server": normalize(tile.requests.filter((r: any) => r.method !== "GET")),
    }
    tile.requests = []

    // Return to the original DB (golden_sw_copy and the original DB have equal start times = the same kazamap)
    out["20 db_switch: back to the original DB"] = { sse: await switchViaService({ ...dbBody(), tile_server: { enabled: true } }), "pool": await poolTarget() }
    tile.requests = []

    out["21 change records (config_changes)"] = {
        "original DB": await changes(admin),
        "golden_sw_copy": await changes(copy),
        "golden_sw_empty": await changes(empty),
    }
    await empty.end()

    out["22 old and new passwords, admin user password and hashes are not exposed"] = (() => {
        const texts = {
            sse: sseTexts.join("\n"),
            logs: logs.join("\n"),
            golden: JSON.stringify(out),
            tile_requests_logged: JSON.stringify(tile.requests),
        }
        const secrets = { ...PASSWORDS, admin: ADMIN_PASSWORD, admin_hash: ADMIN_HASH, su: SU_DB.su_password, app2: APP2_PASSWORD }
        return Object.fromEntries(Object.entries(texts).map(([k, t]) => [k, Object.entries(secrets).filter(([, p]) => t.includes(p)).map(([n]) => n)]))
    })()
    return out
}

let result: unknown
try {
    result = await run()
} finally {
    await Close().catch(() => undefined)
    await copy.end().catch(() => undefined)
    await Redis.Clear().catch(() => undefined)
    await Redis.Close().catch(() => undefined)
    try { await cleanup() } catch (e) { print("[GOLDEN] cleanup", e) }
    await admin.end()
    stub.close()
}
compareGolden(GOLDEN_PATH, result)
process.exit(0)
