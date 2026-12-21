import _ from "ansuko"
import { First, Query } from "kazamap-shared/helpers/db"
import { PasswordPolicyOf, ValidatePasswordPolicy, type PasswordPolicy, type PasswordPolicyError } from "kazamap-shared/auth/password_policy"
import { ForgetUserRole } from "@src/gateway/auth"
import { AppTopUrl, getAuthConfig, PasswordSetUrl } from "@src/manager/auth_config"
import { CurrentMail, SendMail } from "@src/manager/mail"
import { FillText, MailTextsFor } from "@src/manager/mail_texts"
import { hashPassword, PASSWORD_SUBJECT_MATCH, PasswordSubject } from "@src/manager/password"
import {
    ConsumePasswordToken,
    CountResetRequest,
    InspectPasswordToken,
    IssuePasswordToken,
    PASSWORD_TOKEN_TTL_SEC,
    type PasswordTokenPurpose,
} from "@src/manager/password_token"
import type { PasswordTokenView } from "kazamap-shared/types/auth"
import type { PasswordLinkResult } from "kazamap-shared/types/users"
import { DeleteUserSessions } from "@src/manager/session"
import { ForgetAiUserKey } from "@src/manager/ai/user_key"
import { RevokeAllMcpConnections } from "@src/manager/mcp_oauth/store"
import { ResetSigninAttempts } from "@src/manager/signin_limit"
import { WithUserVersionLock } from "@src/manager/user_version"

/**
 * Password reset and invitation links. Tokens are in manager/password_token.ts.
 * Only for type: password users (provider = 'password'). local-admin is break-glass and excluded (it uses the CLI and regeneration at startup).
 *
 * SECURITY (authentication):
 * - "Forgot password" returns the same response whether or not the address is registered and whether or not sending worked. Only the
 *   counting (Redis INCR) happens before the response; looking up the user, issuing the token and sending happen after it, so not even
 *   the time taken reveals whether the account exists. When changing: keep that split.
 * - When a password is set, a new users version is added (password_change_required cleared, failed_login_attempts and locked_until
 *   removed), all of the user's sessions are deleted, and the sign-in attempt counter is cleared. The user is not signed in automatically.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Keys removed from properties (not carried over after a reset) */
const RESET_PROPERTY_KEYS = ["password_change_required", "failed_login_attempts", "locked_until"]

export interface PasswordUserRow {
    uid: string
    properties: Record<string, unknown> | null
    tags: string[] | null
    status: string | null
    subject: string
    email: string | null
    display_name: string | null
    role: string
    pg_role: string | null
    default_locale: string | null
    /** No password yet (invitation pending) */
    invited: boolean
}

const USER_COLUMNS = "uid, properties, tags, status, subject, email, display_name, role, pg_role, default_locale, (password_hash IS NULL) AS invited"

/** Whether "Forgot password" is offered (type: password and mail in app.yaml can send). password_reset of GET /auth/providers */
export const PasswordResetAvailable = (): boolean => getAuthConfig().type === "password" && !!CurrentMail()

/** The password policy shown on the screen (null unless type: password) */
export const CurrentPasswordPolicy = (): PasswordPolicy | null => PasswordPolicyOf(getAuthConfig())

/** Mail text (plain text, with the expiry and "ignore this if you did not ask for it"). Wording is the English in mail_texts.ts and the language pack's translations */
export const PasswordLinkMail = (purpose: PasswordTokenPurpose, locale: string, url: string): { subject: string, text: string } => {
    const minutes = Math.round(PASSWORD_TOKEN_TTL_SEC[purpose] / 60)
    const days = Math.round(minutes / (60 * 24))
    const t = MailTextsFor(locale)
    return purpose === "invite"
        ? { subject: t.invite_subject, text: FillText(t.invite_body, { url, days }) }
        : { subject: t.reset_subject, text: FillText(t.reset_body, { url, minutes }) }
}

/**
 * Mail text for a temporary password (plain text). The password is written as is (when the admin chose to hand it over by mail).
 * It says the password must be changed at the first sign-in (password_change_required) and to delete the mail after signing in.
 */
export const TempPasswordMail = (locale: string, url: string, email: string, password: string): { subject: string, text: string } => {
    const t = MailTextsFor(locale)
    return { subject: t.temp_password_subject, text: FillText(t.temp_password_body, { url, email, password }) }
}

/** Sends a temporary password by mail (to the created user's address). Throws if it cannot be sent. SendMail hides credentials */
export const SendTempPasswordMail = async (email: string, password: string): Promise<void> => {
    const mail = CurrentMail()
    if (!mail) { throw new Error("mail_not_configured") }
    await SendMail({ to: [email], ...TempPasswordMail(mail.defaultLocale, AppTopUrl(), email, password) })
}

/** Looks up a password user by uid or by subject (email) */
export const LoadPasswordUser = (where: "uid" | "subject", value: string) =>
    First<PasswordUserRow>(`SELECT ${USER_COLUMNS} FROM $T{users_live} WHERE ${where === "subject" ? PASSWORD_SUBJECT_MATCH : "provider = 'password' AND uid = $1"}`, [value])

/** Sends the link by mail (only to the email in users; throws no_email if there is none) */
const sendLink = async (user: PasswordUserRow, purpose: PasswordTokenPurpose, url: string) => {
    const mail = CurrentMail()
    if (!mail) { throw new Error("mail_not_configured") }
    if (!user.email) { throw new Error("no_email") }
    await SendMail({ to: [user.email], ...PasswordLinkMail(purpose, user.default_locale || mail.defaultLocale, url) })
}

export type ForgotResult = "invalid_email" | "password_reset_disabled" | true

/**
 * Accepts POST /auth/password/forgot. When the result is true, run deferred after the response (without awaiting it).
 * SECURITY (authentication): exceeding the limit, an unknown address and a failed send all look the same in the response (they end
 * inside deferred).
 */
export const AcceptPasswordForgot = async (emailInput: unknown): Promise<{ result: ForgotResult, deferred?: () => Promise<void> }> => {
    const auth = getAuthConfig()
    if (auth.type !== "password" || !CurrentMail()) { return { result: "password_reset_disabled" } }
    // Case-insensitive (PasswordSubject, as in post_signin)
    const email = _.isString(emailInput) ? PasswordSubject(emailInput) : ""
    if (!EMAIL_RE.test(email)) { return { result: "invalid_email" } }
    const allowed = await CountResetRequest(email, auth.reset_limit_per_hour)
    return {
        result: true,
        deferred: async () => {
            if (!allowed) { return }
            const user = await LoadPasswordUser("subject", email)
            if (!user) { return }
            const { token } = await IssuePasswordToken(user.uid, "reset")
            await sendLink(user, "reset", PasswordSetUrl(token))
        },
    }
}

export type { PasswordLinkResult }

/**
 * POST /users/:uid/password_link (admin). With send, mails it to the user; otherwise returns the link (the admin hands it over another way).
 * Only for type: password users (provider = 'password'); local-admin and OIDC users get not_password_user.
 * Without a password yet (invitation pending) it is an invitation link (7 days); otherwise a reset link (30 minutes). Also re-sends invitations.
 */
export const IssuePasswordLink = async (uid: string, send: boolean): Promise<PasswordLinkResult | string> => {
    if (getAuthConfig().type !== "password") { return "auth_type_not_password" }
    const user = await LoadPasswordUser("uid", uid)
    if (!user) { return "not_password_user" }
    if (send && !CurrentMail()) { return "mail_not_configured" }
    if (send && !user.email) { return "no_email" }
    const purpose: PasswordTokenPurpose = user.invited ? "invite" : "reset"
    const { token, expires_at } = await IssuePasswordToken(user.uid, purpose)
    const url = PasswordSetUrl(token)
    if (!send) { return { sent: false, url, expires_at } }
    try {
        await sendLink(user, purpose, url)
    } catch (e) {
        // SendMail has already hidden credentials
        console.warn("[PasswordReset]", "failed to send the link", (e as Error)?.message)
        return "mail_send_failed"
    }
    return { sent: true, expires_at }
}

/** POST /auth/password/token. Only the state and purpose (never whose token it is); the policy for the screen too when valid */
export const ViewPasswordToken = async (token: unknown): Promise<PasswordTokenView> => {
    const state = await InspectPasswordToken(token)
    if (state.status === "valid") {
        return { status: "valid", purpose: state.purpose, expires_at: state.expires_at, policy: CurrentPasswordPolicy() }
    }
    return state
}

/** Failure codes of POST /auth/password/set */
export type SetPasswordError =
    | "auth_type_not_password"
    | "token_invalid"
    | "token_expired"
    | "token_used"
    | PasswordPolicyError

/**
 * Sets a password with a token. The policy is checked before the token is used (the link still works after a policy failure).
 * Throws if writing fails after the token was used (the token is not restored).
 */
export const SetPasswordWithToken = async (token: unknown, password: unknown): Promise<SetPasswordError | true> => {
    const auth = getAuthConfig()
    if (auth.type !== "password") { return "auth_type_not_password" }
    const policy = ValidatePasswordPolicy(_.isString(password) ? password : undefined, auth)
    if (policy !== true) { return policy }

    const state = await ConsumePasswordToken(token)
    if (state.status === "expired") { return "token_expired" }
    if (state.status === "used") { return "token_used" }
    if (state.status !== "valid") { return "token_invalid" }

    // Not usable if the user was deleted or is no longer a password user after the token was issued
    const user = await LoadPasswordUser("uid", state.user_uid)
    if (!user) { return "token_invalid" }

    await WritePasswordVersion(user, password as string)
    return true
}

/**
 * Adds a new password version for a password user, deletes all of their sessions and clears the sign-in attempt counter (shared by
 * setting via a link and changing it oneself in manager/password_change.ts). password_change_required and the like are cleared.
 */
export const WritePasswordVersion = async (user: PasswordUserRow, password: string): Promise<void> => {
    const passwordHash = await hashPassword(password)
    // users is append-only, so add a new version, copied from the table's latest version within the same statement (INSERT ... SELECT
    // FROM users_live breaks the refresh trigger). SECURITY (authorization): do not write from the row read earlier (user): an admin may
    // change grants (export_granted), roles and so on while scrypt runs (hundreds of ms, and with a reset link the user picks the timing),
    // and they would be reverted to old values. Nothing is written if the user was deleted (invitation cancelled).
    // The user wrote this version (created_user_uid; in live the first version's value is the creator). Serialized per uid with other
    // versions written at the same moment
    await WithUserVersionLock(user.uid, client => Query({
        text: `INSERT INTO $T{users} (uid, created_user_uid, properties, tags, status, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles, sql_write, default_locale, disabled_at)
               SELECT t.uid, $1, NULLIF(COALESCE(t.properties::jsonb, '{}'::jsonb) - $3::text[], '{}'::jsonb)::json, t.tags, t.status, 'password', t.subject,
                      t.email, $2, t.display_name, t.role, t.pg_role, t.pg_roles, t.sql_write, t.default_locale, t.disabled_at
               FROM (SELECT * FROM $T{users} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t
               WHERE t.deleted_at IS NULL`,
        values: [user.uid, passwordHash, RESET_PROPERTY_KEYS],
    }, client))
    ForgetUserRole(user.uid)
    await DeleteUserSessions(user.uid)
    // Also delete the key that decrypts the user's AI key (a password change may mean someone else learned it)
    await ForgetAiUserKey(user.uid)
    // Also disconnect all connected AI clients (MCP OAuth connections)
    await RevokeAllMcpConnections(user.uid, "password")
    await ResetSigninAttempts("password", user.subject)
}
