import { Page } from "@_components/page"
import { KazamapLogo } from "@_components/logo"
import LanguageSelector from "@_components/languageSelector"
import { useDbVersionLocale } from "@_src/locales/helper"
import { Box, Button, LinearProgress, Stack, Typography } from "@mui/material"
import { useEffect, useState } from "react"

// Waiting screen while starting up, before the gateways in app.tsx: a logo and a progress bar, with a reload prompt if it takes too long.

/** Startup phase (before the session check, retrying because the api was unreachable, or loading settings after sign-in) */
export type StartupPhase = "session" | "connecting" | "env"

/** Usually over in an instant, so nothing is shown during this time (avoids flicker) */
const SHOW_DELAY_MS = 400
/** If not past by now, show "could not connect" (api retries continue at 1, 2, 4, 8 seconds...; once reached it proceeds automatically) */
const TIMEOUT_MS = 15_000

/**
 * Waiting screen during startup (before the gateways in app.tsx). Shows a logo and a progress bar, and if it drags on, a could-not-connect message with a reload button.
 * It is the same component at the same position even when the branch in app.tsx changes, so time is counted from when it first appeared.
 */
const StartupView = ({ phase }: { phase: StartupPhase }) => {
    const L = useDbVersionLocale().startup
    // If SHOW_DELAY_MS has already passed since opening, the startup skeleton (index.html, locales/index.tsx) is on screen, so show immediately (no blank in between)
    const [shown, setShown] = useState(() => performance.now() >= SHOW_DELAY_MS)
    const [timedOut, setTimedOut] = useState(false)

    useEffect(() => {
        const show = setTimeout(() => setShown(true), SHOW_DELAY_MS)
        const timeout = setTimeout(() => setTimedOut(true), TIMEOUT_MS)
        return () => { clearTimeout(show); clearTimeout(timeout) }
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
                    opacity: shown ? 1 : 0,
                    transition: "opacity 300ms ease-in",
                }}
            >
                {timedOut && (
                    <Box sx={{ position: "absolute", top: 12, right: 12 }}>
                        <LanguageSelector />
                    </Box>
                )}
                <Stack spacing={3} sx={{ width: "100%", maxWidth: 480, textAlign: "center", alignItems: "center" }}>
                    <KazamapLogo height={40} />
                    {timedOut ? (
                        <>
                            <Typography variant="h6" sx={{ fontWeight: 700 }}>{L.timeout.title}</Typography>
                            <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>{L.timeout.body}</Typography>
                            <LinearProgress sx={{ width: 160, borderRadius: 1, opacity: 0.5 }} />
                            <Button variant="contained" onClick={() => window.location.reload()}>{L.timeout.reload}</Button>
                        </>
                    ) : (
                        <>
                            <LinearProgress sx={{ width: 160, borderRadius: 1 }} />
                            <Typography variant="body2" color="text.secondary">{L.phases[phase]}</Typography>
                        </>
                    )}
                </Stack>
            </Box>
        </Page>
    )
}

export default StartupView
