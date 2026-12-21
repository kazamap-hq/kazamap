import { AppDataContext } from "@_data/index"
import UseApiManager from "@_manager/api"
import { useLoginLocale } from "@_src/locales/helper"
import {
    Alert, Box, Button, CircularProgress,
    IconButton, InputAdornment, Stack, TextField, Tooltip, Typography,
} from "@mui/material"
import * as Icon from "@_resources/icons"
import { useCallback, useContext, useEffect, useRef, useState } from "react"
import type React from "react"
import { ReadLoginForm, useLoginFieldFocus } from "./form"
import { TotpCodeInput } from "./password"

/**
 * Two-factor authentication (TOTP) settings for local-admin (api: POST /auth/totp/...).
 * Shown in the Security section of My account (only for users whose GET /auth/me has mfaEnabled, i.e. local-admin; views/main/my_page.tsx).
 * - Not set up: current password -> QR code and manual key -> enter a code to enable -> recovery codes (only in this response)
 * - Set up: status, recovery codes left, regenerate, turn off
 * Enabling makes the api drop all of the user's sessions and issue a new one for this screen (no need to sign in again).
 * Submit works like the sign-in screens (<form>, buttons never greyed out, empty fields under the field, fixable errors in the
 * alert between the fields and the button with that field cleared and focused, too many attempts as a warning).
 *
 * SECURITY (authentication):
 * - The secret and recovery codes live only in this component's state (never localStorage, URL or console); they are gone on close
 *   or when leaving the section.
 * - The QR code is drawn on the page (`qrcode`), so the secret is never sent to an outside service.
 * When changing: keep both.
 */

type Step = "status" | "password" | "scan" | "codes" | "regenerate" | "disable"

/** Fixable errors -> field to clear and focus. Their alert sits between the fields and the button; others go to the top alert */
const INLINE_FIELDS: Record<string, "current" | "code"> = {
    current_password_invalid: "current",
    invalid_totp: "code",
}

interface TotpResult {
    secret?: string
    uri?: string
    recoveryCodes?: string[]
}

/** Groups the key in fours to make manual entry easier */
const groupSecret = (secret: string) => secret.replace(/(.{4})(?=.)/g, "$1 ")

/** Copy button. Does nothing when the clipboard is unavailable (e.g. insecure connection); the value is on screen anyway */
const CopyButton = ({ text, label, done, icon = false }: { text: string, label: string, done: string, icon?: boolean }) => {
    const [copied, setCopied] = useState(false)
    const onCopy = async () => {
        try {
            await navigator.clipboard.writeText(text)
            setCopied(true)
        } catch {
            setCopied(false)
        }
    }
    return icon
        ? <Tooltip title={copied ? done : label}><IconButton size="small" onClick={onCopy} aria-label={label}><Icon.Copy fontSize="small" /></IconButton></Tooltip>
        : <Button size="small" startIcon={<Icon.Copy />} onClick={onCopy}>{copied ? done : label}</Button>
}

/**
 * Two-factor authentication settings (contents only). onClose is called on cancel or when done (the caller resets).
 * setLocked(true) while recovery codes are shown. Notices such as "turned off" go to onNotice (the caller's snackbar).
 */
export const MfaPanel = ({ onClose, onNotice, setLocked }: { onClose: () => void, onNotice: (text: string) => void, setLocked: (locked: boolean) => void }) => {

    const L = useLoginLocale()
    const M = L.mfa
    const { state, updateUser } = useContext(AppDataContext)
    const { Post } = UseApiManager()

    const enabled = state.user?.mfaEnabled === true
    const left = state.user?.recoveryCodesLeft ?? 0

    const [step, setStep] = useState<Step>(enabled ? "status" : "password")
    const [current, setCurrent] = useState("")
    const [showCurrent, setShowCurrent] = useState(false)
    const [code, setCode] = useState("")
    const [setup, setSetup] = useState<{ secret: string, uri: string }>()
    const [qr, setQr] = useState<string>()
    const [codes, setCodes] = useState<string[]>([])
    const [codesNote, setCodesNote] = useState("")
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<{ message: string, inline?: boolean, wait?: boolean }>()
    const [fieldErrors, setFieldErrors] = useState<{ current?: string, code?: string }>({})
    const formRef = useRef<HTMLFormElement>(null)
    const focus = useLoginFieldFocus(formRef, submitting)

    // QR code is drawn on the page (library loaded only when needed)
    useEffect(() => {
        if (!setup?.uri) { return }
        let alive = true
        import("qrcode")
            .then(m => m.default.toDataURL(setup.uri, { margin: 2, width: 220, errorCorrectionLevel: "M" }))
            .then(url => { if (alive) { setQr(url) } })
            .catch(e => console.warn("[Mfa]", "qr failed", (e as Error)?.message))
        return () => { alive = false }
    }, [setup?.uri])

    const go = useCallback((next: Step) => {
        setStep(next)
        setCurrent("")
        setCode("")
        setError(undefined)
        setFieldErrors({})
    }, [])

    /** POST /auth/totp/<action>. On failure shows the message for the reason code and returns undefined */
    const call = useCallback(async (action: string, body: Record<string, string>): Promise<TotpResult | undefined> => {
        setSubmitting(true)
        setError(undefined)
        try {
            const res = await Post<{ result?: boolean, reason?: string, rows?: TotpResult[] }, true>(`auth/totp/${action}`, body, { responseRaw: true })
            if (!res.data?.result) {
                const reason = res.data?.reason
                const message = (reason && M.errors[reason as keyof typeof M.errors]) || M.errors.system_error
                const field = reason && Object.hasOwn(INLINE_FIELDS, reason) ? INLINE_FIELDS[reason] : undefined
                setError({ message, inline: !!field, wait: reason === "too_many_attempts" })
                if (field) {
                    (field === "current" ? setCurrent : setCode)("")
                    focus(field)
                }
                // Pending setup expired, or the state differs from the screen -> start over
                if (reason === "setup_expired") { setSetup(undefined); setQr(undefined); setStep("password"); setCode("") }
                return undefined
            }
            return res.data.rows?.[0] ?? {}
        } catch (e) {
            console.error("AUTH_TOTP", (e as Error)?.message)
            setError({ message: M.errors.system_error })
            return undefined
        } finally {
            setSubmitting(false)
        }
    }, [Post, M, focus])

    const showCodes = useCallback((list: string[], note: string) => {
        setCodes(list)
        setCodesNote(note)
        setCurrent("")
        setCode("")
        setSetup(undefined)
        setQr(undefined)
        setStep("codes")
        // Do not close on an outside click before the codes are saved
        setLocked(true)
    }, [setLocked])

    const onSetup = useCallback(async (current: string) => {
        const res = await call("setup", { current_password: current })
        if (!res?.secret || !res.uri) { return }
        setSetup({ secret: res.secret, uri: res.uri })
        setCurrent("")
        setStep("scan")
    }, [call])

    const onEnable = useCallback(async (code: string) => {
        const res = await call("enable", { code })
        if (!res?.recoveryCodes) { return }
        updateUser({ mfaEnabled: true, recoveryCodesLeft: res.recoveryCodes.length })
        showCodes(res.recoveryCodes, M.codes.enabled)
    }, [call, updateUser, showCodes, M])

    const onRegenerate = useCallback(async (current: string, code: string) => {
        const res = await call("recovery_codes", { current_password: current, code })
        if (!res?.recoveryCodes) { return }
        updateUser({ recoveryCodesLeft: res.recoveryCodes.length })
        showCodes(res.recoveryCodes, M.codes.regenerated)
    }, [call, updateUser, showCodes, M])

    const onDisable = useCallback(async (current: string, code: string) => {
        const res = await call("disable", { current_password: current, code })
        if (!res) { return }
        updateUser({ mfaEnabled: false, recoveryCodesLeft: 0 })
        onNotice(M.disabled)
        onClose()
    }, [call, updateUser, onNotice, onClose, M])

    /** Reads the step's fields (current password, code) from FormData; empty fields are shown under the field and not sent */
    const onSubmit = (e: React.FormEvent<HTMLFormElement>) => {
        const form = ReadLoginForm(e, ["current", "code"])
        if (submitting) { return }
        const sent = { current: form.current, code: form.code.trim() }
        const needCurrent = ["password", "regenerate", "disable"].includes(step)
        const needCode = ["scan", "regenerate", "disable"].includes(step)
        const invalid = {
            current: needCurrent && !sent.current ? L.fields.password : undefined,
            code: needCode && !sent.code ? L.admin.fields.code : undefined,
        }
        setFieldErrors(invalid)
        const first = (Object.keys(invalid) as (keyof typeof invalid)[]).find(k => invalid[k])
        if (first) {
            setError(undefined)
            focus(first)
            return
        }
        if (step === "password") { void onSetup(sent.current) }
        if (step === "scan") { void onEnable(sent.code) }
        if (step === "regenerate") { void onRegenerate(sent.current, sent.code) }
        if (step === "disable") { void onDisable(sent.current, sent.code) }
    }

    const passwordField = (autoFocus = true) => (
        <TextField
            name="current"
            label={M.inputs.current}
            type={showCurrent ? "text" : "password"}
            value={current}
            onChange={e => {
                setCurrent(e.target.value)
                setFieldErrors(v => ({ ...v, current: undefined }))
            }}
            error={!!fieldErrors.current}
            helperText={fieldErrors.current}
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
    )

    /** Field for 6 digits only (enabling), or one that also accepts recovery codes (regenerate, turn off) */
    const codeField = (recoveryToo: boolean, autoFocus = false) => (
        <TextField
            name="code"
            label={recoveryToo ? M.inputs.code_or_recovery : M.inputs.code}
            value={code}
            onChange={e => {
                setCode(recoveryToo ? e.target.value : TotpCodeInput(e.target.value))
                setFieldErrors(v => ({ ...v, code: undefined }))
            }}
            error={!!fieldErrors.code}
            helperText={fieldErrors.code}
            fullWidth
            autoFocus={autoFocus}
            autoComplete={recoveryToo ? "off" : "one-time-code"}
            disabled={submitting}
            slotProps={{ htmlInput: recoveryToo ? { spellCheck: false } : { inputMode: "numeric", pattern: "[0-9]*" } }}
        />
    )

    /** Submit button (never greyed out; loading while sending prevents double submit). The auth error alert sits above it */
    const actions = (label: string, onBack: () => void, danger = false) => <>
        {error?.inline && <Alert severity="error">{error.message}</Alert>}
        <Stack direction="row" spacing={1} sx={{ justifyContent: "flex-end" }}>
            <Button onClick={onBack} disabled={submitting}>{M.cancel}</Button>
            <Button type="submit" variant="contained" color={danger ? "error" : "primary"} loading={submitting} loadingPosition="start">
                {label}
            </Button>
        </Stack>
    </>

    return (
        <Stack component="form" ref={formRef} onSubmit={onSubmit} noValidate spacing={2.5}>
            {error && !error.inline && (
                <Alert severity={error.wait ? "warning" : "error"} icon={error.wait ? <Icon.Wait /> : undefined}>{error.message}</Alert>
            )}

            {step === "password" && <>
                <Typography variant="body2" color="text.secondary">{M.off.description}</Typography>
                {/* First step: opening the section does not grab focus */}
                {passwordField(false)}
                {actions(M.next, onClose)}
            </>}

            {step === "scan" && setup && <>
                <Typography variant="body2" color="text.secondary">{M.scan.description}</Typography>
                {/* Some apps only read dark dots on a light background, so it stays white in dark mode */}
                <Box sx={{ alignSelf: "center", width: 220, height: 220, bgcolor: "#fff", borderRadius: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
                    {qr ? <img src={qr} width={220} height={220} alt={M.scan.qr_alt} style={{ display: "block", borderRadius: 4 }} /> : <CircularProgress size={24} />}
                </Box>
                <Stack spacing={0.5}>
                    <Typography variant="caption" color="text.secondary">{M.scan.manual}</Typography>
                    <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                        <Typography variant="body2" sx={{ fontFamily: "monospace", wordBreak: "break-all", userSelect: "all", flex: 1 }}>
                            {groupSecret(setup.secret)}
                        </Typography>
                        <CopyButton icon text={setup.secret} label={M.copy} done={M.copied} />
                    </Stack>
                </Stack>
                {codeField(false, true)}
                {actions(M.scan.submit, onClose)}
            </>}

            {step === "codes" && <>
                <Alert severity="success">{codesNote}</Alert>
                <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>{M.codes.description}</Typography>
                <Box sx={{
                    display: "grid", gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" }, gap: 0.75,
                    p: 1.5, borderRadius: 1, bgcolor: "action.hover", fontFamily: "monospace", fontSize: "0.875rem", userSelect: "all",
                }}>
                    {codes.map(c => <Box key={c}>{c}</Box>)}
                </Box>
                <Stack direction="row" spacing={1} sx={{ justifyContent: "space-between" }}>
                    <CopyButton text={codes.join("\n")} label={M.codes.copy_all} done={M.copied} />
                    <Button variant="contained" onClick={onClose}>{M.codes.saved}</Button>
                </Stack>
            </>}

            {step === "status" && <>
                <Alert severity="success">{M.on.status}</Alert>
                <Typography variant="body2" color={left > 0 ? "text.secondary" : "error"}>
                    {left > 0 ? M.on.left.replace("{left}", String(left)) : M.on.left_none}
                </Typography>
                <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
                    <Button variant="outlined" onClick={() => go("regenerate")}>{M.on.regenerate}</Button>
                    <Button variant="outlined" color="error" onClick={() => go("disable")}>{M.on.disable}</Button>
                </Stack>
            </>}

            {step === "regenerate" && <>
                <Typography variant="body2" color="text.secondary">{M.on.regenerate_description}</Typography>
                {passwordField()}
                {codeField(true)}
                {actions(M.on.regenerate_submit, () => go("status"))}
            </>}

            {step === "disable" && <>
                <Typography variant="body2" color="text.secondary">{M.on.disable_description}</Typography>
                {passwordField()}
                {codeField(true)}
                {actions(M.on.disable_submit, () => go("status"), true)}
            </>}
        </Stack>
    )
}
