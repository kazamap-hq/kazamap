import dotenv from "dotenv"
import dayjs from "dayjs"
import utc from "dayjs/plugin/utc.js"
import timezone from "dayjs/plugin/timezone.js"
import { existsSync, readdirSync, statSync, readFileSync } from "node:fs"
import path, { resolve, extname, basename, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import pg, { escapeIdentifier } from "pg"
import { ParseDbUrl } from "kazamap-shared/setup/connection"
import semver from "semver"
import clc from "cli-color"
import _ from "ansuko"
import * as yaml from "js-yaml"
import { getBaseDir } from "kazamap-shared/node-util"
import { AnyObject, DBOptions } from "kazamap-shared/types"
import type { DbVersionStatus } from "kazamap-shared/types/setup"
import { ExpandSchema, First, GetClient, GetSystemPrefix, GetSystemSchemaName, Query } from "kazamap-shared/helpers/db"
import { DB_WAIT_SEC, WaitForDb } from "kazamap-shared/helpers/db_wait"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { BUILTIN_DB_EXTENSIONS, PrepareOwnerUpgrade, WithOwnerRole, type OwnerUpgradeError } from "kazamap-shared/helpers/owner_role"
import { SuPassword } from "kazamap-shared/helpers/su_password"
import { GuideHintLine } from "kazamap-shared/helpers/guide_refs"
import { SyncRegionMasters } from "@src/manager/region_masters"
import { UseAppRegions } from "@src/manager/regions"

dotenv.config({ quiet: true })
dayjs.extend(utc)
dayjs.extend(timezone)
dayjs.tz.setDefault(process.env.TIMEZONE ?? "UTC")

// The database migration runner for the api schema (the migrate/ directory): version checks, running version files in order,
// the upgrade CLI (--su-user) and the automatic migrate at startup.
/**
 * Options for running Migrate.
 * - client: injects a connected pg.Client (for calls from InitialDB).
 *   When injected, this function handles BEGIN to COMMIT/ROLLBACK but does not call client.end() (disconnect) or
 *   process.exit() (the caller disconnects and exits, so it can keep using the same client).
 *   When omitted, it creates its own client from db.yaml and behaves like the CLI (process.exit(1) on failure).
 * - onProgress: receives progress messages (nothing when omitted).
 */
export type MigrateOptions = {
    client?: pg.Client
    onProgress?: (message: string) => void
}

// --- migrate dir ------------------------------------------------------
// NOTE: checking that db.yaml exists is done in main(), not at module load. This file is imported by setup/db.ts,
//       so throwing here would crash the app at startup before setup.

// In esbuild's CJS output (dist/migrate.js, dist/app.js) import.meta is {} and dirname is undefined.
// Then look from cwd (the runtime cwd is /app, where dist's package.json is; same as manager/ingest/duckdb.ts)
const baseDir = getBaseDir(import.meta.dirname ?? process.cwd())
if (!baseDir) {
    throw new Error(_.jsonStringify({
        position: "DB_MIGRATE",
        reason: "base_dir_not_found",
    }))
}
// From dist/migrate.js, __dirname = dist/  -> look at ../migrate
// From src/migrate.ts,  __dirname = src/   -> look at ../migrate
const migrateDir = path.resolve(baseDir, "migrate")

// --- versions ---------------------------------------------------------

type VersionRow = { major: number; minor: number; patch: number; version: string }

const getCurrentVersion = async (client: pg.Client | undefined, dbVersionTable: string): Promise<VersionRow | null> => {

    // The db_versions table is not created here (0-initial.sql creates it).
    // If it does not exist yet, nothing has been applied (below v0.0.0), so return null.
    const reg = await First<{ oid: string | null }>(
        `SELECT to_regclass($1) AS oid`, dbVersionTable, client
    )
    if (!reg?.oid) { return null }

    const lastVersion = await First(`
    SELECT * FROM ${dbVersionTable}
    ORDER BY major DESC, minor DESC, patch DESC
    LIMIT 1
    `, undefined, client)

    if (!lastVersion) { return null }
    // The version column is not filled on INSERT, so the semver string for comparison is
    // built from major/minor/patch (keeps the semver comparison in collectVersionFiles from failing on null).
    return {
        major: lastVersion.major,
        minor: lastVersion.minor,
        patch: lastVersion.patch,
        version: `${lastVersion.major}.${lastVersion.minor}.${lastVersion.patch}`,
    } satisfies VersionRow
}


/** The newest version in migrate/ (the highest database version this api handles). null without version directories */
const latestAvailableVersion = (): string | null =>
    readdirSync(migrateDir)
        .map(entry => entry.match(/^v(\d+)\.(\d+)\.(\d+)/))
        .filter(m => !!m)
        .map(m => `${m![1]}.${m![2]}.${m![3]}`)
        .sort(semver.compare)
        .at(-1) ?? null

/**
 * How the database version relates to this api (the newest version in migrate/)
 * - ok: equal
 * - uninitialized: no db_versions (nothing applied yet)
 * - outdated: the database is older (migrate needed)
 * - too_new: the database is newer (an old image connected to a newer database, ...). There is no downgrade, so it is left alone.
 *   Without this check, migrate would succeed with "0 files to run"
 * - incomplete: rows without finished_at remain (stopped midway, run by hand).
 *   migrate is one transaction so they normally do not remain, but if they do the version cannot be trusted
 */
export type { DbVersionStatus } from "kazamap-shared/types/setup"
export type DbVersionCheck = { status: DbVersionStatus, db: string | null, api: string | null }

/** Statuses that stop migrate, with their reason (returned as is in the setup and startup check responses) */
export const DB_VERSION_BLOCKING_REASONS = {
    too_new: "db_version_too_new",
    incomplete: "db_version_incomplete",
} as const satisfies Partial<Record<DbVersionStatus, string>>
type DbVersionBlockingReasonCode = typeof DB_VERSION_BLOCKING_REASONS[keyof typeof DB_VERSION_BLOCKING_REASONS]

/** The reason for a stopping status, null otherwise (the stopping statuses are the set in DB_VERSION_BLOCKING_REASONS) */
export const DbVersionBlockingReason = (status: DbVersionStatus): DbVersionBlockingReasonCode | null =>
    status in DB_VERSION_BLOCKING_REASONS ? DB_VERSION_BLOCKING_REASONS[status as keyof typeof DB_VERSION_BLOCKING_REASONS] : null

export class MigrateVersionError extends Error {
    constructor(
        public readonly reason: DbVersionBlockingReasonCode,
        public readonly dbVersion: string | null,
        public readonly apiVersion: string | null,
    ) {
        super(_.jsonStringify({ position: "DB_MIGRATE", reason, dbVersion, apiVersion }))
    }
}

const dbVersionTableOf = (schemaName: string, prefix: string) =>
    `${escapeIdentifier(schemaName)}.${escapeIdentifier(prefix + "db_versions")}`

const judgeVersion = async (dbVersionTable: string, currentVersion: VersionRow | null, client?: pg.Client): Promise<DbVersionCheck> => {
    const api = latestAvailableVersion()
    if (!currentVersion) { return { status: "uninitialized", db: null, api } }
    const db = currentVersion.version
    if (!api || semver.gt(db, api)) { return { status: "too_new", db, api } }
    const incomplete = await First<{ major: number, minor: number, patch: number }>(
        `SELECT major, minor, patch FROM ${dbVersionTable} WHERE finished_at IS NULL LIMIT 1`, undefined, client
    )
    if (incomplete) { return { status: "incomplete", db: `${incomplete.major}.${incomplete.minor}.${incomplete.patch}`, api } }
    if (semver.lt(db, api)) { return { status: "outdated", db, api } }
    return { status: "ok", db, api }
}

const assertMigratable = async (client: pg.Client, dbVersionTable: string, currentVersion: VersionRow | null): Promise<void> => {
    const check = await judgeVersion(dbVersionTable, currentVersion, client)
    const reason = DbVersionBlockingReason(check.status)
    if (reason) { throw new MigrateVersionError(reason, check.db, check.api) }
}

/**
 * For the checks at startup and per request (gateway/db_version.ts). Only reads db_versions with the runtime connection
 * (the db.yaml user) and writes nothing. Throws when it cannot connect or system_schema is missing (the caller treats it as "cannot tell")
 */
export const CheckDbVersion = async (): Promise<DbVersionCheck> => {
    const schemaName = GetSystemSchemaName() ?? process.env.KAZAMAP_SCHEMA
    if (!schemaName) { throw new Error("system_schema_not_defined") }
    const dbVersionTable = dbVersionTableOf(schemaName, GetSystemPrefix() ?? "")
    return judgeVersion(dbVersionTable, await getCurrentVersion(undefined, dbVersionTable))
}

/**
 * Checks the version in db_versions of the given schema and prefix with the given connection (inspect_db of setup). Read only.
 * SECURITY (identifiers): pass schemaName and prefix as read from the catalog (dbVersionTableOf escapes the identifiers)
 */
export const CheckDbVersionAt = async (client: pg.Client, schemaName: string, prefix: string): Promise<DbVersionCheck> => {
    const dbVersionTable = dbVersionTableOf(schemaName, prefix)
    return judgeVersion(dbVersionTable, await getCurrentVersion(client, dbVersionTable), client)
}


// --- listing the files to run -----------------------------------------

type MigrateFile = {
    path: string
    ext: string
    file: string
    version: { major: number; minor: number; patch: number }
    versionText: string
}

const collectVersionFiles = (currentVersion: VersionRow | null): AnyObject<MigrateFile[]> => {
    if (!statSync(migrateDir).isDirectory()) {
        throw new Error(`migrate directory not found: ${migrateDir}`)
    }

    const result: AnyObject<MigrateFile[]> = {}

    for (const entry of readdirSync(migrateDir)) {
        const match = entry.match(/^v(\d+)\.(\d+)\.(\d+)/)
        if (!match) continue

        const entryVersion = `${match[1]}.${match[2]}.${match[3]}`
        if (currentVersion && semver.lte(entryVersion, currentVersion.version)) continue

        const version = { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
        const versionText = entryVersion
        const entryPath = resolve(migrateDir, entry)

        if (statSync(entryPath).isDirectory()) {
            const rootFiles = readdirSync(entryPath)
                .filter(f => [".js", ".mjs", ".sql"].includes(extname(f)))
                .sort((a, b) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }))
                .map(f => ({ path: resolve(entryPath, f), ext: extname(f), file: f, version, versionText }))

            const dataDir = resolve(entryPath, "data")
            const dataFiles = existsSync(dataDir) && statSync(dataDir).isDirectory()
                ? readdirSync(dataDir)
                    .filter(f => [".js", ".mjs", ".sql"].includes(extname(f)))
                    .sort((a, b) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }))
                    .map(f => ({ path: resolve(dataDir, f), ext: extname(f), file: f, version, versionText }))
                : []

            result[entry] = [...rootFiles, ...dataFiles]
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
        // $T{} / ${schema} / ${prefix} are expanded by the shared ExpandSchema (same rules as runtime queries).
        // ${timezone} embeds a value, not an identifier, so it is expanded here separately.
        const sql = ExpandSchema(readFileSync(filePath, "utf-8"))
            .replace(/\$\{timezone\}/g, process.env.TIMEZONE ?? "UTC")
        await client.query(sql)
    } else {
        // .js / .mjs: by convention, handler(env, client) is called
        const mod = await import(filePath)
        const ok = await Promise.resolve(mod.handler(process.env, client))
        if (!ok) throw new Error(`[${basename(filePath)}] handler returned false`)
    }
}

// --- main -------------------------------------------------------------

const main = async (opts?: MigrateOptions): Promise<void> => {
    const injected = opts?.client
    const notify = (message: string): void => { opts?.onProgress?.(message) }

    // Precondition checks only when standalone (CLI). When injected, the caller has prepared db.yaml and the connection.
    // The connection comes from db.yaml only (the DATABASE_URL / DATABASE_HOST environment variables are not read; skipping
    // without them would make both the automatic migrate at startup (docker-entrypoint.sh) and the CLI do nothing)
    if (!injected) {
        const dbConfigYamlPath = path.resolve(process.env.CONFIG_DIR!, "db.yaml")
        if (!existsSync(dbConfigYamlPath)) {
            throw new Error("DB_CONFIG_FILE_NOT_FOUND")
        }
    }

    if (!existsSync(migrateDir)) {
        throw new Error(_.jsonStringify({
            position: "DB_MIGRATE",
            reason: "migrate_dir_not_found",
        }))
    }

    // system_schema comes from db.yaml (GetSystemSchemaName). KAZAMAP_SCHEMA is a fallback.
    const schemaName = GetSystemSchemaName() ?? process.env.KAZAMAP_SCHEMA
    if (!schemaName) {
        throw new Error(_.jsonStringify({
            position: "DB_MIGRATE",
            reason: "system_schema_not_defined",
        }))
    }
    // 0-initial.sql creates the version table as $T{db_versions} (= ${schema}.${prefix}db_versions).
    // The runner includes the prefix so it points to the same physical table.
    const prefix = GetSystemPrefix() ?? ""
    const dbVersionTable = dbVersionTableOf(schemaName, prefix)

    // An injected client is connected and outside a transaction, so BEGIN here.
    // Standalone, GetClient(undefined, true) connects and runs BEGIN.
    const client = injected ?? await GetClient(undefined, true, { userSearchPath: true })
    if (!client) {
        throw new Error("DB Client error")
    }
    if (injected) {
        await client.query("BEGIN")
    }
    await Query({ text: `SET SESSION TIME ZONE ${pg.escapeLiteral(process.env.TIMEZONE ?? "UTC")}` }, client)

    try {
        const currentVersion = await getCurrentVersion(client, dbVersionTable)
        await assertMigratable(client, dbVersionTable, currentVersion)
        const versionFiles = collectVersionFiles(currentVersion)
        const keys = Object.keys(versionFiles).sort((a, b) =>
            semver.compare(
                semver.clean(a) ?? a,
                semver.clean(b) ?? b
            )
        )

        if (keys.length === 0) {
            console.log(clc.green("[Migrate] No migrations to apply"))
            await client.query("ROLLBACK")
            return
        }

        // Run _pre first (schema initialization and the like)
        await runDir("Pre", resolve(migrateDir, "_pre"), client)

        const allFiles = keys.flatMap(k => versionFiles[k])
        const totalFiles = allFiles.length
        let doneFiles = 0

        let activeVersion: { major: number; minor: number; patch: number } | null = null

        // 0-initial.sql creates db_versions. During bootstrap (applying v0.0.0) the table does not exist
        // before it is created, so recording is skipped until it exists. Once seen, the check is skipped.
        let versionTableReady = currentVersion !== null
        const record = async (text: string, values?: any[]): Promise<void> => {
            if (!versionTableReady) {
                const reg = await First<{ oid: string | null }>(`SELECT to_regclass($1) AS oid`, dbVersionTable, client)
                versionTableReady = Boolean(reg?.oid)
                if (!versionTableReady) { return }
            }
            await client.query(text, values)
        }

        for (const key of keys) {
            const files = versionFiles[key]
            const { version, versionText } = files[0]

            // Update db_versions when the version changes
            if (
                !activeVersion ||
                activeVersion.major !== version.major ||
                activeVersion.minor !== version.minor ||
                activeVersion.patch !== version.patch
            ) {
                if (activeVersion) {
                    await record(
                        `UPDATE ${dbVersionTable}
                         SET finished_at = clock_timestamp(), status = NULL
                         WHERE finished_at IS NULL AND major=$1 AND minor=$2 AND patch=$3`,
                        [activeVersion.major, activeVersion.minor, activeVersion.patch]
                    )
                }
                await record(
                    `INSERT INTO ${dbVersionTable} (major, minor, patch, started_at)
                     VALUES ($1, $2, $3, clock_timestamp())`,
                    [version.major, version.minor, version.patch]
                )
                activeVersion = version
                console.log(clc.blue(`[Version]`), `start v${versionText}`)
                notify(`start v${versionText}`)
            }

            for (const f of files) {
                const statusLabel = `EXECUTE: v${f.versionText}/${f.file}`
                await record(
                    `UPDATE ${dbVersionTable}
                     SET status = $1
                     WHERE finished_at IS NULL AND major=$2 AND minor=$3 AND patch=$4`,
                    [statusLabel, f.version.major, f.version.minor, f.version.patch]
                )
                console.log(clc.green("[Execute]"), f.file)
                await runFile(f.path, f.ext, client)
                doneFiles++
                console.log(`Progress:[${doneFiles}/${totalFiles}]`)
                notify(`v${f.versionText}/${f.file} [${doneFiles}/${totalFiles}]`)
            }
        }

        // Set finished_at of the last version
        if (activeVersion) {
            await record(
                `UPDATE ${dbVersionTable}
                 SET finished_at = clock_timestamp(), status = NULL
                 WHERE finished_at IS NULL AND major=$1 AND minor=$2 AND patch=$3`,
                [activeVersion.major, activeVersion.minor, activeVersion.patch]
            )
            console.log(clc.blue("[Version]"), `finish v${activeVersion.major}.${activeVersion.minor}.${activeVersion.patch}`)
        }

        // Run _post (materialized views and the like)
        await runDir("Post", resolve(migrateDir, "_post"), client)

        await client.query("COMMIT")
        console.log(clc.green("[Migrate] Done"))
        notify("[Migrate] Done")
    } catch (e) {
        console.error(clc.red("[Migrate] Error, rolling back"), e)
        try { await client.query("ROLLBACK") } catch {}
        // With an injected client, the caller disconnects and exits; propagate the error.
        if (injected) { throw e }
        process.exit(1)
    } finally {
        // An injected client is kept or closed by the caller, so do not disconnect here.
        if (!injected) {
            await client.end()
        }
    }
}

export const Migrate = main

// --- upgrading as the admin user (CLI --su-user) -----------------------

const USAGE = "usage: node migrate.js [--su-user <admin user> [--su-password <password>]] (in development: npx tsx src/migrate.ts …)"

/** Explanations when the pre-upgrade check stops (per PrepareOwnerUpgrade reason) */
const upgradeErrorMessage = (reason: OwnerUpgradeError, { suUser, role, schema }: { suUser: string, role: string, schema: string }): string => ({
    db_schema_not_found: `schema ${schema} does not exist (setup has not run yet, or system_schema in db.yaml is wrong)`,
    db_schema_owner_mismatch: `schema ${schema} is not owned by system_role in db.yaml (${role})`,
    db_owner_role_cannot_set: `${suUser} cannot SET ROLE ${role}. Ask an administrator to run GRANT ${role} TO ${suUser} (with WITH SET TRUE on PostgreSQL 16 or later)`,
} satisfies Record<OwnerUpgradeError, string>)[reason]

/**
 * The owner role (system_role of db.yaml) when the admin user and app user are separate, undefined otherwise.
 * Same check as ownerMode of InitialDB (system_role is set and the schema is not public). Used by the upgrade CLI, the decision not to
 * run at startup, and the 503 guidance
 */
export const OwnerModeRole = (): string | undefined => {
    const role = (ConfigGet<DBOptions>("db") || undefined)?.system_role
    const schema = GetSystemSchemaName() ?? process.env.KAZAMAP_SCHEMA
    return role && schema && schema.toLowerCase() !== "public" ? role : undefined
}

/** Whether this is the bundled database (compose's db) and its admin user (same check as IsBuiltinDb in setup/db.ts, kept separately because that file imports migrate) */
const IsBuiltinDbTarget = (db: DBOptions, suUser: string): boolean => {
    const builtin = ParseDbUrl(process.env.BUILTIN_DB_INTERNAL_URL ?? "")
    return !!builtin && db.host === builtin.host && (db.port ?? 5432) === (builtin.port ?? 5432) && db.database === builtin.database && suUser === builtin.user
}

/**
 * Upgrades as the admin user. Connects with db.yaml, replacing only the user with the admin user (the password comes from the argument,
 * PGPASSWORD, .pgpass, then a prompt, in that order; SuPassword).
 * With separate admin and app users (system_role is set and the schema is not public; same check as ownerMode of InitialDB), checks
 * the schema owner and that SET ROLE works, adds extensions (PrepareOwnerUpgrade), and runs with SET ROLE system_role (so system_role
 * owns what is created). Without separate users, runs as the admin user. Throws on failure (migrate is already rolled back)
 */
const migrateAsSuUser = async (suUser: string, suPassword?: string): Promise<void> => {
    const db = ConfigGet<DBOptions>("db")
    if (!db) { throw new Error("DB_CONFIG_FILE_NOT_FOUND") }
    // The app user is a member of system_role, so SET ROLE would work and it would pass if the extensions exist. Upgrades are for the admin
    if (suUser === db.user) { throw new Error(`SU_USER_IS_APP_USER: ${suUser} is the regular user in db.yaml. Give the admin user (a setup without separate users is upgraded automatically at startup)`) }
    const schema = GetSystemSchemaName() ?? process.env.KAZAMAP_SCHEMA
    if (!schema) { throw new Error("system_schema_not_defined") }
    const prefix = GetSystemPrefix() ?? ""
    const role = OwnerModeRole()

    const client = await GetClient(undefined, false, { userSearchPath: true, connection: { user: suUser, password: SuPassword(suPassword) } })
    try {
        const upgraded = await UpgradeWithClient(client, { role, schema, prefix, label: suUser, extensions: IsBuiltinDbTarget(db, suUser) ? BUILTIN_DB_EXTENSIONS : undefined })
        if (!upgraded.ok) { throw new Error(`${upgraded.reason}: ${upgradeErrorMessage(upgraded.reason, { suUser, role: role!, schema })}`) }
        // Copies the region master data (written with the same role as migrate). The upgrade is already done, so a failure is reported
        // and it continues (copied again by the import before the master data is read)
        try {
            // Only packs of the enabled regions (regions of app.yaml), like the api (UseAppRegions at startup has not run in the CLI)
            UseAppRegions()
            // Data of disabled packs is not removed (if the CLI environment's regions differ from the api's, it could remove the api's master data)
            const sync = () => SyncRegionMasters(client, "upgrade", { removeStale: false })
            await (role ? WithOwnerRole(client, role, sync) : sync())
        } catch (e) {
            console.warn(clc.yellow("[Migrate]"), "could not copy the region masters (they will be copied again before an import)", (e as Error)?.message ?? e)
        }
    } finally {
        await client.end()
    }
}

/**
 * Upgrades with the given connection (with an unchanged search_path). Shared by the upgrade CLI (--su-user) and switching the database
 * connection (to a database with an older version). With role (separate users), checks the schema owner and that SET ROLE works, adds
 * extensions (PrepareOwnerUpgrade) and runs with SET ROLE role; without it, runs as the connected role. schema and prefix must be the
 * same as db.yaml (ExpandSchema expands with the db.yaml values).
 * The version is read with the same role that runs it (with separate users, the admin user may not have USAGE on kazamap's schema).
 * Returns { ok: false, reason } when the pre-check stops; throws on migrate failure (rolled back; MigrateVersionError on a version mismatch)
 */
export const UpgradeWithClient = async (
    client: pg.Client,
    { role, schema, prefix, label, extensions }: { role?: string, schema: string, prefix: string, label?: string, extensions?: string[] },
): Promise<{ ok: true, before: DbVersionCheck, after: DbVersionCheck } | { ok: false, reason: OwnerUpgradeError }> => {
    const who = label ?? "the connecting user"
    let before: DbVersionCheck | undefined
    let after: DbVersionCheck | undefined
    const migrate = async () => {
        before = await CheckDbVersionAt(client, schema, prefix)
        await main({ client })
        after = await CheckDbVersionAt(client, schema, prefix)
        console.log(clc.green("[Migrate]"), `version: ${before.db ?? "none"} → ${after.db ?? "none"} (${after.status})`)
    }
    if (role) {
        const prepared = await PrepareOwnerUpgrade(client, { role, schema, extraExtensions: extensions })
        if (!prepared.ok) { return prepared }
        console.log(clc.blue("[Migrate]"), `running as ${who} with SET ROLE ${role} (schema ${schema})`)
        await WithOwnerRole(client, role, migrate)
    } else {
        // The bundled database run as the admin user (existing volume). The upgrade continues if this fails (search only falls back to
        // prefix and substring matching)
        for (const name of extensions ?? []) {
            try { await client.query(`CREATE EXTENSION IF NOT EXISTS ${escapeIdentifier(name)}`) } catch (e) { console.warn(clc.yellow("[Migrate]"), `could not create extension ${name}`, (e as Error)?.message ?? e) }
        }
        console.log(clc.yellow("[Migrate]"), `db.yaml has no system_role (the admin user and the regular user are not separate), so running as ${who} (objects will be owned by ${who})`)
        await migrate()
    }
    return { ok: true, before: before!, after: after! }
}

/**
 * The automatic migrate at startup (without --su-user) does not run with separate users.
 * Run as the app user, new objects would be owned by that user and ownership would scatter, and adding extensions may need admin rights.
 * When the version is old, DbVersionGateway returns 503 with "the admin upgrades with --su-user". The version is only read (the app user can read it)
 */
const skipStartupMigrate = async (role: string): Promise<void> => {
    console.log(clc.yellow("[Migrate]"), `the admin user and the regular user are separate (system_role: ${role}), so migrate does not run at startup. An administrator upgrades with node migrate.js --su-user <admin user>`)
    try {
        const check = await CheckDbVersion()
        console.log(clc.yellow("[Migrate]"), `version: DB ${check.db ?? "none"} / migrate/ ${check.api ?? "none"} (${check.status})`)
    } catch (e) {
        console.warn(clc.yellow("[Migrate]"), "could not check the version", (e as Error)?.message ?? e)
    }
}

/** CLI entry point. Accepts only --su-user and --su-password (anything else is an error). Without --su-user, runs as the db.yaml user (the automatic migrate at startup; not run with separate users) */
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
    if (suUser === undefined) {
        if (suPassword !== undefined) {
            console.error(clc.red("[Migrate]"), "--su-password must be used with --su-user")
            process.exit(1)
        }
        const role = OwnerModeRole()
        if (role) { return skipStartupMigrate(role) }
        // Nothing runs this migrate again, so do not miss a database that is starting together with the api
        await WaitForDb({
            connect: async () => { await (await GetClient()).end() },
            onWait: code => console.log(clc.yellow("[Migrate]"), `the database does not accept connections yet (${code}); waiting up to ${DB_WAIT_SEC} seconds`),
        })
        return main()
    }
    if (!suUser.trim()) {
        console.error(clc.red("[Migrate]"), "--su-user needs the admin user name")
        process.exit(1)
    }
    try {
        await migrateAsSuUser(suUser, suPassword)
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        console.error(clc.red("[Migrate] Failed"), message)
        // Where the guide explains the fix (so people, and AI reading the output, can find the section)
        const hint = GuideHintLine(message, { upgrade: true })
        if (hint) { console.error(clc.yellow("[Migrate]"), hint) }
        process.exit(1)
    }
}

// Runs only when executed directly as the CLI (dist/migrate.js, `npx tsx src/migrate.ts`), not when imported from setup/db.ts and others.
// `require.main === module` cannot be used: this file is bundled into src/app.ts's bundle (dist/app.js) and would fire on `node app.js`
// (same check as tile-server/src/migrate.ts: import.meta.url for ESM (tsx), the file name for the CJS bundle)
const isDirectlyExecuted = ((): boolean => {
    try {
        return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? "")
    } catch {
        return basename(process.argv[1] ?? "") === "migrate.js"
    }
})()
if (isDirectlyExecuted) {
    cli().catch(e => {
        console.error(clc.red("[Migrate] Failed"), e)
        process.exit(1)
    })
}
