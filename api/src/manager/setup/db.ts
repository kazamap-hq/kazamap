import { AnyObject } from "kazamap-shared/types";
import { CheckConfigFunc, SetupFunc } from "./type";
import _ from "ansuko";
import pg, { escapeIdentifier, escapeLiteral } from "pg";
import { GuardClientErrors } from "kazamap-shared/helpers/db"
import { EffectiveOwnerRole, ExplicitOwnerRole, IsPublicSchema, IsReservedSchemaName, IsSeparatedUser, IsValidSystemPrefix, PrepareOwnerRole, SchemaNameTooLong, ScramVerifier, WithOwnerRole } from "kazamap-shared/helpers/owner_role";
import { GENERATE_PASSWORD, IsValidAdminPassword, IsValidNewUserPassword, ParseDbUrl } from "kazamap-shared/setup/connection";
import { BUILTIN_DB_EXTENSIONS } from "kazamap-shared/helpers/owner_role";
import { WriteConfig } from "./write_config";
import { Migrate, MigrateVersionError } from "@src/migrate";
import { SyncRegionMasters } from "@src/manager/region_masters";
import { ReadSqlModeInput } from "kazamap-shared/setup/sql_mode";
import { EnvTileSystemSchema, TileCacheSchema } from "@src/manager/tile_schemas";
import { TileCacheSchemaName } from "kazamap-shared/helpers/schema_acl";
import { CacheGrantSql, CreateRoleSpec, CreateRolesSql, LoginRoleNameOf, ReadCreateRolesInput, RolesOfCreateRoles, STRICT_DATA_SCHEMA } from "kazamap-shared/setup/create_roles";
import { SimpleDataSchemaSql, WillGrantSimpleDataSchema } from "kazamap-shared/setup/simple_data_schema";

// DB section of the setup: checks the connection and the admin user, writes db.yaml, and initializes the database
// (owner role, schemas, strict mode roles, migrate). Also changes the bundled database's admin password at the very end.
/**
 * Normalizes the ssl setting into a shape both pg and db.yaml accept (boolean | object | undefined).
 * Shared so that InitialDB's admin connection and UpdateDBConfig's output interpret it the same way.
 */
export const BuildSsl = (raw: unknown): pg.ClientConfig["ssl"] => {
    if (_.isBoolean(raw)) { return _.toBool(raw)! }
    if (raw && typeof raw === "object") {
        const ssl = raw as AnyObject
        return {
            // SECURITY (TLS): undefined when not written (= verify). ansuko's toBool turns undefined/null into false, so without this an ssl
            // with only a CA (the screen's "CA certificate (PEM)") would become rejectUnauthorized: false and be written to db.yaml unverified
            rejectUnauthorized: _.isNil(ssl.rejectUnauthorized) ? undefined : _.toBool(ssl.rejectUnauthorized) ?? undefined,
            ca: _.valueOr(ssl.ca, undefined),
            key: _.valueOr(ssl.key, undefined),
            cert: _.valueOr(ssl.cert, undefined),
        }
    }
    return undefined
}

/**
 * SECURITY (privileges): whether this is the bundled database (compose's db). Decided by whether the target (host, port, database)
 * and the admin user equal the server's env (BUILTIN_DB_INTERNAL_URL).
 * When changing: never let the body (YAML) declare "bundled". Even if it is tampered with, the admin password of another database
 * must never be changed (kazamap does not change the user's database).
 */
export const IsBuiltinDb = (config: AnyObject | undefined): boolean => {
    const builtin = ParseDbUrl(process.env.BUILTIN_DB_INTERNAL_URL ?? "")
    if (!builtin || !config) { return false }
    return _.trim(String(config.host ?? "")) === builtin.host
        && (_.toNumber(config.port) ?? 5432) === (builtin.port ?? 5432)
        && config.database === builtin.database
        && config.su_user === builtin.user
}

/**
 * Puts the db values into the shape used for checks and writes (BuildSetupConfigs, TestDBConfigConnections). Does not modify the input.
 * If the app user is the admin user (not separated), it is one role with one password: the admin's new password (su_new_password)
 * if given; otherwise, when password is also missing, su_password becomes db.yaml's password (the bundled default does not write password).
 */
export const NormalizeDbConfig = <T extends AnyObject | undefined>(config: T): T => {
    if (!config || !config.su_user || IsSeparatedUser(config)) { return config }
    const newPassword = _.valueOr(config.su_new_password, undefined)
    if (newPassword) { return { ...config, password: newPassword } }
    if (_.isNil(config.password) && !_.isNil(config.su_password)) { return { ...config, password: config.su_password } }
    return config
}

/**
 * SECURITY (privileges): tile-server names that created roles must not use: tile-server's owner role when it reuses the API's db
 * ("the API's owner role + _tile" of TileDbFromApiDb), tile-server's schema (TILE_SERVER_SYSTEM_SCHEMA) and its cache schema.
 * An overlap would reuse the existing owner role as a pg_role and make login roles its members (reaching tile-server's tables).
 */
const tileReservedNames = (config: AnyObject | undefined): string[] => {
    const apiRole = config ? EffectiveOwnerRole(config, "public") : undefined
    const schema = EnvTileSystemSchema()
    return [apiRole ? `${apiRole}_tile` : undefined, schema, TileCacheSchemaName(schema)].filter((v): v is string => !!v)
}

/**
 * The input db's create_roles (roles the setup creates in the bundled database). undefined if none.
 * invalid_parameter if roles does not match the shape built from create_roles (ExpandCreateRoles): both were written, or roles was edited afterwards.
 */
export const CreateRolesOf = (config: AnyObject | undefined): CreateRoleSpec[] | undefined | string => {
    const specs = ReadCreateRolesInput(config, {
        builtin: IsBuiltinDb(config),
        ownerRole: config ? EffectiveOwnerRole(config, _.trim(config.system_schema)) : undefined,
        reserved: tileReservedNames(config),
    })
    if (specs === undefined || typeof specs === "string") { return specs }
    const roles = config?.roles
    const matches = _.isPlainObject(roles) && _.isEqual(Object.keys(roles).sort(), specs.map(s => s.pg_role).sort())
        && specs.every(s => roles[s.pg_role]?.user === LoginRoleNameOf(s.pg_role) && typeof roles[s.pg_role]?.password === "string"
            && Object.keys(roles[s.pg_role]).every(k => k === "user" || k === "password"))
    return matches ? specs : "invalid_parameter"
}

/**
 * SECURITY (secrets): with create_roles and no roles, adds roles (login role names and generated passwords) (BuildSetupConfigs; returns a copy).
 * The passwords are written to db.yaml as ciphertext (strict mode always encrypts) and returned only once, in POST /setup's done.
 */
export const ExpandCreateRoles = <T extends AnyObject | undefined>(config: T): T => {
    if (!config || _.isNil(config.create_roles) || !_.isNil(config.roles)) { return config }
    const specs = ReadCreateRolesInput(config, { builtin: IsBuiltinDb(config) })
    // Not added on shape errors (CheckDBConfig returns the error through CreateRolesOf)
    if (specs === undefined || typeof specs === "string") { return config }
    return { ...config, roles: RolesOfCreateRoles(specs) }
}

/** Wait for the connection test (ms). Kept short so an unreachable server does not make the setup look stuck */
const CONNECT_TIMEOUT_MS = 5000

/** Connects and checks that SELECT 1 works. Throws otherwise */
export const TestDBConnection = async (option: pg.ClientConfig): Promise<void> => {
    const client = GuardClientErrors(new pg.Client({ connectionTimeoutMillis: CONNECT_TIMEOUT_MS, ...option }), "setup")
    try {
        await client.connect()
        await client.query("SELECT 1")
    } finally {
        try { await client.end() } catch { /* noop */ }
    }
}

/**
 * Result of TestDBConfigConnections. userWillBeCreated: the app user does not exist and the setup (InitialDB) creates it as the admin user.
 * userPasswordWillBeReset: in the bundled database the app user already exists (left by a setup that failed after initializing the database)
 * and InitialDB resets its password.
 */
export interface DbConnectionsResult {
    status: true | "DB_CONNECT_ERROR" | "DB_SU_CONNECT_ERROR" | "DB_USER_CANNOT_CREATE" | "DB_USER_PASSWORD_REQUIRED" | "DB_USER_PASSWORD_INVALID"
    userWillBeCreated?: boolean
    userPasswordWillBeReset?: boolean
}

/** Connects and runs fn (read only). Gives up after the same time as the connection test */
const withClient = async <T>(option: pg.ClientConfig, fn: (client: pg.Client) => Promise<T>): Promise<T> => {
    const client = GuardClientErrors(new pg.Client({ connectionTimeoutMillis: CONNECT_TIMEOUT_MS, ...option }), "setup")
    try {
        await client.connect()
        return await fn(client)
    } finally {
        try { await client.end() } catch { /* noop */ }
    }
}

/**
 * Whether the db's connection user (written to db.yaml, used at runtime) and the super user InitialDB uses (su_user) can connect.
 * One attempt when su_user is missing or equals the connection user (with the same password). Used by CheckDBConfig and
 * POST /setup/valid_db (the connection test).
 * With the admin user and the app user separated and the app user missing, it passes if the admin can create it (superuser or CREATEROLE)
 * and a password is given (InitialDB creates it; shared/helpers/owner_role.ts). An existing user that cannot connect is DB_CONNECT_ERROR
 * (wrong password, ...). In the bundled database, though, a non-superuser passes and InitialDB resets its password
 * (left by a previous setup; userPasswordWillBeReset).
 */
export const TestDBConfigConnections = async (raw: AnyObject): Promise<DbConnectionsResult> => {
    const config = NormalizeDbConfig(raw)
    const base = {
        host: config.host,
        port: _.toNumber(config.port) ?? 5432,
        database: config.database,
        ssl: BuildSsl(config.ssl),
    }
    const su = { ...base, user: config.su_user, password: _.valueOr(config.su_password, undefined) }
    const testSu = !!config.su_user && (config.su_user !== config.user || config.su_password !== config.password)
    if (testSu) {
        try {
            await TestDBConnection(su)
        } catch (e) {
            console.error("SETUP", "Check DB Config: super user connect error", e)
            return { status: "DB_SU_CONNECT_ERROR" }
        }
    }
    // Not separated and changing the admin password: the app user is the admin user, and the new password is not active yet (changed at the end of the setup)
    if (!IsSeparatedUser(config) && _.valueOr(config.su_new_password, undefined)) { return { status: true } }
    try {
        await TestDBConnection({ ...base, user: config.user, password: _.valueOr(config.password, undefined) })
        return { status: true }
    } catch (e) {
        console.error("SETUP", "Check DB Config: connect error", e)
    }
    if (!IsSeparatedUser(config)) { return { status: "DB_CONNECT_ERROR" } }

    // The app user cannot connect. As the admin user, check whether it exists and whether it can be created (read only)
    try {
        const r = await withClient(su, async client => (await client.query(
            `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1) AS user_exists,
                    (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = $1) AS user_super,
                    (SELECT rolsuper OR rolcreaterole FROM pg_catalog.pg_roles WHERE rolname = current_user) AS can_create`,
            [config.user],
        )).rows[0])
        // SECURITY (privileges): in the bundled database (owned by kazamap), an existing app user is left by a setup that failed after initializing
        // the database (COMMIT). The password the screen regenerated does not work, so InitialDB resets it as the admin user (same as login roles).
        // An existing database still stops when it cannot connect (never change the password of someone else's user)
        const reset = r?.user_exists && IsBuiltinDb(config) && !r.user_super
        if (r?.user_exists && !reset) { return { status: "DB_CONNECT_ERROR" } }
        if (!r?.can_create) { return { status: "DB_USER_CANNOT_CREATE" } }
        if (!_.valueOr(config.password, undefined)) { return { status: "DB_USER_PASSWORD_REQUIRED" } }
        if (!IsValidNewUserPassword(config.password)) { return { status: "DB_USER_PASSWORD_INVALID" } }
        return reset ? { status: true, userPasswordWillBeReset: true } : { status: true, userWillBeCreated: true }
    } catch (e) {
        console.error("SETUP", "Check DB Config: inspect user error", e)
        return { status: "DB_CONNECT_ERROR" }
    }
}

/** SECURITY (privileges, search_path): checks the db section before anything is written, including a real connection test. */
export const CheckDBConfig: CheckConfigFunc = async (config) => {

    if (
        !config.host ||
        !config.user ||
        !config.database ||
        !config.su_user ||
        // Strings only: ansuko's _.trim turns the array ["public"] into "public", so YAML `system_schema: [public]` would slip past
        // the public check below (false for non-strings) and be written to db.yaml
        typeof config.system_schema !== "string" ||
        !_.trim(config.system_schema)
    ) {
        return "invalid_parameter"
    }

    // SECURITY (search_path hijacking): public is never allowed as system_schema (also when not separated). public belongs to the user,
    // others may be able to CREATE there, and in the search_path of kazamap's connections it would let them swap functions kazamap's SQL calls.
    // When separated, making system_role the tables' owner also needs a schema other than public (public's owner cannot be changed)
    if (IsPublicSchema(config.system_schema)) {
        return "db_system_schema_public"
    }
    // Names $user and pg_* are not allowed either (they are special in search_path)
    if (IsReservedSchemaName(config.system_schema)) {
        return "db_system_schema_reserved"
    }
    // PG truncates names over 63 bytes, which would no longer match where they are excluded by name.
    // SECURITY (SQL): system_prefix is letters, digits and _ only (${prefix} is expanded raw into SQL)
    if (SchemaNameTooLong(config.system_schema) || !IsValidSystemPrefix(config.system_prefix)) {
        return "invalid_parameter"
    }

    // An owner role only when separated (creating the owner-role shape without separating leaves no way to upgrade; EffectiveOwnerRole)
    if (!IsSeparatedUser(config) && ExplicitOwnerRole(config)) {
        return "db_owner_role_needs_separate_user"
    }

    // The owner role would be the admin user itself (the bundled database's admin user and schema are both kazamap).
    // PrepareOwnerRole rejects it too, but this shows it at the check step
    if (IsSeparatedUser(config) && EffectiveOwnerRole(config, "public") === config.su_user) {
        return "db_owner_role_not_allowed"
    }

    // The shape of the SQL mode (sql_mode) and strict mode login connections (roles), and of roles created in the bundled database (create_roles).
    // roles is built from create_roles by BuildSetupConfigs (ExpandCreateRoles). create_roles is checked before sql_mode:
    // roles is not added when not bundled or not separated, so checking sql_mode first would hide the reason behind db_strict_roles_required
    const created = CreateRolesOf(config)
    if (typeof created === "string") { return created }

    const sqlMode = ReadSqlModeInput(config)
    if (typeof sqlMode === "string") { return sqlMode }

    // SECURITY (privileges): the admin password is changed only for the bundled database (the admin user of the user's database is never touched).
    // The placeholder GENERATE_PASSWORD is turned into a password when the setup runs
    const newPassword = _.valueOr(config.su_new_password, undefined)
    if (newPassword) {
        if (!IsBuiltinDb(config)) { return "DB_ADMIN_PASSWORD_NOT_BUILTIN" }
        if (newPassword !== GENERATE_PASSWORD && !IsValidAdminPassword(newPassword)) { return "DB_ADMIN_PASSWORD_INVALID" }
    }

    // Before saving, check that the target about to be written is actually reachable
    const tested = (await TestDBConfigConnections(config)).status
    if (tested !== true) { return tested }

    // SECURITY (privileges): the data schema of separated simple mode. If it exists and its owner is not the admin user, never GRANT on
    // someone else's schema. On an existing database the user unchecks the option and grants it themselves
    if (WillGrantSimpleDataSchema(config, IsBuiltinDb(config))) {
        const owner = await DataSchemaOwner(config).catch(e => {
            console.error("SETUP", "Check DB Config: data schema owner error", e)
            return { error: "DB_SU_CONNECT_ERROR" as const }
        })
        if (typeof owner === "object" && owner) { return owner.error }
        if (owner && owner !== config.su_user) { return "db_data_schema_owner_mismatch" }
    }
    return true
}

/** The owner of the data schema (STRICT_DATA_SCHEMA), read as the admin user. null if it does not exist */
const DataSchemaOwner = async (config: AnyObject): Promise<string | null> => withClient({
    host: config.host,
    port: _.toNumber(config.port) ?? 5432,
    database: config.database,
    ssl: BuildSsl(config.ssl),
    user: config.su_user,
    password: _.valueOr(config.su_password, undefined),
}, client => dataSchemaOwnerOf(client))

const dataSchemaOwnerOf = async (client: Pick<pg.Client, "query">): Promise<string | null> => (await client.query<{ owner: string }>(
    `SELECT pg_catalog.pg_get_userbyid(n.nspowner)::text AS owner FROM pg_catalog.pg_namespace n WHERE n.nspname OPERATOR(pg_catalog.=) $1::name`,
    [STRICT_DATA_SCHEMA])).rows[0]?.owner ?? null

/** Writes db.yaml (never overwrites; the connection is changed through the db switch flow). */
export const UpdateDBConfig: SetupFunc = async (callback, config, options) => {
    if (!config) { return "system_error" } // config is required

    const ssl = BuildSsl(config.ssl)
    let pool_options: AnyObject | undefined = undefined
    if (config.pool_options && typeof config.pool_options === "object") {
        pool_options = {
            max_connection: _.toNumber(config.pool_options.max_connection) ?? undefined,
            idle_timeout_sec: _.toNumber(config.pool_options.idle_timeout_sec) ?? undefined,
            connection_timeout_sec: _.toNumber(config.pool_options.connection_timeout_sec) ?? undefined,
            query_timeout_sec: _.toNumber(config.pool_options.query_timeout_sec) ?? undefined,
        }
    }

    // CheckDBConfig checked sql_mode and roles (InitialSetup always runs CheckSetupConfigs first). Still nothing is written on shape errors
    const sqlMode = ReadSqlModeInput(config)
    if (typeof sqlMode === "string") { return sqlMode }

    // CheckDBConfig checked system_schema (required, public rejected)
    const system_schema = _.trim(config.system_schema)
    const system_prefix = config.system_prefix ? config.system_prefix : ""

    const data = {
        host: config.host,
        user: config.user,
        password: _.valueOr(config.password, undefined),
        port: _.toNumber(config.port) ?? 5432,
        database: config.database,
        ssl,
        pool_options,
        job_timeout_sec: _.toNumber(config.job_timeout_sec) ?? undefined,
        // When the admin user and the app user are separated, the default owner role (same name as the schema) is written too (same as InitialDB)
        system_role: EffectiveOwnerRole(config, system_schema),
        system_schema,
        system_prefix,
        // Encrypt config secrets in simple mode (off is not written = default)
        encrypt_secrets: config.encrypt_secrets === true ? true : undefined,
        // Strict mode: sql_mode: strict and a login connection per pg_role. Role passwords are written as ciphertext (strict mode always encrypts)
        ...sqlMode,
    }

    try {
        WriteConfig("db.yaml", data, false, options?.encryptSecrets)
        return true
    } catch (e) {
        console.error("SETUP", "DB Config write error", e)
        return "update_config_error"
    }
}

/**
 * SECURITY (privileges, role creation): initializes the database as the admin user: owner role and schemas (plus strict mode roles or
 * the simple mode data schema) in one transaction, then migrate, then copying region masters.
 * When changing: keep schema/role creation in its own committed transaction with IF NOT EXISTS, and never DROP on failure.
 */
export const InitialDB: SetupFunc = async (callback, config) => {
    if (!config) { return "system_error" } // config is required

    // The admin (super user) connection. The pg client is built directly from su_user/su_password entered on the setup screen,
    // not from the runtime helper (db.yaml's user/password). Without su_user (e.g. builtin) it falls back to user/password.
    const adminUser = _.valueOr(config.su_user, undefined) ?? config.user
    const adminPassword = config.su_user
        ? _.valueOr(config.su_password, undefined)
        : _.valueOr(config.password, undefined)

    if (!adminUser || !config.host || !config.database) { return "invalid_parameter" }

    const clientConfig: pg.ClientConfig = {
        host: config.host,
        user: adminUser,
        password: adminPassword,
        port: _.toNumber(config.port) ?? 5432,
        database: config.database,
        ssl: BuildSsl(config.ssl),
    }

    // Same computation as UpdateDBConfig (matches system_schema and system_role written to db.yaml). CheckDBConfig already rejects public and empty
    // (InitialSetup always runs CheckSetupConfigs first), but this also stops without creating anything
    const schema = _.trim(config.system_schema)
    if (!schema || IsPublicSchema(schema) || IsReservedSchemaName(schema) || SchemaNameTooLong(schema) || !IsValidSystemPrefix(config.system_prefix)) { return "invalid_parameter" }
    const role = EffectiveOwnerRole(config, schema)
    // The shape where an owner role owns the schema. Always this when the admin user and the app user are separated
    const ownerMode = !!role

    const client = GuardClientErrors(new pg.Client(clientConfig), "setup")
    try {
        await client.connect()
    } catch (e) {
        console.error("SETUP", "InitialDB connect error", e)
        return "INITIAL_DB_CONNECT_ERROR"
    }

    try {
        // 1) Create schemas/roles, committed first in a transaction separate from migrate.
        //    No unconditional DROP; everything is created with IF NOT EXISTS (shared schemas/roles must not be broken;
        //    leaving our own schema/role behind when migrate fails is acceptable).
        try {
            await client.query("BEGIN")
            if (ownerMode) {
                // The owner role (NOLOGIN), schemas it owns, extensions, and the app user as a member (shared/helpers/owner_role.ts)
                console.log("[SETUP][InitialDB]", "prepare owner role", role, schema)
                // Creates the app user if missing (CheckDBConfig checked that it can be created and a password is given).
                // In the bundled database, resets the password of an app user left by a previous setup (userPasswordWillBeReset)
                const prepared = await PrepareOwnerRole(client, { role: role!, schema, user: config.user, createUserPassword: _.valueOr(config.password, undefined),
                    resetUserPassword: IsBuiltinDb(config),
                    // The bundled database belongs to kazamap, so pg_trgm is installed for name similarity search
                    // (never installed in databases that are not bundled)
                    extraExtensions: IsBuiltinDb(config) ? BUILTIN_DB_EXTENSIONS : undefined })
                if (!prepared.ok) {
                    try { await client.query("ROLLBACK") } catch { /* noop */ }
                    return prepared.reason
                }
                // Strict mode in the bundled database: pg_roles, login roles and the data schema, in the same transaction (all rolled back on failure)
                const specs = CreateRolesOf(config)
                if (typeof specs === "string") {
                    try { await client.query("ROLLBACK") } catch { /* noop */ }
                    return specs
                }
                if (specs) {
                    const strict = await PrepareStrictRoles(client, specs, { user: config.user, adminUser, roles: config.roles })
                    if (strict !== true) {
                        try { await client.query("ROLLBACK") } catch { /* noop */ }
                        return strict
                    }
                } else if (WillGrantSimpleDataSchema(config, IsBuiltinDb(config))) {
                    // Separated simple mode: create the data schema and grant USAGE and CREATE to the app user, in the same transaction
                    const simple = await PrepareSimpleDataSchema(client, { user: config.user, adminUser, builtin: IsBuiltinDb(config) })
                    if (simple !== true) {
                        try { await client.query("ROLLBACK") } catch { /* noop */ }
                        return simple
                    }
                }
            } else {
                console.log("[SETUP][InitialDB]", "create schema if not exists", schema)
                await client.query(`CREATE SCHEMA IF NOT EXISTS ${escapeIdentifier(schema)}`)
            }
            await client.query("COMMIT")
        } catch (e) {
            try { await client.query("ROLLBACK") } catch { /* noop */ }
            console.error("SETUP", "InitialDB schema/role error", e)
            return "INITIAL_DB_SCHEMA_ERROR"
        }

        // 2) Run migrate (migrate.ts at the src root) with the same admin client injected for the DDL.
        //    The front end (progress.tsx) treats statuses outside PROGRESS_CODES as errors, so per-file progress goes only to the server log, not the SSE callback.
        //    In the owner-role shape it runs under SET ROLE (tables, materialized views and functions are owned by the role,
        //    so the app user, a member, can write and REFRESH them)
        try {
            const migrate = () => Migrate({
                client,
                onProgress: (message) => console.log("[SETUP][InitialDB][migrate]", message),
            })
            await (ownerMode ? WithOwnerRole(client, role!, migrate) : migrate())
        } catch (e) {
            console.error("SETUP", "InitialDB migrate error", e)
            // On a version mismatch the reason is returned as is (shown on screen; a database that is too new is not a migrate failure)
            if (e instanceof MigrateVersionError) { return e.reason }
            return "migrate_error"
        }

        // 3) Copy the region masters, as the same role as migrate. A failure does not stop the setup
        //    (imports copy them again before reading the masters)
        try {
            const sync = () => SyncRegionMasters(client, "setup")
            await (ownerMode ? WithOwnerRole(client, role!, sync) : sync())
        } catch (e) {
            console.warn("[SETUP][InitialDB]", "could not load the region masters (retried before imports)", (e as Error)?.message ?? e)
        }

        return true
    } finally {
        try { await client.end() } catch { /* noop */ }
    }
}

/** server_version_num as a number (0 if unreadable) */
const serverVersionNum = async (client: Pick<pg.Client, "query">): Promise<number> =>
    Number((await client.query<{ v: string }>("SELECT pg_catalog.current_setting('server_version_num') AS v")).rows[0]?.v ?? 0)

/** Whether the server is PG16+ (GRANT ... WITH INHERIT / SET is available) */
export const IsPg16 = async (client: Pick<pg.Client, "query">): Promise<boolean> => await serverVersionNum(client) >= 160000

/** Whether the server is PG17+ (has the MAINTAIN privilege, which changes the privileges given to writer roles) */
export const IsPg17 = async (client: Pick<pg.Client, "query">): Promise<boolean> => await serverVersionNum(client) >= 170000

/** Attributes of an existing role and its direct memberships (the roles it is a member of) */
const existingRole = async (client: Pick<pg.Client, "query">, name: string) => (await client.query<{
    login: boolean, super: boolean, createrole: boolean, createdb: boolean, replication: boolean, bypassrls: boolean, memberships: string[]
}>(`SELECT r.rolcanlogin AS login, r.rolsuper AS super, r.rolcreaterole AS createrole, r.rolcreatedb AS createdb,
           r.rolreplication AS replication, r.rolbypassrls AS bypassrls,
           ARRAY(SELECT pg_catalog.pg_get_userbyid(m.roleid)::text FROM pg_catalog.pg_auth_members m
                  WHERE m.member OPERATOR(pg_catalog.=) r.oid ORDER BY 1) AS memberships
      FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) $1::name`, [name])).rows[0]

/** pg_default_acl's defaclobjtype -> the object kind name in ALTER DEFAULT PRIVILEGES */
const DEFAULT_ACL_OBJECTS: Record<string, string> = { r: "TABLES", S: "SEQUENCES", f: "FUNCTIONS", T: "TYPES" }

/**
 * SECURITY (privileges, REVOKE): removes the data schema privileges left by a previous setup run (one that failed after committing
 * the database initialization). In the bundled database only the setup creates and GRANTs on the data schema, so every GRANT and default
 * privilege to anyone but the owner (the admin user) comes from a previous run. They are removed here, and the following CreateRolesSql
 * grants them again per this run's table (a role changed to read keeps no old CREATE or default privileges).
 * Roles not in this run's table (only in a previous run) also lose cache schema privileges and members other than their login role
 * (the app user, tile-server's user). The roles themselves are not dropped (no DROP without checking what else they own; the login role's
 * password stays a random value nobody knows, and it no longer has privileges on the data).
 * Does nothing if the data schema does not exist yet (first run).
 * When changing: only call this for the bundled database; on an existing database the privileges may be the DBA's.
 */
const resetStrictDataAcl = async (client: Pick<pg.Client, "query">, specs: CreateRoleSpec[], adminUser: string): Promise<void> => {
    const schemaAcl = (await client.query<{ is_public: boolean, grantee: string }>(
        `SELECT a.grantee OPERATOR(pg_catalog.=) 0::pg_catalog.oid AS is_public, pg_catalog.pg_get_userbyid(a.grantee)::text AS grantee
           FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(n.nspacl) a
          WHERE n.nspname OPERATOR(pg_catalog.=) $1::name AND a.grantee OPERATOR(pg_catalog.<>) n.nspowner`,
        [STRICT_DATA_SCHEMA])).rows
    const defaultAcl = (await client.query<{ for_role: string, type: string, is_public: boolean, grantee: string }>(
        `SELECT pg_catalog.pg_get_userbyid(d.defaclrole)::text AS for_role, d.defaclobjtype::text AS type,
                a.grantee OPERATOR(pg_catalog.=) 0::pg_catalog.oid AS is_public, pg_catalog.pg_get_userbyid(a.grantee)::text AS grantee
           FROM pg_catalog.pg_default_acl d
           JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) d.defaclnamespace,
                pg_catalog.aclexplode(d.defaclacl) a
          WHERE n.nspname OPERATOR(pg_catalog.=) $1::name`,
        [STRICT_DATA_SCHEMA])).rows
    if (!schemaAcl.length && !defaultAcl.length) { return }
    const schema = escapeIdentifier(STRICT_DATA_SCHEMA)
    const target = (r: { is_public: boolean, grantee: string }) => r.is_public ? "PUBLIC" : escapeIdentifier(r.grantee)
    for (const d of defaultAcl) {
        const objects = DEFAULT_ACL_OBJECTS[d.type]
        if (!objects) { continue }
        await client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${escapeIdentifier(d.for_role)} IN SCHEMA ${schema} REVOKE ALL ON ${objects} FROM ${target(d)}`)
    }
    for (const a of schemaAcl) {
        await client.query(`REVOKE ALL ON SCHEMA ${schema} FROM ${target(a)}`)
    }
    const keep = new Set([adminUser, ...specs.map(s => s.pg_role)])
    const removed = _.uniq([
        ...schemaAcl.filter(a => !a.is_public).map(a => a.grantee),
        ...defaultAcl.flatMap(d => d.is_public ? [d.for_role] : [d.for_role, d.grantee]),
    ]).filter(r => !keep.has(r)).sort()
    const cacheExists = (await client.query(
        `SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1::name`, [TileCacheSchema()])).rowCount
    for (const role of removed) {
        if (cacheExists) { await client.query(`REVOKE ALL ON SCHEMA ${escapeIdentifier(TileCacheSchema())} FROM ${escapeIdentifier(role)}`) }
        const members = (await client.query<{ member: string }>(
            `SELECT pg_catalog.pg_get_userbyid(m.member)::text AS member FROM pg_catalog.pg_auth_members m
              WHERE m.roleid OPERATOR(pg_catalog.=) (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) $1::name)
              ORDER BY 1`, [role])).rows.map(r => r.member)
        for (const member of members.filter(m => m !== LoginRoleNameOf(role))) {
            await client.query(`REVOKE ${escapeIdentifier(role)} FROM ${escapeIdentifier(member)}`)
        }
    }
    console.log("[SETUP][InitialDB]", "reset the data schema privileges left by the previous setup", _.jsonStringify({ removed }))
}

/**
 * SECURITY (role creation, GRANT): prepares strict mode roles in the bundled database. Runs inside InitialDB's transaction on the admin
 * (superuser) connection. The SQL is CreateRolesSql in shared/setup/create_roles.ts (the same as shown on the confirmation screen).
 * A role that already exists with the same name (retry, sharing) is reused instead of created, but only if it has the shape it would be
 * created with (safe attributes; a pg_role is NOLOGIN and a member of nothing; a login role has LOGIN and is a member of only its pg_role).
 * Otherwise DB_CREATE_ROLE_CONFLICT. Login role passwords are replaced with this run's.
 * Passwords are passed as SCRAM verifiers (no plaintext in logs). db_schema_owner_mismatch if the data schema exists with an owner
 * other than the admin user.
 * When changing: keep the shape check on reused roles; without it a pre-made privileged role could be adopted.
 */
export const PrepareStrictRoles = async (
    client: pg.Client, specs: CreateRoleSpec[], { user, adminUser, roles }: { user: string, adminUser: string, roles: AnyObject },
): Promise<true | string> => {
    const verifiers = new Map<string, string>()
    for (const s of specs) {
        const verifier = ScramVerifier(String(roles?.[s.pg_role]?.password ?? ""))
        if (!verifier) { return "invalid_parameter" }
        verifiers.set(LoginRoleNameOf(s.pg_role), verifier)
    }
    try {
        const pg16 = await IsPg16(client)
        const pg17 = await IsPg17(client)
        await resetStrictDataAcl(client, specs, adminUser)
        const statements = CreateRolesSql(specs, { user, adminUser, pg16, pg17 }, login => escapeLiteral(verifiers.get(login)!))
        for (const st of statements) {
            if (st.kind === "grant") {
                await client.query(st.sql)
                continue
            }
            const found = await existingRole(client, st.role)
            if (!found) {
                await client.query(st.sql)
                continue
            }
            const unsafe = found.super || found.createrole || found.createdb || found.replication || found.bypassrls
            const sameShape = st.kind === "pg_role"
                ? !found.login && found.memberships.length === 0
                : found.login && _.isEqual(found.memberships, [st.pgRole])
            if (unsafe || !sameShape) {
                console.error("SETUP", "PrepareStrictRoles: an existing role has another shape", _.jsonStringify({ role: st.role, kind: st.kind }))
                return "DB_CREATE_ROLE_CONFLICT"
            }
            if (st.kind === "login") {
                // Verifiers contain only letters, digits and +/=$:, so escapeLiteral is enough
                await client.query(`ALTER ROLE ${escapeIdentifier(st.role)} PASSWORD ${escapeLiteral(verifiers.get(st.role)!)}`)
            }
        }
        const owner = (await client.query<{ owner: string }>(
            `SELECT pg_catalog.pg_get_userbyid(n.nspowner)::text AS owner FROM pg_catalog.pg_namespace n WHERE n.nspname OPERATOR(pg_catalog.=) $1::name`,
            [STRICT_DATA_SCHEMA])).rows[0]?.owner
        if (owner !== adminUser) { return "db_schema_owner_mismatch" }
        console.log("[SETUP][InitialDB]", "prepared the strict mode roles", _.jsonStringify(specs))
        return true
    } catch (e) {
        console.error("SETUP", "PrepareStrictRoles error", (e as Error)?.message)
        return "DB_CREATE_ROLE_ERROR"
    }
}

/**
 * SECURITY (schema creation, GRANT, REVOKE): in separated simple mode, creates the data schema (owned by the admin user) and grants
 * USAGE and CREATE to the app user. Runs inside InitialDB's transaction on the admin connection. The SQL is in
 * shared/setup/simple_data_schema.ts (the same as shown on the screen for existing databases).
 * db_data_schema_owner_mismatch if an existing schema is owned by someone other than the admin user (CheckDBConfig checks it too).
 * In the bundled database, privileges from a previous run (one that failed after committing the initialization, maybe with strict mode)
 * are removed first (resetStrictDataAcl with no pg_roles = every privilege and default privilege except the owner's).
 * Not removed on an existing database (they may be the DBA's).
 */
export const PrepareSimpleDataSchema = async (
    client: pg.Client, { user, adminUser, builtin }: { user: string, adminUser: string, builtin: boolean },
): Promise<true | string> => {
    try {
        const owner = await dataSchemaOwnerOf(client)
        if (owner && owner !== adminUser) { return "db_data_schema_owner_mismatch" }
        if (builtin) { await resetStrictDataAcl(client, [], adminUser) }
        for (const sql of SimpleDataSchemaSql({ user, adminUser })) { await client.query(sql) }
        console.log("[SETUP][InitialDB]", "prepared the data schema for the app user", _.jsonStringify({ schema: STRICT_DATA_SCHEMA, user }))
        return true
    } catch (e) {
        console.error("SETUP", "PrepareSimpleDataSchema error", (e as Error)?.message)
        return "DB_DATA_SCHEMA_ERROR"
    }
}

/**
 * SECURITY (GRANT): grants USAGE and CREATE on tile-server's cache schema to the pg_roles created in the bundled database
 * (InitialSetup calls it after the initialization step). The schema name is the one received from tile-server's GET /connection
 * (InitialTileServer stores it with UseTileServerSchemas). If tile-server connects to the same database as another user, that user
 * also becomes a member of the pg_roles (it uses SET ROLE to DROP cache tables). Does nothing if tile-server uses another database
 * (the created roles do not exist there). Runs on the admin connection in one transaction.
 */
export const GrantStrictTileCache = async (config: AnyObject | undefined, tileDb: AnyObject | undefined): Promise<true | string> => {
    const specs = CreateRolesOf(config)
    if (typeof specs === "string") { return specs }
    if (!specs || !config) { return true }
    const sameDb = !tileDb || (_.trim(String(tileDb.host ?? "")) === _.trim(String(config.host ?? ""))
        && (_.toNumber(tileDb.port) ?? 5432) === (_.toNumber(config.port) ?? 5432) && tileDb.database === config.database)
    if (!sameDb) { return true }
    const client = GuardClientErrors(new pg.Client({
        host: config.host,
        user: config.su_user,
        password: _.valueOr(config.su_password, undefined),
        port: _.toNumber(config.port) ?? 5432,
        database: config.database,
        ssl: BuildSsl(config.ssl),
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    }), "setup")
    try {
        await client.connect()
        const pg16 = await IsPg16(client)
        const statements = CacheGrantSql(specs, { cacheSchema: TileCacheSchema(), tileUser: _.valueOr(tileDb?.user, undefined), apiUser: config.user, pg16 })
        await client.query("BEGIN")
        for (const sql of statements) { await client.query(sql) }
        await client.query("COMMIT")
        console.log("[SETUP]", "granted the tile cache schema to the strict mode roles", TileCacheSchema())
        return true
    } catch (e) {
        try { await client.query("ROLLBACK") } catch { /* noop */ }
        console.error("SETUP", "GrantStrictTileCache error", (e as Error)?.message)
        return "DB_CREATE_ROLE_ERROR"
    } finally {
        try { await client.end() } catch { /* noop */ }
    }
}

/**
 * SECURITY (secrets, irreversible): changes the password of the connected role (the admin user). The plaintext never reaches the server
 * (a SCRAM verifier, so it is not in the server's log). Characters a verifier cannot be made from (anything but printable ASCII) throw
 * (CheckDBConfig's IsValidAdminPassword rejects them earlier). No role name is written (CURRENT_USER: only the connected admin user changes).
 */
export const ChangeAdminPassword = async (client: Pick<pg.Client, "query">, password: string): Promise<void> => {
    const verifier = ScramVerifier(password)
    if (!verifier || !IsValidAdminPassword(password)) { throw new Error("invalid admin password") }
    // Verifiers contain only letters, digits and +/=$:, so escapeLiteral is enough
    await client.query(`ALTER ROLE CURRENT_USER PASSWORD ${escapeLiteral(verifier)}`)
}

/**
 * SECURITY (irreversible): changes the bundled database's admin password (the last step of InitialSetup). Does nothing without su_new_password.
 * It cannot be undone, so call it only after every other step (config writes, migrate, tile-server, verification) has passed.
 * Changed earlier, a later failure that removes the config files would leave neither the initial nor the new password usable.
 * ALTER ROLE is one statement; on failure nothing changes (still the initial password; InitialSetup removes the config files).
 */
export const FinalizeDB: SetupFunc = async (callback, config) => {
    const newPassword = _.valueOr(config?.su_new_password, undefined)
    if (!newPassword) { return true }
    // The placeholder never arrives here (post_index replaces it). Whether it is the bundled database is checked again in case env changed after CheckDBConfig
    if (newPassword === GENERATE_PASSWORD || !IsBuiltinDb(config)) { return "system_error" }

    const client = GuardClientErrors(new pg.Client({
        host: config!.host,
        user: config!.su_user,
        password: _.valueOr(config!.su_password, undefined),
        port: _.toNumber(config!.port) ?? 5432,
        database: config!.database,
        ssl: BuildSsl(config!.ssl),
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    }), "setup")
    try {
        await client.connect()
        await ChangeAdminPassword(client, newPassword)
        console.log("[SETUP][FinalizeDB]", "changed the builtin admin password", config!.su_user)
        return true
    } catch (e) {
        console.error("SETUP", "FinalizeDB error", e)
        return "DB_ADMIN_PASSWORD_ERROR"
    } finally {
        try { await client.end() } catch { /* noop */ }
    }
}

export const UpdateDB: SetupFunc = async (callback) => {
    // TODO: check whether the kazamap schema exists
    // TODO: run migrate with the role specified
    return true
}

/**
 * Check step: in strict mode, connects once per login connection in roles (SELECT 1). Omitted host, port, database and ssl are the main ones
 * (same as newLoginPool in shared/helpers/db.ts). db_role_connect_error if one cannot connect (the role goes to the log, never the password).
 * The login role conditions are checked elsewhere (WarnRoleLogins at startup).
 */
export const CheckDB: SetupFunc = async (callback, config) => {
    const sqlMode = ReadSqlModeInput(config)
    if (typeof sqlMode === "string") { return sqlMode }
    if (!sqlMode.roles) { return true }
    for (const [pgRole, rc] of Object.entries(sqlMode.roles)) {
        const option = LoginConnectionOf(config!, pgRole, rc)
        try {
            await TestDBConnection(option)
        } catch (e) {
            console.error("SETUP", "Check DB: cannot connect with the login role of a pg_role", _.jsonStringify({ pg_role: pgRole, user: option.user }), (e as Error)?.message)
            return "db_role_connect_error"
        }
    }
    return true
}

/**
 * The target of one login connection in roles. Omitted host, port, database and ssl are the main ones (the db settings); an omitted user
 * is the pg_role's name (same as newLoginPool in shared/helpers/db.ts). Used by the check step (CheckDB) and inspect_db.
 */
export const LoginConnectionOf = (config: AnyObject, pgRole: string, rc: Record<string, unknown>): pg.ClientConfig & { user: string } => ({
    host: (rc.host as string | undefined) ?? config.host,
    port: (rc.port as number | undefined) ?? _.toNumber(config.port) ?? 5432,
    database: (rc.database as string | undefined) ?? config.database,
    ssl: rc.ssl !== undefined ? BuildSsl(rc.ssl) : BuildSsl(config.ssl),
    user: (rc.user as string | undefined) ?? pgRole,
    password: rc.password as string | undefined,
})