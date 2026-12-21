import { AppDataContext } from "@_src/data"
import LoginView from "@_views/login"
import PasswordSetView, { PASSWORD_SET_PATH } from "@_views/login/password_set"
import { PasswordChangeRequiredView } from "@_views/login/password_change"
import PgRoleMissingView from "@_views/login/pg_role_missing"
import OauthConsentView, { OAUTH_CONSENT_PATH } from "@_views/login/oauth_consent"
import FirstAdminView, { FirstAdminSetupView } from "@_views/login/first_admin"
import { FIRST_ADMIN_PATH, FIRST_ADMIN_SETUP_PATH } from "@_manager/first_admin"
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { RouterProvider } from "@tanstack/react-router"
import { SetErrorReportEnabled } from "@_manager/error_report"
import { router } from "./main/routes"
import UseApiManager from "@_manager/api"
import { ApplyStrictCsp } from "@_manager/csp"
import { useEveListen } from "react-eve-hook"
import { EVENT_API_ERROR_PREFIX } from "@_src/conts"
import SetupWizardView from "./setup_wizard"
import { PublicLinkView, PublicTokenOf } from "./public_view"
import { SetTileTokensEnabled } from "./main/tile_token"
import DbVersionView, { type DbVersionGatewayError } from "./db_version"
import DbSwitchingView, { IsOwnDbSwitch } from "./db_switching"
import StartupView from "./startup"
import { USER_DISABLED, type UserRole } from "kazamap-shared/types/auth"
import { isAxiosError } from "axios"

// Top-level gate of the app: decides what to show before the router (startup, setup wizard, DB version / switching screens, public links,
// password set, first admin claim, sign-in, password change, consent) and polls the session. The router is mounted only after passing every gateway.

interface SessionUser {
    uid?: string
    name?: string
    displayName?: string
    role?: UserRole
    passwordChangeRequired?: boolean
    passwordChangeable?: boolean
    apiKeysVisible?: boolean
    apiKeyIssuable?: boolean
    pgRoleMissing?: boolean
    canExport?: boolean
    canDataExport?: boolean
    noAuth?: boolean
    localAdmin?: boolean
    mfaEnabled?: boolean
    recoveryCodesLeft?: number
    /** Strict mode (the screen enforces the CSP with a meta; manager/csp.ts). Also included for guests. */
    cspEnforce?: boolean
    /** Users can send error reports to the developers (error_report.send is users in app.yaml) */
    errorReportSend?: boolean
}

type Interrupt = "REQUIRE_SETUP"

/**
 * The api was not reached (no response, or a 5xx from a front proxy or ALB). Whether a session exists is unknown, so wait and retry instead of showing the sign-in screen.
 * A 5xx with a position comes from an api gateway (SETUP_GATEWAY, DB_VERSION_GATEWAY and so on) and shows its own screen through an event, so it is not handled here.
 */
const isApiUnreachable = (e: unknown) => {
    if (!isAxiosError<{ position?: string }>(e)) { return false }
    if (!e.response) { return true }
    return e.response.status >= 500 && !e.response.data?.position
}

/** Wait before retrying (starts at 1 second and doubles up to 10 seconds) */
const retryDelay = (attempt: number) => Math.min(1000 * 2 ** attempt, 10000)

const APP_STATUS = {
    RequireLogin: "RequireLogin",
    RequireSetup: "RequireSetup",
    LoadingEnv: "LoadingEnv",
    LoadingData: "LoadingData",
} as const
type AppStatus = typeof APP_STATUS[keyof typeof APP_STATUS]

/** Root view. Shows the gateway screens in order and mounts the router once everything has passed. */
const AppView = () => {

    const { state, setUser, updateUser, setEnv } = useContext(AppDataContext)
    const [interrupted, setInterrupted] = useState<Interrupt | undefined>()
    const [dbVersionError, setDbVersionError] = useState<DbVersionGatewayError>()
    const [dbSwitching, setDbSwitching] = useState(false)
    const { GetFirst } = UseApiManager()
    const [sessionChecked, setSessionChecked] = useState(false)
    // The first auth/me did not reach the api and is being retried (e.g. while the api restarts)
    const [apiUnreachable, setApiUnreachable] = useState(false)
    // The user was disabled by an admin while signed in. Show the reason on the sign-in screen; cleared when someone signs in next.
    const [accountDisabled, setAccountDisabled] = useState(false)
    const checkingRef = useRef(false)

    const checkSession = useCallback(async () => {
        try {
            let me: SessionUser | undefined
            for (let attempt = 0; ; attempt++) {
                try {
                    me = await GetFirst<SessionUser>("auth/me")
                    break
                } catch (e) {
                    // While the api is unreachable, do not show the sign-in screen (the session may still be alive). Failures after reaching it go to the catch below.
                    if (!isApiUnreachable(e)) { throw e }
                    setApiUnreachable(true)
                    await new Promise(resolve => setTimeout(resolve, retryDelay(attempt)))
                }
            }
            if (me?.cspEnforce) { ApplyStrictCsp() }
            if (me?.uid) {
                setUser({
                    uid: me.uid,
                    name: me.name || me.displayName || "",
                    displayName: me.displayName || me.name || "",
                    role: me.role || "guest",
                    passwordChangeRequired: me.passwordChangeRequired === true,
                    passwordChangeable: me.passwordChangeable === true,
                    apiKeysVisible: me.apiKeysVisible === true,
                    apiKeyIssuable: me.apiKeyIssuable === true,
                    pgRoleMissing: me.pgRoleMissing === true,
                    canExport: me.canExport === true,
                    canDataExport: me.canDataExport === true,
                    errorReportSend: me.errorReportSend === true,
                    noAuth: me.noAuth === true,
                    localAdmin: me.localAdmin === true,
                    // Only included for local-admin (decides which two-factor menu items to show)
                    mfaEnabled: me.mfaEnabled,
                    recoveryCodesLeft: me.recoveryCodesLeft,
                })
            }
        } catch {
            // No session or an error -> the sign-in screen
        } finally {
            // Do not wait with _.waited (requestAnimationFrame): in a hidden document (background tab, hidden pane) no frame arrives, and the screen would stay on
            // "checking authentication" until shown. This runs in the same tick as the setUser above, so React renders once (the sign-in screen is never shown in between).
            setApiUnreachable(false)
            setSessionChecked(true)
        }
    }, [GetFirst, setUser])

    useEffect(() => {
        if (checkingRef.current) { return }
        checkingRef.current = true
        checkSession()
    }, [checkSession])

    useEffect(() => {
        if (!sessionChecked) { return }

        const tm = setInterval(() => {
            GetFirst<SessionUser>("auth/me")
                .then(res => {
                    // When the server switched to strict mode in the meantime
                    if (res?.cspEnforce) { ApplyStrictCsp() }
                    // No uid means no session (guest). If the user was signed in, the session expired, so go back to the sign-in screen.
                    if (!res?.uid) {
                        setUser(null)
                        return
                    }
                    updateUser({
                        name: res?.name,
                        displayName: res?.displayName,
                        role: res?.role,
                        // Also convey that a flag went down (merge ignores undefined)
                        passwordChangeRequired: res?.passwordChangeRequired === true,
                        passwordChangeable: res?.passwordChangeable === true,
                        apiKeysVisible: res?.apiKeysVisible === true,
                        apiKeyIssuable: res?.apiKeyIssuable === true,
                        pgRoleMissing: res?.pgRoleMissing === true,
                        canExport: res?.canExport === true,
                        canDataExport: res?.canDataExport === true,
                        errorReportSend: res?.errorReportSend === true,
                        noAuth: res?.noAuth === true,
                        localAdmin: res?.localAdmin === true,
                        mfaEnabled: res?.mfaEnabled,
                        recoveryCodesLeft: res?.recoveryCodesLeft,
                    })
                })
                // A 403 for a disabled user (AUTH_GATEWAY) and similar arrive as events. A communication failure is simply retried on the next round.
                .catch(() => {})
        }, 30000)

        return () => {
            if (!tm) { return }
            clearInterval(tm)
        }

    }, [sessionChecked, GetFirst, setUser, updateUser])

    const status = useMemo<AppStatus | null>(() => {
        if (interrupted === "REQUIRE_SETUP") { return APP_STATUS.RequireSetup }
        if (!state.user) { return APP_STATUS.RequireLogin }
        if (!state.env) { return APP_STATUS.LoadingEnv }
        return null
    }, [
        state.user,
        state.env,
        interrupted,
    ])

    const loadEnv = useCallback(() => {
        if (state.env) { return }
        GetFirst("system/env").then(setEnv)
    }, [GetFirst, state.env, setEnv])

    useEffect(() => {
        // Until the password is changed the api returns 403 for everything except /auth, so do not load (once changed, user is replaced and it loads)
        if (!state.user || state.user.passwordChangeRequired) { return }
        // The api also returns 403 for users without a pg_role (an admin cannot read system/env, but the screen is not blocked; only user management works)
        loadEnv()
    }, [
        state.user,
        loadEnv
    ])

    useEveListen(`${EVENT_API_ERROR_PREFIX}_SETUP_GATEWAY`, (data:{message?:string, reason:string}) => {
        switch (data.reason) {
            case "uninitialized":
                setInterrupted("REQUIRE_SETUP")
                break
            default:
                break
        }
    })

    // Nothing else can be used until the password is changed (403 from the api router). Also switches here when the flag is set while signed in (reset by the CLI).
    useEveListen(`${EVENT_API_ERROR_PREFIX}_PASSWORD_CHANGE_GATEWAY`, () => {
        updateUser({ passwordChangeRequired: true })
    })

    // The pg_role does not exist in PG (dropped; 403 from the api router). The screen is not blocked so an admin can open user management.
    useEveListen(`${EVENT_API_ERROR_PREFIX}_PG_ROLE_GATEWAY`, () => {
        updateUser({ pgRoleMissing: true })
    })

    // A leftover session of a disabled user (403 AUTH_GATEWAY with user_disabled from the api router). The api has deleted that session, so
    // go back to the sign-in screen and show the reason. The session is normally deleted when the user is disabled, so usually the 30 second poll sees a guest and returns without a reason (it is shown on a sign-in attempt).
    useEveListen(`${EVENT_API_ERROR_PREFIX}_AUTH_GATEWAY`, (data: { reason?: string }) => {
        if (data.reason !== USER_DISABLED) { return }
        setAccountDisabled(true)
        setUser(null)
    })
    // Cleared during render (not as a setState inside an effect; react-hooks/set-state-in-effect)
    if (accountDisabled && state.user) { setAccountDisabled(false) }

    // While the DB connection is being changed (503 from the api DbSwitchGateway). Not shown when this tab is doing the switch (the dialog shows progress).
    useEveListen(`${EVENT_API_ERROR_PREFIX}_DB_SWITCH_GATEWAY`, () => {
        if (!IsOwnDbSwitch()) { setDbSwitching(true) }
    })

    // The DB version does not match (503 from the api DbVersionGateway). Shown before sign-in.
    useEveListen(`${EVENT_API_ERROR_PREFIX}_DB_VERSION_GATEWAY`, (data: DbVersionGatewayError) => {
        setDbVersionError(data)
    })

    // Screen errors are recorded only after passing the gateway (after sign-in and setup).
    // Decided during render (with an effect, an error in the first render after passing would miss ErrorBoundary's onError).
    SetErrorReportEnabled(false)
    if (status === APP_STATUS.RequireSetup) { return <SetupWizardView /> }
    if (dbSwitching) { return <DbSwitchingView /> }
    if (dbVersionError) { return <DbVersionView error={dbVersionError} /> }
    // Public link: a view-only screen without sign-in. Shown before the gateways (sign-in, password change, role check)
    // (a signed-in user sees the same screen; errors are not recorded either, since this is not after the gateway).
    const publicToken = PublicTokenOf(window.location.pathname)
    // A screen viewed without sign-in does not request tile tokens (the layers shown are public)
    SetTileTokensEnabled(!publicToken)
    if (publicToken) { return <PublicLinkView token={publicToken} /> }
    // The link for setting a password. Shown whether or not signed in (once set, the api discards that user's session).
    if (window.location.pathname.startsWith(PASSWORD_SET_PATH)) { return <PasswordSetView /> }
    // Receives the setup token of the first administrator (the CLI reissue URL). Shown whether or not signed in.
    if (window.location.pathname.startsWith(FIRST_ADMIN_SETUP_PATH)) { return <FirstAdminSetupView /> }
    if (!sessionChecked) { return <StartupView phase={apiUnreachable ? "connecting" : "session"} /> }
    // Claim of the first administrator after returning from the IdP or exchanging a Firebase ID token (the api callback or POST /auth/firebase/session creates a guest session holding the record and redirects here).
    // Not shown to a signed-in user (that would require a sign-out that discards the record).
    if (window.location.pathname === FIRST_ADMIN_PATH && !state.user) { return <FirstAdminView /> }
    if (status === APP_STATUS.RequireLogin) { return <LoginView accountDisabled={accountDisabled} /> }
    if (state.user?.passwordChangeRequired) { return <PasswordChangeRequiredView /> }
    if (state.user?.pgRoleMissing && !["system", "admin"].includes(state.user.role)) { return <PgRoleMissingView /> }
    // Consent screen of the MCP OAuth flow. Shown after sign-in (the URL is kept), without waiting for settings to load, and outside the main screen frame.
    if (window.location.pathname === OAUTH_CONSENT_PATH) { return <OauthConsentView /> }
    // Reaching here means only that settings are still loading (sign-in and setup were handled above)
    if (status) { return <StartupView phase="env" /> }

    // The router is mounted only after passing the gateways. The URL is untouched while in a gateway, so after passing, the screen for that URL is reached.
    SetErrorReportEnabled(true)
    return <RouterProvider router={router} />
}

export default AppView
