import crypto from "node:crypto"
import { Delete, Incr } from "kazamap-shared/helpers/redis"

/**
 * Sign-in attempt limit (against brute force). Used by POST /auth/signin (password), POST /auth/admin_signin (local-admin) and
 * POST /auth/first_admin/ticket and claim (first admin).
 *
 * - Attempts are counted per account (the email / username entered) in a fixed window (WINDOW_SEC).
 *   Not per IP: behind the web UI's nginx or a load balancer everyone has the same IP, and with the api exposed directly X-Real-IP can be forged.
 * - Counted before verification, so even parallel requests get no more than MAX_ATTEMPTS verifications per window (counting afterwards
 *   would let the parallel requests made before counting through).
 * - Cleared on success (the user's own typos are not carried over).
 * - Unknown accounts are counted the same way, so the counting does not reveal whether an account exists.
 *
 * SECURITY (authentication): the limit is per account, so a third party hammering an account also locks out its owner for the window
 * (an accepted limitation). Unlock by waiting for the window to end, or by deleting `signin_attempts:*` in Redis.
 */

export const MAX_ATTEMPTS = 10
export const WINDOW_SEC = 15 * 60

const KEY_PREFIX = "signin_attempts:"

/** first-admin is for the first admin endpoints (POST /auth/first_admin/ticket and claim; there is one pending claim, so one key) */
export type SigninKind = "password" | "local-admin" | "first-admin"

/**
 * Counter key. Lower-cased so case differences are not counted separately (the caller has trimmed it).
 * Hashed with SHA-256 so emails are not kept as Redis keys.
 */
export const SigninAttemptKey = (kind: SigninKind, identifier: string): string =>
    `${KEY_PREFIX}${kind}:${crypto.createHash("sha256").update(identifier.toLowerCase()).digest("hex")}`

/** Counts one attempt; true if verification may proceed (up to the MAX_ATTEMPTS-th within the window) */
export const CountSigninAttempt = async (kind: SigninKind, identifier: string): Promise<boolean> =>
    (await Incr(SigninAttemptKey(kind, identifier), WINDOW_SEC)) <= MAX_ATTEMPTS

/** Clears the count after a success */
export const ResetSigninAttempts = async (kind: SigninKind, identifier: string): Promise<void> => {
    await Delete(SigninAttemptKey(kind, identifier))
}
