import { LOCALE_ID_RE } from "../../plugin-api/index"

// Types and constants of the auth endpoints (users, password links, Firebase and OIDC sign-in, first administrator, user language).
// Shared by the API and the web UI.

export type UserRole = "user" | "admin" | "guest" | "system"

export interface GetUserResult {
    uid: string
    name?: string
    display_name?: string
    email?: string
    role: UserRole
    locale: string
}

export interface GetUserDetailResult extends GetUserResult {
    pg_role?: string
}
/** Purpose of a link for setting a password: a password reset or an invitation */
export type PasswordTokenPurpose = "reset" | "invite"

/** Response of POST /auth/password/token (never says whose token it is; when valid, also includes the password policy to show on the screen) */
export type PasswordTokenView =
    | { status: "valid", purpose: PasswordTokenPurpose, expires_at: string, policy: import("../auth/password_policy").PasswordPolicy | null }
    | { status: "expired", purpose: PasswordTokenPurpose }
    | { status: "used" | "invalid" }

/** Response of GET /auth/provider */
export interface AuthProviderResult {
    provider: string
    /** Whether the sign-in screen shows "forgot password" (type: password and mail can be sent) */
    password_reset: boolean
    /** Only for type: firebase. What the sign-in screen shows. */
    firebase?: FirebaseLoginOptions
}

/**
 * Firebase sign-in methods (providers in auth.yaml). password means email and password.
 * When adding one, also add its button (the SDK provider) to views/login/firebase.tsx in the web UI.
 */
export const FIREBASE_SIGN_IN_PROVIDERS = ["google", "microsoft", "apple", "github", "facebook", "twitter", "yahoo", "password"] as const
export type FirebaseSignInProvider = typeof FIREBASE_SIGN_IN_PROVIDERS[number]

/**
 * The firebase part of GET /auth/provider.
 * The web UI sends its build-time projectId as `?firebase_project_id=` and the API compares it with project_id in auth.yaml.
 */
export interface FirebaseLoginOptions {
    /** Sign-in methods to show (in the order of providers in auth.yaml; the API drops unknown names) */
    providers: FirebaseSignInProvider[]
    /** Whether to show "create an account" (allow_signup in auth.yaml is true and providers includes password) */
    allow_signup: boolean
    /** Whether the sent projectId equals project_id in auth.yaml (if not, the token audience can never pass, so the screen shows no buttons) */
    project_id_match: boolean
}

/** Body of POST /auth/firebase/session. The web UI sends the ID token it got from the SDK once, and it is exchanged for a cookie session. */
export interface FirebaseSessionRequest {
    id_token: string
    /** Sign-in meant to create the first administrator (after the right to create an admin was received; same as `?first_admin=1` of OIDC) */
    first_admin?: boolean
    /**
     * Firebase apiKey (a public value) of the screen's build. The API reads when the user last changed the password from the user's own ID token, and
     * deletes the decryption secrets of AI keys made before that (a Firebase reset never reaches kazamap). Not read when absent.
     */
    api_key?: string
}

/**
 * Response of POST /auth/firebase/session.
 * signed_in: a session (cookie) was created. first_admin: the first administrator is being awaited and the user was noted (the web UI goes to /first-admin, same as the OIDC callback).
 */
export type FirebaseSessionResult = { next: "signed_in" } | { next: "first_admin" }

/** Failure reasons of POST /auth/firebase/session (position is AUTH_FIREBASE) */
export type FirebaseSessionErrorReason =
    | "auth_type_not_firebase"
    | "missing_token"
    | "invalid_token"
    | "provisioning_failed"
    | typeof USER_DISABLED

/** Why an OIDC sign-in did not meet the assurance settings of auth.yaml (require_mfa, require_acr, max_age_seconds) */
export type OidcAssuranceError = "mfa_required" | "acr_mismatch" | "auth_too_old"

/**
 * While the first administrator is awaited, someone not in users came with a Bearer JWT (reason of a 403).
 * The OIDC callback does not use sso_error: it notes the user and sends them to /first-admin of the web UI.
 */
export const FIRST_ADMIN_PENDING = "first_admin_pending"

/** auth.yaml types that use the first-admin marker (password has POST /setup/user for the same purpose; with none everyone is an administrator). Used by the API and the web UI. */
export const FIRST_ADMIN_AUTH_TYPES: readonly string[] = ["oidc", "firebase"]

/**
 * A user disabled by an admin (disabled_at of users_live) tried to get in (reason of a 403). Returned for password and firebase sign-in, Bearer JWTs and API keys.
 * The OIDC callback turns it into a sso_error value and returns to the sign-in screen of the web UI.
 */
export const USER_DISABLED = "user_disabled"

/**
 * The IdP could not be reached during OIDC sign-in (discovery failed in login or callback).
 * Not a bare 502: it becomes a sso_error value and returns to the sign-in screen of the web UI.
 */
export const IDP_UNAVAILABLE = "idp_unavailable"

/**
 * OIDC sign-in did not finish at the IdP (the callback got an error: the user canceled, the IdP rejected it, or the token exchange failed).
 * Not a bare 401: it becomes a sso_error value and returns to the sign-in screen of the web UI (otherwise the user saw only the text "authentication failed").
 */
export const IDP_ERROR = "idp_error"

/** Query parameter that login and callback of the API add to the return URL to tell the sign-in screen why OIDC sign-in was refused (values: OidcAssuranceError, user_disabled, idp_unavailable, idp_error) */
export const SSO_ERROR_PARAM = "sso_error"

/** Response of GET /auth/first_admin. Only whether the first administrator is awaited. */
export interface FirstAdminStatus {
    pending: boolean
}

/** Failure reasons of POST /auth/first_admin/ticket and claim (position is AUTH_FIRST_ADMIN) */
export type FirstAdminErrorReason =
    | "auth_type_not_supported"
    | "not_pending"
    | "setup_mismatch"
    | "ticket_mismatch"
    | "no_identity"
    | "too_many_attempts"
    // Someone disabled before the claim (403)
    | typeof USER_DISABLED

/**
 * Body of PUT /auth/locale. The user's language (users.default_locale), sent by the web UI when the language selector is used.
 * Used for the "copy of" name of duplicates made without a name, and for the language of password reset and invitation mails. null clears it (back to the system default).
 */
export interface SetAuthLocaleRequest {
    locale: string | null
}

/** Response of GET /auth/locale and PUT /auth/locale */
export interface AuthLocale {
    locale: string | null
}

/** Shape of the user's language (ja_JP, en_US, zh_Hant_TW; the same as the screen language keys, LOCALE_ID_RE of plugin-api) */
export const USER_LOCALE_RE = LOCALE_ID_RE
