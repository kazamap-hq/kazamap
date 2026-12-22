import * as oidcClient from "openid-client"
import type { RequestEvent, RequestParams } from "@src/app"
import type { ServiceDef, ServiceType } from "@src/router"
import { ResponseApiError, ResponseData, ResponseJson, ResponseRedirect, ResponseStatusCode, ResponseWithCookies } from "@src/manager/api_gateway"
import { CheckOidcAssurance, DefaultPostLogoutRedirectUri, FirebaseLoginOptionsOf, OidcAssuranceLog, UnknownFirebaseProviders, getAuthConfig, getOidcConfig, OidcAuthRequestParams, OidcRedirectUri } from "@src/manager/auth_config"
import { ApiBaseUrl, AppOrigin } from "@src/manager/public_url"
import { OidcRedirectUriOf } from "kazamap-shared/setup/public_url"
import { PASSWORD_SUBJECT_MATCH, PasswordSubject, verifyPasswordOrDummy } from "@src/manager/password"
import { LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"
import { DisableTotp, EnableTotp, MfaStatusOf, RegenerateRecoveryCodes, SetupTotp, VerifySecondFactor } from "@src/manager/local_admin_mfa"
import { CountSigninAttempt, ResetSigninAttempts } from "@src/manager/signin_limit"
import { AcceptPasswordForgot, PasswordResetAvailable, SetPasswordWithToken, ViewPasswordToken } from "@src/manager/password_reset"
import { CanChangePassword, ChangeOwnPassword, PasswordPolicyForUser } from "@src/manager/password_change"
import {
    createSession,
    deleteSession,
    getSession,
    updateSession,
    sessionCookieOptions,
    COOKIE_NAME,
    DeleteUserSessions,
} from "@src/manager/session"
import { BearerIdentity, EffectiveRole, ForgetUserRole, LoadUserRole, PASSWORD_CHANGE_REQUIRED_SQL, User, VerifyIdToken } from "@src/gateway/auth"
import { RoleMissingFor } from "@src/manager/role_conn"
import { CanDataExport, CanExport } from "@src/manager/export_access"
import { IdentityOf, InsertIdpUser } from "@src/manager/new_user"
import { CanWriteSql } from "@src/manager/query_tx"
import { SetUserLocale, UserLocaleOf } from "@src/manager/user_locale"
import { USER_LOCALE_RE } from "kazamap-shared/types/auth"
import { First, GetSqlMode, HasRoleConnection, One, ValidConfig } from "kazamap-shared/helpers/db"
import type { AuthRoles } from "kazamap-shared/types/auth_role"
import { CanIssueApiKey, CanListApiKeys, CreateApiKey, GetApiKey, ListApiKeys, RevokeApiKey } from "@src/manager/api_keys"
import { ListMcpConnections, RevokeAllMcpConnections, RevokeMcpConnection, RevokeMcpConnectionsOlderThan } from "@src/manager/mcp_oauth/store"
import type { ApiKeyErrorReason } from "kazamap-shared/types/api_keys"
import {
    IDP_ERROR,
    IDP_UNAVAILABLE,
    SSO_ERROR_PARAM,
    USER_DISABLED,
    type AuthProviderResult,
    type FirebaseSessionErrorReason,
    type FirebaseSessionRequest,
    type FirebaseSessionResult,
    type FirstAdminErrorReason,
    type FirstAdminStatus,
    type UserRole,
} from "kazamap-shared/types/auth"
import { ClaimFirstAdmin, FirstAdminIdentity, FirstAdminPending, IssueFirstAdminTicket } from "@src/manager/first_admin"
import { AuditActorOf, AuditLog } from "@src/manager/audit_log"
import { ErrorReportSendModeOf } from "@src/manager/error_report"
import { ForgetAiUserKeyOlderThan } from "@src/manager/ai/user_key"
import { FirebasePasswordUpdatedAt } from "@src/manager/firebase_lookup"
import _ from "ansuko"

const isSecure = () => process.env.NODE_ENV === "production"

/**
 * SECURITY (open redirect): limits the post-sign-in destination (return_to) to same-origin paths, so it cannot send users to other sites.
 * Only values starting with "/" and not with "//" or "/\" (browsers read those as another host) pass; anything else becomes "/".
 * The path is also judged after URL normalization: removing dot segments can turn "/.//host" into "//host".
 * When changing: keep rejecting control characters as well.
 */
export const SafeReturnTo = (value: unknown): string => {
    if (typeof value !== "string" || !value.startsWith("/")) { return "/" }
    if (value.startsWith("//") || value.startsWith("/\\")) { return "/" }
    // Browsers strip control characters (tab, newline, ...), which can turn the value into "//"
    if (/[\x00-\x1f\x7f]/.test(value)) { return "/" }
    if (new URL(value, "http://kazamap.invalid").pathname.startsWith("//")) { return "/" }
    return value
}

/**
 * Where to send the browser back to the web UI sign-in screen with a reason (sso_error) when an OIDC sign-in fails
 * (the return path, keeping query and #). A bare 4xx or 5xx in the browser gives no hint what to do and no way back.
 * SECURITY (open redirect): new URL() removes dot segments, so a pathname that came out as "//host" is not used.
 */
const ssoErrorBack = (returnTo: string | undefined, reason: string): string => {
    const back = new URL(returnTo ?? "/", "http://kazamap.invalid")
    back.searchParams.set(SSO_ERROR_PARAM, reason)
    if (back.pathname.startsWith("//")) { return `/?${SSO_ERROR_PARAM}=${encodeURIComponent(reason)}` }
    return back.pathname + back.search + back.hash
}

/**
 * URL that also signs out of the IdP (RP-Initiated Logout). null for non-OIDC, when the IdP does not publish one, or when discovery fails.
 * logout_url in auth.yaml is used as written when set (for IdPs like Cognito that do not publish the standard end_session_endpoint).
 * Otherwise end_session_endpoint with id_token_hint and post_logout_redirect_uri (default: the top of the web UI URL; must be
 * registered at the IdP).
 */
const endSessionUrl = async (idToken: string | undefined): Promise<string | null> => {
    const auth = getAuthConfig()
    if (auth.type !== "oidc") { return null }
    if (auth.logout_url) { return auth.logout_url }

    let cfg: oidcClient.Configuration
    try {
        cfg = await getOidcConfig()
    } catch (e) {
        console.warn("[AuthService]", "OIDC discovery failed on logout", (e as Error).message)
        return null
    }
    if (!cfg.serverMetadata().end_session_endpoint) { return null }

    const params: Record<string, string> = { post_logout_redirect_uri: auth.post_logout_redirect_uri ?? DefaultPostLogoutRedirectUri() }
    if (idToken) { params.id_token_hint = idToken }
    return oidcClient.buildEndSessionUrl(cfg, params).href
}

/**
 * SECURITY (information leak): the user put in responses, with the effective role and IdP identifiers removed (shared by get_me and sign-in).
 * When changing: any new identifier or role field on User must be deleted here too.
 * passwordChangeable: whether the user can change their own password (password users and local-admin; whether to show the menu).
 * apiKeysVisible: whether to show the user's own API key list and revoke (everyone but local-admin and guests; the API keys section of My account).
 * apiKeyIssuable: whether the user can issue API keys (those in apiKeysVisible whose role api_key.access in app.yaml allows; the create button and curl section).
 * localAdmin: true only when signed in as the server admin account (local-admin) (the mark in the main screen's header).
 * provider is removed, so this is how local-admin is reported.
 */
export const PublicUser = (user: User): User & { passwordChangeable: boolean, apiKeysVisible: boolean, apiKeyIssuable: boolean, localAdmin?: true } => {
    const res = _.cloneDeep(user)
    // Roles are returned by GET /auth/roles
    delete res.pgRole
    delete res.pgRoles
    delete res.defaultPgRole
    delete res.activeRole
    // Write permission is returned by sql_write in GET /queries/settings
    delete res.sqlWrite
    delete res.apiKeySqlWrite
    delete res.apiKeyUid
    delete res.mcpGrantUid
    delete res.subject
    delete res.provider
    return {
        ...res, passwordChangeable: CanChangePassword(user), apiKeysVisible: CanListApiKeys(user), apiKeyIssuable: CanIssueApiKey(user),
        ...(!user.isApi && user.provider === LOCAL_ADMIN_PROVIDER ? { localAdmin: true as const } : {}),
    }
}

/** Host for the Authenticator label (host of the web UI URL; omitted when unknown) */
const totpHost = (): string | undefined => {
    const origin = AppOrigin()
    return origin ? new URL(origin).host : undefined
}

/** Creates a session and returns the redacted user and cookie (shared by password and local-admin sign-in) */
const signedIn = async (user: User): Promise<ResponseData> => {
    const sid = await createSession({ user })
    return ResponseWithCookies(PublicUser(user), [
        { name: COOKIE_NAME, value: sid, options: sessionCookieOptions(isSecure()) },
    ])
}

/**
 * SECURITY (authentication, first admin): while waiting for the first admin, whether to stash the identity and send the browser to /first-admin.
 * People not in users, and sign-ins with intent (promoting an existing user to admin), are stashed; there they claim with the admin setup
 * right in sessionStorage. Without one, the web UI says setup is not finished and discards the stash by signing out.
 * Existing users without intent sign in as usual.
 */
const stashFirstAdmin = async (who: FirstAdminIdentity, intent: boolean, via: string): Promise<boolean> => {
    if (!(await FirstAdminPending())) { return false }
    const row = await First<{ disabled: boolean }>(
        `SELECT disabled_at IS NOT NULL AS disabled FROM $T{users_live} WHERE provider = $1 AND subject = $2`, [who.iss, who.sub],
    )
    const known = !!row
    // Disabled users are not stashed (they must not become admin by claiming). The caller's provisionIdpUser returns user_disabled
    if (row?.disabled) { return false }
    if (known && !intent) { return false }
    if (!intent) {
        AuditLog("AUTH", "first_admin_pending_blocked", { uid: null, pgRole: null }, { via, iss: who.iss, sub: who.sub })
    }
    return true
}

/** Logs a sign-in attempt by a disabled user (who disabled them is in disabled of [USERS_AUDIT]) */
const auditDisabledLogin = (via: "password" | "callback" | "firebase" | "first_admin", uid: string) =>
    AuditLog("AUTH", "disabled_user_blocked", { uid: null, pgRole: null }, { via, target_uid: uid })

/**
 * Looks up the IdP identity in users and creates it with the new_user role from auth.yaml if missing (auto-provisioning; OIDC, firebase).
 * null when it cannot be found or created.
 * SECURITY (authentication): disabled users get user_disabled and are not recreated (their row remains, so it is found here).
 */
const provisionIdpUser = async (who: FirstAdminIdentity, via: "callback" | "firebase"): Promise<User | typeof USER_DISABLED | null> => {
    const { iss, sub, email, name } = who
    let user: User = {
        isApi: false,
        role: "user",
        provider: iss,
        subject: sub,
        email,
        displayName: name,
        name,
    }
    try {
        const row = await First<{ uid: string; role: string; pg_role: string | null; pg_roles: string[] | null; display_name: string; email: string; disabled_at: string | null }>(
            `SELECT uid, role, pg_role, pg_roles, display_name, email, disabled_at FROM $T{users_live} WHERE provider = $1 AND subject = $2`,
            [iss, sub],
        )
        if (row?.disabled_at) {
            auditDisabledLogin(via, row.uid)
            return USER_DISABLED
        }
        if (row) {
            user = {
                ...user,
                uid: row.uid,
                role: (row.role ?? "user") as User["role"],
                // The current role is decided the same way as on reload (RefreshUserRole)
                pgRole: EffectiveRole({ role: row.role ?? "user", pg_role: row.pg_role, pg_roles: row.pg_roles ?? [] }, null) ?? undefined,
                displayName: row.display_name ?? name,
                email: row.email ?? email,
            }
        } else {
            const created = await InsertIdpUser(who)
            if (created) { user = { ...user, uid: created.uid, role: created.role, pgRole: EffectiveRole({ role: created.role, pg_role: created.defaultRole, pg_roles: created.roles }, null) ?? undefined } }
        }
    } catch (e) {
        console.error("[AuthService]", "DB provisioning error", e)
    }
    return user.uid ? user : null
}

/** Values logged when the Firebase projectId sent by the web UI differs from auth.yaml (each value once, and only a few) */
const firebaseMismatchLogged = new Set<string>()
const FIREBASE_MISMATCH_LOG_LIMIT = 5
/** Whether unknown names in providers of auth.yaml have been logged (once per process) */
let firebaseUnknownLogged = false

const firebaseError = (reason: FirebaseSessionErrorReason): ResponseData => ({
    ...ResponseApiError({ position: "AUTH_FIREBASE", reason }),
    statusCode: ({ auth_type_not_firebase: 400, missing_token: 400, invalid_token: 401, provisioning_failed: 503, [USER_DISABLED]: 403 } satisfies Record<FirebaseSessionErrorReason, number>)[reason],
})

/** Roles that can see and revoke other users' API keys */
const API_KEY_ADMIN_ROLES: UserRole[] = ["admin", "system"]

const apiKeyError = (reason: ApiKeyErrorReason, statusCode: number): ResponseData =>
    ({ ...ResponseApiError({ position: "API_KEYS", reason }), statusCode })

const AuthService = (): ServiceType => {

    /** GET /auth/providers - the auth method for drawing the sign-in button (one per system) */
    const get_providers: ServiceDef = [
        async (_params: RequestParams, _event: RequestEvent): Promise<ResponseData> => {
            const auth = getAuthConfig()
            // none means no authentication, so there is nothing to offer
            if (auth.type === "none") return ResponseJson([])
            // password_reset: whether the sign-in screen shows "forgot password" (type: password with mail configured)
            return ResponseJson([{ id: auth.type, label: auth.type, password_reset: PasswordResetAvailable() }])
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /**
     * GET /auth/provider - auth method read by the sign-in screen and /password/set ({ provider, password_reset }).
     * For firebase also returns firebase (providers, allow_signup, project_id_match). The web UI sends its build-time projectId as
     * `?firebase_project_id=`; when it differs from project_id in auth.yaml no button is shown (the token audience could never match).
     */
    const get_provider: ServiceDef = [
        async (params: RequestParams, _event: RequestEvent): Promise<ResponseData> => {
            const auth = getAuthConfig()
            const result: AuthProviderResult = { provider: auth.type, password_reset: PasswordResetAvailable() }
            if (auth.type === "firebase") {
                const unknown = UnknownFirebaseProviders(auth)
                if (unknown.length && !firebaseUnknownLogged) {
                    firebaseUnknownLogged = true
                    console.warn("[AuthService]", "auth.yaml providers has unknown names (ignored)", JSON.stringify(unknown).slice(0, 200))
                }
                const sent = params.queryString?.firebase_project_id
                result.firebase = FirebaseLoginOptionsOf(auth, sent)
                // Fixed by rebuilding the web UI or fixing auth.yaml. The API cannot read the web UI's value, so it is logged when sent
                const shown = typeof sent === "string" ? sent.slice(0, 64) : "(none)"
                if (!result.firebase.project_id_match && !firebaseMismatchLogged.has(shown) && firebaseMismatchLogged.size < FIREBASE_MISMATCH_LOG_LIMIT) {
                    firebaseMismatchLogged.add(shown)
                    console.warn("[AuthService]", "webui Firebase projectId does not match auth.yaml project_id", JSON.stringify(shown), JSON.stringify(auth.project_id))
                }
            }
            return ResponseJson(result)
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /** GET /auth/login - redirects to the IdP (OIDC only; firebase signs in with the SDK in the web UI and calls POST /auth/firebase/session) */
    const get_login: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const auth = getAuthConfig()
            if (auth.type !== "oidc") {
                return ResponseStatusCode(400, `login redirect not supported for auth type: ${auth.type}`)
            }

            const returnTo = SafeReturnTo(params.queryString?.return_to)
            let cfg: oidcClient.Configuration
            try {
                cfg = await getOidcConfig()
            } catch (e) {
                // The IdP cannot be reached (discovery failed). Back to the sign-in screen with a reason (no session is created)
                console.error("[AuthService]", "OIDC discovery failed", e)
                return ResponseRedirect(ssoErrorBack(returnTo, IDP_UNAVAILABLE))
            }

            const state = oidcClient.randomState()
            const pkceVerifier = oidcClient.randomPKCECodeVerifier()
            const pkceChallenge = await oidcClient.calculatePKCECodeChallenge(pkceVerifier)

            // The callback is built from this API's URL (the same redirect_uri is sent even if public_url changes while at the IdP)
            const oidcApiBase = ApiBaseUrl()
            const callbackUrl = new URL(OidcRedirectUriOf(oidcApiBase))

            const scopes = auth.scopes ?? ["openid", "profile", "email"]

            const authUrl = oidcClient.buildAuthorizationUrl(cfg, {
                redirect_uri: callbackUrl.href,
                scope: scopes.join(" "),
                state,
                code_challenge: pkceChallenge,
                code_challenge_method: "S256",
                // Authentication strength settings (require_acr -> acr_values, max_age_seconds -> max_age; checked on return by CheckOidcAssurance in the callback)
                ...OidcAuthRequestParams(),
            })

            // A sign-in intended to create the first admin (the web UI adds it after receiving the admin setup right). Remembered only
            // while waiting for one. SECURITY (first admin): this alone creates nothing; claiming checks it against the admin setup right.
            const firstAdminIntent = params.queryString?.first_admin === "1" && await FirstAdminPending()
            const sid = await createSession({
                user: { isApi: false, role: "guest" },
                oidcState: state,
                pkceVerifier,
                oidcApiBase,
                returnTo,
                ...(firstAdminIntent ? { firstAdminIntent } : {}),
            })

            return ResponseRedirect(authUrl.href, [
                { name: COOKIE_NAME, value: sid, options: sessionCookieOptions(isSecure()) },
            ])
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /** GET /auth/callback - callback from the IdP */
    const get_callback: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const sid = event.cookies?.[COOKIE_NAME]
            const session = sid ? await getSession(sid) : null
            if (!sid || !session?.oidcState || !session?.pkceVerifier) {
                // No sign-in in progress: it expired, or the user went back to the IdP screen after a failed or finished sign-in.
                // The code is not exchanged and the session is left as it is
                if (getAuthConfig().type !== "oidc") { return ResponseStatusCode(400, "invalid session state") }
                if (session && session.user.role !== "guest") { return ResponseRedirect("/") }
                return ResponseRedirect(ssoErrorBack(undefined, IDP_ERROR))
            }

            let cfg: oidcClient.Configuration
            try {
                cfg = await getOidcConfig()
            } catch (e) {
                // The IdP became unreachable after login. Back to the sign-in screen as in login (the pre-sign-in guest session is deleted)
                console.error("[AuthService]", "OIDC discovery failed", e)
                await deleteSession(sid)
                return ResponseRedirect(ssoErrorBack(session.returnTo, IDP_UNAVAILABLE))
            }

            // Rebuild the full URL with query parameters,
            // using the API URL from login time (redirect_uri must match the authorization request).
            // The API URL includes a path ({public_url}/api), so strings are joined instead of new URL(path, base)
            const apiBase = (session.oidcApiBase ?? ApiBaseUrl()).replace(/\/$/, "")
            const currentUrl = new URL(apiBase + (params.url ?? ""))

            let tokens: Awaited<ReturnType<typeof oidcClient.authorizationCodeGrant>>
            try {
                tokens = await oidcClient.authorizationCodeGrant(cfg, currentUrl, {
                    pkceCodeVerifier: session.pkceVerifier,
                    expectedState: session.oidcState,
                })
            } catch (e) {
                // The IdP returned an error (the user canceled or the IdP rejected it) or the token exchange failed.
                // Instead of a bare 401, go back to the sign-in screen with a reason (the pre-sign-in guest session is deleted)
                console.warn("[AuthService]", "token exchange failed", (e as Error).message)
                await deleteSession(sid)
                return ResponseRedirect(ssoErrorBack(session.returnTo, IDP_ERROR))
            }

            const claims = tokens.claims()
            if (!claims) {
                console.warn("[AuthService]", "no claims in token")
                await deleteSession(sid)
                return ResponseRedirect(ssoErrorBack(session.returnTo, IDP_ERROR))
            }

            // SECURITY (authentication strength): sign-ins that do not meet require_mfa, require_acr or max_age_seconds in auth.yaml are
            // rejected (no session and no user registration). A bare 403 in the browser gives no hint, so go back to the web UI sign-in
            // screen with a reason (the pre-sign-in guest session is deleted).
            const assurance = CheckOidcAssurance(claims)
            if (assurance) {
                console.warn("[AuthService]", "OIDC login does not satisfy auth.yaml", assurance, OidcAssuranceLog(claims))
                await deleteSession(sid)
                return ResponseRedirect(ssoErrorBack(session.returnTo, assurance))
            }

            const who = IdentityOf(claims)

            // While waiting for the first admin, stash the identity without creating a user and go to /first-admin (stashFirstAdmin)
            if (who && await stashFirstAdmin(who, !!session.firstAdminIntent, "callback")) {
                await deleteSession(sid)
                // A new sid (session fixation). user stays guest (can do nothing but claim)
                const pendingSid = await createSession({
                    user: { isApi: false, role: "guest" },
                    pendingFirstAdmin: who,
                    idToken: tokens.id_token,
                })
                return ResponseRedirect("/first-admin", [
                    { name: COOKIE_NAME, value: pendingSid, options: sessionCookieOptions(isSecure()) },
                ])
            }

            // SECURITY (authentication): no sign-in when the user cannot be found or created (RefreshUserRole does not reload sessions of
            // users without a uid, so someone not in users could keep acting as role: user)
            const user = who ? await provisionIdpUser(who, "callback") : null
            if (!user) { return ResponseStatusCode(503, "user provisioning failed") }
            // Disabled users go back to the web UI sign-in screen with a reason, like insufficient strength (no session is created)
            if (user === USER_DISABLED) {
                await deleteSession(sid)
                return ResponseRedirect(ssoErrorBack(session.returnTo, USER_DISABLED))
            }

            // SECURITY (session fixation): the pre-sign-in session (the guest one created in login) is not reused; a new sid is created.
            // id_token is kept to tell the IdP which sign-in to end on logout (id_token_hint)
            await deleteSession(sid)
            const newSid = await createSession({ user, idToken: tokens.id_token })

            const returnTo = session.returnTo ?? "/"
            return ResponseRedirect(returnTo, [
                { name: COOKIE_NAME, value: newSid, options: sessionCookieOptions(isSecure()) },
            ])
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /**
     * POST /auth/firebase/session ({ id_token, first_admin? }) - exchanges the ID token the web UI got from the Firebase SDK for a cookie session.
     * The response row is { next: "signed_in" } (session created) or { next: "first_admin" } (identity stashed while waiting for the
     * first admin; the web UI goes to /first-admin).
     * - The token is checked like a Bearer JWT (VerifyIdToken in gateway/auth.ts: signature, issuer, audience = project_id, expiry,
     *   and a non-anonymous sign-in method)
     * - email_verified is not checked (email in users is not guaranteed to belong to the user)
     * - Session lifetime is the same as OIDC (manager/session.ts), independent of the ID token's 1 hour. The ID token is not kept in the session
     * - The previous session (if in the cookie) is deleted and a new sid is created (session fixation)
     * - first_admin works like OIDC's `?first_admin=1` (only while waiting; it creates nothing by itself; claiming checks the admin setup right)
     *
     * SECURITY (authentication): the ID token never appears in logs or responses. The CSRF check (gateway/csrf.ts) applies because this
     * is a POST without Authorization (login CSRF). When changing: keep it that way.
     */
    const post_firebase: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [action, ...rest] = params.path ?? []
            if (action !== "session" || rest.length) { return ResponseStatusCode(404) }
            if (getAuthConfig().type !== "firebase") { return firebaseError("auth_type_not_firebase") }

            const data = (_.isPlainObject(params.data) ? params.data : {}) as Partial<Record<keyof FirebaseSessionRequest, unknown>>
            if (typeof data.id_token !== "string" || !data.id_token) { return firebaseError("missing_token") }
            const claims = await VerifyIdToken(data.id_token, "AuthService")
            const who = claims ? IdentityOf(claims) : null
            if (!who) { return firebaseError("invalid_token") }

            const oldSid = event.cookies?.[COOKIE_NAME]
            if (oldSid) { await deleteSession(oldSid) }

            if (await stashFirstAdmin(who, data.first_admin === true, "firebase")) {
                // user stays guest (can do nothing but claim)
                const pendingSid = await createSession({ user: { isApi: false, role: "guest" }, pendingFirstAdmin: who })
                return ResponseWithCookies({ next: "first_admin" } satisfies FirebaseSessionResult, [
                    { name: COOKIE_NAME, value: pendingSid, options: sessionCookieOptions(isSecure()) },
                ])
            }

            const user = await provisionIdpUser(who, "firebase")
            if (!user) { return firebaseError("provisioning_failed") }
            if (user === USER_DISABLED) { return firebaseError(USER_DISABLED) }
            // SECURITY (password reset): if the password was reset or changed in Firebase, delete the AI key decryption key created before it
            // (same as a password reset; Firebase resets never reach kazamap, so the times are compared here). Nothing happens if unreadable.
            const passwordAt = typeof data.api_key === "string" && user.uid ? await FirebasePasswordUpdatedAt(data.id_token, data.api_key) : null
            // Connected AIs (MCP OAuth connections) created before the reset are revoked too (same as a password reset).
            // Checked separately from deleting the key, so it also applies to users without an AI key decryption key.
            if (passwordAt && user.uid) {
                const revoked = await RevokeMcpConnectionsOlderThan(user.uid, passwordAt, "password")
                if (revoked) { AuditLog("MCP_OAUTH", "revoked_all", { uid: user.uid, apiKeyUid: null, pgRole: null }, { target_uid: user.uid, by: "firebase_password", count: revoked }) }
            }
            if (passwordAt && user.uid && await ForgetAiUserKeyOlderThan(user.uid, passwordAt)) {
                AuditLog("AI", "user_key_forgotten", { uid: user.uid, apiKeyUid: null, pgRole: null }, { target_uid: user.uid, by: "firebase_password", deleted: true })
                // Other sessions are deleted too (so a leftover session cannot fetch the key the user creates next via GET /ai/user_key/secret).
                // The session for this sign-in is created afterwards
                await DeleteUserSessions(user.uid)
            }
            const sid = await createSession({ user })
            return ResponseWithCookies({ next: "signed_in" } satisfies FirebaseSessionResult, [
                { name: COOKIE_NAME, value: sid, options: sessionCookieOptions(isSecure()) },
            ])
        },
        { allowGuest: true, disableCheckRole: true, denyApiKey: true, enableSubPath: true },
    ]

    /**
     * POST /auth/signin - sign-in for password auth (BFF).
     * Takes email + password, checks them against the hash in the database and issues a session cookie.
     * OIDC/Firebase go through the IdP redirect (get_login/get_callback), not here.
     */
    const post_signin: ServiceDef = [
        async (params: RequestParams, _event: RequestEvent): Promise<ResponseData> => {
            const auth = getAuthConfig()
            if (auth.type !== "password") {
                return ResponseApiError({ position: "AUTH_SIGNIN", reason: "auth_type_not_password" })
            }

            const data = (params.data ?? {}) as { email?: string; password?: string }
            // Case-insensitive (PasswordSubject; the rate limit key is lowercased too)
            const email = PasswordSubject(data.email ?? "")
            const password = data.password ?? ""
            if (!email || !password) {
                return ResponseApiError({ position: "AUTH_SIGNIN", reason: "missing_credentials" })
            }
            // SECURITY (brute force): counted before checking (manager/signin_limit.ts); over the limit returns without checking
            if (!(await CountSigninAttempt("password", email))) {
                return ResponseApiError({ position: "AUTH_SIGNIN", reason: "too_many_attempts" })
            }

            // Password auth is stored as provider='password' / subject=email
            const row = await First<{
                uid: string
                role: string
                pg_role: string | null
                pg_roles: string[] | null
                display_name: string | null
                email: string | null
                password_hash: string | null
                subject: string
                password_change_required: boolean
                disabled: boolean
            }>(
                `SELECT uid, role, pg_role, pg_roles, display_name, email, password_hash, subject, ${PASSWORD_CHANGE_REQUIRED_SQL} AS password_change_required,
                        disabled_at IS NOT NULL AS disabled
                 FROM $T{users_live} WHERE ${PASSWORD_SUBJECT_MATCH}`,
                [email],
            )

            // SECURITY (user enumeration): a missing user and a wrong password return the same error.
            // verifyPassword runs even when the user is missing, to remove the timing difference.
            const ok = await verifyPasswordOrDummy(password, row?.password_hash)
            if (!row || !ok) {
                return ResponseApiError({ position: "AUTH_SIGNIN", reason: "invalid_credentials" })
            }
            await ResetSigninAttempts("password", email)
            // Disabled user. The reason is returned only when the password matched (otherwise the same invalid_credentials, so being disabled is not leaked)
            if (row.disabled) {
                auditDisabledLogin("password", row.uid)
                return { ...ResponseApiError({ position: "AUTH_SIGNIN", reason: USER_DISABLED }), statusCode: 403 }
            }

            const user: User = {
                isApi: false,
                role: (row.role ?? "user") as User["role"],
                provider: "password",
                subject: row.subject,
                uid: row.uid,
                pgRole: EffectiveRole({ role: row.role ?? "user", pg_role: row.pg_role, pg_roles: row.pg_roles ?? [] }, null) ?? undefined,
                email: row.email ?? email,
                displayName: row.display_name ?? email,
                name: row.display_name ?? email,
                // When set, nothing else can be used until it is changed (router; the web UI shows the change screen)
                passwordChangeRequired: row.password_change_required === true || undefined,
            }

            // Returns the user without sensitive fields, like get_me, and issues the session cookie
            return signedIn(user)
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /**
     * POST /auth/admin_signin - sign-in of the server admin (local-admin). A break-glass entry that works whatever type auth.yaml has.
     * Checks username + password against the hash in local_admins. Failures are returned like post_signin (existence is not
     * distinguished and timing is equalized).
     *
     * Rate limiting is the same as post_signin (manager/signin_limit.ts, per account).
     *
     * Users with two-factor authentication (TOTP; manager/local_admin_mfa.ts) also need code in the body (6 digits or a recovery code).
     * No intermediate state on the server: if the password matches and code is missing it returns totp_required (no session), and the
     * screen shows the code field and sends again with the same username and password.
     * SECURITY (authentication): the attempt count is reset only after the second factor passes (resetting when only the password
     * matched would allow unlimited code guesses). totp_required reveals that the password matched (true of every two-step sign-in;
     * the rate limit covers it). When changing: keep ResetSigninAttempts after the second factor check.
     */
    const post_admin_signin: ServiceDef = [
        async (params: RequestParams, _event: RequestEvent): Promise<ResponseData> => {
            const data = (params.data ?? {}) as { username?: unknown; password?: unknown; code?: unknown }
            const username = typeof data.username === "string" ? data.username.trim() : ""
            const password = typeof data.password === "string" ? data.password : ""
            if (!username || !password) {
                return ResponseApiError({ position: "AUTH_ADMIN_SIGNIN", reason: "missing_credentials" })
            }
            if (!(await CountSigninAttempt("local-admin", username))) {
                return ResponseApiError({ position: "AUTH_ADMIN_SIGNIN", reason: "too_many_attempts" })
            }

            const row = await First<{
                uid: string
                role: string
                pg_role: string | null
                pg_roles: string[] | null
                display_name: string | null
                email: string | null
                password_hash: string
                totp_secret: string | null
                recovery_codes: string[] | null
            }>(
                `SELECT u.uid, u.role, u.pg_role, u.pg_roles, u.display_name, u.email, a.password_hash, a.totp_secret, a.recovery_codes
                 FROM $T{users_live} AS u
                 INNER JOIN $T{local_admins_live} AS a USING (uid)
                 WHERE u.provider = $1 AND u.subject = $2`,
                [LOCAL_ADMIN_PROVIDER, username],
            )

            const ok = await verifyPasswordOrDummy(password, row?.password_hash)
            if (!row || !ok) {
                return ResponseApiError({ position: "AUTH_ADMIN_SIGNIN", reason: "invalid_credentials" })
            }
            if (row.totp_secret) {
                const code = typeof data.code === "string" ? data.code.trim() : ""
                if (!code) { return ResponseApiError({ position: "AUTH_ADMIN_SIGNIN", reason: "totp_required" }) }
                if (!(await VerifySecondFactor({ ...row, subject: username }, code))) {
                    return ResponseApiError({ position: "AUTH_ADMIN_SIGNIN", reason: "invalid_totp" })
                }
            }
            await ResetSigninAttempts("local-admin", username)

            return signedIn({
                isApi: false,
                role: (row.role ?? "user") as User["role"],
                provider: LOCAL_ADMIN_PROVIDER,
                subject: username,
                uid: row.uid,
                pgRole: EffectiveRole({ role: row.role ?? "user", pg_role: row.pg_role, pg_roles: row.pg_roles ?? [] }, null) ?? undefined,
                email: row.email ?? undefined,
                displayName: row.display_name ?? username,
                name: row.display_name ?? username,
            })
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /**
     * POST /auth/password/forgot ({ email }) - "forgot password". The same response whether or not the address is registered
     *   (SECURITY (user enumeration): mail is sent after the response; manager/password_reset.ts)
     * POST /auth/password/set ({ token, password }) - sets the password with the link token, then discards all of that user's sessions
     * POST /auth/password/token ({ token }) - the link's state (valid, expired, used, invalid) and purpose; for valid also the password
     *   policy (for the screen). SECURITY (token leak): not a GET, so the token never goes in the URL query (it would stay in access logs)
     * POST /auth/password/change ({ current_password, password }) - the signed-in user changes their password (manager/password_change.ts).
     *   All of the user's sessions are discarded and the calling screen gets a new session (no re-sign-in, and the old sid is not reused)
     */
    const post_password: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [action, ...rest] = params.path ?? []
            const data = (params.data ?? {}) as { email?: unknown, token?: unknown, password?: unknown, current_password?: unknown }
            if (action === "forgot" && !rest.length) {
                const { result, deferred } = await AcceptPasswordForgot(data.email)
                if (result !== true) { return ResponseApiError({ position: "AUTH_PASSWORD_FORGOT", reason: result }) }
                deferred?.().catch(e => console.warn("[AuthService]", "password forgot failed", (e as Error)?.message))
                return ResponseJson({ result: true })
            }
            if (action === "set" && !rest.length) {
                const result = await SetPasswordWithToken(data.token, data.password)
                if (result !== true) { return ResponseApiError({ position: "AUTH_PASSWORD_SET", reason: result }) }
                return ResponseJson({ result: true })
            }
            if (action === "token" && !rest.length) {
                return ResponseJson(await ViewPasswordToken(data.token))
            }
            if (action === "change" && !rest.length) {
                // This endpoint has disableCheckRole, so a leftover session of a disabled user can still change the password and get a new
                // session, but the reload on the next request (RefreshUserRole) gives 403 user_disabled and removes it (accepted as is)
                const user = event.userInfo?.user
                if (!user?.uid || user.role === "guest") { return ResponseStatusCode(401) }
                const result = await ChangeOwnPassword(user, data.current_password, data.password)
                if (result !== true) { return ResponseApiError({ position: "AUTH_PASSWORD_CHANGE", reason: result }) }
                // No session for no-auth mode (noAuth): a session flagged that way would keep the browser as local-admin after the type
                // changes, with no logout menu either
                if (user.noAuth) { return ResponseJson(PublicUser(user)) }
                return signedIn({ ...user, passwordChangeRequired: undefined })
            }
            return ResponseStatusCode(404)
        },
        { allowGuest: true, disableCheckRole: true, enableSubPath: true },
    ]

    /**
     * Enroll and remove two-factor authentication (TOTP) for local-admin (manager/local_admin_mfa.ts). Only the signed-in local-admin themselves.
     * POST /auth/totp/setup ({ current_password }) - creates and stages a secret. The secret and the Authenticator URL are visible only in this response
     * POST /auth/totp/enable ({ code }) - enables it when the code passes with the staged secret. Recovery codes are visible only in this response.
     *   All of the user's sessions are discarded and the calling screen gets a new session (same as a password change)
     * POST /auth/totp/disable ({ current_password, code }) - removes it
     * POST /auth/totp/recovery_codes ({ current_password, code }) - regenerates recovery codes
     */
    const post_totp: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [action, ...rest] = params.path ?? []
            if (rest.length) { return ResponseStatusCode(404) }
            const user = event.userInfo?.user
            const data = (params.data ?? {}) as { current_password?: unknown, code?: unknown }
            const failed = (reason: string) => ResponseApiError({ position: "AUTH_TOTP", reason })
            if (action === "setup") {
                const result = await SetupTotp(user, data.current_password, totpHost())
                return _.isString(result) ? failed(result) : ResponseJson(result)
            }
            if (action === "enable") {
                const result = await EnableTotp(user, data.code)
                if (_.isString(result)) { return failed(result) }
                // No session for no-auth mode (noAuth), same as a password change
                if (user?.noAuth) { return ResponseJson(result) }
                const sid = await createSession({ user: user! })
                return ResponseWithCookies(result, [{ name: COOKIE_NAME, value: sid, options: sessionCookieOptions(isSecure()) }])
            }
            if (action === "disable") {
                const result = await DisableTotp(user, data.current_password, data.code)
                return result === true ? ResponseJson({ result: true }) : failed(result)
            }
            if (action === "recovery_codes") {
                const result = await RegenerateRecoveryCodes(user, data.current_password, data.code)
                return _.isString(result) ? failed(result) : ResponseJson(result)
            }
            return ResponseStatusCode(404)
        },
        { denyApiKey: true, enableSubPath: true },
    ]

    /** GET /auth/password/policy - the user's password policy (null if they cannot change it; the change screen checks the same rules before sending) */
    const get_password: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [action, ...rest] = params.path ?? []
            if (action !== "policy" || rest.length) { return ResponseStatusCode(404) }
            return ResponseJson({ policy: PasswordPolicyForUser(event.userInfo?.user) })
        },
        { enableSubPath: true },
    ]

    /** GET /auth/me - current session info */
    const get_me: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const user = event.userInfo?.user
            if (!user) { return ResponseStatusCode(404) }
            // canExport: whether seed and export are allowed (shown in the layer menu). Grants read users_live, so only me carries it
            // canDataExport: whether data export (xlsx, CSV, geo formats) is allowed (whether table, query and layer show "export")
            // mfaEnabled and recoveryCodesLeft: only for local-admin (which two-factor menu items to show; manager/local_admin_mfa.ts)
            // cspEnforce: only in strict mode (the web UI enforces CSP with <meta>; webui/src/manager/csp.ts). Returned to guests too
            // (it must apply before the sign-in screen). Before setup it behaves like simple mode
            // errorReportSend: only when error_report.send in app.yaml is users (whether the failed import card's button says "send to
            // developers" or "report"). The API checks on every press (canSend in manager/error_report.ts); the flag only changes the text
            return ResponseJson({
                ...PublicUser(user), canExport: await CanExport(user), canDataExport: await CanDataExport(user), ...(await MfaStatusOf(user)),
                ...(ValidConfig() && GetSqlMode() === "strict" ? { cspEnforce: true } : {}),
                ...(ErrorReportSendModeOf() === "users" ? { errorReportSend: true } : {}),
            })
        },
        // The role is reloaded, so the UI gets the latest role after users changes
        { allowGuest: true },
    ]

    /**
     * The current role (like Snowflake's USE ROLE).
     * - GET /auth/roles: allowed roles, the default role, the current role, and whether strict mode is on
     * - PUT /auth/role: picks the current role with { role } (stored in the session, applies to every tab). null goes back to the default
     * SECURITY (authorization, role switching): only roles in pg_roles of users_live can be chosen (users_live is read again and
     * checked after the router's reload). PUT is not available with API keys (a key's role is fixed to use_role; denyApiKey).
     * A Bearer JWT without a session gets 400, since the choice would not persist to the next request.
     * GET works with API keys too (MCP's get_current_role). It returns only the key's role (none of the owner's other roles) and api_key: true.
     * When changing: never accept a role outside pg_roles from users_live.
     */
    const rolesOf = (user: User): AuthRoles => ({ ...rolesBody(user), ...(RoleMissingFor(user) ? { required: true as const } : {}) })
    /** In strict mode, allowed roles without a login connection (not_configured_roles of AuthRoles; omitted when none) */
    const notConfiguredOf = (user: User): Pick<AuthRoles, "not_configured" | "not_configured_roles"> => {
        if (GetSqlMode() !== "strict") { return {} }
        const missing = (user.pgRoles ?? []).filter(r => !HasRoleConnection(r))
        return {
            ...(user.pgRole && !HasRoleConnection(user.pgRole) ? { not_configured: true as const } : {}),
            ...(missing.length ? { not_configured_roles: missing } : {}),
        }
    }
    const rolesBody = (user: User): AuthRoles => user.isApi
        ? {
            strict: GetSqlMode() === "strict", roles: user.pgRole ? [user.pgRole] : [], default: user.pgRole ?? null, active: user.pgRole ?? null, api_key: true,
            // A key not allowed to write in strict mode (ApiKeyWriteDenied in the router). MCP removes two_step tools from its list
            ...(GetSqlMode() === "strict" && user.apiKeySqlWrite !== true ? { read_only: true as const } : {}),
            // Fixed only when the key has use_role (activeRole is the key's use_role). Keys without it run with the owner's default role (an admin may change it)
            ...(user.activeRole ? { fixed: true as const } : {}),
        }
        : {
            strict: GetSqlMode() === "strict",
            roles: user.pgRoles ?? [],
            default: user.defaultPgRole ?? null,
            active: user.pgRole ?? null,
            ...notConfiguredOf(user),
        }

    const get_roles: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent): Promise<ResponseData> => ResponseJson(rolesOf(event.userInfo!.user!)),
        {},
    ]

    /**
     * GET /auth/locale - the user's language ({ locale: "ja_JP" | null }; users.default_locale). When no language was ever chosen in the
     * browser (a new browser or device), the web UI uses it as the screen language after sign-in. Not with API keys
     */
    const get_locale: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
            const uid = event.userInfo?.user?.uid
            if (!uid) { return ResponseStatusCode(401) }
            return ResponseJson({ locale: await UserLocaleOf(uid) })
        },
        { denyApiKey: true },
    ]

    /**
     * PUT /auth/locale - changes the user's language (users.default_locale; { locale: "ja_JP" | null }).
     * The web UI's language selector (after sign-in) sends the chosen language. Used for the "copy" suffix of duplicates without a name,
     * password reset mails and invitation mails. The user only (not with API keys). Response { locale }
     */
    const put_locale: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
            const uid = event.userInfo?.user?.uid
            if (!uid) { return ResponseStatusCode(401) }
            const locale = (params.data as { locale?: unknown } | undefined)?.locale
            if (locale !== null && (typeof locale !== "string" || !USER_LOCALE_RE.test(locale))) {
                return ResponseApiError({ position: "AUTH_LOCALE", reason: "invalid_locale" })
            }
            const done = await SetUserLocale(uid, locale)
            return done === "not_found" ? ResponseStatusCode(401) : ResponseJson({ locale })
        },
        { denyApiKey: true },
    ]

    const put_role: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
            const user = event.userInfo!.user!
            const role = (params.data as { role?: unknown } | undefined)?.role
            if (!_.isNull(role) && !_.isString(role)) { return ResponseApiError({ position: "AUTH_ROLE", reason: "invalid_role" }) }
            const sid = event.cookies?.[COOKIE_NAME]
            if (!sid) { return ResponseApiError({ position: "AUTH_ROLE", reason: "no_session" }) }
            ForgetUserRole(user.uid!)
            const row = await LoadUserRole(user.uid!)
            if (!row) { return ResponseStatusCode(401) }
            if (role !== null && !row.pg_roles.includes(role)) { return ResponseApiError({ position: "AUTH_ROLE", reason: "role_not_allowed" }) }
            user.activeRole = role ?? undefined
            user.pgRoles = row.pg_roles
            user.defaultPgRole = row.pg_role ?? undefined
            user.pgRole = EffectiveRole(row, user.activeRole) ?? undefined
            user.pgRoleMissing = (!!user.pgRole && row.missing_roles.includes(user.pgRole)) || undefined
            await updateSession(sid, { user })
            return ResponseJson(rolesOf(user))
        },
        { denyApiKey: true },
    ]

    /**
     * POST /auth/logout - discards the session.
     * With OIDC, if the IdP publishes end_session_endpoint, its URL is returned as logout_url (to end the IdP sign-in as well).
     * It is called via XHR, so no 302; the web UI navigates. Without one, logout_url is null (only the kazamap session is discarded)
     */
    const post_logout: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const sid = event.cookies?.[COOKIE_NAME]
            const session = sid ? await getSession(sid) : null
            if (sid) await deleteSession(sid)

            // local-admin did not sign in through the IdP, so it is not sent there (it is also the break-glass when the IdP is down)
            const logoutUrl = session?.user?.provider === LOCAL_ADMIN_PROVIDER ? null : await endSessionUrl(session?.idToken)
            return ResponseWithCookies({ result: true, logout_url: logoutUrl }, [
                // Deletes the cookie (maxAge=0 expires it immediately)
                { name: COOKIE_NAME, value: "", options: { ...sessionCookieOptions(isSecure()), maxAge: 0 } },
            ])
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /**
     * API keys.
     * SECURITY (API keys): not usable with a key itself (denyApiKey), so a leaked key cannot create more keys or extend expiry.
     * - GET /auth/api_keys: the caller's keys (admins can list another user's with ?user=<uid>)
     * - POST /auth/api_key: issues one with { label?, expires_at? }. The raw key (key) appears only once in the response. Only for
     *   oneself. 403 for local-admin (the break-glass account must not hold long-lived keys)
     * - DELETE /auth/api_key/:uid: revoke (the owner or an admin)
     */
    const get_api_keys: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
            const me = event.userInfo!.user!
            const target = params.queryString?.user
            if (target === undefined || target === me.uid) { return ResponseJson(await ListApiKeys(me.uid!)) }
            if (typeof target !== "string" || !target) { return ResponseStatusCode(400) }
            if (!API_KEY_ADMIN_ROLES.includes(me.role)) { return apiKeyError("forbidden", 403) }
            return ResponseJson(await ListApiKeys(target))
        },
        { denyApiKey: true },
    ]

    const post_api_key: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
            const user = event.userInfo!.user!
            if (!CanListApiKeys(user)) { return apiKeyError("local_admin_not_allowed", 403) }
            // Roles not allowed by api_key.access in app.yaml
            if (!CanIssueApiKey(user)) { return apiKeyError("api_key_not_allowed", 403) }
            // Keys allowed to write (sql_write): in simple mode only users who can write in the query tab. In strict mode it is a flag that
            // opens write endpoints such as row editing, and the key role's GRANTs decide what can be written, so anyone who can create keys may set it
            const canWriteSql = GetSqlMode() === "strict" || CanWriteSql(event)
            const result = await CreateApiKey(user.uid!, user.uid!, params.data, user, { canWriteSql })
            if (typeof result === "string") { return apiKeyError(result, result === "too_many_keys" ? 409 : 400) }
            return ResponseJson(result)
        },
        { denyApiKey: true },
    ]

    const delete_api_key: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [keyUid, ...rest] = params.path ?? []
            if (!keyUid || rest.length) { return ResponseStatusCode(404) }
            const me = event.userInfo!.user!
            const current = await GetApiKey(keyUid)
            // Other users' keys are not even shown to exist (404 except for admins)
            if (!current || (current.user_uid !== me.uid && !API_KEY_ADMIN_ROLES.includes(me.role))) { return apiKeyError("not_found", 404) }
            await RevokeApiKey(current, me.uid!)
            return ResponseJson({ uid: current.uid })
        },
        { denyApiKey: true, enableSubPath: true },
    ]

    /**
     * Connected AIs (MCP OAuth connections). Only the user's own.
     * SECURITY (OAuth tokens): not usable with a key or token itself (denyApiKey), so a leaked token cannot list or disconnect other connections.
     * - GET /auth/mcp_connections: list (newest first)
     * - DELETE /auth/mcp_connection/:uid: disconnects one (revokes every token in that chain)
     * - DELETE /auth/mcp_connections: disconnects all
     */
    const get_mcp_connections: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
            return ResponseJson(await ListMcpConnections(event.userInfo!.user!.uid!))
        },
        { denyApiKey: true },
    ]

    const delete_mcp_connection: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [grantUid, ...rest] = params.path ?? []
            if (!grantUid || rest.length) { return ResponseStatusCode(404) }
            const me = event.userInfo!.user!
            if (!await RevokeMcpConnection(grantUid, me.uid!)) {
                return { ...ResponseApiError({ position: "MCP_OAUTH", reason: "not_found" }), statusCode: 404 }
            }
            AuditLog("MCP_OAUTH", "disconnected", AuditActorOf(event), { grant_uid: grantUid })
            return ResponseJson({ uid: grantUid })
        },
        { denyApiKey: true, enableSubPath: true },
    ]

    const delete_mcp_connections: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
            const count = await RevokeAllMcpConnections(event.userInfo!.user!.uid!, "disconnect")
            AuditLog("MCP_OAUTH", "disconnected_all", AuditActorOf(event), { count })
            return ResponseJson({ count })
        },
        { denyApiKey: true },
    ]

    /**
     * GET /auth/first_admin - whether the first admin is awaited. Open to guests. { pending }.
     * The sign-in screen uses it to decide whether to request the admin setup right with the setup token in localStorage, or to say
     * setup is not finished.
     */
    const get_first_admin: ServiceDef = [
        async (params: RequestParams): Promise<ResponseData> => {
            if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
            return ResponseJson({ pending: await FirstAdminPending() } satisfies FirstAdminStatus)
        },
        { allowGuest: true, disableCheckRole: true },
    ]

    /**
     * POST /auth/first_admin/ticket and POST /auth/first_admin/claim - the first admin. Open to guests (not with API keys).
     * - ticket ({ setup }): returns an admin setup ticket when the setup right matches ({ ticket }; the previous one stops working).
     *   Attempts for ticket and claim are counted together with signin_limit
     * - claim ({ ticket }): makes the IdP identity admin and recreates the session (the response is the redacted user, like get_me).
     *   The identity is what the OIDC callback or firebase's POST /auth/firebase/session stashed in the session. External clients use
     *   a Bearer JWT (bearerIdentity in gateway/auth.ts)
     *
     * SECURITY (authentication, first admin): a mismatch returns 403 and changes nothing. The stash session is deleted once claim passes
     * (on mismatch it stays; the web UI removes it by signing out).
     */
    const post_first_admin: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            const [action, ...rest] = params.path ?? []
            if (rest.length || !["ticket", "claim"].includes(action)) { return ResponseStatusCode(404) }
            const data = (_.isPlainObject(params.data) ? params.data : {}) as { setup?: unknown, ticket?: unknown }
            const failed = (reason: FirstAdminErrorReason) =>
                ({ ...ResponseApiError({ position: "AUTH_FIRST_ADMIN", reason }), statusCode: reason === "too_many_attempts" ? 429 : 403 })

            if (action === "ticket") {
                const issued = await IssueFirstAdminTicket(data.setup)
                return typeof issued === "string" ? failed(issued) : ResponseJson(issued)
            }

            const sid = event.cookies?.[COOKIE_NAME]
            const session = sid ? await getSession(sid) : null
            const bearer = (event as RequestEvent & BearerIdentity).bearerIdentity
            const who: FirstAdminIdentity | undefined = session?.pendingFirstAdmin ?? bearer
            if (!who) { return failed("no_identity") }
            // Disabled users are never made admin (for users disabled after being stashed; stashing and Bearer reject them earlier)
            const disabledUid = await One(
                `SELECT uid FROM $T{users_live} WHERE provider = $1 AND subject = $2 AND disabled_at IS NOT NULL`, [who.iss, who.sub],
            ) as string | null
            if (disabledUid) {
                auditDisabledLogin("first_admin", disabledUid)
                return { ...ResponseApiError({ position: "AUTH_FIRST_ADMIN", reason: USER_DISABLED }), statusCode: 403 }
            }
            const result = await ClaimFirstAdmin(data.ticket, who)
            if (typeof result === "string") { return failed(result) }

            const row = await LoadUserRole(result.uid)
            if (!row) { return ResponseStatusCode(503, "user provisioning failed") }
            const user: User = {
                isApi: false, uid: result.uid, provider: who.iss, subject: who.sub, email: who.email, displayName: who.name, name: who.name,
                role: row.role, pgRole: EffectiveRole(row, null) ?? undefined,
            }
            // Bearer requests (clients sending an IdP JWT) create no session (the token is looked up on every request).
            // Firebase in the web UI goes through POST /auth/firebase/session and has a pendingFirstAdmin session.
            if (!session?.pendingFirstAdmin) { return ResponseJson(PublicUser(user)) }
            // The stash session is not reused; a new sid is created (session fixation)
            await deleteSession(sid!)
            const newSid = await createSession({ user, idToken: session.idToken })
            return ResponseWithCookies(PublicUser(user), [
                { name: COOKIE_NAME, value: newSid, options: sessionCookieOptions(isSecure()) },
            ])
        },
        { allowGuest: true, disableCheckRole: true, denyApiKey: true, enableSubPath: true },
    ]

    return {
        get_first_admin,
        post_first_admin,
        get_api_keys,
        post_api_key,
        delete_api_key,
        get_mcp_connections,
        delete_mcp_connection,
        delete_mcp_connections,
        get_providers,
        get_provider,
        get_login,
        get_callback,
        post_firebase,
        post_signin,
        post_admin_signin,
        post_password,
        post_totp,
        get_password,
        get_me,
        get_roles,
        put_role,
        get_locale,
        put_locale,
        post_logout,
    }
}

export default AuthService
