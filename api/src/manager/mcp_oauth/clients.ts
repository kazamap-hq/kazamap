import { randomBytes, timingSafeEqual } from "node:crypto"
import _ from "ansuko"
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet } from "jose"
import { First, Query } from "kazamap-shared/helpers/db"
import { FetchJson, FetchPolicyOf } from "kazamap-shared/helpers/safe_fetch"
import {
    MCP_CLIENT_ASSERTION_ALGS,
    MCP_CLIENT_ASSERTION_TYPE,
    MCP_CLIENT_ID_PREFIX,
    MCP_PRIVATE_KEY_JWT,
    MCP_TOKEN_AUTH_METHODS,
    type McpTokenAuthMethod,
} from "kazamap-shared/types/mcp_oauth"
import { sha256sum } from "@src/manager/util"
import { ParseRedirectUri, RedirectAllowedNow, type McpOauthUrls } from "./policy"

// AI clients of the MCP OAuth authorization server: registration, Client ID Metadata Documents (CIMD) and client authentication.
//
// SECURITY (authorization server):
// - Dynamic registration (RFC 7591, POST /oauth/register): anyone may register (MCP spec). Registering alone grants nothing; sign-in
//   and consent are still required. Only https or loopback redirect URIs are kept; the others are dropped and the rest is registered
//   (RFC 7591 lets the server replace values). In strict mode URIs not in the allow list are dropped too. If none are left, 400
//   invalid_redirect_uri. token_endpoint_auth_method defaults to client_secret_basic as in the RFC (the secret is returned once in the
//   response; the table holds only its SHA-256). grant_types are authorization_code and refresh_token; response_types only code.
// - Client ID Metadata Document (client_id is an https URL): the document is fetched when the consent screen opens (after sign-in).
//   When changing: never fetch it in authorize before sign-in, or anyone could make the api fetch external URLs. It is fetched with
//   SafeFetch like import URLs (public https only, no connections to internal addresses, redirect targets checked too). The document's
//   client_id must equal the URL exactly; token_endpoint_auth_method must be absent, none or private_key_jwt.
// - Client authentication at the token endpoint: clients with a secret need Basic or client_secret in the body (SHA-256 values
//   compared with timingSafeEqual). Clients without a secret (none, CIMD) that send one get invalid_client.
// - private_key_jwt: only when a CIMD document declares it (the document needs an https jwks_uri; not accepted for dynamic
//   registration). The jwks_uri and alg read on the consent screen are kept on the ticket and the connection. The token and revoke
//   endpoints fetch that jwks_uri with SafeFetch and verify client_assertion only after a valid code, refresh token or token arrived,
//   so endpoints without sign-in cannot be used to fetch unknown URLs. A declaring client needs client_assertion every time; a client
//   that did not declare it and sends one gets invalid_client (CIMD draft 6.2).
//   Verification: alg is RS256, PS256 or ES256 (only token_endpoint_auth_signing_alg if the document has it); iss and sub are the
//   client_id; aud is the issuer, the token endpoint or the revoke endpoint; exp is required and no later than 5 minutes + 60 seconds
//   from now; jti is required, kept in a table until exp, and rejected the second time.
//   Public keys are cached for 5 minutes and re-fetched once when the kid is not found (key rotation).

/** Where a private_key_jwt client's keys are (read from the CIMD document on the consent screen and kept on the ticket and the connection) */
export interface McpClientAuth {
    method: typeof MCP_PRIVATE_KEY_JWT
    jwks_uri: string
    /** token_endpoint_auth_signing_alg of the document (null if absent: any of MCP_CLIENT_ASSERTION_ALGS) */
    alg: string | null
}

/** A resolved client */
export interface McpOauthClient {
    clientId: string
    kind: "registered" | "metadata_document"
    /** The name the client gives itself */
    name: string | null
    redirectUris: string[]
    authMethod: McpTokenAuthMethod | typeof MCP_PRIVATE_KEY_JWT
    /** SHA-256 of the secret (null for none) */
    secretHash: string | null
    /** Where the private_key_jwt keys are (null otherwise) */
    clientAuth: McpClientAuth | null
}

/** Length limits for strings the client sends (names, URLs), kept small since they are stored in a table */
const NAME_MAX = 200
const URL_MAX = 2000
const REDIRECT_URIS_MAX = 20
/** Size limit and timeout for CIMD documents and public keys (JWKS) */
const METADATA_MAX_BYTES = 64 * 1024
const METADATA_TIMEOUT_MS = 5000

const SECRET_BYTES = 32

const str = (v: unknown, max: number): string | null => typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null

/**
 * The name the client gives (shown on the consent screen and in My account). Control characters and bidirectional control characters
 * (U+200E, U+200F, U+202A-202E, U+2066-2069) are removed.
 * SECURITY (consent screen): so reordering the text cannot make it look like another name. No name if nothing is left.
 */
// eslint-disable-next-line no-control-regex
const NAME_STRIP_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const nameOf = (v: unknown): string | null => {
    const s = str(v, NAME_MAX)
    return s ? str(s.replace(NAME_STRIP_RE, ""), NAME_MAX) : null
}

/** The redirect URIs that are accepted (others are dropped under the current mode's rules) */
const acceptedRedirectUris = (raw: unknown): string[] =>
    _.uniq((Array.isArray(raw) ? raw : []).filter((u): u is string => typeof u === "string" && !!ParseRedirectUri(u) && RedirectAllowedNow(u)))

/** RFC 7591 errors */
export type RegisterError = { error: "invalid_redirect_uri" | "invalid_client_metadata", error_description: string }

/** Dynamic registration (POST /oauth/register). On success, the RFC 7591 response body */
export const RegisterMcpClient = async (body: unknown): Promise<{ ok: true, response: Record<string, unknown> } | { ok: false, error: RegisterError }> => {
    const b = (_.isPlainObject(body) ? body : {}) as Record<string, unknown>
    const fail = (error: RegisterError["error"], error_description: string) => ({ ok: false as const, error: { error, error_description } })

    if (!Array.isArray(b.redirect_uris) || !b.redirect_uris.length || b.redirect_uris.length > REDIRECT_URIS_MAX) {
        return fail("invalid_redirect_uri", "redirect_uris is required")
    }
    const redirectUris = acceptedRedirectUris(b.redirect_uris)
    if (!redirectUris.length) { return fail("invalid_redirect_uri", "no acceptable redirect_uris (https or loopback http)") }

    const method = b.token_endpoint_auth_method ?? "client_secret_basic"
    if (!(MCP_TOKEN_AUTH_METHODS as readonly unknown[]).includes(method)) { return fail("invalid_client_metadata", "unsupported token_endpoint_auth_method") }
    const grantTypes = b.grant_types ?? ["authorization_code"]
    if (!Array.isArray(grantTypes) || !grantTypes.every(g => ["authorization_code", "refresh_token"].includes(g)) || !grantTypes.includes("authorization_code")) {
        return fail("invalid_client_metadata", "grant_types must be authorization_code (and refresh_token)")
    }
    const responseTypes = b.response_types ?? ["code"]
    if (!Array.isArray(responseTypes) || !responseTypes.every(r => r === "code")) { return fail("invalid_client_metadata", "response_types must be code") }
    if (!_.isNil(b.client_name) && !str(b.client_name, NAME_MAX)) { return fail("invalid_client_metadata", "invalid client_name") }
    if (!_.isNil(b.client_uri) && !str(b.client_uri, URL_MAX)) { return fail("invalid_client_metadata", "invalid client_uri") }

    const clientId = MCP_CLIENT_ID_PREFIX + randomBytes(24).toString("base64url")
    const secret = method === "none" ? null : randomBytes(SECRET_BYTES).toString("base64url")
    const name = nameOf(b.client_name)
    const clientUri = str(b.client_uri, URL_MAX)
    const row = await First<{ created_at: Date }>(
        `INSERT INTO $T{mcp_oauth_clients} (client_id, client_secret, token_endpoint_auth_method, redirect_uris, client_name, client_uri)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING created_at`,
        [clientId, secret ? sha256sum(secret) : null, method, redirectUris, name, clientUri],
    )
    return {
        ok: true,
        response: {
            client_id: clientId,
            ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
            client_id_issued_at: Math.floor(new Date(row!.created_at).getTime() / 1000),
            redirect_uris: redirectUris,
            token_endpoint_auth_method: method,
            grant_types: _.uniq(grantTypes),
            response_types: ["code"],
            ...(name ? { client_name: name } : {}),
            ...(clientUri ? { client_uri: clientUri } : {}),
        },
    }
}

/** Whether client_id has the shape of a CIMD URL (https, with a path, no fragment, no userinfo, no . or .. segments) */
export const IsMetadataDocumentClientId = (clientId: string): boolean => {
    if (!clientId.startsWith("https://") || clientId.length > URL_MAX) { return false }
    try {
        const u = new URL(clientId)
        return u.href === clientId && u.pathname !== "/" && !u.hash && !u.username && !u.password
            && !clientId.split("?")[0].split("/").slice(3).some(s => s === "." || s === "..")
    } catch {
        return false
    }
}

/** How CIMD documents are fetched (public https only; never internal addresses or http) */
const METADATA_POLICY = FetchPolicyOf({ allow_hosts: [], deny_hosts: [], allow_private_cidrs: [], allow_http: false })

/** Replacement for golden tests (instead of fetching documents) */
let metadataFetcher: ((url: string) => Promise<unknown>) | null = null
export const SetMcpMetadataFetcher = (f: ((url: string) => Promise<unknown>) | null) => { metadataFetcher = f }

const fetchMetadataDocument = async (url: string): Promise<unknown> => {
    if (metadataFetcher) { return metadataFetcher(url) }
    const { json } = await FetchJson(url, { policy: METADATA_POLICY, signal: AbortSignal.timeout(METADATA_TIMEOUT_MS), maxBytes: METADATA_MAX_BYTES, accept: "application/json" })
    return json
}

/** Fetches a CIMD document and checks its shape. null if unusable (the reason is only logged) */
const resolveMetadataDocument = async (clientId: string): Promise<McpOauthClient | null> => {
    let doc: unknown
    try {
        doc = await fetchMetadataDocument(clientId)
    } catch (e) {
        console.warn("[MCP_OAUTH]", "client metadata document fetch failed", (e as Error)?.name ?? "error")
        return null
    }
    if (!_.isPlainObject(doc)) { return null }
    const d = doc as Record<string, unknown>
    if (d.client_id !== clientId) { return null }
    const method = d.token_endpoint_auth_method ?? "none"
    let clientAuth: McpClientAuth | null = null
    if (method === MCP_PRIVATE_KEY_JWT) {
        // Keys only from jwks_uri (jwks inside the document is not supported). alg must be one that is accepted
        if (!isHttpsUrl(d.jwks_uri)) { return null }
        const alg = d.token_endpoint_auth_signing_alg ?? null
        if (alg !== null && !(MCP_CLIENT_ASSERTION_ALGS as readonly unknown[]).includes(alg)) { return null }
        clientAuth = { method: MCP_PRIVATE_KEY_JWT, jwks_uri: d.jwks_uri as string, alg: alg as string | null }
    } else if (method !== "none") {
        return null
    }
    const redirectUris = acceptedRedirectUris(d.redirect_uris)
    if (!redirectUris.length) { return null }
    return {
        clientId, kind: "metadata_document", name: nameOf(d.client_name), redirectUris,
        authMethod: clientAuth ? MCP_PRIVATE_KEY_JWT : "none", secretHash: null, clientAuth,
    }
}

/** Shape of jwks_uri (https, no userinfo or fragment; SafeFetch decides whether it can be fetched) */
const isHttpsUrl = (v: unknown): boolean => {
    if (typeof v !== "string" || !v.startsWith("https://") || v.length > URL_MAX) { return false }
    try {
        const u = new URL(v)
        return !u.hash && !u.username && !u.password
    } catch {
        return false
    }
}

type ClientRow = { client_id: string, client_secret: string | null, token_endpoint_auth_method: McpTokenAuthMethod, redirect_uris: string[], client_name: string | null }

const registeredClient = async (clientId: string): Promise<McpOauthClient | null> => {
    const row = await First<ClientRow>(
        `SELECT client_id, client_secret, token_endpoint_auth_method, redirect_uris, client_name FROM $T{mcp_oauth_clients} WHERE client_id = $1`, [clientId],
    )
    return row ? {
        clientId: row.client_id, kind: "registered", name: row.client_name, redirectUris: row.redirect_uris ?? [],
        authMethod: row.token_endpoint_auth_method, secretHash: row.client_secret, clientAuth: null,
    } : null
}

/** Looks up a client by client_id (for the consent screen; fetches the document for CIMD). null if not found or unusable */
export const ResolveMcpClient = async (clientId: unknown): Promise<McpOauthClient | null> => {
    if (typeof clientId !== "string" || !clientId) { return null }
    if (clientId.startsWith(MCP_CLIENT_ID_PREFIX)) { return registeredClient(clientId) }
    return IsMetadataDocumentClientId(clientId) ? resolveMetadataDocument(clientId) : null
}

/**
 * Result of authenticating a client at the token endpoint. basic is whether it came with Basic (the invalid_client 401 then gets
 * WWW-Authenticate). assertion is the private_key_jwt client_assertion, not yet verified: the key location is on the ticket or the
 * connection, so it is verified with VerifyMcpClientAssertion after the code or token is looked up. A CIMD client with a null assertion
 * came as none.
 */
export type ClientAuthResult = { ok: true, clientId: string, assertion: string | null } | { ok: false, basic: boolean }

const decodeBasic = (header: string | undefined): { id: string, secret: string } | null => {
    if (!header?.startsWith("Basic ")) { return null }
    const raw = Buffer.from(header.slice(6).trim(), "base64").toString("utf8")
    const i = raw.indexOf(":")
    if (i < 0) { return null }
    try {
        // RFC 6749 2.3.1: values are application/x-www-form-urlencoded before being put in Basic
        return { id: decodeURIComponent(raw.slice(0, i).replace(/\+/g, " ")), secret: decodeURIComponent(raw.slice(i + 1).replace(/\+/g, " ")) }
    } catch {
        return null
    }
}

const sameHash = (a: string, b: string) => {
    const x = Buffer.from(a, "hex")
    const y = Buffer.from(b, "hex")
    return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}

/**
 * Client authentication at the token and revoke endpoints: Basic, client_secret in the body, or only client_id in the body (none).
 * SECURITY (authorization server): only the table is read; CIMD documents are not fetched here. Codes and tokens are bound to client_id,
 * so a URL-shaped client_id is treated as a public client. When changing: keep secrets compared as hashes in constant time.
 */
export const AuthenticateMcpClient = async (authorization: string | undefined, body: Record<string, unknown>): Promise<ClientAuthResult> => {
    if (!_.isNil(body.client_assertion) || !_.isNil(body.client_assertion_type)) { return assertionClient(authorization, body) }
    const basic = decodeBasic(authorization)
    if (authorization?.startsWith("Basic ") && !basic) { return { ok: false, basic: true } }
    const bodyId = typeof body.client_id === "string" ? body.client_id : null
    const bodySecret = typeof body.client_secret === "string" && body.client_secret ? body.client_secret : null
    if (basic && (bodySecret || (bodyId && bodyId !== basic.id))) { return { ok: false, basic: true } }
    const clientId = basic?.id ?? bodyId
    const secret = basic?.secret ?? bodySecret
    if (!clientId) { return { ok: false, basic: !!basic } }

    if (clientId.startsWith(MCP_CLIENT_ID_PREFIX)) {
        const client = await registeredClient(clientId)
        if (!client) { return { ok: false, basic: !!basic } }
        if (client.secretHash) {
            return secret && sameHash(client.secretHash, sha256sum(secret)!) ? { ok: true, clientId, assertion: null } : { ok: false, basic: !!basic }
        }
        return secret ? { ok: false, basic: !!basic } : { ok: true, clientId, assertion: null }
    }
    if (IsMetadataDocumentClientId(clientId) && !secret) { return { ok: true, clientId, assertion: null } }
    return { ok: false, basic: !!basic }
}

/** Shape of a JWT (three base64url parts joined by .; length is limited) */
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const ASSERTION_MAX = 8192

/**
 * A client that came with client_assertion (private_key_jwt, CIMD only). Only the shape and client_id are checked here (the signature is
 * verified later with the key location on the ticket or connection). Not accepted together with Basic or client_secret. If the body has
 * client_id, it must equal iss and sub.
 */
const assertionClient = (authorization: string | undefined, body: Record<string, unknown>): ClientAuthResult => {
    const assertion = body.client_assertion
    if (authorization?.startsWith("Basic ") || !_.isNil(body.client_secret)) { return { ok: false, basic: !!authorization?.startsWith("Basic ") } }
    if (body.client_assertion_type !== MCP_CLIENT_ASSERTION_TYPE || typeof assertion !== "string" || assertion.length > ASSERTION_MAX || !JWT_RE.test(assertion)) {
        return { ok: false, basic: false }
    }
    let claims: Record<string, unknown>
    try {
        claims = decodeJwt(assertion)
    } catch {
        return { ok: false, basic: false }
    }
    const clientId = claims.sub
    if (typeof clientId !== "string" || claims.iss !== clientId || !IsMetadataDocumentClientId(clientId)) { return { ok: false, basic: false } }
    if (!_.isNil(body.client_id) && body.client_id !== clientId) { return { ok: false, basic: false } }
    return { ok: true, clientId, assertion }
}

/** Cache of public keys (JWKS). ChatGPT's jwks_uri has max-age=300 */
const JWKS_TTL_MS = 5 * 60 * 1000
const jwksCache = new Map<string, { jwks: JSONWebKeySet, at: number }>()

const fetchJwks = async (uri: string, fresh: boolean): Promise<JSONWebKeySet | null> => {
    const hit = jwksCache.get(uri)
    if (!fresh && hit && Date.now() - hit.at < JWKS_TTL_MS) { return hit.jwks }
    let body: unknown
    try {
        body = await fetchMetadataDocument(uri)
    } catch (e) {
        console.warn("[MCP_OAUTH]", "client jwks fetch failed", (e as Error)?.name ?? "error")
        return null
    }
    if (!_.isPlainObject(body) || !Array.isArray((body as JSONWebKeySet).keys)) { return null }
    const jwks = { keys: (body as JSONWebKeySet).keys.filter(k => _.isPlainObject(k)) }
    jwksCache.set(uri, { jwks, at: Date.now() })
    return jwks
}

/** For golden tests: clears the public key cache */
export const ClearMcpJwksCache = () => jwksCache.clear()

/** Maximum exp of client_assertion, from now (clock skew is tolerated too) */
const ASSERTION_MAX_LIFETIME_SEC = 5 * 60
const CLOCK_SKEW_SEC = 60

/**
 * Verifies a private_key_jwt client_assertion. On success, keeps the jti until exp (false the second time, against replay).
 * The reason for failure is only logged (the response is invalid_client).
 */
export const VerifyMcpClientAssertion = async (assertion: string, clientId: string, auth: McpClientAuth, urls: McpOauthUrls): Promise<boolean> => {
    const fail = (why: string) => { console.warn("[MCP_OAUTH]", "client assertion rejected", why); return false }
    const algorithms = auth.alg ? [auth.alg] : [...MCP_CLIENT_ASSERTION_ALGS]
    const verify = async (fresh: boolean) => {
        const jwks = await fetchJwks(auth.jwks_uri, fresh)
        if (!jwks) { throw Object.assign(new Error("jwks unavailable"), { code: "KAZAMAP_JWKS_UNAVAILABLE" }) }
        return jwtVerify(assertion, createLocalJWKSet(jwks), {
            algorithms, issuer: clientId, subject: clientId, audience: [urls.issuer, urls.token, urls.revoke],
            requiredClaims: ["exp", "jti"], clockTolerance: CLOCK_SKEW_SEC,
        })
    }
    let payload: Record<string, unknown>
    try {
        payload = (await verify(false)).payload
    } catch (e) {
        if ((e as { code?: string })?.code !== "ERR_JWKS_NO_MATCHING_KEY") { return fail((e as { code?: string })?.code ?? "error") }
        // The keys may have been rotated: fetch once more
        try {
            payload = (await verify(true)).payload
        } catch (e2) {
            return fail((e2 as { code?: string })?.code ?? "error")
        }
    }
    const exp = payload.exp as number
    if (exp > Date.now() / 1000 + ASSERTION_MAX_LIFETIME_SEC + CLOCK_SKEW_SEC) { return fail("exp too far") }
    const jti = payload.jti
    if (typeof jti !== "string" || !jti || jti.length > 512) { return fail("invalid jti") }
    const row = await First<{ jti_hash: string }>(
        `INSERT INTO $T{mcp_oauth_assertions} (jti_hash, expires_at) VALUES ($1, pg_catalog.to_timestamp($2)) ON CONFLICT (jti_hash) DO NOTHING RETURNING jti_hash`,
        [sha256sum(`${clientId}\n${jti}`), exp],
    )
    return row ? true : fail("jti reused")
}

/**
 * Whether the authentication that came matches the method kept on the ticket or connection (private_key_jwt is also verified). false
 * means invalid_client. An assertion when clientAuth is null (none or secret), and no assertion with private_key_jwt, are both false.
 */
export const CheckMcpClientAuth = async (assertion: string | null, clientId: string, clientAuth: McpClientAuth | null | undefined, urls: McpOauthUrls): Promise<boolean> => {
    if (!clientAuth) { return assertion === null }
    if (assertion === null || clientAuth.method !== MCP_PRIVATE_KEY_JWT) { return false }
    return VerifyMcpClientAssertion(assertion, clientId, clientAuth, urls)
}

/** Records that a token was issued (used to find unused clients to delete) */
export const TouchMcpClient = async (clientId: string): Promise<void> => {
    if (!clientId.startsWith(MCP_CLIENT_ID_PREFIX)) { return }
    await Query({ text: `UPDATE $T{mcp_oauth_clients} SET last_used_at = pg_catalog.clock_timestamp() WHERE client_id = $1`, values: [clientId] })
}
