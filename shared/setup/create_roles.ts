// Roles that setup creates when strict mode is chosen with the bundled database.
// From create_roles in the db input ([{ pg_role, access }]) it builds db.yaml's roles (login connections) and the SQL run as the admin user.
// SECURITY (privileges, role creation): this creates roles and GRANTs, so every change needs human review.
// The SQL is run by the API's manager/setup/db.ts (inside the InitialDB transaction).
// Must not depend on Node APIs: the web UI uses it to show the SQL on the confirmation screen.

import { GeneratePassword } from "./connection"

/** Kind of access. read = read the data schema; write = read, write and import (create tables) */
export type CreateRoleAccess = "read" | "write"

/** One pg_role that setup creates */
export interface CreateRoleSpec {
    pg_role: string
    access: CreateRoleAccess
}

/** Initial value on the screen (template) */
export const DEFAULT_CREATE_ROLES: CreateRoleSpec[] = [
    { pg_role: "viewer", access: "read" },
    { pg_role: "editor", access: "write" },
]

/** Schema for data. Default destination of imports and new tables (import.default_schema in app.yaml) */
export const STRICT_DATA_SCHEMA = "data"

/** Suffix of the login role's name (`<pg_role>_login`) */
const LOGIN_SUFFIX = "_login"

/** Maximum number of pg_roles to create (rows of the table on the screen; keeps the response and SQL small) */
const MAX_CREATE_ROLES = 20

/** Names that cannot be a pg_role or login role (the same reserved names as shared/setup/sql_mode.ts) */
const RESERVED_ROLE_NAMES = ["public", "none", "current_user", "session_user", "current_role"]

/**
 * Whether the name can be used for a pg_role to create. Starts with a lowercase letter; only lowercase letters, digits and _
 * (a name that needs no quoting, so the screen, the guide and the SQL spell it the same way).
 * Short enough that the login role's name (with `_login`) fits in 63 bytes. Names starting with pg_ and reserved names are rejected.
 */
export const IsCreatableRoleName = (name: unknown): name is string =>
    typeof name === "string" && /^[a-z][a-z0-9_]*$/.test(name) && name.length <= 63 - LOGIN_SUFFIX.length
    && !name.startsWith("pg_") && !RESERVED_ROLE_NAMES.includes(name)

/** Name of the pg_role's login role */
export const LoginRoleNameOf = (pgRole: string): string => `${pgRole}${LOGIN_SUFFIX}`

/** Errors of ReadCreateRolesInput */
export type CreateRolesInputError =
    /** Malformed input (not an array, name, access, duplicates, count) */
    | "invalid_parameter"
    /** Not the bundled database (roles of the user's database are never touched) */
    | "db_create_roles_not_builtin"
    /** Not strict mode */
    | "db_roles_need_strict"
    /** The app user is not separate (the connecting user would stay the superuser admin user) */
    | "db_create_roles_need_separate_user"
    /** A name collides with kazamap's connecting user, the admin user, the owner role or a schema */
    | "db_create_roles_name_conflict"

/**
 * Reads create_roles of the db input. Returns undefined when absent (nothing is created). builtin is the result of IsBuiltinDb
 * (the API decides it from env; this function does not).
 * Allowed only with strict mode, the bundled database and a separate app user. Names must pass IsCreatableRoleName and, including the
 * login role names (`<pg_role>_login`), must not collide with other pg_roles, the connecting user, the admin user, the owner role,
 * kazamap's system schema or the data schema.
 * reserved lists other names that must not collide (tile-server's owner role, schema and cache schema, passed by the API).
 * Names are compared case-sensitively, like PG: roles and schemas are created with quoted identifiers (ident()), so "Viewer" and
 * "viewer" are different roles (pg_role itself is lowercase only, IsCreatableRoleName). Same as TileNamesConflictWithCreateRoles.
 */
export const ReadCreateRolesInput = (
    db: { create_roles?: unknown, sql_mode?: unknown, user?: unknown, su_user?: unknown, system_role?: unknown, system_schema?: unknown } | null | undefined,
    { builtin, ownerRole, reserved = [] }: { builtin: boolean, ownerRole?: string, reserved?: string[] },
): CreateRoleSpec[] | undefined | CreateRolesInputError => {
    const raw = db?.create_roles
    if (raw === undefined || raw === null) { return undefined }
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CREATE_ROLES) { return "invalid_parameter" }
    const specs: CreateRoleSpec[] = []
    for (const r of raw) {
        if (typeof r !== "object" || r === null || Array.isArray(r)) { return "invalid_parameter" }
        const keys = Object.keys(r)
        if (keys.some(k => k !== "pg_role" && k !== "access")) { return "invalid_parameter" }
        const { pg_role, access } = r as { pg_role?: unknown, access?: unknown }
        if (!IsCreatableRoleName(pg_role) || (access !== "read" && access !== "write")) { return "invalid_parameter" }
        specs.push({ pg_role, access })
    }
    if (db?.sql_mode !== "strict") { return "db_roles_need_strict" }
    if (!builtin) { return "db_create_roles_not_builtin" }
    if (!db?.su_user || db.su_user === db.user) { return "db_create_roles_need_separate_user" }
    const names = specs.flatMap(s => [s.pg_role, LoginRoleNameOf(s.pg_role)])
    if (new Set(names).size !== names.length) { return "invalid_parameter" }
    const taken = [db.user, db.su_user, ownerRole, db.system_schema, STRICT_DATA_SCHEMA, ...reserved]
        .filter((v): v is string => typeof v === "string" && !!v.trim()).map(v => v.trim())
    if (names.some(n => taken.includes(n))) { return "db_create_roles_name_conflict" }
    return specs
}

/**
 * Builds db.yaml's roles (login connections) from create_roles. Passwords are generated (GeneratePassword: alphanumeric only,
 * so they can be turned into SCRAM verifiers). host etc. are not written (same database as the main connection).
 */
export const RolesOfCreateRoles = (specs: CreateRoleSpec[]): Record<string, { user: string, password: string }> =>
    Object.fromEntries(specs.map(s => [s.pg_role, { user: LoginRoleNameOf(s.pg_role), password: GeneratePassword() }]))

/** Quotes an identifier (same as pg's escapeIdentifier). Names have already passed IsCreatableRoleName */
const ident = (name: string): string => `"${name.replace(/"/g, "\"\"")}"`

/**
 * SECURITY (privileges): GRANT that makes kazamap's connecting user (the API's app user, tile-server's connecting user) a member of
 * the pg_role. kazamap only switches with SET ROLE, so on PG16+ the privileges are not inherited (WITH INHERIT FALSE, SET TRUE).
 * On 15 and older it is a plain GRANT (inheritance depends on the role's INHERIT attribute).
 * The SQL run for the bundled database and the missing GRANTs shown to the DBA for an existing database use the same form.
 */
export const MembershipGrantSql = (pgRole: string, user: string, pg16: boolean): string =>
    `GRANT ${ident(pgRole)} TO ${ident(user)}${pg16 ? " WITH INHERIT FALSE, SET TRUE" : ""}`

/** Quotes an identifier (a " inside is doubled) */
export const QuoteRoleIdent = (name: string): string => ident(name)

/** SECURITY (privileges): attributes of created roles. When changing: never add superuser, CREATEROLE or BYPASSRLS */
export const SAFE_ATTRIBUTES = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"

/**
 * Table privileges for writer roles. On PG17+ MAINTAIN too, so non-owners can REFRESH the _live materialized view
 * (needed to edit and append to append tables). On PG16 and older only the owner can REFRESH.
 */
export const WriterTablePrivileges = (pg17: boolean): string => `SELECT, INSERT, UPDATE, DELETE${pg17 ? ", MAINTAIN" : ""}`

/** Sequence privileges for writer roles */
export const WRITER_SEQUENCE_PRIVILEGES = "USAGE, SELECT, UPDATE"

/** One statement of CreateRolesSql. kind lets the runner (InitialDB) handle "already exists" differently */
export type CreateRolesStatement =
    | { kind: "pg_role", role: string, sql: string }
    | { kind: "login", role: string, pgRole: string, sql: string }
    | { kind: "grant", sql: string }

/**
 * Steps 1 and 2 of CreateRolesSql (creating the roles and the app user's membership). The switch from simple to strict mode uses
 * the same statements, replacing only the data schema part with StrictDataGrantSql.
 */
export const CreateRoleStatements = (
    specs: CreateRoleSpec[],
    { user, pg16 }: { user: string, pg16: boolean },
    password: (login: string) => string,
): CreateRolesStatement[] => {
    const out: CreateRolesStatement[] = []
    for (const s of specs) {
        const login = LoginRoleNameOf(s.pg_role)
        out.push({ kind: "pg_role", role: s.pg_role, sql: `CREATE ROLE ${ident(s.pg_role)} NOLOGIN ${SAFE_ATTRIBUTES}` })
        out.push({ kind: "login", role: login, pgRole: s.pg_role, sql: `CREATE ROLE ${ident(login)} LOGIN ${SAFE_ATTRIBUTES} IN ROLE ${ident(s.pg_role)} PASSWORD ${password(login)}` })
    }
    for (const s of specs) {
        out.push({ kind: "grant", sql: MembershipGrantSql(s.pg_role, user, pg16) })
    }
    return out
}

/**
 * SECURITY (privileges, role creation): SQL run as the admin user (same form as the existing-database guide):
 * 1. The pg_role (NOLOGIN) and its login role (LOGIN, member of that pg_role only). password is the value written to the login role's
 *    PASSWORD (an SQL literal: the runner passes the SCRAM verifier, the confirmation screen a redacted value).
 * 2. The app user (kazamap's connecting user) becomes a member of the pg_role (it does SET ROLE to REFRESH imported tables and
 *    DROP cache tables). On PG16+ INHERIT FALSE (it does not normally hold the pg_role's privileges) and SET TRUE.
 * 3. The data schema (owned by the admin user): read gets USAGE, write gets USAGE and CREATE. Tables created by a write role grant
 *    SELECT to read roles and SELECT, INSERT, UPDATE, DELETE (plus MAINTAIN on PG17+) to the other write roles; sequences grant
 *    USAGE, SELECT, UPDATE (ALTER DEFAULT PRIVILEGES). Without MAINTAIN, a write role that is not the owner cannot REFRESH an append
 *    table's _live and editing or appending fails with 403. Without the sequence grants, INSERT into serial columns fails.
 * GRANTs on the cache schema (kazamap_tile_cache) come after tile-server's initialization (CacheGrantSql).
 */
export const CreateRolesSql = (
    specs: CreateRoleSpec[],
    { user, adminUser, pg16, pg17 = false }: { user: string, adminUser: string, pg16: boolean, pg17?: boolean },
    password: (login: string) => string,
): CreateRolesStatement[] => {
    const out = CreateRoleStatements(specs, { user, pg16 }, password)
    const schema = ident(STRICT_DATA_SCHEMA)
    out.push({ kind: "grant", sql: `CREATE SCHEMA IF NOT EXISTS ${schema} AUTHORIZATION ${ident(adminUser)}` })
    const readers = specs.filter(s => s.access === "read").map(s => s.pg_role)
    const writers = specs.filter(s => s.access === "write").map(s => s.pg_role)
    if (readers.length) { out.push({ kind: "grant", sql: `GRANT USAGE ON SCHEMA ${schema} TO ${readers.map(ident).join(", ")}` }) }
    if (writers.length) { out.push({ kind: "grant", sql: `GRANT USAGE, CREATE ON SCHEMA ${schema} TO ${writers.map(ident).join(", ")}` }) }
    for (const w of writers) {
        if (readers.length) {
            out.push({ kind: "grant", sql: `ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(w)} IN SCHEMA ${schema} GRANT SELECT ON TABLES TO ${readers.map(ident).join(", ")}` })
        }
        const others = writers.filter(o => o !== w)
        if (others.length) {
            out.push({ kind: "grant", sql: `ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(w)} IN SCHEMA ${schema} GRANT ${WriterTablePrivileges(pg17)} ON TABLES TO ${others.map(ident).join(", ")}` })
            out.push({ kind: "grant", sql: `ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(w)} IN SCHEMA ${schema} GRANT ${WRITER_SEQUENCE_PRIVILEGES} ON SEQUENCES TO ${others.map(ident).join(", ")}` })
        }
    }
    return out
}

/**
 * SECURITY (privileges): SQL run after tile-server's initialization. Grants USAGE and CREATE on the cache schema to the pg_roles
 * (tile-server creates cache tables as the user's pg_role). Nothing is granted on kazamap_tile (the system schema).
 * If tile-server's connecting user differs from the API's, it becomes a member of the pg_roles.
 */
export const CacheGrantSql = (
    specs: CreateRoleSpec[],
    { cacheSchema, tileUser, apiUser, pg16 }: { cacheSchema: string, tileUser?: string, apiUser: string, pg16: boolean },
): string[] => {
    const roles = specs.map(s => ident(s.pg_role)).join(", ")
    const out = [`GRANT USAGE, CREATE ON SCHEMA ${ident(cacheSchema)} TO ${roles}`]
    if (tileUser && tileUser !== apiUser) {
        for (const s of specs) { out.push(MembershipGrantSql(s.pg_role, tileUser, pg16)) }
    }
    return out
}
