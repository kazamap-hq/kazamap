import _ from "ansuko"
import { First, Query } from "kazamap-shared/helpers/db"
import { PasswordPolicyErrors, type PasswordPolicy, type PasswordPolicyError } from "kazamap-shared/auth/password_policy"
import { ForgetUserRole, type User } from "@src/gateway/auth"
import { getAuthConfig } from "@src/manager/auth_config"
import { LOCAL_ADMIN_PASSWORD_POLICY, LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"
import { WithLocalAdminVersionLock } from "@src/manager/local_admin_mfa"
import { hashPassword, verifyPassword, verifyPasswordOrDummy } from "@src/manager/password"
import { CurrentPasswordPolicy, LoadPasswordUser, WritePasswordVersion } from "@src/manager/password_reset"
import { DeleteUserSessions } from "@src/manager/session"
import { ForgetAiUserKey } from "@src/manager/ai/user_key"
import { CountSigninAttempt, ResetSigninAttempts } from "@src/manager/signin_limit"

/**
 * The signed-in user changing their own password.
 * For type: password users (provider = 'password') and local-admin. OIDC, Firebase and API keys change it at the IdP (not_supported).
 *
 * - The current password is verified. Mistakes are added to the same attempt counter as sign-in (manager/signin_limit.ts), so this
 *   endpoint cannot be used to guess passwords.
 * - The policy is auth.yaml for password users and LOCAL_ADMIN_PASSWORD_POLICY (length only) for local-admin.
 * - The new password cannot equal the current one (password_unchanged), otherwise forcing a change with password_change_required
 *   would mean nothing.
 * - After the change, all of the user's sessions are deleted (other devices are signed out too). service/auth.ts recreates the calling
 *   screen's session.
 * - Password users get a new users version with password_change_required cleared (WritePasswordVersion, as for a reset). local-admin
 *   gets a new local_admins version (last_password_change_at).
 *
 * SECURITY (authentication):
 * - Who the user is comes only from the session's uid (no uid or address is taken from the input).
 * - Attempts are counted after the policy passes and before verification (input rejected by the policy never verifies the current
 *   password, so it is not counted).
 */

export type ChangePasswordError =
    | "not_supported"
    | "auth_type_not_password"
    | "current_password_invalid"
    | "too_many_attempts"
    | "password_unchanged"
    | PasswordPolicyError

/** The user's own password policy (null for users who cannot change it). GET /auth/password/policy */
export const PasswordPolicyForUser = (user: User | undefined): PasswordPolicy | null => {
    if (!user?.uid || user.isApi) { return null }
    if (user.provider === "password") { return CurrentPasswordPolicy() }
    if (user.provider === LOCAL_ADMIN_PROVIDER) { return LOCAL_ADMIN_PASSWORD_POLICY }
    return null
}

/** Whether the user can change their own password (passwordChangeable of GET /auth/me; whether the screen shows the menu) */
export const CanChangePassword = (user: User | undefined): boolean =>
    !!user?.uid && !user.isApi && (user.provider === "password" || user.provider === LOCAL_ADMIN_PROVIDER)

/**
 * Changes the user's own password. true on success (all of their sessions have been deleted).
 * Failures return a code (the screen shows which step failed; a wrong current password is not hidden, since it is the user themselves).
 */
export const ChangeOwnPassword = async (user: User | undefined, currentInput: unknown, nextInput: unknown): Promise<ChangePasswordError | true> => {
    if (!user?.uid || user.isApi || !CanChangePassword(user)) { return "not_supported" }
    const current = _.isString(currentInput) ? currentInput : ""
    const next = _.isString(nextInput) ? nextInput : ""
    if (!current) { return "current_password_invalid" }

    if (user.provider === "password") {
        // Not from sessions left over after the auth type changed (do not keep a password for a method that cannot sign in)
        if (getAuthConfig().type !== "password") { return "auth_type_not_password" }
        const policy = PasswordPolicyErrors(next, CurrentPasswordPolicy()!)[0]
        if (policy) { return policy }

        const row = await LoadPasswordUser("uid", user.uid)
        if (!row) { return "not_supported" }
        if (!(await CountSigninAttempt("password", row.subject))) { return "too_many_attempts" }
        const stored = await First<{ password_hash: string | null }>(
            `SELECT password_hash FROM $T{users_live} WHERE provider = 'password' AND uid = $1`, [user.uid],
        )
        if (!(await verifyPasswordOrDummy(current, stored?.password_hash))) { return "current_password_invalid" }
        if (await verifyPassword(next, stored!.password_hash!)) { return "password_unchanged" }

        // Add a version and clear sessions and the attempt counter (as for a reset)
        await WritePasswordVersion(row, next)
        return true
    }

    // local-admin (independent of the auth type in auth.yaml)
    const policy = PasswordPolicyErrors(next, LOCAL_ADMIN_PASSWORD_POLICY)[0]
    if (policy) { return policy }
    const row = await First<{ subject: string, password_hash: string }>(
        `SELECT u.subject, a.password_hash
         FROM $T{users_live} AS u
         INNER JOIN $T{local_admins_live} AS a USING (uid)
         WHERE u.provider = $1 AND u.uid = $2`,
        [LOCAL_ADMIN_PROVIDER, user.uid],
    )
    if (!row) { return "not_supported" }
    if (!(await CountSigninAttempt("local-admin", row.subject))) { return "too_many_attempts" }
    if (!(await verifyPassword(current, row.password_hash))) { return "current_password_invalid" }
    if (await verifyPassword(next, row.password_hash)) { return "password_unchanged" }

    // local_admins is append-only too; the user wrote this version. The two-factor secret and recovery codes are copied from the table's
    // latest version within the same statement (reading then writing would revert a two-factor version written in between), inside the
    // same lock so a version added at the same time is not missed (local_admin_mfa.ts)
    const hash = await hashPassword(next)
    await WithLocalAdminVersionLock(user.uid, client => Query({
        text: `INSERT INTO $T{local_admins} (uid, created_user_uid, password_hash, totp_secret, recovery_codes, last_password_change_at)
               SELECT t.uid, t.uid, $2, t.totp_secret, t.recovery_codes, clock_timestamp()
               FROM (SELECT * FROM $T{local_admins} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t
               WHERE t.deleted_at IS NULL`,
        values: [user.uid, hash],
    }, client))
    ForgetUserRole(user.uid)
    await DeleteUserSessions(user.uid)
    // As for password users (WritePasswordVersion), also delete the key that decrypts the user's AI key
    await ForgetAiUserKey(user.uid)
    await ResetSigninAttempts("local-admin", row.subject)
    return true
}
