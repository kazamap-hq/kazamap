import _ from "ansuko"
import { One } from "kazamap-shared/helpers/db"
import { INVITABLE_ROLES, type InvitableRole } from "kazamap-shared/types/users"
import { getAuthConfig } from "@src/manager/auth_config"
import type { FirstAdminIdentity } from "@src/manager/first_admin"

// Users created in users by automatic provisioning from the IdP (the OIDC callback, the firebase session exchange, Bearer JWTs).
// Kept apart from users.ts (which imports gateway/auth) because gateway/auth.ts uses it too.

/** Maximum number of roles per user (keeps the screen and the session small) */
const PG_ROLES_MAX = 32

/**
 * Reads the allowed role set (pg_roles) and the default role (pg_role) from a body (PUT /users/:uid/pg_roles, POST /users; the audit
 * record reads them the same way). The set is an array of names (up to the PG identifier length and the maximum count; surrounding
 * spaces trimmed and duplicates merged). Unless requireSet, omitting it means only the default role. The default role is a string or
 * null and must be in the set.
 */
export const ReadPgRoleInput = (data: { pg_roles?: unknown, pg_role?: unknown }, { requireSet }: { requireSet: boolean })
    : { roles: string[], defaultRole: string | null } | "invalid_pg_roles" | "pg_role_default_not_in_set" => {
    if (!_.isNil(data.pg_role) && !_.isString(data.pg_role)) { return "invalid_pg_roles" }
    const defaultRole = _.isString(data.pg_role) && data.pg_role.trim() ? data.pg_role.trim() : null
    const v = data.pg_roles
    if (_.isNil(v) && !requireSet) { return { roles: defaultRole ? [defaultRole] : [], defaultRole } }
    if (!Array.isArray(v) || v.length > PG_ROLES_MAX || !v.every(r => _.isString(r) && r.trim() && r.length <= 63)) { return "invalid_pg_roles" }
    const roles = _.uniq((v as string[]).map(r => r.trim()))
    if (defaultRole && !roles.includes(defaultRole)) { return "pg_role_default_not_in_set" }
    return { roles, defaultRole }
}

/**
 * The IdP identity from verified ID token claims (shared by the OIDC callback, the firebase session exchange and Bearer JWTs). null
 * without iss or sub. Non-string claims are not used (inserting them as is would fail and block sign-in). display_name when there is no name.
 */
export const IdentityOf = (claims: Record<string, unknown>): FirstAdminIdentity | null => {
    const text = (v: unknown) => typeof v === "string" && v ? v : undefined
    const iss = text(claims.iss)
    const sub = text(claims.sub)
    if (!iss || !sub) { return null }
    return { iss, sub, email: text(claims.email), name: text(claims.name) ?? text(claims.display_name) }
}

/** Roles of automatically created users (new_user of auth.yaml as read) */
export interface NewUserRoles {
    role: InvitableRole
    roles: string[]
    defaultRole: string | null
}

/**
 * Reads new_user of auth.yaml. When omitted: role user, no pg_role.
 * role is user or admin as for invitations; pg_roles and pg_role are read like ReadPgRoleInput. INVALID_NEW_USER if malformed (whether
 * the roles can actually be used is not checked).
 */
export const ReadNewUser = (v: unknown): NewUserRoles | "INVALID_NEW_USER" => {
    if (_.isNil(v)) { return { role: "user", roles: [], defaultRole: null } }
    if (!_.isPlainObject(v)) { return "INVALID_NEW_USER" }
    const data = v as { role?: unknown, pg_roles?: unknown, pg_role?: unknown }
    const role = _.isNil(data.role) ? "user" : data.role
    if (!INVITABLE_ROLES.includes(role as InvitableRole)) { return "INVALID_NEW_USER" }
    const pg = ReadPgRoleInput(data, { requireSet: false })
    if (_.isString(pg)) { return "INVALID_NEW_USER" }
    return { role: role as InvitableRole, roles: pg.roles, defaultRole: pg.defaultRole }
}

/** new_user of the current auth.yaml (only for oidc and firebase; null otherwise) */
export const NewUserOf = (): NewUserRoles | "INVALID_NEW_USER" | null => {
    const auth = getAuthConfig()
    return auth.type === "oidc" || auth.type === "firebase" ? ReadNewUser(auth.new_user) : null
}

/**
 * Creates an IdP identity that is not in users. role, pg_role and pg_roles come from new_user of auth.yaml (user and none when omitted).
 * SECURITY (authorization): if new_user is malformed, nobody is created (null). Ignoring it and creating anyway would, in simple mode,
 * mean no role = the privileges of kazamap_app, wider than what was written. User management (new_user of GET /users/pg_roles) and
 * the [CONFIG] log show it. Whether the roles can actually be used is not checked.
 */
export const InsertIdpUser = async (who: FirstAdminIdentity): Promise<{ uid: string } & NewUserRoles | null> => {
    const fresh = NewUserOf() ?? ReadNewUser(undefined)
    if (_.isString(fresh)) {
        console.error("[CONFIG]", "new_user in auth.yaml is malformed, so new users are not created (existing users can still log in)")
        return null
    }
    const uid = await One(
        `INSERT INTO $T{users} (provider, subject, email, display_name, role, pg_role, pg_roles)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[]) RETURNING uid`,
        [who.iss, who.sub, who.email ?? null, who.name ?? null, fresh.role, fresh.defaultRole, fresh.roles],
    ) as string
    return uid ? { uid, ...fresh } : null
}
