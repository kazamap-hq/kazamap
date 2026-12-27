import _ from "ansuko"
import pg, { escapeIdentifier } from "pg"
import { AnyObject } from "kazamap-shared/types"
import type { DbSwitchCase, DbSwitchCheckResult, DbSwitchInput, DbTarget } from "kazamap-shared/types/setup"
import { Peek as PeekConfig, Put as PutConfig } from "kazamap-shared/helpers/config"
import { WarnRoleLogins } from "kazamap-shared/helpers/role_check"
import { BusyDbSessions, CancelBusyDbSessions, ExpandSchema, GetSystemPrefix, GetSystemSchemaName, Query, Reload as ReloadDb, GuardClientErrors } from "kazamap-shared/helpers/db"
import { ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { CheckOwnerRole, EffectiveOwnerRole } from "kazamap-shared/helpers/owner_role"
import { CheckDbVersionAt, MigrateVersionError, OwnerModeRole, UpgradeWithClient } from "@src/migrate"
import { CurrentDbVersionCheck, ResetDbVersionCheck } from "@src/gateway/db_version"
import { BeginDbSwitch, BlockRequestsForDbSwitch, EndDbSwitch } from "@src/gateway/db_switch"
import { ForgetAllUserRoles } from "@src/gateway/auth"
import { PauseIngestWorker, ResumeIngestWorker } from "@src/manager/ingest/queue"
import { PauseDataExportWorker, ResumeDataExportWorker } from "@src/manager/data_export/queue"
import { PauseGeneratedBasemapWorker, ResumeGeneratedBasemapWorker } from "@src/manager/generated_basemaps"
import { PauseGeocodePlaceWorker, ResumeGeocodePlaceWorker } from "@src/manager/geocode_place_jobs"
import { InterruptRunningIngests, RunningIngestJobs } from "@src/worker/ingest"
import { DeleteAllSessions } from "@src/manager/session"
import { EnsureLocalAdmin, LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"
import { RestoreSectionSecrets } from "./current"
import { RecordDbSwitch } from "./audit"
import { CheckDBConfig, InitialDB } from "./db"
import { GetTileServerTarget, RevertTileServerDb, TileServerAvailable, UpdateTileServerDb } from "./tile_server"
import { CheckTileServerConnection, WarnApiSystemSchemaAcl } from "@src/manager/tile_connection_check"
import { ForgetTileConnectionRole } from "@src/manager/table_layer"
import { ForgetTileVerdict } from "@src/manager/tile_strict_guard"
import { ResendLegacyTileRoles } from "@src/manager/tile_role_resend"
import { BackfillSavedLayerOverviews } from "@src/service/layers"
import { WarnPublicCreatableSchemas } from "@src/service/system"
import { WarnSuperuserSqlConnection } from "@src/service/queries"

// Changing the database connection. SECURITY (privileges, secrets, availability): security critical; needs human review.
// POST /setup/db_check (only checks; writes nothing) and POST /setup/db_switch (switches).
//
// Cases. All look at the current db.yaml's system_schema and system_prefix (schema names are not changed):
// - same: the same kazamap, up to date (password rotation, endpoint change). Just replaces the connection
// - outdated: the same kazamap, older version (e.g. a database restored from an old snapshot). Runs migrate, then replaces
// - new: no kazamap schema (moving to another database). Same CheckDBConfig and InitialDB as the setup (the admin user creates schemas and
//   roles, then migrate) -> copy the switching admin -> tile-server also creates its schema and switches -> delete sessions -> create local-admin
// - other: another kazamap exists (a different v0.0.0 start time). Only when the switching user (same provider and subject) is admin there.
//   If outdated, migrate -> tile-server -> delete sessions
// Only the connection (host, port, database, user, password, ssl), and system_role when moving, change. Other db.yaml keys
// (system_schema, system_prefix, pool_options, roles, sql_mode, ...) stay as they are.
//
// Order of the switch: record "started" in the old database -> reject new requests, pause the import workers and wait for running work
// (if it does not finish, stop it only with consent) -> (if outdated) migrate -> recheck the version and that it is the same kazamap on the new
// connection -> (if chosen) replace tile-server's connection -> atomically replace db.yaml (.bak holds the old connection) -> drop the pools
// and the caches of the version check and role checks -> check the version with the new pool -> record "done" in the new database.
// A failure before db.yaml is replaced leaves db.yaml and tile-server untouched (tile-server is reverted if it was already replaced).
// A failure in the checks after the replacement restores db.yaml's previous contents and reverts tile-server. Sessions are kept for the same
// kazamap (users' uids are the same) and deleted when moving.
// What moving created in the new database (schemas, roles, the copied admin, tile-server's schema) is not removed on failure
// (the same asymmetric rule as the setup rollback: never remove shared things; leftovers of our own are acceptable).
// A database that failed after the admin was copied in new becomes other (the admin exists) when retried.
// Passwords (old, new, su) and password hashes never go to responses or logs.
// When changing: keep db.yaml untouched until every check passed, keep the restore path after the replacement,
// and keep the admin requirement for other / unverified.

/** Waits and check timeouts (ms) */
const CONNECT_TIMEOUT_MS = 5000
const STATEMENT_TIMEOUT_MS = 10_000
/** Maximum wait for running work to finish */
const WAIT_MS = 60_000
/** Maximum wait for it to finish after stopping it (with consent) */
const CANCEL_WAIT_MS = 15_000
const POLL_MS = 250

/** Connection keys (the db.yaml keys changed here; only these names are recorded) */
const CONNECTION_KEYS = ["host", "port", "database", "user", "password", "ssl"] as const

/** Cases that move to another database */
const SWITCHING_CASES: DbSwitchCase[] = ["new", "other"]

export type DbSwitchOptions = {
    /** Maximum wait for running work (shortened in golden tests) */
    waitMs?: number
    cancelWaitMs?: number
}

/** The switching admin (copied when moving, looked up in the target; rows of users_live and local_admins_live in the old database) */
type Actor = {
    uid: string
    provider: string
    subject: string
    email: string | null
    password_hash: string | null
    display_name: string | null
    default_locale: string | null
    /** Only for local-admin (local_admins_live) */
    local_password_hash: string | null
    totp_secret: string | null
    recovery_codes: string[] | null
    last_password_change_at: string | null
}

type Prepared = {
    current: AnyObject
    next: AnyObject
    dbCase: DbSwitchCase
    fingerprint: string | null
    schema: string
    prefix: string
    role: string | undefined
    su: { user?: string, password?: string }
    keys: string[]
    before: DbTarget
    after: DbTarget
    /** The db sent to tile-server (null if unchanged) */
    tileDb: AnyObject | null
    /** Run migrate because the version is old (not same or new; for new, InitialDB runs it) */
    migrate: boolean
    /** Moving to another database (new, other) */
    switching: boolean
    /** new: the value passed to CheckDBConfig and InitialDB (same shape as the setup's db) */
    setupDb: AnyObject | null
    /** Moving: the switching admin */
    actor: Actor | null
    /** Moving: the switching admin's uid in the new database (for the records; new: the same uid, other: the target's row with the same provider and subject) */
    targetUid: string | null
}

const targetOf = (db: AnyObject): DbTarget => ({
    host: String(db.host ?? ""),
    port: _.toNumber(db.port) ?? 5432,
    database: String(db.database ?? ""),
    user: String(db.user ?? ""),
})

const sameTarget = (a: Omit<DbTarget, "user">, b: Omit<DbTarget, "user">) =>
    a.host === b.host && a.port === b.port && a.database === b.database

const clientConfigOf = (db: AnyObject, user: string | undefined, password: string | undefined): pg.ClientConfig => ({
    host: db.host,
    port: _.toNumber(db.port) ?? 5432,
    database: db.database,
    ssl: db.ssl,
    user,
    password,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
})

/** Connects, runs fn and closes. Returns connectError if it cannot connect */
const withClient = async <T>(config: pg.ClientConfig, connectError: string, fn: (client: pg.Client) => Promise<T>): Promise<T | { error: string }> => {
    const client = GuardClientErrors(new pg.Client(config), "db_switch")
    try {
        await client.connect()
    } catch (e) {
        console.warn("[DB_SWITCH]", "connect error", connectError, (e as Error)?.message)
        return { error: connectError }
    }
    try {
        return await fn(client)
    } finally {
        await client.end().catch(() => undefined)
    }
}

const isError = (v: unknown): v is { error: string } => _.isPlainObject(v) && _.isString((v as AnyObject).error) && Object.keys(v as AnyObject).length === 1

/** Marker of the same kazamap installation: started_at of v0.0.0 in db_versions (when the setup first ran migrate, in microseconds). null if none */
const FINGERPRINT_SQL = (table: string) =>
    `SELECT ((pg_catalog.date_part('epoch', started_at) * 1000000)::bigint)::text AS fp
     FROM ${table} WHERE major = 0 AND minor = 0 AND patch = 0 AND started_at IS NOT NULL
     ORDER BY started_at LIMIT 1`

const versionTableOf = (schema: string, prefix: string) => `${escapeIdentifier(schema)}.${escapeIdentifier(prefix + "db_versions")}`

/**
 * The marker of the current database (the pool's connection). null if unreachable (cannot be checked).
 * SECURITY (identifiers): identifiers are quoted into the SQL, so template expansion is turned off.
 */
const currentFingerprint = async (schema: string, prefix: string): Promise<string | null> => {
    try {
        return (await Query<{ fp: string }>({ text: FINGERPRINT_SQL(versionTableOf(schema, prefix)), expandSchema: false }))?.[0]?.fp ?? null
    } catch (e) {
        console.warn("[DB_SWITCH]", "cannot read the current db's fingerprint", (e as Error)?.message)
        return null
    }
}

/** pg settings for the new connection (the app user) */
const appClientConfigOf = (next: AnyObject): pg.ClientConfig =>
    ({ ...clientConfigOf(next, next.user, _.valueOr(next.password, undefined) ?? undefined), statement_timeout: STATEMENT_TIMEOUT_MS })

/**
 * SECURITY (search_path hijacking): reads the version, the marker and the schema owner on the new connection
 * (read only; search_path pg_catalog only, read-only transactions).
 * The app user by default; with config, that user (to look at a cluster without the app user yet, as the admin user).
 */
const inspectNew = async (next: AnyObject, schema: string, prefix: string, config: pg.ClientConfig = appClientConfigOf(next)) =>
    withClient(config, "DB_CONNECT_ERROR", async client => {
        await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        await client.query("SET search_path = pg_catalog, pg_temp")
        const version = await CheckDbVersionAt(client, schema, prefix)
        const fingerprint = version.status === "uninitialized"
            ? null
            : (await client.query<{ fp: string }>(FINGERPRINT_SQL(versionTableOf(schema, prefix)))).rows[0]?.fp ?? null
        const schemaOwner = (await client.query<{ owner: string }>(
            `SELECT pg_catalog.pg_get_userbyid(nspowner) AS owner FROM pg_catalog.pg_namespace WHERE nspname = $1`, [schema],
        )).rows[0]?.owner ?? null
        return { version, fingerprint, schemaOwner }
    })

/** Checks the owner role (read only; search_path pg_catalog only, read-only transactions). CheckOwnerRole in shared */
const checkOwnerRole = async (config: pg.ClientConfig, connectError: string, options: { role: string, schema: string, user: string }) =>
    withClient(config, connectError, async client => {
        await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        await client.query("SET search_path = pg_catalog, pg_temp")
        return CheckOwnerRole(client, options)
    })

/** The switching admin in the current database (null if not admin or unreachable) */
const readActor = async (uid: string | null): Promise<Actor | null> => {
    if (!uid) { return null }
    try {
        return (await Query<Actor>({
            text: `SELECT u.uid, u.provider, u.subject, u.email, u.password_hash, u.display_name, u.default_locale,
                          a.password_hash AS local_password_hash, a.totp_secret, a.recovery_codes, a.last_password_change_at::text AS last_password_change_at
                   FROM $T{users_live} AS u LEFT JOIN $T{local_admins_live} AS a ON a.uid = u.uid
                   WHERE u.uid = $1 AND u.role = 'admin'`,
            values: [uid],
        }))?.[0] ?? null
    } catch (e) {
        console.warn("[DB_SWITCH]", "cannot read the switching admin", (e as Error)?.message)
        return null
    }
}

/**
 * SECURITY (authorization): the switching user's admin row on the new connection. null if none (read only).
 * other looks it up by the same provider and subject (uids differ in the target). When the old database is unreachable (unverified),
 * it looks it up by the same uid.
 */
const findTargetAdmin = async (next: AnyObject, schema: string, prefix: string, by: { provider: string, subject: string } | { uid: string }) =>
    withClient(appClientConfigOf(next), "DB_CONNECT_ERROR", async client => {
        await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        await client.query("SET search_path = pg_catalog, pg_temp")
        const table = `${escapeIdentifier(schema)}.${escapeIdentifier(prefix + "users_live")}`
        const r = "uid" in by
            ? await client.query<{ uid: string }>(`SELECT uid FROM ${table} WHERE uid = $1 AND role = 'admin'`, [by.uid])
            : await client.query<{ uid: string }>(`SELECT uid FROM ${table} WHERE provider = $1 AND subject = $2 AND role = 'admin'`, [by.provider, by.subject])
        return r.rows[0] ?? null
    })

/** Checks the body and gathers what the switch needs (writes nothing). On failure result.status has a code. userUid is the switching admin */
const prepare = async (raw: unknown, userUid: string | null): Promise<{ result: DbSwitchCheckResult, prepared?: Prepared }> => {
    const fail = (status: string, extra: Partial<DbSwitchCheckResult> = {}) => ({ result: { status, ...extra } })

    const current = PeekConfig<AnyObject>("db")
    if (!current) { return fail("uninitialized") }
    const input = (_.isPlainObject(raw) ? raw : {}) as Partial<DbSwitchInput>
    if (!_.isPlainObject(input.db)) { return fail("invalid_parameter") }
    const rawDb = _.pick(input.db as AnyObject, [...CONNECTION_KEYS, "su_user", "su_password", "system_role"])
    if (!_.isValidStr(rawDb.host) || !_.isValidStr(rawDb.database) || !_.isValidStr(rawDb.user)) { return fail("invalid_parameter") }
    // ssl is true / false or an object of the same shape as db.yaml (ca, key, cert, ...; written as is)
    if (!_.isNil(rawDb.ssl) && !_.isBoolean(rawDb.ssl) && !_.isPlainObject(rawDb.ssl)) { return fail("invalid_parameter") }

    // SECURITY (secrets): marks (password etc. masked by GET /setup/current) are restored to the current values.
    // A mark whose destination (host, port) changed must be entered again
    const restored = RestoreSectionSecrets("db", rawDb)
    if (restored === "SECRET_REENTER_REQUIRED") { return fail(restored) }

    const schema = GetSystemSchemaName() ?? ""
    const prefix = GetSystemPrefix() ?? ""
    if (!schema) { return fail("uninitialized") }

    // Normalize to the written shape (drop undefined, so it compares with what is read back from YAML)
    const next: AnyObject = JSON.parse(JSON.stringify({
        ...current,
        host: _.trim(restored.host as string),
        port: _.toNumber(restored.port) ?? 5432,
        database: restored.database,
        user: restored.user,
        password: _.valueOr(restored.password, undefined) ?? undefined,
        ssl: _.isNil(restored.ssl) ? undefined : restored.ssl,
    }))
    const keys: string[] = CONNECTION_KEYS.filter(k => !_.isEqual(current[k] ?? (k === "port" ? 5432 : undefined), next[k]))
    const before = targetOf(current)
    const after = targetOf(next)
    const base: Partial<DbSwitchCheckResult> = { before, after }
    if (!keys.length) { return fail("DB_SWITCH_NOT_CHANGED", base) }

    const su = { user: _.valueOr(restored.su_user, undefined) ?? undefined, password: _.valueOr(restored.su_password, undefined) ?? undefined }

    // Read the version and the marker on the new connection (the app user)
    const inspectError = (e: unknown) => {
        console.error("[DB_SWITCH]", "inspect error", (e as Error)?.message)
        return { error: "DB_SWITCH_INSPECT_ERROR" }
    }
    let inspected = await inspectNew(next, schema, prefix).catch(inspectError)
    // If the app user cannot connect, look as the admin user. Without a kazamap schema it continues as new (a cluster without the app user yet;
    // as in the setup, CheckDBConfig checks it can be created and InitialDB creates it). With kazamap present the app user is wrong,
    // so it stays DB_CONNECT_ERROR
    if (isError(inspected) && inspected.error === "DB_CONNECT_ERROR" && su.user) {
        const bySu = await inspectNew(next, schema, prefix, { ...clientConfigOf(next, su.user, su.password), statement_timeout: STATEMENT_TIMEOUT_MS }).catch(inspectError)
        if (!isError(bySu) && bySu.version.status === "uninitialized") { inspected = bySu }
    }
    if (isError(inspected)) { return fail(inspected.error, base) }
    const { version } = inspected
    const versionInfo = { version: { db: version.db, api: version.api } }
    if (version.status === "too_new") { return fail("db_version_too_new", { ...base, ...versionInfo }) }
    if (version.status === "incomplete") { return fail("db_version_incomplete", { ...base, ...versionInfo }) }

    // Case: no kazamap schema = new. A different installation (v0.0.0 start time) = other. If the old database is unreachable it cannot be
    // checked (the switch can still proceed as the same kazamap: unverified)
    const oldFingerprint = version.status === "uninitialized" ? null : await currentFingerprint(schema, prefix)
    const dbCase: DbSwitchCase = version.status === "uninitialized" ? "new"
        : oldFingerprint && inspected.fingerprint && oldFingerprint !== inspected.fingerprint ? "other"
        : version.status === "outdated" ? "outdated" : "same"
    const switching = SWITCHING_CASES.includes(dbCase)
    // For new, InitialDB runs migrate
    const needsMigrate = dbCase !== "new" && version.status === "outdated"
    const installation = switching ? "other" as const : oldFingerprint && inspected.fingerprint ? "same" as const : "unverified" as const
    const warnings: string[] = _.compact([
        installation === "unverified" ? "INSTALLATION_UNVERIFIED" : null,
        // This is a move, not a migration (data is not carried over). Always shown in the check result
        switching ? "DB_SWITCH_METADATA_NOT_MOVED" : null,
        switching && !_.isEmpty(current.roles) ? "DB_SWITCH_ROLES_KEPT" : null,
        dbCase === "new" && inspected.schemaOwner ? "DB_SWITCH_SCHEMA_EXISTS" : null,
    ])
    const caseInfo = { ...base, ...versionInfo, case: dbCase, installation, relogin: switching || undefined }

    // SECURITY (authorization): when the old database is unreachable and the installation cannot be checked, the switching user must be admin
    // with the same uid there (uids are random, so a match means almost surely the same kazamap). Otherwise it is another kazamap or the user
    // is not admin, which would bypass the guard for other or lock the user out, so it fails
    if (installation === "unverified") {
        const found = userUid ? await findTargetAdmin(next, schema, prefix, { uid: userUid }).catch(e => {
            console.error("[DB_SWITCH]", "find target admin error", (e as Error)?.message)
            return { error: "DB_SWITCH_INSPECT_ERROR" }
        }) : null
        if (isError(found)) { return fail(found.error, caseInfo) }
        if (!found) { return fail("DB_SWITCH_NO_ADMIN", caseInfo) }
    }

    // The owner role can be chosen only when moving (the same kazamap keeps its current system_role)
    const inputRole = _.isValidStr(restored.system_role) ? _.trim(restored.system_role as string) : undefined
    if (inputRole && !switching) { return fail("DB_SWITCH_SYSTEM_ROLE_NOT_ALLOWED", caseInfo) }

    // Who runs migrate: with separated users (system_role), the admin user under SET ROLE (same as the upgrade CLI); otherwise the app user
    // (same as migrate at startup)
    let role: string | undefined
    let setupDb: AnyObject | null = null
    if (dbCase === "new") {
        // Same input and checks as the setup (the admin user connects, the app user exists or can be created, the owner role's shape)
        if (!su.user) { return fail("db_switch_su_required", { ...caseInfo, su_required: true }) }
        setupDb = _.omitBy({
            host: next.host, port: next.port, database: next.database, ssl: next.ssl, user: next.user, password: next.password,
            su_user: su.user, su_password: su.password, system_schema: schema, system_prefix: prefix, system_role: inputRole,
        }, _.isUndefined)
        const checked = await CheckDBConfig(setupDb).catch(e => {
            console.error("[DB_SWITCH]", "check db config error", (e as Error)?.message)
            return "system_error"
        })
        if (checked !== true) { return fail(checked, { ...caseInfo, su_required: true }) }
        role = EffectiveOwnerRole(setupDb, schema)
    } else if (dbCase === "other") {
        // The owner of the target's schema (unless it is the app user). The previous system_role belongs to the old database
        role = inputRole ?? (inspected.schemaOwner && inspected.schemaOwner !== next.user ? inspected.schemaOwner : undefined)
    } else {
        role = OwnerModeRole()
    }
    const suRequired = dbCase === "new" || (needsMigrate && !!role)
    // SECURITY (privileges): the owner role for a move runs the same checks as the setup's PrepareOwnerRole first, read only.
    // For other, writing system_role unchecked would make it a separated setup (migrate at startup does not run, upgrades need su).
    // For new, this shows the problem before InitialDB in the switch would reject it. new checks as the admin user (the same connection as
    // PrepareOwnerRole), other as the app user
    if (switching && role) {
        if (inspected.schemaOwner && inspected.schemaOwner !== role) { return fail("db_schema_owner_mismatch", { ...caseInfo, su_required: suRequired }) }
        const config = dbCase === "new" ? { ...clientConfigOf(next, su.user, su.password), statement_timeout: STATEMENT_TIMEOUT_MS } : appClientConfigOf(next)
        const owner = await checkOwnerRole(config, dbCase === "new" ? "DB_SU_CONNECT_ERROR" : "DB_CONNECT_ERROR", { role, schema, user: next.user }).catch(e => {
            console.error("[DB_SWITCH]", "check owner role error", (e as Error)?.message)
            return { error: "DB_SWITCH_INSPECT_ERROR" }
        })
        if (isError(owner)) { return fail(owner.error, { ...caseInfo, su_required: suRequired }) }
        if (owner !== "ok" && owner !== "missing") { return fail(owner, { ...caseInfo, su_required: suRequired }) }
    }
    if (needsMigrate && role) {
        if (!su.user) { return fail("db_switch_su_required", { ...caseInfo, su_required: true }) }
        // SECURITY (privileges): the app user is a member of system_role and could SET ROLE to it. Upgrades are for the administrator
        if (su.user === next.user) { return fail("SU_USER_IS_APP_USER", { ...caseInfo, su_required: true }) }
        const suOk = await withClient(clientConfigOf(next, su.user, su.password), "DB_SU_CONNECT_ERROR", async () => true)
        if (isError(suOk)) { return fail(suOk.error, { ...caseInfo, su_required: true }) }
    }
    if (switching) {
        if (role) { next.system_role = role } else { delete next.system_role }
        if (!_.isEqual(current.system_role, next.system_role)) { keys.push("system_role") }
    }

    // SECURITY (authorization): moving needs the switching admin. new copies them; other looks for an admin with the same provider and subject
    // in the target (fails without one, since it would lock the user out)
    let actor: Actor | null = null
    let targetUid: string | null = null
    if (switching) {
        actor = await readActor(userUid)
        if (!actor) { return fail("DB_SWITCH_ADMIN_NOT_FOUND", { ...caseInfo, su_required: suRequired }) }
        if (dbCase === "other") {
            const found = await findTargetAdmin(next, schema, prefix, { provider: actor.provider, subject: actor.subject }).catch(e => {
                console.error("[DB_SWITCH]", "find target admin error", (e as Error)?.message)
                return { error: "DB_SWITCH_INSPECT_ERROR" }
            })
            if (isError(found)) { return fail(found.error, { ...caseInfo, su_required: suRequired }) }
            if (!found) { return fail("DB_SWITCH_NO_ADMIN", { ...caseInfo, su_required: suRequired }) }
            targetUid = found.uid
            // Password users sign in with the target's password (the IdP is the same, so OIDC does not change)
            if ([LOCAL_ADMIN_PROVIDER, "password"].includes(actor.provider)) { warnings.push("DB_SWITCH_TARGET_PASSWORD") }
        } else {
            targetUid = actor.uid
        }
    }

    // tile-server (only the one the API knows). If its current target equals the API's, the screen's default is on
    const available = TileServerAvailable()
    const tileCurrent = available ? await GetTileServerTarget() : null
    const tileInfo: DbSwitchCheckResult["tile_server"] = {
        available,
        current: tileCurrent,
        same_as_api: !!tileCurrent && sameTarget(tileCurrent, before),
        user_differs: !!tileCurrent && tileCurrent.user !== before.user,
    }
    const tileInput = (_.isPlainObject(input.tile_server) ? input.tile_server : {}) as NonNullable<DbSwitchInput["tile_server"]>
    // SECURITY (tenant isolation): when moving, tile-server must change too (the new database's API must not serve the old database's layers).
    // The enabled sent is ignored: the screen's first check does not know the case yet and sends the default off,
    // so rejecting it would always fail the check for a move
    if (switching) { tileInfo.required = true }
    const tileEnabled = switching ? available : tileInput.enabled === true
    let tileDb: AnyObject | null = null
    const details = { ...caseInfo, su_required: suRequired, tile_server: tileInfo }
    if (tileEnabled) {
        if (!available) { return fail("DB_SWITCH_TILE_SERVER_UNAVAILABLE", details) }
        // tile-server's connection user: the one entered, or, if it is currently the same user as the API, the new user and password
        const tileUser = _.valueOr(tileInput.db?.user, undefined) ?? (tileCurrent && !tileInfo.user_differs ? next.user : undefined)
        if (!tileUser) { return fail("DB_SWITCH_TILE_USER_REQUIRED", details) }
        const tilePassword = _.isValidStr(tileInput.db?.user) ? _.valueOr(tileInput.db?.password, undefined) ?? undefined : next.password
        tileDb = _.omitBy({
            host: next.host,
            port: next.port,
            database: next.database,
            user: tileUser,
            password: tilePassword,
            ssl: next.ssl,
            // tile-server also runs migrate if outdated (separated setups need the admin user). When moving it creates its schema if missing
            su_user: su.user,
            su_password: su.password,
            // The owner role when moving creates tile-server's schema ("the API's owner role + _tile", same as TileDbFromApiDb in the setup)
            system_role: switching && role ? `${role}_tile` : undefined,
        }, _.isUndefined)
    }
    // Even in strict mode the API and tile-server may use different database users

    const result: DbSwitchCheckResult = {
        status: true,
        ...details,
        steps: _.compact([
            "wait_jobs",
            dbCase === "new" ? "create_schema" : null,
            needsMigrate || dbCase === "new" ? "migrate" : null,
            dbCase === "new" ? "create_admin" : null,
            tileEnabled ? "tile_server" : null,
            "replace_config",
            "reset_pools",
            switching ? "clear_sessions" : null,
        ]) as DbSwitchCheckResult["steps"],
        running: { jobs: RunningIngestJobs(), db_sessions: BusyDbSessions().length },
        warnings,
    }
    return {
        result,
        prepared: {
            current, next, dbCase, fingerprint: inspected.fingerprint, schema, prefix, role, su, keys, before, after, tileDb,
            migrate: needsMigrate, switching, setupDb, actor, targetUid,
        },
    }
}

/**
 * POST /setup/db_check: only checks (writes nothing, runs no migrate). The body is the same as db_switch (cancel_running is ignored).
 * userUid is the switching admin.
 */
export const CheckDbSwitch = async (raw: unknown, userUid: string | null): Promise<DbSwitchCheckResult> => (await prepare(raw, userUid)).result

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Waits until nothing is running (this process's import worker jobs and checked-out database connections). true when idle */
const waitIdle = async (ms: number): Promise<boolean> => {
    const until = Date.now() + ms
    for (;;) {
        if (!RunningIngestJobs().length && !BusyDbSessions().length) { return true }
        if (Date.now() >= until) { return false }
        await sleep(POLL_MS)
    }
}

/** Runs migrate (outdated). Separated setups run as the admin user under SET ROLE, others as the app user */
const migrateNew = async (p: Prepared): Promise<true | string> => {
    const user = p.role ? p.su.user : p.next.user
    const password = p.role ? p.su.password : _.valueOr(p.next.password, undefined) ?? undefined
    const done = await withClient(clientConfigOf(p.next, user, password), p.role ? "DB_SU_CONNECT_ERROR" : "DB_CONNECT_ERROR", async client => {
        try {
            const upgraded = await UpgradeWithClient(client, { role: p.role, schema: p.schema, prefix: p.prefix, label: user })
            return upgraded.ok ? true : upgraded.reason
        } catch (e) {
            if (e instanceof MigrateVersionError) { return e.reason }
            console.error("[DB_SWITCH]", "migrate error", (e as Error)?.message)
            return "migrate_error"
        }
    })
    return isError(done) ? done.error : done
}

/**
 * SECURITY (authentication): new copies the switching admin into the new database with the same uid, provider, subject, email,
 * display_name and default_locale (and hash for password users), as role: admin. A local-admin also gets its local_admins row
 * (signs in with the same password; EnsureLocalAdmin then creates none). Written as the app user (same as at runtime).
 */
const createAdmin = async (p: Prepared): Promise<true | string> => {
    const a = p.actor!
    const done = await withClient(appClientConfigOf(p.next), "DB_CONNECT_ERROR", async client => {
        try {
            await client.query("SET search_path = pg_catalog, pg_temp")
            await client.query("BEGIN")
            await client.query(ExpandSchema(
                `INSERT INTO $T{users} (uid, provider, subject, email, password_hash, display_name, role, default_locale)
                 VALUES ($1, $2, $3, $4, $5, $6, 'admin', $7)`),
                [a.uid, a.provider, a.subject, a.email, a.password_hash, a.display_name, a.default_locale],
            )
            if (a.local_password_hash) {
                await client.query(ExpandSchema(
                    `INSERT INTO $T{local_admins} (uid, password_hash, totp_secret, recovery_codes, last_password_change_at) VALUES ($1, $2, $3, $4::text[], $5::timestamptz)`),
                    [a.uid, a.local_password_hash, a.totp_secret, a.recovery_codes, a.last_password_change_at],
                )
            }
            await client.query("COMMIT")
            return true as const
        } catch (e) {
            await client.query("ROLLBACK").catch(() => undefined)
            console.error("[DB_SWITCH]", "create admin error", (e as Error)?.message)
            return "DB_SWITCH_ADMIN_CREATE_ERROR"
        }
    })
    return isError(done) ? done.error : done
}

/** On the new connection: the version is current and it is the same kazamap as when checked */
const verifyNew = async (p: Prepared): Promise<true | string> => {
    const inspected = await inspectNew(p.next, p.schema, p.prefix).catch(() => ({ error: "DB_SWITCH_VERIFY_FAILED" }))
    if (isError(inspected)) { return inspected.error }
    if (inspected.version.status !== "ok") { return "DB_SWITCH_VERIFY_FAILED" }
    if (p.fingerprint && inspected.fingerprint !== p.fingerprint) { return "DB_SWITCH_OTHER_INSTALLATION" }
    return true
}

/**
 * Starts using the replaced (or restored) db.yaml: recreates the three pools and drops the caches of the version check, the role checks
 * and the connection role name sent to tile-server. sameTarget: only the user or password changed, so running blank basemap and place name
 * builds go on; otherwise they stop with db_switched before they write (RunInDbGeneration).
 */
export const ApplyDbConfig = async (opts: { sameTarget?: boolean } = {}) => {
    await ReloadDb(opts)
    ResetDbVersionCheck()
    ForgetAllUserRoles()
    ForgetTileConnectionRole()
    // Also drop the remembered verdict on tile-server's looseness. A new target may mean a different configuration,
    // so it stays pending until CheckTileServerConnection fetches it again
    ForgetTileVerdict()
}

/**
 * Reruns the startup warnings and checks on the current target (not awaited; after a move and after a simple-to-strict switch):
 * kazamap schema ACLs, role logins, superuser connections, schemas where public can CREATE, tile-server's connection,
 * resending pg_roles, and saved layer overviews.
 */
export const RerunDbStartupChecks = () => {
    void WarnApiSystemSchemaAcl()
    void WarnRoleLogins("api")
    void WarnSuperuserSqlConnection()
    void WarnPublicCreatableSchemas()
    void CheckTileServerConnection()
    void ResendLegacyTileRoles().catch(e => console.warn("[LAYERS]", "failed to resend saved layer roles", (e as Error)?.message))
    void BackfillSavedLayerOverviews().catch(e => console.warn("[LAYERS]", "failed to build saved layer overviews", (e as Error)?.message))
}

/**
 * Quiesces before a switch (also used by the simple-to-strict switch): blocks new requests with 503 db_switching, stops the import,
 * data export, blank basemap and place name workers from taking new jobs, and waits for running work. If it does not finish, stops it only with cancelRunning (consent)
 * and waits again. Running blank basemap and place name builds are not waited for (they take hours); they stop by themselves
 * when the target changes (ApplyDbConfig). After calling it, whatever the result, the caller must finally call ResumeAfterSwitch and EndDbSwitch.
 */
export const QuiesceForSwitch = async (
    cancelRunning: boolean, options: DbSwitchOptions, update: (stat: AnyObject<string>) => void,
): Promise<{ ok: true } | { ok: false, code: string, running: { jobs: string[], db_sessions: number } }> => {
    BlockRequestsForDbSwitch()
    await PauseIngestWorker()
    // The data export worker takes no new jobs either (a running COPY is waited for / stopped as a db_session)
    await PauseDataExportWorker()
    await PauseGeneratedBasemapWorker()
    await PauseGeocodePlaceWorker()
    update({ jobs: "DB_SWITCH_WAITING_JOBS" })
    if (!(await waitIdle(options.waitMs ?? WAIT_MS))) {
        const running = { jobs: RunningIngestJobs(), db_sessions: BusyDbSessions().length }
        // Without consent, end without changing anything
        if (!cancelRunning) { return { ok: false, code: "DB_SWITCH_JOBS_RUNNING", running } }
        const interrupted = InterruptRunningIngests()
        const canceled = await CancelBusyDbSessions()
        console.warn("[DB_SWITCH]", "stopped running work", _.jsonStringify({ ingests: interrupted, canceled_sessions: canceled }))
        if (!(await waitIdle(options.cancelWaitMs ?? CANCEL_WAIT_MS))) {
            return { ok: false, code: "DB_SWITCH_BUSY", running: { jobs: RunningIngestJobs(), db_sessions: BusyDbSessions().length } }
        }
    }
    update({ jobs: "DB_SWITCH_JOBS_STOPPED" })
    return { ok: true }
}

/** Lets the workers stopped by QuiesceForSwitch take jobs again */
export const ResumeAfterSwitch = (): void => {
    ResumeIngestWorker()
    ResumeDataExportWorker()
    ResumeGeneratedBasemapWorker()
    ResumeGeocodePlaceWorker()
}

export type DbSwitchOutcome = {
    ok: boolean
    status: AnyObject<string>
    running?: { jobs: string[], db_sessions: number }
    /** Moving: sessions were deleted (the switching admin signs in again too) */
    relogin?: boolean
    /** Moving: a local-admin was created in the new database (its password appears only in the server log and a file in CONFIG_DIR) */
    local_admin_created?: boolean
}

/**
 * SECURITY (privileges, availability): POST /setup/db_switch. Switches the connection. Progress goes to onStatus as step codes
 * { jobs?, db?, tile_server? } (same shape as POST /setup's SSE). userUid is the admin uid recorded.
 */
export const SwitchDb = async (
    raw: unknown,
    userUid: string | null,
    onStatus: (status: AnyObject<string>) => void,
    options: DbSwitchOptions = {},
): Promise<DbSwitchOutcome> => {
    let status: AnyObject<string> = {}
    const update = (stat: AnyObject<string>) => {
        status = { ...status, ...stat }
        onStatus(status)
    }
    if (!BeginDbSwitch()) {
        update({ db: "DB_SWITCH_IN_PROGRESS" })
        return { ok: false, status }
    }

    let paused = false
    let tileRevision: string | null = null
    let prepared: Prepared | undefined
    let replaced = false
    const fail = async (stat: AnyObject<string>, extra: Partial<DbSwitchOutcome> = {}): Promise<DbSwitchOutcome> => {
        update(stat)
        // If tile-server was already replaced, revert it (tile-server keeps the previous value; reverted by revision)
        if (tileRevision && !(await RevertTileServerDb(tileRevision))) {
            update({ tile_server: "TILE_SERVER_REVERT_FAILED" })
        }
        if (prepared) {
            await RecordDbSwitch("failed", {
                userUid, dbCase: prepared.dbCase, keys: prepared.keys, before: prepared.before, after: prepared.after,
                reason: Object.values(stat)[0],
            })
        }
        return { ok: false, status, ...extra }
    }

    try {
        update({ db: "DB_SWITCH_CHECKING" })
        const checked = await prepare(raw, userUid)
        if (checked.result.status !== true || !checked.prepared) {
            update({ db: String(checked.result.status) })
            return { ok: false, status }
        }
        const p = prepared = checked.prepared
        update({ db: "CHECKED" })
        const record = { userUid, dbCase: p.dbCase, keys: p.keys, before: p.before, after: p.after }
        // "started" in the old database (a failed write does not stop the switch)
        await RecordDbSwitch("started", record)

        // Reject new requests, stop the import worker from taking new jobs, and wait for running work
        paused = true
        const quiet = await QuiesceForSwitch((raw as AnyObject)?.cancel_running === true, options, update)
        if (!quiet.ok) { return await fail({ jobs: quiet.code }, { running: quiet.running }) }

        if (p.dbCase === "new") {
            // The same InitialDB as the setup (the admin user creates schemas and roles, then migrate). Only in the new database (not removed on failure)
            update({ db: "DB_SWITCH_CREATING_SCHEMA" })
            const created = await InitialDB(() => undefined, p.setupDb!).catch(e => {
                console.error("[DB_SWITCH]", "initial db error", (e as Error)?.message)
                return "INITIAL_DB_SCHEMA_ERROR"
            })
            if (created !== true) { return await fail({ db: created }) }
            update({ db: "DB_SWITCH_CREATING_ADMIN" })
            const admin = await createAdmin(p)
            if (admin !== true) { return await fail({ db: admin }) }
        } else if (p.migrate) {
            // migrate if outdated (only on the new database; the old one is not touched)
            update({ db: "DB_SWITCH_MIGRATING" })
            const migrated = await migrateNew(p)
            if (migrated !== true) { return await fail({ db: migrated }) }
        }
        update({ db: "DB_SWITCH_VERIFYING" })
        const verified = await verifyNew(p)
        if (verified !== true) { return await fail({ db: verified }) }

        // tile-server (it checks, then replaces its own connection; on failure it stays as it was)
        if (p.tileDb) {
            update({ tile_server: "DB_SWITCH_TILE_SERVER_SWITCHING" })
            const tile = await UpdateTileServerDb(p.tileDb, { initialize: p.switching })
            if (!tile.ok) { return await fail({ tile_server: tile.reason }) }
            tileRevision = tile.revision ?? null
            update({ tile_server: "DONE" })
        }

        // Atomically replace db.yaml (.bak holds the old connection)
        update({ db: "DB_SWITCH_REPLACING" })
        if (!PutConfig("db", p.next)) { return await fail({ db: "update_config_error" }) }
        replaced = true
        await ApplyDbConfig({ sameTarget: !p.switching && sameTarget(p.before, p.after) })
        // The version must check out on the new pool. Otherwise restore the previous db.yaml
        const after = await CurrentDbVersionCheck()
        if (after?.status !== "ok") {
            console.error("[DB_SWITCH]", "the new db did not pass the version check after the switch; reverting", after?.status ?? "unreachable")
            PutConfig("db", p.current)
            await ApplyDbConfig()
            replaced = false
            return await fail({ db: "DB_SWITCH_VERIFY_FAILED" })
        }

        // SECURITY (sessions): moving deletes every session (no session may keep a uid from the old database).
        // A failure here does not undo the switch (the screen tells the user)
        if (p.switching) {
            try {
                const deleted = RedisValidConfig() ? await DeleteAllSessions() : 0
                console.info("[DB_SWITCH]", "cleared sessions", deleted)
            } catch (e) {
                console.error("[DB_SWITCH]", "failed to clear sessions", (e as Error)?.message)
                update({ sessions: "DB_SWITCH_SESSIONS_NOT_CLEARED" })
            }
        }

        // "done" in the new database (when moving, with the user's uid in the new database)
        await RecordDbSwitch("done", { ...record, userUid: p.targetUid ?? userUid })
        // Moving: create a local-admin if there is none (the break-glass account, same as at startup; none when the user was copied as local-admin)
        const localAdminCreated = p.switching ? await EnsureLocalAdmin() : false
        // Rerun the startup warnings and checks on the new target (not awaited): CREATE privileges and role shapes there, tile-server's connection,
        // resending pg_roles (old layers in the target), superuser connections and schemas where public can CREATE
        RerunDbStartupChecks()
        update({ db: "DONE" })
        return { ok: true, status, ...(p.switching ? { relogin: true, local_admin_created: localAdminCreated } : {}) }
    } catch (e) {
        console.error("[DB_SWITCH]", "unexpected error", (e as Error)?.message)
        // If it failed after the replacement, restore the previous one
        if (replaced && prepared) {
            PutConfig("db", prepared.current)
            await ApplyDbConfig().catch(() => undefined)
        }
        return await fail({ db: "system_error" })
    } finally {
        if (paused) { ResumeAfterSwitch() }
        EndDbSwitch()
    }
}
