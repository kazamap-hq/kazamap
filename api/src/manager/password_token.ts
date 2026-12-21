import crypto from "node:crypto"
import _ from "ansuko"
import { Delete, Get, Incr, Put, Swap } from "kazamap-shared/helpers/redis"
import type { PasswordTokenPurpose } from "kazamap-shared/types/auth"

/**
 * Tokens for links that set a password. Shared by resets (by the user or an admin) and invitations.
 *
 * - A token is 32 random bytes (base64url). Redis (redis-app) holds only its SHA-256 hash (`pwtoken:<hash>`).
 * - Single use: once used it is replaced by a "used" marker (SET ... XX KEEPTTL GET; a single command, so even two uses at the same
 *   time let only one through).
 * - After the expiry (per purpose) the key is kept for TOMBSTONE_SEC so the screen can tell "expired" from "used" (expiry is judged by
 *   expires_at in the value).
 * - Only the latest token per user (`pwtoken_user:<uid>` holds the latest hash). Issuing a new one deletes the previous (it becomes "invalid").
 *
 * SECURITY (authentication):
 * - Instead of deleting on use (GETDEL), the token is replaced by a marker so expired and used can be told apart. The marker holds no uid.
 * - The plaintext token is never stored (returned once at issue, to be put in a link sent by mail or returned to the admin).
 * - Verification only looks up the key of the SHA-256 hash (no comparison whose timing could reveal the token).
 */

export type { PasswordTokenPurpose }

/** Lifetimes: 30 minutes for resets, 7 days for invitations */
export const PASSWORD_TOKEN_TTL_SEC: Record<PasswordTokenPurpose, number> = {
    reset: 30 * 60,
    invite: 7 * 24 * 60 * 60,
}

/** How long the marker stays after the expiry so "expired" and "used" can still be told */
export const TOMBSTONE_SEC = 24 * 60 * 60

const TOKEN_BYTES = 32
/** 32 bytes of base64url (43 characters, no padding) */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

const tokenKey = (hash: string) => `pwtoken:${hash}`
const userKey = (uid: string) => `pwtoken_user:${uid}`
const hashOf = (token: string) => crypto.createHash("sha256").update(token).digest("hex")

interface StoredToken {
    user_uid: string
    purpose: PasswordTokenPurpose
    /** Expiry (ISO 8601) */
    expires_at: string
}
interface UsedToken {
    used: true
}

export type PasswordTokenState =
    | { status: "valid", user_uid: string, purpose: PasswordTokenPurpose, expires_at: string }
    | { status: "expired", purpose: PasswordTokenPurpose }
    | { status: "used" }
    /** Malformed or not found (deleted by issuing a new one, or the marker also expired) */
    | { status: "invalid" }

const stateOf = (value: unknown, now: number): PasswordTokenState => {
    if (!_.isPlainObject(value)) { return { status: "invalid" } }
    if ((value as UsedToken).used === true) { return { status: "used" } }
    const v = value as StoredToken
    if (!v.user_uid || !v.purpose || !v.expires_at) { return { status: "invalid" } }
    if (Date.parse(v.expires_at) <= now) { return { status: "expired", purpose: v.purpose } }
    return { status: "valid", user_uid: v.user_uid, purpose: v.purpose, expires_at: v.expires_at }
}

/** Issues a token. The returned plaintext token is not stored, so the caller turns it into a link. Deletes the user's previous token */
export const IssuePasswordToken = async (userUid: string, purpose: PasswordTokenPurpose): Promise<{ token: string, expires_at: string }> => {
    const token = crypto.randomBytes(TOKEN_BYTES).toString("base64url")
    const hash = hashOf(token)
    const ttl = PASSWORD_TOKEN_TTL_SEC[purpose]
    const expires_at = new Date(Date.now() + ttl * 1000).toISOString()
    await Put(tokenKey(hash), { user_uid: userUid, purpose, expires_at } satisfies StoredToken, true, ttl + TOMBSTONE_SEC)
    // Replace the latest hash and delete the one it replaced (if two are issued at once, each deletes its predecessor, so only the last remains)
    const previous = await Swap(userKey(userUid), { hash }, { ttlSec: ttl + TOMBSTONE_SEC })
    if (_.isString(previous?.hash) && previous.hash !== hash) {
        await Delete(tokenKey(previous.hash))
    }
    return { token, expires_at }
}

/** Looks at a token's state without using it (for the screen) */
export const InspectPasswordToken = async (token: unknown): Promise<PasswordTokenState> => {
    if (!_.isString(token) || !TOKEN_RE.test(token)) { return { status: "invalid" } }
    return stateOf(await Get(tokenKey(hashOf(token))), Date.now())
}

/**
 * Uses a token. Only a valid token is marked used and returned (other states are returned as they are).
 * Not restored if something fails afterwards (writing users and so on); the user requests a new one.
 */
export const ConsumePasswordToken = async (token: unknown): Promise<PasswordTokenState> => {
    if (!_.isString(token) || !TOKEN_RE.test(token)) { return { status: "invalid" } }
    const key = tokenKey(hashOf(token))
    const previous = await Swap(key, { used: true } satisfies UsedToken, { existing: true })
    const state = stateOf(previous, Date.now())
    if (state.status === "expired") {
        // An expired token is not marked used (put the value back so it keeps showing "expired")
        await Swap(key, previous!, { existing: true })
    }
    if (state.status === "valid") {
        await deleteLatestIf(state.user_uid, hashOf(token))
    }
    return state
}

/** State of the last token issued to the user (the admin user list shows the invitation expiry). invalid if none was issued or it was used */
export const LatestPasswordToken = async (userUid: string): Promise<PasswordTokenState> => {
    const latest = await Get(userKey(userUid))
    if (!_.isString(latest?.hash)) { return { status: "invalid" } }
    return stateOf(await Get(tokenKey(latest.hash)), Date.now())
}

/**
 * Invalidates the user's token (cancelling an invitation; opening the link then shows "invalid").
 * A token reissued at the same moment may survive, but cancelling also deletes the user, so SetPasswordWithToken fails to find the user
 * even if it is used.
 */
export const RevokePasswordTokens = async (userUid: string): Promise<void> => {
    const latest = await Get(userKey(userUid))
    await Delete([userKey(userUid), ...(_.isString(latest?.hash) ? [tokenKey(latest.hash)] : [])])
}

/** Deletes the latest hash if it is this token (no reason to keep it after use) */
const deleteLatestIf = async (userUid: string, hash: string) => {
    const latest = await Get(userKey(userUid))
    if (latest?.hash === hash) { await Delete(userKey(userUid)) }
}

/** Default limit for "forgot password" (mails per hour to the same address; changed with reset_limit_per_hour in auth.yaml) */
export const DEFAULT_RESET_LIMIT_PER_HOUR = 3
export const RESET_WINDOW_SEC = 60 * 60

/** Counter key: lower-cased and hashed with SHA-256 so the address itself is not kept (as in signin_limit.ts) */
export const ResetRequestKey = (email: string): string =>
    `pwreset_requests:${crypto.createHash("sha256").update(email.toLowerCase()).digest("hex")}`

/**
 * Counts one "forgot password" request; true if a mail may be sent. Unknown addresses are counted the same way, so the counting does not
 * reveal whether an address is registered. No per-client (IP) limit until the number of proxies in front (trusted_proxies) is known.
 */
export const CountResetRequest = async (email: string, limitPerHour: number = DEFAULT_RESET_LIMIT_PER_HOUR): Promise<boolean> =>
    (await Incr(ResetRequestKey(email), RESET_WINDOW_SEC)) <= limitPerHour
