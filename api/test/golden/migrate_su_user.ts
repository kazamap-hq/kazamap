// Golden test for --su-user of the upgrade CLI (src/migrate.ts). Runs against a real DB (GOLDEN_SUPERUSER_URL).
//
// - split setup: built in the same shape as setup (PrepareOwnerRole -> migrate with SET ROLE), then upgraded with
//   `--su-user <user of GOLDEN_SUPERUSER_URL>` from a state one version back (the newest row of db_versions deleted). The password is a .pgpass in a temp directory (PGPASSFILE).
//   -> everything inside the schema (including _live, which _pre drops and _post recreates) is owned by system_role, db_versions is the newest, and the version check with the app user is ok
// - migrate at startup (without --su-user), split setup: exits 0 without running (the version stays old)
// - run again: nothing to run (exit 0)
// - no line in .pgpass and not a terminal: cannot ask, so it stops (exit 1)
// - system_role of db.yaml differs from the schema owner: db_schema_owner_mismatch (exit 1)
// - an admin user that cannot SET ROLE: db_owner_role_cannot_set (exit 1)
// - unknown arguments, and --su-password without --su-user: rejected (exit 1)
// - how the password is received: --su-password and PGPASSWORD also work. A wrong one gives connect_failed.
// - the app user (a member of system_role, so it can SET ROLE) given as --su-user: SU_USER_IS_APP_USER
// - non-split setup (no system_role) with --su-user: runs as the admin user as it is. The owner is the admin user.
// - tile-server (a copy of tile-server/src/migrate.ts): built from scratch with --su-user in a split setup (everything is owned by the tile system_role) -> set the newest version row aside
//   and do not run at startup (the version stays) -> restore the row and run --su-user again (nothing to run). The version SQL of tile-server is not necessarily re-runnable, so it is not re-run.
//
// migrate COMMITs by itself, so it cannot be wrapped in a transaction. Roles and schemas are created with names starting with golden_mu_ and removed before and after.
//
//   cd api && npx tsx test/golden/migrate_su_user.ts

import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import semver from "semver"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "migrate_su_user.golden.json")

const P = "golden_mu_"
const OWNER = `${P}owner`
const OTHER = `${P}other`
const APP = `${P}app`
const APP_PASSWORD = "golden-mu-app-1"
const WEAK_ADMIN = `${P}admin`
const WEAK_ADMIN_PASSWORD = "golden-mu-admin-1"
const SCHEMA = `${P}kz`
const PLAIN_SCHEMA = `${P}plain`
const TILE_OWNER = `${P}tile_owner`
const TILE_SCHEMA = `${P}tile`
const ROLES = [OWNER, OTHER, TILE_OWNER, APP, WEAK_ADMIN]

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = {
    host: su.hostname,
    port: Number(su.port || 5432),
    database: decodeURIComponent(su.pathname.slice(1)),
}

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-mu-"))

/** Creates CONFIG_DIR (only db.yaml; migrate.ts does not read app.yaml) */
const configDir = (name: string, db: Record<string, unknown>): string => {
    const dir = path.join(tmp, name)
    mkdirSync(dir)
    writeFileSync(path.join(dir, "db.yaml"), yaml.dump({ ...conn, user: APP, password: APP_PASSWORD, system_prefix: "", ...db }))
    return dir
}

/** Creates .pgpass (0600; pgpass is not used if group or others can read it) */
const pgpassFile = (name: string, lines: [string, string][]): string => {
    const file = path.join(tmp, name)
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(file, lines.map(([user, password]) => [conn.host, conn.port, conn.database, user, password].map(v => esc(String(v))).join(":")).join("\n") + "\n")
    chmodSync(file, 0o600)
    return file
}

/** Replaces versions (the api and tile-server have different version numbers; replaced with the version that was run so the golden does not change every time a version is added to migrate/) */
type Versions = { latest: string, previous: string }
const apiVersions: Versions = { latest: "", previous: "" }
const tileVersions: Versions = { latest: "", previous: "" }

/** Version numbers (not preceded or followed by a digit or dot). Replaced so the golden does not change every time a version is added to migrate/ */
const versionPattern = (version: string) => new RegExp(`(?<![\\d.])${version.replaceAll(".", "\\.")}(?![\\d.])`, "g")

/**
  * Runs the CLI in a child process (stdin is not a terminal). The output has version numbers, the connection target and the temp directory replaced, and lines per version and per file dropped
  * (so the golden does not change every time a version is added to migrate/; which version to which is seen in the last "version:" line)
 */
const runCli = (args: string[], env: { CONFIG_DIR: string, PGPASSFILE: string, PGPASSWORD?: string }, { cwd, versions }: { cwd: string, versions: Versions } = { cwd: API_DIR, versions: apiVersions }) => {
    // Empty REDIS_URL (just in case): migrate.ts of tile-server reads tile-server/.env. No redis.yaml is created now (redis: false of BootstrapConfig).
    const childEnv: NodeJS.ProcessEnv = { ...process.env, REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete childEnv.PGPASSWORD
    Object.assign(childEnv, env)
    const r = spawnSync("npx", ["tsx", "src/migrate.ts", ...args], { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" })
    const normalize = (line: string) => line
        .replace(/\x1b\[[0-9;]*m/g, "")
        .replaceAll(tmp, "<tmp>")
        .replaceAll(`${conn.host}:${conn.port}/${conn.database}`, "<db>")
        .replace(new RegExp(`\\b${SU_USER}\\b`, "g"), "<su>")
        .replace(versionPattern(versions.latest), "<latest>")
        .replace(versionPattern(versions.previous), "<previous>")
        .trimEnd()
    const lines = `${r.stdout}\n${r.stderr}`.split("\n")
        .filter(l => /^\s*(\x1b\[[0-9;]*m)*\[Migrate/.test(l) || /SU_PASSWORD|PGPASSWORD|使い方|usage/i.test(l))
        .map(normalize)
    return { exit: r.status, output: lines }
}

/** Number of objects in the schema (tables, MVIEWs, views, sequences, functions) per owner (the golden keeps only owners; counts change whenever a version is added to migrate/) */
const ownersIn = async (client: pg.Client, schema: string): Promise<Record<string, number>> => {
    const rows = (await client.query(`
        SELECT owner, count(*)::int AS n FROM (
            SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner FROM pg_catalog.pg_class c
            WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r', 'm', 'v', 'S', 'p')
            UNION ALL
            SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p WHERE p.pronamespace = $1::regnamespace
        ) o GROUP BY owner ORDER BY owner`, [schema])).rows
    return Object.fromEntries(rows.map(r => [r.owner === SU_USER ? "<su>" : r.owner, r.n]))
}

const liveOwners = async (client: pg.Client, schema: string): Promise<string[]> =>
    (await client.query(`SELECT DISTINCT pg_catalog.pg_get_userbyid(relowner) AS owner FROM pg_catalog.pg_class
        WHERE relnamespace = $1::regnamespace AND relkind = 'm' ORDER BY 1`, [schema])).rows.map(r => r.owner === SU_USER ? "<su>" : r.owner)

/** The newest version of db_versions (the version of tile-server cannot be judged by CheckDbVersionAt of the api (different migrate/), so only the version is read) */
const dbVersionIn = async (client: pg.Client, schema: string): Promise<string | null> =>
    (await client.query(`SELECT format('%s.%s.%s', major, minor, patch) AS v FROM ${pg.escapeIdentifier(schema)}.db_versions
        WHERE finished_at IS NOT NULL ORDER BY major DESC, minor DESC, patch DESC LIMIT 1`)).rows[0]?.v ?? null

const normalizeVersion = (v: string | null, { latest, previous }: Versions) => v === latest ? "<latest>" : v === previous ? "<previous>" : v

const cleanup = async (client: pg.Client) => {
    for (const schema of [SCHEMA, PLAIN_SCHEMA, TILE_SCHEMA]) {
        await client.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
    }
    for (const role of ROLES) {
        if ((await client.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await client.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await client.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

const run = async () => {
    // db.yaml of the split setup (the shape UpdateDBConfig of setup writes). The in-process Migrate (the create step) reads the same file.
    const separatedDir = configDir("separated", { system_schema: SCHEMA, system_role: OWNER })
    process.env.CONFIG_DIR = separatedDir
    const { Migrate, CheckDbVersionAt, OwnerModeRole } = await import("../../src/migrate")
    const { PrepareOwnerRole, WithOwnerRole } = await import("kazamap-shared/helpers/owner_role")

    const client = new pg.Client({ connectionString: SUPERUSER_URL })
    await client.connect()
    const result: Record<string, unknown> = {}
    try {
        await cleanup(client)
        await client.query(`CREATE ROLE ${OTHER} NOLOGIN`)
        await client.query(`CREATE ROLE ${WEAK_ADMIN} LOGIN PASSWORD '${WEAK_ADMIN_PASSWORD}'`)

        // Built in the same shape as setup (InitialDB: COMMIT PrepareOwnerRole -> migrate with SET ROLE)
        await client.query("BEGIN")
        const prepared = await PrepareOwnerRole(client, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: APP_PASSWORD })
        await client.query(prepared.ok ? "COMMIT" : "ROLLBACK")
        if (!prepared.ok) { throw new Error(`PrepareOwnerRole: ${prepared.reason}`) }
        const log = console.log
        console.log = () => {}
        try {
            await WithOwnerRole(client, OWNER, () => Migrate({ client }))
        } finally {
            console.log = log
        }
        apiVersions.latest = (await CheckDbVersionAt(client, SCHEMA, "")).db!

        // Go back one: delete the newest version row (the SQL of that version is re-runnable; _live of _pre / _post is recreated every time)
        const versions = `${pg.escapeIdentifier(SCHEMA)}.db_versions`
        await client.query(`DELETE FROM ${versions} WHERE format('%s.%s.%s', major, minor, patch) = $1`, [apiVersions.latest])
        apiVersions.previous = (await CheckDbVersionAt(client, SCHEMA, "")).db!

        const suPass = pgpassFile("pgpass", [[SU_USER, decodeURIComponent(su.password)], [WEAK_ADMIN, WEAK_ADMIN_PASSWORD]])
        const env = { CONFIG_DIR: separatedDir, PGPASSFILE: suPass }

        // migrate at startup (node migrate.js in the entrypoint): not run in the split setup. The guidance of the 503 of DbVersionGateway (su_user_upgrade) uses the same check.
        result["startup of a split configuration (without --su-user)"] = {
            cli: runCli([], env),
            db_version: (await CheckDbVersionAt(client, SCHEMA, "")).status,
            owner_mode_role: OwnerModeRole() ?? null,
        }

        result["upgrade on a split configuration"] = {
            cli: runCli(["--su-user", SU_USER], env),
            db_version: (await CheckDbVersionAt(client, SCHEMA, "")).status,
            owners: Object.keys(await ownersIn(client, SCHEMA)),
            live_owners: await liveOwners(client, SCHEMA),
            app_check: await (async () => {
                const app = new pg.Client({ ...conn, user: APP, password: APP_PASSWORD })
                await app.connect()
                try { return (await CheckDbVersionAt(app, SCHEMA, "")).status } finally { await app.end() }
            })(),
        }
        result["run again"] = runCli(["--su-user", SU_USER], env)

        // How the password is received (even with no line in .pgpass, arguments and PGPASSWORD work; typing it on the CLI is accepted)
        const noPgpass = { ...env, PGPASSFILE: pgpassFile("pgpass_none", []) }
        result["pass with --su-password"] = runCli(["--su-user", SU_USER, "--su-password", decodeURIComponent(su.password)], noPgpass)
        result["pass with PGPASSWORD"] = runCli(["--su-user", SU_USER], { ...noPgpass, PGPASSWORD: decodeURIComponent(su.password) })
        result["wrong --su-password"] = runCli(["--su-user", SU_USER, "--su-password", "golden-mu-wrong"], noPgpass)

        // Cases that stop (none changes the version)
        await client.query(`DELETE FROM ${versions} WHERE format('%s.%s.%s', major, minor, patch) = $1`, [apiVersions.latest])
        result["no line in .pgpass, not a terminal"] = runCli(["--su-user", SU_USER], { ...env, PGPASSFILE: pgpassFile("pgpass_empty", []) })
        result["system_role differs from the schema owner"] = runCli(["--su-user", SU_USER], { ...env, CONFIG_DIR: configDir("mismatch", { system_schema: SCHEMA, system_role: OTHER }) })
        result["admin user that cannot SET ROLE"] = runCli(["--su-user", WEAK_ADMIN], env)
        result["unknown argument"] = runCli(["--su-user", SU_USER, "--password", "x"], env)
        result["--su-password only"] = runCli(["--su-password", "x"], env)
        result["app user as --su-user"] = runCli(["--su-user", APP, "--su-password", APP_PASSWORD], env)
        result["version after stopping"] = (await CheckDbVersionAt(client, SCHEMA, "")).status

        // Non-split setup (no system_role): runs as the admin user as it is. The schema is created by setup (migrate does not create it).
        await client.query(`CREATE SCHEMA ${pg.escapeIdentifier(PLAIN_SCHEMA)}`)
        result["--su-user on a non-split configuration"] = {
            cli: runCli(["--su-user", SU_USER], { CONFIG_DIR: configDir("plain", { system_schema: PLAIN_SCHEMA }), PGPASSFILE: suPass }),
            db_version: (await CheckDbVersionAt(client, PLAIN_SCHEMA, "")).status,
            owners: Object.keys(await ownersIn(client, PLAIN_SCHEMA)),
        }

        // tile-server (a copy of the same thing): create only the owner role and schema with PrepareOwnerRole of setup (the same for tile-server), then run from scratch with --su-user
        await client.query("BEGIN")
        const tilePrepared = await PrepareOwnerRole(client, { role: TILE_OWNER, schema: TILE_SCHEMA, user: APP })
        await client.query(tilePrepared.ok ? "COMMIT" : "ROLLBACK")
        if (!tilePrepared.ok) { throw new Error(`PrepareOwnerRole (tile): ${tilePrepared.reason}`) }
        const tileEnv = { CONFIG_DIR: configDir("tile", { system_schema: TILE_SCHEMA, system_role: TILE_OWNER }), PGPASSFILE: suPass }
        const tile = { cwd: TILE_DIR, versions: tileVersions }
        // The version number comes from migrate/v0/ of tile-server (decided before running, to replace the output of the create step; migrate has one directory per lineage)
        const tileDirVersions = readdirSync(path.join(TILE_DIR, "migrate", "v0"))
            .map(e => e.match(/^v(\d+\.\d+\.\d+)/)?.[1]).filter((v): v is string => !!v).sort(semver.compare)
        tileVersions.latest = tileDirVersions.at(-1)!
        tileVersions.previous = tileDirVersions.at(-2)!
        const tileCreate = runCli(["--su-user", SU_USER], tileEnv, tile)
        const tileCreated = await dbVersionIn(client, TILE_SCHEMA)
        // Not running at startup: set the newest version row aside to look old. The version SQL of tile-server is not necessarily re-runnable (ALTER TABLE ... ADD COLUMN, etc.),
        // so unlike the api it is not re-run; after checking, the row is restored
        const tileVersionsTable = `${pg.escapeIdentifier(TILE_SCHEMA)}.db_versions`
        await client.query(`CREATE TEMP TABLE golden_mu_saved AS SELECT * FROM ${tileVersionsTable} WHERE format('%s.%s.%s', major, minor, patch) = $1`, [tileVersions.latest])
        await client.query(`DELETE FROM ${tileVersionsTable} WHERE format('%s.%s.%s', major, minor, patch) = $1`, [tileVersions.latest])
        const tileStartup = { cli: runCli([], tileEnv, tile), db_version: normalizeVersion(await dbVersionIn(client, TILE_SCHEMA), tileVersions) }
        await client.query(`INSERT INTO ${tileVersionsTable} SELECT * FROM golden_mu_saved`)
        await client.query(`DROP TABLE golden_mu_saved`)
        result["tile-server"] = {
            "create with --su-user": { cli: tileCreate, db_version: normalizeVersion(tileCreated, tileVersions) },
            "at startup (without --su-user), old version": tileStartup,
            "again with --su-user": runCli(["--su-user", SU_USER], tileEnv, tile),
            owners: Object.keys(await ownersIn(client, TILE_SCHEMA)),
        }
    } finally {
        try { await cleanup(client) } catch (e) { console.error("[GOLDEN] cleanup", e) }
        await client.end()
    }
    compareGolden(GOLDEN_PATH, result)
}

run().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
