import { AnyObject } from "kazamap-shared/types"
import _ from "ansuko"
import pg from "pg"
import { Rows } from "kazamap-shared/helpers/db"
import { RoleLoginProblems } from "kazamap-shared/helpers/role_check"
import { ReadSqlModeInput } from "kazamap-shared/setup/sql_mode"
import { MembershipGrantSql, QuoteRoleIdent } from "kazamap-shared/setup/create_roles"
import { InspectStrictResult, InspectStrictRole } from "kazamap-shared/types/setup"
import { IsPg16, LoginConnectionOf, TestDBConnection } from "./db"
import { TileCacheSchema } from "@src/manager/tile_schemas"
import { TileCacheSchemaName } from "kazamap-shared/helpers/schema_acl"
import { SameDbTarget } from "./tile_server"

// Role checks for using an existing database in strict mode. Run by POST /setup/inspect_db ("Check connection" on the db form).
// kazamap does not create roles or run GRANTs on an existing database (it does not change the user's database). It checks the following,
// and returns what is missing as warnings plus GRANT SQL for the DBA to run:
// - Whether each login connection can connect (same targets as CheckDB)
// - Whether the roles exist, and whether each login role has LOGIN and is a member of its pg_role
// - Whether the app user and tile-server's connection user (when it connects to the same database as another user) can SET ROLE to the pg_role
// - Whether the pg_role has USAGE and CREATE on the cache schema (kazamap_tile_cache; tile-server creates cache tables as the user's pg_role)
//   If tile-server uses another database, these two (tile-server's connection user, the cache schema) are not checked
//   (this connection is to the API's database; tile-server's startup warnings cover them)
// - RoleLoginProblems (the same check as WarnRoleLogins at startup)
// SECURITY (privileges, role checks): role checks and GRANT SQL need human review.
// When changing: never run the GRANTs here; only return them.

/** The db of the screen's tile_server section (inspect_db's tile_db; only the target, the connection user and the system schema) */
export type InspectTileDb = { host?: string, port?: number, database?: string, user?: string, system_schema?: string }

/**
 * Whether tile-server's connection user and cache schema are checked on this database (the API's). Without tile_db, or without a target in it,
 * it is the same as the API's db. For the same database: the connection user (only when it differs from the app user) and the cache schema name
 * (tile_db's system_schema + _cache; otherwise the received name or env). For another database (including another database in the same
 * cluster, since the cache schema is per database): otherDb.
 */
const tileTarget = (config: AnyObject, tileDb: InspectTileDb | undefined): { otherDb: true } | { otherDb: false, user?: string, cacheSchema: string } => {
    const target = { host: tileDb?.host || config.host, port: tileDb?.port ?? (tileDb?.host ? undefined : config.port), database: tileDb?.database || config.database }
    if (!SameDbTarget(target, config)) { return { otherDb: true } }
    const user = tileDb?.user && tileDb.user !== config.user ? tileDb.user : undefined
    const systemSchema = _.trim(tileDb?.system_schema)
    return { otherDb: false, user, cacheSchema: systemSchema ? TileCacheSchemaName(systemSchema) : TileCacheSchema() }
}

/**
 * SECURITY (privileges, SQL): checks the roles when the db settings are strict mode on an existing database (sql_mode: strict with roles,
 * no create_roles). Otherwise undefined (errors in the shape of roles are returned by valid_db and the check step).
 * client is the admin user's connection from inspect_db (read only, search_path pg_catalog).
 * tileDb is the db of the screen's tile_server section (when omitted, the API's db is reused: same database, the app user).
 */
export const InspectStrictRoles = async (
    client: pg.Client, config: AnyObject, { tileDb }: { tileDb?: InspectTileDb } = {},
): Promise<InspectStrictResult | undefined> => {
    if (!_.isNil(config.create_roles)) { return undefined }
    const sqlMode = ReadSqlModeInput(config)
    if (typeof sqlMode === "string" || !sqlMode.roles) { return undefined }

    const entries = Object.entries(sqlMode.roles)
    const pairs = entries.map(([pgRole, rc]) => ({ pgRole, user: (rc.user as string | undefined) ?? pgRole }))
    const appUser = config.user as string
    const tileOn = tileTarget(config, tileDb)
    const tile = tileOn.otherDb ? undefined : tileOn.user
    // For another database the cache schema is not checked (NULL is passed to the SQL below, so cache is NULL)
    const cacheSchema = tileOn.otherDb ? null : tileOn.cacheSchema
    const pg16 = await IsPg16(client)

    // Login connections, in parallel (unreachable ones give up after 5 s). Passwords are never logged
    const connects = await Promise.all(entries.map(async ([pgRole, rc]) => {
        const option = LoginConnectionOf(config, pgRole, rc)
        try {
            await TestDBConnection(option)
            return true
        } catch (e) {
            console.warn("SETUP", "Inspect DB: cannot connect with the login role of a pg_role", _.jsonStringify({ pg_role: pgRole, user: option.user }), (e as Error)?.message)
            return false
        }
    }))

    // The catalog is read on this connection's (the admin user's) cluster. Roles belong to the cluster, so this holds even when a roles host
    // is a read replica or pgbouncer. pg_has_role and has_schema_privilege error on unknown role names, so roles are joined by oid
    // and missing ones become NULL. The two arrays are zipped with ROWS FROM (multi-argument unnest is special FROM syntax and cannot be
    // schema-qualified). SET ROLE ability is checked with 'SET' on PG16+ (memberships with SET FALSE do not count) and 'MEMBER' before
    // (same as tile-server's setRolePrivilege)
    const rows = await Rows<{
        pg_role: string, user: string, pg_role_exists: boolean, user_exists: boolean, can_login: boolean | null,
        login_member: boolean | null, app_member: boolean | null, tile_member: boolean | null, cache: boolean | null, cache_exists: boolean,
    }>(
        `SELECT x.pg_role::text AS pg_role, x.login::text AS user,
                pr.oid IS NOT NULL AS pg_role_exists,
                lr.oid IS NOT NULL AS user_exists,
                lr.rolcanlogin AS can_login,
                CASE WHEN pr.oid IS NULL OR lr.oid IS NULL THEN NULL ELSE pg_catalog.pg_has_role(lr.oid, pr.oid, 'MEMBER') END AS login_member,
                CASE WHEN pr.oid IS NULL OR ur.oid IS NULL THEN NULL ELSE pg_catalog.pg_has_role(ur.oid, pr.oid, $5::text) END AS app_member,
                CASE WHEN $4::name IS NULL OR pr.oid IS NULL OR tr.oid IS NULL THEN NULL ELSE pg_catalog.pg_has_role(tr.oid, pr.oid, $5::text) END AS tile_member,
                CASE WHEN pr.oid IS NULL OR n.oid IS NULL THEN NULL
                     ELSE pg_catalog.has_schema_privilege(pr.oid, n.oid, 'USAGE') AND pg_catalog.has_schema_privilege(pr.oid, n.oid, 'CREATE') END AS cache,
                n.oid IS NOT NULL AS cache_exists
           FROM ROWS FROM (pg_catalog.unnest($1::name[]), pg_catalog.unnest($2::name[])) WITH ORDINALITY AS x(pg_role, login, i)
           LEFT JOIN pg_catalog.pg_roles pr ON pr.rolname OPERATOR(pg_catalog.=) x.pg_role
           LEFT JOIN pg_catalog.pg_roles lr ON lr.rolname OPERATOR(pg_catalog.=) x.login
           LEFT JOIN pg_catalog.pg_roles ur ON ur.rolname OPERATOR(pg_catalog.=) $3::name
           LEFT JOIN pg_catalog.pg_roles tr ON tr.rolname OPERATOR(pg_catalog.=) $4::name
           LEFT JOIN pg_catalog.pg_namespace n ON n.nspname OPERATOR(pg_catalog.=) $6::name
          ORDER BY x.i`,
        [pairs.map(p => p.pgRole), pairs.map(p => p.user), appUser, tile ?? null, pg16 ? "SET" : "MEMBER", cacheSchema], client,
    ) ?? []

    const roles: InspectStrictRole[] = rows.map((r, i) => ({
        pg_role: r.pg_role,
        user: r.user,
        connect: connects[i],
        pg_role_exists: r.pg_role_exists,
        user_exists: r.user_exists,
        can_login: r.can_login,
        login_member: r.login_member,
        app_member: r.app_member,
        tile_member: r.tile_member,
        cache: cacheSchema ? r.cache : null,
    }))

    // Missing GRANTs. If a role does not exist yet, they are listed to run after it is created (no CREATE SQL is given: the DBA decides
    // passwords and attributes). Also listed when the app user does not exist yet (the setup creates it; run them after the setup)
    const grants: string[] = []
    for (const r of roles) {
        if (r.user !== r.pg_role && r.login_member !== true) { grants.push(`GRANT ${QuoteRoleIdent(r.pg_role)} TO ${QuoteRoleIdent(r.user)}`) }
    }
    for (const r of roles) {
        if (r.app_member !== true) { grants.push(MembershipGrantSql(r.pg_role, appUser, pg16)) }
    }
    if (tile) {
        for (const r of roles) {
            if (r.tile_member !== true) { grants.push(MembershipGrantSql(r.pg_role, tile, pg16)) }
        }
    }
    // One statement per role (combined, a single missing role would make the whole statement fail)
    if (cacheSchema) {
        for (const r of roles) {
            if (r.cache !== true) { grants.push(`GRANT USAGE, CREATE ON SCHEMA ${QuoteRoleIdent(cacheSchema)} TO ${QuoteRoleIdent(r.pg_role)}`) }
        }
    }

    // kazamap's connection user is the app user (not SESSION_USER of the admin connection). Missing roles drop out of this check (exists reports them)
    const problems = await RoleLoginProblems(pairs, { systemSchema: _.trim(config.system_schema as string ?? ""), client, connectionUser: appUser })

    return { roles, problems, grants: _.uniq(grants), cache_schema: cacheSchema ? { name: cacheSchema, exists: !!rows[0]?.cache_exists } : null }
}
