import pg from "pg"
import _ from "ansuko"
import { randomUUID } from "node:crypto"
import { AnyObject } from "kazamap-shared/types"
import { Get as ConfigGet, Peek as ConfigPeek, Put as ConfigPut, Delete as ConfigDelete, EnableConfigSecretEncryption, type EnableConfigSecretEncryptionResult } from "kazamap-shared/helpers/config"
import { ConfigSecretError } from "kazamap-shared/helpers/config_secret"
import { ParseError, Reload as ReloadDb, GuardClientErrors, IsDbSwitchedError, RunInDbGeneration } from "kazamap-shared/helpers/db"
import { Reload as ReloadRedis, ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { EffectiveOwnerRole, ExplicitOwnerRole, IsPublicSchema, IsReservedSchemaName, IsSeparatedUser, PrepareOwnerRole, WithOwnerRole } from "kazamap-shared/helpers/owner_role"
import { TileCacheSchemaName, TileSystemSchemaTooLong } from "kazamap-shared/helpers/schema_acl"
import { CheckDbVersion, CheckDbVersionAt, DbVersionBlockingReason, Migrate, MigrateVersionError, SERVER_SYSTEM, UpgradeWithClient } from "@src/migrate"
import { ResetDbVersionCheck } from "@src/gateway/db_version"
import { PurgeAllCachedTiles } from "./local_cache"
import { PurgeAllLayerMeta } from "./layer_meta"
import { ObliterateJobQueues, PauseJobQueues, ResumeJobQueues, WorkersStarted } from "./queue"
import { ReconcileLayers, WaitDbLogin, WarnDbSetup } from "./db_startup"
import { TenantsSharingTarget } from "./servers"
import { ReadSqlModeInput, type SqlModeYaml } from "kazamap-shared/setup/sql_mode"

// tile-server's own setup: POST /setup (first setup), PUT /setup (replace db/redis), POST /setup/revert and
// POST /setup/encrypt_secrets. Creates the system schema and runs migrate; never deletes what it created.
//
// TILE_SERVER_SYSTEM_SCHEMA overrides the schema from the stack; this default is used when it is not set
// (the same resolution as bootstrap_config.ts; independent of the API's system_schema).
const DEFAULT_SYSTEM_SCHEMA = (): string => _.trim(process.env.TILE_SERVER_SYSTEM_SCHEMA) || "kazamap_tile"

export interface SetupDbInput {
    host: string
    port?: number
    user: string
    password?: string
    database: string
    su_user?: string
    su_password?: string
    system_schema?: string
    /** Owner role. Used when su differs from user; defaults to the schema name */
    system_role?: string
    ssl?: pg.ClientConfig["ssl"]
    /** Write config secrets (passwords in db.yaml and redis.yaml) encrypted (passed by the API's setup) */
    encrypt_secrets?: boolean
    /** Operation mode. strict also needs roles (passed by the API's setup; shape as in ReadSqlModeInput) */
    sql_mode?: "simple" | "strict"
    /** Strict mode login connection per pg_role (DBRoleConnection in shared/types) */
    roles?: Record<string, AnyObject>
}

export interface SetupRedisInput {
    host: string
    port?: number
    user?: string
    password?: string
    db?: number
    /** true connects with TLS (the certificate is verified) */
    tls?: boolean
}

/**
 * Progress of `POST /setup`. When SSE is requested, each one is streamed as `data:` (service/setup.ts).
 * The API (manager/setup/tile_server.ts) maps code to the web UI's progress codes, so change both together.
 * done/total are set only for MIGRATING (number of files applied).
 */
export type SetupProgress = {
    code: "CONNECTING" | "MIGRATING" | "GRANTING" | "SAVING_CONFIG"
    done?: number
    total?: number
}

export type SetupResult =
    | { ok: true }
    | { ok: false; reason: string; message?: string; detail?: AnyObject }

const isDbInputValid = (db: AnyObject | undefined): db is SetupDbInput =>
    _.isValidStr(db?.host) && _.isValidStr(db?.user) && _.isValidStr(db?.database)

const isRedisInputValid = (redis: AnyObject | undefined): redis is SetupRedisInput =>
    _.isValidStr(redis?.host)

/**
 * systemRole: the owner role (when the admin user and app user are separate). Not used at run time; the upgrade CLI uses it for SET ROLE.
 * sqlMode: sql_mode and roles read by ReadSqlModeInput ({} for simple mode).
 */
const buildDbYaml = (db: SetupDbInput, systemSchema: string, sqlMode: SqlModeYaml, systemRole?: string) => ({
    host: db.host,
    user: db.user,
    password: _.valueOr(db.password, undefined),
    port: _.toNumber(db.port) || 5432,
    database: db.database,
    ssl: db.ssl,
    system_schema: systemSchema,
    system_prefix: "",
    system_role: systemRole,
    // Later Puts (redis.yaml, replacements) also decide encryption from this (ConfigSecretEncryption in shared/helpers/config.ts)
    encrypt_secrets: db.encrypt_secrets === true ? true : undefined,
    // Strict mode: sql_mode: strict and roles. With sql_mode: strict, Put always writes encrypted
    ...sqlMode,
})

const buildRedisYaml = (redis: SetupRedisInput) => ({
    host: redis.host,
    port: _.toNumber(redis.port) || 6379,
    username: _.valueOr(redis.user, undefined),
    password: _.valueOr(redis.password, undefined),
    db: _.toNumber(redis.db) || undefined,
    tls: redis.tls || undefined,
})

const isPermissionError = (e: unknown): e is pg.DatabaseError => _.get(e, "code") === "42501"

/**
 * Creates the tile-server schema (and the owner role when users are separate) in a DB that has none, then runs migrate.
 * Shared by POST /setup (first setup) and PUT /setup with initialize (the API moving to another DB). client is an admin user
 * connection and is left open. Migrate reads system_schema from db.yaml, so db.yaml must already have systemSchema.
 * Nothing is deleted: the schema and role stay even on failure (shared objects are never dropped; leftovers of our own are accepted).
 * Returns the owner role when users are separate (tile-servers on the same DB reuse the owner of an existing schema).
 */
const initializeSchema = async (
    client: pg.Client,
    db: Pick<SetupDbInput, "user" | "su_user" | "system_role">,
    systemSchema: string,
    notify: (progress: SetupProgress) => void,
): Promise<{ ok: true, role?: string } | Extract<SetupResult, { ok: false }>> => {
    // SECURITY (privileges): with separate admin and app users, the owner role (system_role, defaults to the schema name) owns
    // the schema and tables and the app user becomes its member (as in the API's InitialDB; shared/helpers/owner_role.ts).
    // A plain GRANT CREATE ON SCHEMA would leave tables like map_configs owned by the admin user, and the app user could not write them.
    // tile-servers on the same DB share the schema (fixed name), so an existing schema's owner is reused (adoptExistingOwner).
    let role = EffectiveOwnerRole(db, DEFAULT_SYSTEM_SCHEMA())
    // Always this shape when users are separate (the caller rejects public, so a separate setup always has a role)
    const ownerMode = !!role
    // An owner role only with separate users (as in the API's CheckDBConfig). Building the owner-role shape without separate users
    // would leave no way to upgrade.
    if (!IsSeparatedUser(db) && ExplicitOwnerRole(db)) {
        return { ok: false, reason: "db_owner_role_needs_separate_user" }
    }
    if (ownerMode) {
        notify({ code: "GRANTING" })
        try {
            await client.query("BEGIN")
            const prepared = await PrepareOwnerRole(client, {
                role: role!, schema: systemSchema, user: db.user as string, adoptExistingOwner: true,
                // The cache table schema is also created owned by the owner role (migrate runs after SET ROLE and cannot CREATE SCHEMA)
                extraSchemas: [TileCacheSchemaName(systemSchema)],
            })
            if (!prepared.ok) {
                await _.swallow(() => client.query("ROLLBACK"))
                return { ok: false, reason: prepared.reason }
            }
            role = prepared.role
            await client.query("COMMIT")
        } catch (e) {
            await _.swallow(() => client.query("ROLLBACK"))
            if (isPermissionError(e as pg.DatabaseError)) {
                const detail = await ParseError(e as pg.DatabaseError)
                return { ok: false, reason: "sql_permission_error", message: (e as Error).message, detail }
            }
            return { ok: false, reason: "grant_error", message: (e as Error).message }
        }
    }

    notify({ code: "MIGRATING" })
    try {
        const migrate = () => Migrate({
            client,
            onProgress: (message, progress) => {
                console.log("[SETUP][InitialSetup][migrate]", message)
                if (progress) { notify({ code: "MIGRATING", ...progress }) }
            },
        })
        await (ownerMode ? WithOwnerRole(client, role!, migrate) : migrate())
        // The server system (migrate/server/) runs as the admin user (only its records are written as the owner role).
        // It runs after the versioned system (v0 creates db_versions).
        await Migrate({ client, systems: [SERVER_SYSTEM], recordAs: ownerMode ? role : undefined })
    } catch (e) {
        if (isPermissionError(e)) {
            const detail = await ParseError(e)
            return { ok: false, reason: "sql_permission_error", message: e.message, detail }
        }
        // A version mismatch returns its own reason (a DB newer than the server is not a migrate failure)
        if (e instanceof MigrateVersionError) {
            return { ok: false, reason: e.reason, message: e.message, detail: { db: e.dbVersion, server: e.apiVersion } }
        }
        return { ok: false, reason: "migrate_error", message: (e as Error).message }
    }
    return { ok: true, ...(ownerMode ? { role } : {}) }
}

/** Error when default would connect to the same target as a servers.yaml tenant (422) */
const sharedTargetError = (tenants: string[]): SetupResult => ({
    ok: false, reason: "db_target_in_use",
    message: `the database and system_schema are already used by servers.yaml tenant ${tenants.map(t => `"${t}"`).join(", ")}`,
})

/**
 * `POST /setup`: accepted only while unconfigured. Runs the migration of the system schema (CREATE SCHEMA, CREATE EXTENSION postgis,
 * tables) as su_user/su_password (falling back to user/password). When su differs from user, the schema is created owned by the
 * owner role (system_role), migrate runs after SET ROLE to it, and user becomes its member (shared/helpers/owner_role.ts).
 */
export const RunInitialSetup = async (data: AnyObject, onProgress?: (progress: SetupProgress) => void): Promise<SetupResult> => {
    const notify = (progress: SetupProgress): void => { onProgress?.(progress) }

    const db = data.db as AnyObject
    const redis = data.redis as AnyObject

    if (!isDbInputValid(db)) { return { ok: false, reason: "invalid_parameter", message: "db connection info is required" } }
    if (!isRedisInputValid(redis)) { return { ok: false, reason: "invalid_parameter", message: "redis connection info is required" } }
    // Operation mode and strict mode login connections, read as the API's CheckDBConfig does, so malformed roles are never written
    // even when called without the API
    const sqlMode = ReadSqlModeInput(db)
    if (typeof sqlMode === "string") { return { ok: false, reason: sqlMode, message: "db.sql_mode / db.roles is invalid" } }

    const systemSchema = _.trim(db.system_schema as string) || DEFAULT_SYSTEM_SCHEMA()
    // SECURITY (identifiers): public is not allowed (as in the API's CheckDBConfig). Others may be able to CREATE in it, and kazamap's SQL
    // calls its own functions qualified with this schema, so an overload placed there could replace them. Rejected before connecting and before writing db.yaml.
    if (IsPublicSchema(systemSchema)) { return { ok: false, reason: "db_system_schema_public" } }
    // Also $user and names starting with pg_ (they are special in search_path)
    if (IsReservedSchemaName(systemSchema)) { return { ok: false, reason: "db_system_schema_reserved" } }
    // The cache table schema (system_schema + _cache) must fit the identifier length limit
    const tooLong = TileSystemSchemaTooLong(systemSchema)
    if (tooLong) { return { ok: false, reason: "invalid_parameter", message: tooLong } }
    // SECURITY (tenant isolation): never connect to the same target as a servers.yaml tenant
    const sharing = TenantsSharingTarget({ ...db, system_schema: systemSchema })
    if (!_.isEmpty(sharing)) { return sharedTargetError(sharing) }
    const suUser = _.valueOr(db.su_user, undefined) ?? db.user
    const suPassword = (db.su_user ? _.valueOr(db.su_password, undefined) : _.valueOr(db.password, undefined)) ?? undefined

    const clientConfig: pg.ClientConfig = {
        host: db.host,
        user: suUser,
        password: suPassword,
        port: _.toNumber(db.port) || 5432,
        database: db.database,
        ssl: db.ssl,
    }

    notify({ code: "CONNECTING" })
    const client = GuardClientErrors(new pg.Client(clientConfig), "setup")
    try {
        await client.connect()
    } catch (e) {
        return { ok: false, reason: "connection_error", message: (e as Error).message }
    }

    // Migrate() reads system_schema from db.yaml (GetSystemSchemaName() and others), so db.yaml must be written before migrating.
    // On every later failure path fail() removes it again, because a leftover db.yaml would make SetupGateway think setup is done.
    // `Put` also replaces the cache (privateConfigs) with what it wrote, so no reload is needed.
    // When `Put` returns false (cannot write, or cannot encrypt secrets because KZ_CONFIG_KEY_AUTOGEN=off and there is no key),
    // it is rolled back instead of succeeding.
    const fail = async (result: Extract<SetupResult, { ok: false }>): Promise<SetupResult> => {
        ConfigDelete("db")
        await _.swallow(() => client.end())
        return result
    }
    if (!ConfigPut("db", buildDbYaml(db as SetupDbInput, systemSchema, sqlMode))) { return fail({ ok: false, reason: "update_config_error" }) }
    await ReloadDb()

    const initialized = await initializeSchema(client, db as SetupDbInput, systemSchema, notify)
    if (!initialized.ok) { return fail(initialized) }
    if (initialized.role && !ConfigPut("db", buildDbYaml(db as SetupDbInput, systemSchema, sqlMode, initialized.role))) { return fail({ ok: false, reason: "update_config_error" }) }

    await _.swallow(() => client.end())
    notify({ code: "SAVING_CONFIG" })
    if (!ConfigPut("redis", buildRedisYaml(redis as SetupRedisInput))) { return fail({ ok: false, reason: "update_config_error" }) }

    await ReloadDb()
    await ReloadRedis()
    // DB setup warnings, the same as at startup. When db.password differs from the admin password used above for the same user, the API
    // applies it to the DB in its last step, so wait for it
    const passwordPending = suUser === db.user && !_.isNil(suPassword) && suPassword !== _.valueOr(db.password, undefined)
    void RunInDbGeneration(async () => {
        if (passwordPending) { await WaitDbLogin() }
        await WarnDbSetup()
    }).catch(e => { if (!IsDbSwitchedError(e)) { console.warn("[SETUP]", "checks after the setup failed", (e as Error)?.message) } })

    return { ok: true }
}

/** Connect timeout when checking a DB target (milliseconds; same as the API's connection test) */
const CONNECT_TIMEOUT_MS = 5000

/** How long a change can be reverted after PUT /setup replaced db (POST /setup/revert, when a later step of the API's switch fails) */
const REVERT_WINDOW_MS = 30 * 60_000

/**
 * SECURITY (config secrets): the previous db.yaml from the last PUT /setup (in this process's memory only), so it can be restored
 * without sending old values (passwords) back to the API. revision is returned by PUT, and POST /setup/revert restores only for the same
 * revision (not if another replacement happened since).
 */
let lastDbChange: { revision: string, previous: AnyObject, at: number } | null = null
/** Runs PUT /setup and POST /setup/revert one at a time */
let updating = false

/** The current db.yaml (file contents, so keys added by hand, such as sql_mode and roles, are kept) */
const currentDbYaml = (): AnyObject | null => (ConfigPeek<AnyObject>("db") || ConfigGet<AnyObject>("db") || null) as AnyObject | null

/** Whether two settings point at the same DB (host, port, database; a change of only user or password counts as the same) */
const sameDb = (a: AnyObject | null | undefined, b: AnyObject | null | undefined): boolean =>
    !!a && !!b && a.host === b.host && (_.toNumber(a.port) || 5432) === (_.toNumber(b.port) || 5432) && a.database === b.database

/**
 * Starts using the replaced db: recreates pools, redoes the version check, and drops the tile and layer metadata caches
 * (anything built from the old DB is never served for the new one).
 * When switched to another DB, the job queues are emptied too (a job holding a row id of the old DB would rewrite another row in the new one).
 * The caller runs the DB setup warnings and generation reconciliation after the version check passes (afterDbApplied).
 */
const applyDb = async ({ switched }: { switched: boolean }): Promise<void> => {
    // When switching DBs, pause the queues first so workers cannot pick up old-DB jobs between the switch and emptying the queues
    const paused = switched && RedisValidConfig()
    if (paused) { await PauseJobQueues() }
    try {
        // The same DB (only user or password changed) keeps the connection generation: running jobs and requests continue and new
        // pools are used from the next borrow. Closing the old pools is not awaited: running tiles, seeds and CTAS (no timeout by default)
        // finish on the old connections while the replacement goes ahead. Tiles and metadata stored after that do not survive,
        // thanks to the purge marks below and the check in commitLayerBuild.
        await ReloadDb({ sameTarget: !switched, wait: false })
    } catch (e) {
        if (paused) { void ResumeJobQueues() }
        throw e
    }
    ResetDbVersionCheck()
    await PurgeAllCachedTiles().catch(e => console.warn("[SETUP]", "purge tile cache failed", (e as Error)?.message))
    if (RedisValidConfig()) {
        await PurgeAllLayerMeta().catch(e => console.warn("[SETUP]", "purge layer meta failed", (e as Error)?.message))
        if (switched) { await ObliterateJobQueues() }
    }
}

/**
 * After the replaced db passes the version check, reruns the DB setup warnings and generation reconciliation without awaiting.
 * It runs only after the version check, so rebuilds are never queued for a DB whose version does not match (as startWorkers waits too).
 * It runs under the connection generation, so if the next replacement (PUT, revert) overlaps, it stops with db_switched instead
 * of borrowing connections to the new DB. Reconciliation runs only in a process that started workers (otherwise nobody would process the rebuilds).
 * passwordPending: the API applies the new password later, so wait until the DB accepts it.
 */
const afterDbApplied = ({ passwordPending = false }: { passwordPending?: boolean } = {}): void => {
    void RunInDbGeneration(async () => {
        if (passwordPending) { await WaitDbLogin() }
        await WarnDbSetup()
        if (RedisValidConfig() && WorkersStarted()) { await ReconcileLayers() }
    }).catch(e => { if (!IsDbSwitchedError(e)) { console.warn("[SETUP]", "checks after the db change failed", (e as Error)?.message) } })
}

/** Owner of a schema (undefined if the schema does not exist) */
const schemaOwnerOf = async (client: pg.Client, schema: string): Promise<string | undefined> =>
    (await client.query(`SELECT pg_catalog.pg_get_userbyid(nspowner) AS owner FROM pg_catalog.pg_namespace WHERE nspname = $1`, [schema])).rows[0]?.owner

/**
 * Result of verifyDbTarget. role is set only when moving (init): the system_role for the new db.yaml (null means none is written).
 * The previous system_role belongs to the previous DB, so it is decided again for the new one.
 */
type VerifyResult = Extract<SetupResult, { ok: false }> | { ok: true, role?: string | null }

/**
 * Checks the new target before replacing (the same check -> write -> apply -> check shape as the API's UpdateSetup).
 * It must connect as the app user and the tile-server schema version must match. An old version is migrated first
 * (separate setups need su_user; UpgradeWithClient, as in the upgrade CLI). Writes nothing apart from migrate.
 * init (the API moving to another DB): without a tile-server schema, it is created and migrated as in POST /setup
 * (initializeSchema, as the admin user su; the owner role for separate users is init.systemRole or the schema name).
 * With an existing schema, its owner (unless it is the app user) becomes the owner role.
 */
const verifyDbTarget = async (next: AnyObject, su: { user?: string, password?: string }, init?: { systemRole?: string }): Promise<VerifyResult> => {
    const base = {
        host: next.host,
        port: _.toNumber(next.port) || 5432,
        database: next.database,
        ssl: next.ssl,
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    }
    const schema = next.system_schema as string
    const prefix = (next.system_prefix as string) ?? ""
    const app = GuardClientErrors(new pg.Client({ ...base, user: next.user, password: _.valueOr(next.password, undefined) }), "setup")
    try {
        await app.connect()
    } catch (e) {
        console.warn("[SETUP]", "update setup: cannot connect to the new db", (e as Error)?.message)
        return { ok: false, reason: "connection_error" }
    }
    try {
        const check = await CheckDbVersionAt(app, schema, prefix)
        // A separate setup (system_role set and not public) migrates as the admin user after SET ROLE
        let role = next.system_role && !IsPublicSchema(schema) ? next.system_role as string : undefined
        if (init && check.status !== "uninitialized") {
            const owner = await schemaOwnerOf(app, schema)
            role = owner && owner !== next.user ? owner : undefined
        }
        const done = (): VerifyResult => ({ ok: true, ...(init ? { role: role ?? null } : {}) })
        if (check.status === "ok") { return done() }
        const blocking = DbVersionBlockingReason(check.status)
        if (blocking) { return { ok: false, reason: blocking, detail: { db: check.db, server: check.api } } }
        if (check.status === "uninitialized") {
            if (!init) { return { ok: false, reason: "db_version_uninitialized" } }
            const admin = su.user && su.user !== next.user ? GuardClientErrors(new pg.Client({ ...base, user: su.user, password: su.password }), "setup") : app
            try {
                if (admin !== app) { await admin.connect() }
                const created = await initializeSchema(admin, { user: next.user, su_user: su.user, system_role: init.systemRole }, schema, () => undefined)
                if (!created.ok) { return created }
                role = created.role
            } catch (e) {
                console.error("[SETUP]", "update setup: initialize failed", (e as Error)?.message)
                return { ok: false, reason: "connection_error" }
            } finally {
                if (admin !== app) { await _.swallow(() => admin.end()) }
            }
            const after = await CheckDbVersionAt(app, schema, prefix)
            if (after.status !== "ok") { return { ok: false, reason: "db_verify_error", detail: { db: after.db, server: after.api } } }
            console.info("[SETUP]", "initialized the tile-server schema on the new db", _.jsonStringify({ ..._.pick(next, ["host", "port", "database", "user"]), schema, role: role ?? null }))
            return done()
        }

        // Outdated: run migrate
        if (role && !su.user) { return { ok: false, reason: "db_switch_su_required", detail: { db: check.db, server: check.api } } }
        const migrator = role ? GuardClientErrors(new pg.Client({ ...base, user: su.user, password: su.password }), "setup") : app
        try {
            if (migrator !== app) { await migrator.connect() }
            const upgraded = await UpgradeWithClient(migrator, { role, schema, prefix, label: role ? su.user : next.user })
            if (!upgraded.ok) { return { ok: false, reason: upgraded.reason } }
        } catch (e) {
            if (e instanceof MigrateVersionError) { return { ok: false, reason: e.reason, detail: { db: e.dbVersion, server: e.apiVersion } } }
            console.error("[SETUP]", "update setup: migrate failed", e)
            return { ok: false, reason: "migrate_error" }
        } finally {
            if (migrator !== app) { await _.swallow(() => migrator.end()) }
        }
        const after = await CheckDbVersionAt(app, schema, prefix)
        return after.status === "ok" ? done() : { ok: false, reason: "db_version_outdated", detail: { db: after.db, server: after.api } }
    } catch (e) {
        console.error("[SETUP]", "update setup: verify failed", e)
        return { ok: false, reason: "db_verify_error" }
    } finally {
        await _.swallow(() => app.end())
    }
}

/**
 * Connects once per login connection in roles (SELECT 1). Omitted host, port, database and ssl are taken from next (the main settings),
 * and an omitted user is the pg_role name (as in newLoginPool in shared/helpers/db.ts). Returns the first pg_role that cannot connect
 * (passwords are never logged), or undefined when all connect.
 */
const unreachableRoleLogin = async (next: AnyObject, roles: Record<string, Record<string, unknown>>): Promise<string | undefined> => {
    for (const [pgRole, rc] of Object.entries(roles)) {
        const user = (rc.user as string | undefined) ?? pgRole
        const client = GuardClientErrors(new pg.Client({
            host: (rc.host as string | undefined) ?? next.host,
            port: (rc.port as number | undefined) ?? (_.toNumber(next.port) || 5432),
            database: (rc.database as string | undefined) ?? next.database,
            ssl: (rc.ssl as pg.ClientConfig["ssl"] | undefined) ?? next.ssl,
            user,
            password: rc.password as string | undefined,
            connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        }), "setup")
        try {
            await client.connect()
            await client.query("SELECT 1")
        } catch (e) {
            console.warn("[SETUP]", "update setup: cannot connect with the login role of a pg_role", _.jsonStringify({ pg_role: pgRole, user }), (e as Error)?.message)
            return pgRole
        } finally {
            await _.swallow(() => client.end())
        }
    }
    return undefined
}

/**
 * `PUT /setup`: accepted only when configured. Replaces the db and redis connection settings. `system_schema`, `system_prefix`,
 * `system_role` and other keys written by hand in db.yaml (pool_options and so on) are kept; sql_mode and roles are taken from the
 * body only when the body's db has sql_mode.
 * Before replacing db, the new target is checked (verifyDbTarget; migrated if outdated). After replacing, the version is checked again,
 * and on failure the previous db.yaml is restored.
 * Returns a revision after replacing, so POST /setup/revert can undo it when a later step of the API's connection change fails.
 * su_user and su_password are used only for migrate and never written to db.yaml.
 * initialize: true in the body (the API moving to another DB): creates the tile-server schema in the new DB if missing (as POST /setup;
 * db.system_role is the owner role for separate users) and decides system_role again for the new DB. What was created there stays
 * after POST /setup/revert.
 * password_pending: true in the body (the API redoing first setup): db.password is a new password applied to the DB later (the admin
 * user of a bundled database without a separate app user). Accepted only when user equals su_user; the check before replacing connects
 * with su_password. The new pools cannot connect yet, so the version check and revert afterwards are skipped.
 * same_db: true in the body (the API switching from simple to strict mode): keeps the target and replaces db's sql_mode and roles.
 * With db.user, user and password too (the app user after separating on a bundled database); with db.system_role, the owner role
 * too (null removes it). Checks (login connections, version) and revert work as usual. Cannot be combined with initialize or password_pending.
 */
export const RunUpdateSetup = async (data: AnyObject): Promise<SetupResult & { revision?: string }> => {
    if (updating) { return { ok: false, reason: "setup_in_progress" } }
    updating = true
    try {
        return await runUpdateSetup(data)
    } finally {
        updating = false
    }
}

const runUpdateSetup = async (data: AnyObject): Promise<SetupResult & { revision?: string }> => {
    const previous = currentDbYaml()
    if (!previous) { return { ok: false, reason: "uninitialized" } }

    // same_db: keeps the DB and replaces only the operation mode and roles (plus user and password when user is given, and the owner
    // role when system_role is given), for the API's switch from simple to strict mode. The target (host, port, database, ssl) comes
    // from the current db.yaml. Without user, the current user and password stay (the API does not know tile-server's password).
    const sameDbOnly = data.same_db === true
    let db = data.db as AnyObject | undefined
    if (sameDbOnly) {
        if (!_.isPlainObject(db) || !_.has(db, "sql_mode") || data.initialize === true || data.password_pending === true
            || (_.has(db, "user") && (!_.isValidStr(db!.user) || !_.isValidStr(db!.password)))
            || (_.has(db, "system_role") && !_.isNull(db!.system_role) && !_.isValidStr(db!.system_role))) {
            return { ok: false, reason: "invalid_parameter", message: "same_db needs db.sql_mode (and db.password with db.user)" }
        }
        db = {
            ..._.pick(previous, ["host", "port", "database", "ssl", "user", "password"]),
            ...(_.has(db, "user") ? { user: db!.user, password: db!.password } : {}),
            sql_mode: db!.sql_mode,
            ...(_.has(db, "roles") ? { roles: db!.roles } : {}),
        }
    }
    const redis = data.redis as AnyObject | undefined

    if (db && !isDbInputValid(db)) { return { ok: false, reason: "invalid_parameter", message: "db connection info is invalid" } }
    if (redis && !isRedisInputValid(redis)) { return { ok: false, reason: "invalid_parameter", message: "redis connection info is invalid" } }

    // The new password is not applied to the DB yet (the admin user of a bundled database). The check connects with the current password (su_password)
    const passwordPending = data.password_pending === true
    if (passwordPending && (!db || !_.isString(db.su_user) || db.su_user !== db.user || !_.isString(db.su_password) || !db.su_password)) {
        return { ok: false, reason: "invalid_parameter", message: "password_pending needs db.user = db.su_user and db.su_password" }
    }

    let revision: string | undefined
    if (db) {
        // Operation mode: when the body's db has sql_mode, sql_mode and roles are replaced too, so redoing the API's first setup does not
        // leave tile-server with the previous run's login role passwords (read as in POST /setup). Otherwise they stay (moving DBs).
        let sqlMode: SqlModeYaml | undefined
        if (_.has(db, "sql_mode")) {
            const read = ReadSqlModeInput(db)
            if (typeof read === "string") { return { ok: false, reason: read, message: "db.sql_mode / db.roles is invalid" } }
            sqlMode = read
        }
        const next: AnyObject = _.omitBy({
            ...(sqlMode ? _.omit(previous, ["sql_mode", "roles"]) : previous),
            ...sqlMode,
            host: db.host,
            port: _.toNumber(db.port) || 5432,
            database: db.database,
            user: db.user,
            password: _.valueOr(db.password, undefined),
            ssl: db.ssl,
        }, _.isUndefined)
        // system_role for same_db: tile-server's owner role after separating users (the upgrade CLI uses it for SET ROLE). null removes it
        const rawDb = data.db as AnyObject
        if (sameDbOnly && _.has(rawDb, "system_role")) {
            if (_.isString(rawDb.system_role)) { next.system_role = rawDb.system_role } else { delete next.system_role }
        }
        // SECURITY (tenant isolation): never move to the same target as a servers.yaml tenant; otherwise v0 endpoints could read and
        // write that tenant's layers. When changing: keep this check in both POST and PUT /setup.
        const sharing = TenantsSharingTarget(next)
        if (!_.isEmpty(sharing)) { return sharedTargetError(sharing) }
        // Each login connection in the new roles is connected once before writing, so roles that cannot connect are never written (as in the API's CheckDB)
        if (sqlMode?.roles) {
            const unreachable = await unreachableRoleLogin(next, sqlMode.roles)
            if (unreachable) { return { ok: false, reason: "db_role_connect_error", detail: { pg_role: unreachable } } }
        }
        // initialize: the API moving to another DB. Creates the tile-server schema if missing (as POST /setup); system_role is used only then
        const init = data.initialize === true ? { systemRole: _.valueOr(db.system_role, undefined) ?? undefined } : undefined
        const verified = await verifyDbTarget(passwordPending ? { ...next, password: db.su_password } : next,
            { user: _.valueOr(db.su_user, undefined) ?? undefined, password: _.valueOr(db.su_password, undefined) ?? undefined }, init)
        if (!verified.ok) { return verified }
        if (init) {
            if (verified.role) { next.system_role = verified.role } else { delete next.system_role }
        }

        if (!ConfigPut("db", next)) { return { ok: false, reason: "update_config_error" } }
        const switched = !sameDb(previous, next)
        await applyDb({ switched })
        // Check after replacing (the version matches over a pool connection); restore the previous one on failure. Skipped for
        // password_pending, which cannot connect yet (the API applies the password in its last step).
        const after = passwordPending ? undefined : await _.swallow(() => CheckDbVersion())
        if (passwordPending) {
            console.info("[SETUP]", "update setup: the new password is applied later by the api; skipped the version check after the swap")
        } else if (after?.status !== "ok") {
            console.error("[SETUP]", "update setup: the new db did not pass the version check; reverting", after?.status ?? "unreachable")
            ConfigPut("db", previous)
            await applyDb({ switched })
            afterDbApplied()
            return { ok: false, reason: "db_verify_error" }
        }
        afterDbApplied({ passwordPending })
        revision = randomUUID()
        lastDbChange = { revision, previous, at: Date.now() }
        console.info("[SETUP]", "db connection was replaced", _.jsonStringify({
            before: _.pick(previous, ["host", "port", "database", "user"]),
            after: _.pick(next, ["host", "port", "database", "user"]),
        }))
    }
    if (redis) {
        // Not a success if it cannot be written (when there is no key to encrypt with and db was given, writing db.yaml above already failed)
        if (!ConfigPut("redis", buildRedisYaml(redis as SetupRedisInput))) { return { ok: false, reason: "update_config_error" } }
        await ReloadRedis()
    }

    return { ok: true, ...(revision ? { revision } : {}) }
}

/**
 * `POST /setup/revert`: undoes the db replacement of the last PUT /setup (only with the same revision, within REVERT_WINDOW_MS,
 * and while this process remembers it). Called when a step of the API's connection change after replacing tile-server's db fails.
 * Returns revert_not_available when it cannot revert.
 */
export const RunRevertSetup = async (data: AnyObject): Promise<SetupResult> => {
    if (updating) { return { ok: false, reason: "setup_in_progress" } }
    const change = lastDbChange
    if (!change || !_.isString(data.revision) || data.revision !== change.revision || Date.now() - change.at > REVERT_WINDOW_MS) {
        return { ok: false, reason: "revert_not_available" }
    }
    updating = true
    try {
        const switched = !sameDb(currentDbYaml(), change.previous)
        if (!ConfigPut("db", change.previous)) { return { ok: false, reason: "update_config_error" } }
        lastDbChange = null
        await applyDb({ switched })
        afterDbApplied()
        console.info("[SETUP]", "db connection was reverted", _.jsonStringify(_.pick(change.previous, ["host", "port", "database", "user"])))
        return { ok: true }
    } finally {
        updating = false
    }
}

/**
 * `POST /setup/encrypt_secrets` (Bearer): turns on config secret encryption (called from "Turn on encryption" in the API's system settings).
 * Writes encrypt_secrets: true to its own db.yaml and rewrites db.yaml and redis.yaml with its own key (created if missing; the API's key
 * is not used). servers.yaml is not written. If the key cannot be created (KZ_CONFIG_KEY_AUTOGEN=off) or read, nothing is written
 * and it returns config_key_missing or config_key_invalid.
 * Values do not change (they only become ciphertext), so connections are not recreated.
 */
export const RunEnableSecretEncryption = (): { ok: true, result: EnableConfigSecretEncryptionResult } | { ok: false, reason: string } => {
    if (updating) { return { ok: false, reason: "setup_in_progress" } }
    updating = true
    try {
        const result = EnableConfigSecretEncryption(["db", "redis"])
        if (!result) { return { ok: false, reason: "uninitialized" } }
        if (result.status === "not_writable") { return { ok: false, reason: "update_config_error" } }
        console.info("[CONFIG_AUDIT]", _.jsonStringify({ kind: "config_secrets_enable", switch: result.status, files: result.files }))
        return { ok: true, result }
    } catch (e) {
        console.error("[CONFIG]", "enabling config secret encryption stopped", e instanceof ConfigSecretError ? e.message : (e as NodeJS.ErrnoException)?.code ?? e)
        return { ok: false, reason: e instanceof ConfigSecretError && e.reason === "key_missing" ? "config_key_missing" : "config_key_invalid" }
    } finally {
        updating = false
    }
}
