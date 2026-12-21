import { HelpTip } from "@_components/help_tip"
import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, CircularProgress, Typography } from "@mui/material"
import { useState } from "react"

// Test mail. POST /system/notify with { target: "mail" } sends with the saved mail settings, only to the sending admin's own address
// (no recipient choice). Unsaved changes are not used, so the button is disabled while editing.

type Result = { ok: true } | { ok: false, message: string, identities?: string[] }

export const MailTestButton = ({ disabled }: { disabled: boolean }) => {
    const { settings: { mail_test: L } } = useSetupLocale()
    const { PostFirst } = UseApiManager()
    const [sending, setSending] = useState(false)
    const [result, setResult] = useState<Result>()

    const send = async () => {
        setSending(true)
        setResult(undefined)
        try {
            const r = await PostFirst<{ ok: boolean, message?: string, identities?: string[] }>("system/notify", { target: "mail" })
            setResult(r?.ok ? { ok: true } : { ok: false, message: r?.message ?? "system_error", identities: r?.identities })
        } catch (e) {
            setResult({ ok: false, message: String((e as Error)?.message ?? e) })
        } finally {
            setSending(false)
        }
    }

    const failedText = (r: Extract<Result, { ok: false }>) => {
        // SES did not send because the address is not verified (in the sandbox, recipients must be verified too)
        if (r.message === "ses_not_verified") { return L.ses_not_verified.replace("{identities}", (r.identities ?? []).join(", ")) }
        return (["mail_not_configured", "no_email"] as const).find(c => c === r.message)
            ? L[r.message as "mail_not_configured" | "no_email"]
            : L.failed.replace("{message}", r.message)
    }

    return (
        <Box>
            <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
                <Button size="small" variant="outlined" startIcon={sending ? <CircularProgress size={14} /> : <Icon.Send />} onClick={() => void send()} disabled={disabled || sending}>
                    {L.button}
                </Button>
                {disabled
                    ? <Typography variant="caption" color="text.secondary">{L.unsaved}</Typography>
                    : <HelpTip id="settings.mail" label={L.button} text={L.hint} />}
            </Box>
            {result && (
                <Alert severity={result.ok ? "success" : "error"} sx={{ mt: 1, whiteSpace: "pre-line" }} onClose={() => setResult(undefined)}>
                    {result.ok ? L.sent : failedText(result)}
                </Alert>
            )}
        </Box>
    )
}
