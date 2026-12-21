import { WithHelp } from "@_components/help_tip"
import UseApiManager from "@_manager/api"
import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Chip, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { Localized } from "kazamap-shared/plugin/registry"
import type { PluginInfo } from "kazamap-shared/plugin/types"
import { useFormatDate } from "../common/format_date"

// Region pack box under "Information" in system settings. Only shows the packs in the api build and the result of checking the official
// review signature (reviewed / not reviewed, and why an unreviewed one was included). Packs are added and removed by build settings
// (KAZAMAP_PLUGINS, KAZAMAP_PLUGINS_UNSIGNED), never from here.

const styles = {
    body: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    row: {
        display: "flex",
        flexDirection: "column",
        gap: "0.125rem",
    },
    head: {
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "0.5rem",
    },
    mono: {
        fontFamily: "monospace",
    },
} satisfies StyleSet

export const PluginsPanel = () => {
    const { settings: { plugins: L } } = useSetupLocale()
    const locale = useLocaleKey()
    const { GetFirst } = UseApiManager()
    const formatDate = useFormatDate()
    const status = useQuery({
        queryKey: ["system", "plugins"],
        queryFn: () => GetFirst<{ packs: PluginInfo[] }>("system/plugins").then(r => r ?? null),
        staleTime: Infinity,
        retry: false,
    })

    if (status.isError) {
        return <Alert severity="warning">{L.load_failed.replace("{message}", String((status.error as Error)?.message ?? status.error))}</Alert>
    }
    const packs = status.data?.packs
    if (!packs) { return null }
    const noKeys = packs.some(p => p.review?.status === "unsigned" && p.review.allowed === "no_keys")
    // The review is checked at build time, so a signature that expired while running is shown as expired here (as of when the list was read)
    const now = status.dataUpdatedAt
    const isExpired = (r: PluginInfo["review"]) => r?.status === "signed" && Date.parse(r.expires) <= now
    const anyUnreviewed = packs.some(p => p.review?.status !== "signed" || isExpired(p.review))

    return (
        <Alert severity={anyUnreviewed && !noKeys ? "warning" : "info"} icon={<Icon.Region />}>
            <Box style={styles.body}>
                <WithHelp id="settings.info" label={L.title} text={L.description}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.title}</Typography>
                </WithHelp>
                {packs.length === 0 && <Typography variant="body2">{L.none}</Typography>}
                {packs.map(p => {
                    const r = p.review
                    return (
                        <Box key={p.id} style={styles.row}>
                            <Box style={styles.head}>
                                <Typography variant="body2">{p.name ? Localized(p.name, locale) : p.id}</Typography>
                                <Typography variant="caption" color="text.secondary" style={styles.mono}>{p.id} {p.version}</Typography>
                                {r?.status === "signed" && isExpired(r)
                                    ? <Chip size="small" color="warning" variant="outlined" label={L.review_expired.replace("{date}", formatDate(r.expires))} />
                                    : r?.status === "signed"
                                    ? <Chip size="small" color="success" variant="outlined" label={L.reviewed.replace("{date}", formatDate(r.expires))} />
                                    : <Chip size="small" color={r && !noKeys ? "warning" : "default"} variant="outlined" label={L.not_reviewed} />}
                            </Box>
                            {r?.status === "unsigned" && r.allowed === "named" && (
                                <Typography variant="caption" color="text.secondary">{L.allowed_named.replace("{reason}", L.reasons[r.reason] ?? r.reason)}</Typography>
                            )}
                            {!r && <Typography variant="caption" color="text.secondary">{L.unknown}</Typography>}
                            {p.bundle && <Typography variant="caption" color="text.secondary">{L.bundle.replace("{name}", p.bundleName ? Localized(p.bundleName, locale) || p.bundle : p.bundle)}</Typography>}
                        </Box>
                    )
                })}
                {noKeys && <Typography variant="caption" color="text.secondary">{L.allowed_no_keys}</Typography>}
            </Box>
        </Alert>
    )
}
