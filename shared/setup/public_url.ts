import { ENV_REF_PREFIX } from "./env"

// The web UI's URL (public_url in app.yaml). Kept in shared because the API (sign-in, links in mails) and the web UI
// (the "values to register with the IdP" in setup and system settings) build it the same way.
// Does not read process.env (it is loaded in browsers too). ${KZ_ENV_PUBLIC_URL} is expanded on the API side (api/src/manager/public_url.ts).

/** SECURITY (secrets): the only environment variable public_url may reference. Other KZ_ENV_ names are rejected: public_url is shown on screens and in mails, so a secret variable there could be read out */
export const PUBLIC_URL_ENV_NAME = `${ENV_REF_PREFIX}PUBLIC_URL`

/** The environment variable reference public_url may contain (expanded only when the whole value is exactly this string) */
export const PUBLIC_URL_ENV_REF = `\${${PUBLIC_URL_ENV_NAME}}`

/**
 * Normalizes to the shape of the web UI's URL (origin only, without the trailing /). Returns null otherwise.
 * Scheme must be http or https; a path (other than /), query, fragment or user info is rejected.
 */
export const NormalizePublicUrl = (value: unknown): string | null => {
    if (typeof value !== "string" || value.trim() === "") { return null }
    let url: URL
    try {
        url = new URL(value.trim())
    } catch {
        return null
    }
    if (!["http:", "https:"].includes(url.protocol)) { return null }
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") { return null }
    // new URL drops an empty query or fragment ("http://a/?", "http://a/#"), so check the original string too
    if (/[?#]/.test(value)) { return null }
    return url.origin
}

/**
 * Why setup or system settings rejects the value (null if accepted). Empty or unset is null (falls back to the environment variable).
 * env_name: contains ${...} but is not exactly ${KZ_ENV_PUBLIC_URL}; invalid: not a URL of the right shape.
 */
export const PublicUrlError = (value: unknown): "env_name" | "invalid" | null => {
    if (value === undefined || value === null || value === "") { return null }
    if (typeof value !== "string") { return "invalid" }
    if (value.includes("${")) { return value === PUBLIC_URL_ENV_REF ? null : "env_name" }
    return NormalizePublicUrl(value) ? null : "invalid"
}

/** The API's URL when neither public_url nor the API_BASE_URL environment variable is set (for development; directly to the API) */
export const DEFAULT_API_BASE_URL = "http://localhost:3000"

/** The API's URL from the web UI's URL (origin); the web UI's nginx or vite passes /api to the API */
export const ApiBaseOfPublicUrl = (publicUrl: string): string => `${publicUrl}/api`

/** OIDC callback URL (registered with the IdP). apiBase is the API's URL ({public_url}/api or the API_BASE_URL environment variable) */
export const OidcRedirectUriOf = (apiBase: string): string => `${apiBase.replace(/\/$/, "")}/auth/callback`

/** Top of the web UI (/ on apiBase's origin). Default return URL after sign-out and the sign-in link in temporary password mails */
export const AppTopUrlOf = (apiBase: string): string => `${new URL(apiBase).origin}/`

/** The API's environment values used to turn a draft public_url into the API's URL (hints of GET /setup/builtins and /setup/current) */
export interface PublicUrlEnv {
    /** API_BASE_URL environment variable (null if absent) */
    env_api_base_url: string | null
    /** ${KZ_ENV_PUBLIC_URL} expanded and normalized to an origin (null if absent or malformed) */
    kz_env_public_url: string | null
}

/**
 * The API's URL from a draft public_url (for the web UI's "values to register with the IdP"). Same order as the API's ApiBaseUrl:
 * public_url (${KZ_ENV_PUBLIC_URL} expanded) -> API_BASE_URL environment variable -> DEFAULT_API_BASE_URL. Unusable values count as absent.
 */
export const ApiBaseOfDraft = (value: unknown, env: PublicUrlEnv): string => {
    const url = value === PUBLIC_URL_ENV_REF ? env.kz_env_public_url : NormalizePublicUrl(value)
    return url ? ApiBaseOfPublicUrl(url) : env.env_api_base_url || DEFAULT_API_BASE_URL
}

/** Initial public_url in setup (origin of API_BASE_URL). null if absent or unreadable; the screen then uses the origin it is opened on */
export const EnvPublicUrlOf = (env: PublicUrlEnv): string | null => {
    try {
        return env.env_api_base_url ? new URL(env.env_api_base_url).origin : null
    } catch {
        return null
    }
}

/**
 * Values to register with the IdP (callback URL, default return URL after sign-out) from a draft public_url, built the same way as
 * the API's sign-in. If API_BASE_URL is not a valid URL there is no return URL (the API builds it from the same value).
 */
export const OidcRegisterUrlsOf = (publicUrl: unknown, env: PublicUrlEnv): { redirectUri: string, postLogout?: string } => {
    const apiBase = ApiBaseOfDraft(publicUrl, env)
    try {
        return { redirectUri: OidcRedirectUriOf(apiBase), postLogout: AppTopUrlOf(apiBase) }
    } catch {
        return { redirectUri: OidcRedirectUriOf(apiBase) }
    }
}
