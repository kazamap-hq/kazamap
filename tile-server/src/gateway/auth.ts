import { timingSafeEqual } from "node:crypto"
import { Request, Response, NextFunction } from "express"
import _ from "ansuko"
import { TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"
import { AUTH_MODES, KeyDigest, MatchesTenantKey, TenantAuth } from "@src/manager/servers"
import { TenantRequest } from "./tenant"

/** Authentication mode for the management endpoints. Same set of values as a tenant's auth (AUTH_MODES in servers.ts) */
export type TileServerAuth = TenantAuth

/**
 * SECURITY (authentication): the `TILE_SERVER_AUTH` env. Omitted or empty means `key`. Unknown values return null and app.ts stops at startup:
 * silently falling back to key or none would hide a typo that opens or closes the management endpoints.
 */
export const AuthMode = (): TileServerAuth | null => {
    if (authMode === undefined) {
        const mode = _.trim(process.env.TILE_SERVER_AUTH).toLowerCase() || "key"
        authMode = AUTH_MODES.includes(mode) ? mode as TileServerAuth : null
    }
    return authMode
}
/**
 * Holds the first value read, not recomputed per request, so the startup check in app.ts and later decisions always agree.
 * The env is not changed while running (only by a restart or deploy).
 */
let authMode: TileServerAuth | null | undefined

/**
 * SECURITY (authentication): the Bearer key in Authorization, or null. The scheme name is case-insensitive (RFC 7235).
 * An empty key (just `Bearer `) is also null. When changing: never return "", or a tenant configured with the SHA-256 of
 * the empty string would accept requests without a key.
 */
export const BearerOf = (req: Request): string | null => {
    const m = /^bearer[ \t]+(.*)$/is.exec(req.headers.authorization ?? "")
    const key = m ? m[1].trim() : ""
    return key || null
}

/**
 * Whether the bearer matches the key (an empty key matches nothing). Keys are trimmed like the API does (the API sends trimmed values),
 * so trailing whitespace in .env does not cause a mismatch.
 */
const matchesKey = (key: string | undefined, bearer: string): boolean =>
    Boolean(key && timingSafeEqual(KeyDigest(bearer), KeyDigest(key)))

/**
 * Whether the bearer matches the admin key (TILE_SERVER_API_KEY, or the key file when it is empty). In serve-only mode there are no management endpoints,
 * so it only unlocks the status details.
 */
export const MatchesAdminKey = (bearer: string | null): boolean => bearer !== null && matchesKey(TileServerApiKey(), bearer)

/**
 * Whether the bearer matches the monitoring token (TILE_SERVER_STATUS_TOKEN). It only shows the status details and has no effect
 * on management endpoints or layers, so a leaked token cannot touch layers.
 */
export const MatchesStatusToken = (bearer: string | null): boolean => bearer !== null && matchesKey(_.trim(process.env.TILE_SERVER_STATUS_TOKEN), bearer)

/**
 * Bearer authentication with a single shared secret, `TILE_SERVER_API_KEY`.
 * There are no users or roles as in the API, so it only sets whether the request is authenticated.
 * Tile endpoints (`/tiles/...`) pass unauthenticated through ServiceDefs with `allowGuest: true`.
 * SECURITY (authentication): with `TILE_SERVER_AUTH=none`, sets the keyless flag so management endpoints pass without a key.
 * Endpoints with `requireApiKey` (`/setup`) still need the key even with none (router.ts). A request that sends a key
 * is judged the same way (authenticated) with none as well.
 */
const AuthGateway = (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as Request & { authenticated?: boolean, keyless?: boolean }
    authReq.authenticated = MatchesAdminKey(BearerOf(req))
    authReq.keyless = AuthMode() === "none"
    next()
}

/**
 * SECURITY (authentication, tenant isolation): authentication for `/v1/:tenant/...`. Placed after TenantGateway.
 * Authenticated with the admin key (TILE_SERVER_API_KEY, valid for every tenant) or that tenant's api_key (api_key_sha256 in servers.yaml).
 * A tenant with `auth: none` is keyless (management endpoints pass without a key). The TILE_SERVER_AUTH env only applies to
 * the default tenant (db.yaml), never to tenants. When changing: a tenant's key must only pass on that tenant's endpoints.
 */
export const TenantAuthGateway = (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as TenantRequest & { authenticated?: boolean, keyless?: boolean }
    const tenant = authReq.tenant!
    const bearer = BearerOf(req)
    authReq.authenticated = MatchesAdminKey(bearer) || (bearer !== null && MatchesTenantKey(tenant, bearer))
    authReq.keyless = tenant.auth === "none"
    next()
}

export default AuthGateway
