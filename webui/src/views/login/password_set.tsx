import NewPasswordFields from "@_components/new_password"
import { NewPasswordValid } from "kazamap-shared/auth/password_policy"
import UseApiManager from "@_manager/api"
import { useLoginLocale } from "@_src/locales/helper"
import { Alert, Box, Button, CircularProgress, Stack, Typography } from "@mui/material"
import * as Icon from "@_resources/icons"
import { useCallback, useEffect, useState } from "react"
import type { AuthProviderResult, PasswordTokenView } from "kazamap-shared/types/auth"
import { LoginShell } from "."

/** Path of the set-password screen (same as the api's PasswordSetUrl) */
export const PASSWORD_SET_PATH = "/password/set"

/**
 * Set-password screen (password reset and invitations). Opened from a link sent by mail or given by an admin (`/password/set#token=...`).
 * Checks the state with `POST auth/password/token` and shows the fields only when usable (expired, used and invalid get their own
 * message with how to get a new link).
 * SECURITY (authentication): the token is in the fragment so it never reaches server access logs. Links in the older `?token=...`
 * form are read too. When changing: keep the token out of the query string.
 * After setting, the api drops all of the user's sessions, so the user is sent to sign-in instead of being signed in automatically.
 */
/**
 * Token from the link (`#token=...`; the older `?token=...` is read too). For the older form, removes the query from the address bar
 * and history and moves it to the fragment, so later reloads do not send the token to the server.
 */
const readToken = (): string => {
    const fromHash = new URLSearchParams(window.location.hash.slice(1)).get("token")
    if (fromHash) { return fromHash }
    const fromQuery = new URLSearchParams(window.location.search).get("token")
    if (!fromQuery) { return "" }
    window.history.replaceState(null, "", `${window.location.pathname}#${new URLSearchParams({ token: fromQuery })}`)
    return fromQuery
}

const PasswordSetView = () => {

    const L = useLoginLocale()
    const P = L.password_set
    const { GetFirst, Post, PostFirst } = UseApiManager()
    const [token] = useState(readToken)

    const [view, setView] = useState<PasswordTokenView>()
    const [passwordReset, setPasswordReset] = useState(false)
    const [password, setPassword] = useState("")
    const [confirm, setConfirm] = useState("")
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<string>()
    const [done, setDone] = useState(false)

    useEffect(() => {
        PostFirst<PasswordTokenView>("auth/password/token", { token })
            .then(res => setView(res ?? { status: "invalid" }))
            .catch(() => setView({ status: "invalid" }))
        // How to get a new link ("Forgot password" when mail is available)
        GetFirst<AuthProviderResult>("auth/provider")
            .then(res => setPasswordReset(!!res?.password_reset))
            .catch(() => setPasswordReset(false))
    }, [GetFirst, PostFirst, token])

    const policy = view?.status === "valid" ? view.policy : null
    const purpose = view && "purpose" in view ? view.purpose : "reset"
    const canSubmit = view?.status === "valid" && NewPasswordValid(policy, password, confirm) && !submitting && !done

    const onSubmit = useCallback(async () => {
        if (!canSubmit) { return }
        setSubmitting(true)
        setError(undefined)
        try {
            const res = await Post<{ result?: boolean; reason?: string }, true>("auth/password/set", { token, password }, { responseRaw: true })
            if (!res.data?.result) {
                const reason = res.data?.reason
                setError((reason && P.errors[reason as keyof typeof P.errors]) || P.errors.system_error)
                // The link became unusable (expired or used): read the state again and switch to the guidance
                if (reason?.startsWith("TOKEN_")) {
                    PostFirst<PasswordTokenView>("auth/password/token", { token }).then(v => v && setView(v)).catch(() => undefined)
                }
                return
            }
            setDone(true)
        } catch (e) {
            console.error("AUTH_PASSWORD_SET", e)
            setError(P.errors.system_error)
        } finally {
            setSubmitting(false)
        }
    }, [canSubmit, Post, PostFirst, token, password, P])

    const again = purpose === "invite" ? P.again.invite : passwordReset ? P.again.reset : P.again.reset_no_mail

    return (
        <LoginShell subtitle={P.title[purpose]}>
            <Stack spacing={2} sx={{ width: "100%" }}>
                {!view && (
                    <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2, py: 4 }}>
                        <CircularProgress />
                        <Typography variant="body2" color="text.secondary">{P.checking}</Typography>
                    </Box>
                )}

                {view && view.status !== "valid" && !done && (
                    <Alert severity="warning">
                        {P.status[view.status]}
                        <br />
                        {again}
                    </Alert>
                )}

                {done && <Alert severity="success">{P.done}</Alert>}
                {error && view?.status === "valid" && <Alert severity="error">{error}</Alert>}

                {view?.status === "valid" && !done && (
                    <Stack spacing={2.5}>
                        <Typography variant="body2" color="text.secondary">{P.description[purpose]}</Typography>
                        <NewPasswordFields
                            policy={policy}
                            password={password}
                            confirm={confirm}
                            onChangePassword={setPassword}
                            onChangeConfirm={setConfirm}
                            onEnter={onSubmit}
                            disabled={submitting}
                        />
                        <Button
                            variant="contained"
                            size="large"
                            fullWidth
                            startIcon={submitting ? <CircularProgress size={18} color="inherit" /> : <Icon.SetPassword />}
                            onClick={onSubmit}
                            disabled={!canSubmit}
                        >
                            {P.submit}
                        </Button>
                    </Stack>
                )}

                {(done || (view && view.status !== "valid")) && (
                    // Reload to the top (sign-in) so no URL with the token is left
                    <Button variant={done ? "contained" : "outlined"} startIcon={<Icon.Login />} onClick={() => window.location.replace("/")}>
                        {P.to_login}
                    </Button>
                )}
            </Stack>
        </LoginShell>
    )
}

export default PasswordSetView
