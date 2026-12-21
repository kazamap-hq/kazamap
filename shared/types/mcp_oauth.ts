/**
 * OAuth for remote MCP. kazamap (the API) acts as the authorization server, and the tokens it issues to AI clients are treated like API keys with an expiry
 * (fixed role, write endpoints gated, and never issued to local-admin).
 */

/** Prefix of access tokens (tells them apart from `kz_` API keys; CsrfGateway and AuthGateway look at it) */
export const MCP_ACCESS_TOKEN_PREFIX = "kzat_"
/** Prefix of refresh tokens (not usable as a Bearer; only the token endpoint accepts them) */
export const MCP_REFRESH_TOKEN_PREFIX = "kzrt_"
/** Prefix of client_id values issued by dynamic registration (RFC 7591) */
export const MCP_CLIENT_ID_PREFIX = "kzc_"

/** scope of issued tokens (it does not change privileges; those are decided by the role on the consent screen and the write endpoint setting) */
export const MCP_OAUTH_SCOPE = "mcp"

/** Client authentication methods of the token endpoint. none must be included (a condition for claude.ai to use CIMD). */
export const MCP_TOKEN_AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const
export type McpTokenAuthMethod = (typeof MCP_TOKEN_AUTH_METHODS)[number]

/**
 * Method usable only by CIMD clients (client_id is the URL of a document). client_assertion is verified with the public key at jwks_uri of the document.
 * Not accepted for dynamic registration (but it is listed in token_endpoint_auth_methods_supported of the metadata).
 */
export const MCP_PRIVATE_KEY_JWT = "private_key_jwt"
/** Signature algorithms accepted for private_key_jwt (shared-secret HS* and none are rejected) */
export const MCP_CLIENT_ASSERTION_ALGS = ["RS256", "PS256", "ES256"] as const
/** client_assertion_type of RFC 7523 */
export const MCP_CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"

/**
 * SECURITY (redirect URIs): default allowlist of return URLs in strict mode. Loopback (localhost, 127.0.0.1, [::1]) is allowed separately by allow_loopback (any port).
 */
export const MCP_OAUTH_DEFAULT_REDIRECT_URIS = [
    "https://claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "https://vscode.dev/redirect",
    "https://www.cursor.com/agents/mcp/oauth/callback",
]

/** Default token lifetimes */
export const MCP_OAUTH_DEFAULT_ACCESS_TOKEN_TTL_SEC = 60 * 60
export const MCP_OAUTH_DEFAULT_REFRESH_TOKEN_TTL_DAYS = 30
/** Maximum lifetimes (integers only). Keeps a huge value from overflowing PG interval and timestamp, which would make the token endpoint fail with 500 every time. */
export const MCP_OAUTH_MAX_ACCESS_TOKEN_TTL_SEC = 24 * 60 * 60
export const MCP_OAUTH_MAX_REFRESH_TOKEN_TTL_DAYS = 3650

/** Reasons for errors on the consent screen and the API (reason in kazamap-shaped responses) */
export type McpOauthErrorReason =
    /** Not allowed by ai.mcp_oauth.access */
    | "mcp_oauth_not_allowed"
    /** local-admin cannot connect AI clients (same as API keys) */
    | "local_admin_not_allowed"
    /** The request ticket is missing, expired, or already decided */
    | "request_not_found"
    /** No such client, the CIMD document cannot be fetched, or its shape is wrong */
    | "invalid_client"
    /** The return URL does not match the client's registration, or is not allowed */
    | "invalid_redirect_uri"
    /** The return URL is fine but other parameters are wrong (returned to the AI client via redirect_to in the response) */
    | "invalid_request"
    | "invalid_role"
    | "role_required"
    | "sql_write_not_allowed"
    | "not_found"

/** Response of GET /oauth/request (what the consent screen shows) */
export interface McpOauthRequestInfo {
    /** Client name (a value sent in registration or the document; not verified, so self-declared) */
    client_name: string | null
    client_id: string
    /** registered: dynamic registration. metadata_document: Client ID Metadata Document (client_id is the URL of a document). */
    client_kind: "registered" | "metadata_document"
    /** Host of the return URL (more trustworthy than the name, so it is shown prominently) */
    redirect_host: string
    redirect_uri: string
    /** Roles that can be chosen (the roles the user may use) and the one selected by default */
    roles: string[]
    default_role: string | null
    /** Whether to show the option to allow write endpoints (same condition as creating an API key) */
    sql_write_allowed: boolean
    /** Whether strict mode is on (the wording of the write option differs) */
    strict: boolean
    /** Expiry of the request (ISO 8601) */
    expires_at: string
}

/** Body of POST /oauth/consent */
export interface McpOauthConsentRequest {
    request: string
    approve: boolean
    role?: string | null
    sql_write?: boolean
}

/** Response of POST /oauth/consent. The browser is sent here (the AI client's return URL, with code or error attached). */
export interface McpOauthConsentResult {
    redirect_to: string
}

/** One row of GET /auth/mcp_connections ("connected AI" in My account) */
export interface McpOauthConnection {
    uid: string
    client_name: string | null
    client_id: string
    redirect_host: string
    role: string | null
    sql_write: boolean
    created_at: string
    last_used_at: string | null
}
