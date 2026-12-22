import { AnyObject } from "kazamap-shared/types";
import { CheckConfigFunc, SetupFunc } from "./type";
import _ from "ansuko";
import { ReadSSE } from "kazamap-shared/helpers/sse";
import { ParseRedisUrl } from "kazamap-shared/setup/connection";
import { EffectiveOwnerRole, ExplicitOwnerRole, IsPublicSchema, IsReservedSchemaName, IsSeparatedUser } from "kazamap-shared/helpers/owner_role";
import { TileCacheSchemaName, TileSystemSchemaTooLong } from "kazamap-shared/helpers/schema_acl";
import { EnvTileSystemSchema, UseTileServerSchemas } from "@src/manager/tile_schemas";
import { CreateRolesOf, IsBuiltinDb, TestDBConfigConnections } from "./db";
import { LoginRoleNameOf } from "kazamap-shared/setup/create_roles";
import { Get as ConfigGet } from "kazamap-shared/helpers/config";
import type { TileServerSecretEncryptionResult } from "kazamap-shared/types/system";
import { ReadSqlModeInput, SqlModeOf } from "kazamap-shared/setup/sql_mode";

/**
 * The API's side of tile-server's first setup, plus later changes to tile-server's db (connection switch, strict switch, secret encryption).
 * Without TILE_SERVER_INTERNAL_URL (tile-server is not in the stack, standalone operation, ...) it does nothing and succeeds.
 * The API holds no YAML for tile-server, so the Update functions are no-ops.
 *
 * The db and redis connection come from config.db and config.redis (configs.tile_server built by index.ts) as they are.
 * By default index.ts passes the API's own db as a fallback; if the customization screen sets a db just for tile-server,
 * that one wins. Running is the same either way (no branch); only the check (CheckTileServerConfig) tests the connection
 * when it is another database. Only system_schema falls back to TILE_SERVER_SYSTEM_SCHEMA (default "kazamap_tile") when not set.
 */

const tileServerInternalUrl = (): string | undefined => _.trim(process.env.TILE_SERVER_INTERNAL_URL) || undefined

/**
 * tile-server's SSE progress codes (SetupProgress.code in tile-server/src/manager/setup.ts) -> the web UI's progress codes.
 * The web UI (progress.tsx) treats values outside PROGRESS_CODES as errors, so unknown codes are not relayed.
 */
const PROGRESS_CODE_MAP: AnyObject<string> = {
    CONNECTING: "TILE_SERVER_CONNECTING",
    MIGRATING: "TILE_SERVER_MIGRATING",
    GRANTING: "TILE_SERVER_GRANTING",
    SAVING_CONFIG: "TILE_SERVER_SAVING_CONFIG",
}

/** Turns a progress event into a status string for the web UI. With counts it is CODE:done/total (progress.tsx splits it for display) */
const toProgressStatus = (progress: AnyObject | null): string | undefined => {
    const code = PROGRESS_CODE_MAP[progress?.code as string]
    if (!code) { return undefined }
    const done = _.toNumber(progress?.done)
    const total = _.toNumber(progress?.total)
    return _.isNil(done) || _.isNil(total) ? code : `${code}:${done}/${total}`
}

/** The bundled redis-tile (TILE_SERVER_REDIS_URL), in the shape sent to tile-server's /setup (db) */
const builtinTileRedis = () => {
    const parsed = ParseRedisUrl(process.env.TILE_SERVER_REDIS_URL || "redis://redis-tile:6379")
    return parsed && { host: parsed.host, port: parsed.port, user: parsed.user, password: parsed.password, db: parsed.database, tls: parsed.tls }
}

/**
 * The tile_server db when it reuses the API's db. The API-only system_schema and system_prefix are dropped.
 * SECURITY (privileges): when the admin user and the app user are separated, the owner role is "the API's owner role + _tile".
 * Roles are shared by the whole cluster, so tile-server's default (kazamap_tile, same as the schema) would collide with kazamap
 * in another database of the same cluster.
 */
export const TileDbFromApiDb = (db: AnyObject | undefined): AnyObject | undefined => {
    if (!db) { return undefined }
    const apiRole = EffectiveOwnerRole(db, "public")
    // SECURITY (secrets): su_new_password (changing the bundled database's admin user password) is applied by the API at the end. Never passed to tile-server
    const tileDb = _.omit(_.cloneDeep(db), ["system_schema", "system_prefix", "system_role", "su_new_password"])
    return apiRole && IsSeparatedUser(db) ? { ...tileDb, system_role: `${apiRole}_tile` } : tileDb
}

/** Whether both point at the same database (host, port, database; different users still mean the same database) */
export const SameDbTarget = (a: AnyObject, b: AnyObject): boolean =>
    _.trim(a.host) === _.trim(b.host) && (_.toNumber(a.port) ?? 5432) === (_.toNumber(b.port) ?? 5432) && _.trim(a.database) === _.trim(b.database)

/**
 * The db passed to tile-server in the setup (BuildSetupConfigs). Without one, the API's db is reused (TileDbFromApiDb, including sql_mode and roles).
 * With one (another database), a missing sql_mode is inherited from the API (strict mode applies to both the API and tile-server).
 * Missing roles are inherited from the API only for the same database (another database does not have the API's login roles;
 * strict without roles fails the check step with db_strict_roles_required). A written sql_mode that differs from the API's is kept
 * as is (the check step returns TILE_SQL_MODE_MISMATCH; it is not silently aligned).
 */
export const TileDbForSetup = (explicit: AnyObject | undefined, apiDb: AnyObject | undefined): AnyObject | undefined => {
    if (!explicit) { return TileDbFromApiDb(apiDb) }
    if (!apiDb) { return explicit }
    const inherited: AnyObject = {}
    if (_.isNil(explicit.sql_mode) && !_.isNil(apiDb.sql_mode)) { inherited.sql_mode = apiDb.sql_mode }
    if (_.isNil(explicit.roles) && !_.isNil(apiDb.roles) && SqlModeOf({ ...explicit, ...inherited }) === "strict" && SameDbTarget(explicit, apiDb)) {
        inherited.roles = _.cloneDeep(apiDb.roles)
    }
    return { ...explicit, ...inherited }
}

/**
 * Takes the schema names from tile-server's GET /connection response (UseTileServerSchemas). If they overlap the API's system_schema
 * in the same database, logs [CONFIG]: when tile-server was configured by the env bootstrap (POST /setup returns 409), and at startup,
 * only the names are received and the setup check (DB_SYSTEM_SCHEMA_CONFLICT in CheckTileServerConfig) is not run. Does not stop anything.
 */
export const ReceiveTileServerSchemas = (tile: AnyObject): void => {
    if (!_.isString(tile.system_schema) || !tile.system_schema) { return }
    UseTileServerSchemas(tile.system_schema, _.isString(tile.cache_schema) ? tile.cache_schema : null)
    const apiDb = _.swallow(() => ConfigGet<AnyObject>("db")) as AnyObject | null | undefined
    const apiSchema = _.trim(apiDb?.system_schema)
    const target = tile.target as AnyObject | undefined
    if (!apiDb || !apiSchema || !target?.host || !SameDbTarget(apiDb, target)) { return }
    const tileSchemas = [tile.system_schema, _.isString(tile.cache_schema) && tile.cache_schema ? tile.cache_schema : TileCacheSchemaName(tile.system_schema)]
    if (tileSchemas.includes(apiSchema)) {
        console.error("[CONFIG]", `the tile-server uses the api's system_schema "${apiSchema}" in the same database (tile-server: ${tileSchemas.map(n => `"${n}"`).join(", ")}). `
            + "Their tables collide and pg_role gets CREATE on the api's schema. Move the tile-server to its own schema (TILE_SERVER_SYSTEM_SCHEMA).")
    }
}

/**
 * When the API's db is reused, only the shape is checked (the db check covers the connection; the app user the API creates
 * does not exist yet here). For another database (tile_server.db) the connection is tested, so it fails here rather than at the
 * initialization step. tile-server does not create the app user, so a missing one is TILE_SERVER_DB_USER_MISSING (create it first).
 */
export const CheckTileServerConfig: CheckConfigFunc = async (config, configs) => {
    if (!tileServerInternalUrl()) { return true }
    const db = config?.db as AnyObject | undefined
    if (!db?.host || !db?.user || !db?.database) { return "invalid_parameter" }
    // tile-server also takes an owner role only when users are separated (same as CheckDBConfig; tile-server's setup rejects it too,
    // but this shows it at the check step)
    if (!IsSeparatedUser(db) && ExplicitOwnerRole(db)) { return "db_owner_role_needs_separate_user" }
    // SECURITY (privileges): public is not allowed as tile-server's system_schema either (same as the API's CheckDBConfig; tile-server's setup rejects it too)
    const systemSchema = _.trim(db.system_schema) || EnvTileSystemSchema()
    if (IsPublicSchema(systemSchema)) { return "db_system_schema_public" }
    if (IsReservedSchemaName(systemSchema)) { return "db_system_schema_reserved" }
    // The cache tables' own schema (+ _cache) must fit the identifier length (tile-server's setup rejects it too)
    if (TileSystemSchemaTooLong(systemSchema)) { return "invalid_parameter" }
    // SECURITY (privileges): in the same database, the API's system_schema must not share a name with tile-server's system_schema or
    // cache schema. Otherwise the CREATE tile-server grants pg_roles on its cache schema lands on the API's system_schema, and tables collide
    const apiDb = configs?.db as AnyObject | undefined
    if (apiDb && SameDbTarget(apiDb, db) && [systemSchema, TileCacheSchemaName(systemSchema)].includes(_.trim(apiDb.system_schema))) {
        return "DB_SYSTEM_SCHEMA_CONFLICT"
    }
    // SECURITY (privileges): roles created in the bundled database must not use names from an explicit tile-server db
    // (for the default reuse, CreateRolesOf's reserved names cover it)
    if (apiDb && TileNamesConflictWithCreateRoles(apiDb, db)) { return "db_create_roles_name_conflict" }
    // SQL mode: sql_mode and roles are written to tile-server's db.yaml too. Checks shape errors and mismatches with the API (strict applies to both)
    const sqlMode = ReadSqlModeInput(db)
    if (typeof sqlMode === "string") { return sqlMode }
    if (apiDb && SqlModeOf(db) !== SqlModeOf(apiDb)) { return "TILE_SQL_MODE_MISMATCH" }
    if (_.isEqual(db, TileDbFromApiDb(apiDb))) { return true }

    const tested = await TestDBConfigConnections(db)
    if (tested.status !== true) { return tested.status }
    return tested.userWillBeCreated ? "TILE_SERVER_DB_USER_MISSING" : true
}

/**
 * SECURITY (privileges, role creation): whether roles created in the bundled database (the API db's create_roles, login roles included)
 * overlap names in tile-server's db. Roles belong to the whole cluster, so in the same cluster (host, port) they are compared with
 * tile-server's connection user, admin user and owner role, and in the same database also with tile-server's schema and cache schema.
 * An overlap would reuse an existing tile-server role as a pg_role, letting login roles reach tile-server's tables.
 * false when no roles are created or on shape errors (the db check step stops those).
 * Names are compared case-sensitively, like PG: every role and schema is created with quoted identifiers (ident()), so "Maps" and
 * "maps" are different roles (pg_role itself is lowercase only, IsCreatableRoleName).
 * When changing: keep comparing against every tile-server role and schema name.
 */
export const TileNamesConflictWithCreateRoles = (apiDb: AnyObject, tileDb: AnyObject): boolean => {
    const specs = CreateRolesOf(apiDb)
    if (!Array.isArray(specs) || !specs.length) { return false }
    const sameCluster = _.trim(apiDb.host) === _.trim(tileDb.host) && (_.toNumber(apiDb.port) ?? 5432) === (_.toNumber(tileDb.port) ?? 5432)
    if (!sameCluster) { return false }
    const systemSchema = _.trim(tileDb.system_schema) || EnvTileSystemSchema()
    const taken = [tileDb.user, tileDb.su_user, EffectiveOwnerRole(tileDb, systemSchema)]
    if (SameDbTarget(apiDb, tileDb)) { taken.push(systemSchema, TileCacheSchemaName(systemSchema)) }
    const names = taken.filter((v): v is string => _.isString(v) && !!v.trim()).map(v => v.trim())
    return specs.flatMap(s => [s.pg_role, LoginRoleNameOf(s.pg_role)]).some(n => names.includes(n))
}

export const UpdateTileServerConfig: SetupFunc = async () => {
    // The API holds no config file for tile-server (tile-server writes its own db.yaml)
    return true
}

/**
 * Runs tile-server's first setup (POST /setup, progress over SSE). A 409 (already set up) counts as success after checking
 * its SQL mode, and replaces its db when the previous run's values no longer work (ReplacesTileServerDbOn409).
 */
export const InitialTileServer: SetupFunc = async (callback, config, options) => {
    const internalUrl = tileServerInternalUrl()
    if (!internalUrl) { return true }

    const db = config?.db as AnyObject | undefined
    if (!db?.host || !db?.user || !db?.database) { return "invalid_parameter" }

    // The shape was checked at the check step (CheckTileServerConfig)
    const read = ReadSqlModeInput(db)
    if (typeof read === "string") { return read }
    // max_connection in roles is the API's pool size, so it is not passed to tile-server
    const sqlMode = read.roles ? { ...read, roles: _.mapValues(read.roles, rc => _.omit(rc, ["max_connection"])) } : read

    const redisConfig = config?.redis as AnyObject | undefined
    const redis = redisConfig?.host
        ? {
            host: redisConfig.host,
            port: _.toNumber(redisConfig.port) ?? 6379,
            user: _.valueOr(redisConfig.user, undefined),
            password: _.valueOr(redisConfig.password, undefined),
            db: _.toNumber(redisConfig.db) ?? undefined,
            tls: redisConfig.tls || undefined,
        }
        : builtinTileRedis()

    const body = {
        db: {
            host: db.host,
            port: _.toNumber(db.port) ?? 5432,
            user: db.user,
            password: _.valueOr(db.password, undefined),
            database: db.database,
            su_user: _.valueOr(db.su_user, undefined),
            su_password: _.valueOr(db.su_password, undefined),
            ssl: db.ssl,
            system_schema: _.trim(db.system_schema as string) || EnvTileSystemSchema(),
            // The owner role when the admin user and the app user are separated (without one, tile-server uses the schema's name)
            system_role: _.trim(db.system_role as string) || undefined,
            // If the API encrypts config secrets, tile-server also writes them encrypted with its own key
            ...(options?.encryptSecrets ? { encrypt_secrets: true } : {}),
            // Strict mode: tile-server writes sql_mode and roles to its own db.yaml too (in strict mode tile-server always encrypts them).
            // max_connection in roles is not written (when omitted, tile-server uses its main pool size; UseBasePoolMaxForRoles)
            ...sqlMode,
        },
        redis,
    }

    let res: Response
    try {
        res = await fetch(`${internalUrl.replace(/\/+$/, "")}/setup`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                // Receive progress over SSE (otherwise tile-server waits until done and returns JSON)
                Accept: "text/event-stream",
                ...(process.env.TILE_SERVER_API_KEY ? { Authorization: `Bearer ${process.env.TILE_SERVER_API_KEY}` } : {}),
            },
            body: _.jsonStringify(body),
        })
    } catch (e) {
        console.error("SETUP", "tile-server setup request failed", e)
        return "tile_server_connect_error"
    }

    // 409 already_initialized means tile-server is already set up, so the API's first setup treats it as success (idempotent reruns).
    if (res.status === 409) {
        // tile-server's schema names are those in its db.yaml (not necessarily the ones sent), so they are taken from GET /connection.
        // On 409 tile-server's db.yaml stays as it was (this run's sql_mode and roles do not reach it). If its SQL mode differs from the input,
        // this fails (tile-server's db.yaml must be fixed by hand). If it cannot be reached to check, only strict mode fails (simple passes)
        let tile: AnyObject | null = null
        try {
            tile = await FetchTileServerConnection()
        } catch (e) {
            console.warn("SETUP", "tile-server is already set up; cannot read its connection", (e as Error)?.message)
        }
        if (tile) { ReceiveTileServerSchemas(tile) }
        const verified = verifyTileSqlMode(tile, SqlModeOf(db), "already set up")
        if (verified !== true) { return verified }
        // tile-server's db.yaml is from the previous run (a retry after a setup that failed after tile-server's initialization). If the previous
        // values no longer work, this run's db (connection, sql_mode, roles) is passed with PUT /setup. tile-server connects and checks before
        // replacing, and writes nothing if that fails
        if (ReplacesTileServerDbOn409(tile?.target as AnyObject | undefined, body.db)) {
            const updated = await UpdateTileServerDb(body.db, { passwordPending: PasswordPendingOf(body.db) })
            if (!updated.ok) { return updated.reason }
            console.log("[SETUP]", "tile-server was already set up; replaced its connection, sql_mode and roles with this setup's")
        }
        return true
    }
    // TILE_SERVER_API_KEY missing or wrong (tile-server's AuthGateway always rejects when its key is empty)
    if (res.status === 401) {
        console.error("SETUP", "tile-server setup unauthorized (check TILE_SERVER_API_KEY on api/tile)")
        return "tile_server_unauthorized"
    }

    // SSE (200): relay progress to callback; the done/error event decides the result
    if (res.ok && res.body && _.includes(res.headers.get("content-type") ?? "", "text/event-stream")) {
        let result: true | string = "tile_server_setup_error" // when the stream ends without done/error
        try {
            await ReadSSE(res.body, ({ event, data }) => {
                const parsed = _.parseJSON(data) as AnyObject | null
                switch (event) {
                    case "done":
                        result = true
                        // tile-server's schemas, excluded from scans and import target candidates (without waiting for GET /connection at startup)
                        UseTileServerSchemas(body.db.system_schema)
                        break
                    case "error":
                        console.error("SETUP", "tile-server setup failed", parsed)
                        result = (parsed?.reason as string) || "tile_server_setup_error"
                        break
                    default: {
                        const status = toProgressStatus(parsed)
                        if (status) { callback(status) }
                    }
                }
            })
        } catch (e) {
            console.error("SETUP", "tile-server setup stream error", e)
            return "tile_server_connect_error"
        }
        return result
    }
    if (res.ok) {
        UseTileServerSchemas(body.db.system_schema)
        return true
    }

    const errBody = await res.json().catch(() => undefined) as AnyObject | undefined
    console.error("SETUP", "tile-server setup failed", res.status, errBody)
    return (errBody?.reason as string) || "tile_server_setup_error"
}

// ------------------------------------------------------------------ Changing the database connection

/** Wait for tile-server's PUT /setup (on an outdated database tile-server runs migrate) */
const TILE_UPDATE_TIMEOUT_MS = 10 * 60_000
/** Whether tile-server's current target (GET /connection's target) is the same database as db (host, port, database; the condition for replacing on 409) */
const sameTileTarget = (target: AnyObject | undefined, db: AnyObject): boolean =>
    !!target?.host && String(target.host) === String(db.host)
    && (_.toNumber(target.port) ?? 5432) === (_.toNumber(db.port) ?? 5432)
    && String(target.database ?? "") === String(db.database ?? "")

/**
 * When POST /setup returns 409 (tile-server was set up by a previous run), whether to PUT /setup with this run's db.
 * Passwords are regenerated per run only for the bundled database (strict mode login roles, and resetting a separated app user;
 * userPasswordWillBeReset of TestDBConfigConnections). So only for the bundled database, the same target, and when the previous
 * values no longer work:
 * - strict: login roles are recreated every run (whatever the user)
 * - simple: tile-server's user is the same as this run's (it uses the reset password)
 * Not sent for an existing database: passwords are not changed, so the previous values still work, and a tile-server configured
 * by hand beforehand is not overwritten. If the SQL mode differs, TILE_SQL_MODE_MISMATCH, and tile-server's db.yaml is fixed by hand.
 */
export const ReplacesTileServerDbOn409 = (target: AnyObject | undefined, db: AnyObject): boolean => {
    if (!IsBuiltinDb(db) || !sameTileTarget(target, db)) { return false }
    return SqlModeOf(db) === "strict" || String(target?.user ?? "") === String(db.user ?? "")
}

/**
 * Whether, with the app user not separated, db's password is the admin user's new password (su_new_password, set by NormalizeDbConfig).
 * It is applied to the database at the last step of InitialSetup (FinalizeDB), so it does not work yet at the time of the 409 PUT /setup.
 * Then password_pending is set, and tile-server checks by connecting with the current admin password (su_password) and writes the new one.
 */
export const PasswordPendingOf = (db: AnyObject): boolean =>
    !IsSeparatedUser(db) && _.isString(db.su_password) && _.isString(db.password) && db.password !== db.su_password

/** Wait for GET /connection and POST /setup/revert */
const TILE_SHORT_TIMEOUT_MS = 10_000

const tileServerApiKey = (): string | undefined => _.trim(process.env.TILE_SERVER_API_KEY) || undefined

/**
 * Whether the API knows a tile-server (TILE_SERVER_INTERNAL_URL and TILE_SERVER_API_KEY are set). It knows only this one;
 * other tile-servers in a multi-server setup must be changed separately.
 */
export const TileServerAvailable = (): boolean => !!tileServerInternalUrl() && !!tileServerApiKey()

const tileFetch = (urlPath: string, init: { method: string, body?: unknown, timeoutMs: number }) =>
    fetch(`${tileServerInternalUrl()!.replace(/\/+$/, "")}${urlPath}`, {
        method: init.method,
        headers: {
            Authorization: `Bearer ${tileServerApiKey()}`,
            ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: _.jsonStringify(init.body) }),
        signal: AbortSignal.timeout(init.timeoutMs),
    })

/**
 * The payload of a tile-server response (ResponseJson). tile-server returns { result, rows: [payload] }, so the payload is rows[0],
 * not the top level.
 */
const tileRowOf = (body: AnyObject | undefined): AnyObject | undefined =>
    (Array.isArray(body?.rows) && _.isPlainObject(body!.rows[0]) ? body!.rows[0] as AnyObject : undefined)

/**
 * The payload of tile-server's GET /connection (sql_mode, connection user, target, system_schema, cache_schema;
 * tile-server/src/service/connection.ts). null if tile-server is unknown or the response is not OK. Network errors are thrown
 * (callers log them with their own prefix).
 */
export const FetchTileServerConnection = async (): Promise<AnyObject | null> => {
    if (!TileServerAvailable()) { return null }
    const res = await tileFetch("/connection", { method: "GET", timeoutMs: TILE_SHORT_TIMEOUT_MS })
    return res.ok ? tileRowOf((await res.json()) as AnyObject) ?? null : null
}

/** tile-server's current target (GET /connection's target; it never returns the password). null if unreachable */
export const GetTileServerTarget = async (): Promise<{ host: string, port: number, database: string, user: string } | null> => {
    try {
        const target = (await FetchTileServerConnection())?.target as AnyObject | undefined
        if (!target?.host || !target.database) { return null }
        return { host: String(target.host), port: _.toNumber(target.port) ?? 5432, database: String(target.database), user: String(target.user ?? "") }
    } catch (e) {
        console.warn("[DB_SWITCH]", "cannot read the tile-server's connection", (e as Error)?.message)
        return null
    }
}

/**
 * Replaces tile-server's db connection (PUT /setup; tile-server checks before replacing and rolls itself back on failure).
 * initialize: moving to another database. If the new database lacks tile-server's schema, tile-server creates it (as POST /setup, with db.su_user).
 * On success returns revision (used by RevertTileServerDb). On failure, tile-server's reason (tile_server_connect_error if unreachable).
 */
export const UpdateTileServerDb = async (
    db: AnyObject, options: { initialize?: boolean, passwordPending?: boolean, sameDb?: boolean } = {},
): Promise<{ ok: true, revision?: string } | { ok: false, reason: string }> => {
    let res: Response
    try {
        res = await tileFetch("/setup", {
            method: "PUT",
            body: {
                db, ...(options.initialize ? { initialize: true } : {}), ...(options.passwordPending ? { password_pending: true } : {}),
                // Same database; only sql_mode and roles (and user, password, system_role) change (tile-server's RunUpdateSetup)
                ...(options.sameDb ? { same_db: true } : {}),
            },
            timeoutMs: TILE_UPDATE_TIMEOUT_MS,
        })
    } catch (e) {
        console.error("[DB_SWITCH]", "tile-server update request failed", (e as Error)?.message)
        return { ok: false, reason: "tile_server_connect_error" }
    }
    if (res.status === 401) { return { ok: false, reason: "tile_server_unauthorized" } }
    const body = await res.json().catch(() => undefined) as AnyObject | undefined
    if (!res.ok) {
        console.error("[DB_SWITCH]", "tile-server update failed", res.status, _.pick(body ?? {}, ["reason", "detail"]))
        return { ok: false, reason: (body?.reason as string) || "tile_server_setup_error" }
    }
    const revision = tileRowOf(body)?.revision
    return { ok: true, revision: _.isString(revision) ? revision : undefined }
}

/** Reverts an UpdateTileServerDb replacement (POST /setup/revert). false if it cannot (it must be reverted by hand from the log) */
export const RevertTileServerDb = async (revision: string): Promise<boolean> => {
    try {
        const res = await tileFetch("/setup/revert", { method: "POST", body: { revision }, timeoutMs: TILE_SHORT_TIMEOUT_MS })
        if (res.ok) { return true }
        console.error("[DB_SWITCH]", "tile-server revert failed", res.status, await res.text().catch(() => ""))
    } catch (e) {
        console.error("[DB_SWITCH]", "tile-server revert request failed", (e as Error)?.message)
    }
    return false
}

/**
 * SECURITY (secrets): turns on config secret encryption in tile-server (POST /setup/encrypt_secrets). tile-server writes
 * encrypt_secrets: true to its db.yaml and rewrites db.yaml and redis.yaml with its own key. The API's key is never passed.
 * Does not throw on failure (reported in the result).
 */
export const EnableTileServerSecretEncryption = async (): Promise<TileServerSecretEncryptionResult> => {
    if (!TileServerAvailable()) { return { status: "unavailable" } }
    let res: Response
    try {
        res = await tileFetch("/setup/encrypt_secrets", { method: "POST", body: {}, timeoutMs: TILE_SHORT_TIMEOUT_MS })
    } catch (e) {
        console.error("[CONFIG]", "tile-server encrypt_secrets request failed", (e as Error)?.message)
        return { status: "failed", reason: "tile_server_connect_error" }
    }
    if (res.status === 401) { return { status: "failed", reason: "tile_server_unauthorized" } }
    const body = await res.json().catch(() => undefined) as AnyObject | undefined
    const row = tileRowOf(body)
    if (!res.ok || !row || !["written", "already"].includes(row.status as string)) {
        console.error("[CONFIG]", "tile-server encrypt_secrets failed", res.status, _.pick(body ?? {}, ["reason"]))
        return { status: "failed", reason: (body?.reason as string) || "tile_server_setup_error" }
    }
    const files = Array.isArray(row.files) ? (row.files as AnyObject[]).map(f => _.pick(f, ["file", "status", "removed_backup"])) : []
    return { status: row.status as "written" | "already", files: files as Extract<TileServerSecretEncryptionResult, { files: unknown }>["files"] }
}

/**
 * Whether the sql_mode of tile-server's GET /connection equals what the setup passed (expected).
 * If tile is null (unreachable or unreadable), strict mode returns tile_server_connect_error (not passed unchecked), simple mode passes.
 */
const verifyTileSqlMode = (tile: AnyObject | null, expected: "simple" | "strict", when: string): true | string => {
    if (!tile) { return expected === "strict" ? "tile_server_connect_error" : true }
    const actual = tile.sql_mode === "strict" ? "strict" : "simple"
    if (actual === expected) { return true }
    console.error("SETUP", `tile-server (${when}) is in ${actual} mode, but the setup asks for ${expected} mode. Write the same sql_mode (and roles) in the tile-server's db.yaml.`)
    return "TILE_SQL_MODE_MISMATCH"
}

/** Check step: whether tile-server's SQL mode equals what was passed (GET /connection). Not checked when there is no tile-server */
export const CheckTileServer: SetupFunc = async (callback, config) => {
    if (!tileServerInternalUrl()) { return true }
    let tile: AnyObject | null = null
    try {
        tile = await FetchTileServerConnection()
    } catch (e) {
        console.warn("SETUP", "Check tile-server: cannot read its connection", (e as Error)?.message)
    }
    return verifyTileSqlMode(tile, SqlModeOf(config?.db as AnyObject | undefined), "after setup")
}
