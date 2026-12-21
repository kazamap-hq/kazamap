// Reads the Firebase user's account with their ID token (accounts:lookup of Identity Toolkit; no Admin SDK or service account).
// Only the time the password was last changed is used: Firebase password resets never reach kazamap, so it is compared at the next sign-in.
//
// SECURITY (authentication):
// - Only pass ID tokens already verified by VerifyIdToken. Requests go only to the fixed Google URL. When changing: never build the URL
//   from settings or input.
// - apiKey is the web UI's public build-time value (sent by the web UI). With an apiKey of another project the token does not pass and
//   the lookup fails, which does nothing (the user just keeps their own key).
// - Failures (unreachable, timeout, unexpected shape) return null and do not stop the sign-in. Never log the ID token or apiKey.

const LOOKUP_URL = "https://identitytoolkit.googleapis.com/v1/accounts:lookup"
const LOOKUP_TIMEOUT_MS = 5000
/** Shape of a Firebase web apiKey (39 characters starting with AIza; accepted a little more broadly) */
const API_KEY_PATTERN = /^[A-Za-z0-9_-]{20,64}$/

let failureLogged = false

/** When the user last changed their password (null for sign-ins without a password, or when it cannot be read) */
export const FirebasePasswordUpdatedAt = async (idToken: string, apiKey: string): Promise<Date | null> => {
    if (!API_KEY_PATTERN.test(apiKey)) { return null }
    try {
        const res = await fetch(`${LOOKUP_URL}?key=${encodeURIComponent(apiKey)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ idToken }),
            signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        })
        if (!res.ok) { throw new Error(`status ${res.status}`) }
        const body = await res.json() as { users?: { passwordUpdatedAt?: unknown }[] }
        const at = Number(body.users?.[0]?.passwordUpdatedAt)
        return Number.isFinite(at) && at > 0 ? new Date(at) : null
    } catch (e) {
        if (!failureLogged) {
            failureLogged = true
            console.warn("[FirebaseLookup]", "could not read passwordUpdatedAt (the AI key is kept)", e instanceof Error ? e.message : e)
        }
        return null
    }
}
