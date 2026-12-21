import _ from "ansuko"
import { First, GetSqlMode, GetSystemSchemaName, HasRenderConnection, pgClient, RenderConnectionUser, RoleConnectionUsers, Rows, ValidConfig } from "./db"

/**
 * SECURITY (role switching): strict mode relies on this: even if user code switches back with set_config('role', ...),
 * the furthest it can get is the login role.
 * At startup, reads roles in db.yaml and warns with [SECURITY] when that is broken (only warns; startup goes on):
 * - a login role is a member of a role other than its pg_role (it can switch to that role)
 * - one login role is shared by several pg_roles (it can switch to the other pg_roles)
 * - a login role is kazamap's own connection user (switching back lands on the connection role)
 * - a login role or pg_role is a superuser, has CREATEROLE (up to PG15 it can grant itself almost any role) or BYPASSRLS
 * - following memberships, a login role can reach kazamap's connection user, the owner of kazamap's schema, the database owner,
 *   or a dangerous predefined role
 * Also warns on versions without the fix for CVE-2024-0985 (REFRESH MATERIALIZED VIEW CONCURRENTLY drops privileges late):
 * kazamap refreshes materialized views with the user's role, so an unfixed server is a way around the role switch.
 * name is the log heading (api / tile-server).
 * When changing: keep these checks in sync with RoleLoginProblems, which setup uses too.
 */
export const WarnRoleLogins = async (name: string): Promise<void> => {
    if (!ValidConfig() || GetSqlMode() !== "strict") { return }
    const version = Number((await _.swallow(() => First<{ v: string }>("SELECT pg_catalog.current_setting('server_version_num') AS v")))?.v ?? 0)
    if (version && cve20240985(version)) {
        console.warn("[SECURITY]", `${name}: PostgreSQL ${version} has CVE-2024-0985 (REFRESH MATERIALIZED VIEW CONCURRENTLY drops privileges late). `
            + "In strict mode, user code in a materialized view can then run with kazamap's role. Update to 16.2, 15.6, 14.11, 13.14, 12.18 or later.")
    }
    const problems = await RoleLoginProblems(RoleConnectionUsers(), { systemSchema: _.swallow(() => GetSystemSchemaName()) ?? "" })
    if (_.isEmpty(problems)) { return }
    console.warn("[SECURITY]", `${name}: strict mode relies on each login role (db.yaml roles) reaching only its own pg_role. ${problems.join("; ")}. `
        + "User code can switch back to the login role, so fix these.")
}

/**
 * The check behind WarnRoleLogins. Returns messages for each way pairs (pg_role and login role) break the assumption; empty if none.
 * Separate so that the startup warning and setup use the same check. With client, reads on that connection (setup's admin user
 * connection, or inside a golden test transaction). "kazamap's connection user" is connectionUser (the app user in setup;
 * otherwise SESSION_USER of the connection). systemSchema is kazamap's schema (to see whether its owner can be reached).
 */
export const RoleLoginProblems = async (
    pairs: { pgRole: string, user: string }[],
    { systemSchema, client, connectionUser }: { systemSchema: string, client?: pgClient, connectionUser?: string },
): Promise<string[]> => {
    if (_.isEmpty(pairs)) { return [] }
    const me = connectionUser ?? (await _.swallow(() => First<{ user: string }>("SELECT SESSION_USER AS user", [], client)))?.user
    const users = _.uniq(pairs.map(p => p.user))
    // Attributes are checked on both the login role and the pg_roles it can switch to:
    // if a pg_role is SUPERUSER, the login role becomes superuser through set_config('role', ...)
    const names = _.uniq([...users, ...pairs.map(p => p.pgRole)])
    const attrs = await _.swallow(() => Rows<{ name: string, super: boolean, createrole: boolean, bypassrls: boolean }>(`
        SELECT r.rolname::text AS name, r.rolsuper AS super, r.rolcreaterole AS createrole, r.rolbypassrls AS bypassrls
          FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) ANY ($1::name[])`, [names], client)) ?? []
    // Candidates the login role can reach (kind is used to filter in JS). Includes superuser, CREATEROLE and BYPASSRLS roles and
    // other pg_roles, so indirect paths (login role -> pg_role -> a NOLOGIN superuser role, or to another pg_role) are caught.
    const rows = await roleReaches(users, _.uniq(pairs.map(p => p.pgRole)), { systemSchema, client, connectionUser })
    // Memberships between pg_roles (stacking, such as editor being a member of viewer). A pg_role reachable from the login role's own
    // pg_role is within that pg_role's privileges, so it does not count as "can switch to another pg_role"
    // (otherwise layered setups would get an unfixable warning on every start).
    const pgRoles = _.uniq(pairs.map(p => p.pgRole))
    const within = await _.swallow(() => Rows<{ src: string, dst: string }>(`
        SELECT a.rolname::text AS src, b.rolname::text AS dst
          FROM pg_catalog.pg_roles a JOIN pg_catalog.pg_roles b ON a.oid OPERATOR(pg_catalog.<>) b.oid AND pg_catalog.pg_has_role(a.oid, b.oid, 'MEMBER')
         WHERE a.rolname OPERATOR(pg_catalog.=) ANY ($1::name[]) AND b.rolname OPERATOR(pg_catalog.=) ANY ($1::name[])`, [pgRoles], client)) ?? []
    const problems: string[] = []
    for (const [user, ofUser] of Object.entries(_.groupBy(pairs, p => p.user))) {
        if (ofUser.length > 1) { problems.push(`login role "${user}" is shared by pg_roles ${ofUser.map(p => `"${p.pgRole}"`).join(", ")}`) }
        if (me && user === me) { problems.push(`login role "${user}" is kazamap's own connection user`) }
        const allowed = ofUser.map(p => p.pgRole)
        for (const a of attrs.filter(a => a.name === user || allowed.includes(a.name))) {
            const who = a.name === user ? `login role "${user}"` : `pg_role "${a.name}" (reachable from login role "${user}")`
            if (a.super) { problems.push(`${who} is a superuser`) }
            if (a.createrole) { problems.push(`${who} has CREATEROLE`) }
            if (a.bypassrls) { problems.push(`${who} has BYPASSRLS`) }
        }
        const row = rows.find(r => r.user === user)
        if (!row) { continue }
        const extra = row.memberships.filter(m => !allowed.includes(m))
        // If the login role is the pg_role itself (user omitted), the pg_role's own memberships are within its privileges and not counted
        if (!allowed.includes(user) && !_.isEmpty(extra)) {
            problems.push(`login role "${user}" is also a member of ${extra.map(m => `"${m}"`).join(", ")} (it should be a member of its pg_role only)`)
        }
        // Whether, following memberships (indirect ones too, and also when the login role is the pg_role itself), it can reach
        // kazamap's connection user, the owner of kazamap's schema, the database owner, a dangerous predefined role,
        // a superuser-like role or another pg_role. A superuser login role gets only the attribute warning: it can reach anything.
        const viaOwn = within.filter(w => allowed.includes(w.src)).map(w => w.dst)
        const found = row.super ? [] : row.reaches.filter(r => reachIsProblem(r, user, allowed, viaOwn))
        // A role that matches several reasons is listed once, with the reasons together
        const reaches = reachList(found)
        if (!_.isEmpty(reaches)) { problems.push(`login role "${user}" can act as ${reaches.join(", ")}`) }
    }
    return problems
}

interface RoleReach { user: string, super: boolean, memberships: string[], reaches: { t: string, kind: ReachKind }[] }

/**
 * For each of users (login roles): direct memberships, and the roles worth reporting among those reachable through memberships
 * (kind is used to filter in JS): this connection's user, the owner of kazamap's schema, the database owner, dangerous predefined roles,
 * superuser / CREATEROLE / BYPASSRLS roles, and pgRoles.
 * Empty if it cannot be read. Shared by WarnRoleLogins and WarnRenderUser.
 */
const roleReaches = async (
    users: string[], pgRoles: string[], { systemSchema, client, connectionUser }: { systemSchema?: string, client?: pgClient, connectionUser?: string } = {},
): Promise<RoleReach[]> =>
    await _.swallow(() => Rows<RoleReach>(`
        WITH targets AS (
            SELECT COALESCE($5::name, SESSION_USER::name) AS t, 'connection' AS kind
            UNION ALL
            SELECT pg_catalog.pg_get_userbyid(n.nspowner), 'schema_owner' FROM pg_catalog.pg_namespace n WHERE n.nspname OPERATOR(pg_catalog.=) $2::name
            UNION ALL
            SELECT pg_catalog.pg_get_userbyid(d.datdba), 'database_owner' FROM pg_catalog.pg_database d WHERE d.datname OPERATOR(pg_catalog.=) pg_catalog.current_database()
            UNION ALL
            SELECT x, 'predefined' FROM pg_catalog.unnest($3::name[]) x
            UNION ALL
            SELECT a.rolname, 'privileged' FROM pg_catalog.pg_roles a WHERE a.rolsuper OR a.rolcreaterole OR a.rolbypassrls
            UNION ALL
            SELECT x, 'pg_role' FROM pg_catalog.unnest($4::name[]) x
        )
        SELECT r.rolname::text AS user, r.rolsuper AS super,
               ARRAY(SELECT pg_catalog.pg_get_userbyid(m.roleid)::text FROM pg_catalog.pg_auth_members m
                      WHERE m.member OPERATOR(pg_catalog.=) r.oid ORDER BY 1) AS memberships,
               COALESCE((SELECT pg_catalog.jsonb_agg(DISTINCT pg_catalog.jsonb_build_object('t', t.t::text, 'kind', t.kind))
                           FROM targets t JOIN pg_catalog.pg_roles tr ON tr.rolname OPERATOR(pg_catalog.=) t.t
                          WHERE pg_catalog.pg_has_role(r.oid, tr.oid, 'MEMBER')), '[]'::jsonb) AS reaches
          FROM pg_catalog.pg_roles r
         WHERE r.rolname OPERATOR(pg_catalog.=) ANY ($1::name[])`,
        [users, systemSchema ?? _.swallow(() => GetSystemSchemaName()) ?? "", DANGEROUS_PREDEFINED_ROLES, pgRoles, connectionUser ?? null], client)) ?? []

/** Reachable roles as messages, one per role (a role matching several reasons appears once) */
const reachList = (found: { t: string, kind: ReachKind }[]): string[] =>
    Object.entries(_.groupBy(found, r => r.t)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([t, rs]) => `"${t}" (${_.uniq(rs.map(r => REACH_LABELS[r.kind])).sort().join(", ")})`)

/**
 * SECURITY (role switching): tile-server's render user (render in db.yaml) relies on this: even if user code switches back with
 * set_config('role', ...), it lands on a render user that owns nothing.
 * At startup in simple mode with a render user, warns with [SECURITY] when that is broken (only warns; nothing is shown
 * without a render user or in strict mode):
 * - `render` has no user (an empty key too; user SQL then runs as the connection user, unprotected), or the render user's role is missing
 * - the render user is kazamap's own connection user, a superuser, or has CREATEROLE or BYPASSRLS
 * - following memberships, the render user can reach kazamap's connection user, the owner of kazamap's schema, the database owner,
 *   a dangerous predefined role or a superuser-like role.
 *   This always fires when, with a single user, kazamap_app was granted to the render user for layers of users without a role.
 *   It is not a false alarm: that setup gives no protection. The advice is to revoke it; those layers then run on tile-server's
 *   connection as before, and layers of users with a pg_role are protected.
 * - the render user has USAGE or CREATE on kazamap's schema (also through a GRANT to PUBLIC or an INHERIT membership)
 * The layers' pg_roles are not listed (reaching them is the render user's job). Whether it can reach a layer's pg_role, and the
 * dedicated cache schema, are checked on the tile-server side (db_startup.ts).
 * name is the log heading. Returns the render user's name when the setup uses one (the one warned about).
 */
export const WarnRenderUser = async (name: string): Promise<string | null> => {
    if (!ValidConfig() || GetSqlMode() === "strict" || !HasRenderConnection()) { return null }
    const user = RenderConnectionUser()
    if (!user) {
        console.warn("[SECURITY]", `${name}: db.yaml render has no user. User SQL runs on ${name}'s own connection as before (the render user does not protect anything) until you set render.user.`)
        return null
    }
    const me = (await _.swallow(() => First<{ user: string }>("SELECT SESSION_USER AS user")))?.user
    if (!me) { return null }
    const row = (await roleReaches([user], [])).find(r => r.user === user)
    if (!row) {
        console.warn("[CONFIG]", `${name}: the render user "${user}" (db.yaml render) was not found in pg_roles of kazamap's database server.`)
        return user
    }
    const attr = await _.swallow(() => First<{ createrole: boolean, bypassrls: boolean, usage: boolean | null, create: boolean | null }>(`
        SELECT r.rolcreaterole AS createrole, r.rolbypassrls AS bypassrls,
               pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE') AS usage, pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE') AS create
          FROM pg_catalog.pg_roles r LEFT JOIN pg_catalog.pg_namespace n ON n.nspname OPERATOR(pg_catalog.=) $2::name
         WHERE r.rolname OPERATOR(pg_catalog.=) $1::name`, [user, _.swallow(() => GetSystemSchemaName()) ?? ""]))
    const problems: string[] = []
    if (user === me) { problems.push(`it is kazamap's own connection user`) }
    if (row.super) { problems.push("it is a superuser") }
    if (attr?.createrole) { problems.push("it has CREATEROLE") }
    if (attr?.bypassrls) { problems.push("it has BYPASSRLS") }
    // The render user itself is the owner of kazamap's schema or the database owner (it is excluded from the reach list below)
    if (row.reaches.some(r => r.t === user && r.kind === "schema_owner")) { problems.push("it is the owner of kazamap's schema") }
    if (row.reaches.some(r => r.t === user && r.kind === "database_owner")) { problems.push("it is the database owner") }
    // A superuser can reach anything, so nothing is listed. The user itself is not counted (attributes, connection user and owner are reported above)
    const found = row.super ? [] : row.reaches.filter(r => r.t !== user)
    const reaches = reachList(found)
    if (!_.isEmpty(reaches)) { problems.push(`it can act as ${reaches.join(", ")}`) }
    const privileges = _.compact([attr?.usage && "USAGE", attr?.create && "CREATE"])
    if (!_.isEmpty(privileges)) { problems.push(`it has ${privileges.join(" and ")} on kazamap's schema "${_.swallow(() => GetSystemSchemaName()) ?? ""}"`) }
    if (!_.isEmpty(problems)) {
        console.warn("[SECURITY]", `${name}: the render user "${user}" (db.yaml render) should own nothing and reach only the pg_roles of layers, but ${problems.join("; ")}. `
            + "User code can switch back to the render user, so the render user does not protect what it reaches."
            // Single-user setup where the API's connection user (= tile-server's connection user) was granted for layers of users without a role
            + (found.some(r => ["connection", "schema_owner"].includes(r.kind))
                ? " If that membership is for layers of users without a role (the app user is tile-server's connection user), "
                + "revoke it: those layers then run on tile-server's own connection as before, and layers of users with a role are protected. "
                + "To protect those layers too, connect tile-server as its own user (docs/guide/existing-db.md §3.2) or give every user a role."
                : ""))
    }
    return user
}

type ReachKind = "connection" | "schema_owner" | "database_owner" | "predefined" | "privileged" | "pg_role"

const REACH_LABELS: Record<ReachKind, string> = {
    connection: "kazamap's connection user",
    schema_owner: "the owner of kazamap's schema",
    database_owner: "the database owner",
    predefined: "a predefined role",
    privileged: "a superuser, CREATEROLE or BYPASSRLS role",
    pg_role: "another pg_role",
}

/**
 * Which reachable roles to report. The login role itself and its own pg_roles are not counted as database owner,
 * as privileged (attributes are reported via attrs) or as a pg_role. The owner of kazamap's schema and dangerous predefined roles
 * are reported even when they are its own pg_role.
 * - connection user: not counted only when it is the login role itself (reported separately). If a pg_role is the connection user
 *   and the login role is a different role, it is reported.
 * - other pg_roles: those reachable from its own pg_role (viaOwn) are not counted either.
 */
const reachIsProblem = (r: { t: string, kind: ReachKind }, user: string, allowed: string[], viaOwn: string[]): boolean => {
    if (r.kind === "connection") { return r.t !== user }
    if (r.kind === "pg_role") { return r.t !== user && !allowed.includes(r.t) && !viaOwn.includes(r.t) }
    if (["database_owner", "privileged"].includes(r.kind)) { return r.t !== user && !allowed.includes(r.t) }
    return true
}

/** Predefined roles a login role must not reach (they read or write everyone's tables, or touch the server's files and programs) */
const DANGEROUS_PREDEFINED_ROLES = ["pg_read_all_data", "pg_write_all_data", "pg_execute_server_program", "pg_read_server_files", "pg_write_server_files"]

/** Whether the version lacks the CVE-2024-0985 fix (fixed in 16.2, 15.6, 14.11, 13.14, 12.18; earlier 12 to 16, and anything before 12) */
const cve20240985 = (v: number): boolean => {
    const major = Math.floor(v / 10000)
    const minor = v % 10000
    const fixed: Record<number, number> = { 12: 18, 13: 14, 14: 11, 15: 6, 16: 2 }
    return major in fixed ? minor < fixed[major] : major < 12
}
