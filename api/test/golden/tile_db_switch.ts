// Golden test for switching the tile-server's DB connection (PUT /setup, POST /setup/revert, target in GET /connection).
// Starts the real tile-server (tile-server/src/app.ts) as a child process and checks it against a tile-server schema created in the golden DB.
//
// Fixtures (names start with golden_tsw_; removed before and after)
// - Owner role golden_tsw_owner, app user golden_tsw_app (a member of it), schema golden_tsw_tile (split setup; created by the migration CLI).
// - golden_tsw_empty (a separate database with no tile-server schema).
// - CONFIG_DIR and the tile cache location (LOCAL_CACHE_DIR) are temp directories. Redis is not used (no redis.yaml).
//
// What it checks
// - target in GET /connection (the password is not returned).
// - PUT /setup: a DB that cannot be reached, or that has no tile-server schema, is rejected without writing db.yaml. The same DB with a changed password is verified, then switched,
// and a revision is returned. Other keys in db.yaml (system_role, pool_options, ...) are kept, and .bak holds the previous file. The tile cache is cleared.
// - POST /setup/revert: rejected if the revision differs; if it matches, the previous db.yaml is restored. A second revert is rejected.
// - initialize in PUT /setup (moving the API to another DB): in a DB with no tile-server schema, the admin user creates a schema owned by the owner role
// golden_tsw_owner2 and runs migrate before switching (system_role is the new DB's). Giving an owner role without a split setup is rejected without creating anything.
// Reverting keeps what was created in the new DB. For a DB that already has the schema, its owner becomes system_role.
// - Without a Bearer key the response is 401.
// - POST /setup/encrypt_secrets: writes encrypt_secrets: true to db.yaml and encrypts the passwords with the tile-server key (no plaintext is left in .bak).
// A key is required. A second call returns already. PUT /setup and POST /setup/revert after that also write ciphertext.
// - sql_mode and roles in PUT /setup: if db in the body has sql_mode, sql_mode and roles are replaced too. Each login connection is tried first and nothing is written
// if one fails to connect (db_role_connect_error). A malformed shape is not written. Without sql_mode, roles stay as before. Switching back to simple removes roles.
// - kazamap-tile config rekey: replaces the key beside a running tile-server. db.yaml and .bak become ciphertext under the new key,
// and the old key file is removed. tile-server reconnects with the new db.yaml without restarting, and the next PUT /setup also writes with the new key. --resume does not create a key.
//
//   cd api && npx tsx test/golden/tile_db_switch.ts

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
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
const GOLDEN_PATH = path.join(HERE, "tile_db_switch.golden.json")

const P = "golden_tsw_"
const OWNER = `${P}owner`
const OWNER2 = `${P}owner2`
const APP = `${P}app`
const SCHEMA = `${P}tile`
const EMPTY_DB = `${P}empty`
const KEY = "golden-tile-key-tsw"
const PASSWORDS = { old: "golden-tsw-pass-old-1", new: "golden-tsw-pass-new-2", wrong: "golden-tsw-pass-wrong-3", login: "golden-tsw-pass-login-4" }
// Strict mode roles: pg_role and the login role for it.
const PG_ROLE = `${P}pg`
const LOGIN_ROLE = `${P}pg_login`

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tsw-"))
const configDir = path.join(tmp, "config")
const cacheDir = path.join(tmp, "cache")
mkdirSync(configDir)
mkdirSync(cacheDir)
const keyFile = path.join(tmp, "keys", "config.key")
const readDbYaml = (file = "db.yaml") => yaml.load(readFileSync(path.join(configDir, file), "utf-8")) as Record<string, any>

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()

const cleanup = async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${EMPTY_DB} WITH (FORCE)`)
    for (const schema of [SCHEMA, `${SCHEMA}_cache`]) {
        await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
    }
    for (const role of [APP, OWNER, OWNER2, LOGIN_ROLE, PG_ROLE]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as migrate_su_user.ts. */
const createTileSchema = async () => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await admin.query("BEGIN")
    const prepared = await PrepareOwnerRole(admin, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: PASSWORDS.old })
    await admin.query(prepared.ok ? "COMMIT" : "ROLLBACK")
    if (!prepared.ok) { throw new Error(`PrepareOwnerRole: ${prepared.reason}`) }
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, conn.database, SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    // REDIS_URL is empty, just in case: migrate.ts also reads tile-server/.env. migrate.ts does not write redis.yaml now (redis: false in BootstrapConfig),
    // but if redis.yaml appeared in CONFIG_DIR, the tile-server started afterward would connect to the Redis in .env (the dev redis-tile), take jobs from the dev queue,
    // and empty the queue on every PUT /setup.
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, PGPASSFILE: pgpass, REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate exited ${r}`) }
}

const run = async () => {
    await cleanup()
    await admin.query(`CREATE DATABASE ${EMPTY_DB}`)
    // db.yaml (split setup; same shape as the setup's buildDbYaml, plus one hand-written key).
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({
        ...conn, user: APP, password: PASSWORDS.old, system_schema: SCHEMA, system_prefix: "", system_role: OWNER,
        pool_options: { max_connection: 3 },
    }))
    await createTileSchema()

    // Start the real tile-server (no Redis; DATABASE_URL and REDIS_URL from .env are set to empty so they are not read).
    const port = await freePort()
    // Go through tsx directly: with npx, SIGTERM may not reach tile-server (tsx passes it on to the child node).
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        // The key for config secrets goes in a temp directory (not touched until the setup turns on encryption).
        env: {
            ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0",
            KZ_CONFIG_KEY: "", KZ_CONFIG_KEY_PREVIOUS: "", KZ_CONFIG_KEY_AUTOGEN: "", KZ_CONFIG_KEY_FILE: keyFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", c => { output += c })
    child.stderr.on("data", c => { output += c })
    const base = `http://127.0.0.1:${port}`
    const call = async (method: string, urlPath: string, body?: unknown, auth = true) => {
        const res = await fetch(`${base}${urlPath}`, {
            method,
            headers: { ...(auth ? { Authorization: `Bearer ${KEY}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const json = await res.json().catch(() => null) as any
        return { status: res.status, ...(json?.reason ? { reason: json.reason } : {}), ...(json?.rows?.[0]?.revision || json?.revision ? { revision: "<revision>" } : {}) }
    }
    const revisionOf = async (urlPath: string, body: unknown) => {
        const res = await fetch(`${base}${urlPath}`, { method: "PUT", headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body) })
        const json = await res.json() as any
        return { status: res.status, revision: (json?.rows?.[0]?.revision ?? json?.revision) as string | undefined, reason: json?.reason }
    }
    const target = async () => {
        const res = await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${KEY}` } })
        const json = await res.json() as any
        const row = json?.rows?.[0] ?? json
        return normalize({ user: row.user, target: row.target })
    }
    const normalize = (v: unknown) => JSON.parse(JSON.stringify(v)
        .replaceAll(`"${conn.host}"`, '"<host>"').replaceAll(`"port":${conn.port}`, '"port":"<port>"').replaceAll(`"${conn.database}"`, '"<golden_db>"'))
    const dbBody = (over: Record<string, unknown> = {}) => ({ db: { host: conn.host, port: conn.port, database: conn.database, user: APP, password: PASSWORDS.new, ...over } })
    // Put one entry in the tile cache (it must be cleared by the switch).
    const putCachedTile = () => {
        mkdirSync(path.join(cacheDir, "golden_layer", "hash", "0", "0"), { recursive: true })
        writeFileSync(path.join(cacheDir, "golden_layer", "hash", "0", "0", "0.pbf.gz"), "x")
    }

    const out: Record<string, unknown> = {}
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${KEY}` } }).then(() => true, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${output}`) }
            await new Promise(resolve => setTimeout(resolve, 500))
        }

        out["01 GET /connection"] = await target()
        out["02 no Bearer"] = {
            "PUT /setup": await call("PUT", "/setup", dbBody(), false),
            "POST /setup/revert": await call("POST", "/setup/revert", { revision: "x" }, false),
        }
        putCachedTile()
        out["03 PUT /setup: rejected (db.yaml is unchanged)"] = {
            "wrong password": await call("PUT", "/setup", dbBody({ password: PASSWORDS.wrong })),
            "DB without the tile-server schema": await call("PUT", "/setup", dbBody({ database: EMPTY_DB, password: PASSWORDS.old })),
            "malformed body": await call("PUT", "/setup", { db: { host: conn.host } }),
            "the db.yaml password is unchanged": readDbYaml().password === PASSWORDS.old,
            "the cache remains": existsSync(path.join(cacheDir, "golden_layer")),
        }

        await admin.query(`ALTER ROLE ${APP} PASSWORD '${PASSWORDS.new}'`)
        const replaced = await revisionOf("/setup", dbBody())
        const yamlAfter = readDbYaml()
        out["04 PUT /setup: same DB with a changed password"] = {
            status: replaced.status,
            revision: !!replaced.revision,
            "the db.yaml password is the new one": yamlAfter.password === PASSWORDS.new,
            "other keys remain": normalize({ system_schema: yamlAfter.system_schema, system_role: yamlAfter.system_role, pool_options: yamlAfter.pool_options }),
            "the .bak has the previous password": readDbYaml("db.yaml.bak").password === PASSWORDS.old,
            "the cache is removed (the directory remains)": { dir: existsSync(cacheDir), entries: readdirSync(cacheDir) },
            "GET /connection": await target(),
        }

        out["05 POST /setup/revert"] = {
            "wrong revision": await call("POST", "/setup/revert", { revision: "not-this" }),
            "no revision": await call("POST", "/setup/revert", {}),
            "same revision": await call("POST", "/setup/revert", { revision: replaced.revision }),
            "db.yaml goes back to the previous one": readDbYaml().password === PASSWORDS.old,
            "second time": await call("POST", "/setup/revert", { revision: replaced.revision }),
        }
        // ---------------------------------------------------------------- initialize
        const suPassword = decodeURIComponent(su.password)
        const initBody = (over: Record<string, unknown> = {}) => ({ db: { ...dbBody({ database: EMPTY_DB }).db, ...over }, initialize: true })
        const emptyUrl = new URL(SUPERUSER_URL)
        emptyUrl.pathname = `/${EMPTY_DB}`
        const empty = new pg.Client({ connectionString: emptyUrl.toString() })
        await empty.connect()
        const emptyState = async () => ({
            schemas: (await empty.query(
                `SELECT nspname AS name, pg_catalog.pg_get_userbyid(nspowner) AS owner FROM pg_catalog.pg_namespace WHERE nspname = ANY($1) ORDER BY nspname`,
                [[SCHEMA, `${SCHEMA}_cache`]],
            )).rows,
            versions: Number((await empty.query(`SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = 'db_versions'`, [SCHEMA])).rows[0].count),
        })
        try {
            const refused = await call("PUT", "/setup", initBody({ system_role: OWNER2 }))
            out["06 PUT /setup: rejected with initialize"] = {
                "owner role although the roles are not split": refused,
                "db.yaml is unchanged": readDbYaml().database === conn.database,
                "nothing in the new DB": await emptyState(),
            }

            putCachedTile()
            const initialized = await revisionOf("/setup", initBody({ su_user: SU_USER, su_password: suPassword, system_role: OWNER2 }))
            const yamlInit = readDbYaml()
            out["07 PUT /setup: initialize (DB without the schema)"] = {
                status: initialized.status,
                reason: initialized.reason ?? null,
                revision: !!initialized.revision,
                "db.yaml": normalize({ database: yamlInit.database, system_schema: yamlInit.system_schema, system_role: yamlInit.system_role, pool_options: yamlInit.pool_options }),
                "su is not written to db.yaml": !("su_user" in yamlInit) && !("su_password" in yamlInit),
                "schema of the new DB": await emptyState(),
                "the cache is removed": readdirSync(cacheDir),
                "GET /connection": await target(),
                "revert": await call("POST", "/setup/revert", { revision: initialized.revision }),
                "reverted db.yaml": normalize({ database: readDbYaml().database, system_role: readDbYaml().system_role }),
                "what was created in the new DB remains after the revert": await emptyState(),
            }

            const adopted = await revisionOf("/setup", initBody())
            out["08 PUT /setup: initialize (DB with the schema)"] = {
                status: adopted.status,
                reason: adopted.reason ?? null,
                "system_role is the owner of the schema in that DB": readDbYaml().system_role,
                "revert": await call("POST", "/setup/revert", { revision: adopted.revision }),
            }
        } finally {
            await empty.end()
        }

        // ---------------------------------------------------------------- Encrypting config secrets
        // encrypt_secrets: true is added to db.yaml by hand (the passwords stay plaintext). The db.yaml that tile-server writes on PUT /setup and POST /setup/revert
        // is encrypted with the tile-server key. No plaintext is left in .bak. tile-server connects with the decrypted password.
        const keyBefore = existsSync(keyFile)
        const plainIn = (file: string) => Object.entries(PASSWORDS).filter(([, p]) => readFileSync(path.join(configDir, file), "utf-8").includes(p)).map(([n]) => n)

        // "Turn on encryption" (POST /setup/encrypt_secrets, called from the API system settings):
        // writes encrypt_secrets: true to db.yaml and encrypts the plaintext passwords with the tile-server key. A key is required. If already on, it returns already.
        const enableCall = async (auth = true) => {
            const res = await fetch(`${base}/setup/encrypt_secrets`, { method: "POST", headers: { ...(auth ? { Authorization: `Bearer ${KEY}` } : {}), "Content-Type": "application/json" }, body: "{}" })
            const json = await res.json().catch(() => null) as any
            return { status: res.status, ...(json?.reason ? { reason: json.reason } : {}), ...(json?.rows?.[0] ? { body: json.rows[0] } : {}) }
        }
        const noKeyCall = await enableCall(false)
        const enabledCall = await enableCall()
        const enabledYaml = readDbYaml()
        out["08a POST /setup/encrypt_secrets"] = {
            "no key": noKeyCall,
            "with key": enabledCall,
            "encrypt_secrets": enabledYaml.encrypt_secrets,
            "the db.yaml password is ciphertext": typeof enabledYaml.password === "string" && enabledYaml.password.startsWith("enc:v1:"),
            "plaintext in db.yaml and .bak": { yaml: plainIn("db.yaml"), bak: existsSync(path.join(configDir, "db.yaml.bak")) ? plainIn("db.yaml.bak") : null },
            "key file": existsSync(keyFile) ? (statSync(keyFile).mode & 0o777).toString(8) : null,
            "GET /connection (decrypts and connects)": await target(),
            "once more": await enableCall(),
        }
        // encrypt_secrets: true was already added to db.yaml by hand, so writing it again gives the same result.
        writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({ ...readDbYaml(), encrypt_secrets: true }))
        const encrypted = await revisionOf("/setup", dbBody())
        const encYaml = readDbYaml()
        out["08b PUT /setup: encrypting configuration"] = {
            "there was no key before": !keyBefore,
            status: encrypted.status,
            reason: encrypted.reason ?? null,
            "the db.yaml password is ciphertext": typeof encYaml.password === "string" && encYaml.password.startsWith("enc:v1:"),
            "encrypt_secrets remains": encYaml.encrypt_secrets,
            "plaintext in db.yaml and .bak": { yaml: plainIn("db.yaml"), bak: plainIn("db.yaml.bak") },
            "key file": existsSync(keyFile) ? (statSync(keyFile).mode & 0o777).toString(8) : null,
            "GET /connection (decrypts and connects)": await target(),
            "revert": await call("POST", "/setup/revert", { revision: encrypted.revision }),
            "plaintext in the reverted db.yaml": plainIn("db.yaml"),
            "the reverted db.yaml password is ciphertext": String(readDbYaml().password).startsWith("enc:v1:"),
        }

        // ---------------------------------------------------------------- kazamap-tile config rekey
        const keyIdsIn = (file: string) => [...new Set([...readFileSync(path.join(configDir, file), "utf-8").matchAll(/enc:v1:([0-9a-f]{8}):/g)].map(m => m[1]))]
        const keyFileNames = () => readdirSync(path.dirname(keyFile)).sort()
        const cli = (args: string[]) => new Promise<{ code: number | null, out: string }>(resolve => {
            const c = spawn("npx", ["tsx", "src/cli.ts", ...args], {
                cwd: TILE_DIR,
                env: { ...process.env, CONFIG_DIR: configDir, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1", KZ_CONFIG_KEY: "", KZ_CONFIG_KEY_PREVIOUS: "", KZ_CONFIG_KEY_AUTOGEN: "", KZ_CONFIG_KEY_FILE: keyFile },
                stdio: ["ignore", "pipe", "pipe"],
            })
            let o = ""
            c.stdout.on("data", d => { o += d })
            c.stderr.on("data", d => { o += d })
            c.on("exit", code => resolve({ code, out: o }))
        })
        const beforeIds = { yaml: keyIdsIn("db.yaml"), bak: keyIdsIn("db.yaml.bak"), key_files: keyFileNames() }
        const rekeyed = await cli(["config", "rekey", "--yes"])
        const newId = rekeyed.out.match(/the current key is now ([0-9a-f]{8}) \(was ([0-9a-f]{8})\)/)
        const label = (ids: string[]) => ids.map(id => id === newId?.[1] ? "new" : id === newId?.[2] ? "old" : id)
        const afterRekey = await revisionOf("/setup", dbBody())
        out["08c kazamap-tile config rekey"] = {
            "before": { ...beforeIds, yaml: beforeIds.yaml.length, bak: beforeIds.bak.length, key_files: beforeIds.key_files },
            "exit": rekeyed.code,
            "replaced": !!newId && newId[1] !== newId[2] && newId[2] === beforeIds.yaml[0],
            "keys in db.yaml and .bak": { yaml: label(keyIdsIn("db.yaml")), bak: label(keyIdsIn("db.yaml.bak")) },
            "key file": keyFileNames(),
            "GET /connection (connects with the db.yaml of the new key without a restart)": await target(),
            "PUT /setup writes with the new key": { status: afterRekey.status, yaml: label(keyIdsIn("db.yaml")) },
            "--resume (does not create a key)": await cli(["config", "rekey", "--resume", "--yes"]).then(r => ({ exit: r.code, key_files: keyFileNames(), yaml: label(keyIdsIn("db.yaml")) })),
            "without --yes (not a TTY)": (await cli(["config", "rekey"])).code,
        }
        await call("POST", "/setup/revert", { revision: afterRekey.revision })

        // ---------------------------------------------------------------- sql_mode and roles in PUT /setup
        // When the API redoes the first setup and tile-server returns 409, the API passes the password of the login roles.
        await admin.query(`CREATE ROLE ${PG_ROLE} NOLOGIN`)
        await admin.query(`CREATE ROLE ${LOGIN_ROLE} LOGIN PASSWORD '${PASSWORDS.login}' IN ROLE ${PG_ROLE}`)
        const sqlModeOf = async () => {
            const res = await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${KEY}` } })
            const json = await res.json() as any
            return (json?.rows?.[0] ?? json)?.sql_mode ?? null
        }
        const rolesOf = () => {
            const y = readDbYaml()
            return {
                sql_mode: y.sql_mode ?? null,
                roles: y.roles ? Object.fromEntries(Object.entries(y.roles as Record<string, any>).map(([k, v]) => [k, {
                    user: v.user ?? null, password_encrypted: typeof v.password === "string" && v.password.startsWith("enc:v1:"),
                }])) : null,
            }
        }
        const strictBody = (password: string) => ({ db: { ...dbBody().db, sql_mode: "strict", roles: { [PG_ROLE]: { user: LOGIN_ROLE, password } } } })
        const wrongRole = await call("PUT", "/setup", strictBody(PASSWORDS.wrong))
        const afterWrong = rolesOf()
        const badShape = await call("PUT", "/setup", { db: { ...dbBody().db, sql_mode: "strict" } })
        const afterBadShape = rolesOf()
        const strict = await revisionOf("/setup", strictBody(PASSWORDS.login))
        const afterStrict = rolesOf()
        const strictMode = await sqlModeOf()
        const keep = await call("PUT", "/setup", dbBody())
        const afterKeep = rolesOf()
        const simple = await call("PUT", "/setup", { db: { ...dbBody().db, sql_mode: "simple" } })
        out["08d PUT /setup: sql_mode and roles"] = {
            "the login connection fails": { ...wrongRole, "db.yaml": afterWrong },
            "malformed body (strict without roles)": { ...badShape, "db.yaml": afterBadShape },
            "connects": { status: strict.status, revision: !!strict.revision, "db.yaml": afterStrict, "sql_mode of GET /connection": strictMode },
            "sql_mode not sent (unchanged)": { ...keep, "db.yaml": afterKeep },
            "back to simple": { ...simple, "db.yaml": rolesOf(), "sql_mode of GET /connection": await sqlModeOf() },
        }

        out["09 passwords do not appear"] = Object.entries({ ...PASSWORDS, su: suPassword })
            .filter(([, p]) => output.includes(p) || JSON.stringify(out).includes(p)).map(([n]) => n)
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }
    return out
}

let result: unknown
try {
    result = await run()
} finally {
    try { await cleanup() } catch (e) { console.error("[GOLDEN] cleanup", e) }
    await admin.end()
}
compareGolden(GOLDEN_PATH, result)
process.exit(0)
