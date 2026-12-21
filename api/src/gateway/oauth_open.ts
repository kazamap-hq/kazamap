// Lets AI clients running in a browser (MCP Inspector, ...) call the OAuth endpoints that do not use cookies.
//
// - Covers POST /oauth/token, /oauth/register, /oauth/revoke and GET /.well-known/oauth-* (metadata)
// - CORS is opened with * (no credentials). Cookies are not sent, and are not used if sent (clients authenticate with Basic,
//   the body or PKCE; service/oauth.ts does not read userInfo). Separate from the app.yaml cors (CorsGateway).
//   The preflight (OPTIONS) gets 204 here.
// - Excluded from CsrfGateway (OAUTH_OPEN_PATHS). These endpoints do not act with cookie privileges, so requests from other origins do no harm.
//
// SECURITY (authorization server): consent (POST /oauth/consent) and the consent screen GET /oauth/request run on the cookie session.
// When changing: never add them here.

/** OAuth endpoints that do not use cookies (CsrfGateway skips them) */
export const OAUTH_OPEN_PATHS = ["/oauth/token", "/oauth/register", "/oauth/revoke"]

/** Whether the path is a cookie-less OAuth endpoint or OAuth metadata (GET /.well-known/oauth-*) */
export const IsOauthOpenPath = (path: string): boolean => OAUTH_OPEN_PATHS.includes(path) || path.startsWith("/.well-known/oauth-")

const OauthOpenGateway = (req: any, res: any, next: any) => {
    if (!IsOauthOpenPath(req.path)) { return next() }
    res.setHeader("Access-Control-Allow-Origin", "*")
    if (req.method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version")
        res.setHeader("Access-Control-Max-Age", "600")
        return res.status(204).end()
    }
    next()
}

export default OauthOpenGateway
