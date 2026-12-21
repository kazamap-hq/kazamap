import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import clc from "cli-color"
import { AdvisoryLockArgs, Client, First, One, Query, RollbackAndRelease, Rows, ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import { hashPassword } from "@src/manager/password"
import { ForgetUserRole } from "@src/gateway/auth"
import { LockUserVersion } from "@src/manager/user_version"
import { DeleteUserSessions } from "@src/manager/session"
import { ForgetAiUserKey } from "@src/manager/ai/user_key"
import { RevokeAllMcpConnections } from "@src/manager/mcp_oauth/store"
import { ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import type { PasswordPolicy } from "kazamap-shared/auth/password_policy"
import type { LocalAdminAccount } from "kazamap-shared/types/system"
import { AppOrigin } from "@src/manager/public_url"

/**
 * Bootstrap of the server admin account (local-admin).
 * Whatever the auth type in auth.yaml, creates one local-admin when there are none. The break-glass key for signing in before an IdP is
 * set up or when the IdP is broken.
 *
 * - Called at api startup (when the database is configured and its version matches) and right after the initial setup succeeds.
 * - The password comes from KAZAMAP_INITIAL_ADMIN_PASSWORD / KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE if set; otherwise it is generated.
 * - Only a generated password is written to CONFIG_DIR/INITIAL_ADMIN_CREDENTIALS.txt (0600) and stdout (a given password is never
 *   written anywhere).
 * - A forgotten password is reset with `kazamap local-admin reset-password` in the CLI (manager/local_admin_reset.ts; also removes
 *   two-factor authentication). Deleting the local_admins row and restarting also recreates it on the same users row.
 *
 * SECURITY (authentication):
 * - Wrapped in a transaction advisory lock, so only one is created even if several api processes start at once.
 * - The credentials file is written before COMMIT (if writing failed after COMMIT, nobody would know the password), and deleted if
 *   COMMIT fails.
 */

export const LOCAL_ADMIN_PROVIDER = "local-admin"
export const LOCAL_ADMIN_USERNAME = "admin"
export const CREDENTIALS_FILE_NAME = "INITIAL_ADMIN_CREDENTIALS.txt"

/** Minimum length of a given password (generated ones are 20 characters) */
const MIN_PASSWORD_LENGTH = 12

/** Policy when local-admin changes their own password (manager/password_change.ts). Independent of the auth type, so only the same length as a given password is checked */
export const LOCAL_ADMIN_PASSWORD_POLICY: PasswordPolicy = {
    min_length: MIN_PASSWORD_LENGTH,
    upper_case_required: false,
    number_required: false,
    symbol_required: false,
}

type PasswordSource = { password: string, generated: boolean }

/** Generates a password: 15 bytes -> 20 characters of base64url (no + or /, so copying it from a log does not break it). Also used by reset in the CLI */
export const GenerateLocalAdminPassword = (): string => crypto.randomBytes(15).toString("base64url")

/**
 * The password to use: from the environment (inline first, then the file), or generated when neither is set.
 * Throws when the given one is too short or the file cannot be read (never create with a weak password; the operator fixes the setting
 * and restarts).
 */
export const ResolveInitialAdminPassword = (env: NodeJS.ProcessEnv = process.env): PasswordSource => {
    let password: string | undefined
    if (env.KAZAMAP_INITIAL_ADMIN_PASSWORD) {
        password = env.KAZAMAP_INITIAL_ADMIN_PASSWORD
    } else if (env.KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE) {
        // Docker secrets and the like end with a newline, so drop it
        password = fs.readFileSync(env.KAZAMAP_INITIAL_ADMIN_PASSWORD_FILE, "utf8").replace(/\r?\n$/, "")
    }
    if (password === undefined) {
        return { password: GenerateLocalAdminPassword(), generated: true }
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
        throw new Error(`KAZAMAP_INITIAL_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`)
    }
    return { password, generated: false }
}

/** URL of the sign-in screen, built from the public URL (only the path when there is none) */
const loginUrl = (): string => `${AppOrigin() ?? ""}/admin/login`

/** Contents of the credentials file */
export const CredentialsText = (password: string, url: string): string => [
    "kazamap: initial server admin account (local-admin)",
    "",
    `Login URL:  ${url}`,
    `Username:   ${LOCAL_ADMIN_USERNAME}`,
    `Password:   ${password}`,
    "",
    "Save this password - it will NOT be shown again.",
    "Delete this file after you save the password.",
    "",
].join("\n")

/**
 * Status of the server admin accounts (GET /system/local_admin; a section of system settings).
 * SECURITY (secrets): returns only whether two-factor authentication is on, the recovery codes left and when the password was last
 * changed (never the hash or the TOTP secret).
 */
export const LocalAdminAccounts = async (): Promise<LocalAdminAccount[]> => {
    const rows = await Rows<Omit<LocalAdminAccount, "last_password_change_at"> & { last_password_change_at: Date | null }>(
        `SELECT u.uid, u.subject AS username, a.totp_secret IS NOT NULL AS mfa_enabled,
                CASE WHEN a.totp_secret IS NULL THEN 0 ELSE COALESCE(pg_catalog.cardinality(a.recovery_codes), 0) END AS recovery_codes_left,
                a.last_password_change_at
         FROM $T{users_live} AS u
         INNER JOIN $T{local_admins_live} AS a USING (uid)
         WHERE u.provider = $1
         ORDER BY u.subject, u.uid`,
        [LOCAL_ADMIN_PROVIDER],
    ) ?? []
    return rows.map(r => ({ ...r, last_password_change_at: r.last_password_change_at ? new Date(r.last_password_change_at).toISOString() : null }))
}

const credentialsPath = (): string => path.resolve(process.env.CONFIG_DIR!, CREDENTIALS_FILE_NAME)

/** Writes with 0600 (mode only applies to new files, so chmod as well in case it already exists) */
const writeCredentials = (file: string, text: string) => {
    fs.writeFileSync(file, text, { mode: 0o600 })
    fs.chmodSync(file, 0o600)
}

const printBanner = (password: string, url: string, file: string | null) => {
    const line = "=".repeat(60)
    console.info([
        "",
        clc.yellow(line),
        clc.yellow("  kazamap: first-run bootstrap (server admin account: local-admin)"),
        clc.yellow(line),
        "",
        `  Login URL:  ${url}`,
        `  Username:   ${LOCAL_ADMIN_USERNAME}`,
        `  Password:   ${password}`,
        "",
        file ? `  Saved to: ${file}` : "  (could not save to a file)",
        "",
        "  ⚠ Save this password — it will NOT be shown again.",
        file ? "  ⚠ Delete the credential file after you save the password." : "",
        "",
        clc.yellow(line),
        "",
    ].join("\n"))
}

/**
 * Creates local-admin when there are none. true if created. false when the database is not set up, one already exists, or it fails
 * (failures are only logged; the api keeps running).
 */
export const EnsureLocalAdmin = async (): Promise<boolean> => {
    if (!DBValidConfig()) { return false }

    // If one exists (the path taken on every restart), return without taking the lock
    try {
        const cnt = await One("SELECT COUNT(1) FROM $T{local_admins_live}")
        if (Number(cnt) > 0) { return false }
    } catch (e) {
        console.error("[LOCAL_ADMIN]", "failed to check local admins", (e as Error).message)
        return false
    }

    let source: PasswordSource
    try {
        source = ResolveInitialAdminPassword()
    } catch (e) {
        console.error("[LOCAL_ADMIN]", clc.red((e as Error).message), "- local admin was not created")
        return false
    }

    const client = await Client(true)
    let file: string | null = null
    let committed = false
    try {
        // Only one is created even if api processes on the same database and schema start at once (released when the transaction ends)
        const lock = AdvisoryLockArgs("local_admins:create")
        await Query({ text: `SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, values: lock.values }, client)
        const cnt = await One("SELECT COUNT(1) FROM $T{local_admins_live}", [], client)
        if (Number(cnt) > 0) { return false }

        // When the row was deleted to recreate the password, reuse the same users row
        const user = await First<{ uid: string, role: string }>(
            `SELECT uid, role FROM $T{users_live} WHERE provider = $1 AND subject = $2`,
            [LOCAL_ADMIN_PROVIDER, LOCAL_ADMIN_USERNAME], client,
        )
        let uid = user?.uid
        if (!uid) {
            uid = await One(
                `INSERT INTO $T{users} (provider, subject, display_name, role)
                 VALUES ($1, $2, $2, 'admin') RETURNING uid`,
                [LOCAL_ADMIN_PROVIDER, LOCAL_ADMIN_USERNAME], client,
            ) as string
        } else if (user!.role !== "admin") {
            // local-admin is always admin (it is the last key, so restore it if demoted). users is append-only, so add a new row.
            // Copy the table's latest version within the same statement (INSERT ... SELECT FROM users_live breaks the refresh trigger, and
            // reading then writing would revert other changes made in between). Serialized per uid with other versions written at the same moment
            await LockUserVersion(uid, client)
            await Query({
                text: `INSERT INTO $T{users} (uid, created_user_uid, properties, tags, status, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles, sql_write, default_locale, disabled_at)
                       SELECT t.uid, t.created_user_uid, t.properties, t.tags, t.status, $2, $3, t.email, t.password_hash, t.display_name, 'admin', t.pg_role, t.pg_roles, t.sql_write, t.default_locale, t.disabled_at
                       FROM (SELECT * FROM $T{users} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t`,
                values: [uid, LOCAL_ADMIN_PROVIDER, LOCAL_ADMIN_USERNAME],
            }, client)
        }

        const passwordHash = await hashPassword(source.password)
        await Query({
            text: `INSERT INTO $T{local_admins} (uid, password_hash, last_password_change_at) VALUES ($1, $2, clock_timestamp())`,
            values: [uid, passwordHash],
        }, client)

        const url = loginUrl()
        if (source.generated) {
            try {
                file = credentialsPath()
                writeCredentials(file, CredentialsText(source.password, url))
            } catch (e) {
                // Still created when the file cannot be written (read-only volume and the like): the password is printed to stdout
                console.warn("[LOCAL_ADMIN]", "failed to write the credentials file", (e as Error).message)
                file = null
            }
        }

        await Query({ text: "COMMIT" }, client)
        committed = true
        ForgetUserRole(uid)
        if (user) {
            // Recreated (local_admins row deleted and restarted, e.g. when a leak is suspected): as on other password paths, delete the
            // previous sessions and the key that decrypts the AI key. If that fails, the recreation is done anyway, so log and continue
            try {
                if (RedisValidConfig()) { await DeleteUserSessions(uid) }
                await ForgetAiUserKey(uid)
                // Revoke MCP OAuth connections too (local-admin is never shown the consent screen, so usually there are none)
                await RevokeAllMcpConnections(uid, "local_admin")
            } catch (e) {
                console.error("[LOCAL_ADMIN]", clc.red("failed to delete the previous sessions / AI key of the local admin"), (e as Error).message)
            }
        }

        if (source.generated) {
            printBanner(source.password, url, file)
        } else {
            console.info("[LOCAL_ADMIN]", clc.green(`local admin "${LOCAL_ADMIN_USERNAME}" created with the given password`))
        }
        return true
    } catch (e) {
        console.error("[LOCAL_ADMIN]", "failed to create the local admin", (e as Error).message)
        return false
    } finally {
        if (!committed && file) {
            // Do not leave the password of an account that was not created
            try { fs.unlinkSync(file) } catch { /* fine if it is gone */ }
        }
        await RollbackAndRelease(client)
    }
}
