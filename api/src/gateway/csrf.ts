import { Request } from "express"
import { API_KEY_PREFIX } from "kazamap-shared/types/api_keys"
import { MCP_ACCESS_TOKEN_PREFIX, MCP_REFRESH_TOKEN_PREFIX } from "kazamap-shared/types/mcp_oauth"
import { COOKIE_NAME } from "@src/manager/session"
import { IsOauthOpenPath } from "./oauth_open"

// Rejects writes sent from pages on other origins (CSRF), using Fetch Metadata (Sec-Fetch-Site) and Origin instead of tokens.
type ThisRequest = Request

/** Methods that do not write (the router serves GET and HEAD; cors answers the OPTIONS preflight) */
const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"]
/** Sec-Fetch-Site values let through (none means the user started it: typed in the address bar, a bookmark, ...) */
const ALLOWED_FETCH_SITES = ["same-origin", "none"]

export type CsrfVerdict = { ok: true } | { ok: false, reason: "cross_origin" | "origin_mismatch" }

/**
 * Checks whether a write was sent from a page on another origin (CSRF). No tokens: the browser's Sec-Fetch-Site
 * (or Origin when missing) tells whether the page and the target are the same origin.
 *
 * SECURITY (CSRF):
 * - Applies to every method except GET, HEAD and OPTIONS, including POST /auth/signin before sign-in
 *   (prevents login CSRF, signing the victim in with the attacker's credentials).
 * - Requests authenticated by the Authorization header are skipped (browsers do not attach it on their own), but only when
 *   the privileges come from Authorization alone:
 *   - API keys (`Bearer kz_...`): AuthGateway uses the key before the cookie and ignores the cookie, so an attacker can only
 *     send with their own key. MCP OAuth tokens (`Bearer kzat_...`, `kzrt_...`) are the same (AuthGateway uses them before the cookie, or returns 401).
 *   - No session cookie: the privileges are only what the header carries.
 *   Anything else (a JWT or a garbage value sent together with the cookie) may run with the cookie session in AuthGateway, so it is checked here.
 *   Otherwise, with cors set to reflect the origin with credentials: true, adding `Authorization: Bearer <garbage>` would pass CSRF
 *   with the cookie's privileges.
 * - With Sec-Fetch-Site, only same-origin and none pass. same-site (another subdomain of the same registrable domain) is rejected,
 *   because a SameSite=Lax cookie does not protect against it.
 * - Old browsers without Sec-Fetch-Site: Origin is compared with Host. nginx passes $host (no port) as Host, so when Host has no port
 *   only the host name is compared.
 * - With neither, the request passes (not a browser; for browsers the SameSite=Lax cookie covers the rest).
 * When changing: do not skip requests just because they carry Authorization; the cookie must not be usable alongside it.
 */
export const CheckCsrf = (method: string, headers: Request["headers"], cookies?: Record<string, string | undefined>): CsrfVerdict => {
    if (SAFE_METHODS.includes(method.toUpperCase())) { return { ok: true } }
    const authorization = headers.authorization
    if (authorization) {
        const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : null
        if ([API_KEY_PREFIX, MCP_ACCESS_TOKEN_PREFIX, MCP_REFRESH_TOKEN_PREFIX].some(p => bearer?.startsWith(p)) || !cookies?.[COOKIE_NAME]) { return { ok: true } }
    }

    const fetchSite = headers["sec-fetch-site"]
    if (typeof fetchSite === "string") {
        return ALLOWED_FETCH_SITES.includes(fetchSite) ? { ok: true } : { ok: false, reason: "cross_origin" }
    }

    const origin = headers.origin
    if (!origin) { return { ok: true } }
    const host = headers.host
    let originUrl: URL
    try {
        originUrl = new URL(origin)
    } catch {
        // An unparsable Origin is rejected, including "null" (sandboxed iframes, file://, ...)
        return { ok: false, reason: "origin_mismatch" }
    }
    if (!host) { return { ok: false, reason: "origin_mismatch" } }
    // URL.hostname keeps the brackets for IPv6 ([::1]), matching how Host is written
    const same = /:\d+$/.test(host) ? originUrl.host === host : originUrl.hostname === host
    return same ? { ok: true } : { ok: false, reason: "origin_mismatch" }
}

/**
 * SECURITY (CSRF): for reads that must not be readable from pages on other origins (such as the key that decrypts the user's own AI keys).
 * Same check as writes (Sec-Fetch-Site only same-origin or none). With cors set to reflect the origin with credentials: true, this blocks
 * a page on another subdomain of the same site from reading it with the SameSite=Lax cookie.
 */
export const CheckSameOriginRead = (headers: Request["headers"], cookies?: Record<string, string | undefined>): CsrfVerdict =>
    CheckCsrf("POST", headers, cookies)

const CsrfGateway = (req: ThisRequest, res: any, next: any) => {
    // OAuth endpoints that do not use cookies (token, register, revoke; see IsOauthOpenPath) are not checked
    if (IsOauthOpenPath(req.path)) { return next() }
    const verdict = CheckCsrf(req.method, req.headers, req.cookies)
    if (verdict.ok) { return next() }
    console.warn("[CsrfGateway]", "rejected", req.method, req.path, verdict.reason, req.headers["sec-fetch-site"] ?? "-", req.headers.origin ?? "-")
    return res.status(403).json({
        result: false,
        position: "CSRF_GATEWAY",
        reason: verdict.reason,
    })
}

export default CsrfGateway
