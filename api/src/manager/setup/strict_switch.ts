import _ from "ansuko"
import pg, { escapeIdentifier, escapeLiteral } from "pg"
import { accessSync, constants as fsConstants } from "node:fs"
import path from "node:path"
import { AnyObject } from "kazamap-shared/types"
import type { DbTarget, InspectStrictResult, StrictSchemaAccess, StrictSwitchCheckResult, StrictSwitchDone, StrictSwitchInput, StrictSwitchObject } from "kazamap-shared/types/setup"
import { Peek as PeekConfig, Put as PutConfig, ConfigKeyStartupProblem } from "kazamap-shared/helpers/config"
import { ConfigSecretEncryptionOf } from "kazamap-shared/helpers/config_secret"
import { Client, GetSqlMode, GuardClientErrors, RollbackAndRelease, Rows } from "kazamap-shared/helpers/db"
import { CheckOwnerRole, EffectiveOwnerRole, ScramVerifier } from "kazamap-shared/helpers/owner_role"
import { GeneratePassword, ParseDbUrl } from "kazamap-shared/setup/connection"
import { ReadSqlModeInput } from "kazamap-shared/setup/sql_mode"
import { CacheGrantSql, CreateRoleSpec, CreateRoleStatements, LoginRoleNameOf, ReadCreateRolesInput, RolesOfCreateRoles } from "kazamap-shared/setup/create_roles"
import { DropTablesSql, OwnerMoveSql, SeparateSql, StrictDataGrantSql, StrictDataSchema } from "kazamap-shared/setup/strict_switch"
import { TileCacheSchema, TileSystemSchema } from "@src/manager/tile_schemas"
import { GetImportConfig } from "@src/manager/ingest/store"
import { EnableConfigSecrets } from "@src/manager/config_secrets"
import { SetUserPgRoles } from "@src/manager/users"
import { ResumeIngestWorker } from "@src/manager/ingest/queue"
import { ResumeDataExportWorker } from "@src/manager/data_export/queue"
import { BeginDbSwitch, EndDbSwitch } from "@src/gateway/db_switch"
import { CurrentDbVersionCheck } from "@src/gateway/db_version"
import { BuildSsl, ChangeAdminPassword, CheckDB, IsPg16, IsPg17 } from "./db"
import { InspectStrictRoles } from "./inspect_strict"
import { GetTileServerTarget, RevertTileServerDb, SameDbTarget, TileServerAvailable, UpdateTileServerDb } from "./tile_server"
import { ApplyDbConfig, DbSwitchOptions, QuiesceForSwitch, RerunDbStartupChecks } from "./db_switch"
import { RecordStrictSwitch } from "./audit"
import { ResaveLayersWithoutRole } from "@src/service/layers"
import { RecordScheduleRoles } from "@src/manager/ingest/schedule"
import { GuardTransaction } from "@src/manager/db_guard"
import { ScanTables, SystemScanScope } from "@src/manager/table_scan"

// Switching from simple mode to strict mode. SECURITY (privileges, role creation, ownership, secrets): security critical; needs human review.
// POST /setup/strict_check writes nothing; POST /setup/strict_switch switches (SwitchStrict, in the "POST /setup/strict_switch" section below).
//
// Database kinds. Whether it is the bundled database is decided by "the target (host, port, database) equals BUILTIN_DB_INTERNAL_URL"
// (IsBuiltinDb looks at su_user, but db.yaml does not hold su_user). The body can never declare "bundled" (roles of another database
// must never be touched):
// - builtin_unseparated: the app user is the bundled admin user (the simple mode default); db.yaml's connection is a superuser as is.
//   The switch separates them: app user kazamap_app, the API's owner role (same name as the schema; <schema>_owner if it collides with
//   the admin user), and tile-server's owner role (<API owner role>_tile, only when tile-server uses the same database). Same shape as
//   SeparatedDbValue and TileDbFromApiDb in the first setup
// - builtin_separated: bundled and already separated. The admin password must be entered (it is not stored)
// - existing: an existing database. No roles are created and no GRANTs run. The login connections (roles) of roles the DBA created are
//   checked, and missing GRANTs are returned as SQL (same as for strict mode in the first setup)
// In the bundled database, ownership of the data created in simple mode (objects outside kazamap's and tile-server's schemas owned by the
// app user, or the admin user when not separated) moves to one writer role, and the other roles get per-schema GRANTs. Excluded: objects
// owned by extensions (pg_depend deptype e), pg_catalog, information_schema, pg_toast and temp schemas. Owners of schemas, the database and
// extensions do not change. Cache tables created in simple mode are dropped (strict mode recreates them per role; only when tile-server
// uses the same database).
// Passwords never go to responses or logs (the SQL shown has masked passwords).
// When changing: keep the bundled check on the server's env only, keep existing databases free of CREATE ROLE / GRANT,
// and keep the extension and system schema exclusions in the ownership move.

/** The app user's name when separating (same as DEFAULT_APP_USER in the web UI's db_builtin.tsx) */
export const STRICT_SWITCH_APP_USER = "kazamap_app"

/** What the confirmation screen's SQL shows instead of passwords */
const MASKED_PASSWORD = "'<password>'"

const CONNECT_TIMEOUT_MS = 5000
const STATEMENT_TIMEOUT_MS = 10_000

/** Public links stop until a role for public access is chosen (always shown) */
const PUBLIC_LINK_WARNING = "STRICT_SWITCH_PUBLIC_LINK"

/** What the check gathered (used by the switch) */
export interface StrictSwitchPlan {
    current: AnyObject
    dbKind: NonNullable<StrictSwitchCheckResult["db_kind"]>
    /** Bundled database: roles to create */
    specs: CreateRoleSpec[]
    /** Existing database: login connections */
    roles: Record<string, AnyObject> | null
    roleNames: string[]
    self: { pg_roles: string[], default_pg_role: string }
    othersPgRole: string | null
    resaveRole: string
    /** Bundled database: the app user and owner roles after separating (created for builtin_unseparated) */
    appUser: string
    ownerRole: string | null
    tileOwnerRole: string | null
    adminUser: string | null
    suPassword: string | null
    /** Bundled database: material for building the SQL to run */
    systemObjects: StrictSwitchObject[]
    tileObjects: StrictSwitchObject[]
    cacheTables: StrictSwitchObject[]
    dataSchemas: StrictDataSchema[]
    access: (schema: string, pgRole: string) => StrictSchemaAccess
    tileSameDb: boolean
    tileCurrent: DbTarget | null
    pg16: boolean
    /** PG17+ (writer roles also get MAINTAIN) */
    pg17: boolean
    encryption: boolean
    /** Separated setups: schema privileges to revoke from the app user (simple mode's data schema) */
    appUserSchemaRevokes: string[]
}

type Fail = { result: StrictSwitchCheckResult, plan?: undefined }

export type StrictSwitchOptions = {
    /**
     * Base name of the app user when separating (default kazamap_app; golden tests change it to avoid a kazamap_app already in the cluster;
     * the screen cannot change it). If it already exists in the cluster, the first free one of <base>_2 .. _9 is used (freeAppUser).
     */
    appUser?: string
    /** Maximum wait for table locks in the switch's transaction (shortened in golden tests; default APPLY_LOCK_TIMEOUT) */
    lockTimeout?: string
}

/** Reads the body's shape. null (-> invalid_parameter) if wrong; unknown keys are rejected */
const readInput = (raw: unknown): StrictSwitchInput | null => {
    if (!_.isPlainObject(raw)) { return null }
    const input = raw as AnyObject
    const known = ["create_roles", "schema_access", "roles", "su_password", "self", "others_pg_role", "resave_role", "cancel_running"]
    if (Object.keys(input).some(k => !known.includes(k))) { return null }
    if (!_.isNil(input.cancel_running) && !_.isBoolean(input.cancel_running)) { return null }
    const strOrNil = (v: unknown) => _.isNil(v) || (_.isString(v) && !!v)
    if (!strOrNil(input.su_password) || !strOrNil(input.others_pg_role) || !strOrNil(input.resave_role)) { return null }
    if (!_.isNil(input.roles) && !_.isPlainObject(input.roles)) { return null }
    if (!_.isNil(input.schema_access)) {
        if (!_.isPlainObject(input.schema_access)) { return null }
        for (const v of Object.values(input.schema_access as AnyObject)) {
            if (!_.isPlainObject(v)) { return null }
            if (Object.values(v as AnyObject).some(a => !["read", "write", "none"].includes(a as string))) { return null }
        }
    }
    if (!_.isNil(input.self)) {
        const s = input.self as AnyObject
        if (!_.isPlainObject(s) || !Array.isArray(s.pg_roles) || s.pg_roles.some((r: unknown) => !_.isString(r) || !r) || !_.isString(s.default_pg_role)) { return null }
        if (Object.keys(s).some(k => k !== "pg_roles" && k !== "default_pg_role")) { return null }
    }
    return input as StrictSwitchInput
}

/** SECURITY (privileges): whether it is the bundled database and whether it is separated (from db.yaml's target and app user, against the server's env) */
const dbKindOf = (current: AnyObject): { kind: StrictSwitchPlan["dbKind"], adminUser: string | null } => {
    const builtin = ParseDbUrl(process.env.BUILTIN_DB_INTERNAL_URL ?? "")
    if (!builtin?.user || !SameDbTarget(current, { host: builtin.host, port: builtin.port ?? 5432, database: builtin.database })) {
        return { kind: "existing", adminUser: null }
    }
    return { kind: current.user === builtin.user ? "builtin_unseparated" : "builtin_separated", adminUser: builtin.user }
}

const clientOf = (current: AnyObject, user: string, password: string | undefined) => GuardClientErrors(new pg.Client({
    host: current.host,
    port: _.toNumber(current.port) ?? 5432,
    database: current.database,
    ssl: BuildSsl(current.ssl),
    user,
    password,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
}), "strict_switch")

/** SECURITY (search_path hijacking): connects, makes the session read only with search_path pg_catalog only, and runs fn. connectError if it cannot connect */
const withReadOnly = async <T>(client: pg.Client, connectError: string, fn: (client: pg.Client) => Promise<T>): Promise<T | { error: string }> => {
    try {
        await client.connect()
    } catch (e) {
        console.warn("[STRICT_SWITCH]", "connect error", connectError, (e as Error)?.message)
        return { error: connectError }
    }
    try {
        await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        await client.query("SET search_path = pg_catalog, pg_temp")
        return await fn(client)
    } finally {
        await client.end().catch(() => undefined)
    }
}

const isError = (v: unknown): v is { error: string } => _.isPlainObject(v) && _.isString((v as AnyObject).error) && Object.keys(v as AnyObject).length === 1

/**
 * SECURITY (privileges, REVOKE targets): schemas where role has schema privileges granted directly (read only; schemas it owns and
 * privileges reached through memberships are not included). Used to revoke the data schema's USAGE and CREATE given to the app user
 * in separated simple mode when switching to strict.
 */
export const SchemasGrantedTo = async (client: Pick<pg.Client, "query">, role: string): Promise<string[]> => (await client.query<{ name: string }>(
    `SELECT DISTINCT n.nspname::text AS name
       FROM pg_catalog.pg_namespace n, pg_catalog.aclexplode(n.nspacl) a
      WHERE a.grantee OPERATOR(pg_catalog.=) (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) $1::name)
        AND a.grantee OPERATOR(pg_catalog.<>) n.nspowner
      ORDER BY 1`, [role])).rows.map(r => r.name)

/**
 * SECURITY (ownership move targets): lists what owners own (read only). Schemas themselves, the database and extensions are not included.
 * Excluded: pg_catalog, information_schema, pg_toast, temp schemas, objects owned by extensions (deptype e), and table row types, array types
 * and range multiranges (they move with their base). Indexes and TOAST move with their table (not listed by relkind). Sequences attached to
 * table columns (deptype a, i) are listed with the column flag: their owner moves with the table, so OwnerMoveSql is not run for them,
 * but the GRANTs to the other writer roles need them.
 * When changing: never include objects owned by extensions or in system schemas.
 */
const listOwnedObjects = async (client: pg.Client, owners: string[]): Promise<StrictSwitchObject[]> => {
    const { rows: relations } = await client.query<{ schema: string, name: string, kind: string, column: boolean }>(
        `SELECT n.nspname::text AS schema, c.relname::text AS name, c.relkind::text AS kind,
                (c.relkind OPERATOR(pg_catalog.=) 'S' AND EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                    WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) c.oid
                      AND d.deptype OPERATOR(pg_catalog.=) ANY (ARRAY['a', 'i']::"char"[])
                      AND d.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_class'::pg_catalog.regclass)) AS column
           FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
          WHERE c.relkind OPERATOR(pg_catalog.=) ANY (ARRAY['r', 'p', 'v', 'm', 'S', 'f', 'c']::"char"[])
            AND pg_catalog.pg_get_userbyid(c.relowner) OPERATOR(pg_catalog.=) ANY ($1::name[])
            AND n.nspname OPERATOR(pg_catalog.<>) ALL (ARRAY['pg_catalog', 'information_schema']::name[])
            AND n.nspname::text NOT LIKE 'pg\\_toast%' AND n.nspname::text NOT LIKE 'pg\\_temp\\_%'
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                             WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) c.oid
                               AND d.deptype OPERATOR(pg_catalog.=) 'e')
            -- For a standalone composite type, the extension membership is recorded on the type (pg_type), e.g. PostGIS geometry_dump, valid_detail
            AND NOT (c.relkind OPERATOR(pg_catalog.=) 'c' AND EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                             WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_type'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) c.reltype
                               AND d.deptype OPERATOR(pg_catalog.=) 'e'))
          ORDER BY 1, 2`, [owners])
    const { rows: routines } = await client.query<{ schema: string, name: string, args: string }>(
        `SELECT n.nspname::text AS schema, p.proname::text AS name, pg_catalog.pg_get_function_identity_arguments(p.oid) AS args
           FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
          WHERE pg_catalog.pg_get_userbyid(p.proowner) OPERATOR(pg_catalog.=) ANY ($1::name[])
            AND n.nspname OPERATOR(pg_catalog.<>) ALL (ARRAY['pg_catalog', 'information_schema']::name[])
            AND n.nspname::text NOT LIKE 'pg\\_toast%' AND n.nspname::text NOT LIKE 'pg\\_temp\\_%'
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                             WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) p.oid
                               AND d.deptype OPERATOR(pg_catalog.=) 'e')
          ORDER BY 1, 2, 3`, [owners])
    // Types: only enums, ranges and domains (standalone composite types were listed via pg_class relkind c; row types, arrays and multiranges move with their base)
    const { rows: types } = await client.query<{ schema: string, name: string, typtype: string }>(
        `SELECT n.nspname::text AS schema, t.typname::text AS name, t.typtype::text AS typtype
           FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) t.typnamespace
          WHERE t.typtype OPERATOR(pg_catalog.=) ANY (ARRAY['e', 'r', 'd']::"char"[])
            AND pg_catalog.pg_get_userbyid(t.typowner) OPERATOR(pg_catalog.=) ANY ($1::name[])
            AND n.nspname OPERATOR(pg_catalog.<>) ALL (ARRAY['pg_catalog', 'information_schema']::name[])
            AND n.nspname::text NOT LIKE 'pg\\_toast%' AND n.nspname::text NOT LIKE 'pg\\_temp\\_%'
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                             WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_type'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) t.oid
                               AND d.deptype OPERATOR(pg_catalog.=) 'e')
          ORDER BY 1, 2`, [owners])
    const relKinds: Record<string, StrictSwitchObject["kind"]> = {
        r: "table", p: "partitioned_table", v: "view", m: "mview", S: "sequence", f: "foreign_table", c: "type",
    }
    return [
        ...relations.map(r => ({ schema: r.schema, name: r.name, kind: relKinds[r.kind], ...(r.column ? { column: true as const } : {}) })),
        ...routines.map(r => ({ schema: r.schema, name: r.name, kind: "routine" as const, args: r.args })),
        ...types.map(t => ({ schema: t.schema, name: t.name, kind: t.typtype === "d" ? "domain" as const : "type" as const })),
    ]
}

/** Name collisions: of the roles to create (and their login roles), the app user and the owner roles, those already in the cluster */
const existingRoleNames = async (client: pg.Client, names: string[]): Promise<string[]> =>
    (await client.query<{ name: string }>(
        `SELECT r.rolname::text AS name FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) ANY ($1::name[]) ORDER BY 1`, [names])).rows.map(r => r.name)

/** Number of name candidates for the app user when separating (the base name and _2 .. _9) */
const APP_USER_CANDIDATES = 9

/**
 * The app user's name when separating. If the base name already exists in the cluster (e.g. two kazamap installations in one cluster),
 * the first of <base>_2 .. _9 that is neither in the cluster nor a role / login role to be created. If all are taken, the base name stays
 * (and the later collision check returns STRICT_SWITCH_ROLE_EXISTS). The switch reruns the same check, so the name is the same
 * as long as the cluster does not change.
 */
const freeAppUser = async (current: AnyObject, base: string, taken: string[]): Promise<string | { error: string }> => {
    const candidates = [base, ..._.range(2, APP_USER_CANDIDATES + 1).map(n => `${base}_${n}`)].filter(n => !taken.includes(n))
    const existing = await withReadOnly(clientOf(current, String(current.user), _.valueOr(current.password, undefined) ?? undefined), "DB_CONNECT_ERROR",
        client => existingRoleNames(client, candidates)).catch(e => {
        console.error("[STRICT_SWITCH]", "cannot list the roles", (e as Error)?.message)
        return { error: "STRICT_SWITCH_INSPECT_ERROR" }
    })
    if (isError(existing)) { return existing }
    return candidates.find(n => !existing.includes(n)) ?? base
}

/** Users, layers and scheduled imports without a role (read with this pool) */
const withoutRole = async (selfUid: string | null) => {
    const users = await Rows<{ uid: string, display_name: string | null, email: string | null, role: string }>(
        `SELECT pg_catalog.btrim(uid) AS uid, display_name, email, role FROM $T{users_live}
          WHERE disabled_at IS NULL AND role = ANY (ARRAY['admin', 'user']) AND pg_catalog.cardinality(pg_roles) = 0
            AND ($1::text IS NULL OR pg_catalog.btrim(uid) <> $1::text)
          ORDER BY created_at, uid`, [selfUid]) ?? []
    const layers = await Rows<{ n: string }>(`SELECT pg_catalog.count(*)::text AS n FROM $T{map_layers_live} WHERE pg_role IS NULL`) ?? []
    const schedules = await Rows<{ n: string }>(`SELECT pg_catalog.count(*)::text AS n FROM $T{import_schedules_live} WHERE pg_role IS NULL`) ?? []
    return { users, layers: Number(layers[0]?.n ?? 0), schedules: Number(schedules[0]?.n ?? 0) }
}

/**
 * Of the layers and scheduled imports without a recorded role, how many step 7 of the switch is expected to record: those whose owner holds
 * resaveRole after step 6 (assignRoles). The user themselves is judged by self.pg_roles, other users without a role (withoutRole's users)
 * by othersPgRole, and everyone else by their current pg_roles. Items without an owner are not counted. It is an estimate, so it includes
 * items whose source cannot be read in step 7 (query_error, permission_denied, ...).
 */
const resavableCounts = async (
    selfUid: string | null, selfRoles: string[], othersPgRole: string | null, resaveRole: string, othersWithoutRole: string[],
): Promise<{ layers: number, schedules: number }> => {
    const holds = (owner: string | null, pgRoles: string[] | null): boolean => {
        if (!owner || !pgRoles) { return false }
        if (selfUid && owner === selfUid) { return selfRoles.includes(resaveRole) }
        if (othersWithoutRole.includes(owner)) { return othersPgRole === resaveRole }
        return pgRoles.includes(resaveRole)
    }
    const count = async (live: "map_layers_live" | "import_schedules_live") => {
        const rows = await Rows<{ owner: string | null, pg_roles: string[] | null, n: string }>(
            `SELECT pg_catalog.btrim(t.created_user_uid) AS owner, u.pg_roles, pg_catalog.count(*)::text AS n
               FROM $T{${live}} t LEFT JOIN $T{users_live} u ON pg_catalog.btrim(u.uid) OPERATOR(pg_catalog.=) pg_catalog.btrim(t.created_user_uid)
              WHERE t.pg_role IS NULL
              GROUP BY 1, 2`) ?? []
        return _.sumBy(rows.filter(r => holds(r.owner, r.pg_roles)), r => Number(r.n))
    }
    return { layers: await count("map_layers_live"), schedules: await count("import_schedules_live") }
}

/**
 * SECURITY (privileges): checks the body and gathers what the switch needs (writes nothing). userUid is the switching admin.
 * On failure result.status has a code (a key of the screen's texts). On success, plan (used by the switch).
 */
export const PrepareStrictSwitch = async (raw: unknown, userUid: string | null, options: StrictSwitchOptions = {}): Promise<Fail | { result: StrictSwitchCheckResult, plan: StrictSwitchPlan }> => {
    const fail = (status: string, extra: Partial<StrictSwitchCheckResult> = {}): Fail => ({ result: { status, ...extra } })

    const current = PeekConfig<AnyObject>("db")
    if (!current) { return fail("uninitialized") }
    if (current.sql_mode === "strict" || GetSqlMode() === "strict") { return fail("STRICT_SWITCH_ALREADY_STRICT") }
    const input = readInput(raw)
    if (!input) { return fail("invalid_parameter") }

    // SECURITY (secrets): strict mode requires encryption. If it is off now the switch turns it on, so setups that cannot create the key stop here
    const encryption = ConfigSecretEncryptionOf(current)
    if (!encryption) {
        const problem = ConfigKeyStartupProblem(true)
        if (problem) {
            console.warn("[STRICT_SWITCH]", "the config key is not available", problem)
            return fail("STRICT_SWITCH_CONFIG_KEY")
        }
    }

    const { kind: dbKind, adminUser } = dbKindOf(current)
    const builtin = dbKind !== "existing"
    const base: Partial<StrictSwitchCheckResult> = { db_kind: dbKind, encryption: { enabled: encryption } }

    // tile-server (the one the API knows). If it is known but unreachable, stop (the switch sends strict mode to it)
    const tileAvailable = TileServerAvailable()
    const tileCurrent = tileAvailable ? await GetTileServerTarget() : null
    const tileSameDb = !!tileCurrent && SameDbTarget(tileCurrent, current)
    base.tile_server = { available: tileAvailable, current: tileCurrent, same_db: tileSameDb }
    if (tileAvailable && !tileCurrent) { return fail("STRICT_SWITCH_TILE_SERVER_UNREACHABLE", base) }
    const warnings: string[] = [PUBLIC_LINK_WARNING]
    if (!tileAvailable) { warnings.push("STRICT_SWITCH_TILE_SERVER_UNAVAILABLE") }

    // ---------------------------------------------------------------- The role table
    let specs: CreateRoleSpec[] = []
    let roles: Record<string, AnyObject> | null = null
    const systemSchema = _.trim(current.system_schema as string ?? "")
    const tileSchema = TileSystemSchema()
    const cacheSchema = TileCacheSchema()
    let appUser = String(current.user ?? "")
    let ownerRole: string | null = null
    let tileOwnerRole: string | null = null
    if (builtin) {
        if (!_.isNil(input.roles)) { return fail("invalid_parameter", base) }
        // A tile-server on another database does not have the created roles (and has its own cache schema). That setup with the bundled
        // database is covered by the guide
        if (tileCurrent && !tileSameDb) { return fail("STRICT_SWITCH_TILE_OTHER_DB", base) }
        if (dbKind === "builtin_unseparated") {
            // After separating, tile-server also connects as the app user (same shape as TileDbFromApiDb). A tile-server connecting as someone
            // other than the admin user stops here, since its objects are not listed (only the admin user's are)
            if (tileSameDb && tileCurrent?.user !== adminUser) { return fail("STRICT_SWITCH_TILE_USER_DIFFERS", base) }
            // Must not collide with the names of roles / login roles to create (shape errors are checked later by ReadCreateRolesInput)
            const specNames = _.isArray(input.create_roles)
                ? input.create_roles.map(r => (r as AnyObject)?.pg_role).filter(_.isString).flatMap(n => [n, LoginRoleNameOf(n)]) : []
            const free = await freeAppUser(current, options.appUser ?? STRICT_SWITCH_APP_USER, specNames)
            if (isError(free)) { return fail(free.error, base) }
            appUser = free
            const role = EffectiveOwnerRole({ user: appUser, su_user: adminUser, system_schema: systemSchema }, "public")
            ownerRole = role === adminUser || !role ? `${systemSchema}_owner` : role
            tileOwnerRole = tileSameDb ? `${ownerRole}_tile` : null
        } else {
            ownerRole = EffectiveOwnerRole({ ...current, su_user: adminUser }, "public") ?? null
            tileOwnerRole = null
        }
        const read = ReadCreateRolesInput(
            { create_roles: input.create_roles, sql_mode: "strict", user: appUser, su_user: adminUser, system_role: ownerRole, system_schema: systemSchema },
            { builtin: true, ownerRole: ownerRole ?? undefined, reserved: _.compact([tileOwnerRole, ownerRole ? `${ownerRole}_tile` : null, tileSchema, cacheSchema]) },
        )
        if (read === undefined) { return fail("STRICT_SWITCH_ROLES_REQUIRED", base) }
        if (typeof read === "string") { return fail(read, base) }
        specs = read
    } else {
        if (!_.isNil(input.create_roles) || !_.isNil(input.schema_access) || !_.isNil(input.su_password)) { return fail("invalid_parameter", base) }
        if (_.isNil(input.roles) || _.isEmpty(input.roles)) { return fail("STRICT_SWITCH_ROLES_REQUIRED", base) }
        const sqlMode = ReadSqlModeInput({ sql_mode: "strict", roles: input.roles })
        if (typeof sqlMode === "string") { return fail(sqlMode, base) }
        roles = sqlMode.roles ?? {}
        if (tileCurrent && !tileSameDb) { warnings.push("STRICT_SWITCH_TILE_OTHER_DB") }
    }
    const roleNames = builtin ? specs.map(s => s.pg_role) : Object.keys(roles ?? {})

    // ---------------------------------------------------------------- The user's own roles, other users, and the role to resave with
    const self = input.self
    if (!self || _.isEmpty(self.pg_roles)) { return fail("STRICT_SWITCH_SELF_ROLES_REQUIRED", base) }
    const selfRoles = _.uniq(self.pg_roles)
    if (selfRoles.some(r => !roleNames.includes(r)) || !selfRoles.includes(self.default_pg_role)) { return fail("invalid_parameter", base) }
    const othersPgRole = input.others_pg_role ?? null
    if (othersPgRole && !roleNames.includes(othersPgRole)) { return fail("invalid_parameter", base) }
    const resaveRole = input.resave_role ?? self.default_pg_role
    if (!roleNames.includes(resaveRole)) { return fail("invalid_parameter", base) }

    const counts = await withoutRole(userUid).catch(e => {
        console.error("[STRICT_SWITCH]", "cannot count the rows without a role", (e as Error)?.message)
        return null
    })
    if (!counts) { return fail("STRICT_SWITCH_INSPECT_ERROR", base) }
    const resavable = await resavableCounts(userUid, selfRoles, othersPgRole, resaveRole, counts.users.map(u => u.uid)).catch(e => {
        console.error("[STRICT_SWITCH]", "cannot count the resavable rows", (e as Error)?.message)
        return null
    })
    if (!resavable) { return fail("STRICT_SWITCH_INSPECT_ERROR", base) }
    const countInfo: Partial<StrictSwitchCheckResult> = {
        users_without_role: counts.users, layers_without_role: counts.layers, schedules_without_role: counts.schedules,
        layers_resavable: resavable.layers, schedules_resavable: resavable.schedules,
    }

    const planBase = {
        current, dbKind, specs, roles, roleNames, self: { pg_roles: selfRoles, default_pg_role: self.default_pg_role }, othersPgRole, resaveRole,
        appUser, ownerRole, tileOwnerRole, adminUser, tileSameDb, tileCurrent, encryption,
    }

    // ---------------------------------------------------------------- Existing database: only role checks (kazamap runs nothing)
    if (!builtin) {
        const inspected = await withReadOnly(clientOf(current, appUser, _.valueOr(current.password, undefined) ?? undefined), "DB_CONNECT_ERROR", async client => {
            const strict = await InspectStrictRoles(client, { ...current, sql_mode: "strict", roles }, {
                tileDb: tileCurrent ? { ...tileCurrent, system_schema: tileSchema } : undefined,
            })
            const superuser = (await client.query<{ s: boolean }>(
                `SELECT r.rolsuper AS s FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) $1::name`, [appUser])).rows[0]?.s === true
            return { strict, superuser, pg16: await IsPg16(client), pg17: await IsPg17(client) }
        }).catch(e => {
            console.error("[STRICT_SWITCH]", "inspect error", (e as Error)?.message)
            return { error: "STRICT_SWITCH_INSPECT_ERROR" }
        })
        if (isError(inspected)) { return fail(inspected.error, { ...base, ...countInfo }) }
        if (inspected.superuser) { warnings.push("STRICT_SWITCH_APP_SUPERUSER") }
        return {
            result: { status: true, ...base, ...countInfo, inspect: inspected.strict as InspectStrictResult, warnings },
            plan: {
                ...planBase, suPassword: null, systemObjects: [], tileObjects: [], cacheTables: [], dataSchemas: [], appUserSchemaRevokes: [],
                access: () => "none", pg16: inspected.pg16, pg17: inspected.pg17,
            },
        }
    }

    // ---------------------------------------------------------------- Bundled database
    // Separated setups need the admin password entered, and it must connect (role creation and GRANTs run as the admin user)
    const suPassword = input.su_password ?? null
    if (dbKind === "builtin_separated") {
        base.su_required = true
        if (!suPassword) { return fail("STRICT_SWITCH_SU_REQUIRED", { ...base, ...countInfo }) }
        const su = await withReadOnly(clientOf(current, adminUser!, suPassword), "DB_SU_CONNECT_ERROR", async () => true).catch(() => ({ error: "DB_SU_CONNECT_ERROR" }))
        if (isError(su)) { return fail(su.error, { ...base, ...countInfo }) }
        // SECURITY (privileges): a tile-server connecting as the admin user (superuser) would bypass the SET ROLE boundary even in strict mode
        if (tileSameDb && tileCurrent?.user === adminUser) { return fail("STRICT_SWITCH_TILE_SUPERUSER", { ...base, ...countInfo }) }
    } else if (suPassword) {
        return fail("invalid_parameter", base)
    }

    // The catalog is readable by anyone, so it is read as the app user (the admin user when not separated)
    const listed = await withReadOnly(clientOf(current, String(current.user), _.valueOr(current.password, undefined) ?? undefined), "DB_CONNECT_ERROR", async client => {
        const pg16 = await IsPg16(client)
        const pg17 = await IsPg17(client)
        // SECURITY (privileges): stop if roles / login roles to create, or the app user and owner roles when separating, already exist in the cluster
        // (privileges of other things must not get involved)
        const names = [...specs.flatMap(s => [s.pg_role, LoginRoleNameOf(s.pg_role)]),
            ...(dbKind === "builtin_unseparated" ? _.compact([appUser, ownerRole, tileOwnerRole]) : [])]
        const conflicts = await existingRoleNames(client, names)
        // In a separated setup, whether the owner role has a shape fit to be owner (same check as the first setup; it should own the schema now)
        const owner = dbKind === "builtin_separated" && ownerRole
            ? await CheckOwnerRole(client, { role: ownerRole, schema: systemSchema, user: appUser }) : "ok"
        // The owner of what simple mode created: the admin user when not separated, the app user when separated
        const objects = await listOwnedObjects(client, [String(current.user)])
        // In a separated setup, schema privileges granted directly to the app user (USAGE and CREATE on simple mode's data schema). Revoked in strict mode
        const appUserSchemas = dbKind === "builtin_separated" ? await SchemasGrantedTo(client, String(current.user)) : []
        return { pg16, pg17, conflicts, owner, objects, appUserSchemas }
    }).catch(e => {
        console.error("[STRICT_SWITCH]", "list error", (e as Error)?.message)
        return { error: "STRICT_SWITCH_INSPECT_ERROR" }
    })
    if (isError(listed)) { return fail(listed.error, { ...base, ...countInfo }) }
    if (listed.conflicts.length) { return fail("STRICT_SWITCH_ROLE_EXISTS", { ...base, ...countInfo, conflicts: listed.conflicts }) }
    if (listed.owner !== "ok" && listed.owner !== "missing") { return fail(listed.owner, { ...base, ...countInfo }) }

    const tileSchemas = tileSameDb ? [tileSchema, cacheSchema] : []
    const inSchema = (names: string[]) => (o: StrictSwitchObject) => names.includes(o.schema)
    // Not separated: objects in kazamap's schema go to the API's owner role, objects in tile-server's schemas to tile-server's owner role
    const systemObjects = dbKind === "builtin_unseparated" ? listed.objects.filter(inSchema([systemSchema])) : []
    const tileObjects = dbKind === "builtin_unseparated" ? listed.objects.filter(o => o.schema === tileSchema || (o.schema === cacheSchema && !isTable(o))) : []
    const cacheTables = tileSameDb ? listed.objects.filter(o => o.schema === cacheSchema && isTable(o)) : []
    const reserved = [systemSchema, tileSchema, cacheSchema]
    const dataObjects = listed.objects.filter(o => !reserved.includes(o.schema))
    // In a separated setup, cache tables belong to tile-server's owner or the app user (created by tile-server in simple mode). Only the app user's
    // were listed above, so tile-server's owner's are added
    if (dbKind === "builtin_separated" && tileSameDb) {
        const more = await withReadOnly(clientOf(current, adminUser!, suPassword!), "DB_SU_CONNECT_ERROR", async client => {
            const { rows } = await client.query<{ owner: string }>(
                `SELECT pg_catalog.pg_get_userbyid(c.relowner)::text AS owner FROM pg_catalog.pg_class c
                   JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
                  WHERE n.nspname OPERATOR(pg_catalog.=) $1::name AND c.relkind OPERATOR(pg_catalog.=) ANY (ARRAY['r', 'p']::"char"[])
                  GROUP BY 1`, [cacheSchema])
            const owners = rows.map(r => r.owner).filter(o => o !== String(current.user))
            return owners.length ? (await listOwnedObjects(client, owners)).filter(o => o.schema === cacheSchema && isTable(o)) : []
        }).catch(() => ({ error: "STRICT_SWITCH_INSPECT_ERROR" }))
        if (isError(more)) { return fail(more.error, { ...base, ...countInfo }) }
        cacheTables.push(...more)
    }

    // Schemas with data (the default import target is included even when empty)
    const defaultTarget = GetImportConfig().default_schema
    const schemaNames = _.uniq([...dataObjects.map(o => o.schema), defaultTarget]).sort()
    const dataSchemas: StrictDataSchema[] = schemaNames.map(name => ({ name, objects: dataObjects.filter(o => o.schema === name) }))

    // Per-schema access (schemas / roles not given use create_roles' access)
    const schemaAccess = input.schema_access ?? {}
    if (Object.keys(schemaAccess).some(s => !schemaNames.includes(s))
        || Object.values(schemaAccess).some(v => Object.keys(v).some(r => !roleNames.includes(r)))) {
        return fail("invalid_parameter", base)
    }
    const accessOf = Object.fromEntries(specs.map(s => [s.pg_role, s.access]))
    const access = (schema: string, pgRole: string): StrictSchemaAccess => schemaAccess[schema]?.[pgRole] ?? accessOf[pgRole] ?? "none"

    // The role that becomes the data's owner must be able to write in every schema where it will own objects
    const dataOwner = resaveRole
    if (dataSchemas.some(s => s.objects.length && access(s.name, dataOwner) !== "write")) {
        return fail("STRICT_SWITCH_OWNER_NOT_WRITER", { ...base, ...countInfo, data_owner: dataOwner })
    }

    const plan: StrictSwitchPlan = {
        ...planBase, suPassword, systemObjects, tileObjects, cacheTables, dataSchemas, access, pg16: listed.pg16, pg17: listed.pg17,
        // kazamap's and tile-server's schemas are excluded (used through owner role membership; direct privileges there are left alone)
        appUserSchemaRevokes: listed.appUserSchemas.filter(n => !reserved.includes(n)),
    }
    const relationCount = (s: StrictDataSchema) => s.objects.filter(o => ["table", "partitioned_table", "view", "mview", "foreign_table"].includes(o.kind)).length
    return {
        result: {
            status: true,
            ...base,
            ...countInfo,
            ...(dbKind === "builtin_unseparated" ? { separate: { app_user: appUser, owner_role: ownerRole!, tile_owner_role: tileOwnerRole } } : {}),
            data_schemas: dataSchemas.map(s => ({ name: s.name, tables: relationCount(s), owned: s.objects.filter(o => !o.column).length, default_target: s.name === defaultTarget })),
            data_owner: dataOwner,
            sql: StrictSwitchSql(plan, MASKED_PASSWORD, () => MASKED_PASSWORD),
            warnings,
        },
        plan,
    }
}

const isTable = (o: StrictSwitchObject) => o.kind === "table" || o.kind === "partitioned_table"

/**
 * SECURITY (role creation, GRANT, ownership move): the SQL the admin user runs on the bundled database, in order
 * (the switch runs it in one transaction):
 * 1. If not separated, separate (the app user, owner roles, and ownership of kazamap's and tile-server's schemas and their contents)
 * 2. Drop cache tables (created in simple mode; strict mode recreates them per role)
 * 3. Create roles and login roles and make the app user a member (CreateRoleStatements)
 * 4. Move ownership of the data created in simple mode to one writer role
 * 5. Per data schema GRANTs and default privileges
 * 6. Revoke schema privileges given to the app user in separated simple mode
 * 7. USAGE and CREATE on the cache schema (CacheGrantSql; when tile-server uses the same database)
 * appPassword is the app user's PASSWORD when separating, loginPassword the login roles' PASSWORD (SQL literals).
 * The same SQL, with masked passwords, is shown on the confirmation screen.
 */
export const StrictSwitchSql = (plan: StrictSwitchPlan, appPassword: string, loginPassword: (login: string) => string): string[] => {
    const out: string[] = []
    if (plan.dbKind === "builtin_unseparated") {
        out.push(...SeparateSql({
            appUser: plan.appUser, ownerRole: plan.ownerRole!, tileOwnerRole: plan.tileOwnerRole,
            systemSchema: _.trim(plan.current.system_schema as string), tileSchemas: plan.tileOwnerRole ? [TileSystemSchema(), TileCacheSchema()] : [],
        }, appPassword))
        out.push(...OwnerMoveSql(plan.systemObjects, plan.ownerRole!))
        if (plan.tileOwnerRole) { out.push(...OwnerMoveSql(plan.tileObjects, plan.tileOwnerRole)) }
    }
    out.push(...DropTablesSql(plan.cacheTables))
    out.push(...CreateRoleStatements(plan.specs, { user: plan.appUser, pg16: plan.pg16 }, loginPassword).map(s => s.sql))
    out.push(...OwnerMoveSql(plan.dataSchemas.flatMap(s => s.objects), plan.resaveRole))
    out.push(...StrictDataGrantSql(plan.roleNames, plan.dataSchemas, plan.access, { owner: plan.resaveRole, pg17: plan.pg17 }))
    // Separated setups: revoke schema privileges given to the app user in simple mode (in strict mode the app user only moves by SET ROLE;
    // this gives the same shape as a switch from a setup that was not separated)
    out.push(...plan.appUserSchemaRevokes.map(n => `REVOKE ALL ON SCHEMA ${escapeIdentifier(n)} FROM ${escapeIdentifier(plan.appUser)}`))
    if (plan.tileSameDb) {
        // tile-server's connection user: when not separated, the app user after separating (the switch moves tile-server to that user too);
        // when separated, its current user
        const tileUser = plan.dbKind === "builtin_unseparated" ? plan.appUser : plan.tileCurrent?.user
        out.push(...CacheGrantSql(plan.specs, { cacheSchema: TileCacheSchema(), tileUser, apiUser: plan.appUser, pg16: plan.pg16 }))
    }
    return out
}

/** POST /setup/strict_check (writes nothing) */
export const CheckStrictSwitch = async (raw: unknown, userUid: string | null, options: StrictSwitchOptions = {}): Promise<StrictSwitchCheckResult> =>
    (await PrepareStrictSwitch(raw, userUid, options)).result

// ================================================================ POST /setup/strict_switch
//
// SECURITY (switch order and rollback): like db_switch, it blocks with 503 and waits for imports and exports, then:
// 1. If encryption is off, turn it on (API and tile-server). Stopping here leaves the database untouched; encryption once on is not turned off
// 2. Bundled database: run StrictSwitchSql as the admin user in one transaction (with lock_timeout; if tile-server holds cache tables, the wait
//    runs out with STRICT_SWITCH_LOCK_TIMEOUT and nothing changes). From here on, failures leave the database changes in place
//    (role creation and ownership moves are not undone; the same asymmetric rule as setup failures). Only the config files
//    (db.yaml, tile-server) are restored, and db_changed is recorded
// 3. Connect once per login role (CheckDB)
// 4. tile-server: PUT /setup with same_db for sql_mode and roles (plus user, password and system_role when separating).
//    tile-server connects and checks before replacing
// 5. Replace the API's db.yaml, recreate the pools, check the version and the SQL mode (otherwise restore db.yaml and tile-server)
// 6. The user's own roles (required) and, when chosen, roles for other users without one. Same SetUserPgRoles as user management
//    (a warning if they cannot be set; the user can set them again in user management)
// 7. Rescan tables per role, then resave layers and scheduled imports without a recorded role with resave_role
// 8. Not separated: regenerate the admin password (irreversible, so last; a warning if it fails)
// When changing: keep the rechecks right before step 2, never undo step 2's database changes automatically, and keep step 8 last.

/** Maximum wait inside the transaction (table locks of ALTER ... OWNER and DROP TABLE). If it runs out, fail without changing anything */
const APPLY_LOCK_TIMEOUT = "30s"
const APPLY_STATEMENT_TIMEOUT_MS = 120_000

export type StrictSwitchOutcome = {
    ok: boolean
    status: AnyObject<string>
    running?: { jobs: string[], db_sessions: number }
    done?: StrictSwitchDone
    /** Failed, but the SQL run on the database (role creation, ownership moves, GRANTs) stays (the config files were restored) */
    db_changed?: boolean
    /** With db_changed, roles left in the cluster (created roles, login roles, and the app user and owner roles when separating), for manual cleanup */
    left_roles?: string[]
    /** db.yaml could not be restored (the API and tile-server stay in strict mode; a restarted process runs in strict mode) */
    revert_failed?: boolean
}

/** Whether the API's db.yaml is writable (checked before running SQL on the database, to avoid failing to write after COMMIT) */
const dbConfigWritable = (): boolean => {
    try {
        const dir = path.resolve(process.env.CONFIG_DIR!)
        accessSync(dir, fsConstants.W_OK)
        const file = path.resolve(dir, "db.yaml")
        accessSync(file, fsConstants.W_OK)
        return true
    } catch (e) {
        console.error("[STRICT_SWITCH]", "db.yaml is not writable", (e as NodeJS.ErrnoException)?.code)
        return false
    }
}

const targetOf = (db: AnyObject): DbTarget => ({
    host: String(db.host ?? ""), port: _.toNumber(db.port) ?? 5432, database: String(db.database ?? ""), user: String(db.user ?? ""),
})

/** The admin user's connection (when not separated, db.yaml's connection is the admin user; when separated, the entered password) */
const adminClientOf = (p: StrictSwitchPlan, statementTimeout: number) => GuardClientErrors(new pg.Client({
    host: p.current.host,
    port: _.toNumber(p.current.port) ?? 5432,
    database: p.current.database,
    ssl: BuildSsl(p.current.ssl),
    user: p.dbKind === "builtin_unseparated" ? String(p.current.user) : p.adminUser!,
    password: p.dbKind === "builtin_unseparated" ? _.valueOr(p.current.password, undefined) ?? undefined : p.suPassword!,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: statementTimeout,
}), "strict_switch")

/**
 * SECURITY (role creation, GRANT, ownership move): runs StrictSwitchSql on the bundled database (admin user, one transaction).
 * Passwords are passed as SCRAM verifiers (no plaintext in the server's log; same as PrepareStrictRoles).
 * Name collisions were checked by the PrepareStrictSwitch just before.
 */
const applySql = async (
    p: StrictSwitchPlan, roles: Record<string, { password: string }>, appPassword: string | null, lockTimeout = APPLY_LOCK_TIMEOUT,
): Promise<true | string> => {
    const verifiers = new Map<string, string>()
    for (const s of p.specs) {
        const verifier = ScramVerifier(String(roles[s.pg_role]?.password ?? ""))
        if (!verifier) { return "system_error" }
        verifiers.set(LoginRoleNameOf(s.pg_role), verifier)
    }
    const appVerifier = appPassword ? ScramVerifier(appPassword) : undefined
    if (p.dbKind === "builtin_unseparated" && !appVerifier) { return "system_error" }
    // Verifiers contain only letters, digits and +/=$:, so escapeLiteral is enough
    const statements = StrictSwitchSql(p, appVerifier ? escapeLiteral(appVerifier) : "NULL", login => escapeLiteral(verifiers.get(login)!))
    const client = adminClientOf(p, APPLY_STATEMENT_TIMEOUT_MS)
    try {
        await client.connect()
    } catch (e) {
        console.warn("[STRICT_SWITCH]", "cannot connect as the admin user", (e as Error)?.message)
        return "DB_SU_CONNECT_ERROR"
    }
    try {
        await client.query("SET search_path = pg_catalog, pg_temp")
        await client.query("BEGIN")
        await client.query(`SET LOCAL lock_timeout = ${escapeLiteral(lockTimeout)}`)
        for (const sql of statements) { await client.query(sql) }
        await client.query("COMMIT")
        console.info("[STRICT_SWITCH]", "applied the strict mode sql", _.jsonStringify({
            db_kind: p.dbKind, statements: statements.length, roles: p.roleNames, separate: p.dbKind === "builtin_unseparated" ? { app_user: p.appUser, owner_role: p.ownerRole, tile_owner_role: p.tileOwnerRole } : undefined,
        }))
        return true
    } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined)
        // The message never contains the SQL text (verifiers); pg errors go only as far as object names
        console.error("[STRICT_SWITCH]", "applying the strict mode sql failed", (e as pg.DatabaseError)?.code, (e as Error)?.message)
        return (e as pg.DatabaseError)?.code === "55P03" ? "STRICT_SWITCH_LOCK_TIMEOUT" : "STRICT_SWITCH_SQL_ERROR"
    } finally {
        await client.end().catch(() => undefined)
    }
}

/** SECURITY (irreversible): regenerates the admin password when not separated (same ChangeAdminPassword as FinalizeDB). null if it cannot */
const changeAdminPassword = async (p: StrictSwitchPlan): Promise<string | null> => {
    const password = GeneratePassword()
    const client = adminClientOf(p, STATEMENT_TIMEOUT_MS)
    try {
        await client.connect()
        await ChangeAdminPassword(client, password)
        console.info("[STRICT_SWITCH]", "changed the builtin admin password", p.adminUser)
        return password
    } catch (e) {
        console.error("[STRICT_SWITCH]", "changing the builtin admin password failed", (e as Error)?.message)
        return null
    } finally {
        await client.end().catch(() => undefined)
    }
}

/**
 * Sets roles on the user themselves and, when chosen, on other users without a role (same SetUserPgRoles as user management).
 * Returns warnings for what could not be set.
 */
const assignRoles = async (p: StrictSwitchPlan, userUid: string | null): Promise<string[]> => {
    const warnings: string[] = []
    const self = userUid ? await SetUserPgRoles(userUid, { pg_roles: p.self.pg_roles, pg_role: p.self.default_pg_role }, userUid).catch(e => {
        console.error("[STRICT_SWITCH]", "cannot set the switching admin's roles", (e as Error)?.message)
        return "system_error"
    }) : "not_found"
    if (self !== true) {
        console.error("[STRICT_SWITCH]", "the switching admin's roles were not set", self)
        warnings.push("STRICT_SWITCH_SELF_ROLES_NOT_SET")
    }
    if (p.othersPgRole) {
        const others = (await withoutRole(userUid).catch(() => null))?.users
        let failed = !others
        for (const u of others ?? []) {
            const set = await SetUserPgRoles(u.uid, { pg_roles: [p.othersPgRole], pg_role: p.othersPgRole }, userUid ?? undefined).catch(() => "system_error")
            if (set !== true) {
                console.error("[STRICT_SWITCH]", "a user's roles were not set", _.jsonStringify({ uid: u.uid, reason: set }))
                failed = true
            }
        }
        if (failed) { warnings.push("STRICT_SWITCH_OTHERS_ROLES_NOT_SET") }
        else { console.info("[STRICT_SWITCH]", "set the roles of the users without a role", _.jsonStringify({ pg_role: p.othersPgRole, users: others!.length })) }
    }
    return warnings
}

/**
 * Rescans the table list (read_roles and write_roles of tables_info) per role. read_roles is a snapshot from the last scan and keeps
 * the old values after the switch's SQL (ownership moves, GRANTs) or the DBA's GRANTs, so strict roles would not see the tables and
 * resaving table layers would return 404. Run before resaving. A scan only matches what the role can see (things it merely cannot see
 * are not removed), so it runs once per role. Failures do not stop the switch (resaving continues with the current list, and what remains
 * is fixed one by one); it returns false and the completion screen shows STRICT_SWITCH_RESCAN_INCOMPLETE (rescan from the list, then fix).
 */
const rescanTables = async (roleNames: string[], userUid: string | null): Promise<boolean> => {
    let complete = true
    for (const pgRole of roleNames) {
        const client = await Client(true)
        try {
            if (!await GuardTransaction(client, "scan", userUid ?? undefined)) {
                console.warn("[STRICT_SWITCH]", "skipped rescanning the tables (another scan is running)", _.jsonStringify({ pg_role: pgRole }))
                complete = false
                continue
            }
            const result = await ScanTables(client, pgRole, userUid, SystemScanScope())
            await client.query("COMMIT")
            console.info("[STRICT_SWITCH]", "rescanned the tables with the role", _.jsonStringify({ pg_role: pgRole, ...result }))
        } catch (e) {
            console.error("[STRICT_SWITCH]", "rescanning the tables failed", _.jsonStringify({ pg_role: pgRole, message: (e as Error)?.message }))
            complete = false
        } finally {
            await RollbackAndRelease(client)
        }
    }
    return complete
}

/**
 * Records pgRole on layers and scheduled imports without a recorded role. Both run item by item and keep failures, so this does not throw
 * (even an unexpected exception does not undo the switch; the fix is the existing one-by-one way).
 */
const resaveWithoutRole = async (pgRole: string, userUid: string | null): Promise<NonNullable<StrictSwitchDone["resaved"]>> => {
    const layers = await ResaveLayersWithoutRole(pgRole, userUid).catch(e => {
        console.error("[STRICT_SWITCH]", "resaving the layers without a role failed", (e as Error)?.message)
        return null
    })
    const schedules = await RecordScheduleRoles(pgRole, userUid).catch(e => {
        console.error("[STRICT_SWITCH]", "recording the roles of the schedules failed", (e as Error)?.message)
        return null
    })
    const out = {
        pg_role: pgRole,
        layers: layers?.resaved ?? 0,
        schedules: schedules?.recorded ?? 0,
        failed_layers: layers?.failed ?? [],
        failed_schedules: schedules?.failed ?? [],
        ...(!layers || !schedules ? { incomplete: true as const } : {}),
    }
    console.info("[STRICT_SWITCH]", "resaved the layers and schedules without a role", _.jsonStringify({
        pg_role: pgRole, layers: out.layers, schedules: out.schedules, failed_layers: out.failed_layers.length, failed_schedules: out.failed_schedules.length,
    }))
    return out
}

/**
 * SECURITY (privileges, role creation, secrets): POST /setup/strict_switch. Switches from simple mode to strict mode. Progress goes to
 * onStatus as step codes { jobs?, encryption?, db?, tile_server?, users?, layers?, admin_password? } (same shape as db_switch).
 * userUid is the switching admin (gets the user's own roles; recorded).
 */
export const SwitchStrict = async (
    raw: unknown,
    userUid: string | null,
    onStatus: (status: AnyObject<string>) => void,
    options: StrictSwitchOptions & DbSwitchOptions = {},
): Promise<StrictSwitchOutcome> => {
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
    let record: Parameters<typeof RecordStrictSwitch>[1] | undefined
    let tileRevision: string | null = null
    let committed = false
    let previous: AnyObject | null = null
    let replaced = false
    let leftRoles: string[] = []
    const fail = async (stat: AnyObject<string>, extra: Partial<StrictSwitchOutcome> = {}): Promise<StrictSwitchOutcome> => {
        update(stat)
        // If the API's db.yaml could not be restored, tile-server also stays strict (reverting it would leave only the API strict)
        if (tileRevision && !extra.revert_failed && !(await RevertTileServerDb(tileRevision))) { update({ tile_server: "TILE_SERVER_REVERT_FAILED" }) }
        if (record) { await RecordStrictSwitch("failed", { ...record, reason: Object.values(stat)[0], dbChanged: committed }) }
        return { ok: false, status, ...extra, ...(committed ? { db_changed: true, left_roles: leftRoles } : {}) }
    }
    /** Restores the API's db.yaml. If it cannot be written, shows DB_SWITCH_REVERT_FAILED in status and returns true */
    const revertDbConfig = async (prev: AnyObject): Promise<boolean> => {
        if (PutConfig("db", prev)) {
            await ApplyDbConfig().catch(e => console.error("[STRICT_SWITCH]", "reloading the reverted db config failed", (e as Error)?.message))
            replaced = false
            return false
        }
        console.error("[STRICT_SWITCH]", "cannot revert db.yaml; the api and the tile-server stay in the strict mode")
        update({ db_revert: "DB_SWITCH_REVERT_FAILED" })
        return true
    }

    try {
        update({ db: "STRICT_SWITCH_CHECKING" })
        const prepared = await PrepareStrictSwitch(raw, userUid, options)
        if (!prepared.plan) {
            update({ db: String(prepared.result.status) })
            return { ok: false, status }
        }
        const p = prepared.plan
        const builtin = p.dbKind !== "existing"
        const separating = p.dbKind === "builtin_unseparated"
        update({ db: "CHECKED" })
        record = {
            userUid, dbKind: p.dbKind,
            keys: ["sql_mode", "roles", ...(separating ? ["user", "password", "system_role"] : []), ...(p.encryption ? [] : ["encrypt_secrets"])],
            before: targetOf(p.current), after: targetOf({ ...p.current, user: p.appUser }),
        }
        await RecordStrictSwitch("started", record)

        paused = true
        const quiet = await QuiesceForSwitch((raw as AnyObject)?.cancel_running === true, options, update)
        if (!quiet.ok) { return await fail({ jobs: quiet.code }, { running: quiet.running }) }

        // 1. Encryption
        const warnings: string[] = []
        if (!p.encryption) {
            update({ encryption: "STRICT_SWITCH_ENABLING_ENCRYPTION" })
            const enabled = await EnableConfigSecrets(userUid)
            if (!enabled.ok) { return await fail({ encryption: enabled.reason }) }
            if (enabled.result.tile_server?.status === "failed") { warnings.push("STRICT_SWITCH_TILE_ENCRYPTION_FAILED") }
            update({ encryption: "DONE" })
        }

        // 2. Bundled database: create roles, separate, move ownership, GRANT (passwords are generated here)
        const roles: Record<string, AnyObject> = builtin ? RolesOfCreateRoles(p.specs) : p.roles ?? {}
        const appPassword = separating ? GeneratePassword() : null
        if (builtin) {
            // A failure after COMMIT leaves the database changes, and a retry stops at STRICT_SWITCH_ROLE_EXISTS (cleanup is by a superuser in psql).
            // The likely causes (tile-server unreachable, db.yaml not writable) are checked again right before, stopping without changing anything
            if (p.tileCurrent && !(await GetTileServerTarget())) { return await fail({ tile_server: "STRICT_SWITCH_TILE_SERVER_UNREACHABLE" }) }
            if (!dbConfigWritable()) { return await fail({ db: "update_config_error" }) }
            leftRoles = [...p.specs.flatMap(s => [s.pg_role, LoginRoleNameOf(s.pg_role)]),
                ...(separating ? _.compact([p.appUser, p.ownerRole, p.tileOwnerRole]) : [])]
            update({ db: "STRICT_SWITCH_APPLYING_SQL" })
            const applied = await applySql(p, roles as Record<string, { password: string }>, appPassword, options.lockTimeout)
            if (applied !== true) { return await fail({ db: applied }) }
            committed = true
        }

        // 3. The db.yaml to write (from the contents after encryption was turned on). Connect once per login role
        previous = PeekConfig<AnyObject>("db") || p.current
        const next: AnyObject = {
            ...previous,
            sql_mode: "strict",
            roles,
            ...(separating ? { user: p.appUser, password: appPassword, system_role: p.ownerRole } : {}),
        }
        update({ db: "STRICT_SWITCH_CHECKING_LOGINS" })
        const logins = await CheckDB(() => undefined, next).catch(() => "db_role_connect_error")
        if (logins !== true) { return await fail({ db: logins }) }

        // 4. tile-server (same database; when separating, the app user and tile-server's owner role)
        if (p.tileCurrent) {
            update({ tile_server: "STRICT_SWITCH_TILE_SERVER_SWITCHING" })
            const tile = await UpdateTileServerDb({
                sql_mode: "strict", roles,
                ...(separating && p.tileOwnerRole ? { user: p.appUser, password: appPassword, system_role: p.tileOwnerRole } : {}),
            }, { sameDb: true })
            if (!tile.ok) { return await fail({ tile_server: tile.reason }) }
            tileRevision = tile.revision ?? null
            update({ tile_server: "DONE" })
        }

        // 5. The API's db.yaml (strict mode always writes it encrypted)
        update({ db: "DB_SWITCH_REPLACING" })
        if (!PutConfig("db", next)) { return await fail({ db: "update_config_error" }) }
        replaced = true
        await ApplyDbConfig()
        const after = await CurrentDbVersionCheck()
        if (after?.status !== "ok" || GetSqlMode() !== "strict") {
            console.error("[STRICT_SWITCH]", "the db did not pass the version check after the switch; reverting the config", after?.status ?? "unreachable")
            const revertFailed = await revertDbConfig(previous)
            return await fail({ db: "DB_SWITCH_VERIFY_FAILED" }, revertFailed ? { revert_failed: true } : {})
        }

        // 6. Roles
        update({ users: "STRICT_SWITCH_SETTING_ROLES" })
        warnings.push(...await assignRoles(p, userUid))
        update({ users: "DONE" })

        // 7. Resave layers and scheduled imports without a recorded role with resave_role. After setting roles (it checks whether the owner holds
        // that role) and while still blocked (so it does not overlap other users' saves). Failures are kept and returned as a list (the switch is not undone)
        update({ layers: "STRICT_SWITCH_RESAVING" })
        if (!await rescanTables(p.roleNames, userUid)) { warnings.push("STRICT_SWITCH_RESCAN_INCOMPLETE") }
        const resaved = await resaveWithoutRole(p.resaveRole, userUid)
        if (resaved.incomplete || resaved.failed_layers.length || resaved.failed_schedules.length) { warnings.push("STRICT_SWITCH_RESAVE_INCOMPLETE") }
        update({ layers: "DONE" })

        await RecordStrictSwitch("done", record)
        RerunDbStartupChecks()

        // 8. The admin password (only when not separated; last)
        let adminPassword: string | null = null
        if (separating) {
            update({ admin_password: "STRICT_SWITCH_CHANGING_ADMIN_PASSWORD" })
            adminPassword = await changeAdminPassword(p)
            if (!adminPassword) { warnings.push("STRICT_SWITCH_ADMIN_PASSWORD_NOT_CHANGED") }
            update({ admin_password: adminPassword ? "DONE" : "STRICT_SWITCH_ADMIN_PASSWORD_NOT_CHANGED" })
        }

        update({ db: "DONE" })
        return {
            ok: true,
            status,
            done: {
                result: true,
                ...(builtin ? { created_roles: p.specs.map(s => ({ pg_role: s.pg_role, user: LoginRoleNameOf(s.pg_role), password: String(roles[s.pg_role]?.password) })) } : {}),
                ...(separating ? { app_user: p.appUser } : {}),
                ...(adminPassword ? { admin_password: adminPassword } : {}),
                resaved,
                ...(warnings.length ? { warnings } : {}),
            },
        }
    } catch (e) {
        console.error("[STRICT_SWITCH]", "unexpected error", (e as Error)?.message)
        const revertFailed = replaced && previous ? await revertDbConfig(previous) : false
        return await fail({ db: "system_error" }, revertFailed ? { revert_failed: true } : {})
    } finally {
        if (paused) {
            ResumeIngestWorker()
            ResumeDataExportWorker()
        }
        EndDbSwitch()
    }
}
