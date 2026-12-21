import { Request } from "express"
import { createRemoteJWKSet, JWTPayload, jwtVerify } from "jose"
import { ExpressResponse, ResponseApiError, ResponseStatusCode } from "@src/manager/api_gateway"
import { AuditLog } from "@src/manager/audit_log"
import _ from "ansuko"
import { ApiKeyAllowedRole, FindApiKeyOwner, IsApiKey } from "@src/manager/api_keys"
import { FindMcpAccessToken } from "@src/manager/mcp_oauth/store"
import { McpOauthAllowedRole, McpWwwAuthenticate } from "@src/manager/mcp_oauth/policy"
import { MCP_ACCESS_TOKEN_PREFIX, MCP_REFRESH_TOKEN_PREFIX } from "kazamap-shared/types/mcp_oauth"
import { CheckOidcAssurance, FirebaseSignInAllowed, OidcAssuranceLog } from "@src/manager/auth_config"
import { COOKIE_NAME, deleteSession, getSession, updateSession } from "@src/manager/session"
import { UserLiveRow } from "@src/manager/db.types"
import { ValidConfig as DBValidConfig, First, One } from "kazamap-shared/helpers/db"
import { ValidConfig as RedisValidConfig, Client as RedisClient } from "kazamap-shared/helpers/redis"
import type { UserRole } from "kazamap-shared/types/auth"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import type { AppConfig } from "kazamap-shared/types/setup"
import { getAuthConfig, getOidcConfig } from "@src/manager/auth_config"
import { LOCAL_ADMIN_PROVIDER, LOCAL_ADMIN_USERNAME } from "@src/manager/local_admin"
import type { AuthOptions } from "kazamap-shared/types"
import { FIRST_ADMIN_PENDING, USER_DISABLED } from "kazamap-shared/types/auth"
import { FirstAdminIdentity, FirstAdminPending } from "@src/manager/first_admin"
import { IdentityOf, InsertIdpUser } from "@src/manager/new_user"



// Authentication middleware: decides who a request runs as (API key, MCP OAuth token, session cookie, no-auth mode, or a Bearer
// ID token from the configured IdP), and re-reads role and pg_role from users_live before each request (RefreshUserRole).
export interface User {
    uid?: string
    provider?: string
    subject?: string
    name?: string
    email?: string
    displayName?: string
    isApi: boolean
    role: UserRole
    /**
     * Running as the initial administrator (local-admin) without signing in, because auth.yaml has type: none.
     * Set by AuthGateway on every request (never stored in the session). The web UI opens the main screen without the sign-in screen.
     */
    noAuth?: boolean
    /**
     * The effective role (effective pg_role): the chosen role (activeRole) if it is among the allowed roles, otherwise the default role
     * (users.pg_role). Database privileges are always decided by this value.
     */
    pgRole?: string
    /** Allowed roles (pg_roles of users_live) */
    pgRoles?: string[]
    /** Default role (pg_role of users_live) */
    defaultPgRole?: string
    /**
     * The chosen role (PUT /auth/role, kept in the session). RefreshUserRole clears it when it is removed from the allowed roles.
     * For API keys, the key's use_role.
     */
    activeRole?: string
    /**
     * Whether an admin allowed writes in the query tab (sql_write of users_live). RefreshUserRole re-reads it (revoking takes effect
     * from the next request). Absent when not set, so the session keeps its usual shape. Whether a write is actually allowed is
     * decided by CanWriteSql (which also looks at admin, the mode and sql_write_access).
     */
    sqlWrite?: boolean
    /**
     * For API key requests: whether the key allows query tab writes (sql_write of user_api_keys).
     * SECURITY (authorization): a key request (isApi) can write only when the owner can write (admin or sqlWrite) and this is set
     * (CanWriteSql), so a leaked key does not get the owner's full admin powers.
     */
    apiKeySqlWrite?: boolean
    /** For API key requests: the key's uid (tells keys apart in the audit log; not the raw key or its hash) */
    apiKeyUid?: string
    /**
     * For MCP OAuth token (kzat_) requests: the uid of that grant. isApi is also set (treated like an API key: the role is fixed,
     * writes follow apiKeySqlWrite, and denyApiKey endpoints such as issuing keys cannot be used).
     */
    mcpGrantUid?: string
    /**
     * Nothing else can be used until the password is changed (password_change_required in users.properties; type: password users only).
     * Set at sign-in and re-read by RefreshUserRole. While set, the router returns 403 for everything outside /auth.
     */
    passwordChangeRequired?: boolean
    /**
     * The pg_role does not exist in PG (a DBA dropped it after it was stored in users). Re-read by RefreshUserRole.
     * While set, the router returns 403 for everything outside /auth (and /users for admins), instead of SET ROLE and
     * has_*_privilege failing with 500 "role does not exist".
     */
    pgRoleMissing?: boolean
}

/**
 * SQL expression: whether a users_live row must change its password before using anything else (the properties column).
 * properties is json (not jsonb), so it is cast to jsonb, and only the boolean true counts (not the string "true" and the like).
 */
export const PASSWORD_CHANGE_REQUIRED_SQL =
    "(provider = 'password' AND COALESCE((properties::jsonb -> 'password_change_required') = 'true'::jsonb, false))"

/** What AuthGateway attaches to the request (req.userInfo) */
export type UserInfo = {user?: User}

/**
 * The IdP identity from a verified Bearer JWT. Claiming the first administrator (POST /auth/first_admin/claim) uses it instead of
 * one kept in the session. Lives only within the request (never stored in the session).
 */
export type BearerIdentity = { bearerIdentity?: FirstAdminIdentity }

type ThisRequest = Request & { userInfo?: UserInfo } & BearerIdentity

/** Endpoints that let a Bearer JWT of someone not in users through while the first administrator is pending (check pending, create the admin) */
const FIRST_ADMIN_PATHS = ["/auth/first_admin", "/auth/first_admin/claim"]



const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

// Public keys of Firebase ID tokens in JWKS form. The jwks_uri in auth_config.ts is in x509 form, which jose's createRemoteJWKSet cannot read
const FIREBASE_JWKS_URI = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"

/**
 * What a Bearer JWT is verified against. Only the IdP in auth.yaml (oidc, firebase) is trusted.
 * SECURITY (authentication):
 * - issuer: only the issuer from the configured IdP's discovery. When changing: never fetch JWKS from the token's own `iss`;
 *   anyone could run their own IdP, sign a token and get in as `role: user`, and the api would fetch from arbitrary URLs.
 * - audience: the configured client_id (project_id for firebase). Tokens issued by the same IdP to other apps do not pass (the ID token's aud).
 * - JWKS: the jwks_uri from discovery (do not hard-code `/.well-known/jwks.json`).
 * - Algorithms: only the asymmetric ones among those the IdP says it uses for ID tokens (id_token_signing_alg_values_supported
 *   from discovery; RS256 for firebase). Not narrowed when discovery has none (jose's default; remote JWKS holds asymmetric keys only).
 * null for password and none (and when loading the config or discovery fails): Bearer JWTs are not used then.
 */
const bearerVerifier = async (): Promise<{ issuer: string, audience: string, algorithms?: string[], jwks: ReturnType<typeof createRemoteJWKSet> } | null> => {
    const auth = getAuthConfig()
    if (auth.type !== "oidc" && auth.type !== "firebase") { return null }
    const audience = auth.type === "firebase" ? auth.project_id : auth.client_id
    if (!audience) { return null }
    const metadata = (await getOidcConfig()).serverMetadata()
    const jwksUri = auth.type === "firebase" ? FIREBASE_JWKS_URI : metadata.jwks_uri
    if (!jwksUri) { return null }
    if (!jwksCache.has(jwksUri)) { jwksCache.set(jwksUri, createRemoteJWKSet(new URL(jwksUri))) }
    const supported = auth.type === "firebase" ? ["RS256"] : metadata.id_token_signing_alg_values_supported ?? []
    const algorithms = supported.filter(a => a !== "none" && !a.startsWith("HS"))
    return { issuer: metadata.issuer, audience, algorithms: algorithms.length ? algorithms : undefined, jwks: jwksCache.get(jwksUri)! }
}

/**
 * Verifies an ID token of the IdP in auth.yaml (oidc, firebase) and returns the verified claims. null if unusable
 * (the reason goes to the log only; the token is never logged).
 * Shared by Bearer JWTs (AuthGateway below) and the endpoint that exchanges a firebase ID token for a session
 * (POST /auth/firebase/session in service/auth.ts).
 * SECURITY (authentication): checks, in order:
 * - signature, issuer, audience and expiry (bearerVerifier)
 * - require_mfa, require_acr and max_age_seconds of auth.yaml (CheckOidcAssurance). Without this check here, an ID token
 *   without multi-factor authentication would bypass the setting. Has no effect for firebase.
 * - for firebase, the sign-in method (firebase.sign_in_provider) is not anonymous
 * - iss and sub are strings
 */
export const VerifyIdToken = async (token: string, via: string): Promise<JWTPayload & { iss: string, sub: string } | null> => {
    // Never use the contents before verification (only read the payload after issuer, audience and signature are verified)
    let claims: JWTPayload
    try {
        const verifier = await bearerVerifier()
        if (!verifier) { return null }
        claims = (await jwtVerify(token, verifier.jwks, { issuer: verifier.issuer, audience: verifier.audience, algorithms: verifier.algorithms })).payload
    } catch (e) {
        console.warn(`[${via}]`, "JWT verification failed", (e as Error).message)
        return null
    }

    const assurance = CheckOidcAssurance(claims)
    if (assurance) {
        console.warn(`[${via}]`, "JWT does not satisfy auth.yaml", assurance, OidcAssuranceLog(claims))
        return null
    }
    const auth = getAuthConfig()
    if (auth.type === "firebase" && !FirebaseSignInAllowed(claims)) {
        // The value is set by Firebase (anonymous, ...). Logged with its length capped
        console.warn(`[${via}]`, "Firebase sign-in provider not allowed",
            String((claims.firebase as { sign_in_provider?: unknown } | undefined)?.sign_in_provider ?? "-").slice(0, 40))
        return null
    }
    if (typeof claims.iss !== "string" || !claims.iss || typeof claims.sub !== "string" || !claims.sub) { return null }
    return claims as JWTPayload & { iss: string, sub: string }
}

const AuthGateway = async (req: ThisRequest, res: any, next: any) => {
    if (!DBValidConfig()) {
        // No database config (not set up yet). SetupGateway already returned 503 for everything but /setup,
        // so only the allowed /setup requests reach here. Let them through as guest so setup can run.
        req.userInfo = {
            user: {
                isApi: false,
                role: "guest"
            }
        } satisfies UserInfo
        return next()
    }

    req.userInfo = {
        user: {
            isApi: false,
            role: "guest"
        }
    } satisfies UserInfo

    const authHeader = req.headers.authorization
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null

    // API keys (`Authorization: Bearer kz_...`). SECURITY (authentication): checked before the cookie (a request with a key runs as
    // the key's owner; CsrfGateway relies on this). An invalid key (unknown, revoked, expired, owner gone) gets 401 rather than guest,
    // so a wrong key is noticed.
    if (bearer !== null && IsApiKey(bearer)) {
        const found = await FindApiKeyOwner(bearer)
        const owner = found ? await LoadUserRole(found.uid) : null
        // Unusable if the key's role (use_role) was removed from the owner's allowed roles (the key is kept)
        if (!found || !owner || (found.useRole && !(owner.pg_roles ?? []).includes(found.useRole))) { return unauthorized(req, res) }
        // Unusable while the owner is disabled (the key is kept and works again once re-enabled)
        if (owner.disabled) { return disabledResponse(res, "api_key", found.uid) }
        // 403 when api_key.access does not allow the owner's role (the key is kept and works again once allowed)
        if (!ApiKeyAllowedRole(owner.role)) {
            return ExpressResponse(res, { ...ResponseApiError({ position: "AUTH_GATEWAY", reason: "api_key_not_allowed" }), statusCode: 403 })
        }
        req.userInfo = {
            user: {
                uid: found.uid,
                isApi: true,
                ...userRoleOf(owner, found.useRole),
                activeRole: found.useRole ?? undefined,
                // Whether this key allows query tab writes (CanWriteSql requires both the owner's permission and this)
                apiKeySqlWrite: found.sqlWrite || undefined,
                apiKeyUid: found.keyUid,
            }
        } satisfies UserInfo
        return next()
    }

    // MCP OAuth tokens (`Bearer kzat_...`). Treated as "API keys with an expiry issued to AI clients", the same as API keys above
    // (before the cookie, 401 when invalid, fixed role and 401 when it was removed, 403 for disabled owners, write permission).
    // In addition, 403 when ai.mcp_oauth.access does not allow the owner's role (can be turned off separately from API keys).
    // Refresh tokens (kzrt_) cannot be used as Bearer (401).
    if (bearer !== null && (bearer.startsWith(MCP_ACCESS_TOKEN_PREFIX) || bearer.startsWith(MCP_REFRESH_TOKEN_PREFIX))) {
        const found = bearer.startsWith(MCP_ACCESS_TOKEN_PREFIX) ? await FindMcpAccessToken(bearer) : null
        const owner = found ? await LoadUserRole(found.uid) : null
        if (!found || !owner || (found.useRole && !(owner.pg_roles ?? []).includes(found.useRole))) { return unauthorized(req, res, "invalid_token") }
        if (owner.disabled) { return disabledResponse(res, "mcp_oauth", found.uid) }
        if (!McpOauthAllowedRole(owner.role)) {
            return ExpressResponse(res, { ...ResponseApiError({ position: "AUTH_GATEWAY", reason: "mcp_oauth_not_allowed" }), statusCode: 403 })
        }
        req.userInfo = {
            user: {
                uid: found.uid,
                isApi: true,
                ...userRoleOf(owner, found.useRole),
                activeRole: found.useRole ?? undefined,
                apiKeySqlWrite: found.sqlWrite || undefined,
                mcpGrantUid: found.grantUid,
            }
        } satisfies UserInfo
        return next()
    }

    const sid = req.cookies?.[COOKIE_NAME]
    if (sid) {
        if (RedisValidConfig()) {
            const session = await getSession(sid)
            if (session?.user) {
                req.userInfo = { user: session.user }
                return next()
            }
        }
    }

    // No auth (type: none): requests with neither a session nor Authorization run as the initial administrator (noAuthUser below).
    // SECURITY (CSRF): requests with Authorization are excluded. CsrfGateway skips cookie-less writes with Authorization,
    // so making them admin here would let cross-origin writes through.
    if (authHeader === undefined) {
        const user = await noAuthUser()
        if (user) {
            req.userInfo = { user }
            return next()
        }
    }

    if (bearer === null) {
        return next()
    }

    const claims = await VerifyIdToken(bearer, "AuthGateway")
    if (!claims) { return next() }

    // Identity is extracted the same way as the OIDC callback and the firebase exchange endpoint (IdentityOf)
    const who = IdentityOf(claims)
    if (!who) { return next() }
    const { iss, sub, email, name } = who

    Object.assign(req.userInfo.user!, {
        provider: iss,
        sub,
        email,
        name,
        displayName: name,
    })
    req.bearerIdentity = { iss, sub, email, name }

    try {
        const row = await First<UserLiveRow>(`
        SELECT uid, provider, subject, email, display_name, role, pg_role, pg_roles, disabled_at
        FROM $T{users_live}
        WHERE provider = $1 AND subject= $2
        `, [iss, sub])

        if (!row && await FirstAdminPending()) {
            // SECURITY (first admin): while the first administrator is pending, users not in users are not created.
            // Only the endpoints that check pending and create the admin pass as guest (the claim is matched against bearerIdentity
            // and the right to create the admin). Everything else gets a 403 with the reason.
            if (FIRST_ADMIN_PATHS.includes(req.path.replace(/\/$/, ""))) { return next() }
            AuditLog("AUTH", "first_admin_pending_blocked", { uid: null, pgRole: null }, { via: "bearer", iss, sub })
            return ExpressResponse(res, { ...ResponseApiError({ position: "AUTH_GATEWAY", reason: FIRST_ADMIN_PENDING }), statusCode: 403 })
        }
        if (!row) {
            // Created with the new_user role of auth.yaml (same as the callback and the firebase exchange). Stays guest if the shape is wrong
            const created = await InsertIdpUser(who)
            if (created) {
                req.userInfo!.user!.uid = created.uid
                req.userInfo!.user!.role = created.role
                req.userInfo!.user!.pgRole = EffectiveRole({ role: created.role, pg_role: created.defaultRole, pg_roles: created.roles }, null) ?? undefined
            }
        } else if (row.disabled_at) {
            // Disabled user: not re-created and not downgraded to guest; a 403 with the reason
            return disabledResponse(res, "bearer", row.uid ?? null)
        } else {
            Object.assign(req.userInfo.user!, {
                uid: row.uid,
                provider: row.provider,
                // name stays the IdP claim set above (users has no name column; same as the OIDC callback)
                displayName: row.display_name,
                email: row.email,
                role: row.role ?? "guest",
                // Decided the same way as the re-read (RefreshUserRole)
                pgRole: EffectiveRole({ role: row.role ?? "guest", pg_role: row.pg_role ?? null, pg_roles: row.pg_roles ?? [] }, null) ?? undefined,
                isApi: false,
            } satisfies UserInfo["user"])
        }
    } catch (e) {
        console.error("[AuthGateway]", "DB lookup error", e)
    }

    next()
}

/**
 * 401 for an invalid key or token. For remote MCP (/mcp) it adds WWW-Authenticate (the OAuth resource_metadata), so clients
 * can find the authorization server. error is invalid_token from RFC 6750 (for OAuth tokens).
 */
const unauthorized = (req: ThisRequest, res: any, error?: "invalid_token") => {
    if (req.path === "/mcp") { res.setHeader("WWW-Authenticate", McpWwwAuthenticate(req, error)) }
    return ExpressResponse(res, ResponseStatusCode(401))
}

/**
 * 403 for requests of a disabled user (reason user_disabled). Records the attempt in [AUTH_AUDIT].
 * Bearer tokens and API keys come with every request, so it is recorded at most once a minute per user and route (to not flood the log).
 */
const disabledLogged = new Map<string, number>()
const DISABLED_LOG_INTERVAL_MS = 60_000
const disabledResponse = (res: any, via: "api_key" | "bearer" | "mcp_oauth", uid: string | null) => {
    const key = `${via}:${uid}`
    const now = Date.now()
    if ((disabledLogged.get(key) ?? 0) + DISABLED_LOG_INTERVAL_MS <= now) {
        if (disabledLogged.size >= ROLE_CACHE_SWEEP_SIZE) { disabledLogged.clear() }
        disabledLogged.set(key, now)
        AuditLog("AUTH", "disabled_user_blocked", { uid: null, pgRole: null }, { via, target_uid: uid })
    }
    return ExpressResponse(res, { ...ResponseApiError({ position: "AUTH_GATEWAY", reason: USER_DISABLED }), statusCode: 403 })
}

/** uid of the initial administrator (local-admin) used in no-auth mode. Dropped when the database connection changes (ForgetAllUserRoles) */
let noAuthUid: string | undefined

/**
 * The user for no-auth mode (type: none; for evaluation and local use only). null otherwise.
 *
 * SECURITY (authentication):
 * - Only applies when auth.yaml says type: none. Not when auth.yaml is missing or unreadable (getAuthConfig then returns the
 *   equivalent of none), so losing the config does not make everyone admin; meanwhile only the local-admin sign-in works.
 *   When changing: keep reading the raw config here instead of getAuthConfig.
 * - Everyone runs as the initial administrator (the local-admin row of users, created at startup by EnsureLocalAdmin), with that row's
 *   role and pg_role (local-admin is always admin). It becomes the owner of what is created and the author in history.
 *   null (stays guest) while the row does not exist.
 * - No session is created (set here on every request), so changing type takes effect from the next request.
 * - The password-change-required flag is ignored (not signed in, so the change screen cannot be reached).
 */
const noAuthUser = async (): Promise<User | null> => {
    const auth = GetConfig<AuthOptions>("auth")
    if (!DBValidConfig() || !auth || auth.type !== "none") { return null }
    noAuthUid ??= (await One(
        `SELECT uid FROM $T{users_live} WHERE provider = $1 AND subject = $2`, [LOCAL_ADMIN_PROVIDER, LOCAL_ADMIN_USERNAME],
    ) as string | null) ?? undefined
    if (!noAuthUid) { return null }
    const row = await LoadUserRole(noAuthUid)
    if (!row) {
        noAuthUid = undefined
        return null
    }
    return {
        uid: noAuthUid, isApi: false, noAuth: true,
        provider: LOCAL_ADMIN_PROVIDER, subject: LOCAL_ADMIN_USERNAME, name: LOCAL_ADMIN_USERNAME, displayName: LOCAL_ADMIN_USERNAME,
        ...userRoleOf(row),
        passwordChangeRequired: undefined,
    }
}

export type UserRoleRow = { role: UserRole, pg_role: string | null, pg_roles: string[], missing_roles: string[], password_change_required: boolean, sql_write: boolean, disabled: boolean }

/** SQL expression: whether the pg_role of a users_live row does not exist in PG (false for null, which runs as the connection role) */
export const PG_ROLE_MISSING_SQL =
    "(pg_role IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = pg_role))"

/**
 * Short-lived cache of re-read role / pg_role (uid -> value and expiry). Not used when role_check_cache_sec in app.yaml
 * (5 seconds when omitted) is 0. Entries are not removed by a timer; expires is compared with the current time on read
 * (an expired entry is re-read from the database and overwritten).
 *
 * SECURITY (authorization cache):
 * - Only values read from users_live go in (client input is only used as the uid key, and the uid comes from the session).
 * - Users not found (deleted) are not cached (looked up every time, so a deletion takes effect from the next request).
 * - Changes are delayed by at most the TTL. The memory is per process, so with several processes each expires on its own TTL.
 * - When changing: any new API that rewrites users must call ForgetUserRole(uid) (takes effect at once in that process).
 */
const roleCache = new Map<string, { row: UserRoleRow, expires: number }>()
/** Above this size, expired entries are swept (it only grows with the number of signed-in users, but just in case) */
const ROLE_CACHE_SWEEP_SIZE = 1000

/** Seconds when role_check_cache_sec is omitted */
const DEFAULT_ROLE_CACHE_SEC = 5

const roleCacheTtlMs = () => {
    const sec = Number((GetConfig<AppConfig>("app") || {}).role_check_cache_sec ?? DEFAULT_ROLE_CACHE_SEC)
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0
}

/** Call after rewriting users (drops the cached entry) */
export const ForgetUserRole = (uid: string) => {
    roleCache.delete(uid)
}

/** Drops everything (when the database connection changes) */
export const ForgetAllUserRoles = () => {
    roleCache.clear()
    noAuthUid = undefined
}

/** role / pg_role of users_live (with the short-lived cache). null if deleted. Works for other users too (service/layers.ts builds layers with the owner's privileges) */
export const LoadUserRole = async (uid: string): Promise<UserRoleRow | null> => {
    const ttl = roleCacheTtlMs()
    const now = Date.now()
    if (ttl > 0) {
        const hit = roleCache.get(uid)
        if (hit && hit.expires > now) {
            return hit.row
        }
    }
    const row = await First<UserRoleRow>(
        `SELECT role, pg_role, pg_roles, sql_write, ${PASSWORD_CHANGE_REQUIRED_SQL} AS password_change_required, disabled_at IS NOT NULL AS disabled,
                ARRAY(SELECT x FROM pg_catalog.unnest(pg_roles) AS x WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = x)) AS missing_roles
         FROM $T{users_live} WHERE uid = $1`, [uid],
    )
    if (ttl > 0 && row) {
        if (roleCache.size >= ROLE_CACHE_SWEEP_SIZE) {
            roleCache.forEach((v, k) => { if (v.expires <= now) roleCache.delete(k) })
        }
        roleCache.set(uid, {
            row: {
                role: row.role, pg_role: row.pg_role ?? null, pg_roles: row.pg_roles ?? [], missing_roles: row.missing_roles ?? [],
                password_change_required: row.password_change_required === true, sql_write: row.sql_write === true, disabled: row.disabled === true,
            },
            expires: now + ttl,
        })
    } else {
        roleCache.delete(uid)
    }
    return row
}

/**
 * The effective role: the chosen role if it is among the allowed roles, otherwise the default role (only if in the set).
 * For regular users with no default and exactly one allowed role, that role (there is nothing to choose, so they do not run as the
 * connection role). null when none applies. Admins stay null even with one role and no default (they run as the connection role;
 * admins are fully open).
 * SECURITY (authorization): the chosen role comes from the session (or the API key's use_role), so it must always be checked
 * against the set from users_live.
 */
export const EffectiveRole = (row: Pick<UserRoleRow, "pg_role" | "pg_roles"> & { role: string }, chosen: string | null | undefined): string | null => {
    const roles = row.pg_roles ?? []
    if (chosen && roles.includes(chosen)) { return chosen }
    if (row.pg_role && roles.includes(row.pg_role)) { return row.pg_role }
    return row.role === "user" && roles.length === 1 ? roles[0] : null
}

/** Turns a row read from users_live into User fields (flags that are not set are left out, keeping the usual session shape). chosen is the chosen role */
const userRoleOf = (row: UserRoleRow, chosen?: string | null): Pick<User, "role" | "pgRole" | "pgRoles" | "defaultPgRole" | "passwordChangeRequired" | "pgRoleMissing" | "sqlWrite"> => {
    const pgRole = EffectiveRole(row, chosen)
    return {
        role: row.role,
        pgRole: pgRole ?? undefined,
        pgRoles: row.pg_roles ?? [],
        defaultPgRole: row.pg_role ?? undefined,
        passwordChangeRequired: row.password_change_required === true || undefined,
        // The effective role does not exist in PG (dropped)
        pgRoleMissing: (!!pgRole && (row.missing_roles ?? []).includes(pgRole)) || undefined,
        sqlWrite: row.sql_write === true || undefined,
    }
}

/**
 * Before running, re-reads role / pg_role of the signed-in user from users_live (the router calls this unless disableCheckRole).
 * The session (Redis) keeps role / pg_role as they were at sign-in, so changes to users would otherwise not apply until signing in again.
 *
 * SECURITY (authorization):
 * - Not re-read: not signed in (no uid, guest), API keys (AuthGateway looks up the owner with LoadUserRole on every request),
 *   no database config (during setup).
 * - Users not in users_live (deleted) are treated as guest (the router returns 401 for endpoints that are not allowGuest).
 * - Disabled users (disabled_at) become guest, their session is deleted and "disabled" is returned (the router returns 403 user_disabled).
 *   Sessions are deleted when disabling, so this guards against sessions missed then and against the cache window.
 * - Changed values are written back to the session too (so /auth/me and the like do not return stale values). password_change_required
 *   is re-read as well (when set from the CLI, signed-in users cannot use anything else from the next request until they change it).
 * - The query tab write permission (sql_write) is re-read too. Revoked, writes stop from the next request (within the cache window).
 * - Whether pg_role exists in PG (pg_role_missing) is re-read too. When a DBA drops it, the router returns 403 from the next request
 *   (within the cache window).
 * - Database failures are thrown as they are (the router returns 500; stale values are never used to let a request through).
 */
export const RefreshUserRole = async (req: ThisRequest): Promise<"disabled" | void> => {
    const user = req.userInfo?.user
    // The no-auth user (noAuth) was also just read by AuthGateway within the same request
    if (!DBValidConfig() || !user?.uid || user.isApi || user.noAuth || user.role === "guest") {
        return
    }
    const row = await LoadUserRole(user.uid)
    if (!row) {
        req.userInfo = { user: { isApi: false, role: "guest" } }
        return
    }
    if (row.disabled) {
        req.userInfo = { user: { isApi: false, role: "guest" } }
        const sid = req.cookies?.[COOKIE_NAME]
        if (sid && RedisValidConfig()) { await deleteSession(sid) }
        return "disabled"
    }
    const next = userRoleOf(row, user.activeRole)
    // If the chosen role was removed from the set, fall back to the default
    const activeRole = user.activeRole && next.pgRoles!.includes(user.activeRole) ? user.activeRole : undefined
    if (next.role === user.role && next.pgRole === user.pgRole && _.isEqual(next.pgRoles, user.pgRoles) && next.defaultPgRole === user.defaultPgRole
        && next.passwordChangeRequired === user.passwordChangeRequired && next.pgRoleMissing === user.pgRoleMissing && next.sqlWrite === user.sqlWrite
        && activeRole === user.activeRole) {
        return
    }
    Object.assign(user, next, { activeRole })
    const sid = req.cookies?.[COOKIE_NAME]
    if (sid && RedisValidConfig()) {
        await updateSession(sid, { user })
    }
}

export default AuthGateway
