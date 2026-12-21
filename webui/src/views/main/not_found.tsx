import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, IconButton, Tooltip, Typography } from "@mui/material"
import { createLink } from "@tanstack/react-router"
import { useAuthRoles } from "./auth_roles"

// "Not found" screen of the router, with a way back to the table list.

const ButtonLink = createLink(Button)

const styles = {
    root: {
        position: "relative",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "1rem",
        padding: "2rem",
        textAlign: "center",
    },
    back: {
        position: "absolute",
        top: "0.5rem",
        left: "0.5rem",
    },
} satisfies StyleSet

/**
 * Shown when the screen for a URL does not exist, was removed, or is hidden by permissions (these cases are not told apart).
 * For users who may use two or more roles, adds that it may be visible with another role (whether it really is is not checked).
 * onBack is passed only when going back is possible (the user came from inside the app); it shows a back button at the top left.
 * hideOtherRole: for reasons a database role does not change (sql_access of the SQL screen, admin screens): the other-role hint is not shown.
 */
export const NotFoundView = ({ onBack, hideOtherRole }: { onBack?: () => void, hideOtherRole?: boolean }) => {
    const L = useMainLocale().not_found
    const roles = useAuthRoles().data
    return (
        <Box style={styles.root}>
            {onBack && (
                <Tooltip title={L.back}>
                    <IconButton size="small" style={styles.back} onClick={onBack}>
                        <Icon.Back fontSize="small" />
                    </IconButton>
                </Tooltip>
            )}
            <Typography variant="h6">{L.title}</Typography>
            <Typography variant="body2" color="text.secondary">{L.hint}</Typography>
            {!hideOtherRole && roles && roles.roles.length >= 2 && <Typography variant="body2" color="text.secondary">{L.other_role}</Typography>}
            <ButtonLink to="/tables" variant="outlined">{L.to_tables}</ButtonLink>
        </Box>
    )
}
