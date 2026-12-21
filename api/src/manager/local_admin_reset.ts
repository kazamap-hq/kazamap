import { First, Query } from "kazamap-shared/helpers/db"
import { ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { GenerateLocalAdminPassword, LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"
import { WithLocalAdminVersionLock } from "@src/manager/local_admin_mfa"
import { hashPassword } from "@src/manager/password"
import { DeleteUserSessions } from "@src/manager/session"
import { ForgetAiUserKey } from "@src/manager/ai/user_key"
import { RevokeAllMcpConnections } from "@src/manager/mcp_oauth/store"
import { ResetSigninAttempts } from "@src/manager/signin_limit"

/**
 * Resets the local-admin password (`kazamap local-admin reset-password` in the CLI).
 * It is the last resort for someone who lost both the password and the authenticator, so two-factor authentication (TOTP secret and
 * recovery codes) is removed too. Unlike deleting the local_admins row and restarting, the api keeps running, and the password is not
 * written to a file (only to the caller's stdout).
 *
 * SECURITY (authentication):
 * - Only people who can run commands on the server can use it. When changing: add no screen or API endpoint, so a leaked local-admin
 *   password cannot be used to take the account back through the screen.
 * - The version is copied from the table's latest version within the same statement, inside the per-uid lock
 *   (WithLocalAdminVersionLock in local_admin_mfa.ts, as on the other paths). The CLI wrote it, so created_user_uid is NULL (as in the
 *   startup bootstrap).
 * - After writing, as for a password change, the user's sessions, the key that decrypts the AI key, MCP OAuth connections and the
 *   sign-in attempt counter are deleted.
 * - ForgetUserRole is not called: this is another process, so it would not reach a running api's memory, and roles do not change.
 * - API keys are not deleted: local-admin cannot be issued keys, and keys owned by local-admin never authenticate (api_keys.ts).
 */

export interface LocalAdminResetResult {
    uid: string
    password: string
    /** Whether two-factor authentication was removed (true only if it was on) */
    mfa_removed: boolean
    /** Why deleting sessions and the like failed (the password has still been changed) */
    cleanup_error?: string
}

/** The local-admin with this username (present in both users and local_admins), with whether two-factor authentication is on */
export const FindLocalAdmin = (username: string) => First<{ uid: string, subject: string, mfa_enabled: boolean }>(
    `SELECT u.uid, u.subject, a.totp_secret IS NOT NULL AS mfa_enabled
     FROM $T{users_live} AS u
     INNER JOIN $T{local_admins_live} AS a USING (uid)
     WHERE u.provider = $1 AND u.subject = $2`,
    [LOCAL_ADMIN_PROVIDER, username],
)

/** Resets the password and removes two-factor authentication. null if not found (the startup bootstrap only creates one when there are none) */
export const ResetLocalAdminPassword = async (username: string): Promise<LocalAdminResetResult | null> => {
    const found = await FindLocalAdmin(username)
    if (!found) { return null }
    const password = GenerateLocalAdminPassword()
    const hash = await hashPassword(password)
    const written = await WithLocalAdminVersionLock(found.uid, async client => {
        const rows = await Query<{ mfa_removed: boolean }>({
            text: `WITH t AS (SELECT * FROM $T{local_admins} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1),
                   ins AS (
                       INSERT INTO $T{local_admins} (uid, created_user_uid, password_hash, totp_secret, recovery_codes, last_password_change_at)
                       SELECT t.uid, NULL, $2, NULL, NULL, clock_timestamp() FROM t WHERE t.deleted_at IS NULL
                       RETURNING uid
                   )
                   SELECT t.totp_secret IS NOT NULL AS mfa_removed FROM t INNER JOIN ins USING (uid)`,
            values: [found.uid, hash],
        }, client)
        return rows?.[0] ?? null
    })
    // Deleted between reading and taking the lock
    if (!written) { return null }

    const result: LocalAdminResetResult = { uid: found.uid, password, mfa_removed: !!written.mfa_removed }
    try {
        if (RedisValidConfig()) {
            await DeleteUserSessions(found.uid)
            await ResetSigninAttempts("local-admin", found.subject)
        }
        await ForgetAiUserKey(found.uid)
        await RevokeAllMcpConnections(found.uid, "local_admin")
    } catch (e) {
        // The password has changed (the old one no longer works). Sessions that failed to be deleted may remain, so the caller reports it
        result.cleanup_error = (e as Error).message
    }
    return result
}
