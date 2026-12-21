import { AppDataContext } from "@_data/index"
import UseApiManager from "@_manager/api"
import { isAxiosError } from "axios"
import { USER_DISABLED } from "kazamap-shared/types/auth"
import { useLoginLocale } from "@_src/locales/helper"
import {
    Alert,
    Button,
    IconButton,
    InputAdornment,
    Link,
    Stack,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import * as Icon from "@_resources/icons"
import { useCallback, useContext, useRef, useState } from "react"
import type React from "react"
import { EmailFieldError, ReadLoginForm, useLoginFieldFocus } from "./form"
import type { UserRole } from "kazamap-shared/types/auth"

interface SigninUser {
    uid: string
    name?: string
    display_name?: string
    displayName?: string
    role?: UserRole
    passwordChangeRequired?: boolean
    passwordChangeable?: boolean
    apiKeysVisible?: boolean
    apiKeyIssuable?: boolean
    localAdmin?: boolean
    mfaEnabled?: boolean
    recoveryCodesLeft?: number
}

/** The authenticator code field takes 6 digits only (pastes with spaces or separators are accepted; same as the api's TOTP_DIGITS) */
export const TotpCodeInput = (value: string) => value.replace(/\D/g, "").slice(0, 6)

/** Alert text. inline: between the fields and the button (auth failure). wait: too many attempts (warning) */
interface LoginError {
    message: string
    inline?: boolean
    wait?: boolean
}

/** Reasons shown in the alert between the fields and the button (fixable by retyping). Others go under the heading */
const INLINE_REASONS = ["invalid_credentials", "invalid_totp", "missing_credentials"]

/**
 * Sign-in form for auth type password. With admin it is the server admin (local-admin) form and sends username/password to
 * `POST auth/admin_signin` (works whatever the auth type).
 * Otherwise sends email/password to `POST auth/signin`; on success a session cookie is issued.
 * The API returns 200 + {result:false, reason} on failure too, so the result is checked from responseRaw
 * (same approach as createUser). On success, setUser moves on to MainView.
 * With onForgot (mail reset is available) shows "Forgot password"; without it, only a note to ask an administrator.
 * Both sit right under the password field.
 *
 * Submit is the <form> submit (Enter too). Buttons are never greyed out; empty fields are shown under the field. Auth failures (INVALID_*)
 * go to the alert between the note and the button, with the password (code) field cleared and focused. Too many attempts (warning),
 * disabled user and system errors go to the alert under the heading.
 *
 * When the admin has two-factor authentication: the api returns totp_required, so the username and password fields are replaced by
 * a code field and the same username/password are sent again with code (the api keeps no state in between; the password stays only
 * in this screen's state). "Use a recovery code" switches the field.
 */
const LoginPasswordView = ({ admin = false, onForgot }: { admin?: boolean, onForgot?: () => void }) => {

    const L = useLoginLocale()
    const A = L.admin
    const T = A.totp
    const { Post, GetFirst } = UseApiManager()
    const { setUser } = useContext(AppDataContext)

    const formRef = useRef<HTMLFormElement>(null)
    const [email, setEmail] = useState("")
    const [password, setPassword] = useState("")
    const [showPassword, setShowPassword] = useState(false)
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<LoginError>()
    // Field errors found before sending (empty, email format). Shown under the field, cleared on retyping
    const [fieldErrors, setFieldErrors] = useState<{ email?: string, password?: string, code?: string }>({})
    const focus = useLoginFieldFocus(formRef, submitting)
    // Two-factor code step (admin only)
    const [needCode, setNeedCode] = useState(false)
    const [code, setCode] = useState("")
    const [recovery, setRecovery] = useState(false)

    const backToPassword = useCallback(() => {
        setNeedCode(false)
        setCode("")
        setRecovery(false)
        setError(undefined)
        setFieldErrors({})
    }, [])

    const onSubmit = useCallback(async (e: React.FormEvent<HTMLFormElement>) => {
        // The code step has no username/password fields (the values from the first step are used)
        const form = ReadLoginForm(e, ["email", "password", "code"])
        if (submitting) { return }
        const sent = needCode
            ? { email, password, code: form.code.trim() }
            : { email: form.email.trim(), password: form.password, code: "" }
        // The server admin account uses a username, so only emptiness is checked
        const invalid: typeof fieldErrors = needCode
            ? { code: sent.code ? undefined : (recovery ? A.fields.recovery_code : A.fields.code) }
            : {
                email: admin ? (sent.email ? undefined : A.fields.username) : EmailFieldError(sent.email, L.fields),
                password: sent.password ? undefined : L.fields.password,
            }
        setFieldErrors(invalid)
        const first = (Object.keys(invalid) as (keyof typeof invalid)[]).find(k => invalid[k])
        if (first) {
            setError(undefined)
            focus(first)
            return
        }
        if (!needCode) {
            setEmail(form.email)
            setPassword(form.password)
        }
        setSubmitting(true)
        setError(undefined)
        try {
            const res = await Post<{ result?: boolean; reason?: string; rows?: SigninUser[] }, true>(
                admin ? "auth/admin_signin" : "auth/signin",
                admin ? { username: sent.email, password: sent.password, ...(needCode ? { code: sent.code } : {}) } : { email: sent.email, password: sent.password },
                { responseRaw: true },
            )
            if (!res.data?.result) {
                const reason = res.data?.reason
                // Password is correct. Show the code field and resend the same values with code
                if (admin && reason === "totp_required") {
                    setNeedCode(true)
                    return
                }
                // At the code step the password failed (e.g. changed in between). Back to the first fields
                const back = needCode && reason !== "invalid_totp" && reason !== "too_many_attempts"
                if (back) { backToPassword() }
                const errors = admin ? { ...L.errors, ...A.errors } : L.errors
                const message = (reason && errors[reason as keyof typeof errors]) || L.errors.system_error
                if (reason && INLINE_REASONS.includes(reason)) {
                    // Clear and focus the field to retype (the code at the code step)
                    if (needCode && !back) {
                        setCode("")
                        focus("code")
                    } else {
                        setPassword("")
                        focus("password")
                    }
                    setError({ message, inline: true })
                } else {
                    setError({ message, wait: reason === "too_many_attempts" })
                }
                return
            }
            const u = res.data.rows?.[0]
            if (!u?.uid) {
                setError({ message: L.errors.system_error })
                return
            }
            // Go back to the top so the app does not continue on the /admin/login URL
            if (admin) { window.history.replaceState(null, "", "/") }
            // Two-factor state is only in /auth/me (menu items, recovery codes left). Sign-in continues even if it fails (the 30 s refresh fills it in)
            const me = admin ? await GetFirst<SigninUser>("auth/me").catch(() => undefined) : undefined
            // The session cookie is issued. app.tsx navigates on state.user, so set it directly.
            setUser({
                uid: u.uid,
                name: u.name || u.display_name || u.displayName || "",
                displayName: u.displayName || u.display_name || u.name || "",
                role: u.role || "guest",
                // When set, app.tsx shows the password change screen
                passwordChangeRequired: u.passwordChangeRequired === true,
                passwordChangeable: u.passwordChangeable === true,
                apiKeysVisible: u.apiKeysVisible === true,
                apiKeyIssuable: u.apiKeyIssuable === true,
                localAdmin: u.localAdmin === true,
                mfaEnabled: me?.mfaEnabled,
                recoveryCodesLeft: me?.recoveryCodesLeft,
                // After signing in with a recovery code, the main screen shows how many are left
                // (a 6-digit number in the recovery code field is treated as TOTP by the api)
                recoveryCodeUsed: needCode && recovery && !/^\d{6}$/.test(sent.code.replace(/[^0-9A-Za-z]/g, "")),
            })
        } catch (e) {
            // A disabled user gets 403 user_disabled only when the password is correct (non-2xx, so axios rejects)
            if (isAxiosError<{ reason?: string }>(e) && e.response?.data?.reason === USER_DISABLED) {
                setError({ message: L.errors.user_disabled })
                return
            }
            console.error("AUTH_SIGNIN", e)
            setError({ message: L.errors.system_error })
        } finally {
            setSubmitting(false)
        }
    }, [submitting, Post, GetFirst, email, password, setUser, L, A, admin, needCode, recovery, backToPassword, focus])

    return (
        <Stack component="form" ref={formRef} onSubmit={onSubmit} noValidate spacing={2} sx={{ width: "100%" }}>

            {error && !error.inline && (
                <Alert severity={error.wait ? "warning" : "error"} icon={error.wait ? <Icon.Wait /> : undefined}>{error.message}</Alert>
            )}

            <Stack spacing={2.5}>
                {/* Normal sign-in shows no description */}
                {(needCode || admin) && (
                    <Typography variant="body2" color="text.secondary">
                        {needCode ? (recovery ? T.description_recovery : T.description) : A.description}
                    </Typography>
                )}

                {needCode ? (
                    <TextField
                        // Remount the field on switch so autoFocus applies
                        key={recovery ? "recovery" : "totp"}
                        name="code"
                        label={recovery ? T.recovery_code : T.code}
                        value={code}
                        onChange={e => {
                            setCode(recovery ? e.target.value : TotpCodeInput(e.target.value))
                            setFieldErrors({})
                        }}
                        error={!!fieldErrors.code}
                        helperText={fieldErrors.code}
                        fullWidth
                        autoFocus
                        autoComplete={recovery ? "off" : "one-time-code"}
                        disabled={submitting}
                        slotProps={{ htmlInput: recovery ? { spellCheck: false, autoCapitalize: "characters" } : { inputMode: "numeric", pattern: "[0-9]*" } }}
                    />
                ) : <>
                    <TextField
                        name="email"
                        label={admin ? A.inputs.username : L.inputs.email}
                        type={admin ? "text" : "email"}
                        value={email}
                        onChange={e => {
                            setEmail(e.target.value)
                            setFieldErrors(v => ({ ...v, email: undefined }))
                        }}
                        error={!!fieldErrors.email}
                        helperText={fieldErrors.email}
                        fullWidth
                        autoComplete="username"
                        autoFocus
                        disabled={submitting}
                    />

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
                            autoComplete="current-password"
                            disabled={submitting}
                            slotProps={{
                                input: {
                                    endAdornment: (
                                        <InputAdornment position="end">
                                            <Tooltip title={showPassword ? L.buttons.hide : L.buttons.show}>
                                                <IconButton
                                                    edge="end"
                                                    onClick={() => setShowPassword(v => !v)}
                                                    aria-label={showPassword ? L.buttons.hide : L.buttons.show}
                                                >
                                                    {showPassword ? <Icon.Hidden /> : <Icon.Show />}
                                                </IconButton>
                                            </Tooltip>
                                        </InputAdornment>
                                    ),
                                },
                            }}
                        />

                        {/* Right under the password field, body text size */}
                        {!admin && (onForgot
                            ? <Link component="button" type="button" variant="body2" onClick={onForgot} sx={{ alignSelf: "flex-start" }}>
                                {L.buttons.forgotPassword}
                            </Link>
                            : <Typography variant="body2" color="text.secondary">
                                {L.forgot.no_mail}
                            </Typography>)}
                    </Stack>
                </>}

                {/* Auth failures show only the red alert (field borders stay normal) */}
                {error?.inline && <Alert severity="error">{error.message}</Alert>}

                <Button
                    type="submit"
                    variant="contained"
                    size="large"
                    fullWidth
                    startIcon={<Icon.Login />}
                    loading={submitting}
                    loadingPosition="start"
                >
                    {L.buttons.login}
                </Button>

                {needCode && (
                    <Stack spacing={1} sx={{ alignItems: "center" }}>
                        <Link component="button" type="button" variant="body2" onClick={() => { setRecovery(v => !v); setCode(""); setError(undefined); setFieldErrors({}) }}>
                            {recovery ? T.use_app : T.use_recovery}
                        </Link>
                        <Link component="button" type="button" variant="body2" color="text.secondary" onClick={backToPassword}>
                            {T.back}
                        </Link>
                    </Stack>
                )}
            </Stack>
        </Stack>
    )
}

export default LoginPasswordView
