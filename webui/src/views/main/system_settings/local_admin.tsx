import { WithHelp } from "@_components/help_tip"
import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, IconButton, type Theme, Tooltip, Typography, useMediaQuery } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import type { GetLocalAdminResult } from "kazamap-shared/types/system"
import { useRef, useState } from "react"
import { useFormatDate } from "../common/format_date"

// Server admin account box of system settings (below config secrets, both under "Information"). Only shows the state from GET /system/local_admin:
// the sign-in URL (copyable), whether two-factor authentication is set up, and when the password was last changed. Changes are made by
// signing in with that account and using My account, never from here.

const styles = {
    body: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
    },
    rows: {
        display: "grid",
        gridTemplateColumns: "auto 1fr",
        columnGap: "1rem",
        rowGap: "0.125rem",
        alignItems: "center",
        marginTop: "0.25rem",
    },
    // Narrow screens (below sm) use one column with the value under the label
    rowsNarrow: {
        gridTemplateColumns: "minmax(0, 1fr)",
    },
    url: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        minWidth: 0,
    },
    mono: {
        fontFamily: "monospace",
        wordBreak: "break-all",
    },
} satisfies StyleSet

/** Sign-in URL (/admin/login). Built from the current page origin, not the api's API_BASE_URL */
const loginUrl = () => `${window.location.origin}/admin/login`

export const LocalAdminPanel = () => {
    const { settings: { local_admin: L } } = useSetupLocale()
    const { GetFirst } = UseApiManager()
    const formatDate = useFormatDate()
    const status = useQuery({
        queryKey: ["system_local_admin"],
        queryFn: () => GetFirst<GetLocalAdminResult>("system/local_admin").then(r => r ?? null),
        gcTime: 0,
        retry: false,
    })
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("sm"))
    const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle")
    const urlRef = useRef<HTMLElement>(null)

    if (status.isError) {
        return <Alert severity="warning">{L.load_failed.replace("{message}", String((status.error as Error)?.message ?? status.error))}</Alert>
    }
    const accounts = status.data?.accounts
    if (!accounts) { return null }

    const url = loginUrl()
    const onCopy = async () => {
        try {
            await navigator.clipboard.writeText(url)
            setCopy("copied")
        } catch {
            // Clipboard unavailable (insecure connection and so on). Report the failure and select the URL so it can be copied by hand
            setCopy("failed")
            const selection = window.getSelection()
            if (urlRef.current && selection) {
                const range = document.createRange()
                range.selectNodeContents(urlRef.current)
                selection.removeAllRanges()
                selection.addRange(range)
            }
        }
    }

    return (
        <Alert severity="info" icon={<Icon.AdminAccount />}>
            <Box style={styles.body}>
                <WithHelp id="settings.info" label={L.title} text={L.description}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.title}</Typography>
                </WithHelp>
                <Box style={narrow ? { ...styles.rows, ...styles.rowsNarrow } : styles.rows}>
                    <Typography variant="body2" color="text.secondary">{L.login_url}</Typography>
                    <Box style={styles.url}>
                        <Typography ref={urlRef} variant="body2" style={styles.mono}>{url}</Typography>
                        <Tooltip title={copy === "copied" ? L.copied : copy === "failed" ? L.copy_failed : L.copy} onClose={() => setCopy("idle")}>
                            <IconButton size="small" aria-label={L.copy} onClick={() => void onCopy()}>
                                <Icon.Copy fontSize="small" />
                            </IconButton>
                        </Tooltip>
                    </Box>
                    {accounts.map(a => (
                        <AccountRows key={a.uid} username={a.username} mfa={a.mfa_enabled ? L.mfa_on.replace("{count}", String(a.recovery_codes_left)) : L.mfa_off}
                            passwordChanged={formatDate(a.last_password_change_at)} />
                    ))}
                </Box>
                {accounts.length === 0 && <Typography variant="body2">{L.none}</Typography>}
            </Box>
        </Alert>
    )
}

const AccountRows = ({ username, mfa, passwordChanged }: { username: string, mfa: string, passwordChanged: string }) => {
    const { settings: { local_admin: L } } = useSetupLocale()
    return (
        <>
            <Typography variant="body2" color="text.secondary">{L.username}</Typography>
            <Typography variant="body2" style={styles.mono}>{username}</Typography>
            <Typography variant="body2" color="text.secondary">{L.mfa}</Typography>
            <Typography variant="body2">{mfa}</Typography>
            <Typography variant="body2" color="text.secondary">{L.password_changed}</Typography>
            <Typography variant="body2">{passwordChanged}</Typography>
        </>
    )
}
