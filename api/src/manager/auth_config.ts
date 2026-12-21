import * as oidcClient from "openid-client"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AuthOptions } from "kazamap-shared/types"
import { FIREBASE_SIGN_IN_PROVIDERS, type FirebaseLoginOptions, type FirebaseSignInProvider, type OidcAssuranceError } from "kazamap-shared/types/auth"
import _ from "ansuko"
import { RequireMfaEnabled } from "kazamap-shared/helpers/oidc_assurance"
import { ExpandEnv as expandEnv } from "@src/manager/util"
import { ApiBaseUrl } from "@src/manager/public_url"
import { AppTopUrlOf, OidcRedirectUriOf } from "kazamap-shared/setup/public_url"

/**
 * The whole system has a single authentication method.
 * Reads `auth.yaml` (a single AuthOptions object written by setup) from CONFIG_DIR, like db.yaml (not through node-config).
 * Also holds the OIDC sign-in URLs and the checks on ID token claims (MFA, acr, max_age, Firebase sign-in providers).
 */

// Caches reused for the process lifetime (auth settings / openid-client Configuration)
let authCache: AuthOptions | undefined
let oidcConfigCache: oidcClient.Configuration | undefined
/** The GetConfig value authCache was built from. GetConfig returns the same object until it re-reads, so a different one means auth.yaml changed */
let authSource: AuthOptions | false | undefined

const expandSecrets = (auth: AuthOptions): AuthOptions => {
    if (auth.type === "oidc") {
        return {
            ...auth,
            client_id: auth.client_id ? expandEnv(auth.client_id) : undefined,
            client_secret: expandEnv(auth.client_secret),
            issuer_url: auth.issuer_url ? expandEnv(auth.issuer_url) : undefined,
            logout_url: auth.logout_url ? expandEnv(auth.logout_url) : undefined,
            post_logout_redirect_uri: auth.post_logout_redirect_uri ? expandEnv(auth.post_logout_redirect_uri) : undefined,
        }
    }
    return auth
}

/** Reads auth.yaml and returns the single authentication setting (equivalent to type: "none" when not set) */
export const getAuthConfig = (): AuthOptions => {
    // Reading goes through shared/helpers/config.ts (the same path as writing, so the cache after Put is used as is).
    // GetConfig re-reads auth.yaml written by other processes or edited by hand, so when the source value changes, the expanded value
    // and the discovery result are dropped. authCache holds the value after ${ENV} expansion.
    const parsed = GetConfig<AuthOptions>("auth")
    if (authCache && parsed === authSource) return authCache
    resetAuthConfigCache()
    authSource = parsed
    authCache = parsed ? expandSecrets(parsed) : { type: "none" }
    return authCache
}

/** Drops the caches (call after the settings change) */
export const resetAuthConfigCache = (): void => {
    authCache = undefined
    authSource = undefined
    oidcConfigCache = undefined
}

/** The OIDC callback URL (registered with the IdP). Sign-in and the value shown in setup use the same one */
export const OidcRedirectUri = (): string => OidcRedirectUriOf(ApiBaseUrl())

/** The web UI's top (/ of the public URL). Also the sign-in link in temporary password emails */
export const AppTopUrl = (): string => AppTopUrlOf(ApiBaseUrl())

/** Default destination after sign-out (when auth.yaml has no post_logout_redirect_uri): the top of the public URL */
export const DefaultPostLogoutRedirectUri = AppTopUrl

/** Link to set a password (password reset and invitations): /password/set of the public URL (a web UI screen) */
export const PasswordSetUrl = (token: string): string => {
    const url = new URL("/password/set", new URL(ApiBaseUrl()).origin)
    // SECURITY (authentication): the token goes in the fragment, which is never sent to the server, so it stays out of the nginx and
    // upstream access logs. When changing: do not move it to the query string.
    url.hash = new URLSearchParams({ token }).toString()
    return url.href
}

/** amr values that require_mfa reads as "authenticated with multiple factors" (RFC 8176) */
const MFA_AMR_VALUES = ["mfa", "otp", "hwk"]

/** The authentication strength settings of type: oidc in auth.yaml (require_mfa, require_acr, max_age_seconds). null unless oidc */
const oidcAssurance = (): { requireMfa: boolean, requireAcr?: string, maxAgeSeconds?: number } | null => {
    const auth = getAuthConfig()
    if (auth.type !== "oidc") { return null }
    const maxAge = Number(auth.max_age_seconds)
    return {
        requireMfa: RequireMfaEnabled(auth.require_mfa),
        requireAcr: typeof auth.require_acr === "string" && auth.require_acr.trim() !== "" ? auth.require_acr.trim() : undefined,
        maxAgeSeconds: Number.isFinite(maxAge) && maxAge > 0 ? Math.floor(maxAge) : undefined,
    }
}

/**
 * Parameters added to the authorization request sent to the IdP.
 * require_acr becomes acr_values, max_age_seconds becomes max_age. There is no standard parameter for require_mfa alone, so nothing is
 * added for it (the returned amr is checked instead).
 */
export const OidcAuthRequestParams = (): Record<string, string> => {
    const a = oidcAssurance()
    return {
        ...(a?.requireAcr ? { acr_values: a.requireAcr } : {}),
        ...(a?.maxAgeSeconds ? { max_age: String(a.maxAgeSeconds) } : {}),
    }
}

export type { OidcAssuranceError }

/**
 * What is logged when the check fails: the claim names and the values of amr, acr and auth_time only (never values such as sub or email).
 * Lets the operator see what the IdP returns and fix the setting or the IdP.
 */
export const OidcAssuranceLog = (claims: Record<string, unknown>) => ({
    claims: Object.keys(claims).sort(),
    amr: claims.amr,
    acr: claims.acr,
    auth_time: claims.auth_time,
})

/**
 * Whether the claims of an ID token (already verified: signature and so on) meet the authentication strength settings in auth.yaml.
 * null if they do.
 * SECURITY (authentication): both the sign-in callback and Bearer JWTs must use this. When changing: keep both; checking only one lets
 * the other bypass the settings.
 * - require_mfa: amr contains one of MFA_AMR_VALUES
 * - require_acr: acr exactly matches one of the space-separated values (written like acr_values)
 * - max_age_seconds: no more than that many seconds since auth_time (fails without auth_time)
 * With an IdP that does not return these claims, no one can sign in with OIDC (local-admin uses a separate path and still can).
 */
export const CheckOidcAssurance = (claims: Record<string, unknown>, now: number = Date.now()): OidcAssuranceError | null => {
    const a = oidcAssurance()
    if (!a) { return null }
    if (a.requireMfa) {
        const amr = Array.isArray(claims.amr) ? claims.amr : []
        if (!amr.some(v => MFA_AMR_VALUES.includes(v))) { return "mfa_required" }
    }
    // acr_values may list several space-separated values (OIDC Core 3.1.2.1). The IdP authenticates with one of them and returns it in acr
    if (a.requireAcr && !a.requireAcr.split(/\s+/).includes(claims.acr as string)) { return "acr_mismatch" }
    if (a.maxAgeSeconds) {
        const authTime = claims.auth_time
        if (typeof authTime !== "number" || !Number.isFinite(authTime) || (authTime + a.maxAgeSeconds) * 1000 < now) { return "auth_too_old" }
    }
    return null
}

/** Sign-in providers when providers is omitted in auth.yaml */
const DEFAULT_FIREBASE_PROVIDERS: FirebaseSignInProvider[] = ["google"]

/** Sign-in providers in auth.yaml order, without unknown names and duplicates. Only google when omitted */
export const FirebaseProviders = (auth: Extract<AuthOptions, { type: "firebase" }>): FirebaseSignInProvider[] => {
    if (!Array.isArray(auth.providers)) { return DEFAULT_FIREBASE_PROVIDERS }
    return _.uniq(auth.providers.filter((p): p is FirebaseSignInProvider => (FIREBASE_SIGN_IN_PROVIDERS as readonly unknown[]).includes(p)))
}

/** Unknown names in providers of auth.yaml (for the startup log and the warning in FirebaseLoginOptionsOf) */
export const UnknownFirebaseProviders = (auth: Extract<AuthOptions, { type: "firebase" }>): unknown[] =>
    Array.isArray(auth.providers) ? auth.providers.filter(p => !(FIREBASE_SIGN_IN_PROVIDERS as readonly unknown[]).includes(p)) : []

/** Sign-in providers that are never accepted (firebase.sign_in_provider). Anyone can create an anonymous account, so allowing it would let anyone become a user */
const FIREBASE_DENIED_SIGN_IN_PROVIDERS = ["anonymous"]

/**
 * Whether the ID token's sign-in provider (firebase.sign_in_provider) is accepted.
 * SECURITY (authentication): anonymous, and tokens without the firebase claim (real Firebase ID tokens always have it), are rejected.
 * Other providers pass even when not in providers of auth.yaml: providers only chooses the buttons on the screen; which methods can sign
 * in is decided by the Firebase project's settings.
 */
export const FirebaseSignInAllowed = (claims: Record<string, unknown>): boolean => {
    const signIn = (claims.firebase as { sign_in_provider?: unknown } | undefined)?.sign_in_provider
    return typeof signIn === "string" && !!signIn && !FIREBASE_DENIED_SIGN_IN_PROVIDERS.includes(signIn)
}

/**
 * The firebase part of GET /auth/provider. projectId is the web UI's build-time value sent as `?firebase_project_id=`
 */
export const FirebaseLoginOptionsOf = (auth: Extract<AuthOptions, { type: "firebase" }>, projectId: unknown): FirebaseLoginOptions => {
    const providers = FirebaseProviders(auth)
    return {
        providers,
        allow_signup: auth.allow_signup === true && providers.includes("password"),
        project_id_match: typeof projectId === "string" && !!auth.project_id && projectId === auth.project_id,
    }
}

/** Resolves issuer_url (a fixed value for firebase) */
const resolveIssuerUrl = (auth: Extract<AuthOptions, { type: "oidc" | "firebase" }>): string => {
    if (auth.type === "firebase") {
        return `https://securetoken.google.com/${auth.project_id}`
    }
    return auth.issuer_url!
}

/** Returns the openid-client Configuration for OIDC / Firebase (discovery only the first time) */
export const getOidcConfig = async (): Promise<oidcClient.Configuration> => {
    // Read auth first: if auth.yaml changed, the discovery result is dropped here
    const auth = getAuthConfig()
    if (oidcConfigCache) return oidcConfigCache

    if (auth.type !== "oidc" && auth.type !== "firebase") {
        throw new Error(`auth type does not use OIDC: ${auth.type}`)
    }

    const issuerUrl = new URL(resolveIssuerUrl(auth))

    let cfg: oidcClient.Configuration
    if (auth.type === "firebase") {
        // Firebase's discovery differs from standard OIDC, so it is set up by hand
        cfg = new oidcClient.Configuration(
            {
                issuer: issuerUrl.href,
                jwks_uri: "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com",
                authorization_endpoint: "",
                token_endpoint: "",
            } as oidcClient.ServerMetadata,
            auth.project_id,
        )
    } else {
        cfg = await oidcClient.discovery(issuerUrl, auth.client_id!, auth.client_secret)
    }

    // If auth.yaml changed during discovery, do not keep the result for the old settings
    if (authCache === auth) { oidcConfigCache = cfg }
    return cfg
}
