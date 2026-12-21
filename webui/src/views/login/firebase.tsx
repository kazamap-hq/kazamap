import UseApiManager from "@_manager/api"
import {
    FIREBASE_BUILD_API_KEY,
    FIREBASE_BUILD_PROJECT_ID,
    FirebaseErrorCode,
    FirebaseRedirectResult,
    FirebaseSendPasswordReset,
    FirebaseSignInWithPassword,
    FirebaseSignInWithProvider,
    FirebaseSignUp,
} from "@_manager/firebase"
import { useLocaleKey, useLoginLocale } from "@_src/locales/helper"
import { Alert, Box, Button, CircularProgress, Divider, IconButton, InputAdornment, Link, Stack, TextField, Tooltip, Typography, useMediaQuery, type Theme } from "@mui/material"
import * as Icon from "@_resources/icons"
import { useCallback, useEffect, useRef, useState } from "react"
import type React from "react"
import { EmailFieldError, ReadLoginForm, useLoginFieldFocus } from "./form"
import type {
    FirebaseLoginOptions,
    FirebaseSessionErrorReason,
    FirebaseSessionRequest,
    FirebaseSessionResult,
    FirebaseSignInProvider,
} from "kazamap-shared/types/auth"
import { FIRST_ADMIN_PATH } from "@_manager/first_admin"
import { ProviderLogo } from "./provider_logo"

/** Firebase SDK error code -> message key. Closed or cancelled (null) shows nothing */
const SDK_ERRORS: Record<string, string | null> = {
    "auth/invalid-credential": "invalid_credentials",
    "auth/invalid-login-credentials": "invalid_credentials",
    "auth/wrong-password": "invalid_credentials",
    "auth/user-not-found": "invalid_credentials",
    "auth/invalid-email": "invalid_email",
    "auth/missing-email": "invalid_email",
    "auth/user-disabled": "user_disabled",
    "auth/too-many-requests": "too_many_attempts",
    "auth/popup-closed-by-user": null,
    "auth/cancelled-popup-request": null,
    "auth/user-cancelled": null,
    "auth/popup-blocked": "POPUP_BLOCKED",
    "auth/email-already-in-use": "EMAIL_IN_USE",
    "auth/weak-password": "WEAK_PASSWORD",
    "auth/operation-not-allowed": "NOT_ALLOWED",
    "auth/admin-restricted-operation": "NOT_ALLOWED",
    "auth/account-exists-with-different-credential": "OTHER_METHOD",
    "auth/network-request-failed": "NETWORK",
    "auth/unauthorized-domain": "UNAUTHORIZED_DOMAIN",
}

/** Step of the screen. index.tsx switches the heading (LoginShell subtitle) and the footer links by it */
export type FirebaseLoginMode = "signin" | "signup" | "forgot"

/**
 * Max provider buttons in one column. With more, on a wide card (sm and up), the buttons are laid out in columns
 * and show only the logo and name ("Sign in with X" goes to aria-label). One long column pushes the email and password fields off screen.
 */
const PROVIDER_ROW_MAX = 3
const PROVIDER_COLUMNS_MAX = 2

/** Button names in the column layout (brand names, so not localized) */
const PROVIDER_NAMES: Record<Exclude<FirebaseSignInProvider, "password">, string> = {
    google: "Google",
    microsoft: "Microsoft",
    apple: "Apple",
    github: "GitHub",
    facebook: "Facebook",
    twitter: "X",
    yahoo: "Yahoo",
}

/** Reasons shown in the alert between the fields and the button (fixable by retyping). Others go to the top alert (same as password.tsx) */
const INLINE_REASONS = ["invalid_credentials", "invalid_email", "WEAK_PASSWORD", "EMAIL_IN_USE"]

/**
 * Sign-in for auth type firebase. Signs in with the Firebase SDK on the kazamap screen, then sends the ID token once to
 * `POST /auth/firebase/session` to exchange it for a cookie session. After that it is the same path as OIDC (no Bearer).
 * - Buttons follow the providers order in auth.yaml. If the popup is blocked, the SDK falls back to a redirect, and the result is
 *   picked up here on return. password shows the email and password fields and "Forgot password" (Firebase sends the mail).
 * - "Create account" only with allow_signup.
 * - Email/password submit works like password.tsx (<form>, empty fields under the field, auth failures between the fields and
 *   the button, too many attempts as a warning).
 * - If the build-time projectId differs from auth.yaml, shows an error instead of the buttons.
 * - prepare is the first-admin step (index.tsx, receives the admin setup ticket). null stops; firstAdmin sends it as a sign-in meant to create the admin.
 * - Step changes (sign in, create account, reset password) go to index.tsx via onModeChange (index.tsx owns the only heading).
 * - No shared-device note: kazamap does not handle signing out of Google and other provider accounts.
 *
 * After the exchange the page reloads (app.tsx reads the session and starts as after the OIDC callback).
 * A user stashed while waiting for the first admin goes to /first-admin.
 *
 * SECURITY (authentication): the ID token is not kept, not even in state; it is sent right after it is received.
 * When changing: do not store it (state, storage, URL, logs).
 */
const LoginFirebaseView = ({ options, prepare, onModeChange }: {
    options: FirebaseLoginOptions
    prepare: () => Promise<{ firstAdmin: boolean } | null>
    onModeChange?: (mode: FirebaseLoginMode) => void
}) => {

    const L = useLoginLocale()
    const F = L.firebase
    const locale = useLocaleKey()
    const { Post } = UseApiManager()

    const [mode, setMode] = useState<FirebaseLoginMode>("signin")
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<{ message: string, inline?: boolean, wait?: boolean }>()
    const [notice, setNotice] = useState<string>()
    const formRef = useRef<HTMLFormElement>(null)
    const [email, setEmail] = useState("")
    const [password, setPassword] = useState("")
    const [showPassword, setShowPassword] = useState(false)
    const [fieldErrors, setFieldErrors] = useState<{ email?: string, password?: string }>({})
    const focus = useLoginFieldFocus(formRef, busy)

    const buttons = options.providers.filter((p): p is Exclude<FirebaseSignInProvider, "password"> => p !== "password")
    const usesPassword = options.providers.includes("password")
    const wide = useMediaQuery((theme: Theme) => theme.breakpoints.up("sm"))
    const columns = wide && buttons.length > PROVIDER_ROW_MAX
        ? Math.ceil(buttons.length / Math.ceil(buttons.length / PROVIDER_COLUMNS_MAX)) : 1

    /**
     * Shows an alert from a message key (SDK error or api reason). Auth failures clear the password field and focus it.
     * For the alert between the fields and the button, focus returns to the field to fix (fields are disabled while sending, so focus fell to body).
     */
    const showError = useCallback((key: string) => {
        const message = F.errors[key as keyof typeof F.errors] ?? F.errors.system_error
        setError({ message, inline: INLINE_REASONS.includes(key), wait: key === "too_many_attempts" })
        if (key === "invalid_credentials") {
            setPassword("")
            focus("password")
        } else if (key === "WEAK_PASSWORD") {
            focus("password")
        } else if (["invalid_email", "EMAIL_IN_USE"].includes(key)) {
            focus("email")
        }
    }, [F, focus])

    const sdkError = useCallback((e: unknown) => {
        const code = FirebaseErrorCode(e)
        const key = code && Object.hasOwn(SDK_ERRORS, code) ? SDK_ERRORS[code] : "system_error"
        if (!code) { console.error("[LoginFirebase]", e) }
        if (key) { showError(key) }
    }, [showError])

    /** Exchanges the ID token for a session. On success navigates away (busy stays on) */
    const exchange = useCallback(async (token: string, firstAdmin: boolean): Promise<boolean> => {
        const body: FirebaseSessionRequest = {
            id_token: token, ...(firstAdmin ? { first_admin: true } : {}), ...(FIREBASE_BUILD_API_KEY ? { api_key: FIREBASE_BUILD_API_KEY } : {}),
        }
        const res = await Post<{ result?: boolean, reason?: string, rows?: FirebaseSessionResult[] }, true>(
            "auth/firebase/session", body, { responseRaw: true, validateStatus: () => true },
        )
        const next = res.data?.result ? res.data.rows?.[0]?.next : undefined
        if (next === "first_admin") {
            window.location.replace(FIRST_ADMIN_PATH)
            return true
        }
        if (next === "signed_in") {
            // Reload on the page the user was opening (the login screen is shown without changing the URL)
            window.location.replace(window.location.pathname + window.location.search)
            return true
        }
        const reason = res.data?.reason as FirebaseSessionErrorReason | undefined
        showError(reason ?? "system_error")
        return false
    }, [Post, showError])

    /**
     * One sign-in: SDK -> prepare (first admin) -> exchange. If signIn returns null (switched to redirect), waits for the navigation.
     * A popup must open right after the click or it is blocked (Safari and others), so the SDK runs first and the first-admin request after.
     */
    const run = useCallback(async (signIn: () => Promise<string | null>) => {
        setBusy(true)
        setError(undefined)
        setNotice(undefined)
        try {
            const token = await signIn()
            if (token === null) { return }
            const prepared = await prepare()
            if (!prepared) { return setBusy(false) }
            if (!(await exchange(token, prepared.firstAdmin))) { setBusy(false) }
        } catch (e) {
            sdkError(e)
            setBusy(false)
        }
    }, [prepare, exchange, sdkError])

    // Continue after returning from a redirect. Also loads the SDK here: loading it on click makes the wait before the popup longer.
    // Guarded so the StrictMode double useEffect does not handle it twice.
    const redirectRef = useRef(false)
    const usable = !!FIREBASE_BUILD_PROJECT_ID && options.project_id_match
    useEffect(() => {
        if (!usable || redirectRef.current) { return }
        redirectRef.current = true
        void run(async () => {
            const token = await FirebaseRedirectResult(locale)
            // Not returning from a redirect: nothing to do (reset busy)
            if (token === null) { setBusy(false) }
            return token
        })
    }, [usable, run, locale])

    const onForgot = useCallback(async (to: string) => {
        setBusy(true)
        setError(undefined)
        setNotice(undefined)
        try {
            await FirebaseSendPasswordReset(to, locale)
            setNotice(F.forgot.sent.replace("{email}", to))
            // Focus the email field after sending too (to resend or fix the address)
            focus("email")
        } catch (e) {
            sdkError(e)
        } finally {
            setBusy(false)
        }
    }, [locale, sdkError, F, focus])

    /** Switches the step. The clicked link disappears, so focus moves to that step's email field (not to body) */
    const switchMode = (m: FirebaseLoginMode) => {
        setMode(m)
        onModeChange?.(m)
        setError(undefined)
        setNotice(undefined)
        setPassword("")
        setFieldErrors({})
        focus("email")
    }

    if (!FIREBASE_BUILD_PROJECT_ID) { return <Alert severity="error">{F.config_missing}</Alert> }
    if (!options.project_id_match) { return <Alert severity="error">{F.project_mismatch}</Alert> }
    if (options.providers.length === 0) { return <Alert severity="error">{F.no_providers}</Alert> }

    const onPasswordSubmit = (e: React.FormEvent<HTMLFormElement>) => {
        const form = ReadLoginForm(e, ["email", "password"])
        if (busy) { return }
        const to = form.email.trim()
        const invalid = {
            email: EmailFieldError(to, L.fields),
            password: mode !== "forgot" && !form.password ? L.fields.password : undefined,
        }
        setFieldErrors(invalid)
        const first = (Object.keys(invalid) as (keyof typeof invalid)[]).find(k => invalid[k])
        if (first) {
            setError(undefined)
            setNotice(undefined)
            focus(first)
            return
        }
        setEmail(form.email)
        setPassword(form.password)
        if (mode === "forgot") { return void onForgot(to) }
        void run(() => (mode === "signup" ? FirebaseSignUp : FirebaseSignInWithPassword)(to, form.password, locale))
    }

    // Alert position: auth failures go between the password field and the button (top when there are no email/password fields)
    const inline = !!error?.inline && usesPassword

    return (
        <Stack spacing={2.5}>
            {error && !inline && (
                <Alert severity={error.wait ? "warning" : "error"} icon={error.wait ? <Icon.Wait /> : undefined}>{error.message}</Alert>
            )}
            {notice && <Alert severity="success">{notice}</Alert>}

            {mode === "signin" && buttons.length > 0 && <>
                <Typography variant="body2" color="text.secondary">{F.description}</Typography>
                <Box sx={{ display: "grid", gridTemplateColumns: `repeat(${columns}, 1fr)`, gap: 1.5 }}>
                    {buttons.map((p, i) => (
                        <Button key={p} variant="outlined" size="large" fullWidth disabled={busy} startIcon={<ProviderLogo provider={p} />}
                            aria-label={columns > 1 ? F.providers[p] : undefined}
                            // When not evenly divisible, the last button fills the row
                            sx={i === buttons.length - 1 && buttons.length % columns ? { gridColumn: "1 / -1" } : undefined}
                            onClick={() => void run(() => FirebaseSignInWithProvider(p, locale))}>
                            {columns > 1 ? PROVIDER_NAMES[p] : F.providers[p]}
                        </Button>
                    ))}
                </Box>
            </>}

            {usesPassword && <>
                {mode === "signin" && buttons.length > 0 && <Divider>{F.or}</Divider>}
                <Box component="form" ref={formRef} onSubmit={onPasswordSubmit} noValidate>
                    <Stack spacing={2.5}>
                        {/* Only one sign-in description at the top. The step name is the heading (index.tsx) */}
                        {mode !== "signin" && (
                            <Typography variant="body2" color="text.secondary">
                                {mode === "signup" ? F.signup.description : F.forgot.description}
                            </Typography>
                        )}
                        <TextField
                            name="email"
                            label={L.inputs.email}
                            type="email"
                            value={email}
                            onChange={e => {
                                setEmail(e.target.value)
                                setFieldErrors(v => ({ ...v, email: undefined }))
                            }}
                            error={!!fieldErrors.email}
                            helperText={fieldErrors.email}
                            fullWidth
                            autoComplete="username"
                            disabled={busy}
                        />
                        {mode !== "forgot" && (
                            <Stack spacing={1}>
                                <TextField
                                    name="password"
                                    label={L.inputs.password}
                                    type={showPassword ? "text" : "password"}
                                    value={password}
                                    onChange={e => {
                                        setPassword(e.target.value)
                                        setFieldErrors(v => ({ ...v, password: undefined }))
                                    }}
                                    error={!!fieldErrors.password}
                                    helperText={fieldErrors.password}
                                    fullWidth
                                    autoComplete={mode === "signup" ? "new-password" : "current-password"}
                                    disabled={busy}
                                    slotProps={{
                                        input: {
                                            endAdornment: (
                                                <InputAdornment position="end">
                                                    <Tooltip title={showPassword ? L.buttons.hide : L.buttons.show}>
                                                        <IconButton edge="end" onClick={() => setShowPassword(v => !v)} aria-label={showPassword ? L.buttons.hide : L.buttons.show}>
                                                            {showPassword ? <Icon.Hidden /> : <Icon.Show />}
                                                        </IconButton>
                                                    </Tooltip>
                                                </InputAdornment>
                                            ),
                                        },
                                    }}
                                />
                                {/* Right under the password field */}
                                {mode === "signin" && (
                                    <Link component="button" type="button" variant="body2" onClick={() => switchMode("forgot")} sx={{ alignSelf: "flex-start" }}>
                                        {L.buttons.forgotPassword}
                                    </Link>
                                )}
                            </Stack>
                        )}
                        {/* Auth failures show only the red alert (field borders stay normal) */}
                        {inline && <Alert severity="error">{error.message}</Alert>}
                        <Button type="submit" variant="contained" size="large" fullWidth loading={busy} loadingPosition="start"
                            startIcon={mode === "forgot" ? <Icon.Send /> : <Icon.Login />}>
                            {mode === "signup" ? F.signup.submit : mode === "forgot" ? F.forgot.submit : L.buttons.login}
                        </Button>
                        {(mode !== "signin" || options.allow_signup) && (
                            <Stack spacing={1} sx={{ alignItems: "center" }}>
                                {mode === "signin" && (
                                    <Link component="button" type="button" variant="body2" onClick={() => switchMode("signup")}>{F.signup.link}</Link>
                                )}
                                {mode !== "signin" && (
                                    <Link component="button" type="button" variant="body2" color="text.secondary" onClick={() => switchMode("signin")}>{F.back}</Link>
                                )}
                            </Stack>
                        )}
                    </Stack>
                </Box>
            </>}

            {busy && mode === "signin" && !usesPassword && (
                <Stack sx={{ alignItems: "center" }}><CircularProgress size={24} /></Stack>
            )}
        </Stack>
    )
}

export default LoginFirebaseView
