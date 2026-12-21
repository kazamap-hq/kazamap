import UseApiManager from "@_manager/api"
import { ClearFirstAdmin, ClearFirstAdminTicket, FirstAdminStorageUsable, ReadFirstAdminTicket, SaveFirstAdminSetup, useFirstAdminApi } from "@_manager/first_admin"
import { useLoginLocale } from "@_src/locales/helper"
import { USER_DISABLED } from "kazamap-shared/types/auth"
import { Alert, Box, Button, CircularProgress, Stack } from "@mui/material"
import * as Icon from "@_resources/icons"
import { useEffect, useRef, useState } from "react"
import { LoginShell } from "."

/**
 * First admin screen (`/first-admin`), shown after returning from the IdP or after exchanging a Firebase ID token for a session.
 * While the first admin is pending, the api callback and `POST /auth/firebase/session` stash the person (a sign-in meant to create
 * the admin, or someone not in users) and send them here. No user is created yet.
 * - With an admin setup ticket in sessionStorage: `POST /auth/first_admin/claim`. On success clears both browser values and goes
 *   to the top (the api has issued a new session).
 * - Without one, or if the claim fails: shows "Admin setup is not finished" and drops the stash by signing out.
 *   If the api returns a URL that also ends the IdP session, a button goes there (so the same account does not come straight back).
 * The web UI sends no Bearer. The api's Bearer 403 first_admin_pending is for external clients and is not handled here.
 *
 * SECURITY (authentication): the admin setup ticket value is never shown on screen, in the URL or in logs. After the claim
 * the page reloads so the new session (cookie) is used. When changing: keep both.
 */
const FirstAdminView = () => {

    const L = useLoginLocale()
    const F = L.first_admin
    const { PostFirst } = UseApiManager()
    const { Claim } = useFirstAdminApi()
    const [error, setError] = useState<string>()
    const [logoutUrl, setLogoutUrl] = useState<string | null>(null)
    // Do not claim twice from the StrictMode double useEffect (the second would get not_pending)
    const startedRef = useRef(false)

    useEffect(() => {
        if (startedRef.current) { return }
        startedRef.current = true
        const discard = async (message: string) => {
            setError(message)
            try {
                const res = await PostFirst<{ logout_url?: string | null }>("auth/logout")
                setLogoutUrl(res?.logout_url ?? null)
            } catch (e) {
                console.warn("[FirstAdmin]", "logout failed", e)
            }
        }
        const ticket = ReadFirstAdminTicket()
        if (!ticket) {
            void discard(F.not_finished)
            return
        }
        void Claim(ticket).then(res => {
            if ("row" in res) {
                ClearFirstAdmin()
                window.location.replace("/")
                return
            }
            // If the server no longer waits (created in another tab, or cleared by the CLI), this browser's values are useless.
            // If only the ticket differs, another tab may have issued a newer one, so only the admin setup ticket is cleared.
            if (res.reason === "not_pending") { ClearFirstAdmin() }
            if (res.reason === "ticket_mismatch") { ClearFirstAdminTicket() }
            // A disabled user sees "disabled" instead of "not finished"
            void discard(res.reason === "too_many_attempts" ? F.errors.too_many_attempts
                : res.reason === USER_DISABLED ? L.account_disabled
                : F.not_finished)
        })
    }, [Claim, PostFirst, F, L])

    return (
        <LoginShell subtitle={F.title}>
            {!error && (
                <Box sx={{ display: "flex", justifyContent: "center", py: 4 }}>
                    <CircularProgress />
                </Box>
            )}
            {error && (
                <Stack spacing={2.5}>
                    <Alert severity="warning" sx={{ whiteSpace: "pre-line" }}>{error}</Alert>
                    <Button variant="contained" startIcon={<Icon.Login />} onClick={() => window.location.replace(logoutUrl ?? "/")}>
                        {F.back}
                    </Button>
                </Stack>
            )}
        </LoginShell>
    )
}

export default FirstAdminView

/**
 * Reads `#setup=...` from the URL printed by the CLI `kazamap first-admin reissue` and stores it in localStorage
 * (idempotent, so the StrictMode second run stores the same value).
 * saved = stored, missing = not in the URL, storage = storage unavailable
 */
const storeSetup = (): "saved" | "missing" | "storage" => {
    const setup = new URLSearchParams(window.location.hash.slice(1)).get("setup")
    if (!setup) { return "missing" }
    return FirstAdminStorageUsable() && SaveFirstAdminSetup(setup) ? "saved" : "storage"
}

/**
 * Screen that receives the first admin setup right (`/first-admin/setup#setup=...`).
 * Stores the value in localStorage, removes the `#` part from the address bar and history, then goes to sign-in
 * (shows the storage-unavailable message when storage cannot be used).
 */
export const FirstAdminSetupView = () => {

    const L = useLoginLocale()
    const F = L.first_admin
    const [result] = useState(storeSetup)

    useEffect(() => {
        // Remove the value from the URL, even when it could not be stored (keep it out of the address bar and history)
        window.history.replaceState(null, "", window.location.pathname)
        if (result === "saved") { window.location.replace("/") }
    }, [result])

    return (
        <LoginShell subtitle={F.setup.title}>
            {result === "saved" && (
                <Box sx={{ display: "flex", justifyContent: "center", py: 4 }}>
                    <CircularProgress />
                </Box>
            )}
            {result === "missing" && <Alert severity="error">{F.setup.missing}</Alert>}
            {result === "storage" && <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>{F.setup.storage_unusable}</Alert>}
        </LoginShell>
    )
}
