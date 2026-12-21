import { User } from "@src/gateway/auth"
import crypto from "crypto"
import { AddMember, Delete, Get, Members, Put } from "kazamap-shared/helpers/redis"

// Sessions in Redis (session:<sid>) and the per-user sets of sids used to delete all of a user's sessions.
const SESSION_TTL_SEC = 86400 // 24h
const COOKIE_NAME = "kazamap_sid"
const KEY_PREFIX = "session:"
/** Pattern of session keys (for counting; kazamap redis flush --sessions) */
export const SESSION_KEY_PATTERN = `${KEY_PREFIX}*`
/** Per-user set of sids (to delete all of a user's sessions when the password changes) */
const USER_KEY_PREFIX = "user_sessions:"

export interface SessionData {
    user: User
    /** OIDC state parameter (checked between login and callback) */
    oidcState?: string
    /** PKCE code_verifier (checked between login and callback) */
    pkceVerifier?: string
    /**
     * The api URL login built redirect_uri from. The redirect_uri of the token exchange must exactly equal the authorization request's
     * (RFC 6749 4.1.3), so the callback builds it from this value even if public_url changed while the user was at the IdP.
     */
    oidcApiBase?: string
    /** The original URL to redirect to after sign-in */
    returnTo?: string
    /** The OIDC ID token (passed to the IdP's end_session_endpoint as id_token_hint on logout) */
    idToken?: string
    /**
     * A sign-in intended to create the first admin (GET /auth/login?first_admin=1; set only while one is pending).
     * When set, the callback keeps even an existing user in pendingFirstAdmin instead of signing them in (so an existing user can be
     * made admin after a reissue).
     */
    firstAdminIntent?: boolean
    /** The identity back from the IdP while the first admin is pending (kept by the callback, used by POST /auth/first_admin/claim; user stays guest) */
    pendingFirstAdmin?: { iss: string, sub: string, email?: string, name?: string }
}

const key = (sid: string) => `${KEY_PREFIX}${sid}`
const userKey = (uid: string) => `${USER_KEY_PREFIX}${uid}`

/**
 * Adds the sid of a signed-in user (a user with uid) to their set. The set's lifetime is extended to the session's at each addition.
 * Expired sids may remain in the set, but deleting a session that no longer exists does nothing.
 */
const indexSession = async (sid: string, user: SessionData["user"] | undefined) => {
    if (!user?.uid) { return }
    await AddMember(userKey(user.uid), sid, SESSION_TTL_SEC)
}

/** Creates a session and returns its sid (32 random bytes, hex) */
export const createSession = async (data: SessionData): Promise<string> => {
    const sid = crypto.randomBytes(32).toString("hex")
    await Put(key(sid), data, true, SESSION_TTL_SEC)
    await indexSession(sid, data.user)
    return sid
}

export const getSession = async (sid: string): Promise<SessionData | null> =>
    (await Get(key(sid))) as SessionData | null

export const updateSession = async (sid: string, data: Partial<SessionData>): Promise<void> => {
    await Put(key(sid), data, "merge", SESSION_TTL_SEC)
    // OIDC creates a guest session first and puts the user in at the callback
    await indexSession(sid, data.user)
}

export const deleteSession = async (sid: string): Promise<void> => {
    await Delete(key(sid))
}

/**
 * Deletes all of the user's sessions (after a password reset and the like). Returns the number deleted.
 *
 * SECURITY (authentication): only sessions put in the set by createSession/updateSession with a user that has a uid are found here.
 * When changing: every path that stores a signed-in user in a session must go through indexSession, or it survives a password change.
 */
export const DeleteUserSessions = async (uid: string): Promise<number> => {
    const sids = await Members(userKey(uid))
    const deleted = sids.length ? await Delete(sids.map(key)) : 0
    await Delete(userKey(uid))
    return deleted
}

/**
 * Deletes every session (after switching to another database: users differ, so sessions holding uids of the previous database must not
 * remain). Sessions in the middle of signing in (guests holding only the OIDC state) are deleted too. Returns the number deleted.
 */
export const DeleteAllSessions = async (): Promise<number> =>
    await Delete([`${KEY_PREFIX}*`, `${USER_KEY_PREFIX}*`])

export const sessionCookieOptions = (secure: boolean) => ({
    httpOnly: true,
    secure,
    sameSite: "lax" as const,
    maxAge: SESSION_TTL_SEC * 1000,
    path: "/",
})

export { COOKIE_NAME }
