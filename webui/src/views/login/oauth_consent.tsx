import UseApiManager from "@_manager/api"
import { AppDataContext } from "@_data/index"
import { useLoginLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, Checkbox, CircularProgress, Divider, FormControlLabel, MenuItem, Stack, TextField, Typography,
} from "@mui/material"
import type { AxiosError } from "axios"
import type { McpOauthConsentResult, McpOauthRequestInfo } from "kazamap-shared/types/mcp_oauth"
import { useCallback, useContext, useEffect, useState } from "react"
import { FormatDateTime } from "../main/users/api"
import { LoginShell } from "."

/** Path of the consent screen (same as consentPage in the api's McpOauthUrlsOf). nginx forbids framing for this path only */
export const OAUTH_CONSENT_PATH = "/oauth/consent"

// MCP OAuth consent screen. An AI client opens GET /api/oauth/authorize, which leads to /oauth/consent?request=<ticket>.
// When not signed in, app.tsx shows the sign-in screen, and after sign-in (same URL) the user lands here.
//
// SECURITY (OAuth consent):
// - Who: the client name is self-declared (anyone can register and call itself "Claude"), so the redirect host is shown large
//   and the name small with an "unverified" note. For CIMD (client_id is a document URL) the document host is shown too.
// - The page only navigates to redirect_to returned by the API (never built from the query string), and never to anything
//   but http or https.
// - Inside a frame (iframe) [Allow] is not shown, in addition to nginx frame-ancestors 'none' and X-Frame-Options
//   (for when a proxy in front drops them, and for the dev vite server).
// - The ticket (request) is bound to this browser by the cookie kazamap_oauth_browser (api). The decision is POST /oauth/consent
//   (cookie session, CSRF).
// - local-admin and users with no usable role get 403 from the api; this screen only shows the reason.
// When changing: keep the host-first display, the API-only redirect target, the frame check and the arm delay below.

type Failure = { reason: string, redirectTo?: string }

const failureOf = (e: unknown): Failure => {
    const data = (e as AxiosError<{ reason?: string, detail?: { redirect_to?: unknown } }>)?.response?.data
    const redirectTo = data?.detail?.redirect_to
    return { reason: data?.reason ?? "system_error", ...(typeof redirectTo === "string" ? { redirectTo } : {}) }
}

/** Whether the URL is safe to navigate to (only API values are used, but javascript: and the like are still rejected) */
const navigable = (url: string) => {
    try {
        return ["http:", "https:"].includes(new URL(url).protocol)
    } catch {
        return false
    }
}

/**
 * SECURITY (double-clickjacking): delay before [Allow] can be pressed. An attacker's popup can ask for a double click, close itself
 * on the first click and let the second land on the consent screen behind it; forbidding frames does not stop this.
 * [Allow] stays disabled until the page has been visible and focused this long, and the wait restarts when the tab is left or loses focus.
 */
const ARM_DELAY_MS = 500

/** true once the page has been visible and focused for ARM_DELAY_MS while active */
const useArmed = (active: boolean) => {
    const [armed, setArmed] = useState(false)
    useEffect(() => {
        if (!active) { return }
        let timer: number | undefined
        const ready = () => document.visibilityState === "visible" && document.hasFocus()
        const start = () => {
            if (timer === undefined) { timer = window.setTimeout(() => setArmed(true), ARM_DELAY_MS) }
        }
        const disarm = () => {
            window.clearTimeout(timer)
            timer = undefined
            setArmed(false)
        }
        const check = () => ready() ? start() : disarm()
        if (ready()) { start() }
        window.addEventListener("focus", check)
        window.addEventListener("blur", disarm)
        document.addEventListener("visibilitychange", check)
        return () => {
            window.clearTimeout(timer)
            window.removeEventListener("focus", check)
            window.removeEventListener("blur", disarm)
            document.removeEventListener("visibilitychange", check)
            setArmed(false)
        }
    }, [active])
    return armed
}

/** Whether the redirect target is loopback (an app on this device) */
const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"]
const isLoopbackUrl = (url: string) => {
    try {
        return LOOPBACK_HOSTNAMES.includes(new URL(url).hostname)
    } catch {
        return false
    }
}

/** Whether the page is inside a frame of another page (same-origin frames count too) */
const framed = (() => {
    try {
        return window.self !== window.top
    } catch {
        return true
    }
})()

const OauthConsentView = () => {
    const L = useLoginLocale().oauth_consent
    const { state } = useContext(AppDataContext)
    const { GetFirst, PostFirst } = UseApiManager()
    const [handle] = useState(() => new URLSearchParams(window.location.search).get("request") ?? "")
    const [info, setInfo] = useState<McpOauthRequestInfo>()
    // A URL without a ticket only shows guidance, without a request
    const [failure, setFailure] = useState<Failure | undefined>(() => handle ? undefined : { reason: "request_not_found" })
    const [role, setRole] = useState<string | null>(null)
    const [sqlWrite, setSqlWrite] = useState(false)
    const [submitting, setSubmitting] = useState(false)
    const [leaving, setLeaving] = useState<string>()
    // Wording of the write option (strict mode: write endpoints; simple mode: query writes; same as API key creation).
    // The mode comes from the api with the request info.
    const strict = info?.strict === true
    const armed = useArmed(!!info && !leaving && !framed)

    useEffect(() => {
        if (framed || !handle) { return }
        GetFirst<McpOauthRequestInfo>("oauth/request", { request: handle })
            .then(res => {
                if (!res) {
                    setFailure({ reason: "system_error" })
                    return
                }
                setInfo(res)
                setRole(res.default_role ?? res.roles[0] ?? null)
            })
            .catch(e => setFailure(failureOf(e)))
    }, [GetFirst, handle])

    const leave = useCallback((url: string) => {
        if (!navigable(url)) {
            setFailure({ reason: "system_error" })
            return
        }
        setLeaving(url)
        window.location.assign(url)
    }, [])

    const decide = useCallback(async (approve: boolean) => {
        if (!info || submitting) { return }
        setSubmitting(true)
        setFailure(undefined)
        try {
            const res = await PostFirst<McpOauthConsentResult>("oauth/consent", {
                request: handle, approve, ...(approve ? { role, sql_write: info.sql_write_allowed && sqlWrite } : {}),
            })
            if (!res?.redirect_to) {
                setFailure({ reason: "system_error" })
                return
            }
            leave(res.redirect_to)
        } catch (e) {
            const f = failureOf(e)
            setFailure(f)
            // The ticket can no longer be used (expired or already decided): hide the form and show guidance only
            if (f.reason === "request_not_found") { setInfo(undefined) }
        } finally {
            setSubmitting(false)
        }
    }, [info, submitting, PostFirst, handle, role, sqlWrite, leave])

    const errorText = (reason: string) => L.errors[reason as keyof typeof L.errors] ?? L.errors.system_error

    // Role field only with 2+ roles, or a single role that differs from the default (same as API key creation)
    const showRole = !!info && (info.roles.length >= 2 || (info.roles.length === 1 && info.roles[0] !== info.default_role))
    const documentHost = info?.client_kind === "metadata_document" ? hostOf(info.client_id) : null

    return (
        <LoginShell subtitle={L.title}>
            <Stack spacing={2.5} sx={{ width: "100%" }}>
                {framed && <Alert severity="error">{L.framed}</Alert>}

                {!framed && !info && !failure && !leaving && (
                    <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2, py: 4 }}>
                        <CircularProgress />
                        <Typography variant="body2" color="text.secondary">{L.loading}</Typography>
                    </Box>
                )}

                {failure && (
                    <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>{errorText(failure.reason)}</Alert>
                )}
                {failure?.redirectTo && !leaving && (
                    <Button variant="outlined" startIcon={<Icon.AiConnection />} onClick={() => leave(failure.redirectTo!)}>{L.back_to_client}</Button>
                )}

                {leaving && (
                    <Stack spacing={1.5}>
                        <Typography variant="body1">{L.redirecting}</Typography>
                        <Typography variant="body2" color="text.secondary">{L.redirecting_hint}</Typography>
                        <Button variant="outlined" onClick={() => window.location.assign(leaving)}>{L.back_to_client}</Button>
                    </Stack>
                )}

                {info && !leaving && (
                    <Stack spacing={2.5}>
                        {/* Ask the user to trust the redirect host rather than the name */}
                        <Box>
                            <Typography variant="caption" color="text.secondary">{L.redirect_label}</Typography>
                            <Typography variant="h5" component="p" sx={{ fontWeight: 700, wordBreak: "break-all" }}>{info.redirect_host}</Typography>
                            {isLoopbackUrl(info.redirect_uri) && (
                                <Typography variant="body2" color="text.secondary">{L.redirect_loopback}</Typography>
                            )}
                            {documentHost && documentHost !== info.redirect_host && (
                                <Typography variant="body2" sx={{ wordBreak: "break-all" }}>{L.client_document.replace("{host}", documentHost)}</Typography>
                            )}
                        </Box>
                        <Alert severity="warning" icon={<Icon.Warning fontSize="small" />}>
                            <Typography variant="body2" sx={{ fontWeight: 700, wordBreak: "break-all" }}>
                                {info.client_name ? L.client_name.replace("{name}", info.client_name) : L.client_name_unknown}
                            </Typography>
                            <Typography variant="body2">{L.client_name_note}</Typography>
                        </Alert>

                        <Typography variant="body2">{L.reads}</Typography>

                        {!showRole && (
                            <Typography variant="body2">{L.role_fixed.replace("{role}", role ?? L.role_connection)}</Typography>
                        )}
                        {showRole && (
                            <TextField
                                select
                                size="small"
                                label={L.role}
                                value={role ?? ""}
                                onChange={e => setRole(e.target.value || null)}
                                helperText={L.role_hint}
                                disabled={submitting}
                            >
                                {info.roles.map(r => <MenuItem key={r} value={r}>{r}</MenuItem>)}
                            </TextField>
                        )}

                        {info.sql_write_allowed && (
                            <Box>
                                <FormControlLabel
                                    control={<Checkbox size="small" checked={sqlWrite} onChange={e => setSqlWrite(e.target.checked)} disabled={submitting} />}
                                    label={strict ? L.write : L.sql_write}
                                />
                                <Typography variant="caption" color={sqlWrite ? "warning.main" : "text.secondary"} sx={{ display: "block", ml: 4, whiteSpace: "pre-line" }}>
                                    {strict ? L.write_hint : L.sql_write_hint}
                                </Typography>
                            </Box>
                        )}

                        <Divider />
                        <Stack spacing={0.5}>
                            {state.user?.displayName && <Typography variant="caption" color="text.secondary">{L.account.replace("{name}", state.user.displayName)}</Typography>}
                            <Typography variant="caption" color="text.secondary">{L.expires.replace("{time}", FormatDateTime(info.expires_at))}</Typography>
                            <Typography variant="caption" color="text.secondary">{L.disconnect_hint}</Typography>
                        </Stack>

                        <Stack direction="row" spacing={1.5} sx={{ justifyContent: "flex-end" }}>
                            <Button variant="outlined" onClick={() => void decide(false)} disabled={submitting}>{L.deny}</Button>
                            <Button
                                variant="contained"
                                onClick={() => void decide(true)}
                                disabled={submitting || !armed}
                                startIcon={submitting ? <CircularProgress size={16} color="inherit" /> : <Icon.Done />}
                            >
                                {L.approve}
                            </Button>
                        </Stack>
                    </Stack>
                )}
            </Stack>
        </LoginShell>
    )
}

const hostOf = (url: string): string | null => {
    try {
        return new URL(url).host
    } catch {
        return null
    }
}

export default OauthConsentView
