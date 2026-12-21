import { Page } from "@_components/page"
import { KazamapLogo } from "@_components/logo"
import LanguageSelector from "@_components/languageSelector"
import { MarkLocaleUnsent } from "@_manager/user_locale"
import { Alert, Box, Button, Card, CardContent, CircularProgress, Link, Stack, Typography } from "@mui/material"
import type React from "react"
import { useCallback, useEffect, useState } from "react"
import LoginPasswordView from "./password"
import ForgotPasswordView from "./forgot"
import LoginFirebaseView, { type FirebaseLoginMode } from "./firebase"
import { SSO_ERROR_PARAM, type AuthProviderResult, type FirstAdminStatus } from "kazamap-shared/types/auth"
import UseApiManager, { API_BASE_URL } from "@_manager/api"
import { ClearFirstAdmin, ReadCreateUserSetup, ReadFirstAdminSetup, SaveFirstAdminTicket, useFirstAdminApi } from "@_manager/first_admin"
import SetupCreateUser from "@_views/setup_wizard/createUser"
import { useLoginLocale } from "@_src/locales/helper"
import { FIREBASE_BUILD_PROJECT_ID } from "@_manager/firebase"

/**
 * Shell of the sign-in screen.
 *
 * Reads the system's (single) auth type with `GET auth/provider` and routes to the built-in form for password,
 * or to the view for OIDC / Firebase.
 * For password with mail available (password_reset), shows "Forgot password".
 * OIDC shows a button to the IdP (`GET /auth/login`, returning to the current path; the sign-in screen is shown without
 * changing the URL, so the user returns to the page they were opening).
 * Firebase signs in with the SDK on the kazamap screen (firebase.tsx). The build-time projectId is sent as
 * `?firebase_project_id=` for the api to compare.
 * /admin/login always shows the server admin account (local-admin) form, whatever the auth type (the way in when the IdP is down).
 * The links between the two are in the footer under the card, hidden on the reset password and create account screens.
 *
 * While the first admin is pending (`GET /auth/first_admin`):
 * - If this browser has the setup right (localStorage), the button gets an admin setup ticket into sessionStorage and signs in
 *   meaning to create the admin (OIDC: to the IdP with `?first_admin=1`; Firebase: first_admin on the session exchange).
 *   The api sends the user to /first-admin, where first_admin.tsx claims it.
 * - Otherwise shows "Admin setup is not finished". The button stays: people already in users can still sign in.
 * - If nothing is pending but a setup right is left, it is cleared (cleared by the CLI, or the admin was created in another browser).
 */
export const ADMIN_LOGIN_PATH = "/admin/login"

/** Auth types that sign in at an IdP and need the first-admin step (same as the api's FIRST_ADMIN_AUTH_TYPES) */
const SSO_PROVIDERS = ["oidc", "firebase"]

/** Reason added by the api callback to the return URL when the sign-in did not meet the required authentication strength (MFA) */
const readSsoError = (): string | null => new URL(window.location.href).searchParams.get(SSO_ERROR_PARAM)

/** firstAdmin: a sign-in meant to create the first admin (after receiving the ticket; the api's get_login keeps it only while pending) */
const startSso = (firstAdmin = false) => {
    // The api only accepts same-origin paths as the return target (SafeReturnTo). The previous sign-in's sso_error is not carried over
    const url = new URL(window.location.href)
    url.searchParams.delete(SSO_ERROR_PARAM)
    const returnTo = encodeURIComponent(url.pathname + url.search)
    window.location.assign(`${API_BASE_URL}/auth/login?return_to=${returnTo}${firstAdmin ? "&first_admin=1" : ""}`)
}

/**
 * First admin state. none = not pending (normal sign-in), ready = this browser has the setup right, missing = pending but not in this browser.
 * none when it cannot be read, so normal sign-in is not blocked (if pending, the api sends the user to /first-admin anyway).
 */
type FirstAdminLogin = "none" | "ready" | "missing"

/** accountDisabled: an admin disabled the user while signed in (app.tsx sets it on 403 AUTH_GATEWAY with user_disabled) */
const LoginView: React.FC<{ accountDisabled?: boolean }> = ({ accountDisabled }) => {

    const L = useLoginLocale()
    const [provider, setProvider] = useState<AuthProviderResult | undefined>()
    const [forgot, setForgot] = useState(false)
    const [firebaseMode, setFirebaseMode] = useState<FirebaseLoginMode>("signin")
    const [providerError, setProviderError] = useState(false)
    const { GetFirst } = UseApiManager()
    const admin = window.location.pathname.startsWith(ADMIN_LOGIN_PATH)
    const [ssoError] = useState(readSsoError)
    const [firstAdmin, setFirstAdmin] = useState<FirstAdminLogin>()
    const [firstAdminError, setFirstAdminError] = useState<string>()
    const [starting, setStarting] = useState(false)
    const { RequestTicket } = useFirstAdminApi()
    // This browser still holds the password first-user registration value (the setup done screen was closed or reloaded),
    // so the registration screen can be opened again.
    const [createUserPending] = useState(() => !!ReadCreateUserSetup())
    const [creatingUser, setCreatingUser] = useState(false)

    // Remove the reason from the address once read (not kept on reload or in the next sign-in's return URL)
    useEffect(() => {
        const url = new URL(window.location.href)
        if (!url.searchParams.has(SSO_ERROR_PARAM)) { return }
        url.searchParams.delete(SSO_ERROR_PARAM)
        window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash)
    }, [])

    useEffect(() => {
        if (admin) { return }
        // For firebase the api compares it with project_id in auth.yaml (not sent when the web UI has no setting)
        const query = FIREBASE_BUILD_PROJECT_ID ? `?firebase_project_id=${encodeURIComponent(FIREBASE_BUILD_PROJECT_ID)}` : ""
        GetFirst<AuthProviderResult>(`auth/provider${query}`)
            .then(res => {
                if (!res?.provider) {
                    setProviderError(true)
                    return
                }
                setProviderError(false)
                setProvider(res)
            })
            .catch(e => {
                console.error(e)
                setProviderError(true)
            })
    }, [GetFirst, admin])

    const sso = !!provider && SSO_PROVIDERS.includes(provider.provider)
    useEffect(() => {
        if (!sso) { return }
        GetFirst<FirstAdminStatus>("auth/first_admin")
            .then(res => {
                const setup = ReadFirstAdminSetup()
                if (!res?.pending) {
                    if (setup) { ClearFirstAdmin() }
                    setFirstAdmin("none")
                    return
                }
                setFirstAdmin(setup ? "ready" : "missing")
            })
            .catch(e => {
                console.warn("[Login]", "auth/first_admin failed", e)
                setFirstAdmin("none")
            })
    }, [GetFirst, sso])

    /**
     * First-admin step: exchanges the setup right for an admin setup ticket. If it does not match (reissued or cleared by the CLI),
     * clears the setup right and shows the matching message.
     * firstAdmin = sign in meaning to create the admin, null = do not continue to sign-in
     */
    const prepareFirstAdmin = useCallback(async (): Promise<{ firstAdmin: boolean } | null> => {
        if (firstAdmin !== "ready") { return { firstAdmin: false } }
        const setup = ReadFirstAdminSetup()
        if (!setup) {
            setFirstAdmin("missing")
            return null
        }
        setFirstAdminError(undefined)
        const res = await RequestTicket(setup)
        if ("row" in res && SaveFirstAdminTicket(res.row.ticket)) { return { firstAdmin: true } }
        const reason = "reason" in res ? res.reason : "storage"
        switch (reason) {
            case "not_pending":
                ClearFirstAdmin()
                setFirstAdmin("none")
                break
            case "setup_mismatch":
                ClearFirstAdmin()
                setFirstAdmin("missing")
                break
            default:
                setFirstAdminError(L.first_admin.errors[reason as keyof typeof L.first_admin.errors] ?? L.first_admin.errors.system_error)
        }
        return null
    }, [firstAdmin, RequestTicket, L])

    const onSso = useCallback(async () => {
        setStarting(true)
        const prepared = await prepareFirstAdmin()
        if (prepared) { return startSso(prepared.firstAdmin) }
        setStarting(false)
    }, [prepareFirstAdmin])

    // One screen name only (reset password and create account show just their own name; headings are not stacked)
    const firebase = provider?.provider === "firebase"
    const subtitle = admin ? L.admin.title
        : forgot ? L.forgot.title
            : firebase && firebaseMode === "forgot" ? L.firebase.forgot.title
                : firebase && firebaseMode === "signup" ? L.firebase.signup.title
                    : L.title
    const signingIn = !forgot && (!firebase || firebaseMode === "signin")

    if (creatingUser) {
        return (
            <Page>
                <Box sx={{ minHeight: "100vh", bgcolor: "background.default", display: "flex", flexDirection: "column", alignItems: "center", px: 2, pt: "6vh", pb: 4 }}>
                    <SetupCreateUser onNext={() => undefined} />
                    <Button sx={{ mt: 2 }} onClick={() => setCreatingUser(false)}>{L.first_admin.back}</Button>
                </Box>
            </Page>
        )
    }

    return (
        <LoginShell
            subtitle={subtitle}
            // Switch to/from the server admin account (reloads the page to route again)
            footer={signingIn && (
                <Link href={admin ? "/" : ADMIN_LOGIN_PATH} variant="body2" color="text.secondary" underline="always">
                    {admin ? L.admin.back : L.admin.link}
                </Link>
            )}
        >
            {accountDisabled && <Alert severity="error">{L.account_disabled}</Alert>}
            {admin ? <LoginPasswordView admin /> : <>
                {!provider && !providerError && (
                    <Box sx={{ display: "flex", justifyContent: "center", py: 4 }}>
                        <CircularProgress />
                    </Box>
                )}
                {providerError && <Alert severity="error">{L.providerError}</Alert>}
                {sso && (
                    // Same frame as the password form (password.tsx)
                    <Stack spacing={2.5}>
                        {/* A disabled user sent back by the OIDC callback also arrives with sso_error (user_disabled) */}
                        {ssoError && (
                            <Alert severity="error">{Object.hasOwn(L.sso.errors, ssoError) ? L.sso.errors[ssoError as keyof typeof L.sso.errors] : L.sso.errors.unknown}</Alert>
                        )}
                        {firstAdmin === "ready" && <Alert severity="info">{L.first_admin.ready}</Alert>}
                        {firstAdmin === "missing" && <Alert severity="warning">{L.first_admin.missing}</Alert>}
                        {firstAdminError && <Alert severity="error">{firstAdminError}</Alert>}
                        {provider.provider === "firebase" ? (
                            // No firebase settings in the response (older api): treated as unreadable
                            !provider.firebase ? <Alert severity="error">{L.providerError}</Alert>
                                // Not shown until the first admin state is read (so the first-admin step is not skipped)
                                : !firstAdmin ? <Box sx={{ display: "flex", justifyContent: "center", py: 2 }}><CircularProgress size={24} /></Box>
                                    : <LoginFirebaseView options={provider.firebase} prepare={prepareFirstAdmin} onModeChange={setFirebaseMode} />
                        ) : <>
                            <Typography variant="body2" color="text.secondary">{L.sso.description}</Typography>
                            <Button variant="contained" size="large" fullWidth onClick={onSso} disabled={!firstAdmin || starting}>
                                {firstAdmin === "ready" ? L.first_admin.button : L.sso.button}
                            </Button>
                        </>}
                    </Stack>
                )}
                {provider?.provider === "password" && !forgot && createUserPending && (
                    <Alert severity="info" action={<Button color="inherit" size="small" sx={{ whiteSpace: "nowrap" }} onClick={() => setCreatingUser(true)}>{L.first_admin.create_user_button}</Button>}>
                        {L.first_admin.create_user}
                    </Alert>
                )}
                {provider?.provider === "password" && (forgot
                    ? <ForgotPasswordView onBack={() => setForgot(false)} />
                    : <LoginPasswordView onForgot={provider.password_reset ? () => setForgot(true) : undefined} />)}
            </>}

        </LoginShell>
    )
}

/**
 * Frame of the sign-in screens (background, language selector at top right, logo, card). Also used by /password/set and others.
 * The card is top-aligned (10vh from the top), not vertically centered, so the logo, heading and fields do not jump when alerts
 * or field errors appear. The screen name (subtitle) is first in the card. footer is outside the card at the bottom of the page
 * (end of the document flow, not fixed).
 */
export const LoginShell = ({ subtitle, footer, children }: { subtitle: string, footer?: React.ReactNode, children: React.ReactNode }) => (
    <Page>
        <Box
            sx={{
                minHeight: "100vh",
                bgcolor: "background.default",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                px: 2,
                position: "relative",
            }}
        >
            {/* Language selector (top right) */}
            <Box sx={{ position: "absolute", top: 12, right: 12 }}>
                <LanguageSelector onChosen={MarkLocaleUnsent} />
            </Box>

            <Stack spacing={4} sx={{ width: "100%", maxWidth: 420, mt: "10vh", mb: 4 }}>
                <Box sx={{ display: "flex", justifyContent: "center" }}>
                    <KazamapLogo height={48} />
                </Box>

                <Card>
                    <CardContent sx={{ p: 4, "&:last-child": { pb: 4 } }}>
                        <Stack spacing={2.5}>
                            <Typography variant="h6" component="h1" sx={{ fontWeight: 700, fontSize: "1.15rem" }}>
                                {subtitle}
                            </Typography>
                            {children}
                        </Stack>
                    </CardContent>
                </Card>
            </Stack>

            {footer && (
                <Box component="footer" sx={{ mt: "auto", py: 3, textAlign: "center" }}>
                    {footer}
                </Box>
            )}
        </Box>
    </Page>
)

export default LoginView
