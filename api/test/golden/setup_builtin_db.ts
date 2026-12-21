// Golden test for changing the admin password of the bundled database (manager/setup/db.ts).
//
// - IsBuiltinDb: bundled only when the server env (BUILTIN_DB_INTERNAL_URL) and the destination (host, port, database) and the admin user all match. Without the env it is not bundled
// - NormalizeDbConfig, BuildSetupConfigs: when not split and su_new_password is given, the app user password (reused for db.yaml and the tile-server) is that too.
//   When not split and no password either, su_password. When split, unchanged. su_new_password is not passed to the tile-server
// - CheckDBConfig (what fails before connecting): su_new_password for an existing DB, wrong shapes, split but the owner role is the admin user itself
// - GENERATE_PASSWORD marker: not in the characters of GeneratePassword (cannot be mistaken for a generated value)
// - ChangeAdminPassword: no plain text in the SQL (only a SCRAM verifier, which can be rebuilt from the given password); changes only CURRENT_USER; wrong shapes throw
// - FinalizeDB: does nothing without su_new_password; the marker stays; system_error when not bundled (does not connect)
// - Real DB (GOLDEN_SUPERUSER_URL): create a role for the check and ChangeAdminPassword -> connects with the new password, not with the old one. The role is dropped
//
//   cd api && npx tsx test/golden/setup_builtin_db.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { createHash, createHmac, pbkdf2Sync } from "node:crypto"
import pg, { escapeIdentifier, escapeLiteral } from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"
import { GENERATE_PASSWORD, GeneratePassword } from "kazamap-shared/setup/connection"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_builtin_db.golden.json")

process.env.BUILTIN_DB_INTERNAL_URL = "postgres://kazamap:kazamap_init@db:5432/kazamap"
process.env.TILE_SERVER_INTERNAL_URL = ""

const { BuildSetupConfigs } = await import("@src/manager/setup")
const { ChangeAdminPassword, CheckDBConfig, FinalizeDB, IsBuiltinDb, NormalizeDbConfig } = await import("@src/manager/setup/db")

const builtin = {
    host: "db",
    port: 5432,
    database: "kazamap",
    user: "kazamap",
    su_user: "kazamap",
    su_password: "kazamap_init",
    system_schema: "kazamap",
}
const NEW = "NewAdminPassword123"

const builtinCases: [string, Record<string, unknown>][] = [
    ["same as bundled", builtin],
    ["no port (5432)", { ...builtin, port: undefined }],
    ["whitespace around host", { ...builtin, host: " db " }],
    ["different host", { ...builtin, host: "db2" }],
    ["different port", { ...builtin, port: 5433 }],
    ["different database", { ...builtin, database: "other" }],
    ["different admin user", { ...builtin, su_user: "postgres" }],
]

const normalizeCases: [string, Record<string, unknown>][] = [
    ["not split, new password -> password is the same", { ...builtin, password: "kazamap_init", su_new_password: NEW }],
    ["not split, no password", { ...builtin, su_new_password: NEW }],
    ["split -> password unchanged", { ...builtin, user: "kazamap_app", password: "apppw", su_new_password: NEW }],
    ["no new password -> unchanged", { ...builtin, password: "kazamap_init" }],
    ["empty new password -> unchanged", { ...builtin, password: "kazamap_init", su_new_password: "" }],
    ["not split, neither new password nor password -> su_password", builtin],
    ["split, no password -> unchanged (none)", { ...builtin, user: "kazamap_app" }],
    ["no su_user -> unchanged", { host: "db", user: "kazamap", database: "kazamap" }],
]

const checkCases: [string, Record<string, unknown>][] = [
    ["su_new_password on an existing DB", { ...builtin, host: "byo-db", su_new_password: NEW }],
    ["too short", { ...builtin, su_new_password: "short" }],
    ["contains whitespace", { ...builtin, su_new_password: "has space in password" }],
    ["non-ASCII", { ...builtin, su_new_password: "パスワードパスワードパスワード" }],
    ["split but the owner role is the admin user itself (schema kazamap, no system_role)", { ...builtin, user: "kazamap_app", password: "apppw", su_new_password: NEW }],
]

/** Whether the verifier (SCRAM-SHA-256$<iter>:<salt>$<stored>:<server>) can be rebuilt from the password. */
const verifierMatches = (verifier: string, password: string): boolean => {
    const m = /^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):(.+)$/.exec(verifier)
    if (!m) { return false }
    const salted = pbkdf2Sync(password, Buffer.from(m[2], "base64"), Number(m[1]), 32, "sha256")
    const storedKey = createHash("sha256").update(createHmac("sha256", salted).update("Client Key").digest()).digest().toString("base64")
    const serverKey = createHmac("sha256", salted).update("Server Key").digest().toString("base64")
    return storedKey === m[3] && serverKey === m[4]
}

/** A client that only remembers queries. */
const fakeClient = () => {
    const queries: string[] = []
    return { queries, client: { query: async (sql: string) => { queries.push(sql); return { rows: [], rowCount: 0 } } } as unknown as pg.Client }
}

const changeSql = async (password: string) => {
    const { queries, client } = fakeClient()
    try {
        await ChangeAdminPassword(client, password)
    } catch (e) {
        return { thrown: (e as Error).message, queries }
    }
    const sql = queries[0] ?? ""
    const verifier = /'(.*)'$/.exec(sql)?.[1] ?? ""
    return {
        count: queries.length,
        prefix: sql.replace(/'.*'$/, "'…'"),
        plaintext: sql.includes(password),
        verifier_matches: verifierMatches(verifier, password),
    }
}

/** Real DB: ALTER ROLE CURRENT_USER with a role for the check -> connects with the new password, not with the old one. */
const realDb = async () => {
    const su = new URL(SUPERUSER_URL)
    const role = "kazamap_golden_admin_pw"
    const before = "BeforePassword123"
    const after = "AfterPassword4567"
    const connect = async (password: string) => {
        const c = new pg.Client({ host: su.hostname, port: Number(su.port || 5432), database: su.pathname.slice(1), user: role, password })
        try { await c.connect(); await c.query("SELECT 1"); return true } catch { return false } finally { try { await c.end() } catch { /* noop */ } }
    }
    const admin = new pg.Client({ connectionString: SUPERUSER_URL })
    await admin.connect()
    try {
        await admin.query(`DROP ROLE IF EXISTS ${escapeIdentifier(role)}`)
        await admin.query(`CREATE ROLE ${escapeIdentifier(role)} LOGIN PASSWORD ${escapeLiteral(before)}`)
        const c = new pg.Client({ host: su.hostname, port: Number(su.port || 5432), database: su.pathname.slice(1), user: role, password: before })
        await c.connect()
        try { await ChangeAdminPassword(c, after) } finally { await c.end() }
        const stored = (await admin.query(`SELECT rolpassword LIKE 'SCRAM-SHA-256$%' AS scram FROM pg_catalog.pg_authid WHERE rolname = $1`, [role])).rows[0]
        return { scram: stored?.scram ?? null, new_password: await connect(after), old_password: await connect(before) }
    } finally {
        await admin.query(`DROP ROLE IF EXISTS ${escapeIdentifier(role)}`)
        await admin.end()
    }
}

const run = async () => {
    const generated = Array.from({ length: 50 }, () => GeneratePassword())
    const built = BuildSetupConfigs({ db: { ...builtin, password: "kazamap_init", su_new_password: NEW }, tile_server: {} })
    const result = {
        builtin: builtinCases.map(([name, config]) => ({ name, builtin: IsBuiltinDb(config) })),
        builtin_without_env: await (async () => {
            const saved = process.env.BUILTIN_DB_INTERNAL_URL
            delete process.env.BUILTIN_DB_INTERNAL_URL
            try { return IsBuiltinDb(builtin) } finally { process.env.BUILTIN_DB_INTERNAL_URL = saved }
        })(),
        normalize: normalizeCases.map(([name, config]) => ({ name, password: NormalizeDbConfig(config).password ?? null })),
        build: {
            db_password: built.db.password,
            tile_password: built.tile_server.db.password,
            tile_has_su_new_password: "su_new_password" in built.tile_server.db,
        },
        check: await Promise.all(checkCases.map(async ([name, config]) => ({ name, result: await CheckDBConfig(config) }))),
        sentinel: {
            value: GENERATE_PASSWORD,
            never_generated: generated.every(p => p !== GENERATE_PASSWORD && !/[<>]/.test(p)),
        },
        change: {
            ok: await changeSql(NEW),
            generated: await changeSql(GeneratePassword()),
            short: await changeSql("short"),
            non_ascii: await changeSql("パスワードパスワードパスワード"),
        },
        finalize: {
            no_new_password: await FinalizeDB(() => {}, builtin),
            sentinel: await FinalizeDB(() => {}, { ...builtin, su_new_password: GENERATE_PASSWORD }),
            not_builtin: await FinalizeDB(() => {}, { ...builtin, host: "byo-db", su_new_password: NEW }),
        },
        real_db: await realDb(),
    }
    compareGolden(GOLDEN_PATH, result)
}

run().catch(e => { console.error(e); process.exit(1) })
