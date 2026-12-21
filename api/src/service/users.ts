import _ from "ansuko"
import type { RequestEvent, RequestParams } from "@src/app"
import type { ServiceDef, ServiceType } from "@src/router"
import { ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { IssuePasswordLink } from "@src/manager/password_reset"
import { AuditActorOf, AuditLog } from "@src/manager/audit_log"
import { CancelInvite, CreateInvitedUser, ListUsers, PgRoleCandidates, ReadPgRoleInput, SetUserDisabled, SetUserPgRoles, SetUserRole, SetUserSqlWrite } from "@src/manager/users"
import { IsExportGrantBody, SetExportGrant } from "@src/manager/export_access"
import { ForgetAiUserKey } from "@src/manager/ai/user_key"
import { First } from "kazamap-shared/helpers/db"

/**
 * User management for admins. The logic is in manager/users.ts and manager/password_reset.ts.
 * The signed-in user's own info is service/user.ts (/user).
 *
 * - GET /users: list (with the link expiry for pending invitations)
 * - GET /users/pg_roles: roles that can be chosen as pg_role
 * - POST /users: invite and create a user (type: password only)
 * - POST /users/:uid/password_link: link to set a password (re-sends the invitation for a pending invite)
 * - PUT /users/:uid/pg_roles: set of allowed roles and the default role ({ pg_roles, pg_role })
 * - PUT /users/:uid/role: change role between admin and user ({ role }; 400 for the local-admin row)
 * - PUT /users/:uid/disabled: disable or re-enable a user ({ disabled: boolean }; disabling also deletes sessions;
 *   403 for oneself and the local-admin row)
 * - PUT /users/:uid/sql_write: grant or revoke writing in the query tab ({ enabled: boolean }; 400 for admin rows)
 * - PUT /users/:uid/export_grant: grant or revoke exports (seed, PMTiles) ({ granted: boolean }; effective when export.access is granted)
 * - PUT /users/:uid/data_export_grant: grant or revoke data export (xlsx, CSV, geo formats) (effective when data_export.access is granted)
 * - DELETE /users/:uid: cancel an invitation
 * - DELETE /users/:uid/ai_user_key: delete the key that decrypts the user's AI keys (keys on every device stop working;
 *   response { deleted })
 *
 * SECURITY (authorization, API keys): none of these accept API keys (denyApiKey). With a leaked admin key, someone could create
 * admin users or passwords and stay in even after the key is revoked. When changing: keep denyApiKey on every endpoint here.
 */
/**
 * Audit record of roles given to a user (invitation and changing allowed roles). Role names are not secret.
 * Parsed the same way as the validation (ReadPgRoleInput).
 * target_uid is null when the invitation mail could not be sent (the user was created, but its uid is unknown here).
 */
const auditPgRoles = (event: RequestEvent, kind: "invite" | "pg_roles", targetUid: string | null, data: unknown) => {
    const body = (_.isPlainObject(data) ? data : {}) as { pg_roles?: unknown, pg_role?: unknown, role?: unknown }
    const parsed = ReadPgRoleInput(body, { requireSet: kind === "pg_roles" })
    if (_.isString(parsed)) { return }
    AuditLog("USERS", kind, AuditActorOf(event), {
        target_uid: targetUid, ...(kind === "invite" ? { role: body.role } : {}), pg_roles: parsed.roles, default_pg_role: parsed.defaultRole,
    })
}

const UsersService = (): ServiceType => {

    const get_index: ServiceDef = [
        async (params: RequestParams): Promise<ResponseData> => {
            if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
            return ResponseJson(await ListUsers())
        },
        { role: "admin", denyApiKey: true },
    ]

    const get_pg_roles: ServiceDef = [
        async (): Promise<ResponseData> => ResponseJson(await PgRoleCandidates()),
        { role: "admin", denyApiKey: true },
    ]

    /** POST /users (create) and POST /users/:uid/password_link ({ send: boolean }: send mails it to the user, otherwise the link is returned) */
    const post_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [uid, action, ...rest] = params.path ?? []
            if (!uid) {
                const result = await CreateInvitedUser(params.data, event.userInfo?.user?.uid)
                // Record it when the user was created (even if only sending the invitation failed)
                if (!_.isString(result) || result === "invite_send_failed") { auditPgRoles(event, "invite", _.isString(result) ? null : result.uid, params.data) }
                if (_.isString(result)) { return ResponseApiError({ position: "USERS_CREATE", reason: result }) }
                return ResponseJson(result)
            }
            if (action !== "password_link" || rest.length) { return ResponseStatusCode(404) }
            const send = (params.data as { send?: unknown } | undefined)?.send === true
            const result = await IssuePasswordLink(uid, send)
            if (_.isString(result)) { return ResponseApiError({ position: "USERS_PASSWORD_LINK", reason: result }) }
            return ResponseJson(result)
        },
        { role: "admin", enableSubPath: true, denyApiKey: true },
    ]

    /** PUT /users/:uid/export_grant, data_export_grant ({ granted: boolean }), pg_roles, role, disabled, sql_write. Response {}. 404 for missing or deleted users */
    const put_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [uid, action, ...rest] = params.path ?? []
            if (uid && action === "pg_roles" && !rest.length) {
                const result = await SetUserPgRoles(uid, params.data, event.userInfo?.user?.uid)
                if (result === "not_found") { return ResponseStatusCode(404) }
                if (_.isString(result)) { return ResponseApiError({ position: "USERS_PG_ROLES", reason: result }) }
                auditPgRoles(event, "pg_roles", uid, params.data)
                return ResponseJson({})
            }
            if (uid && action === "role" && !rest.length) {
                const result = await SetUserRole(uid, params.data, event.userInfo?.user?.uid)
                if (result === "not_found") { return ResponseStatusCode(404) }
                if (_.isString(result)) { return ResponseApiError({ position: "USERS_ROLE", reason: result }) }
                // Changes privileges, so it is recorded (even when the value was unchanged and no version was added, the request is logged)
                AuditLog("USERS", "role", AuditActorOf(event), { target_uid: uid, role: (params.data as { role?: unknown }).role })
                return ResponseJson({})
            }
            if (uid && action === "disabled" && !rest.length) {
                const result = await SetUserDisabled(uid, params.data, event.userInfo?.user?.uid)
                if (result === "not_found") { return ResponseStatusCode(404) }
                if (result === "cannot_disable_self" || result === "local_admin_not_disablable") {
                    return { ...ResponseApiError({ position: "USERS_DISABLED", reason: result }), statusCode: 403 }
                }
                if (_.isString(result)) { return ResponseApiError({ position: "USERS_DISABLED", reason: result }) }
                // Who disabled or re-enabled whom (logged even when the value was unchanged and no version was added)
                AuditLog("USERS", "disabled", AuditActorOf(event), { target_uid: uid, disabled: (params.data as { disabled?: unknown }).disabled })
                return ResponseJson({})
            }
            if (uid && action === "sql_write" && !rest.length) {
                const result = await SetUserSqlWrite(uid, params.data, event.userInfo?.user?.uid)
                if (result === "not_found") { return ResponseStatusCode(404) }
                if (_.isString(result)) { return ResponseApiError({ position: "USERS_SQL_WRITE", reason: result }) }
                return ResponseJson({})
            }
            // export_grant: seed and PMTiles / data_export_grant: data export
            if (!uid || !["export_grant", "data_export_grant"].includes(action) || rest.length) { return ResponseStatusCode(404) }
            if (!IsExportGrantBody(params.data)) { return ResponseApiError({ position: "USERS_EXPORT_GRANT", reason: "invalid_body" }) }
            const result = await SetExportGrant(uid, params.data.granted, event.userInfo?.user?.uid, action === "data_export_grant" ? "data_export" : "export")
            if (result === "not_found") { return ResponseStatusCode(404) }
            return ResponseJson({})
        },
        { role: "admin", enableSubPath: true, denyApiKey: true },
    ]

    const delete_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [uid, action, ...rest] = params.path ?? []
            if (uid && action === "ai_user_key" && !rest.length) {
                // 404 for missing or deleted users (a leftover key row has no one to use it)
                if (!(await First(`SELECT 1 FROM $T{users_live} WHERE uid = $1`, [uid]))) { return ResponseStatusCode(404) }
                const deleted = await ForgetAiUserKey(uid)
                AuditLog("AI", "user_key_forgotten", AuditActorOf(event), { target_uid: uid, by: "admin", deleted })
                return ResponseJson({ deleted })
            }
            if (!uid || action !== undefined) { return ResponseStatusCode(404) }
            const result = await CancelInvite(uid, event.userInfo?.user?.uid)
            if (_.isString(result)) { return ResponseApiError({ position: "USERS_DELETE", reason: result }) }
            return ResponseJson({})
        },
        { role: "admin", enableSubPath: true, denyApiKey: true },
    ]

    return {
        get_index,
        get_pg_roles,
        post_index,
        put_index,
        delete_index,
    }
}

export default UsersService
