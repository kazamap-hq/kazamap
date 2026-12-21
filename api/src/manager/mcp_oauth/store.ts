import { createHash, randomBytes } from "node:crypto"
import type pg from "pg"
import _ from "ansuko"
import { Client, First, GetSqlMode, Query, RollbackAndRelease, Rows } from "kazamap-shared/helpers/db"
import {
    MCP_ACCESS_TOKEN_PREFIX,
    MCP_OAUTH_SCOPE,
    MCP_REFRESH_TOKEN_PREFIX,
    type McpOauthConnection,
    type McpOauthErrorReason,
    type McpOauthRequestInfo,
} from "kazamap-shared/types/mcp_oauth"
import type { User } from "@src/gateway/auth"
import { LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"
import { RoleUnchosen } from "@src/manager/role_conn"
import { sha256sum } from "@src/manager/util"
import { CheckMcpClientAuth, ResolveMcpClient, TouchMcpClient, type McpClientAuth } from "./clients"
import { GetMcpOauthConfig, IsOwnResource, RedirectAllowedNow, RedirectMatches, type McpOauthUrls } from "./policy"

// Authorization requests, authorization codes, connections (grants) and tokens of the MCP OAuth authorization server.
//
// SECURITY (authorization server):
// - Tickets (requests), codes and tokens are 32 random bytes (base64url). Tables hold only SHA-256 hashes. Raw values are handed over
//   once, in the issuing response or the redirect URL.
// - Flow: GET /oauth/authorize only stores the parameters as a ticket and moves to the web UI's consent screen (it is before sign-in, so
//   nothing is validated or fetched there). GET /oauth/request on the consent screen (after sign-in) checks the client and redirect URI
//   first (no error is returned to the redirect URI until it is confirmed; RFC 6749 4.1.2.1), then the other parameters
//   (response_type, PKCE, resource). [Allow] issues an authorization code (5 minutes).
// - Tickets expire in 30 minutes (including the time to sign in) and can be decided only once (decided_at). A ticket is bound to the
//   browser that opened authorize (cookie kazamap_oauth_browser), and the consent screen opens only from that browser. Even if a ticket
//   leaks (Referer and the like), someone else cannot consent first with their own account and connect the user's AI to it. A code is
//   bound to the person who consented.
// - Token endpoint (authorization_code): takes the code row FOR UPDATE and checks the client, redirect_uri (exact match), PKCE (S256)
//   and resource. If anything differs, the code is marked used (no retrying by brute force) and invalid_grant is returned. If a used
//   code comes again, the connection made from it is revoked as a whole.
// - Refresh: every rotation issues a new access and refresh token and sets used_at on the old refresh token. If one with used_at comes
//   again, the whole connection is revoked. The refresh expiry moves ai.mcp_oauth.refresh_token_ttl_days ahead at each rotation.
// - Access tokens are looked up by AuthGateway (FindMcpAccessToken), which checks expiry, connection revocation, and that the owner is
//   not local-admin. Roles, the access setting and the owner's state are checked by AuthGateway as for API keys.
// - What revokes: disconnecting by the user, password reset and change, recreating local-admin (the same places that delete
//   ai_user_keys). Disabling the user or removing a role does not revoke (AuthGateway returns 403/401; it works again when restored).
// - A ticket closed by a check on the consent screen keeps the reason (closed_error), and later reads from the same browser get the
//   same error.
// - private_key_jwt: the key location read on the consent screen (client.auth) is kept on the ticket and copied to grants.client_auth
//   when the connection is made. The token endpoint (code, refresh) and the revoke endpoint check it with CheckMcpClientAuth after
//   looking up the row (invalid_client if it does not match; the code is marked used). The token endpoint checks before taking the
//   row FOR UPDATE and afterwards only checks that the method is the same, so no lock is held while fetching public keys.

const TOKEN_BYTES = 32
/** Ticket lifetime (including the time to sign in) */
export const MCP_REQUEST_TTL_SEC = 30 * 60
/** Authorization code lifetime (from consent) */
export const MCP_CODE_TTL_SEC = 5 * 60
/** Interval for rewriting last_used_at, so it is not written on every request */
const TOUCH_INTERVAL_SEC = 60

const newSecret = (prefix = "") => prefix + randomBytes(TOKEN_BYTES).toString("base64url")
const hashOf = (v: string) => sha256sum(v)!

/** authorize parameters that are stored (unchecked values; overly long ones are not stored) */
const REQUEST_PARAM_KEYS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope"] as const
type RequestParams = Partial<Record<(typeof REQUEST_PARAM_KEYS)[number], string>>
const PARAM_MAX = 4096

/** The browser marker (cookie value) and its shape. Recreated when missing or malformed */
export const NewMcpBrowserKey = () => newSecret()
export const IsMcpBrowserKey = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v)

/** GET /oauth/authorize: stores the parameters and returns a ticket (checked on the consent screen). browserKey marks the browser that opened authorize */
export const CreateMcpAuthorizationRequest = async (query: Record<string, unknown>, browserKey: string): Promise<string> => {
    const params: RequestParams = {}
    for (const k of REQUEST_PARAM_KEYS) {
        const v = query[k]
        if (typeof v === "string" && v.length <= PARAM_MAX) { params[k] = v }
    }
    const handle = newSecret()
    await Query({ text: `INSERT INTO $T{mcp_oauth_requests} (request_hash, params, browser_hash) VALUES ($1, $2, $3)`, values: [hashOf(handle), JSON.stringify(params), hashOf(browserKey)] })
    return handle
}

type RequestRow = {
    request_hash: string
    params: RequestParams
    created_at: Date
    client: { name: string | null, kind: McpOauthRequestInfo["client_kind"], auth?: McpClientAuth | null } | null
    checked_at: Date | null
}

const LIVE_REQUEST_SQL = `decided_at IS NULL AND created_at > pg_catalog.now() - pg_catalog.make_interval(secs => ${MCP_REQUEST_TTL_SEC})`
/** Whether it is the browser that opened authorize ($2 is the SHA-256 of the cookie value; never matches without the cookie) */
const SAME_BROWSER_SQL = "browser_hash = $2"
const browserHashOf = (browserKey: unknown) => IsMcpBrowserKey(browserKey) ? hashOf(browserKey) : ""

/** URL that returns an error to the redirect URI (with state and iss; RFC 6749 4.1.2.1, RFC 9207) */
const errorRedirect = (redirectUri: string, error: string, description: string, state: string | undefined, issuer: string) => {
    const u = new URL(redirectUri)
    u.searchParams.set("error", error)
    u.searchParams.set("error_description", description)
    if (state !== undefined) { u.searchParams.set("state", state) }
    u.searchParams.set("iss", issuer)
    return u.href
}

export type McpRequestError = { reason: McpOauthErrorReason, status: number, redirect_to?: string }

/** Shape of PKCE code_challenge and code_verifier (RFC 7636: 43-128 unreserved characters) */
const PKCE_RE = /^[A-Za-z0-9\-._~]{43,128}$/

/** Whether the user may open the consent screen (as for issuing API keys: not local-admin, key requests or guests; ai.mcp_oauth.access) */
export const McpConsentDenied = (user: User | undefined, allowedRole: (role: string | undefined) => boolean): McpRequestError | null => {
    if (!user?.uid || user.isApi || user.role === "guest") { return { reason: "not_found", status: 401 } }
    if (user.provider === LOCAL_ADMIN_PROVIDER) { return { reason: "local_admin_not_allowed", status: 403 } }
    if (!allowedRole(user.role)) { return { reason: "mcp_oauth_not_allowed", status: 403 } }
    return null
}

/** Selectable roles and the default (same idea as creating an API key) */
const rolesOf = (user: User) => ({ roles: user.pgRoles ?? [], defaultRole: user.pgRole ?? null })

/**
 * GET /oauth/request: what the consent screen shows. The client and redirect URI are checked here; errors in other parameters found
 * after that carry redirect_to (the URL that returns to the redirect URI). On error the ticket is marked decided so it cannot be used again.
 */
export const GetMcpRequestInfo = async (
    handle: unknown, browserKey: unknown, user: User, urls: McpOauthUrls, sqlWriteAllowed: boolean,
): Promise<McpOauthRequestInfo | McpRequestError> => {
    if (typeof handle !== "string" || !handle) { return { reason: "request_not_found", status: 404 } }
    const hash = hashOf(handle)
    // Decided tickets are read too (a ticket closed by a check returns the reason it was closed)
    const row = await First<RequestRow & { decided_at: Date | null, closed_error: McpRequestError | null }>(
        `SELECT request_hash, params, created_at, client, checked_at, decided_at, closed_error FROM $T{mcp_oauth_requests}
         WHERE request_hash = $1 AND ${SAME_BROWSER_SQL} AND created_at > pg_catalog.now() - pg_catalog.make_interval(secs => ${MCP_REQUEST_TTL_SEC})`,
        [hash, browserHashOf(browserKey)],
    )
    if (!row || (row.decided_at && !row.closed_error)) { return { reason: "request_not_found", status: 404 } }
    if (row.closed_error) { return row.closed_error }
    const p = row.params ?? {}
    const close = (e: McpRequestError) => closeRequest(hash, e)

    const client = await ResolveMcpClient(p.client_id)
    if (!client) { return close({ reason: "invalid_client", status: 400 }) }
    const redirectUri = p.redirect_uri
    if (!redirectUri || !client.redirectUris.some(r => RedirectMatches(r, redirectUri)) || !RedirectAllowedNow(redirectUri)) {
        return close({ reason: "invalid_redirect_uri", status: 400 })
    }
    // Errors from here on are returned to the redirect URI
    const fail = (error: string, description: string): Promise<McpRequestError> =>
        close({ reason: "invalid_request", status: 400, redirect_to: errorRedirect(redirectUri, error, description, p.state, urls.issuer) })
    if (p.response_type !== "code") { return fail("unsupported_response_type", "response_type must be code") }
    if (!p.code_challenge || !PKCE_RE.test(p.code_challenge) || p.code_challenge_method !== "S256") { return fail("invalid_request", "PKCE with S256 is required") }
    if (!IsOwnResource(p.resource, urls)) { return fail("invalid_target", "resource must be this server's MCP endpoint") }

    await Query({
        text: `UPDATE $T{mcp_oauth_requests} SET client = $2, checked_at = pg_catalog.clock_timestamp() WHERE request_hash = $1`,
        values: [hash, JSON.stringify({ name: client.name, kind: client.kind, auth: client.clientAuth })],
    })
    const { roles, defaultRole } = rolesOf(user)
    return {
        client_name: client.name,
        client_id: client.clientId,
        client_kind: client.kind,
        redirect_host: new URL(redirectUri).host,
        redirect_uri: redirectUri,
        roles,
        default_role: defaultRole,
        sql_write_allowed: sqlWriteAllowed,
        strict: GetSqlMode() === "strict",
        expires_at: new Date(new Date(row.created_at).getTime() + MCP_REQUEST_TTL_SEC * 1000).toISOString(),
    }
}

/**
 * Closes a ticket and keeps the reason (later reads from the same browser get the same error). Only undecided tickets (the reason of an
 * already decided ticket is not rewritten). Returns e (request_not_found if it was already decided).
 */
const closeRequest = async (hash: string, e: McpRequestError): Promise<McpRequestError> => {
    const row = await First<{ request_hash: string }>(
        `UPDATE $T{mcp_oauth_requests} SET decided_at = pg_catalog.clock_timestamp(), closed_error = $2 WHERE request_hash = $1 AND decided_at IS NULL RETURNING request_hash`,
        [hash, JSON.stringify(e)],
    )
    return row ? e : { reason: "request_not_found", status: 404 }
}

/**
 * POST /oauth/consent: returns the redirect URL carrying a code for [Allow], or access_denied for [Cancel].
 * SECURITY (authorization): roles and write endpoints are decided as in creating an API key (CreateApiKey). When changing: keep them
 * the same, so a connection never carries more than its user has.
 */
export const DecideMcpRequest = async (
    body: unknown, browserKey: unknown, user: User, urls: McpOauthUrls, canWriteSql: boolean,
): Promise<{ redirect_to: string } | McpRequestError> => {
    const b = (_.isPlainObject(body) ? body : {}) as Record<string, unknown>
    if (typeof b.request !== "string" || !b.request || typeof b.approve !== "boolean") { return { reason: "request_not_found", status: 400 } }
    const hash = hashOf(b.request)
    const row = await First<RequestRow>(
        `SELECT request_hash, params, created_at, client, checked_at FROM $T{mcp_oauth_requests}
         WHERE request_hash = $1 AND ${SAME_BROWSER_SQL} AND checked_at IS NOT NULL AND ${LIVE_REQUEST_SQL}`,
        [hash, browserHashOf(browserKey)],
    )
    if (!row) { return { reason: "request_not_found", status: 404 } }
    const p = row.params
    const redirectUri = p.redirect_uri!
    // If an admin removed it from the allow list after the consent screen opened (up to 30 minutes), do not return to the redirect URI
    if (!RedirectAllowedNow(redirectUri)) { return closeRequest(hash, { reason: "invalid_redirect_uri", status: 400 }) }

    let useRole: string | null = null
    let sqlWrite = false
    let code: string | null = null
    if (b.approve) {
        if (!_.isNil(b.sql_write) && typeof b.sql_write !== "boolean") { return { reason: "invalid_request", status: 400 } }
        sqlWrite = b.sql_write === true
        if (sqlWrite && !canWriteSql) { return { reason: "sql_write_not_allowed", status: 400 } }
        const asked = b.role
        const { roles, defaultRole } = rolesOf(user)
        if (!_.isNil(asked) && (typeof asked !== "string" || !roles.includes(asked))) { return { reason: "invalid_role", status: 400 } }
        useRole = (asked as string | null | undefined) ?? defaultRole
        if (!useRole && (GetSqlMode() === "strict" || RoleUnchosen(user.role, null, user.pgRoles))) { return { reason: "role_required", status: 400 } }
        code = newSecret()
    }
    const updated = await First<{ request_hash: string }>(
        `UPDATE $T{mcp_oauth_requests} SET user_uid = $3, use_role = $4, sql_write = $5, code_hash = $6, decided_at = pg_catalog.clock_timestamp()
         WHERE request_hash = $1 AND ${SAME_BROWSER_SQL} AND ${LIVE_REQUEST_SQL} RETURNING request_hash`,
        [hash, browserHashOf(browserKey), user.uid, useRole, sqlWrite, code ? hashOf(code) : null],
    )
    if (!updated) { return { reason: "request_not_found", status: 404 } }
    if (!code) { return { redirect_to: errorRedirect(redirectUri, "access_denied", "the user denied the request", p.state, urls.issuer) } }
    const u = new URL(redirectUri)
    u.searchParams.set("code", code)
    if (p.state !== undefined) { u.searchParams.set("state", p.state) }
    u.searchParams.set("iss", urls.issuer)
    return { redirect_to: u.href }
}

/** Token endpoint errors (RFC 6749 5.2) */
export type TokenError = { error: "invalid_grant" | "invalid_request" | "invalid_target" | "invalid_client", error_description: string }
export type TokenResponse = { access_token: string, token_type: "Bearer", expires_in: number, refresh_token: string, scope: string }

const tokenError = (error: TokenError["error"], error_description: string): { ok: false, error: TokenError } => ({ ok: false, error: { error, error_description } })

/** Issues an access and refresh token for a connection (within the transaction on client) */
const issueTokens = async (client: pg.PoolClient, grantUid: string): Promise<TokenResponse> => {
    const config = GetMcpOauthConfig()
    const access = newSecret(MCP_ACCESS_TOKEN_PREFIX)
    const refresh = newSecret(MCP_REFRESH_TOKEN_PREFIX)
    await Query({
        text: `INSERT INTO $T{mcp_oauth_tokens} (token_hash, grant_uid, kind, expires_at) VALUES
               ($1, $3, 'access', pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => $4::double precision)),
               ($2, $3, 'refresh', pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => $5::double precision))`,
        values: [hashOf(access), hashOf(refresh), grantUid, config.accessTtlSec, config.refreshTtlMs / 1000],
    }, client)
    return { access_token: access, token_type: "Bearer", expires_in: config.accessTtlSec, refresh_token: refresh, scope: MCP_OAUTH_SCOPE }
}

const REVOKE_GRANT_SQL = `UPDATE $T{mcp_oauth_grants} SET revoked_at = pg_catalog.clock_timestamp(), revoked_reason = $2 WHERE uid = $1 AND revoked_at IS NULL`

type CodeRow = RequestRow & { user_uid: string | null, use_role: string | null, sql_write: boolean | null, decided_at: Date, used_at: Date | null, grant_uid: string | null, expired: boolean }

/** S256: whether BASE64URL(SHA256(code_verifier)) equals code_challenge */
const pkceMatches = (verifier: unknown, challenge: string | undefined) =>
    typeof verifier === "string" && PKCE_RE.test(verifier) && !!challenge && createHash("sha256").update(verifier).digest("base64url") === challenge

/** An authenticated client (result of AuthenticateMcpClient; assertion is the not yet verified private_key_jwt one) */
export type McpTokenClient = { clientId: string, assertion: string | null }

const CLIENT_AUTH_FAILED = "client authentication failed"

/**
 * Checks client authentication before taking the row FOR UPDATE (private_key_jwt fetches public keys from outside, so do not wait while
 * holding the lock). Only rows whose client_id matches are checked (codes and tokens of other clients are not; they become invalid_grant
 * below). Returns the method used for the check (later confirmed to equal the method of the locked row) and the result.
 */
const preCheckClientAuth = async (row: { client_id: string | null, client_auth: McpClientAuth | null } | null, auth: McpTokenClient, urls: McpOauthUrls) => {
    if (!row || row.client_id !== auth.clientId) { return { clientAuth: null, ok: false } }
    return { clientAuth: row.client_auth ?? null, ok: await CheckMcpClientAuth(auth.assertion, auth.clientId, row.client_auth, urls) }
}
const sameClientAuth = (checked: { clientAuth: McpClientAuth | null, ok: boolean }, now: McpClientAuth | null | undefined) =>
    checked.ok && _.isEqual(checked.clientAuth, now ?? null)

/** Token endpoint (grant_type=authorization_code) */
export const ExchangeMcpCode = async (body: Record<string, unknown>, auth: McpTokenClient, urls: McpOauthUrls): Promise<{ ok: true, token: TokenResponse } | { ok: false, error: TokenError }> => {
    const { clientId } = auth
    if (typeof body.code !== "string" || !body.code) { return tokenError("invalid_request", "code is required") }
    const checked = await preCheckClientAuth(await First<{ client_id: string | null, client_auth: McpClientAuth | null }>(
        `SELECT params->>'client_id' AS client_id, client->'auth' AS client_auth FROM $T{mcp_oauth_requests} WHERE code_hash = $1 AND used_at IS NULL`,
        [hashOf(body.code)],
    ), auth, urls)
    const client = await Client(true)
    try {
        const row = await First<CodeRow>(
            `SELECT request_hash, params, created_at, client, checked_at, user_uid, use_role, sql_write, decided_at, used_at, grant_uid,
                    decided_at <= pg_catalog.now() - pg_catalog.make_interval(secs => ${MCP_CODE_TTL_SEC}) AS expired
             FROM $T{mcp_oauth_requests} WHERE code_hash = $1 FOR UPDATE`,
            [hashOf(body.code)], client,
        )
        if (!row) { return tokenError("invalid_grant", "unknown code") }
        if (row.used_at) {
            // A used code came again: revoke the whole connection made from it (RFC 6749 4.1.2, OAuth 2.1)
            if (row.grant_uid) { await Query({ text: REVOKE_GRANT_SQL, values: [row.grant_uid, "code_reuse"] }, client) }
            await Query({ text: "COMMIT" }, client)
            return tokenError("invalid_grant", "code already used")
        }
        // Mark a failed code as used. Call it with return await: without await, the ROLLBACK in finally below runs first and the mark is lost
        const burn = async (description: string, error: TokenError["error"] = "invalid_grant") => {
            await Query({ text: `UPDATE $T{mcp_oauth_requests} SET used_at = pg_catalog.clock_timestamp() WHERE request_hash = $1`, values: [row.request_hash] }, client)
            await Query({ text: "COMMIT" }, client)
            return tokenError(error, description)
        }
        const p = row.params
        if (row.expired) { return await burn("code expired") }
        if (p.client_id !== clientId) { return await burn("code was issued to another client") }
        if (!sameClientAuth(checked, row.client?.auth)) { return await burn(CLIENT_AUTH_FAILED, "invalid_client") }
        if (body.redirect_uri !== p.redirect_uri) { return await burn("redirect_uri does not match") }
        if (!pkceMatches(body.code_verifier, p.code_challenge)) { return await burn("code_verifier does not match") }
        if (!_.isNil(body.resource) && !IsOwnResource(body.resource, urls)) { return await burn("resource must be this server's MCP endpoint", "invalid_target") }

        const grant = await First<{ uid: string }>(
            `INSERT INTO $T{mcp_oauth_grants} (user_uid, client_id, client_name, redirect_uri, use_role, sql_write, resource, scope, client_auth, last_used_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, pg_catalog.clock_timestamp()) RETURNING uid`,
            [row.user_uid, clientId, row.client?.name ?? null, p.redirect_uri, row.use_role, row.sql_write === true, urls.resource, MCP_OAUTH_SCOPE,
                row.client?.auth ? JSON.stringify(row.client.auth) : null], client,
        )
        await Query({ text: `UPDATE $T{mcp_oauth_requests} SET used_at = pg_catalog.clock_timestamp(), grant_uid = $2 WHERE request_hash = $1`, values: [row.request_hash, grant!.uid] }, client)
        const token = await issueTokens(client, grant!.uid)
        await Query({ text: "COMMIT" }, client)
        void TouchMcpClient(clientId).catch(e => console.warn("[MCP_OAUTH]", "client touch failed", (e as Error)?.name))
        return { ok: true, token }
    } finally {
        await RollbackAndRelease(client)
    }
}

type RefreshRow = { token_hash: string, grant_uid: string, used_at: Date | null, expired: boolean, client_id: string, revoked_at: Date | null, resource: string, client_auth: McpClientAuth | null }

/** Token endpoint (grant_type=refresh_token). Rotates the token; reuse revokes the whole connection */
export const RefreshMcpToken = async (body: Record<string, unknown>, auth: McpTokenClient, urls: McpOauthUrls): Promise<{ ok: true, token: TokenResponse } | { ok: false, error: TokenError }> => {
    const { clientId } = auth
    if (typeof body.refresh_token !== "string" || !body.refresh_token) { return tokenError("invalid_request", "refresh_token is required") }
    if (!_.isNil(body.resource) && !IsOwnResource(body.resource, urls)) { return tokenError("invalid_target", "resource must be this server's MCP endpoint") }
    const checked = await preCheckClientAuth(await First<{ client_id: string, client_auth: McpClientAuth | null }>(
        `SELECT g.client_id, g.client_auth FROM $T{mcp_oauth_tokens} AS t JOIN $T{mcp_oauth_grants} AS g ON g.uid = t.grant_uid
         WHERE t.token_hash = $1 AND t.kind = 'refresh' AND g.revoked_at IS NULL`,
        [hashOf(body.refresh_token)],
    ), auth, urls)
    const client = await Client(true)
    try {
        const row = await First<RefreshRow>(
            `SELECT t.token_hash, t.grant_uid, t.used_at, t.expires_at <= pg_catalog.now() AS expired, g.client_id, g.revoked_at, g.resource, g.client_auth
             FROM $T{mcp_oauth_tokens} AS t JOIN $T{mcp_oauth_grants} AS g ON g.uid = t.grant_uid
             WHERE t.token_hash = $1 AND t.kind = 'refresh' FOR UPDATE OF t, g`,
            [hashOf(body.refresh_token)], client,
        )
        if (!row || row.revoked_at || row.expired || row.client_id !== clientId) { return tokenError("invalid_grant", "invalid refresh_token") }
        // Client authentication comes before the reuse check, so someone without the key cannot revoke a connection with only a refresh token
        if (!sameClientAuth(checked, row.client_auth)) { return tokenError("invalid_client", CLIENT_AUTH_FAILED) }
        if (row.used_at) {
            await Query({ text: REVOKE_GRANT_SQL, values: [row.grant_uid, "refresh_reuse"] }, client)
            await Query({ text: "COMMIT" }, client)
            return tokenError("invalid_grant", "refresh_token already used")
        }
        await Query({ text: `UPDATE $T{mcp_oauth_tokens} SET used_at = pg_catalog.clock_timestamp() WHERE token_hash = $1`, values: [row.token_hash] }, client)
        await Query({ text: `UPDATE $T{mcp_oauth_grants} SET last_used_at = pg_catalog.clock_timestamp() WHERE uid = $1`, values: [row.grant_uid] }, client)
        const token = await issueTokens(client, row.grant_uid)
        await Query({ text: "COMMIT" }, client)
        void TouchMcpClient(clientId).catch(e => console.warn("[MCP_OAUTH]", "client touch failed", (e as Error)?.name))
        return { ok: true, token }
    } finally {
        await RollbackAndRelease(client)
    }
}

/**
 * Revoke endpoint (RFC 7009). Only tokens issued to the authenticated client: a refresh token revokes the whole connection, an access
 * token only itself. Unknown tokens and tokens of other clients say nothing (true; the caller returns 200). false if the connection's
 * method and the client authentication do not match (the caller returns 401 invalid_client).
 */
export const RevokeMcpTokenByClient = async (token: unknown, auth: McpTokenClient, urls: McpOauthUrls): Promise<boolean> => {
    if (typeof token !== "string" || !token) { return true }
    const { clientId } = auth
    const row = await First<{ token_hash: string, kind: string, grant_uid: string, client_id: string, client_auth: McpClientAuth | null }>(
        `SELECT t.token_hash, t.kind, t.grant_uid, g.client_id, g.client_auth FROM $T{mcp_oauth_tokens} AS t JOIN $T{mcp_oauth_grants} AS g ON g.uid = t.grant_uid WHERE t.token_hash = $1`,
        [hashOf(token)],
    )
    if (!row || row.client_id !== clientId) { return true }
    if (!await CheckMcpClientAuth(auth.assertion, clientId, row.client_auth, urls)) { return false }
    if (row.kind === "refresh") {
        await Query({ text: REVOKE_GRANT_SQL, values: [row.grant_uid, "revoked_by_client"] })
    } else {
        await Query({ text: `DELETE FROM $T{mcp_oauth_tokens} WHERE token_hash = $1`, values: [row.token_hash] })
    }
    return true
}

/** The connection of an access token (kzat_) as looked up by AuthGateway */
export interface McpAccessGrant {
    uid: string
    grantUid: string
    useRole: string | null
    sqlWrite: boolean
}

/** The connection of an access token (null if expired, revoked, or owned by local-admin) */
export const FindMcpAccessToken = async (token: string): Promise<McpAccessGrant | null> => {
    const row = await First<{ grant_uid: string, user_uid: string, use_role: string | null, sql_write: boolean, stale: boolean }>(
        `SELECT g.uid AS grant_uid, g.user_uid, g.use_role, g.sql_write,
                (g.last_used_at IS NULL OR g.last_used_at < pg_catalog.now() - pg_catalog.make_interval(secs => ${TOUCH_INTERVAL_SEC})) AS stale
         FROM $T{mcp_oauth_tokens} AS t JOIN $T{mcp_oauth_grants} AS g ON g.uid = t.grant_uid
         WHERE t.token_hash = $1 AND t.kind = 'access' AND t.expires_at > pg_catalog.now() AND g.revoked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM $T{users_live} AS u WHERE u.uid = g.user_uid AND u.provider = $2)`,
        [hashOf(token), LOCAL_ADMIN_PROVIDER],
    )
    if (!row) { return null }
    if (row.stale) {
        // Last used time (shown in My account). Not written on every request
        void Query({ text: `UPDATE $T{mcp_oauth_grants} SET last_used_at = pg_catalog.clock_timestamp() WHERE uid = $1`, values: [row.grant_uid] })
            .catch(e => console.warn("[MCP_OAUTH]", "grant touch failed", (e as Error)?.name))
    }
    return { uid: row.user_uid.trim(), grantUid: row.grant_uid.trim(), useRole: row.use_role ?? null, sqlWrite: row.sql_write === true }
}

/** The user's live connections (not revoked, with a usable refresh token), newest first */
export const ListMcpConnections = async (userUid: string): Promise<McpOauthConnection[]> => {
    const rows = await Rows<{ uid: string, client_name: string | null, client_id: string, redirect_uri: string, use_role: string | null, sql_write: boolean, created_at: Date, last_used_at: Date | null }>(
        `SELECT g.uid, g.client_name, g.client_id, g.redirect_uri, g.use_role, g.sql_write, g.created_at, g.last_used_at
         FROM $T{mcp_oauth_grants} AS g
         WHERE g.user_uid = $1 AND g.revoked_at IS NULL
           AND EXISTS (SELECT 1 FROM $T{mcp_oauth_tokens} AS t WHERE t.grant_uid = g.uid AND t.kind = 'refresh' AND t.used_at IS NULL AND t.expires_at > pg_catalog.now())
         ORDER BY g.created_at DESC, g.uid`,
        [userUid],
    ) ?? []
    return rows.map(r => ({
        uid: r.uid.trim(),
        client_name: r.client_name,
        client_id: r.client_id,
        redirect_host: (() => { try { return new URL(r.redirect_uri).host } catch { return "" } })(),
        role: r.use_role,
        sql_write: r.sql_write === true,
        created_at: new Date(r.created_at).toISOString(),
        last_used_at: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    }))
}

/** Disconnects one of the user's connections (false for someone else's or unknown ones) */
export const RevokeMcpConnection = async (grantUid: string, userUid: string): Promise<boolean> => {
    const row = await First<{ uid: string }>(
        `UPDATE $T{mcp_oauth_grants} SET revoked_at = pg_catalog.clock_timestamp(), revoked_reason = 'disconnect'
         WHERE uid = $1 AND user_uid = $2 AND revoked_at IS NULL RETURNING uid`,
        [grantUid, userUid],
    )
    return !!row
}

/** Disconnects all of the user's connections ([Disconnect all], password reset and change, recreating local-admin). Returns the number disconnected */
export const RevokeAllMcpConnections = async (userUid: string, reason: string, client?: pg.PoolClient): Promise<number> => {
    await burnPendingCodes(userUid, null, client)
    const rows = await Rows<{ uid: string }>(
        `UPDATE $T{mcp_oauth_grants} SET revoked_at = pg_catalog.clock_timestamp(), revoked_reason = $2 WHERE user_uid = $1 AND revoked_at IS NULL RETURNING uid`,
        [userUid, reason], client,
    )
    return rows?.length ?? 0
}

/**
 * Disconnects the user's connections made before at (password reset in Firebase: resets never reach kazamap, so times are compared at
 * sign-in; same idea as ForgetAiUserKeyOlderThan for the AI key). Returns the number disconnected.
 */
export const RevokeMcpConnectionsOlderThan = async (userUid: string, at: Date, reason: string): Promise<number> => {
    await burnPendingCodes(userUid, at)
    const rows = await Rows<{ uid: string }>(
        `UPDATE $T{mcp_oauth_grants} SET revoked_at = pg_catalog.clock_timestamp(), revoked_reason = $2
         WHERE user_uid = $1 AND revoked_at IS NULL AND created_at < $3 RETURNING uid`,
        [userUid, reason, at],
    )
    return rows?.length ?? 0
}

/** Also invalidates codes consented to but not yet exchanged (5 minutes), so an old consent cannot make a new connection right after disconnecting. With at, only consents before it */
const burnPendingCodes = (userUid: string, at: Date | null, client?: pg.PoolClient) => Query({
    text: `UPDATE $T{mcp_oauth_requests} SET used_at = pg_catalog.clock_timestamp()
           WHERE user_uid = $1 AND code_hash IS NOT NULL AND used_at IS NULL AND ($2::timestamptz IS NULL OR decided_at < $2::timestamptz)`,
    values: [userUid, at],
}, client)

/**
 * Cleanup (run by the import queue's gc). Tickets after 1 day; tokens and client_assertion jti values 1 day after expiry; connections 1 day
 * after revocation or when no token is left; dynamically registered clients with no live connection and unused for 30 days. Returns the number deleted.
 */
export const CleanupMcpOauth = async (): Promise<Record<string, number>> => {
    const count = async (sql: string) => Number((await First<{ n: string }>(`WITH d AS (${sql} RETURNING 1) SELECT pg_catalog.count(*) AS n FROM d`))?.n ?? 0)
    const result = {
        requests: await count(`DELETE FROM $T{mcp_oauth_requests} WHERE created_at < pg_catalog.now() - interval '1 day'`),
        tokens: await count(`DELETE FROM $T{mcp_oauth_tokens} WHERE expires_at < pg_catalog.now() - interval '1 day'`),
        grants: await count(
            `DELETE FROM $T{mcp_oauth_grants} AS g WHERE g.revoked_at < pg_catalog.now() - interval '1 day'
                OR (g.created_at < pg_catalog.now() - interval '1 day' AND NOT EXISTS (SELECT 1 FROM $T{mcp_oauth_tokens} AS t WHERE t.grant_uid = g.uid))`,
        ),
        assertions: await count(`DELETE FROM $T{mcp_oauth_assertions} WHERE expires_at < pg_catalog.now() - interval '1 day'`),
        orphan_tokens: await count(`DELETE FROM $T{mcp_oauth_tokens} AS t WHERE NOT EXISTS (SELECT 1 FROM $T{mcp_oauth_grants} AS g WHERE g.uid = t.grant_uid)`),
        clients: await count(
            `DELETE FROM $T{mcp_oauth_clients} AS c WHERE COALESCE(c.last_used_at, c.created_at) < pg_catalog.now() - interval '30 days'
                AND NOT EXISTS (SELECT 1 FROM $T{mcp_oauth_grants} AS g WHERE g.client_id = c.client_id AND g.revoked_at IS NULL)`,
        ),
    }
    return _.pickBy(result, n => n > 0) as Record<string, number>
}
