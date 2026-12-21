import NewPasswordFields from "@_components/new_password"
import { AppDataContext } from "@_data/index"
import UseApiManager from "@_manager/api"
import { useLoginLocale } from "@_src/locales/helper"
import {
    Alert, Button, Card, CardContent, CircularProgress,
    IconButton, InputAdornment, Stack, TextField, Tooltip, Typography,
} from "@mui/material"
import * as Icon from "@_resources/icons"
import { NewPasswordValid, type PasswordPolicy } from "kazamap-shared/auth/password_policy"
import { useCallback, useContext, useEffect, useState } from "react"
import { LoginShell } from "."

/**
 * Password change for the signed-in user (api: POST /auth/password/change, GET /auth/password/policy).
 * - PasswordChangeRequiredView: shown instead of every other screen to users with password_change_required (app.tsx).
 *   Until they change it, the api also returns 403 for everything outside /auth.
 * - PasswordChangeForm: Security section of My account (password users and local-admin; views/main/my_page.tsx).
 * Changing it makes the api drop all of the user's sessions and issue a new one for this screen (no need to sign in again).
 */

/** Current password, new password, confirmation and the submit button. Calls onDone when changed */
export const PasswordChangeForm = ({ onDone, onCancel, autoFocus = true }: { onDone: () => void, onCancel?: () => void, autoFocus?: boolean }) => {

    const L = useLoginLocale()
    const C = L.password_change
    const { GetFirst, Post } = UseApiManager()

    const [policy, setPolicy] = useState<PasswordPolicy | null>(null)
    const [current, setCurrent] = useState("")
    const [password, setPassword] = useState("")
    const [confirm, setConfirm] = useState("")
    const [showCurrent, setShowCurrent] = useState(false)
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<string>()

    useEffect(() => {
        GetFirst<{ policy: PasswordPolicy | null }>("auth/password/policy")
            .then(res => setPolicy(res?.policy ?? null))
            .catch(() => setPolicy(null))
    }, [GetFirst])

    const canSubmit = current.length > 0 && NewPasswordValid(policy, password, confirm) && !submitting

    const onSubmit = useCallback(async () => {
        if (!canSubmit) { return }
        setSubmitting(true)
        setError(undefined)
        try {
            const res = await Post<{ result?: boolean; reason?: string }, true>(
                "auth/password/change", { current_password: current, password }, { responseRaw: true },
            )
            if (!res.data?.result) {
                const reason = res.data?.reason as string | undefined
                // Policy codes use the same messages as the set-password screen
                const errors = { ...L.password_set.errors, ...C.errors }
                setError((reason && errors[reason as keyof typeof errors]) || C.errors.system_error)
                return
            }
            onDone()
        } catch (e) {
            console.error("AUTH_PASSWORD_CHANGE", e)
            setError(C.errors.system_error)
        } finally {
            setSubmitting(false)
        }
    }, [canSubmit, Post, current, password, onDone, L, C])

    return (
        <Stack spacing={2.5}>
            {error && <Alert severity="error">{error}</Alert>}
            <TextField
                label={C.inputs.current}
                type={showCurrent ? "text" : "password"}
                value={current}
                onChange={e => setCurrent(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter") { void onSubmit() } }}
                fullWidth
                autoFocus={autoFocus}
                autoComplete="current-password"
                disabled={submitting}
                slotProps={{
                    input: {
                        endAdornment: (
                            <InputAdornment position="end">
                                <Tooltip title={showCurrent ? L.buttons.hide : L.buttons.show}>
                                    <IconButton edge="end" onClick={() => setShowCurrent(v => !v)} aria-label={showCurrent ? L.buttons.hide : L.buttons.show}>
                                        {showCurrent ? <Icon.Hidden /> : <Icon.Show />}
                                    </IconButton>
                                </Tooltip>
                            </InputAdornment>
                        ),
                    },
                }}
            />
            <NewPasswordFields
                policy={policy}
                password={password}
                confirm={confirm}
                onChangePassword={setPassword}
                onChangeConfirm={setConfirm}
                onEnter={onSubmit}
                disabled={submitting}
                autoFocus={false}
            />
            <Stack direction="row" spacing={1} sx={{ justifyContent: "flex-end" }}>
                {onCancel && <Button onClick={onCancel} disabled={submitting}>{C.cancel}</Button>}
                <Button
                    variant="contained"
                    startIcon={submitting ? <CircularProgress size={18} color="inherit" /> : <Icon.Password />}
                    onClick={onSubmit}
                    disabled={!canSubmit}
                    fullWidth={!onCancel}
                    size={onCancel ? "medium" : "large"}
                >
                    {C.submit}
                </Button>
            </Stack>
        </Stack>
    )
}

/** Screen for users with password_change_required (same frame as sign-in). After the change, clears the flag and goes to the usual screen */
export const PasswordChangeRequiredView = () => {

    const L = useLoginLocale()
    const C = L.password_change
    const { updateUser, setUser } = useContext(AppDataContext)
    const { PostFirst } = UseApiManager()

    const onLogout = useCallback(async () => {
        try {
            await PostFirst("auth/logout")
        } catch (e) {
            console.warn("[PasswordChange]", "logout failed", e)
        }
        setUser(null)
    }, [PostFirst, setUser])

    return (
        <LoginShell subtitle={C.required.title}>
            <Stack spacing={2} sx={{ width: "100%" }}>
                <Card>
                    <CardContent>
                        <Stack spacing={2.5}>
                            <Typography variant="body2" color="text.secondary">{C.required.description}</Typography>
                            <PasswordChangeForm onDone={() => updateUser({ passwordChangeRequired: false })} />
                        </Stack>
                    </CardContent>
                </Card>
                <Button variant="text" color="inherit" startIcon={<Icon.Logout />} onClick={onLogout}>{C.logout}</Button>
            </Stack>
        </LoginShell>
    )
}
