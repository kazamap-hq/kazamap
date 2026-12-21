import { EVENT_BUILD_MISMATCH, WEBUI_BUILD_ID } from "@_manager/api"
import { useBuildLocale } from "@_src/locales/helper"
import { Alert, Button, Snackbar } from "@mui/material"
import { useCallback, useState } from "react"
import { useEveListen } from "react-eve-hook"

/** Build id of the api we reloaded for. Tells a stale tab (fixed by reloading) from mismatched webui and api images (still mismatched after reloading). */
const RELOADED_FOR_KEY = "kazamap.build_reloaded_for"

const readReloadedFor = (): string | null => {
    try { return sessionStorage.getItem(RELOADED_FOR_KEY) } catch { return null }
}

/**
 * Shown at the bottom of the screen when the api build does not match this webui (manager/api.ts compares response headers) and asks for a reload.
 * A stale tab is fixed by reloading. If the build still does not match after reloading, the webui and api images differ, so the user is asked to tell an administrator.
 */
const BuildMismatchNotice = () => {
    const L = useBuildLocale()
    const [apiBuild, setApiBuild] = useState<string | null>(null)

    useEveListen(EVENT_BUILD_MISMATCH, (build: string) => { setApiBuild(build) })

    const reload = useCallback(() => {
        try { if (apiBuild) { sessionStorage.setItem(RELOADED_FOR_KEY, apiBuild) } } catch { /* reload even if it cannot be stored */ }
        window.location.reload()
    }, [apiBuild])

    if (!apiBuild) { return null }
    const deployMismatch = readReloadedFor() === apiBuild

    return (
        <Snackbar open anchorOrigin={{ vertical: "bottom", horizontal: "center" }}>
            <Alert
                severity={deployMismatch ? "warning" : "info"}
                variant="filled"
                action={<Button color="inherit" size="small" onClick={reload} sx={{ whiteSpace: "nowrap" }}>{L.reload}</Button>}
            >
                {deployMismatch
                    ? L.deployMismatch.replace("{webui}", WEBUI_BUILD_ID).replace("{api}", apiBuild)
                    : L.mismatch}
            </Alert>
        </Snackbar>
    )
}

export default BuildMismatchNotice
