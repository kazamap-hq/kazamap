import type { UserRole } from "./auth"
import type { PasswordPolicy } from "../auth/password_policy"
import type { ExportAccess } from "./layers"
import type { SqlAccess, SqlMode, SqlWriteAccess } from "./queries"

// Types of user management endpoints (list, invitation, roles, disabling, write and export grants).

/** Roles an admin can choose when creating or inviting a user (the system roles; guest and system are never given to people) */
export const INVITABLE_ROLES = ["user", "admin"] as const satisfies readonly UserRole[]
export type InvitableRole = typeof INVITABLE_ROLES[number]

/**
 * State of one row of the user list.
 * - active: can sign in (password users after they set a password; OIDC, Firebase and local-admin always)
 * - invited: invited (no password yet) and the link is usable
 * - invite_expired: invited, and the link has expired or does not exist (a new one must be issued)
 * - password_change_required: can sign in, but must change the password at the next sign-in (a temporary password, or a reset from the CLI)
 */
export type UserListState = "active" | "invited" | "invite_expired" | "password_change_required"

/** Kind of user. password (type: password), local-admin (break-glass), external (OIDC and Firebase; provider is the issuer and so on) */
export type UserListKind = "password" | "local-admin" | "external"

/** One row of GET /users (properties and password_hash are never returned) */
export interface UserListItem {
    uid: string
    kind: UserListKind
    email: string | null
    display_name: string | null
    role: UserRole
    /** Default role (the active role at sign-in; null if none) */
    pg_role: string | null
    /** Set of roles the user may use (includes the default role; rows from earlier versions are [pg_role]) */
    pg_roles: string[]
    /** pg_role does not exist in PG (it was dropped). This user can use nothing but /auth (PG_ROLE_GATEWAY of the router). */
    pg_role_missing: boolean
    created_at: string
    state: UserListState
    /** Expiry of the invitation link (only when state is invited) */
    invite_expires_at?: string
    /** Whether an admin granted the export privilege (seed and PMTiles); effective when export.access in app.yaml is granted */
    export_granted: boolean
    /** Whether an admin granted the data export privilege (xlsx, CSV, geospatial formats); effective when data_export.access in app.yaml is granted */
    data_export_granted: boolean
    /**
     * Whether the user can write in the query tab. Always true for admins; for others it is the permission an admin granted. It takes effect only in simple mode when sql_write_access is not none
     * (sql_write_access and sql_mode of GetUsersResult).
     */
    sql_write: boolean
    /** When an admin disabled the user (null if not disabled). A disabled user cannot sign in by any route. Kept apart from state (an invited user can be disabled too). */
    disabled_at: string | null
}

/**
 * Body of PUT /users/:uid/pg_roles. pg_roles is the set of roles the user may use (from the candidates of GET /users/pg_roles; in strict mode only roles that have a login connection),
 * and pg_role is the default role (in the set, or null). The response is {}.
 */
export interface SetPgRolesRequest {
    pg_roles: string[]
    pg_role: string | null
}

/** Body of PUT /users/:uid/role. Cannot be sent for a local-admin row (400 local_admin_role_fixed). The response is {}. */
export interface SetUserRoleRequest {
    role: InvitableRole
}

/**
 * Body of PUT /users/:uid/disabled. true disables the user (their sessions are deleted too); false re-enables them (role, pg_roles and API keys stay as they were when disabled).
 * Cannot be sent for one's own row or a local-admin row (both disabling and re-enabling return 403 cannot_disable_self or local_admin_not_disablable). The response is {}.
 */
export interface SetUserDisabledRequest {
    disabled: boolean
}

/** Body of PUT /users/:uid/sql_write. Cannot be sent for an admin row (400 admin_always_writes). The response is {}. */
export interface SetSqlWriteRequest {
    enabled: boolean
}

/** Body of PUT /users/:uid/export_grant */
export interface ExportGrantRequest {
    granted: boolean
}

/** Response of GET /users */
export interface GetUsersResult {
    users: UserListItem[]
    /** Whether type in auth.yaml is password (whether invitation and reset links can be offered) */
    password_auth: boolean
    /** Whether mail can be sent with mail in app.yaml (if not, only copying the link is possible) */
    mail: boolean
    /** Password policy of auth.yaml (used to check a temporary password an admin chooses; null unless password) */
    policy: PasswordPolicy | null
    /** export.access of app.yaml. Only when it is granted does the list let admins grant and revoke the export privilege. */
    export_access: ExportAccess
    /** data_export.access of app.yaml. Only when it is granted does the list let admins grant and revoke the data export privilege. */
    data_export_access: ExportAccess
    /** sql_access of app.yaml. Users whose role cannot use the query tab (outside ACCESS_ROLES) cannot write even with the permission. */
    sql_access: SqlAccess
    /** sql_write_access of app.yaml. With none, nobody can write even with the permission. */
    sql_write_access: SqlWriteAccess
    /** Operation mode. In strict mode the query tab is always read-only (the permission has no effect). */
    sql_mode: SqlMode
}

/** One row of GET /users/pg_roles: a role the connection role is a member of (reachable with SET ROLE). In strict mode, also whether roles of db.yaml has a connection for it. */
export interface PgRoleCandidate {
    name: string
    /** In strict mode, whether roles of db.yaml has a login connection for it (without one, the SQL tab returns 403) */
    connection: boolean
}

export interface GetPgRolesResult {
    sql_mode: "simple" | "strict"
    roles: PgRoleCandidate[]
    /** new_user of auth.yaml (users created automatically). Absent unless oidc or firebase. */
    new_user?: NewUserCheck
}

/** The setting for automatically created users, and the pg_roles in it that cannot be used now (not among the candidates, or no login connection in strict mode) */
export interface NewUserCheck {
    /** The shape is wrong (a hand-written auth.yaml). While so, new people cannot sign in (the API does not create them). */
    invalid: boolean
    role: InvitableRole
    pg_roles: string[]
    pg_role: string | null
    unusable: string[]
}

/**
 * How the first password is handed over.
 * - link: an invitation link (the user chooses the password; valid for 7 days)
 * - password: a temporary password (made automatically or chosen by an admin; the user must always change it at the first sign-in, regardless of settings)
 */
export const INITIAL_PASSWORD_MODES = ["link", "password"] as const
export type InitialPasswordMode = typeof INITIAL_PASSWORD_MODES[number]

/** Body of POST /users */
export interface CreateUserRequest {
    email: string
    display_name?: string
    role: InvitableRole
    /** Default role (in pg_roles; none when omitted or null) */
    pg_role?: string | null
    /** Set of roles the user may use (only pg_role when omitted; from the candidates of GET /users/pg_roles; in strict mode only roles with a login connection) */
    pg_roles?: string[]
    /** How the first password is handed over (link when omitted) */
    initial?: InitialPasswordMode
    /** When initial is password, the temporary password chosen by the admin (made automatically when omitted; it must satisfy the policy) */
    password?: string
    /** If true, the link or temporary password is sent by mail. If false, it is returned in the response (the admin hands it over some other way). */
    send: boolean
}

/** The link part of the responses of POST /users/:uid/password_link and POST /users */
export type PasswordLinkResult =
    | { sent: true, expires_at: string }
    | { sent: false, url: string, expires_at: string }

/**
 * Response when created with a temporary password. password is returned only when it was not sent (to be handed over by copying) or could not be sent, and only for one made automatically
 * (an admin already knows one they chose; if it was mailed, even the admin never learns it).
 */
export interface TempPasswordResult {
    initial: "password"
    sent: boolean
    password?: string
    /** Sending by mail was attempted and failed (the user was created; copy password and hand it over) */
    mail_failed?: boolean
}

/** Response of POST /users */
export type CreateUserResult = ((PasswordLinkResult & { initial?: "link" }) | TempPasswordResult) & { uid: string }
