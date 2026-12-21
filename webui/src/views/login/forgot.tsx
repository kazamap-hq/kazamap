import UseApiManager from "@_manager/api"
import { useLoginLocale } from "@_src/locales/helper"
import { Alert, Button, Link, Stack, TextField, Typography } from "@mui/material"
import * as Icon from "@_resources/icons"
import { useCallback, useRef, useState } from "react"
import type React from "react"
import { EmailFieldError, ReadLoginForm, useLoginFieldFocus } from "./form"

/**
 * "Forgot password". Sends the address to `POST auth/password/forgot`.
 * The api returns the same response whether or not the address is registered, so the screen only says "sent if registered".
 * Submit works like password.tsx (<form>, empty fields under the field, format errors in the alert between the field and the button).
 */
const ForgotPasswordView = ({ onBack }: { onBack: () => void }) => {

    const L = useLoginLocale()
    const F = L.forgot
    const { Post } = UseApiManager()

    const formRef = useRef<HTMLFormElement>(null)
    const [email, setEmail] = useState("")
    const [fieldError, setFieldError] = useState<string>()
    const [submitting, setSubmitting] = useState(false)
    const [sentTo, setSentTo] = useState<string>()
    const [error, setError] = useState<{ message: string, inline?: boolean }>()
    const focus = useLoginFieldFocus(formRef, submitting)

    const onSubmit = useCallback(async (e: React.FormEvent<HTMLFormElement>) => {
        const sent = ReadLoginForm(e, ["email"]).email.trim()
        if (submitting) { return }
        const invalid = EmailFieldError(sent, L.fields)
        setFieldError(invalid)
        if (invalid) {
            setError(undefined)
            focus("email")
            return
        }
        setEmail(sent)
        setSubmitting(true)
        setError(undefined)
        try {
            const res = await Post<{ result?: boolean; reason?: string }, true>("auth/password/forgot", { email: sent }, { responseRaw: true })
            if (!res.data?.result) {
                const reason = res.data?.reason
                setError({ message: (reason && F.errors[reason as keyof typeof F.errors]) || F.errors.system_error, inline: reason === "invalid_email" })
                if (reason === "invalid_email") { focus("email") }
                return
            }
            setSentTo(sent)
            // Focus the email field after sending too (it was disabled while sending, so focus fell to body)
            focus("email")
        } catch (e) {
            console.error("AUTH_PASSWORD_FORGOT", e)
            setError({ message: F.errors.system_error })
        } finally {
            setSubmitting(false)
        }
    }, [submitting, Post, L, F, focus])

    return (
        <Stack component="form" ref={formRef} onSubmit={onSubmit} noValidate spacing={2} sx={{ width: "100%" }}>
            {error && !error.inline && <Alert severity="error">{error.message}</Alert>}
            {sentTo && <Alert severity="success">{F.sent.replace("{email}", sentTo)}</Alert>}

            <Stack spacing={2.5}>
                <Typography variant="body2" color="text.secondary">{F.description}</Typography>
                <TextField
                    name="email"
                    label={L.inputs.email}
                    type="email"
                    value={email}
                    onChange={e => {
                        setEmail(e.target.value)
                        setFieldError(undefined)
                    }}
                    error={!!fieldError}
                    helperText={fieldError}
                    fullWidth
                    autoFocus
                    autoComplete="username"
                    disabled={submitting}
                />
                {error?.inline && <Alert severity="error">{error.message}</Alert>}
                <Button
                    type="submit"
                    variant="contained"
                    size="large"
                    fullWidth
                    startIcon={<Icon.Send />}
                    loading={submitting}
                    loadingPosition="start"
                >
                    {F.submit}
                </Button>
                <Link component="button" type="button" variant="body2" onClick={onBack} sx={{ alignSelf: "center" }}>
                    {F.back}
                </Link>
            </Stack>
        </Stack>
    )
}

export default ForgotPasswordView
