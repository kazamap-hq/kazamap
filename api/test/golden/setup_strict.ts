// Golden test for writing db.yaml in strict mode during the first-time setup.
//
// - ReadSqlModeInput (shared/setup/sql_mode.ts): shape of sql_mode and roles. Simple writes nothing. Strict needs roles. roles in simple is db_roles_need_strict.
//   pg_role names (surrounding whitespace, reserved names such as pg_ and PUBLIC, 63 bytes), unknown keys (typos) and wrong types are invalid_parameter
// - CheckDBConfig: wrong shapes are returned before connecting
// - BuildSetupConfigs (TileDbForSetup): when reusing the tile-server's db, sql_mode and roles are copied as is. A given db inherits sql_mode, and roles only for the same DB.
//   A written sql_mode that differs from the api's is kept. CheckTileServerConfig: a mismatch is TILE_SQL_MODE_MISMATCH; a different DB without roles is db_strict_roles_required
// - UpdateDBConfig: writes sql_mode: strict and roles to the api's db.yaml (the roles passwords are ciphertext; unknown keys are not written). Simple writes nothing
// - InitialTileServer against a real tile-server (child process): the tile-server's db.yaml has sql_mode, roles (ciphertext) and GET /connection is strict.
//   Sending roles of the wrong shape directly to POST /setup gives 422 and does not write db.yaml. On the second run (409) it looks at sql_mode of GET /connection: TILE_SQL_MODE_MISMATCH if it differs,
//   passes if the same (for the bundled DB with the same destination, this run's roles are passed with PUT /setup; for non-bundled they are not. When the app user is not split and the admin's new password is not applied yet, password_pending). CheckTileServer is the same. When the tile-server is unreachable, strict is tile_server_connect_error and simple passes
// - CheckDB: connects with the login connections of roles. A wrong password is db_role_connect_error (the password is not logged)
//
//   cd api && npx tsx test/golden/setup_strict.ts
//
// Needs: names starting with golden_sst_ (dropped before and after): pg_role golden_sst_viewer (NOLOGIN), login role golden_sst_login (its member),
// tile-server schema golden_sst_tile (created by the tile-server's POST /setup). CONFIG_DIR and the key are temp directories. Redis is not used (a closed port is passed)

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "setup_strict.golden.json")

const P = "golden_sst_"
const VIEWER = `${P}viewer`
const LOGIN = `${P}login`
const TILE_SCHEMA = `${P}tile`
const LOGIN_PASSWORD = "golden-sst-login-pass-1"
// Login role password replaced on the 409 retry
const LOGIN_PASSWORD_2 = "golden-sst-login-pass-2"
const TILE_KEY = "golden-tile-key-sst-0123456789abcdef"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const SU_PASSWORD = decodeURIComponent(su.password)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-sst-"))
const apiConfigDir = path.join(tmp, "api-config")
const tileConfigDir = path.join(tmp, "tile-config")
const tileCacheDir = path.join(tmp, "tile-cache")
for (const d of [apiConfigDir, tileConfigDir, tileCacheDir]) { mkdirSync(d) }
process.env.CONFIG_DIR = apiConfigDir
process.env.KZ_CONFIG_KEY_FILE = path.join(tmp, "api-keys", "config.key")
for (const k of ["KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_AUTOGEN", "BUILTIN_DB_INTERNAL_URL"]) { delete process.env[k] }
process.env.TILE_SERVER_INTERNAL_URL = ""

const { ReadSqlModeInput } = await import("kazamap-shared/setup/sql_mode")
const { BuildSetupConfigs } = await import("@src/manager/setup")
const { CheckDB, CheckDBConfig, UpdateDBConfig } = await import("@src/manager/setup/db")
const { CheckTileServer, CheckTileServerConfig, InitialTileServer, ReplacesTileServerDbOn409 } = await import("@src/manager/setup/tile_server")

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})

/** Ciphertext becomes a marker (it changes per key). Plain text left behind would be visible. */
const masked = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, val) => typeof val === "string" && val.startsWith("enc:v1:") ? "<encrypted>" : val))
const normalizeConn = (v: unknown) => JSON.parse(JSON.stringify(v)
    .replaceAll(`"${conn.host}"`, '"<host>"').replaceAll(`"port":${conn.port}`, '"port":"<port>"').replaceAll(`"${conn.database}"`, '"<golden_db>"')
    .replaceAll(`"${SU_USER}"`, '"<su>"'))

// ------------------------------------------------------------------ shapes (no DB)

const strictRoles = { editor: { user: "editor_login", password: "pw1" }, viewer: { password: "pw2", host: "replica", port: 5433, max_connection: 4, ssl: true } }
const readCases: [string, unknown][] = [
    ["nothing -> {} (simple)", {}],
    ["simple -> {}", { sql_mode: "simple" }],
    ["strict and roles -> as is (only the keys that may be written)", { sql_mode: "strict", roles: strictRoles }],
    ["strict, role without a password -> passes (certificates etc.)", { sql_mode: "strict", roles: { viewer: {} } }],
    ["strict, whitespace around host is dropped", { sql_mode: "strict", roles: { viewer: { password: "p", host: " replica " } } }],
    ["misspelled sql_mode -> invalid_parameter", { sql_mode: "strickt", roles: strictRoles }],
    ["strict without roles -> db_strict_roles_required", { sql_mode: "strict" }],
    ["strict with empty roles -> db_strict_roles_required", { sql_mode: "strict", roles: {} }],
    ["simple with roles -> db_roles_need_strict (not silently dropped)", { sql_mode: "simple", roles: strictRoles }],
    ["roles without sql_mode -> db_roles_need_strict", { roles: strictRoles }],
    ["roles is an array -> invalid_parameter", { sql_mode: "strict", roles: [{ password: "p" }] }],
    ["unknown key (pasword) -> invalid_parameter", { sql_mode: "strict", roles: { viewer: { pasword: "p" } } }],
    ["pg_role starts with pg_ -> invalid_parameter", { sql_mode: "strict", roles: { pg_read_all_data: { password: "p" } } }],
    ["pg_role is PUBLIC -> invalid_parameter", { sql_mode: "strict", roles: { PUBLIC: { password: "p" } } }],
    ["pg_role is current_user -> invalid_parameter", { sql_mode: "strict", roles: { current_user: { password: "p" } } }],
    ["whitespace around pg_role -> invalid_parameter", { sql_mode: "strict", roles: { " viewer": { password: "p" } } }],
    ["pg_role is 64 bytes -> invalid_parameter", { sql_mode: "strict", roles: { ["r".repeat(64)]: { password: "p" } } }],
    ["empty user -> invalid_parameter", { sql_mode: "strict", roles: { viewer: { user: "", password: "p" } } }],
    ["password is a number -> invalid_parameter", { sql_mode: "strict", roles: { viewer: { password: 1234 } } }],
    ["port is a string -> invalid_parameter", { sql_mode: "strict", roles: { viewer: { password: "p", port: "5432" } } }],
    ["max_connection is 0 -> invalid_parameter", { sql_mode: "strict", roles: { viewer: { password: "p", max_connection: 0 } } }],
    ["ssl is a string -> invalid_parameter", { sql_mode: "strict", roles: { viewer: { password: "p", ssl: "require" } } }],
    ["role value is null -> invalid_parameter", { sql_mode: "strict", roles: { viewer: null } }],
]

const apiDb = { host: "db", port: 5432, database: "kazamap", user: "kazamap", password: "pw", su_user: "kazamap", su_password: "pw", system_schema: "kazamap", sql_mode: "strict", roles: { viewer: { password: "vp" } } }
const buildCases: [string, Record<string, unknown>][] = [
    ["reuse -> sql_mode and roles as is", { db: apiDb }],
    ["same DB specified, sql_mode and roles not written -> both inherited", { db: apiDb, tile_server: { db: { host: "db", database: "kazamap", user: "tile", system_schema: "kazamap_tile" } } }],
    ["different DB specified, not written -> only sql_mode inherited", { db: apiDb, tile_server: { db: { host: "tile-db", database: "tiles", user: "tile" } } }],
    ["roles written for a different DB -> those", { db: apiDb, tile_server: { db: { host: "tile-db", database: "tiles", user: "tile", roles: { viewer: { password: "tp" } } } } }],
    ["sql_mode: simple written -> kept without inheriting", { db: apiDb, tile_server: { db: { host: "db", database: "kazamap", user: "tile", sql_mode: "simple" } } }],
    ["api is simple -> nothing added", { db: { ...apiDb, sql_mode: undefined, roles: undefined }, tile_server: { db: { host: "db", database: "kazamap", user: "tile" } } }],
]

const run = async () => {
    const out: Record<string, unknown> = {}
    const consoleError = console.error
    const errors: string[] = []

    out["01 ReadSqlModeInput"] = readCases.map(([label, db]) => ({ label, result: ReadSqlModeInput(db as any) }))

    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
    try {
        const builtin = { host: "db", user: "kazamap", su_user: "kazamap", su_password: "pw", database: "kazamap", system_schema: "kazamap" }
        out["02 CheckDBConfig (before connecting)"] = {
            "strict without roles": await CheckDBConfig({ ...builtin, sql_mode: "strict" }),
            "simple with roles": await CheckDBConfig({ ...builtin, roles: { viewer: {} } }),
            "malformed roles": await CheckDBConfig({ ...builtin, sql_mode: "strict", roles: { viewer: { pasword: "p" } } }),
        }

        out["03 BuildSetupConfigs (db of tile_server)"] = buildCases.map(([label, body]) => ({ label, db: BuildSetupConfigs(body).tile_server.db }))

        process.env.TILE_SERVER_INTERNAL_URL = "http://tile-server:3001"
        const checkTile = async (body: Record<string, unknown>) => {
            const configs = BuildSetupConfigs(body)
            return CheckTileServerConfig(configs.tile_server, configs)
        }
        out["04 CheckTileServerConfig (before connecting)"] = {
            "reuse (strict) -> true": await checkTile({ db: apiDb }),
            "sql_mode: simple written -> TILE_SQL_MODE_MISMATCH": await checkTile(buildCases[4][1]),
            "different DB without roles -> db_strict_roles_required": await checkTile(buildCases[2][1]),
            "different DB with malformed roles -> invalid_parameter": await checkTile({ db: apiDb, tile_server: { db: { host: "tile-db", database: "tiles", user: "tile", roles: { viewer: { pasword: "p" } } } } }),
        }
        process.env.TILE_SERVER_INTERNAL_URL = ""
    } finally {
        console.error = consoleError
    }

    // ------------------------------------------------------------------ api db.yaml

    const writeDb = { host: conn.host, port: conn.port, database: conn.database, user: SU_USER, password: SU_PASSWORD, system_schema: "kazamap" }
    const strictInput = { ...writeDb, sql_mode: "strict", roles: { [VIEWER]: { user: LOGIN, password: LOGIN_PASSWORD } } }
    const wrote = await UpdateDBConfig(() => {}, strictInput, { encryptSecrets: true })
    const apiYaml = yaml.load(readFileSync(path.join(apiConfigDir, "db.yaml"), "utf-8")) as Record<string, any>
    out["05 UpdateDBConfig (strict)"] = {
        result: wrote,
        sql_mode: apiYaml.sql_mode,
        roles: masked(apiYaml.roles),
        "no plaintext password": !readFileSync(path.join(apiConfigDir, "db.yaml"), "utf-8").includes(LOGIN_PASSWORD),
    }
    const { rmSync } = await import("node:fs")
    rmSync(path.join(apiConfigDir, "db.yaml"))
    await UpdateDBConfig(() => {}, writeDb, {})
    const simpleYaml = yaml.load(readFileSync(path.join(apiConfigDir, "db.yaml"), "utf-8")) as Record<string, any>
    out["06 UpdateDBConfig (simple) -> sql_mode and roles are not written"] = { sql_mode: simpleYaml.sql_mode ?? null, roles: simpleYaml.roles ?? null }

    // ------------------------------------------------------------------ DB (creates roles)

    const admin = new pg.Client({ connectionString: SUPERUSER_URL })
    await admin.connect()
    const cleanup = async () => {
        for (const schema of [TILE_SCHEMA, `${TILE_SCHEMA}_cache`]) {
            await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
        }
        for (const role of [LOGIN, VIEWER]) {
            if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
                await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
                await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
            }
        }
    }
    await cleanup()
    await admin.query(`CREATE ROLE ${VIEWER} NOLOGIN`)
    await admin.query(`CREATE ROLE ${LOGIN} LOGIN PASSWORD '${LOGIN_PASSWORD}' IN ROLE ${VIEWER}`)

    const tilePort = await freePort()
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, CONFIG_DIR: tileConfigDir, LOCAL_CACHE_DIR: tileCacheDir, TILE_PORT: String(tilePort), TILE_SERVER_API_KEY: TILE_KEY,
            DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0",
            KZ_CONFIG_KEY: "", KZ_CONFIG_KEY_PREVIOUS: "", KZ_CONFIG_KEY_AUTOGEN: "", KZ_CONFIG_KEY_FILE: path.join(tmp, "tile-keys", "config.key"),
            TILE_SERVER_SYSTEM_SCHEMA: TILE_SCHEMA,
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", c => { output += c })
    child.stderr.on("data", c => { output += c })
    const base = `http://127.0.0.1:${tilePort}`
    const closedPort = await freePort()

    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`).then(() => true, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${output}`) }
            await new Promise(resolve => setTimeout(resolve, 500))
        }
        process.env.TILE_SERVER_INTERNAL_URL = base
        process.env.TILE_SERVER_API_KEY = TILE_KEY

        const tileBody = (db: Record<string, unknown>) => ({ db: { ...writeDb, system_schema: TILE_SCHEMA, ...db }, redis: { host: "127.0.0.1", port: closedPort } })
        const tileYamlPath = path.join(tileConfigDir, "db.yaml")

        // Send roles of the wrong shape directly to POST /setup (bypassing the api) -> 422, db.yaml is not written
        const direct = await fetch(`${base}/setup`, {
            method: "POST",
            headers: { Authorization: `Bearer ${TILE_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify(tileBody({ sql_mode: "strict", roles: { [VIEWER]: { pasword: "x" } } })),
        })
        out["07 roles of the wrong shape in tile-server's POST /setup"] = {
            status: direct.status,
            reason: ((await direct.json().catch(() => null)) as any)?.reason ?? null,
            "db.yaml is not written": !existsSync(tileYamlPath),
        }

        console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
        // max_connection of roles is the api's pool size, so it is not written to the tile-server's db.yaml
        const strictTile = tileBody({ sql_mode: "strict", roles: { [VIEWER]: { user: LOGIN, password: LOGIN_PASSWORD, max_connection: 3 } } })
        const first = await InitialTileServer(() => {}, strictTile, { encryptSecrets: true })
        const tileYamlText = existsSync(tileYamlPath) ? readFileSync(tileYamlPath, "utf-8") : ""
        const tileYaml = (yaml.load(tileYamlText) ?? {}) as Record<string, any>
        const connection = await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${TILE_KEY}` } }).then(r => r.json()) as any
        out["08 InitialTileServer (strict)"] = {
            result: first,
            "db.yaml of tile-server": normalizeConn({ sql_mode: tileYaml.sql_mode, roles: masked(tileYaml.roles), system_schema: tileYaml.system_schema }),
            "no plaintext password": !!tileYamlText && !tileYamlText.includes(LOGIN_PASSWORD),
            "max_connection of roles is not written": !!tileYamlText && !tileYamlText.includes("max_connection"),
            "sql_mode of GET /connection": connection?.rows?.[0]?.sql_mode ?? null,
            "CheckTileServer": await CheckTileServer(() => {}, strictTile),
        }

        // The second strict run (bundled DB, same destination) passes this run's sql_mode and roles with the tile-server's PUT /setup. The bundled DB recreates
        // the login role password each run, so the changed password goes into the tile-server's db.yaml. Nothing is written when it cannot connect.
        // Not passed for a non-bundled DB (so as not to overwrite a setup where the tile-server was configured by hand first)
        const tileYamlNow = () => existsSync(tileYamlPath) ? readFileSync(tileYamlPath, "utf-8") : ""
        const builtinTile = (db: Record<string, unknown>) => {
            const body = tileBody(db)
            return { ...body, db: { ...body.db, su_user: SU_USER, su_password: SU_PASSWORD } }
        }
        process.env.BUILTIN_DB_INTERNAL_URL = SUPERUSER_URL
        const beforeRetry = tileYamlNow()  // db.yaml of the first run (ciphertext)
        const sameAgain = await InitialTileServer(() => {}, builtinTile(strictTile.db), { encryptSecrets: true })
        await admin.query(`ALTER ROLE ${LOGIN} PASSWORD '${LOGIN_PASSWORD_2}'`)
        const strictTile2 = builtinTile({ sql_mode: "strict", roles: { [VIEWER]: { user: LOGIN, password: LOGIN_PASSWORD_2, max_connection: 3 } } })
        const beforeReplace = tileYamlNow()
        const replaced = await InitialTileServer(() => {}, strictTile2, { encryptSecrets: true })
        const afterReplace = tileYamlNow()
        const unreachable = await InitialTileServer(() => {}, builtinTile({ sql_mode: "strict", roles: { [VIEWER]: { user: LOGIN, password: "wrong-password-sst" } } }), { encryptSecrets: true })
        const afterUnreachable = tileYamlNow()
        // The later section 11 (CheckDB) connects with the previous password, so restore it
        await admin.query(`ALTER ROLE ${LOGIN} PASSWORD '${LOGIN_PASSWORD}'`)
        delete process.env.BUILTIN_DB_INTERNAL_URL
        // Not bundled (existing DB): even with roles restored to the previous password, the tile-server's db.yaml is not changed
        const existingDb = await InitialTileServer(() => {}, tileBody({ sql_mode: "strict", roles: { [VIEWER]: { user: LOGIN, password: LOGIN_PASSWORD } } }), { encryptSecrets: true })
        const afterExisting = tileYamlNow()
        // Bundled DB with the app user not split: password of db is the admin's new password (su_new_password), and the last FinalizeDB applies it to the DB.
        // PUT /setup is password_pending; the check connects with the current admin password (su_password) and writes the new password
        process.env.BUILTIN_DB_INTERNAL_URL = SUPERUSER_URL
        const pending = await InitialTileServer(() => {}, builtinTile({ ...strictTile.db, password: "golden-sst-not-applied-yet" }), { encryptSecrets: true })
        const afterPending = tileYamlNow()
        // Restore the current password (for later stages; when password equals su_password, password_pending is not attached)
        const restored = await InitialTileServer(() => {}, builtinTile(strictTile.db), { encryptSecrets: true })
        delete process.env.BUILTIN_DB_INTERNAL_URL
        out["09 retry (409)"] = {
            "with simple -> TILE_SQL_MODE_MISMATCH": await InitialTileServer(() => {}, tileBody({}), {}),
            "with strict -> true": sameAgain,
            "strict with the same password -> plaintext is not written": beforeRetry !== "" && !tileYamlNow().includes(LOGIN_PASSWORD),
            "strict with a changed password -> true": replaced,
            "db.yaml after the change is rewritten and has no plaintext": beforeReplace !== afterReplace && !afterReplace.includes(LOGIN_PASSWORD_2),
            "max_connection of roles is not written to db.yaml after the change": !!afterReplace && !afterReplace.includes("max_connection"),
            "login connection fails -> not written": { result: unreachable, "db.yaml is unchanged": afterUnreachable === afterReplace },
            "not the bundled DB -> not replaced": { result: existingDb, "db.yaml is unchanged": afterExisting === afterReplace },
            "not split and the new password is not applied yet -> replaced": {
                result: pending,
                "db.yaml is rewritten and has no plaintext": afterPending !== afterExisting && !!afterPending && !afterPending.includes("golden-sst-not-applied-yet"),
                "back to the current password -> true": restored,
            },
            "CheckTileServer (simple) -> TILE_SQL_MODE_MISMATCH": await CheckTileServer(() => {}, tileBody({})),
        }

        // Condition for replacing on 409: bundled DB with the same destination, and either strict or the tile-server user is the same as this run (the password reset in simple)
        {
            process.env.BUILTIN_DB_INTERNAL_URL = SUPERUSER_URL
            const target = { host: conn.host, port: conn.port, database: conn.database, user: "golden_sst_app" }
            const db = { host: conn.host, port: conn.port, database: conn.database, user: "golden_sst_app", su_user: SU_USER }
            out["09b whether to replace on 409"] = {
                "bundled, strict": ReplacesTileServerDbOn409(target, { ...db, sql_mode: "strict" }),
                "bundled, strict, different tile-server user": ReplacesTileServerDbOn409({ ...target, user: "other" }, { ...db, sql_mode: "strict" }),
                "bundled, simple, same user (re-granted password)": ReplacesTileServerDbOn409(target, db),
                "bundled, simple, different tile-server user": ReplacesTileServerDbOn409({ ...target, user: "other" }, db),
                "bundled, different database": ReplacesTileServerDbOn409({ ...target, database: "other" }, db),
                "admin user differs from the bundled one (existing DB)": ReplacesTileServerDbOn409(target, { ...db, su_user: "other", sql_mode: "strict" }),
                "tile-server's connection target cannot be read": ReplacesTileServerDbOn409(undefined, { ...db, sql_mode: "strict" }),
            }
            delete process.env.BUILTIN_DB_INTERNAL_URL
        }

        process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${closedPort}`
        out["10 tile-server is unreachable"] = {
            "CheckTileServer (strict) -> tile_server_connect_error": await CheckTileServer(() => {}, strictTile),
            "CheckTileServer (simple) -> true": await CheckTileServer(() => {}, tileBody({})),
        }
        process.env.TILE_SERVER_INTERNAL_URL = ""

        out["11 CheckDB (login connection of roles)"] = {
            "connects -> true": await CheckDB(() => {}, strictInput),
            "wrong password -> db_role_connect_error": await CheckDB(() => {}, { ...strictInput, roles: { [VIEWER]: { user: LOGIN, password: "wrong-password-sst" } } }),
            "simple -> true without connecting": await CheckDB(() => {}, writeDb),
        }
        console.error = consoleError
        out["12 no password appears in the logs"] = !errors.some(l => l.includes(LOGIN_PASSWORD) || l.includes(LOGIN_PASSWORD_2) || l.includes("wrong-password-sst"))
    } finally {
        console.error = consoleError
        child.kill("SIGTERM")
        await new Promise(resolve => child.exitCode !== null ? resolve(null) : child.once("exit", resolve))
        await cleanup()
        await admin.end()
        rmSync(tmp, { recursive: true, force: true })
    }

    compareGolden(GOLDEN_PATH, out)
}

run().catch(e => { console.error(e); process.exit(1) })
