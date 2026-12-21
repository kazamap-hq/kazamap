import { GetSqlMode, RoleSystemClient, RollbackAndRelease } from "kazamap-shared/helpers/db"
import pg from "pg"

// SECURITY (role switching): in strict mode, work that touches users' tables runs on the pg_role's login connection.
// With SET LOCAL ROLE on the kazamap_app connection, user code (triggers, functions in views, RLS policies, DEFAULT / CHECK, domains,
// casts) can go back to kazamap_app with set_config('role', 'none', true), and from there to any other pg_role kazamap_app is a member
// of. On a login connection, going back lands on the login role itself. Metadata (tables_info) is still read and written on the
// kazamap_app connection.
// Inside the login connection it switches to the pg_role (same as withReadRole in tile-server). Visibility and write checks
// (read_roles in tables_info, VISIBLE_TABLES_SQL) use the pg_role's privileges, so reading and writing with the login role's privileges
// (a member of the pg_role) would not match. In particular, objects it creates (import tables, _live) would be owned by the login role,
// and the pg_role could not see or REFRESH them.
// User code can go back to the login role with set_config('role', 'none', true), but that is the boundary (the login role is a member
// of its pg_role only).

/**
 * Strict mode, and roles in db.yaml has no connection settings for the pg_role (403 role_not_configured; never falls back to simple
 * mode's SET ROLE). Also thrown for strict mode without a current role (403 role_required); the receiver returns reason as is.
 */
export class RoleNotConfiguredError extends Error {
    readonly statusCode = 403
    constructor(public pgRole: string | null, readonly reason: "role_not_configured" | "role_required" = "role_not_configured") {
        super(reason === "role_required"
            ? "strict mode needs a current role to use users' tables (choose a role)"
            : `no login connection is configured for the DB role "${pgRole}"`)
    }
}

/**
 * SECURITY (authorization): in strict mode, no current role means 403 role_required. Treating "no pg_role" as kazamap_app's privileges
 * would let an admin who merely opens a view a user planted run that code as kazamap_app (which can write users and map_configs),
 * breaking strict mode's boundary. So in strict mode even admins must choose a role to use users' tables, maps, queries and imports.
 * Simple mode is unchanged (kazamap_app when there is no role). Call at the entry of every path that touches users' tables
 * (WithUserTable, adding a geometry, writing imports, reading reference data, the role handed to tile-server).
 */
export const RequireStrictRole = (pgRole: string | null | undefined) => {
    if (!pgRole && GetSqlMode() === "strict") { throw new RoleNotConfiguredError(null, "role_required") }
}

/** Whether strict mode has no current role (for entry points that do not throw) */
export const StrictRoleMissing = (pgRole: string | null | undefined): boolean => !pgRole && GetSqlMode() === "strict"

/**
 * A regular user (role = user) with usable roles but no current role (two or more, no default, not chosen yet; with exactly one,
 * EffectiveRole picks it). Even in simple mode this does not fall back to the connection role (kazamap_app).
 * Regular users with no usable roles and admins are unchanged (the connection role in simple mode).
 */
export const RoleUnchosen = (role: string | null | undefined, pgRole: string | null | undefined, pgRoles: string[] | null | undefined): boolean =>
    role === "user" && !pgRole && (pgRoles?.length ?? 0) > 0

/**
 * SECURITY (authorization): whether the requester (session, or the API key's owner) has no current role and so cannot use users' tables
 * (403 role_required): strict mode without a role (StrictRoleMissing), or, even in simple mode, a regular user who has not chosen one
 * (RoleUnchosen). Workers that run with a recorded role (imports, exports, scheduled imports) do not know the person, so this is checked
 * at the entry points that register them (POST /imports, schedules, exports).
 */
export const RoleMissingFor = (who: { role?: string, pgRole?: string | null, pgRoles?: string[] } | null | undefined): boolean =>
    StrictRoleMissing(who?.pgRole) || RoleUnchosen(who?.role, who?.pgRole, who?.pgRoles)

/**
 * SECURITY (authorization): whether to hide the user database's metadata (table list, details, metadata history, REFRESH status, scans,
 * schemas one can create in) from a regular user without a current role (RoleMissingFor). Without a role, the visible-table SQL
 * (VISIBLE_TABLES_SQL, PRIVILEGES_SQL) checks with api's connection role, so it would show the names, columns and comments of every table
 * the connection role can read. Admins (including system) may fix metadata without a role, so they are unchanged.
 */
export const HidesUserTables = (who: { role?: string, pgRole?: string | null, pgRoles?: string[] } | null | undefined): boolean =>
    RoleMissingFor(who) && !["system", "admin"].includes(who?.role ?? "")

/**
 * Whether users' tables are touched on the login connection: only in strict mode with a pg_role. Without a pg_role, simple mode stays on
 * the kazamap_app connection ("no pg_role = the connection role's privileges"). Strict mode without a role is stopped earlier with an
 * error by RequireStrictRole at the entry point.
 */
export const UsesRoleLogin = (pgRole: string | null | undefined): pgRole is string => !!pgRole && GetSqlMode() === "strict"

/**
 * The pg_role's login connection (in BEGIN, search_path is only pg_catalog, pg_temp, role already SET LOCAL to pg_role).
 * RoleNotConfiguredError without connection settings. PG's error (42501) if the login role cannot SET ROLE to pg_role.
 */
export const UserRoleClient = async (pgRole: string): Promise<pg.PoolClient> => {
    const client = await RoleSystemClient(pgRole)
    if (!client) { throw new RoleNotConfiguredError(pgRole) }
    try {
        await client.query("SELECT pg_catalog.set_config('role', $1, true)", [pgRole])
    } catch (e) {
        await RollbackAndRelease(client)
        throw e
    }
    return client
}
