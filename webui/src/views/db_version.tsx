import { GuideRefLink } from "@_components/guide"
import { Page } from "@_components/page"
import LanguageSelector from "@_components/languageSelector"
import { useDbVersionLocale } from "@_src/locales/helper"
import { Box, Button, Stack, Typography } from "@mui/material"

// Screen shown when the DB version does not match the api (api gateway 503). It only tells the administrator what is wrong.

/** Body of the 503 returned by the api DbVersionGateway (api/src/gateway/db_version.ts) */
export type DbVersionGatewayError = {
    reason: "db_version_uninitialized" | "db_version_outdated" | "db_version_too_new" | "db_version_incomplete"
    /** su_user_upgrade: the version is old in a setup that separates the admin user from the app user (it is not upgraded at startup; the administrator upgrades it with the --su-user CLI) */
    message?: { db: string | null, api: string | null, su_user_upgrade?: boolean }
    /** Guide location (e.g. "existing-db#5.1"; shared/helpers/guide_refs.ts; the screen looks it up from the same table in code) */
    guide?: string
}

/** Upgrade command for the separated setup. This screen comes from an api 503, so the command runs in the api container. */
const SU_USER_UPGRADE_COMMAND = "docker compose run --rm api node migrate.js --su-user {suUser}"

/**
 * Screen shown when the DB version does not match this api.
 * Users can do nothing about it, so it shows only what to tell the administrator (the reason and both versions).
 * The api re-checks every 10 seconds, so once the administrator fixes it, a reload brings the app back.
 */
const DbVersionView = ({ error }: { error: DbVersionGatewayError }) => {
    const L = useDbVersionLocale()
    const suUserUpgrade = error.reason === "db_version_outdated" && !!error.message?.su_user_upgrade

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
                <Stack spacing={3} sx={{ width: "100%", maxWidth: 480, textAlign: "center" }}>
                    <Typography variant="h5" sx={{ fontWeight: 800 }}>{L.title}</Typography>
                    <Typography variant="body1" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>
                        {suUserUpgrade ? L.suUserUpgrade : (L.reasons[error.reason] ?? error.reason)}
                    </Typography>
                    {suUserUpgrade && (
                        <Box
                            component="code"
                            sx={{ display: "block", p: 1.5, borderRadius: 1, bgcolor: "action.hover", fontFamily: "monospace", fontSize: 13, textAlign: "left", overflowWrap: "anywhere" }}
                        >
                            {SU_USER_UPGRADE_COMMAND.replace("{suUser}", L.suUserPlaceholder)}
                        </Box>
                    )}
                    <Box><GuideRefLink code={suUserUpgrade ? "DB_VERSION_SU_USER_UPGRADE" : error.reason} /></Box>
                    <Typography variant="body2" color="text.secondary">
                        {L.versions.replace("{db}", error.message?.db ?? "-").replace("{api}", error.message?.api ?? "-")}
                    </Typography>
                    <Box>
                        <Button variant="contained" onClick={() => window.location.reload()}>{L.reload}</Button>
                    </Box>
                </Stack>
            </Box>
        </Page>
    )
}

export default DbVersionView
