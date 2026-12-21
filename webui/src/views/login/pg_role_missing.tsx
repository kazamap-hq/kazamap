import { AppDataContext } from "@_data/index"
import UseApiManager from "@_manager/api"
import { useLoginLocale } from "@_src/locales/helper"
import { Alert, Button, Card, CardContent, Stack, Typography } from "@mui/material"
import * as Icon from "@_resources/icons"
import { useCallback, useContext } from "react"
import { LoginShell } from "."

/**
 * Screen for users whose assigned pg_role is missing from the database (dropped by a DBA after creation). Shown by app.tsx, never to admins.
 * The api router returns 403 (PG_ROLE_GATEWAY) for everything outside /auth, so the reason is shown instead of other screens.
 * Once the role is recreated, "Check again" reads /auth/me and returns (the 30 s refresh also returns).
 */
const PgRoleMissingView = () => {

    const L = useLoginLocale()
    const C = L.pg_role_missing
    const { updateUser, setUser } = useContext(AppDataContext)
    const { GetFirst, PostFirst } = UseApiManager()

    const onRetry = useCallback(async () => {
        try {
            const me = await GetFirst<{ pgRoleMissing?: boolean }>("auth/me")
            updateUser({ pgRoleMissing: me?.pgRoleMissing === true })
        } catch (e) {
            console.warn("[PgRoleMissing]", "auth/me failed", e)
        }
    }, [GetFirst, updateUser])

    const onLogout = useCallback(async () => {
        try {
            await PostFirst("auth/logout")
        } catch (e) {
            console.warn("[PgRoleMissing]", "logout failed", e)
        }
        setUser(null)
    }, [PostFirst, setUser])

    return (
        <LoginShell subtitle={C.title}>
            <Stack spacing={2} sx={{ width: "100%" }}>
                <Card>
                    <CardContent>
                        <Stack spacing={2}>
                            <Alert severity="error">{C.description}</Alert>
                            <Typography variant="body2" color="text.secondary">{C.hint}</Typography>
                            <Button variant="outlined" startIcon={<Icon.Reload />} onClick={onRetry}>{C.retry}</Button>
                        </Stack>
                    </CardContent>
                </Card>
                <Button variant="text" color="inherit" startIcon={<Icon.Logout />} onClick={onLogout}>{C.logout}</Button>
            </Stack>
        </LoginShell>
    )
}

export default PgRoleMissingView
