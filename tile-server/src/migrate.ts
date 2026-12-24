import dotenv from "dotenv"
import { existsSync, readdirSync, statSync, readFileSync } from "node:fs"
import path, { resolve, extname, basename } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import pg, { escapeIdentifier } from "pg"
import semver from "semver"
import clc from "cli-color"
import _ from "ansuko"
import { getBaseDir } from "kazamap-shared/node-util"
import { AnyObject } from "kazamap-shared/types"
import { AdvisoryLockArgs, Close as DBClose, CurrentTenant, DEFAULT_TENANT, ExpandSchema, First, GetClient, GetConnectionUser, GetRoleMode, GetSystemPrefix, GetSystemRole, GetSystemSchemaName, LoginPasswordsForSetup, Query, RenderConnectionUser, RunInTenant, SetDefaultConnectionTimeoutSec, ValidConfig } from "kazamap-shared/helpers/db"
import { DB_WAIT_SEC, WaitForDb } from "kazamap-shared/helpers/db_wait"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { PrepareOwnerRole, PrepareOwnerUpgrade, PrepareRenderRole, WithOwnerRole, type OwnerRoleError, type OwnerUpgradeError } from "kazamap-shared/helpers/owner_role"
import { TileCacheSchemaName, TileSystemSchemaTooLong } from "kazamap-shared/helpers/schema_acl"
import { SuPassword } from "kazamap-shared/helpers/su_password"
import { GuideHintLine } from "kazamap-shared/helpers/guide_refs"
import { BootstrapConfig } from "./manager/bootstrap_config"
import { LoadServers, LoginPasswordConflicts, ServedTenants } from "./manager/servers"

dotenv.config({ quiet: true })

// `src/migrate.ts` runs under tsx (ESM), and after the esbuild bundle of bin/build.sh it also runs as CJS
// through package.dist.json ({"type":"commonjs"}).
// esbuild replaces `import.meta` with an empty object in CJS output
// (so after bundling import.meta.url is undefined and fileURLToPath throws),
// so under ESM the directory comes from import.meta.url, and after the CJS bundle from the plain __dirname.
const currentDir = ((): string => {
    try {
        return path.dirname(fileURLToPath(import.meta.url))
    } catch {
        return __dirname
    }
})()

/**
 * Migration runner of kazamap tile-server.
 * It follows the same approach as the api's src/migrate.ts (semver directories plus a db_versions table), but tile-server has no interactive setup screen,
 * so unlike the api it calls BootstrapConfig() at the start of a standalone run (the CLI) and regenerates db.yaml from DATABASE_URL every time before running.
 *
 * Migrations are split into tracks: migrate/v0/ (the tables so far), migrate/v1/... (tables whose shape changes with each API version; $T_v1{...}) and migrate/server/
 * (schemas, extensions, GRANTs; needs an admin user and is not run at startup). The track is stored in the system column of db_versions.
 *
 * Options of Migrate:
 * - client: an already-connected pg.Client to inject.
 *   When injected, this function handles BEGIN through COMMIT/ROLLBACK itself, but does not call client.end() (disconnect) or
 *   process.exit() (so the same client can keep being used; disconnecting and exiting are left to the caller).
 *   When omitted, it creates its own client from the current tenant's context (default is db.yaml). In both cases a failure throws (the CLI decides the exit code).
 * - onProgress: where progress messages go (nothing when omitted). Per-file notifications
 *   also pass the counts (done/total) as the second argument (for the SSE progress display of POST /setup).
 * - systems: the tracks to run (all version tracks v0, v1, ... when omitted; server only when given explicitly). They run in the given order in one transaction.
 * - recordAs: the role to SET ROLE to only when writing db_versions (so the server track runs as the admin user while the record is written to the owner role's table).
 */
export type MigrateProgress = { done: number; total: number }
export type MigrateOptions = {
    client?: pg.Client
    onProgress?: (message: string, progress?: MigrateProgress) => void
    systems?: string[]
    recordAs?: string
}

// --- migrate dir ------------------------------------------------------

const baseDir = getBaseDir(currentDir)
if (!baseDir) {
    throw new Error(_.jsonStringify({
        position: "TILE_MIGRATE",
        reason: "base_dir_not_found",
    }))
}
// Seen from dist/migrate.js, __dirname = dist/ -> looks at ../migrate
// Seen from src/migrate.ts, __dirname = src/ -> looks at ../migrate
const migrateDir = path.resolve(baseDir, "migrate")

/** The track for schemas, extensions and GRANTs (run as an admin user; not run at startup). */
export const SERVER_SYSTEM = "server"
/** The base track: its 0-initial.sql creates db_versions, and its versions run first. */
const BASE_SYSTEM = "v0"

/** The version tracks in migrate/ (in the order v0, v1, ...; server is not included). */
export const VersionSystems = (): string[] =>
    existsSync(migrateDir)
        ? readdirSync(migrateDir)
            .filter(name => /^v\d+$/.test(name) && statSync(resolve(migrateDir, name)).isDirectory())
            .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
        : []

/** The tracks looked at when checking the version (version tracks, then server). */
const checkedSystems = (): string[] => [...VersionSystems(), SERVER_SYSTEM]

const systemDir = (system: string): string => resolve(migrateDir, system)

// --- Version management ------------------------------------------------

type VersionRow = { major: number; minor: number; patch: number; version: string }

/**
 * SECURITY (migrate tracks): the expression that reads a row's track. Every row must be matched by its own track, so that versions of one track are
 * never read as another's.
 */
const systemOf = (alias: string) => `${alias}.system`

/** Whether db_versions exists (it is created by 0-initial.sql of v0; without it nothing has been applied yet). */
const versionTableExists = async (client: pg.Client | undefined, dbVersionTable: string): Promise<boolean> =>
    !!(await First<{ oid: string | null }>(`SELECT pg_catalog.to_regclass($1) AS oid`, dbVersionTable, client))?.oid

const getCurrentVersion = async (client: pg.Client | undefined, dbVersionTable: string, system: string): Promise<VersionRow | null> => {
    // The db_versions table is not created here (0-initial.sql of v0 creates it).
    // If it does not exist yet, nothing has been applied (below v0.0.0), so null is returned.
    if (!await versionTableExists(client, dbVersionTable)) { return null }

    const lastVersion = await First(`
    SELECT d.major, d.minor, d.patch FROM ${dbVersionTable} AS d
    WHERE ${systemOf("d")} = $1
    ORDER BY d.major DESC, d.minor DESC, d.patch DESC
    LIMIT 1
    `, [system], client)

    if (!lastVersion) { return null }
    return {
        major: lastVersion.major,
        minor: lastVersion.minor,
        patch: lastVersion.patch,
        version: `${lastVersion.major}.${lastVersion.minor}.${lastVersion.patch}`,
    } satisfies VersionRow
}


/** The newest version in migrate/<track>/ (the upper limit of DB versions this tile-server can handle). Null if there is no version directory. */
const latestAvailableVersion = (system: string): string | null => {
    const dir = systemDir(system)
    if (!existsSync(dir)) { return null }
    return readdirSync(dir)
        .map(entry => entry.match(/^v(\d+)\.(\d+)\.(\d+)/))
        .filter(m => !!m)
        .map(m => `${m![1]}.${m![2]}.${m![3]}`)
        .sort(semver.compare)
        .at(-1) ?? null
}

/**
 * Relation between the DB version and this tile-server (the newest version in migrate/<track>/). Same as api/src/migrate.ts (a temporary copy until it is extracted into pg-migrate;
 * to keep the shape the same, this tile-server's version is also put in `api`).
 * - ok: they match
 * - uninitialized: there is no db_versions (nothing has been applied yet; for a tenant, run `kazamap-tile tenant setup`)
 * - outdated: the DB is older (migrate is needed). For a track other than v0, having no rows at all also counts (a DB from before the track was added has not run it yet)
 * - too_new: the DB is newer (e.g. an old image connected to a new DB). No migration goes down, so it is left alone.
 *   Without this check, migrate would finish normally with "0 files to run"
 * - incomplete: a row without finished_at remains (stopped midway, or run by hand).
 *   Migrate is one transaction so this normally does not remain, but if it does the version cannot be trusted
 * system is the track that did not match (v0 when ok)
 */
export type DbVersionStatus = "ok" | "uninitialized" | "outdated" | "too_new" | "incomplete"
export type DbVersionCheck = { status: DbVersionStatus, db: string | null, api: string | null, system?: string }

/** States that stop migrate, and the reason for each (shown as is in the responses of setup and the startup check). */
export const DB_VERSION_BLOCKING_REASONS = {
    too_new: "db_version_too_new",
    incomplete: "db_version_incomplete",
} as const satisfies Partial<Record<DbVersionStatus, string>>
type DbVersionBlockingReasonCode = typeof DB_VERSION_BLOCKING_REASONS[keyof typeof DB_VERSION_BLOCKING_REASONS]

/** The reason if the state stops migrate, otherwise null (which states stop is decided by the set DB_VERSION_BLOCKING_REASONS). */
export const DbVersionBlockingReason = (status: DbVersionStatus): DbVersionBlockingReasonCode | null =>
    status in DB_VERSION_BLOCKING_REASONS ? DB_VERSION_BLOCKING_REASONS[status as keyof typeof DB_VERSION_BLOCKING_REASONS] : null

export class MigrateVersionError extends Error {
    constructor(
        public readonly reason: DbVersionBlockingReasonCode,
        public readonly dbVersion: string | null,
        public readonly apiVersion: string | null,
        public readonly system?: string,
    ) {
        super(_.jsonStringify({ position: "TILE_MIGRATE", reason, dbVersion, apiVersion, system }))
    }
}

const dbVersionTableOf = (schemaName: string, prefix: string) =>
    `${escapeIdentifier(schemaName)}.${escapeIdentifier(prefix + "db_versions")}`

const judgeVersion = async (dbVersionTable: string, currentVersion: VersionRow | null, system: string, client?: pg.Client): Promise<DbVersionCheck> => {
    const api = latestAvailableVersion(system)
    if (!currentVersion) {
        // A track with no versions (the current server and v1) is done if it has no rows either
        if (!api) { return { status: "ok", db: null, api, system } }
        return { status: system === BASE_SYSTEM ? "uninitialized" : "outdated", db: null, api, system }
    }
    const db = currentVersion.version
    if (!api || semver.gt(db, api)) { return { status: "too_new", db, api, system } }
    const incomplete = await First<{ major: number, minor: number, patch: number }>(
        `SELECT d.major, d.minor, d.patch FROM ${dbVersionTable} AS d WHERE d.finished_at IS NULL AND ${systemOf("d")} = $1 LIMIT 1`, [system], client
    )
    if (incomplete) { return { status: "incomplete", db: `${incomplete.major}.${incomplete.minor}.${incomplete.patch}`, api, system } }
    if (semver.lt(db, api)) { return { status: "outdated", db, api, system } }
    return { status: "ok", db, api, system }
}

/**
 * Checks all tracks (version tracks, then server) and returns the result of the first one that does not match. If all match, the result of v0 (db and api are the v0 versions as before).
 * Without db_versions it is uninitialized (v0).
 */
const judgeAll = async (dbVersionTable: string, client?: pg.Client): Promise<DbVersionCheck> => {
    if (!await versionTableExists(client, dbVersionTable)) {
        return { status: "uninitialized", db: null, api: latestAvailableVersion(BASE_SYSTEM), system: BASE_SYSTEM }
    }
    let base: DbVersionCheck | undefined
    for (const system of checkedSystems()) {
        const check = await judgeVersion(dbVersionTable, await getCurrentVersion(client, dbVersionTable, system), system, client)
        if (check.status !== "ok") { return check }
        if (system === BASE_SYSTEM) { base = check }
    }
    return base ?? { status: "ok", db: null, api: null, system: BASE_SYSTEM }
}

const assertMigratable = async (client: pg.Client, dbVersionTable: string, currentVersion: VersionRow | null, system: string): Promise<void> => {
    const check = await judgeVersion(dbVersionTable, currentVersion, system, client)
    const reason = DbVersionBlockingReason(check.status)
    if (reason) { throw new MigrateVersionError(reason, check.db, check.api, system) }
}

/**
 * For the check at startup and per request (gateway/db_version.ts of tile-server). Only reads db_versions over the current tenant's connection (default uses the user of db.yaml) and writes nothing.
 * Throws when it cannot connect or system_schema is missing (the caller treats it as "cannot judge").
 */
export const CheckDbVersion = async (): Promise<DbVersionCheck> => {
    const schemaName = GetSystemSchemaName()
    if (!schemaName) { throw new Error("system_schema_not_defined") }
    return judgeAll(dbVersionTableOf(schemaName, GetSystemPrefix() ?? ""))
}


/**
 * Judges the version of db_versions for the given schema and prefix over the given connection (inspect_db of setup). Read-only.
 * Pass schemaName and prefix as names read from the catalog (dbVersionTableOf escapes the identifiers).
 */
export const CheckDbVersionAt = async (client: pg.Client, schemaName: string, prefix: string): Promise<DbVersionCheck> =>
    judgeAll(dbVersionTableOf(schemaName, prefix), client)

// --- Listing files to run ----------------------------------------------

type MigrateFile = {
    path: string
    ext: string
    file: string
    version: { major: number; minor: number; patch: number }
    versionText: string
}

const collectVersionFiles = (system: string, currentVersion: VersionRow | null): AnyObject<MigrateFile[]> => {
    const dir = systemDir(system)
    // A track with no versions (server and v1 may have only a README). A missing directory is the same
    if (!existsSync(dir)) { return {} }
    if (!statSync(dir).isDirectory()) {
        throw new Error(`migrate directory not found: ${dir}`)
    }

    const result: AnyObject<MigrateFile[]> = {}

    for (const entry of readdirSync(dir)) {
        const match = entry.match(/^v(\d+)\.(\d+)\.(\d+)/)
        if (!match) continue

        const entryVersion = `${match[1]}.${match[2]}.${match[3]}`
        if (currentVersion && semver.lte(entryVersion, currentVersion.version)) continue

        const version = { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
        const versionText = entryVersion
        const entryPath = resolve(dir, entry)

        if (statSync(entryPath).isDirectory()) {
            const rootFiles = readdirSync(entryPath)
                .filter(f => [".js", ".mjs", ".sql"].includes(extname(f)))
                .sort((a, b) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }))
                .map(f => ({ path: resolve(entryPath, f), ext: extname(f), file: f, version, versionText }))

            // A version directory with no files is not counted (the version is read from files[0])
            if (rootFiles.length > 0) { result[entry] = rootFiles }
        } else {
            const ext = extname(entryPath)
            if (![".js", ".mjs", ".sql"].includes(ext)) continue
            result[entry.replace(ext, "")] = [
                { path: entryPath, ext, file: basename(entryPath), version, versionText },
            ]
        }
    }

    return result
}


// --- pre / post -------------------------------------------------------
// There are no triggers and no materialized views, so _pre/_post directories are not provided at the moment,
// but if they become necessary they work the same as in the api (per track: migrate/<track>/_pre).
const runDir = async (label: string, dir: string, client: pg.Client): Promise<void> => {
    if (!existsSync(dir)) return
    const files = readdirSync(dir)
        .filter(f => [".sql", ".js", ".mjs"].includes(extname(f)))
        .sort((a, b) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }))

    for (const file of files) {
        console.log(clc.cyan(`[${label}]`), file)
        const filePath = resolve(dir, file)
        await runFile(filePath, extname(file), client)
    }
}

const runFile = async (filePath: string, ext: string, client: pg.Client): Promise<void> => {
    if (ext === ".sql") {
        const sql = ExpandSchema(readFileSync(filePath, "utf-8"))
        await client.query(sql)
    } else {
        // .js / .mjs: by convention handler(env, client) is called
        const mod = await import(filePath)
        const ok = await Promise.resolve(mod.handler(process.env, client))
        if (!ok) throw new Error(`[${basename(filePath)}] handler returned false`)
    }
}

// --- Main --------------------------------------------------------------

/** What to run for one track (its version has already been checked). */
type SystemPlan = { system: string, currentVersion: VersionRow | null, keys: string[], files: AnyObject<MigrateFile[]> }

const main = async (opts?: MigrateOptions): Promise<void> => {
    const injected = opts?.client
    const notify = (message: string, progress?: MigrateProgress): void => { opts?.onProgress?.(message, progress) }
    const systems = opts?.systems ?? VersionSystems()

    // The destination is the current tenant's context (default is db.yaml; for standalone runs the CLI runs BootstrapConfig first)
    if (!injected && !ValidConfig()) {
        throw new Error(_.jsonStringify({
            position: "TILE_MIGRATE",
            reason: "config_not_defined",
        }))
    }

    if (!existsSync(migrateDir)) {
        throw new Error(_.jsonStringify({
            position: "TILE_MIGRATE",
            reason: "migrate_dir_not_found",
        }))
    }

    const schemaName = GetSystemSchemaName()
    if (!schemaName) {
        throw new Error(_.jsonStringify({
            position: "TILE_MIGRATE",
            reason: "system_schema_not_defined",
        }))
    }
    // The dedicated cache table schema (system_schema + _cache) must fit in the identifier length (same as setup; also for a hand-written db.yaml or env)
    const tooLong = TileSystemSchemaTooLong(schemaName)
    if (tooLong) {
        throw new Error(_.jsonStringify({
            position: "TILE_MIGRATE",
            reason: "invalid_parameter",
            message: tooLong,
        }))
    }
    const prefix = GetSystemPrefix() ?? ""
    const dbVersionTable = dbVersionTableOf(schemaName, prefix)

    const client = injected ?? await GetClient(undefined, true, { userSearchPath: true })
    if (!client) {
        throw new Error("DB Client error")
    }
    if (injected) {
        await client.query("BEGIN")
    }

    try {
        // Inside try and only for the duration of the transaction (a SET SESSION outside try would leave an aborted transaction when TIMEZONE is invalid,
        // and it would remain on the connection after running)
        await Query({ text: `SET LOCAL TIME ZONE ${pg.escapeLiteral(process.env.TIMEZONE ?? "UTC")}` }, client)
        // Serialize migrations on the same DB and schema (when several ECS tasks start at once, each runs migrate in its entrypoint).
        // It is a transaction-level advisory lock, so it is released by the earlier task's COMMIT or ROLLBACK, and a later task reads the finished version and finds nothing to apply.
        // The key is per schema and prefix (several kazamap instances in one DB do not wait for each other).
        const lock = AdvisoryLockArgs(`migrate:${schemaName}:${prefix}`)
        await client.query(`SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, lock.values)
        // Check the versions of all tracks first and count the files to run (the progress total is the sum over all tracks)
        const plans: SystemPlan[] = []
        for (const system of systems) {
            const currentVersion = await getCurrentVersion(client, dbVersionTable, system)
            await assertMigratable(client, dbVersionTable, currentVersion, system)
            const files = collectVersionFiles(system, currentVersion)
            const keys = Object.keys(files).sort((a, b) =>
                semver.compare(
                    semver.clean(a) ?? a,
                    semver.clean(b) ?? b
                )
            )
            if (keys.length > 0) { plans.push({ system, currentVersion, keys, files }) }
        }

        if (plans.length === 0) {
            console.log(clc.green(_.isEqual(systems, [SERVER_SYSTEM])
                ? `[Migrate] no migrations to apply for the server system (migrate/${SERVER_SYSTEM}/)`
                : "[Migrate] no migrations to apply"))
            await client.query("ROLLBACK")
            return
        }

        const totalFiles = _.sumBy(plans, p => p.keys.reduce((n, k) => n + p.files[k].length, 0))
        let doneFiles = 0

        for (const plan of plans) {
            const { system, keys, files: versionFiles } = plan
            const label = system === BASE_SYSTEM ? "" : `${system}/`
            await runDir("Pre", resolve(systemDir(system), "_pre"), client)

            let activeVersion: { major: number; minor: number; patch: number } | null = null
            let versionTableReady = await versionTableExists(client, dbVersionTable)
            // Writes to db_versions (as the owner role only for that write when recordAs is set). Rows are filtered by track (different tracks may have the same version number)
            const record = async (text: string, values: any[]): Promise<void> => {
                if (!versionTableReady) {
                    versionTableReady = await versionTableExists(client, dbVersionTable)
                    if (!versionTableReady) { return }
                }
                if (opts?.recordAs) {
                    await WithOwnerRole(client, opts.recordAs, () => client.query(text, values))
                } else {
                    await client.query(text, values)
                }
            }
            const finishActive = async (v: { major: number; minor: number; patch: number }) => record(
                `UPDATE ${dbVersionTable} AS d
                 SET finished_at = pg_catalog.clock_timestamp(), status = NULL
                 WHERE d.finished_at IS NULL AND d.major=$1 AND d.minor=$2 AND d.patch=$3 AND ${systemOf("d")} = $4`,
                [v.major, v.minor, v.patch, system]
            )

            for (const key of keys) {
                const files = versionFiles[key]
                const { version, versionText } = files[0]

                if (
                    !activeVersion ||
                    activeVersion.major !== version.major ||
                    activeVersion.minor !== version.minor ||
                    activeVersion.patch !== version.patch
                ) {
                    if (activeVersion) { await finishActive(activeVersion) }
                    await record(
                        `INSERT INTO ${dbVersionTable} (major, minor, patch, started_at, system) VALUES ($1, $2, $3, pg_catalog.clock_timestamp(), $4)`,
                        [version.major, version.minor, version.patch, system]
                    )
                    activeVersion = version
                    console.log(clc.blue(`[Version]`), `start ${label}v${versionText}`)
                    notify(`start ${label}v${versionText}`)
                }

                for (const f of files) {
                    const statusLabel = `EXECUTE: ${label}v${f.versionText}/${f.file}`
                    await record(
                        `UPDATE ${dbVersionTable} AS d
                         SET status = $1
                         WHERE d.finished_at IS NULL AND d.major=$2 AND d.minor=$3 AND d.patch=$4 AND ${systemOf("d")} = $5`,
                        [statusLabel, f.version.major, f.version.minor, f.version.patch, system]
                    )
                    console.log(clc.green("[Execute]"), `${label}${f.file}`)
                    await runFile(f.path, f.ext, client)
                    doneFiles++
                    console.log(`Progress:[${doneFiles}/${totalFiles}]`)
                    notify(`${label}v${f.versionText}/${f.file} [${doneFiles}/${totalFiles}]`, { done: doneFiles, total: totalFiles })
                }
            }

            if (activeVersion) {
                await finishActive(activeVersion)
                console.log(clc.blue("[Version]"), `finish ${label}v${activeVersion.major}.${activeVersion.minor}.${activeVersion.patch}`)
            }

            await runDir("Post", resolve(systemDir(system), "_post"), client)
        }

        await client.query("COMMIT")
        console.log(clc.green("[Migrate] done"))
        notify("[Migrate] done")
    } catch (e) {
        console.error(clc.red("[Migrate] error; rolling back"), e)
        try { await client.query("ROLLBACK") } catch {}
        throw e
    } finally {
        if (!injected) {
            await client.end()
        }
    }
}

export const Migrate = main

// --- Upgrading as the admin user (--su-user of the CLI) and tenants -----------------------------

const USAGE = "Usage: node migrate.js [--su-user <admin user> [--su-password <password>]] (in development: npx tsx src/migrate.ts …). For servers.yaml tenants: kazamap-tile migrate --tenant <name>"

/** The version check state as text. For a mismatch on a track other than v0, the track is added. */
const statusText = (check: DbVersionCheck): string =>
    check.status === "ok" || !check.system || check.system === BASE_SYSTEM ? check.status : `${check.status}, ${check.system}`

/** Whether the current tenant is default (db.yaml). Messages for default stay as before (node migrate.js). */
const inDefaultTenant = (): boolean => (CurrentTenant() ?? DEFAULT_TENANT) === DEFAULT_TENANT

/** Where the config lives, for messages. default is db.yaml; a tenant is that tenant in servers.yaml. */
const configLabel = (): string => inDefaultTenant() ? "db.yaml" : `${CurrentTenant()} in servers.yaml`

/** The upgrade command, for guidance. default keeps node migrate.js as before; a tenant uses kazamap-tile. */
export const UpgradeCommand = ({ server = false }: { server?: boolean } = {}): string =>
    inDefaultTenant() && !server
        ? "node migrate.js --su-user <admin user>"
        : `kazamap-tile migrate${inDefaultTenant() ? "" : ` --tenant ${CurrentTenant()}`}${server ? " --server" : ""} --su-user <admin user>`

/** Explanation when the pre-upgrade check stops (per reason of PrepareOwnerUpgrade and PrepareOwnerRole). */
const upgradeErrorMessage = (reason: OwnerUpgradeError | OwnerRoleError, { suUser, role, schema }: { suUser: string, role: string, schema: string }): string => ({
    db_schema_not_found: `schema ${schema} not found (setup not done yet, or system_schema in ${configLabel()} is wrong)`,
    db_schema_owner_mismatch: `schema ${schema} is not owned by the system_role (${role}) in ${configLabel()}`,
    db_owner_role_cannot_set: `${suUser} cannot SET ROLE ${role}. An administrator must run GRANT ${role} TO ${suUser} (on PostgreSQL 16+, also WITH SET TRUE)`,
    db_owner_role_not_allowed: `${role} cannot be the owner role (it can log in, has privileges such as CREATEROLE, is a member of other roles, owns objects outside the kazamap schemas, or is the admin user or the connection user itself). Use a different name for system_role in ${configLabel()}`,
    db_owner_role_error: `failed to prepare the owner role ${role} (e.g. the connection user does not exist, or the admin user cannot change its login and password; see the log above)`,
} satisfies Record<OwnerUpgradeError | OwnerRoleError, string>)[reason]

/**
 * The owner role (system_role in db.yaml) when the admin user and the regular user are separated, otherwise undefined.
 * The same judgement as ownerMode of InitialDB (system_role is set and the schema is not public). Used by the upgrade CLI, the decision not to run at startup, and the 503 guidance.
 */
export const OwnerModeRole = (): string | undefined => {
    // The current context's config (default is db.yaml; in the 503 guidance of /v1/:tenant it is that tenant's)
    const role = GetSystemRole()
    const schema = GetSystemSchemaName()
    return role && schema && schema.toLowerCase() !== "public" ? role : undefined
}

/**
 * Upgrades the version as the admin user. The destination is the current tenant's context (default is db.yaml) with only the user replaced by the admin user (the password comes from the argument, PGPASSWORD, .pgpass, then a prompt; SuPassword).
 * With the admin user and regular user separated (system_role is set and the schema is not public; the same judgement as ownerMode of InitialDB),
 * it checks the schema owner and whether SET ROLE is possible, adds extensions (PrepareOwnerUpgrade), and runs with SET ROLE system_role (so what is created is owned by system_role).
 * Without separation it runs as the admin user as is. server: also runs the server track (as the admin user). A failure throws (migrate has rolled back).
 */
const migrateAsSuUser = async (suUser: string, suPassword?: string, { server = false }: { server?: boolean } = {}): Promise<void> => {
    if (!ValidConfig()) { throw new Error("DB_CONFIG_FILE_NOT_FOUND") }
    // The regular user is a member of system_role, so it can SET ROLE and would pass if the extensions were installed. Upgrading is for an administrator
    if (suUser === GetConnectionUser()) { throw new Error(`SU_USER_IS_APP_USER: ${suUser} is the regular user in ${configLabel()}. Specify an admin user (setups without a separate admin user are upgraded automatically at startup)`) }
    const schema = GetSystemSchemaName()
    if (!schema) { throw new Error("system_schema_not_defined") }
    const prefix = GetSystemPrefix() ?? ""
    const role = OwnerModeRole()

    const client = await GetClient(undefined, false, { userSearchPath: true, connection: { user: suUser, password: SuPassword(suPassword) } })
    try {
        const upgraded = await UpgradeWithClient(client, { role, schema, prefix, label: suUser, server })
        if (!upgraded.ok) { throw new Error(`${upgraded.reason}: ${upgradeErrorMessage(upgraded.reason, { suUser, role: role!, schema })}`) }
    } finally {
        await client.end()
    }
}

/**
 * Upgrades the version over the given connection (one whose search_path was not changed). The same as UpgradeWithClient of api/src/migrate.ts. Used by the upgrade CLI and
 * by PUT /setup when the DB destination is changed. With role, it runs PrepareOwnerUpgrade (including the dedicated cache table schema) then runs with SET ROLE role.
 * server: after the version tracks, runs the server track as the admin user (the record is written to role's table as role).
 * If the pre-check stops it, returns { ok: false, reason }; a migrate failure throws.
 */
export const UpgradeWithClient = async (
    client: pg.Client,
    { role, schema, prefix, label, server = false }: { role?: string, schema: string, prefix: string, label?: string, server?: boolean },
): Promise<{ ok: true, before: DbVersionCheck, after: DbVersionCheck } | { ok: false, reason: OwnerUpgradeError }> => {
    const who = label ?? "the connection user"
    const before = await CheckDbVersionAt(client, schema, prefix)
    const migrate = () => main({ client })
    if (role) {
        const prepared = await PrepareOwnerUpgrade(client, { role, schema, extraSchemas: [TileCacheSchemaName(schema)] })
        if (!prepared.ok) { return prepared }
        console.log(clc.blue("[Migrate]"), `running as ${who} with SET ROLE ${role} (schema ${schema})`)
        await WithOwnerRole(client, role, migrate)
    } else {
        console.log(clc.yellow("[Migrate]"), `${configLabel()} has no system_role (admin and regular users are not separated); running as ${who} (created objects are owned by ${who})`)
        await migrate()
    }
    if (server) {
        console.log(clc.blue("[Migrate]"), `running the server system (migrate/${SERVER_SYSTEM}/) as ${who}`)
        await main({ client, systems: [SERVER_SYSTEM], recordAs: role })
    }
    const after = await CheckDbVersionAt(client, schema, prefix)
    console.log(clc.green("[Migrate]"), `version: ${before.db ?? "none"} → ${after.db ?? "none"} (${statusText(after)})`)
    return { ok: true, before, after }
}

/**
 * In the automatic startup migrate (without --su-user), a separated setup does not run it.
 * Running as the regular user would make that user the owner of newly created objects (ownership would scatter), and adding extensions may need administrator privileges.
 * If the version is old, DbVersionGateway returns 503 with guidance that an administrator upgrades with --su-user. The version is only read (the regular user can read it).
 */
const skipStartupMigrate = async (role: string): Promise<void> => {
    let check: DbVersionCheck | undefined
    let checkError: unknown
    try {
        check = await CheckDbVersion()
    } catch (e) {
        checkError = e
    }
    // If the tenant's schema does not exist yet, guide to the server migrate (tenant setup) rather than a version upgrade
    const howTo = check?.status === "uninitialized" && !inDefaultTenant()
        ? `The tile-server schema does not exist yet; an administrator sets it up with kazamap-tile tenant setup ${CurrentTenant()} --su-user <admin user>`
        : `An administrator upgrades the version with ${UpgradeCommand()}`
    console.log(clc.yellow("[Migrate]"), `admin and regular users are separated (system_role: ${role}), so the startup migrate is skipped. ${howTo}`)
    if (check) {
        console.log(clc.yellow("[Migrate]"), `version: DB ${check.db ?? "none"} / migrate/ ${check.api ?? "none"} (${statusText(check)})`)
    } else {
        console.warn(clc.yellow("[Migrate]"), "could not check the version", (checkError as Error)?.message ?? checkError)
    }
}

/**
 * The command an administrator runs when the version does not match (for the startup log and the guidance of kazamap-tile config check; call it inside the current tenant's context).
 * Null when there is nothing to run (the DB is newer, a half-finished row, or default not yet set up = setup through the webui).
 */
export const DbVersionFixCommand = (check: DbVersionCheck): string | null => {
    if (check.status === "uninitialized") { return inDefaultTenant() ? null : `kazamap-tile tenant setup ${CurrentTenant()} [--su-user <admin user>]` }
    if (check.status !== "outdated") { return null }
    if (check.system === SERVER_SYSTEM) { return UpgradeCommand({ server: true }) }
    if (OwnerModeRole()) { return UpgradeCommand() }
    return inDefaultTenant() ? "node migrate.js" : `kazamap-tile migrate --tenant ${CurrentTenant()}`
}

export type MigrateTargetOptions = { suUser?: string, suPassword?: string, server?: boolean }

/** Upgrades the current tenant's version (the startup automatic migrate and the CLI migrate). Without --su-user it runs as the connection user (a separated setup does not run). */
const migrateCurrent = async ({ suUser, suPassword, server = false }: MigrateTargetOptions): Promise<void> => {
    if (suUser === undefined) {
        // The server track needs an admin user
        if (server) { throw new Error("SU_USER_REQUIRED: --server requires --su-user <admin user>") }
        const role = OwnerModeRole()
        return role ? skipStartupMigrate(role) : main()
    }
    return migrateAsSuUser(suUser, suPassword, { server })
}

/**
 * SECURITY (tenant isolation): upgrades the tenants (including default) in order. If one fails, the others continue (the failure is logged). Returns true if all succeeded.
 * Each runs inside its own tenant context (RunInTenant), so the destination, schema and system_role are that tenant's own. When changing: keep every step inside RunInTenant.
 */
export const MigrateTenants = async (tenants: string[], options: MigrateTargetOptions = {}): Promise<boolean> => {
    let ok = true
    for (const tenant of tenants) {
        if (tenants.length > 1 || tenant !== DEFAULT_TENANT) {
            console.log(clc.blue("[Migrate]"), tenant === DEFAULT_TENANT ? "default (db.yaml)" : `tenant ${tenant} (servers.yaml)`)
        }
        try {
            await RunInTenant(tenant, () => migrateCurrent(options))
        } catch (e) {
            ok = false
            const message = e instanceof Error ? e.message : String(e)
            console.error(clc.red("[Migrate] failed"), tenant === DEFAULT_TENANT ? message : `${tenant}: ${message}`)
            // Where the fix is described in the guide (so people, and AIs reading the output, can trace from the code to the section)
            const hint = GuideHintLine(message, { upgrade: true })
            if (hint) { console.error(clc.yellow("[Migrate]"), hint) }
        }
    }
    return ok
}

/**
 * SECURITY (granting privileges): the login of the connection user and render user, and the render user's privileges (`tenant setup` and `tenant grant`). It runs on the admin user's connection,
 * inside the caller's transaction. Without a render user (db.render) it grants only CONNECT.
 * - If the render user does not exist it is created (only when create is set, using the SCRAM verifier of the password in servers.yaml). If it already exists, LOGIN and the password
 *   are re-applied only when create is set (a role created by hand and left NOLOGIN stopped the reload check). Other attributes are not changed.
 * - With role_mode: ignore, the render user may create tables in the cache schema, and gets SELECT on render_select of servers.yaml.
 * - CONNECT on the database goes to the connection user and the render user (so they can connect even to a DB where it was revoked from PUBLIC).
 * It only adds and never takes away (what was removed from render_select is revoked by an administrator).
 */
const prepareLogins = async (client: pg.Client, schema: string, { create, label, onMissingSelect }: { create: boolean, label: string, onMissingSelect?: MissingSelectHandler }): Promise<void> => {
    const user = GetConnectionUser()
    const render = RenderConnectionUser()
    if (render) {
        const tenant = CurrentTenant()
        const listed = !tenant || tenant === DEFAULT_TENANT ? [] : LoadServers({ quiet: true }).get(tenant)?.renderSelect ?? []
        let select = listed
        const prepare = () => PrepareRenderRole(client, {
            user, render, select,
            createPassword: create ? LoginPasswordsForSetup().render : undefined,
            resetPassword: create,
            cacheSchema: GetRoleMode() === "ignore" ? TileCacheSchemaName(schema) : undefined,
        })
        let prepared = await prepare()
        // tenant move: show what is missing and ask whether to continue; if so, grant only what exists (render_select in servers.yaml is not rewritten).
        // PrepareRenderRole returns without changing anything when something is missing, so it is run once more.
        if (!prepared.ok && prepared.reason === "db_render_select_not_found" && onMissingSelect && await onMissingSelect(prepared.missing)) {
            const missing = prepared.missing
            select = listed.filter(r => !missing.includes(r))
            prepared = await prepare()
            if (prepared.ok) { console.warn(clc.yellow(label), `render_select: not granted (missing in this DB): ${missing.join(", ")}`) }
        }
        if (!prepared.ok) {
            throw new Error(prepared.reason === "db_render_user_not_found"
                ? `${prepared.reason}: the render user ${render} does not exist (kazamap-tile tenant setup creates it when db.render.password is set)`
                : prepared.reason === "db_render_user_not_allowed"
                    ? `${prepared.reason}: the render user ${render} in ${configLabel()} is a privileged role (superuser, CREATEROLE, BYPASSRLS, REPLICATION, pg_*, the admin user or the connection user itself); granted nothing. Use a role that owns nothing and has no special attributes`
                    : `${prepared.reason}: render_select in ${configLabel()} has relations that do not exist: ${prepared.missing.join(", ")}`)
        }
        console.log(clc.blue(label), `render user ${render}${prepared.created ? " (created)" : prepared.reset ? " (login and password reset)" : ""}: ${_.isEmpty(select) ? "no render_select" : `SELECT on ${select.length} relation(s)`}${GetRoleMode() === "ignore" ? `, cache tables in ${TileCacheSchemaName(schema)}` : ""}`)
        if (!_.isEmpty(prepared.invokerViews)) {
            console.warn(clc.yellow(label), `security_invoker views (the render user also needs SELECT on the tables they read): ${prepared.invokerViews.join(", ")}`)
        }
    }
    const { rows: [{ db }] } = await client.query<{ db: string }>("SELECT current_database() AS db")
    await client.query(`GRANT CONNECT ON DATABASE ${escapeIdentifier(db)} TO ${_.compact([user, render]).map(u => escapeIdentifier(u)).join(", ")}`)
}

/**
 * SECURITY (granting privileges): the server migrate of a tenant (`kazamap-tile tenant setup <name>`). Call it inside the current tenant's context.
 * In the same form as POST /setup of default (initializeSchema in manager/setup.ts), it prepares tile-server's schema and runs the version tracks and the server track.
 * - Separated setup (system_role in the db of servers.yaml): as the admin user (suUser) it prepares the owner role, schemas (including the dedicated cache schema), extensions and membership
 *   (PrepareOwnerRole), then runs the version tracks with SET ROLE. It stops if the schema is owned by another role (servers.yaml is not rewritten, so it is not reused).
 * - Not separated (no system_role): runs as the connection user itself (0-initial.sql creates the schema and extensions; the same as POST /setup without su_user).
 *   It stops if the admin user is a different user (the objects would be owned by the admin user and the connection user could not write).
 * It may be run any number of times (what exists is not created or run again). There is nothing to drop on failure.
 * onMissingSelect (tenant move): if render_select names something that does not exist, it asks before stopping (inside the admin user's transaction; nothing changes if the user does not continue).
 */
/** Whether to continue when render_select names relations missing in the new DB (true grants only what exists and continues). */
export type MissingSelectHandler = (missing: string[]) => Promise<boolean>

export const SetupCurrentTenant = async ({ suUser, suPassword, onMissingSelect }: { suUser?: string, suPassword?: string, onMissingSelect?: MissingSelectHandler }): Promise<DbVersionCheck> => {
    if (!ValidConfig()) { throw new Error("DB_CONFIG_FILE_NOT_FOUND") }
    const user = GetConnectionUser()
    const schema = GetSystemSchemaName()
    if (!schema) { throw new Error("system_schema_not_defined") }
    const prefix = GetSystemPrefix() ?? ""
    const role = OwnerModeRole()
    if (role) {
        if (suUser === undefined) { throw new Error(`SU_USER_REQUIRED: ${configLabel()} has system_role (${role}), so an admin user (--su-user) is required`) }
        if (suUser === user) { throw new Error(`SU_USER_IS_APP_USER: ${suUser} is the regular user in ${configLabel()}. Specify an admin user`) }
    } else if (suUser !== undefined && suUser !== user) {
        throw new Error(`SYSTEM_ROLE_REQUIRED: to separate the admin user (${suUser}) from the connection user (${user}), set system_role (the owner role, e.g. ${schema}) in the db section of ${configLabel()}. Otherwise remove --su-user`)
    }

    // If another tenant wrote the same role of the same cluster with a different password, stop before re-applying it (the other tenants would stop connecting)
    const tenant = CurrentTenant()
    const conflicts = role && tenant ? LoginPasswordConflicts(tenant) : []
    if (!_.isEmpty(conflicts)) {
        throw new Error(`db_login_password_conflict: ${conflicts.map(c => `${c.role} is also used by ${c.tenants.join(", ")} with a different password`).join("; ")} in ${configLabel()}. `
            + "tenant setup sets the password in servers.yaml on existing users, so the other tenants would stop connecting. Use a different user per tenant, or write the same password")
    }
    const client = await GetClient(undefined, false, { userSearchPath: true, ...(role ? { connection: { user: suUser, password: SuPassword(suPassword) } } : {}) })
    try {
        if (role) {
            await client.query("BEGIN")
            try {
                // If the connection user does not exist, create it with the password from servers.yaml. If it already exists, re-apply LOGIN and the password.
                // A privileged role is not re-applied and stops instead (so a mistake such as writing the admin user as user in servers.yaml does not change that user's password; a person fixes it).
                const userPassword = LoginPasswordsForSetup().user
                // The admin user itself also stops it (same as the render user check; a name match is also stopped by SU_USER_IS_APP_USER above)
                const { rows: [found] } = await client.query<{ strong: boolean }>(
                    `SELECT rolsuper OR rolcreaterole OR rolbypassrls OR rolreplication OR rolname = current_user AS strong FROM pg_catalog.pg_roles WHERE rolname = $1`, [user])
                if (found?.strong) {
                    throw new Error(`db_user_not_allowed: the connection user ${user} in ${configLabel()} is a privileged role (superuser, CREATEROLE, BYPASSRLS or REPLICATION) or the admin user itself; not changing its login or password. Remove those attributes by hand or use another user`)
                }
                const prepared = await PrepareOwnerRole(client, {
                    role, schema, user, extraSchemas: [TileCacheSchemaName(schema)], createUserPassword: userPassword, resetUserPassword: true,
                })
                if (!prepared.ok) { throw new Error(`${prepared.reason}: ${upgradeErrorMessage(prepared.reason, { suUser: suUser!, role, schema })}`) }
                const userState = !userPassword ? "" : found ? " (login and password reset)" : " (created)"
                console.log(clc.blue("[Setup]"), `as ${suUser}, prepared schemas ${schema} and ${TileCacheSchemaName(schema)} owned by ${role}, and made ${user}${userState} a member`)
                await prepareLogins(client, schema, { create: true, label: "[Setup]", onMissingSelect })
                await client.query("COMMIT")
            } catch (e) {
                await _.swallow(() => client.query("ROLLBACK"))
                throw e
            }
            await WithOwnerRole(client, role, () => main({ client }))
        } else {
            console.log(clc.yellow("[Setup]"), `${configLabel()} has no system_role (admin and regular users are not separated); running as ${user}`)
            await main({ client })
        }
        await main({ client, systems: [SERVER_SYSTEM], recordAs: role })
        const after = await CheckDbVersionAt(client, schema, prefix)
        console.log(clc.green("[Setup]"), `version: ${after.db ?? "none"} (${statusText(after)})`)
        return after
    } finally {
        await client.end()
    }
}

/**
 * Re-applies only the render user's privileges (`kazamap-tile tenant grant <name>`). Run it when users recreated tables or views and the GRANTs were lost.
 * It runs as the admin user and does not create roles or schemas (it stops if they are missing: run tenant setup first). It may be run any number of times.
 */
export const GrantCurrentTenant = async ({ suUser, suPassword }: { suUser: string, suPassword?: string }): Promise<void> => {
    if (!ValidConfig()) { throw new Error("DB_CONFIG_FILE_NOT_FOUND") }
    const schema = GetSystemSchemaName()
    if (!schema) { throw new Error("system_schema_not_defined") }
    if (suUser === GetConnectionUser()) { throw new Error(`SU_USER_IS_APP_USER: ${suUser} is the regular user in ${configLabel()}. Specify an admin user`) }
    if (!RenderConnectionUser()) { throw new Error(`RENDER_NOT_DEFINED: ${configLabel()} has no db.render`) }
    const client = await GetClient(undefined, false, { userSearchPath: true, connection: { user: suUser, password: SuPassword(suPassword) } })
    try {
        await client.query("BEGIN")
        try {
            await prepareLogins(client, schema, { create: false, label: "[Grant]" })
            await client.query("COMMIT")
        } catch (e) {
            await _.swallow(() => client.query("ROLLBACK"))
            throw e
        }
    } finally {
        await client.end()
    }
}

/**
 * Entry point of the CLI (docker-entrypoint.sh runs it at every start). It accepts only --su-user and --su-password (anything else is rejected with a usage error).
 * Without --su-user, it runs default (if db.yaml exists) and each tenant of servers.yaml (those without errors) as the connection user (the automatic startup migrate; a separated setup does not run).
 * --su-user applies only to default (as before). Upgrading a tenant as its admin user, and the server track, are done with kazamap-tile migrate (src/cli.ts).
 */
/** Seconds to wait for a connection in the per-start migrate (when the db has no connection_timeout_sec). Changeable with TILE_MIGRATE_CONNECT_TIMEOUT_SEC (default 10). */
const migrateConnectTimeoutSec = (): number => {
    const sec = Number(_.trim(process.env.TILE_MIGRATE_CONNECT_TIMEOUT_SEC) || 10)
    return Number.isFinite(sec) && sec > 0 ? sec : 10
}

const cli = async (): Promise<void> => {
    let suUser: string | undefined
    let suPassword: string | undefined
    try {
        const { values } = parseArgs({ args: process.argv.slice(2), options: { "su-user": { type: "string" }, "su-password": { type: "string" } }, strict: true, allowPositionals: false })
        suUser = values["su-user"]
        suPassword = values["su-password"]
    } catch (e) {
        console.error(clc.red("[Migrate]"), (e as Error).message)
        console.error(USAGE)
        process.exit(1)
    }
    // Do not let an unreachable tenant block the whole startup (if the db of db.yaml or servers.yaml has no connection_timeout_sec, TILE_MIGRATE_CONNECT_TIMEOUT_SEC applies; default 10 seconds)
    SetDefaultConnectionTimeoutSec(migrateConnectTimeoutSec())
    // tile-server only: create db.yaml from DATABASE_URL (first, so db.yaml shows whether the setup is separated).
    // redis.yaml is not created (migrate does not use Redis; app.ts creates it at startup).
    BootstrapConfig({ redis: false })
    // Register the tenants' contexts (logs are printed when app starts, so none here)
    LoadServers({ quiet: true })
    const hasDefault = !!ConfigGet("db")
    if (suUser === undefined) {
        if (suPassword !== undefined) {
            console.error(clc.red("[Migrate]"), "--su-password requires --su-user")
            process.exit(1)
        }
        // The destination is db.yaml. Even without DATABASE_URL, it runs if a db.yaml written by the webui setup (POST /setup) exists
        const targets = [...(hasDefault ? [DEFAULT_TENANT] : []), ...ServedTenants()]
        if (targets.length === 0) {
            console.log(clc.yellow("[Migrate] no db.yaml (DATABASE_URL is not set either); skipping"))
            return
        }
        // Nothing runs this migrate again, so do not miss a database that is starting together with the tile-server.
        // Only for default: a tenant's database that is down must not hold up the startup of the others
        if (hasDefault && !OwnerModeRole()) {
            await WaitForDb({
                connect: async () => { await (await GetClient()).end() },
                onWait: code => console.log(clc.yellow("[Migrate]"), `the database does not accept connections yet (${code}); waiting up to ${DB_WAIT_SEC} seconds`),
            })
        }
        if (!await MigrateTenants(targets)) { process.exit(1) }
        return
    }
    if (!suUser.trim()) {
        console.error(clc.red("[Migrate]"), "--su-user needs an admin user name")
        process.exit(1)
    }
    if (!hasDefault) {
        console.error(clc.red("[Migrate] failed"), "DB_CONFIG_FILE_NOT_FOUND")
        process.exit(1)
    }
    if (!await MigrateTenants([DEFAULT_TENANT], { suUser, suPassword })) { process.exit(1) }
}

// Run standalone only when executed directly (this path is not taken when another module
// imports it and calls `Migrate({client, ...})`). It uses the same fallback pattern as currentDir so that it works both on the tsx ESM path and in the
// dist/migrate.js bundled to CJS by esbuild.
//
// Note: `require.main === module` cannot be used. Because `manager/setup.ts` (for POST /setup)
// imports and uses `Migrate()`, when esbuild bundles src/app.ts this whole file (including this check) is pulled into dist/app.js.
// esbuild's CJS output treats the whole bundle as a single CommonJS module, so `require.main === module`
// answers "was dist/app.js started directly", and merely running `node app.js` fired the migrate
// main() by mistake and exited at once (a real bug, confirmed on a real machine). Deciding by file name
// keeps it from firing by mistake even in this pulled-in bundle.
const isDirectlyExecuted = ((): boolean => {
    try {
        return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? "")
    } catch {
        return basename(process.argv[1] ?? "") === "migrate.js"
    }
})()
if (isDirectlyExecuted) {
    // Close the pool when done (the version check of a separated setup uses the pool, and if it is not closed the process does not end until the idle timeout and startup is delayed)
    cli().then(() => DBClose()).catch(e => {
        console.error(clc.red("[Migrate] failed"), e)
        process.exit(1)
    })
}
