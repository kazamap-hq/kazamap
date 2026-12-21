import { PasswordInput } from "@_components/forms"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Button, TextField, Typography } from "@mui/material"
import _ from "ansuko"
import type { DbSwitchCase } from "kazamap-shared/types/setup"
import { DbSslFields } from "@_views/setup_wizard/sections/db_connection"
import { SecretInput } from "@_views/setup_wizard/sections/secret_input"

// Input for the connection change. At first only the connection fields; the admin user fields (and the owner role for a move) appear
// only when the check asks for them (db_switch_su_required and so on), or when the user opens them because the app user cannot connect.

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "1.25rem",
    },
    group: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
    row: {
        display: "flex",
        gap: "0.75rem",
        flexWrap: "wrap",
        alignItems: "flex-start",
    },
    grow: {
        flex: "1 1 220px",
        minWidth: 0,
    },
    port: {
        width: 120,
    },
} satisfies StyleSet

/** Dialog input (password and ssl from GET /setup/current; masked secrets stay masked = current value) */
export interface DbSwitchForm {
    host: string
    port: number | ""
    database: string
    user: string
    password: unknown
    ssl: unknown
    su_user: string
    su_password: string
    system_role: string
}

interface Props {
    value: DbSwitchForm
    /** Stored password (masked; for SecretInput's "keep unchanged") */
    originalPassword: unknown
    onChange: (patch: Partial<DbSwitchForm>) => void
    /** Shows the admin user fields */
    showSu: boolean
    onShowSu: () => void
    /** Case of the last check (the owner role field is only for a move) */
    checkedCase?: DbSwitchCase
    /** Rejection reason of the last check (used for the admin user guidance) */
    lastStatus?: string
    disabled?: boolean
}

export const DbSwitchInput = ({ value, originalPassword, onChange, showSu, onShowSu, checkedCase, lastStatus, disabled }: Props) => {
    const { settings: { db_switch: { input: L } }, customize: { db: LDb } } = useSetupLocale()
    const switching = !!checkedCase && ["new", "other"].includes(checkedCase)

    return (
        <Box style={styles.root}>
            <Typography variant="body2" color="text.secondary">{L.description}</Typography>

            <Box style={styles.group}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{LDb.target.title}</Typography>
                <Box style={styles.row}>
                    <TextField
                        size="small"
                        label={LDb.target.host}
                        value={value.host}
                        onChange={e => onChange({ host: e.target.value })}
                        disabled={disabled}
                        style={styles.grow}
                    />
                    <TextField
                        size="small"
                        type="number"
                        label={LDb.target.port}
                        value={value.port}
                        onChange={e => onChange({ port: e.target.value === "" ? "" : _.toNumber(e.target.value) ?? "" })}
                        disabled={disabled}
                        style={styles.port}
                    />
                    <TextField
                        size="small"
                        label={LDb.target.database}
                        value={value.database}
                        onChange={e => onChange({ database: e.target.value })}
                        disabled={disabled}
                        style={styles.grow}
                    />
                </Box>
            </Box>

            <Box style={styles.group}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.user_title}</Typography>
                <Box style={styles.row}>
                    <TextField
                        size="small"
                        label={L.user}
                        value={value.user}
                        onChange={e => onChange({ user: e.target.value })}
                        disabled={disabled}
                        autoComplete="off"
                        style={styles.grow}
                    />
                    <Box style={styles.grow}>
                        <SecretInput
                            size="small"
                            fullWidth
                            label={L.password}
                            value={value.password}
                            original={originalPassword}
                            onChange={password => onChange({ password })}
                            disabled={disabled}
                            autoComplete="new-password"
                        />
                    </Box>
                </Box>
            </Box>

            <DbSslFields value={{ host: value.host, ssl: value.ssl }} onChange={patch => onChange({ ssl: patch.ssl })} />

            {showSu ? (
                <Box style={styles.group}>
                    <Box>
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.su_title}</Typography>
                        <Typography variant="caption" color="text.secondary">{L.su_description}</Typography>
                    </Box>
                    {["db_switch_su_required"].includes(lastStatus ?? "") && <Alert severity="info">{L.su_needed}</Alert>}
                    <Box style={styles.row}>
                        <TextField
                            size="small"
                            label={L.su_user}
                            value={value.su_user}
                            onChange={e => onChange({ su_user: e.target.value })}
                            disabled={disabled}
                            autoComplete="off"
                            style={styles.grow}
                        />
                        <Box style={styles.grow}>
                            <PasswordInput
                                size="small"
                                fullWidth
                                label={L.su_password}
                                value={value.su_password}
                                onChange={e => onChange({ su_password: e.target.value })}
                                disabled={disabled}
                                autoComplete="new-password"
                            />
                        </Box>
                    </Box>
                    {/* The owner role can be chosen only for a move (the same kazamap keeps its system_role; sending it gives DB_SWITCH_SYSTEM_ROLE_NOT_ALLOWED) */}
                    {switching && (
                        <TextField
                            size="small"
                            label={L.system_role}
                            value={value.system_role}
                            onChange={e => onChange({ system_role: e.target.value })}
                            helperText={checkedCase === "new" ? L.system_role_hint_new : L.system_role_hint_other}
                            disabled={disabled}
                            autoComplete="off"
                        />
                    )}
                </Box>
            ) : ["DB_CONNECT_ERROR"].includes(lastStatus ?? "") && (
                // The app user cannot connect: if it does not exist yet on the target cluster, checking with the admin user can continue as new (the api's prepare)
                <Alert severity="info">
                    <Typography variant="body2">{L.connect_hint}</Typography>
                    <Button color="inherit" size="small" variant="outlined" onClick={onShowSu} disabled={disabled} sx={{ mt: 1 }}>{L.show_su}</Button>
                </Alert>
            )}
        </Box>
    )
}
