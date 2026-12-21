import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { GetSqlMode } from "kazamap-shared/helpers/db"
import { ACCESS_ROLES, type SqlAccess } from "kazamap-shared/types/queries"
import type { AppConfig } from "kazamap-shared/types/setup"
import {
    MCP_OAUTH_DEFAULT_ACCESS_TOKEN_TTL_SEC,
    MCP_OAUTH_DEFAULT_REDIRECT_URIS,
    MCP_OAUTH_DEFAULT_REFRESH_TOKEN_TTL_DAYS,
    MCP_OAUTH_MAX_ACCESS_TOKEN_TTL_SEC,
    MCP_OAUTH_MAX_REFRESH_TOKEN_TTL_DAYS,
} from "kazamap-shared/types/mcp_oauth"
import type { RequestEvent } from "@src/app"
import { ConfiguredApiBaseUrl } from "@src/manager/public_url"

// Settings, URLs and redirect URI rules of the remote MCP OAuth.
//
// SECURITY (authorization server):
// - URLs (issuer, resource, endpoints) are built from public_url (-> API_BASE_URL). Without either, from the request's Host and
//   X-Forwarded-Proto (nginx passes $http_host with the port). A forged Host only yields metadata and codes for that Host and does
//   not affect anyone else's requests.
// - issuer is the origin (no path). AS metadata is at /.well-known/oauth-authorization-server, PRM at
//   /.well-known/oauth-protected-resource/api/mcp (the RFC 9728 form with the path inserted).
// - Redirect URIs: https or loopback (http on localhost, 127.0.0.1, [::1]) only; no fragment or userinfo. Loopback matches whatever
//   the port (RFC 8252 7.3); everything else must match the string exactly. In strict mode only ai.mcp_oauth.redirect_uris (default:
//   the main clients) and allow_loopback.

const DAY_MS = 24 * 60 * 60 * 1000

/** Cookie that marks the browser that opened authorize (binds the consent screen to that browser; store.ts) */
export const MCP_BROWSER_COOKIE = "kazamap_oauth_browser"

export interface McpOauthSettings {
    access: SqlAccess
    accessTtlSec: number
    refreshTtlMs: number
    /** Allow list in strict mode */
    redirectUris: string[]
    allowLoopback: boolean
}

/** v if it is an integer from 1 to max (same range as CheckAiConfig), otherwise the default */
const ttlOr = (v: unknown, max: number, fallback: number) => Number.isInteger(v) && (v as number) > 0 && (v as number) <= max ? v as number : fallback

/** ai.mcp_oauth of app.yaml (invalid values fall back to the defaults) */
export const GetMcpOauthConfig = (): McpOauthSettings => {
    const c = (GetConfig<AppConfig>("app") || {}).ai?.mcp_oauth ?? {}
    return {
        access: c.access && Object.hasOwn(ACCESS_ROLES, c.access) ? c.access : "user",
        accessTtlSec: ttlOr(c.access_token_ttl_sec, MCP_OAUTH_MAX_ACCESS_TOKEN_TTL_SEC, MCP_OAUTH_DEFAULT_ACCESS_TOKEN_TTL_SEC),
        refreshTtlMs: ttlOr(c.refresh_token_ttl_days, MCP_OAUTH_MAX_REFRESH_TOKEN_TTL_DAYS, MCP_OAUTH_DEFAULT_REFRESH_TOKEN_TTL_DAYS) * DAY_MS,
        redirectUris: Array.isArray(c.redirect_uris) ? c.redirect_uris.filter((u): u is string => typeof u === "string") : MCP_OAUTH_DEFAULT_REDIRECT_URIS,
        allowLoopback: c.allow_loopback !== false,
    }
}

/** Whether the authorization server endpoints are open (closed when access is none) */
export const McpOauthEnabled = (): boolean => GetMcpOauthConfig().access !== "none"

/** Whether a user with this API role may connect with OAuth */
export const McpOauthAllowedRole = (role: string | undefined): boolean =>
    (ACCESS_ROLES[GetMcpOauthConfig().access] as string[]).includes(role ?? "guest")

const firstHeader = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(",")[0]?.trim() || undefined

/** Builds the public origin from the request (when there is no public_url; nginx passes Host and X-Forwarded-Proto) */
export const RequestOrigin = (event: Pick<RequestEvent, "headers">): string => {
    const proto = firstHeader(event.headers["x-forwarded-proto"]) === "https" ? "https" : "http"
    return `${proto}://${firstHeader(event.headers.host) ?? "localhost"}`
}

export interface McpOauthUrls {
    /** The authorization server's issuer (origin) */
    issuer: string
    /** The resource (/api/mcp; claude.ai requires an exact match with the URL the user entered) */
    resource: string
    /** URL of the PRM (RFC 9728); resource_metadata in the 401 WWW-Authenticate */
    resourceMetadata: string
    authorize: string
    token: string
    register: string
    revoke: string
    /** The web UI's consent screen */
    consentPage: string
}

/** The OAuth URLs as seen from this request */
export const McpOauthUrlsOf = (event: Pick<RequestEvent, "headers">): McpOauthUrls => {
    const apiBase = (ConfiguredApiBaseUrl() ?? `${RequestOrigin(event)}/api`).replace(/\/+$/, "")
    const issuer = new URL(apiBase).origin
    const resource = `${apiBase}/mcp`
    return {
        issuer,
        resource,
        resourceMetadata: `${issuer}/.well-known/oauth-protected-resource${new URL(resource).pathname}`,
        authorize: `${apiBase}/oauth/authorize`,
        token: `${apiBase}/oauth/token`,
        register: `${apiBase}/oauth/register`,
        revoke: `${apiBase}/oauth/revoke`,
        consentPage: `${issuer}/oauth/consent`,
    }
}

/** Whether the RFC 8707 resource is this server's /mcp (a trailing / is ignored; URL normalizes host name case) */
export const IsOwnResource = (raw: unknown, urls: Pick<McpOauthUrls, "resource">): boolean => {
    if (typeof raw !== "string" || !raw) { return false }
    try {
        const a = new URL(raw)
        const b = new URL(urls.resource)
        return !a.hash && !a.search && a.origin === b.origin && a.pathname.replace(/\/+$/, "") === b.pathname.replace(/\/+$/, "")
    } catch {
        return false
    }
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"]

/** Whether the value is acceptable as a redirect URI (https or loopback http, no fragment or userinfo). Returns the URL if so */
export const ParseRedirectUri = (raw: unknown): URL | null => {
    if (typeof raw !== "string" || !raw || raw.length > 2000) { return null }
    let u: URL
    try {
        u = new URL(raw)
    } catch {
        return null
    }
    if (u.hash || raw.includes("#") || u.username || u.password) { return null }
    if (u.protocol === "https:") { return u }
    return u.protocol === "http:" && LOOPBACK_HOSTS.includes(u.hostname) ? u : null
}

const isLoopback = (u: URL) => LOOPBACK_HOSTS.includes(u.hostname)

/** Whether the redirect URI is allowed in the current mode (simple: any https or loopback; strict: the allow list and allow_loopback) */
export const RedirectAllowedNow = (raw: string): boolean => {
    const u = ParseRedirectUri(raw)
    if (!u) { return false }
    if (GetSqlMode() !== "strict") { return true }
    const config = GetMcpOauthConfig()
    if (isLoopback(u)) { return config.allowLoopback }
    // Normalize the allow list as URLs before comparing, so upper-case hosts or different ways of writing the default port still match
    return config.redirectUris.some(r => ParseRedirectUri(r)?.href === u.href)
}

/** Whether the requested redirect URI matches a registered one (exact match; only loopback ignores the port) */
export const RedirectMatches = (registered: string, requested: string): boolean => {
    if (registered === requested) { return true }
    const a = ParseRedirectUri(registered)
    const b = ParseRedirectUri(requested)
    if (!a || !b || !isLoopback(a) || !isLoopback(b)) { return false }
    return a.protocol === b.protocol && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search
}

/**
 * WWW-Authenticate of the /mcp 401 (RFC 6750, RFC 9728 5.1). Adds resource_metadata when OAuth is open (AI clients find the
 * authorization server from it). error is invalid_token for invalid tokens.
 */
export const McpWwwAuthenticate = (event: Pick<RequestEvent, "headers">, error?: "invalid_token"): string => {
    const parts = ['Bearer realm="kazamap"']
    if (McpOauthEnabled()) { parts.push(`resource_metadata="${McpOauthUrlsOf(event).resourceMetadata}"`) }
    if (error) { parts.push(`error="${error}"`) }
    return parts.join(", ")
}
