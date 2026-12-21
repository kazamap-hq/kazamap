// OAuth metadata for the remote MCP. nginx and vite pass /.well-known/... at the origin root to the same path on the API.
//
// - GET /.well-known/oauth-authorization-server: RFC 8414. The issuer is the origin (no path)
// - GET /.well-known/oauth-protected-resource/api/mcp: RFC 9728 (path-inserted form). Older clients that ask for
//   /.well-known/oauth-protected-resource at the origin root get the same document (resource stays /api/mcp)
// - 404 when ai.mcp_oauth.access is none (OAuth not used; /api/mcp works with API keys only)
// - Contains no secrets, so CORS is open with * (gateway/oauth_open.ts)

import _ from "ansuko"
import { MCP_CLIENT_ASSERTION_ALGS, MCP_OAUTH_SCOPE, MCP_PRIVATE_KEY_JWT, MCP_TOKEN_AUTH_METHODS } from "kazamap-shared/types/mcp_oauth"
import type { RequestEvent, RequestParams } from "@src/app"
import type { ServiceDef, ServiceType } from "@src/router"
import { ResponseStatusCode, type ResponseData } from "@src/manager/api_gateway"
import { McpOauthEnabled, McpOauthUrlsOf } from "@src/manager/mcp_oauth/policy"

const json = (body: unknown): ResponseData => ({
    statusCode: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" },
    body: JSON.stringify(body),
})

const WellKnownService = (): ServiceType => {
    const authorizationServer: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path) || !McpOauthEnabled()) { return ResponseStatusCode(404) }
            const urls = McpOauthUrlsOf(event)
            return json({
                issuer: urls.issuer,
                authorization_endpoint: urls.authorize,
                token_endpoint: urls.token,
                registration_endpoint: urls.register,
                revocation_endpoint: urls.revoke,
                response_types_supported: ["code"],
                response_modes_supported: ["query"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                code_challenge_methods_supported: ["S256"],
                // private_key_jwt is only for CIMD clients (not accepted for dynamic registration)
                token_endpoint_auth_methods_supported: [...MCP_TOKEN_AUTH_METHODS, MCP_PRIVATE_KEY_JWT],
                token_endpoint_auth_signing_alg_values_supported: MCP_CLIENT_ASSERTION_ALGS,
                revocation_endpoint_auth_methods_supported: [...MCP_TOKEN_AUTH_METHODS, MCP_PRIVATE_KEY_JWT],
                revocation_endpoint_auth_signing_alg_values_supported: MCP_CLIENT_ASSERTION_ALGS,
                scopes_supported: [MCP_OAUTH_SCOPE],
                // Client ID Metadata Document (SHOULD in the 2026-07-28 spec; claude.ai uses it only when both none and this are offered)
                client_id_metadata_document_supported: true,
                // RFC 9207 (required by ChatGPT and Codex)
                authorization_response_iss_parameter_supported: true,
            })
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    const protectedResource: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!McpOauthEnabled()) { return ResponseStatusCode(404) }
            const urls = McpOauthUrlsOf(event)
            const sub = (params.path ?? []).join("/")
            const own = new URL(urls.resource).pathname.replace(/^\/+|\/+$/g, "")
            if (sub && sub !== own) { return ResponseStatusCode(404) }
            return json({
                resource: urls.resource,
                authorization_servers: [urls.issuer],
                scopes_supported: [MCP_OAUTH_SCOPE],
                bearer_methods_supported: ["header"],
                resource_name: "kazamap",
            })
        },
        { allowGuest: true, disableCheckRole: true, enableSubPath: true },
    ]

    return {
        "get_oauth-authorization-server": authorizationServer,
        "get_oauth-protected-resource": protectedResource,
    }
}

export default WellKnownService
