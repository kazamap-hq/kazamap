import { Page } from "@_components/page"
import LanguageSelector from "@_components/languageSelector"
import { useDbVersionLocale } from "@_src/locales/helper"
import { API_BASE_URL } from "@_manager/api"
import { Box, CircularProgress, Stack, Typography } from "@mui/material"
import { useEffect } from "react"

// Waiting screen shown while the DB connection is being changed (api gateway 503 db_switching). Polls the api and reloads once it is open again.

/** Interval between checks (same as Retry-After of the api DbSwitchGateway) */
const RETRY_MS = 5_000

/**
 * Whether this tab is running the connection change itself (system_settings/db_switch.tsx). While it is, 503s of other requests
 * must not switch to the switching screen (so the dialog and its progress SSE are not removed).
 */
let ownSwitch = false
/** Sets whether this tab is running the connection change. */
export const SetOwnDbSwitch = (running: boolean) => { ownSwitch = running }
/** Whether this tab is running the connection change. */
export const IsOwnDbSwitch = () => ownSwitch

/**
 * Screen shown while the DB connection is being changed (503 db_switching from the api DbSwitchGateway).
 * Checks the api every 5 seconds and reloads once it is no longer blocked (the values held by the screen belong to the previous DB; after a move the session is gone and sign-in is shown).
 */
const DbSwitchingView = () => {
    const L = useDbVersionLocale().switching

    useEffect(() => {
        let stopped = false
        const poll = async () => {
            if (stopped) { return }
            // Any endpoint behind the gateway will do. Read with plain fetch so no API events are fired.
            const switching = await fetch(`${API_BASE_URL}/auth/me`, { credentials: "include" })
                .then(async r => r.status === 503 && (await r.json().catch(() => null))?.reason === "db_switching")
                .catch(() => true)
            if (stopped) { return }
            if (switching) { timer = setTimeout(poll, RETRY_MS) } else { window.location.reload() }
        }
        let timer = setTimeout(poll, RETRY_MS)
        return () => { stopped = true; clearTimeout(timer) }
    }, [])

    return (
        <Page>
            <Box
                sx={{
                    minHeight: "100vh",
                    bgcolor: "background.default",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    px: 2,
                    py: 4,
                    position: "relative",
                }}
            >
                <Box sx={{ position: "absolute", top: 12, right: 12 }}>
                    <LanguageSelector />
                </Box>
                <Stack spacing={3} sx={{ width: "100%", maxWidth: 480, textAlign: "center", alignItems: "center" }}>
                    <Typography variant="h5" sx={{ fontWeight: 800 }}>{L.title}</Typography>
                    <CircularProgress />
                    <Typography variant="body1" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>{L.body}</Typography>
                </Stack>
            </Box>
        </Page>
    )
}

export default DbSwitchingView
