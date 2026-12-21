import crypto from "node:crypto"
import _ from "ansuko"
import type pg from "pg"
import { AdvisoryLockArgs, Client, First, Query, RollbackAndRelease } from "kazamap-shared/helpers/db"
import { Delete, Get, Set } from "kazamap-shared/helpers/redis"
import { ForgetUserRole, type User } from "@src/gateway/auth"
import { AuditLog } from "@src/manager/audit_log"
import { LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"
import { verifyPassword } from "@src/manager/password"
import { DeleteUserSessions } from "@src/manager/session"
import { ForgetAiUserKey } from "@src/manager/ai/user_key"
import { CountSigninAttempt, ResetSigninAttempts } from "@src/manager/signin_limit"
import { Base32Encode, ClaimTotpStep, GenerateTotpSecret, IsTotpCodeShape, TotpUri, VerifyTotp } from "@src/manager/totp"

/**
 * Enrolling, removing and verifying two-factor authentication (TOTP) for local-admin.
 * Optional, chosen by the user themselves (there is no setting that makes it mandatory). `type: password` users do not have it (they use an IdP for that).
 *
 * - Enrollment has two steps: setup creates a secret and keeps it in Redis for 10 minutes (not in the database) -> enable adds a
 *   local_admins version once a code passes.
 * - The secret is stored in totp_secret as plaintext (verification needs the original value; a leaked database dump defeats the
 *   second factor).
 * - 10 single-use recovery codes, stored as SHA-256. Using one adds a version without it.
 * - Enabling deletes all of the user's sessions (service/auth.ts recreates the calling screen's session, as for a password change).
 *
 * SECURITY (authentication, MFA):
 * - Who the user is comes only from the session's uid. Cannot be called with an API key (local-admin cannot have keys, but isApi is
 *   checked too).
 * - Wrong current passwords and codes are added to the same attempt counter as sign-in (manager/signin_limit.ts), so these endpoints
 *   cannot be used for guessing.
 * - Versions are added in a transaction holding a per-uid advisory lock, copying the table's latest version within the same statement
 *   (reading then writing would revert a version written in between; if the same recovery code arrives twice at once, only one passes).
 * - Never log secrets, codes or recovery codes ([AUTH_AUDIT] records only who did what).
 */

export const RECOVERY_CODE_COUNT = 10
/** Lifetime of a pending secret (seconds) */
export const TOTP_PENDING_TTL_SEC = 10 * 60

const RECOVERY_CODE_BYTES = 10
/** Number of characters in a recovery code, without separators (base32 has 5 bits per character) */
const RECOVERY_CODE_LENGTH = RECOVERY_CODE_BYTES * 8 / 5
const PENDING_KEY_PREFIX = "totp_pending:"

export type MfaError =
    | "not_supported"
    | "already_enabled"
    | "not_enabled"
    | "setup_expired"
    | "current_password_invalid"
    | "invalid_totp"
    | "too_many_attempts"

export interface LocalAdminRow {
    uid: string
    subject: string
    password_hash: string
    totp_secret: string | null
    recovery_codes: string[] | null
}

const isLocalAdmin = (user: User | undefined): user is User & { uid: string } =>
    !!user?.uid && !user.isApi && user.provider === LOCAL_ADMIN_PROVIDER

const loadAdmin = (uid: string): Promise<LocalAdminRow | null> => First<LocalAdminRow>(
    `SELECT u.uid, u.subject, a.password_hash, a.totp_secret, a.recovery_codes
     FROM $T{users_live} AS u
     INNER JOIN $T{local_admins_live} AS a USING (uid)
     WHERE u.provider = $1 AND u.uid = $2`,
    [LOCAL_ADMIN_PROVIDER, uid],
)

/** Normalizes an input code (TOTP or recovery code) for comparison (ignores separators, spaces and case) */
const normalizeCode = (code: string): string => code.replace(/[^0-9A-Za-z]/g, "").toUpperCase()
const hashRecoveryCode = (code: string): string => crypto.createHash("sha256").update(normalizeCode(code)).digest("hex")

/** Recovery codes (80 random bits as 16 base32 characters, shown in groups of 4) */
const generateRecoveryCodes = (): string[] => _.range(RECOVERY_CODE_COUNT)
    .map(() => Base32Encode(crypto.randomBytes(RECOVERY_CODE_BYTES)).match(/.{4}/g)!.join("-"))

/**
 * Runs work that adds local_admins versions in a transaction holding a per-uid lock (COMMIT when fn returns).
 * SECURITY (authentication): every path that adds a version (here and password_change.ts) must go through this. Adding outside the
 * lock misses a version added at the same time and reverts it.
 */
export const WithLocalAdminVersionLock = async <T>(uid: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
    const client: pg.PoolClient = await Client(true)
    try {
        const lock = AdvisoryLockArgs(`local_admins:mfa:${uid}`)
        await Query({ text: `SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, values: lock.values }, client)
        const result = await fn(client)
        await Query({ text: "COMMIT" }, client)
        return result
    } finally {
        await RollbackAndRelease(client)
    }
}

/**
 * Adds a local_admins version: after taking the per-uid lock, copies the table's latest (not deleted) version within the same statement.
 * totp and codes are the expressions used when copying (t is the latest version); where is the condition for adding. null if nothing was added.
 * The expressions are fixed SQL fragments from this file; values go through $2 and later.
 */
const writeVersion = (
    uid: string, totp: string, codes: string, where: string, values: unknown[],
): Promise<{ recovery_codes: string[] | null } | null> => WithLocalAdminVersionLock(uid, async client => {
    const rows = await Query<{ recovery_codes: string[] | null }>({
        text: `INSERT INTO $T{local_admins} (uid, created_user_uid, password_hash, totp_secret, recovery_codes, last_password_change_at)
               SELECT t.uid, t.uid, t.password_hash, ${totp}, ${codes}, t.last_password_change_at
               FROM (SELECT * FROM $T{local_admins} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t
               WHERE t.deleted_at IS NULL AND ${where}
               RETURNING recovery_codes`,
        values: [uid, ...values],
    }, client)
    return rows?.[0] ?? null
})

/**
 * Verifies the second factor. Without separators and spaces, 6 digits are a TOTP code, 16 characters a recovery code (used up on
 * success); any other shape fails. Used by sign-in (service/auth.ts), removal and regenerating recovery codes.
 * SECURITY (authentication): the caller must count the attempt before calling.
 */
export const VerifySecondFactor = async (admin: LocalAdminRow, codeInput: unknown): Promise<"totp" | "recovery" | null> => {
    const code = _.isString(codeInput) ? normalizeCode(codeInput) : ""
    if (!code || !admin.totp_secret) { return null }
    if (IsTotpCodeShape(code)) {
        const step = VerifyTotp(admin.totp_secret, code)
        if (step === null || !(await ClaimTotpStep(admin.uid, step))) { return null }
        return "totp"
    }
    // Do not touch the database unless it has the length of a recovery code
    if (code.length !== RECOVERY_CODE_LENGTH) { return null }
    const hash = hashRecoveryCode(code)
    const used = await writeVersion(admin.uid, "t.totp_secret", "pg_catalog.array_remove(t.recovery_codes, $2::text)",
        "t.totp_secret IS NOT NULL AND $2::text = ANY(t.recovery_codes)", [hash])
    if (!used) { return null }
    AuditLog("AUTH", "mfa_recovery_code_used", { uid: admin.uid, pgRole: null }, { left: used.recovery_codes?.length ?? 0 })
    return "recovery"
}

/** Status added to GET /auth/me (local-admin only; null for others) */
export const MfaStatusOf = async (user: User | undefined): Promise<{ mfaEnabled: boolean, recoveryCodesLeft: number } | null> => {
    if (!isLocalAdmin(user)) { return null }
    const admin = await loadAdmin(user.uid)
    if (!admin) { return null }
    return { mfaEnabled: !!admin.totp_secret, recoveryCodesLeft: admin.totp_secret ? admin.recovery_codes?.length ?? 0 : 0 }
}

/** Verifies the current password (after counting the attempt). null if it passes */
const checkPassword = async (admin: LocalAdminRow, input: unknown): Promise<MfaError | null> => {
    const current = _.isString(input) ? input : ""
    if (!current) { return "current_password_invalid" }
    if (!(await CountSigninAttempt("local-admin", admin.subject))) { return "too_many_attempts" }
    if (!(await verifyPassword(current, admin.password_hash))) { return "current_password_invalid" }
    return null
}

/**
 * POST /auth/totp/setup: creates a new secret and keeps it pending (not enabled yet).
 * The secret and the authenticator URL are visible only in this response. Starting over discards the previous pending secret.
 */
export const SetupTotp = async (user: User | undefined, currentPassword: unknown, host?: string): Promise<MfaError | { secret: string, uri: string }> => {
    if (!isLocalAdmin(user)) { return "not_supported" }
    const admin = await loadAdmin(user.uid)
    if (!admin) { return "not_supported" }
    if (admin.totp_secret) { return "already_enabled" }
    const failed = await checkPassword(admin, currentPassword)
    if (failed) { return failed }
    await ResetSigninAttempts("local-admin", admin.subject)

    const secret = GenerateTotpSecret()
    await Set(PENDING_KEY_PREFIX + admin.uid, { secret }, TOTP_PENDING_TTL_SEC)
    return { secret, uri: TotpUri(secret, admin.subject, host) }
}

/**
 * POST /auth/totp/enable: enables it when a code passes with the pending secret.
 * The recovery codes are visible only in this response. All of the user's sessions are deleted (the caller recreates its own).
 */
export const EnableTotp = async (user: User | undefined, codeInput: unknown): Promise<MfaError | { recoveryCodes: string[] }> => {
    if (!isLocalAdmin(user)) { return "not_supported" }
    const admin = await loadAdmin(user.uid)
    if (!admin) { return "not_supported" }
    if (admin.totp_secret) { return "already_enabled" }
    const pending = (await Get(PENDING_KEY_PREFIX + admin.uid)) as { secret?: string } | null
    if (!pending?.secret) { return "setup_expired" }

    // Separators and spaces are ignored, as at sign-in (VerifySecondFactor)
    const code = _.isString(codeInput) ? normalizeCode(codeInput) : ""
    if (!(await CountSigninAttempt("local-admin", admin.subject))) { return "too_many_attempts" }
    const step = VerifyTotp(pending.secret, code)
    if (step === null || !(await ClaimTotpStep(admin.uid, step))) { return "invalid_totp" }

    const recoveryCodes = generateRecoveryCodes()
    const written = await writeVersion(admin.uid, "$2::text", "$3::text[]", "t.totp_secret IS NULL", [pending.secret, recoveryCodes.map(hashRecoveryCode)])
    // Another enable at the same time passed first
    if (!written) { return "already_enabled" }
    await Delete(PENDING_KEY_PREFIX + admin.uid)
    await ResetSigninAttempts("local-admin", admin.subject)
    ForgetUserRole(admin.uid)
    await DeleteUserSessions(admin.uid)
    // As on the other paths that delete sessions (password change), also delete the key that decrypts the user's AI key
    await ForgetAiUserKey(admin.uid)
    AuditLog("AUTH", "mfa_enabled", { uid: admin.uid, pgRole: null })
    return { recoveryCodes }
}

/** Verifies both the password and the second factor of an enrolled user (before removal or regeneration). Returns admin if both pass */
const checkBoth = async (user: User | undefined, currentPassword: unknown, code: unknown): Promise<MfaError | LocalAdminRow> => {
    if (!isLocalAdmin(user)) { return "not_supported" }
    const admin = await loadAdmin(user.uid)
    if (!admin) { return "not_supported" }
    if (!admin.totp_secret) { return "not_enabled" }
    const failed = await checkPassword(admin, currentPassword)
    if (failed) { return failed }
    if (!(await VerifySecondFactor(admin, code))) { return "invalid_totp" }
    await ResetSigninAttempts("local-admin", admin.subject)
    return admin
}

/** POST /auth/totp/disable: removes it with the password and a code (or recovery code). Adds a version with the secret and recovery codes cleared */
export const DisableTotp = async (user: User | undefined, currentPassword: unknown, code: unknown): Promise<MfaError | true> => {
    const admin = await checkBoth(user, currentPassword, code)
    if (_.isString(admin)) { return admin }
    const written = await writeVersion(admin.uid, "NULL", "NULL", "t.totp_secret IS NOT NULL", [])
    if (!written) { return "not_enabled" }
    AuditLog("AUTH", "mfa_disabled", { uid: admin.uid, pgRole: null })
    return true
}

/** POST /auth/totp/recovery_codes: regenerates the recovery codes (the old ones stop working). The new codes are visible only in this response */
export const RegenerateRecoveryCodes = async (user: User | undefined, currentPassword: unknown, code: unknown): Promise<MfaError | { recoveryCodes: string[] }> => {
    const admin = await checkBoth(user, currentPassword, code)
    if (_.isString(admin)) { return admin }
    const recoveryCodes = generateRecoveryCodes()
    const written = await writeVersion(admin.uid, "t.totp_secret", "$2::text[]", "t.totp_secret IS NOT NULL", [recoveryCodes.map(hashRecoveryCode)])
    if (!written) { return "not_enabled" }
    AuditLog("AUTH", "mfa_recovery_codes_regenerated", { uid: admin.uid, pgRole: null })
    return { recoveryCodes }
}
