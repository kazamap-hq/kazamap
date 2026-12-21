import type { Auth, AuthProvider, User as FirebaseUser } from "firebase/auth"
import type { FirebaseSignInProvider } from "kazamap-shared/types/auth"

/**
 * Firebase sign-in. The SDK is used only while signing in.
 * - The settings (apiKey, authDomain, projectId) are build-time `VITE_FIREBASE_*` values (changing them requires rebuilding the web UI).
 * - The SDK is loaded only for the firebase auth type (dynamic import, so other auth types do not get heavier).
 * - Sign-in uses a popup. If it is blocked (popup-blocked and so on), it falls back to a redirect. To survive the redirect,
 *   the sign-in state is kept in the tab's sessionStorage (browserSessionPersistence). As soon as the ID token is obtained, signOut is called
 *   (from then on the cookie session is used; no Firebase token stays in storage).
 *
 * SECURITY (authentication): the ID token is sent only to the api's `POST /auth/firebase/session`. Never show it on screen or put it in URLs or logs.
 */

/** Firebase settings at build time. Unless all three are set, firebase sign-in is not offered (the screen shows an error). */
const CONFIG = {
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY as string | undefined,
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined,
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined,
}

/** The build-time projectId (compared with project_id in the api's auth.yaml). null if the settings are incomplete. */
export const FIREBASE_BUILD_PROJECT_ID: string | null = CONFIG.apiKey && CONFIG.authDomain && CONFIG.projectId ? CONFIG.projectId : null

/** The build-time apiKey (a public value). Passed to the api when exchanging for a session, so it can read when the password was changed. */
export const FIREBASE_BUILD_API_KEY: string | null = FIREBASE_BUILD_PROJECT_ID ? CONFIG.apiKey ?? null : null

let authPromise: Promise<Auth> | null = null

/** Loads the SDK and creates the named kazamap app only once. */
const firebaseAuth = (): Promise<Auth> => {
    authPromise ??= (async () => {
        const [{ initializeApp }, { initializeAuth, browserSessionPersistence, browserPopupRedirectResolver }] = await Promise.all([
            import("firebase/app"),
            import("firebase/auth"),
        ])
        const app = initializeApp({ apiKey: CONFIG.apiKey, authDomain: CONFIG.authDomain, projectId: CONFIG.projectId }, "kazamap")
        return initializeAuth(app, { persistence: browserSessionPersistence, popupRedirectResolver: browserPopupRedirectResolver })
    })()
    // If loading fails, load again on the next call
    authPromise.catch(() => { authPromise = null })
    return authPromise
}

/** Preloads the SDK when the screen is shown (loading only after the button press would lengthen the wait before the popup). */
export const FirebasePreload = () => { firebaseAuth().catch(e => console.warn("[Firebase]", "load failed", e)) }

/** Language of the emails Firebase sends (password reset) and of the popup: the first 2 characters of the kazamap language (e.g. ja_JP). */
const withLanguage = async (locale: string): Promise<Auth> => {
    const auth = await firebaseAuth()
    auth.languageCode = locale.slice(0, 2)
    return auth
}

/** SDK providers (password is separate). When adding a button, also update FIREBASE_SIGN_IN_PROVIDERS in shared. */
const providerOf = async (id: Exclude<FirebaseSignInProvider, "password">): Promise<AuthProvider> => {
    const { GoogleAuthProvider, OAuthProvider, GithubAuthProvider, FacebookAuthProvider, TwitterAuthProvider } = await import("firebase/auth")
    switch (id) {
        case "google": {
            const p = new GoogleAuthProvider()
            // Always let people with several accounts choose (so a shared device does not sign in as the previous person)
            p.setCustomParameters({ prompt: "select_account" })
            return p
        }
        case "microsoft": return new OAuthProvider("microsoft.com")
        case "apple": return new OAuthProvider("apple.com")
        case "github": return new GithubAuthProvider()
        case "facebook": return new FacebookAuthProvider()
        case "twitter": return new TwitterAuthProvider()
        case "yahoo": return new OAuthProvider("yahoo.com")
    }
}

/** Error code of a Firebase SDK error (auth/...). null for anything else. */
export const FirebaseErrorCode = (e: unknown): string | null => {
    const code = (e as { code?: unknown } | null)?.code
    return typeof code === "string" && code.startsWith("auth/") ? code : null
}

/**
 * Takes the ID token and ends the SDK sign-in (from then on the api session is used; nothing stays in storage).
 * emailVerified is not required: the email in users is not necessarily the person's own.
 */
const takeToken = async (auth: Auth, user: FirebaseUser): Promise<string> => {
    const { signOut } = await import("firebase/auth")
    try {
        return await user.getIdToken()
    } finally {
        await signOut(auth).catch(e => console.warn("[Firebase]", "signOut failed", FirebaseErrorCode(e)))
    }
}

/** Errors meaning the popup could not be opened (then redirect instead) */
const POPUP_UNAVAILABLE = ["auth/popup-blocked", "auth/operation-not-supported-in-this-environment"]

/**
 * Signs in with a provider such as Google. Returns the ID token.
 * If the popup is blocked, switches to a redirect and returns null (the page navigates away; after returning, FirebaseRedirectResult receives the result).
 */
export const FirebaseSignInWithProvider = async (id: Exclude<FirebaseSignInProvider, "password">, locale: string): Promise<string | null> => {
    const auth = await withLanguage(locale)
    const { signInWithPopup, signInWithRedirect } = await import("firebase/auth")
    const provider = await providerOf(id)
    try {
        const cred = await signInWithPopup(auth, provider)
        return await takeToken(auth, cred.user)
    } catch (e) {
        if (!POPUP_UNAVAILABLE.includes(FirebaseErrorCode(e) ?? "")) { throw e }
        await signInWithRedirect(auth, provider)
        return null
    }
}

/** Result after returning from a redirect (call when the sign-in screen is shown). null if there was no redirect. */
export const FirebaseRedirectResult = async (locale: string): Promise<string | null> => {
    const auth = await withLanguage(locale)
    const { getRedirectResult } = await import("firebase/auth")
    const cred = await getRedirectResult(auth)
    return cred ? takeToken(auth, cred.user) : null
}

/** Signs in with email and password. Returns the ID token. */
export const FirebaseSignInWithPassword = async (email: string, password: string, locale: string): Promise<string> => {
    const auth = await withLanguage(locale)
    const { signInWithEmailAndPassword } = await import("firebase/auth")
    const cred = await signInWithEmailAndPassword(auth, email, password)
    return takeToken(auth, cred.user)
}

/** Creates an account (and signs in as soon as it is created). Returns the ID token. */
export const FirebaseSignUp = async (email: string, password: string, locale: string): Promise<string> => {
    const auth = await withLanguage(locale)
    const { createUserWithEmailAndPassword } = await import("firebase/auth")
    const cred = await createUserWithEmailAndPassword(auth, email, password)
    return takeToken(auth, cred.user)
}

/**
 * Sends the password reset email (Firebase sends it). Whether the address is registered is not shown on screen (against enumeration);
 * if Firebase's email enumeration protection is off, user-not-found is returned and is also treated as sent.
 */
export const FirebaseSendPasswordReset = async (email: string, locale: string): Promise<void> => {
    const auth = await withLanguage(locale)
    const { sendPasswordResetEmail } = await import("firebase/auth")
    try {
        await sendPasswordResetEmail(auth, email)
    } catch (e) {
        if (FirebaseErrorCode(e) === "auth/user-not-found") { return }
        throw e
    }
}

/** Whether the SDK left a sign-in state in this tab's sessionStorage (closed before exchange, or signOut failed) */
const hasStoredUser = (): boolean => {
    try {
        return Object.keys(window.sessionStorage).some(k => k.startsWith("firebase:authUser:"))
    } catch {
        return false
    }
}

/**
 * Ends the SDK sign-in on sign-out too. It was already ended right after the exchange, so normally this does nothing.
 * When the SDK is not loaded and nothing is left in storage (not firebase, or not signed in in this tab), the SDK is not loaded.
 */
export const FirebaseSignOut = async (): Promise<void> => {
    if (!authPromise && !hasStoredUser()) { return }
    try {
        const auth = await firebaseAuth()
        const { signOut } = await import("firebase/auth")
        await signOut(auth)
    } catch (e) {
        console.warn("[Firebase]", "signOut failed", FirebaseErrorCode(e))
    }
}
