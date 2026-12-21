// Authorization server for the remote MCP. kazamap (the API) itself issues tokens to AI clients.
//
// | Endpoint | What it does |
// |---|---|
// | GET /oauth/authorize | Stores the parameters as a ticket and redirects to the web UI consent screen (/oauth/consent?request=ticket). The consent screen asks for sign-in. The ticket is bound to this browser (cookie kazamap_oauth_browser) |
// | GET /oauth/request | What the consent screen shows (signed-in user only). Client, redirect URI, PKCE and resource are checked here |
// | POST /oauth/consent | [Allow] / [Cancel] (cookie session, CSRF). Returns the URL to send back to the redirect URI (code or error) |
// | POST /oauth/token | authorization_code (PKCE) and refresh_token (rotated) |
// | POST /oauth/register | Dynamic registration (RFC 7591) |
// | POST /oauth/revoke | Revocation (RFC 7009) |
//
// - SECURITY (authentication, CSRF): token, register and revoke use no cookies (clients authenticate with Basic, the body,
//   a private_key_jwt client_assertion, and PKCE). They are excluded from CsrfGateway and open with CORS * for browser-based
//   clients (gateway/oauth_open.ts). They never look at the sign-in state (userInfo). When changing: do not let these
//   endpoints read cookies or userInfo, or the open CORS becomes a CSRF hole.
// - Responses use OAuth's shape (not kazamap's { result, rows }). Token responses have Cache-Control: no-store
// - Closed (404) when ai.mcp_oauth.access is none. The consent screen returns 403 for roles not allowed to connect AI clients
// - No rate or count limits here (DoS is handled in front)

import _ from "ansuko"
import { GetSqlMode } from "kazamap-shared/helpers/db"
import type { McpOauthConsentResult, McpOauthRequestInfo } from "kazamap-shared/types/mcp_oauth"
import type { RequestEvent, RequestParams } from "@src/app"
import type { ServiceDef, ServiceType } from "@src/router"
import { ResponseApiError, ResponseJson, ResponseRedirect, ResponseStatusCode, type ResponseData } from "@src/manager/api_gateway"
import { AuditLog, AuditActorOf } from "@src/manager/audit_log"
import { CanWriteSql } from "@src/manager/query_tx"
import { AuthenticateMcpClient, RegisterMcpClient } from "@src/manager/mcp_oauth/clients"
import { MCP_BROWSER_COOKIE, McpOauthAllowedRole, McpOauthEnabled, McpOauthUrlsOf } from "@src/manager/mcp_oauth/policy"
import {
    CreateMcpAuthorizationRequest,
    DecideMcpRequest,
    ExchangeMcpCode,
    GetMcpRequestInfo,
    IsMcpBrowserKey,
    MCP_REQUEST_TTL_SEC,
    McpConsentDenied,
    NewMcpBrowserKey,
    RefreshMcpToken,
    RevokeMcpTokenByClient,
    type McpRequestError,
} from "@src/manager/mcp_oauth/store"

/** JSON response in OAuth's shape */
export const OAuthJson = (statusCode: number, body: unknown, headers: Record<string, string> = {}): ResponseData => ({
    statusCode,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", Pragma: "no-cache", ...headers },
    body: JSON.stringify(body),
})

const notFound = () => ResponseStatusCode(404)

/** Error in kazamap's shape (for the consent screen). detail.redirect_to when it should go back to the redirect URI */
const requestError = (e: McpRequestError): ResponseData => ({
    ...ResponseApiError({ position: "MCP_OAUTH", reason: e.reason, detail: e.redirect_to ? { redirect_to: e.redirect_to } : undefined }),
    statusCode: e.status,
})

const isError = (v: unknown): v is McpRequestError => _.isPlainObject(v) && typeof (v as McpRequestError).reason === "string" && typeof (v as McpRequestError).status === "number"

/** Whether write endpoints may be allowed (same as creating an API key: anyone in strict mode; in simple mode, users who can write in the query tab) */
const sqlWriteAllowed = (event: RequestEvent) => GetSqlMode() === "strict" || CanWriteSql(event)

const OauthService = (): ServiceType => {
    /** GET /oauth/authorize - creates a ticket and redirects to the consent screen */
    const get_authorize: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path) || !McpOauthEnabled()) { return notFound() }
            const query = (params.queryString ?? {}) as Record<string, unknown>
            if (typeof query.client_id !== "string" || typeof query.redirect_uri !== "string") { return ResponseStatusCode(400, "client_id and redirect_uri are required") }
            // Browser key (reused and extended if present; one per browser even when connecting several AIs at once)
            const existing = event.cookies?.[MCP_BROWSER_COOKIE]
            const browserKey = IsMcpBrowserKey(existing) ? existing : NewMcpBrowserKey()
            const handle = await CreateMcpAuthorizationRequest(query, browserKey)
            const urls = McpOauthUrlsOf(event)
            return ResponseRedirect(`${urls.consentPage}?request=${encodeURIComponent(handle)}`, [{
                name: MCP_BROWSER_COOKIE, value: browserKey,
                options: { httpOnly: true, secure: new URL(urls.issuer).protocol === "https:", sameSite: "lax", path: "/", maxAge: MCP_REQUEST_TTL_SEC * 1000 },
            }])
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /** GET /oauth/request?request=ticket - what the consent screen shows */
    const get_request: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path) || !McpOauthEnabled()) { return notFound() }
            const user = event.userInfo!.user!
            const denied = McpConsentDenied(user, McpOauthAllowedRole)
            if (denied) { return requestError(denied) }
            const info = await GetMcpRequestInfo(params.queryString?.request, event.cookies?.[MCP_BROWSER_COOKIE], user, McpOauthUrlsOf(event), sqlWriteAllowed(event))
            return isError(info) ? requestError(info) : ResponseJson(info satisfies McpOauthRequestInfo)
        },
        { denyApiKey: true },
    ]

    /** POST /oauth/consent - [Allow] / [Cancel] */
    const post_consent: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path) || !McpOauthEnabled()) { return notFound() }
            const user = event.userInfo!.user!
            const denied = McpConsentDenied(user, McpOauthAllowedRole)
            if (denied) { return requestError(denied) }
            const result = await DecideMcpRequest(params.data, event.cookies?.[MCP_BROWSER_COOKIE], user, McpOauthUrlsOf(event), sqlWriteAllowed(event))
            if (isError(result)) { return requestError(result) }
            const approved = new URL(result.redirect_to).searchParams.has("code")
            AuditLog("MCP_OAUTH", approved ? "consent_approved" : "consent_denied", AuditActorOf(event), {
                redirect_host: new URL(result.redirect_to).host,
                role: approved ? (params.data?.role ?? user.pgRole ?? null) : null,
                sql_write: approved && params.data?.sql_write === true,
            })
            return ResponseJson(result satisfies McpOauthConsentResult)
        },
        { denyApiKey: true },
    ]

    /** POST /oauth/token */
    const post_token: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path) || !McpOauthEnabled()) { return notFound() }
            const body = (_.isPlainObject(params.data) ? params.data : {}) as Record<string, unknown>
            const auth = await AuthenticateMcpClient(firstHeader(event.headers.authorization), body)
            if (!auth.ok) {
                return OAuthJson(401, { error: "invalid_client", error_description: "client authentication failed" },
                    auth.basic ? { "WWW-Authenticate": 'Basic realm="kazamap"' } : {})
            }
            const urls = McpOauthUrlsOf(event)
            const result = body.grant_type === "authorization_code" ? await ExchangeMcpCode(body, auth, urls)
                : body.grant_type === "refresh_token" ? await RefreshMcpToken(body, auth, urls)
                : null
            if (!result) { return OAuthJson(400, { error: "unsupported_grant_type", error_description: "grant_type must be authorization_code or refresh_token" }) }
            if (!result.ok) {
                if (result.error.error_description.endsWith("already used")) {
                    // Reuse (a stolen token or code is suspected). Logs that the whole connection was revoked
                    AuditLog("MCP_OAUTH", "reuse_detected", { uid: null, pgRole: null }, { grant_type: body.grant_type, client_id: auth.clientId })
                }
                // private_key_jwt is verified after the row is looked up (clients.ts); failing gives invalid_client (401, RFC 6749 section 5.2).
                // A valid code or refresh token without the key suggests theft, so it is logged (the connection is not revoked).
                if (result.error.error === "invalid_client") {
                    AuditLog("MCP_OAUTH", "client_auth_failed", { uid: null, pgRole: null }, { grant_type: body.grant_type, client_id: auth.clientId })
                }
                return OAuthJson(result.error.error === "invalid_client" ? 401 : 400, result.error)
            }
            return OAuthJson(200, result.token)
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /** POST /oauth/register - dynamic registration */
    const post_register: ServiceDef = [
        async (params: RequestParams): Promise<ResponseData> => {
            if (!_.isEmpty(params.path) || !McpOauthEnabled()) { return notFound() }
            const result = await RegisterMcpClient(params.data)
            return result.ok ? OAuthJson(201, result.response) : OAuthJson(400, result.error)
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /** POST /oauth/revoke - revocation (always 200; 401 when client authentication fails) */
    const post_revoke: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path) || !McpOauthEnabled()) { return notFound() }
            const body = (_.isPlainObject(params.data) ? params.data : {}) as Record<string, unknown>
            const auth = await AuthenticateMcpClient(firstHeader(event.headers.authorization), body)
            if (!auth.ok) {
                return OAuthJson(401, { error: "invalid_client", error_description: "client authentication failed" },
                    auth.basic ? { "WWW-Authenticate": 'Basic realm="kazamap"' } : {})
            }
            if (!await RevokeMcpTokenByClient(body.token, auth, McpOauthUrlsOf(event))) {
                AuditLog("MCP_OAUTH", "client_auth_failed", { uid: null, pgRole: null }, { endpoint: "revoke", client_id: auth.clientId })
                return OAuthJson(401, { error: "invalid_client", error_description: "client authentication failed" })
            }
            return OAuthJson(200, {})
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    return { get_authorize, get_request, post_consent, post_token, post_register, post_revoke }
}

const firstHeader = (v: string | string[] | undefined) => Array.isArray(v) ? v[0] : v

export default OauthService
