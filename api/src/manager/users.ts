import _ from "ansuko"
import { AdvisoryLockArgs, Client, First, GetSqlMode, HasRoleConnection, One, pgClient, Query, RollbackAndRelease, Rows } from "kazamap-shared/helpers/db"
import { INITIAL_PASSWORD_MODES, INVITABLE_ROLES, type InvitableRole, type CreateUserRequest, type CreateUserResult, type InitialPasswordMode, type TempPasswordResult, type GetPgRolesResult, type GetUsersResult, type NewUserCheck, type UserListItem, type UserListKind } from "kazamap-shared/types/users"
import type { UserRole } from "kazamap-shared/types/auth"
import { ForgetUserRole } from "@src/gateway/auth"
import { getAuthConfig } from "@src/manager/auth_config"
import { NewUserOf, ReadPgRoleInput } from "@src/manager/new_user"
import { LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"
import { CurrentMail } from "@src/manager/mail"
import { GenerateTempPassword, hashPassword, PASSWORD_SUBJECT_MATCH, PasswordSubject } from "@src/manager/password"
import { CurrentPasswordPolicy, IssuePasswordLink, SendTempPasswordMail } from "@src/manager/password_reset"
import { PASSWORD_CHANGE_REQUIRED_SQL, PG_ROLE_MISSING_SQL } from "@src/gateway/auth"
import { ValidatePasswordPolicy, type PasswordPolicyError } from "kazamap-shared/auth/password_policy"
import { LatestPasswordToken, RevokePasswordTokens } from "@src/manager/password_token"
import { SystemSchemas } from "@src/service/system"
import { DataExportAccessSetting, EXPORT_GRANTED_COLUMN, ExportAccessSetting } from "@src/manager/export_access"
import { LockUserVersion, WithUserVersionLock } from "@src/manager/user_version"
import { SqlAccessSetting, SqlWriteAccessSetting } from "@src/manager/query_tx"
import { DeleteUserSessions } from "@src/manager/session"
import { ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"

/**
 * User management by admins.
 *
 * - Only type: password users are created here (OIDC and Firebase users are created automatically at their first sign-in). There is no
 *   self-signup.
 * - Two ways to set the first password:
 *   - link: no password (password_hash is NULL = invitation pending). The user sets one through an invitation link (7 days; invite in
 *     password_token.ts). A pending user cannot sign in (POST /auth/signin always fails without a hash; verifyPasswordOrDummy).
 *   - password: created with a temporary password (generated, or chosen by the admin). Sent by mail if mail is configured (the admin
 *     never sees a generated one); otherwise returned in the response to be copied. Whatever the settings,
 *     properties.password_change_required is set so the password must be changed at the first sign-in (the router blocks everything
 *     outside /auth).
 * - Invitations are re-sent with POST /users/:uid/password_link (invite when there is no password). Cancelling deletes the pending user
 *   (adds a delete version).
 *
 * SECURITY (authentication, authorization):
 * - Only one password user per address, case-insensitive. subject is stored lower-cased and matched case-insensitively (PasswordSubject).
 * - pg_role may only be a role the connection role is a member of (one it can SET ROLE to). Owners of kazamap's schemas (api, tile) can
 *   never be chosen (the owner's privileges are the same as no limits).
 * - Cancelling is only for pending users (no password). Users who set a password cannot be deleted yet (only disabled).
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** Maximum display name length (only guards the layout and overly large input) */
const DISPLAY_NAME_MAX = 100

export { ReadPgRoleInput }

const kindOf = (provider: string | null): UserListKind =>
    provider === "password" ? "password" : provider === LOCAL_ADMIN_PROVIDER ? "local-admin" : "external"

/** Serializes creating password users and cancelling invitations (a two-argument advisory lock, released when the transaction ends) */
const lockPasswordSubject = async (client: pgClient) => {
    const lock = AdvisoryLockArgs("users:password_subject")
    await Query({ text: `SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, values: lock.values }, client)
}

interface UserListRow {
    uid: string
    provider: string | null
    email: string | null
    display_name: string | null
    role: UserRole
    pg_role: string | null
    pg_roles: string[]
    pg_role_missing: boolean
    sql_write: boolean
    created_at: string
    invited: boolean
    change_required: boolean
    export_granted: boolean
    data_export_granted: boolean
    disabled_at: string | null
}

/** GET /users. For pending users, adds whether the link is still usable (expiry) from the token in Redis */
export const ListUsers = async (): Promise<GetUsersResult> => {
    const rows = await Rows<UserListRow>(
        `SELECT uid, provider, email, display_name, role, pg_role, pg_roles, sql_write, created_at, disabled_at,
                (provider = 'password' AND password_hash IS NULL) AS invited,
                ${PASSWORD_CHANGE_REQUIRED_SQL} AS change_required,
                ${PG_ROLE_MISSING_SQL} AS pg_role_missing,
                ${EXPORT_GRANTED_COLUMN}
         FROM $T{users_live} ORDER BY created_at, uid`,
    ) ?? []
    const users = await Promise.all(rows.map(async (r): Promise<UserListItem> => {
        const item: UserListItem = {
            uid: r.uid, kind: kindOf(r.provider), email: r.email, display_name: r.display_name, role: r.role, pg_role: r.pg_role, pg_roles: r.pg_roles ?? [],
            pg_role_missing: r.pg_role_missing === true, export_granted: r.export_granted === true, data_export_granted: r.data_export_granted === true,
            // Admins can always write (SQL_WRITE_ROLES). The list returns what actually decides whether the user can write in the query tab, not the grant column
            sql_write: r.role === "admin" || r.sql_write === true,
            created_at: new Date(r.created_at).toISOString(), state: "active",
            disabled_at: r.disabled_at ? new Date(r.disabled_at).toISOString() : null,
        }
        if (!r.invited) { return r.change_required ? { ...item, state: "password_change_required" } : item }
        const token = await LatestPasswordToken(r.uid)
        // If a reset link was issued from "forgot password" during the invitation, that one also works (it can set the password)
        return token.status === "valid"
            ? { ...item, state: "invited", invite_expires_at: token.expires_at }
            : { ...item, state: "invite_expired" }
    }))
    const auth = getAuthConfig()
    return {
        users,
        password_auth: auth.type === "password",
        mail: !!CurrentMail(),
        export_access: ExportAccessSetting(),
        data_export_access: DataExportAccessSetting(),
        sql_access: SqlAccessSetting(),
        sql_write_access: SqlWriteAccessSetting(),
        sql_mode: GetSqlMode(),
        policy: CurrentPasswordPolicy(),
    }
}

/** GET /users/pg_roles. Roles the connection role is a member of (excluding pg_* roles, the connection role itself and owners of kazamap's schemas (api, tile)) */
export const PgRoleCandidates = async (): Promise<GetPgRolesResult> => {
    const sqlMode = GetSqlMode()
    const rows = await Rows<{ name: string }>(pgRoleCandidatesSql(), [SystemSchemas()]) ?? []
    const newUser = await CheckNewUser()
    return {
        sql_mode: sqlMode,
        roles: rows.map(r => ({ name: r.name, connection: sqlMode === "strict" && HasRoleConnection(r.name) })),
        ...(newUser ? { new_user: newUser } : {}),
    }
}

// SECURITY (authorization, privileges): roles that can be chosen as pg_role. The check at creation (UnusablePgRoles) uses the same
// conditions. When changing: keep every exclusion below.
// - Owners of kazamap's schemas are excluded: not only the api's (system_role) but also the tile server's (<system_role>_tile). In the
//   split layout the app user is a member of both, and choosing the tile owner would let the SQL features rewrite tile-server tables
//   (map_configs and so on).
// - Functions and operators must have an exact match in pg_catalog: `NOT LIKE 'pg\_%'` without ESCAPE resolves to !~~(name, unknown),
//   and a !~~(name, name) placed in system_schema would be chosen instead. Likewise count(int4) matches COUNT(1) better than count("any").
// - kazamap's schemas are found by name ($1 = SystemSchemas()) and also by kazamap's mark (the version table <prefix>db_versions that
//   0-initial of the api and tile-server creates). By name alone, the tile owner's role would become a candidate while the tile-server
//   schema name is not known (falling back to the env name).
// - Besides the owners themselves, roles that can become the owner (members) are excluded too (SET ROLE to the owner would allow
//   rewriting map_configs and so on).
// - The version table alone would also match schemas of other apps made with the same migrate tool, so only schemas that also hold a
//   kazamap table with the same prefix (tables_info for the api, map_configs for the tile server; as in inspect_db.ts) count.
const KAZAMAP_SCHEMA_MARK_SQL = `EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.relnamespace = n.oid AND c.relkind = 'r' AND pg_catalog.right(c.relname::text, 11) = 'db_versions'
      AND (SELECT pg_catalog.count(*) FROM pg_catalog.pg_attribute a
           WHERE a.attrelid = c.oid AND NOT a.attisdropped
             AND a.attname = ANY ('{major,minor,patch,version,started_at,finished_at,status}'::name[])) = 7
      AND EXISTS (
          SELECT 1 FROM pg_catalog.pg_class t
          WHERE t.relnamespace = n.oid AND t.relkind IN ('r', 'p')
            AND t.relname::text = ANY (ARRAY[
                pg_catalog.left(c.relname::text, -11) OPERATOR(pg_catalog.||) 'tables_info'::text,
                pg_catalog.left(c.relname::text, -11) OPERATOR(pg_catalog.||) 'map_configs'::text])))`
// Simple mode uses the roles via SET ROLE from the connection role, so on PG16+ only roles it can SET are allowed: a membership WITH SET
// FALSE, or a role a CREATEROLE connection user merely created (ADMIN only), is true for 'MEMBER', so it could be chosen but failed with
// "permission denied to set role" when used. PG15 and earlier have no 'SET' (split with CASE; the unused branch is not evaluated).
// Strict mode uses login connections, so 'MEMBER' stays.
const CAN_USE_ROLE_SQL = {
    simple: `CASE WHEN pg_catalog.current_setting('server_version_num')::pg_catalog.int4 >= 160000
         THEN pg_catalog.pg_has_role(current_user, r.oid, 'SET') ELSE pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER') END`,
    strict: `pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')`,
}
const pgRoleCandidatesSql = (): string => `
SELECT r.rolname AS name
FROM pg_catalog.pg_roles r
WHERE ${CAN_USE_ROLE_SQL[GetSqlMode() === "strict" ? "strict" : "simple"]}
  AND r.rolname <> current_user
  AND NOT pg_catalog.starts_with(r.rolname::text, 'pg_')
  AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_namespace n
      WHERE (n.nspname = ANY($1::text[]) OR ${KAZAMAP_SCHEMA_MARK_SQL})
        AND (n.nspowner = r.oid OR pg_catalog.pg_has_role(r.oid, n.nspowner, 'MEMBER')))
ORDER BY r.rolname`

/**
 * The names that cannot be chosen: not among the candidates (pgRoleCandidatesSql), or in strict mode without a login connection in roles
 * of db.yaml (roles that cannot be used are never assigned). Candidates are read in one query (compared as name[], i.e. =(name, name) of
 * pg_catalog).
 */
export const UnusablePgRoles = async (names: string[]): Promise<string[]> => {
    if (!names.length) { return [] }
    const strict = GetSqlMode() === "strict"
    const found = new Set((await Rows<{ name: string }>(
        `SELECT c.name FROM (${pgRoleCandidatesSql()}) c WHERE c.name = ANY ($2::name[])`, [SystemSchemas(), names]) ?? []).map(r => r.name))
    return names.filter(n => !found.has(n) || (strict && !HasRoleConnection(n)))
}

export type CreateUserError =
    | "auth_type_not_password"
    | "invalid_email"
    | "invalid_display_name"
    | "invalid_role"
    | "pg_role_not_usable"
    | "invalid_pg_roles"
    | "pg_role_default_not_in_set"
    | "email_taken"
    | "mail_not_configured"
    /** The user was created, but the invitation mail could not be sent (re-send it from the list) */
    | "invite_send_failed"
    | "invalid_initial"
    /** The temporary password chosen by the admin does not meet the policy */
    | PasswordPolicyError

/**
 * POST /users (admin). With initial link: creates a user without a password and issues an invitation link (mailed with send, otherwise
 * returned). If sending fails after creation, invite_send_failed (the user stays; re-send from the list or copy the link).
 * With initial password: creates the user with a temporary password (TempPasswordResult; a generated one is returned if sending fails).
 */
export const CreateInvitedUser = async (input: unknown, adminUid: string | undefined): Promise<CreateUserResult | CreateUserError> => {
    if (getAuthConfig().type !== "password") { return "auth_type_not_password" }
    const data = (_.isPlainObject(input) ? input : {}) as Partial<Record<keyof CreateUserRequest, unknown>>
    // email only trimmed (subject is lower-cased with PasswordSubject at INSERT)
    const email = _.isString(data.email) ? data.email.trim() : ""
    if (!EMAIL_RE.test(email)) { return "invalid_email" }
    const displayName = _.isString(data.display_name) ? data.display_name.trim() : ""
    if (displayName.length > DISPLAY_NAME_MAX) { return "invalid_display_name" }
    const role = data.role as CreateUserRequest["role"]
    if (!INVITABLE_ROLES.includes(role)) { return "invalid_role" }
    // The allowed role set (only the default role when omitted). The default role is in the set. All must be candidates (login connections in strict mode)
    const pgInput = ReadPgRoleInput(data, { requireSet: false })
    if (_.isString(pgInput)) { return pgInput }
    const { roles: pgRoles, defaultRole: pgRole } = pgInput
    if ((await UnusablePgRoles(pgRoles)).length) { return "pg_role_not_usable" }
    const send = data.send === true
    if (send && !CurrentMail()) { return "mail_not_configured" }
    const initial = (data.initial ?? "link") as InitialPasswordMode
    if (!INITIAL_PASSWORD_MODES.includes(initial)) { return "invalid_initial" }
    // Temporary password. One chosen by the admin is checked against the policy (generated ones always meet it)
    const auth = getAuthConfig()
    const given = initial === "password" && _.isString(data.password) && data.password !== "" ? data.password : null
    if (given !== null) {
        const policy = ValidatePasswordPolicy(given, auth)
        if (policy !== true) { return policy }
    }
    const tempPassword = initial === "password" ? given ?? GenerateTempPassword(CurrentPasswordPolicy()?.min_length) : null
    const passwordHash = tempPassword ? await hashPassword(tempPassword) : null

    const client = await Client(true)
    let uid: string
    try {
        // Do not create the same address twice at once (the unique (provider, subject) of users_live is case-sensitive, so it is stopped here;
        // compare with lower even after lower-casing, in case rows were stored with upper case)
        await lockPasswordSubject(client)
        const taken = await One(`SELECT COUNT(1) FROM $T{users_live} WHERE ${PASSWORD_SUBJECT_MATCH}`, [email], client)
        if (Number(taken) > 0) { return "email_taken" }
        // subject is lower-cased; email keeps what was typed (for sending and display)
        uid = await One(
            `INSERT INTO $T{users} (created_user_uid, provider, subject, email, display_name, role, pg_role, pg_roles, password_hash, properties)
             VALUES ($1, 'password', $2, $3, $4, $5, $6, $7::text[], $8, $9) RETURNING uid`,
            [adminUid ?? null, PasswordSubject(email), email, displayName || email, role, pgRole, pgRoles, passwordHash,
                tempPassword ? JSON.stringify({ password_change_required: true }) : null], client,
        ) as string
        await client.query("COMMIT")
    } finally {
        // After COMMIT, ROLLBACK only warns (RollbackAndRelease)
        await RollbackAndRelease(client)
    }

    if (tempPassword) { return { uid, ...(await deliverTempPassword(email, tempPassword, given === null, send)) } }

    const link = await IssuePasswordLink(uid, send)
    if (_.isString(link)) {
        console.warn("[Users]", "created the user but could not issue the invitation", link)
        return "invite_send_failed"
    }
    return { uid, ...link }
}

/** new_user for GET /users/pg_roles (user management shows unusable roles and a malformed setting) */
const CheckNewUser = async (): Promise<NewUserCheck | undefined> => {
    const newUser = NewUserOf()
    if (newUser === null) { return undefined }
    if (_.isString(newUser)) { return { invalid: true, role: "user", pg_roles: [], pg_role: null, unusable: [] } }
    return { invalid: false, role: newUser.role, pg_roles: newUser.roles, pg_role: newUser.defaultRole, unusable: await UnusablePgRoles(newUser.roles) }
}

/**
 * PUT /users/:uid/pg_roles: changes the allowed role set and the default role (adds a users version).
 * SECURITY (authorization): every role in the set goes through UnusablePgRoles (candidates; a login connection in strict mode). Roles
 * already in the current set may stay, so other roles of someone who has a dropped or disconnected role can still be changed (using it
 * gets 403). The default role is in the set or null. The version is copied from the table's latest version within the same statement
 * (as SetExportGrant in export_access.ts), so other changes made in between are not reverted.
 */
export const SetUserPgRoles = async (uid: string, input: unknown, adminUid: string | undefined)
    : Promise<true | "invalid_pg_roles" | "pg_role_not_usable" | "pg_role_default_not_in_set" | "not_found"> => {
    const parsed = ReadPgRoleInput((_.isPlainObject(input) ? input : {}) as { pg_roles?: unknown, pg_role?: unknown }, { requireSet: true })
    if (_.isString(parsed)) { return parsed }
    const { roles, defaultRole } = parsed
    const current = await First<{ pg_roles: string[] }>(`SELECT pg_roles FROM $T{users_live} WHERE uid = $1`, [uid])
    if (!current) { return "not_found" }
    if ((await UnusablePgRoles(roles.filter(r => !(current.pg_roles ?? []).includes(r)))).length) { return "pg_role_not_usable" }
    const inserted = await WithUserVersionLock(uid, client => First<{ uid: string }>(
        `INSERT INTO $T{users} (uid, created_user_uid, properties, tags, status, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles, sql_write, default_locale, disabled_at)
         SELECT t.uid, $2, t.properties, t.tags, t.status, t.provider, t.subject, t.email, t.password_hash, t.display_name, t.role, $3, $4::text[], t.sql_write, t.default_locale, t.disabled_at
         FROM (SELECT * FROM $T{users} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t
         WHERE t.deleted_at IS NULL
         RETURNING uid`,
        [uid, adminUid ?? null, defaultRole, roles], client,
    ))
    if (!inserted) { return "not_found" }
    ForgetUserRole(uid)
    return true
}

/**
 * PUT /users/:uid/sql_write: grants or revokes writing in the query tab (adds a users version; nothing if unchanged).
 * Admin rows cannot be changed (they can always write; admin_always_writes). It only matters in simple mode when sql_write_access is not
 * none (CanWriteSql). The check and the write are one statement (as SetExportGrant), so a cancelled invitation or role change made in
 * between is not reverted.
 */
export const SetUserSqlWrite = async (uid: string, input: unknown, adminUid: string | undefined)
    : Promise<true | "invalid_body" | "admin_always_writes" | "not_found"> => {
    const enabled = (_.isPlainObject(input) ? input : {}) as { enabled?: unknown }
    if (typeof enabled.enabled !== "boolean") { return "invalid_body" }
    const inserted = await WithUserVersionLock(uid, client => First<{ uid: string }>(
        `INSERT INTO $T{users} (uid, created_user_uid, properties, tags, status, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles, sql_write, default_locale, disabled_at)
         SELECT t.uid, $2, t.properties, t.tags, t.status, t.provider, t.subject, t.email, t.password_hash, t.display_name, t.role, t.pg_role, t.pg_roles, $3, t.default_locale, t.disabled_at
         FROM (SELECT * FROM $T{users} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t
         WHERE t.deleted_at IS NULL AND t.role <> 'admin' AND COALESCE(t.sql_write, false) IS DISTINCT FROM $3::boolean
         RETURNING uid`,
        [uid, adminUid ?? null, enabled.enabled], client,
    ))
    if (!inserted) {
        // Nothing added: the user does not exist (deleted), is an admin, or already has the value
        const current = await First<{ role: UserRole }>(`SELECT role FROM $T{users_live} WHERE uid = $1`, [uid])
        if (!current) { return "not_found" }
        return current.role === "admin" ? "admin_always_writes" : true
    }
    ForgetUserRole(uid)
    return true
}

/**
 * PUT /users/:uid/role: changes a user's role between admin and user (adds a users version; nothing if unchanged).
 * local-admin rows cannot be changed (the last key; always admin; local_admin_role_fixed). Admins may change their own row (no extra
 * guard on admin operations; if no admin is left, sign in as local-admin and grant it again). sql_write, pg_roles and the like are only
 * copied (removing admin brings back the grants the user had before). The check and the write are one statement (as SetUserSqlWrite).
 */
export const SetUserRole = async (uid: string, input: unknown, adminUid: string | undefined)
    : Promise<true | "invalid_role" | "local_admin_role_fixed" | "not_found"> => {
    const role = ((_.isPlainObject(input) ? input : {}) as { role?: unknown }).role as InvitableRole
    if (!INVITABLE_ROLES.includes(role)) { return "invalid_role" }
    const inserted = await WithUserVersionLock(uid, client => First<{ uid: string }>(
        `INSERT INTO $T{users} (uid, created_user_uid, properties, tags, status, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles, sql_write, default_locale, disabled_at)
         SELECT t.uid, $2, t.properties, t.tags, t.status, t.provider, t.subject, t.email, t.password_hash, t.display_name, $3, t.pg_role, t.pg_roles, t.sql_write, t.default_locale, t.disabled_at
         FROM (SELECT * FROM $T{users} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t
         WHERE t.deleted_at IS NULL AND t.provider IS DISTINCT FROM $4 AND t.role = ANY($5::text[]) AND t.role <> $3
         RETURNING uid`,
        [uid, adminUid ?? null, role, LOCAL_ADMIN_PROVIDER, [...INVITABLE_ROLES]], client,
    ))
    if (!inserted) {
        // Nothing added: the user does not exist (deleted, or a row that is neither admin nor user), is local-admin, or already has the value
        const current = await First<{ role: UserRole, provider: string | null }>(`SELECT role, provider FROM $T{users_live} WHERE uid = $1`, [uid])
        if (!current || !(INVITABLE_ROLES as readonly UserRole[]).includes(current.role)) { return "not_found" }
        return current.provider === LOCAL_ADMIN_PROVIDER ? "local_admin_role_fixed" : true
    }
    ForgetUserRole(uid)
    return true
}

/**
 * PUT /users/:uid/disabled: disables or re-enables a user (adds a users version; nothing if unchanged). Disabling deletes all of the
 * user's sessions. The disabled time is when the version is added (clock_timestamp). Re-enabling only sets it to NULL; role, pg_roles and
 * API keys stay as they were when disabled.
 *
 * SECURITY (authentication):
 * - An admin's own row cannot be disabled (so they do not lock themselves out), nor can local-admin rows (the last key). Both get 403
 *   for either direction.
 * - The check and the write are one statement (as SetUserRole), so other changes made in between are not reverted. Pending users can be
 *   disabled too (setting a password through the link does not let them in).
 * - Every path that adds a version goes through the uid lock (WithUserVersionLock), so a version added at the same moment (role change,
 *   password set and so on) cannot undo the disabling.
 * - Sessions are deleted after the version is added (deleting first could leave a session created before the version). They are also
 *   deleted when nothing was added (already disabled), just in case.
 * - Other processes' re-read cache (role_check_cache_sec) expires within its seconds; API keys may pass only during that time.
 */
export const SetUserDisabled = async (uid: string, input: unknown, adminUid: string | undefined)
    : Promise<true | "invalid_body" | "cannot_disable_self" | "local_admin_not_disablable" | "not_found"> => {
    const disabled = ((_.isPlainObject(input) ? input : {}) as { disabled?: unknown }).disabled
    if (typeof disabled !== "boolean") { return "invalid_body" }
    if (uid === adminUid) { return "cannot_disable_self" }
    const inserted = await WithUserVersionLock(uid, client => First<{ uid: string }>(
        `INSERT INTO $T{users} (uid, created_user_uid, properties, tags, status, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles, sql_write, default_locale, disabled_at)
         SELECT t.uid, $2, t.properties, t.tags, t.status, t.provider, t.subject, t.email, t.password_hash, t.display_name, t.role, t.pg_role, t.pg_roles, t.sql_write, t.default_locale,
                CASE WHEN $3::boolean THEN pg_catalog.clock_timestamp() END
         FROM (SELECT * FROM $T{users} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t
         WHERE t.deleted_at IS NULL AND t.provider IS DISTINCT FROM $4 AND (t.disabled_at IS NOT NULL) IS DISTINCT FROM $3::boolean
         RETURNING uid`,
        [uid, adminUid ?? null, disabled, LOCAL_ADMIN_PROVIDER], client,
    ))
    if (!inserted) {
        // Nothing added: the user does not exist (deleted), is local-admin, or already has the value
        const current = await First<{ provider: string | null }>(`SELECT provider FROM $T{users_live} WHERE uid = $1`, [uid])
        if (!current) { return "not_found" }
        if (current.provider === LOCAL_ADMIN_PROVIDER) { return "local_admin_not_disablable" }
    }
    ForgetUserRole(uid)
    // Without Redis there are no sessions (setups with only Bearer JWTs and API keys)
    if (disabled && RedisValidConfig()) { await DeleteUserSessions(uid) }
    return true
}

/**
 * Hands over a temporary password. With send it is mailed; if that fails (the user already exists) a generated password is returned to
 * be copied. A password chosen by the admin (not generated) is never returned (the admin knows it).
 */
const deliverTempPassword = async (email: string, password: string, generated: boolean, send: boolean): Promise<TempPasswordResult> => {
    const back = generated ? { password } : {}
    if (!send) { return { initial: "password", sent: false, ...back } }
    try {
        await SendTempPasswordMail(email, password)
        return { initial: "password", sent: true }
    } catch (e) {
        // SendMail has already hidden credentials
        console.warn("[Users]", "created the user but could not send the temporary password", (e as Error)?.message)
        return { initial: "password", sent: false, mail_failed: true, ...back }
    }
}

/**
 * DELETE /users/:uid (admin). Currently only cancels invitations (password users who have not set a password yet).
 * Adds a delete version (users is append-only) and invalidates the issued link.
 */
export const CancelInvite = async (uid: string, adminUid: string | undefined): Promise<true | "not_invited"> => {
    const client = await Client(true)
    try {
        await lockPasswordSubject(client)
        // Reads then writes, so also take the uid lock to keep other versions (disabling, roles and so on) from being added in between
        await LockUserVersion(uid, client)
        // INSERT ... SELECT FROM users_live breaks the refresh trigger, so read then write (as in local_admin.ts)
        const current = await First(
            `SELECT properties, tags, status, subject, email, display_name, role, pg_role, pg_roles, sql_write, default_locale
             FROM $T{users_live} WHERE uid = $1 AND provider = 'password' AND password_hash IS NULL`,
            [uid], client,
        )
        if (!current) { return "not_invited" }
        await Query({
            text: `INSERT INTO $T{users} (uid, deleted_at, created_user_uid, properties, tags, status, provider, subject, email, display_name, role, pg_role, pg_roles, sql_write, default_locale)
                   VALUES ($1, clock_timestamp(), $2, $3, $4, $5, 'password', $6, $7, $8, $9, $10, $11, $12, $13)`,
            values: [uid, adminUid ?? null, current.properties, current.tags, current.status, current.subject, current.email,
                current.display_name, current.role, current.pg_role, current.pg_roles, current.sql_write, current.default_locale],
        }, client)
        await client.query("COMMIT")
    } finally {
        await RollbackAndRelease(client)
    }
    ForgetUserRole(uid)
    await RevokePasswordTokens(uid)
    return true
}
