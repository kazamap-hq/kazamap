import { PasswordInput } from "@_components/forms"
import { WithHelp } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Checkbox, FormControlLabel, Switch, Typography } from "@mui/material"
import _ from "ansuko"
import { GENERATE_PASSWORD, GeneratePassword, IsValidAdminPassword } from "kazamap-shared/setup/connection"
import { EffectiveOwnerRole, IsSeparatedUser } from "kazamap-shared/setup/owner_role"
import type { AnyObject } from "kazamap-shared/types"
import { AppUserFields } from "./db_connection"

// Fields of the bundled DB. The admin user (kazamap) is only shown by name and cannot be changed.
// The initial password is a well-known value, so it is changed by default (su_new_password; when empty, the GENERATE_PASSWORD marker is used and the API generates it at run time).
// Separating the app user is optional (not separated by default: kazamap itself is the app user).
// When not separated there is no password (it is the same role, so NormalizeDbConfig of the API uses su_new_password or su_password as the app user password)

const styles = {
    group: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
    field: {
        maxWidth: 420,
    },
} satisfies StyleSet

/** Default name of the app user when separated */
const DEFAULT_APP_USER = "kazamap_app"

interface Props {
    value: AnyObject
    base: AnyObject
    onChange: (patch: AnyObject) => void
    onReplace: (value: AnyObject) => void
    onGenerated?: (path: string) => void
    showErrors?: boolean
}

/** Values when separated. If the schema is public it becomes kazamap, and if the default owner role (same name as the schema) equals the admin user it becomes <schema>_owner (also when switching to strict mode; see db_strict.tsx) */
export const SeparatedDbValue = (value: AnyObject): AnyObject => {
    const schema = String(value.system_schema ?? "public").toLowerCase() === "public" ? "kazamap" : String(value.system_schema)
    const next: AnyObject = { ...value, user: DEFAULT_APP_USER, password: GeneratePassword(), system_schema: schema }
    return EffectiveOwnerRole(next, "public") === value.su_user ? { ...next, system_role: `${schema}_owner` } : next
}

const BuiltinDbFields = ({ value, base, onChange, onReplace, onGenerated, showErrors }: Props) => {

    const { customize: { db: L } } = useSetupLocale()

    const changing = !_.isNil(value.su_new_password)
    const generating = value.su_new_password === GENERATE_PASSWORD
    const newPassword = generating ? "" : String(value.su_new_password ?? "")
    const invalidPassword = changing && !generating && !IsValidAdminPassword(newPassword)
    const separated = IsSeparatedUser(value)
    // When the setup creates the roles in strict mode, separating is fixed (the connection user must not be the superuser admin user)
    const separateLocked = value.sql_mode === "strict" && separated

    const onToggleChange = (on: boolean) => onReplace(on ? { ...value, su_new_password: GENERATE_PASSWORD } : _.omit(value, ["su_new_password"]))

    const onToggleSeparate = (on: boolean) => {
        if (on) {
            onReplace(SeparatedDbValue(value))
            onGenerated?.("password")
            return
        }
        // Back to not separated: the app user is the admin user (no password). The schema and owner role go back to the defaults
        onReplace({ ..._.omit(value, ["password", "system_role", "system_schema"]), user: value.su_user, ..._.pick(base, ["system_schema", "system_role"]) })
    }

    return (
        <>
            <Box style={styles.group}>
                <WithHelp id="settings.db" label={L.builtin.admin.title} text={L.builtin.admin.description.replace("{user}", String(value.su_user ?? ""))}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.builtin.admin.title}</Typography>
                </WithHelp>
                <FormControlLabel
                    control={<Switch checked={changing} onChange={(_e, on) => onToggleChange(on)} />}
                    label={L.builtin.admin.change}
                />
                {changing ? (
                    <Box style={styles.field}>
                        <PasswordInput
                            size="small"
                            fullWidth
                            label={L.builtin.admin.password}
                            value={newPassword}
                            // Emptying means it is generated at run time (back to the marker)
                            onChange={e => onChange({ su_new_password: e.target.value === "" ? GENERATE_PASSWORD : e.target.value })}
                            error={invalidPassword}
                            helperText={invalidPassword ? L.builtin.admin.invalid : L.builtin.admin.hint}
                            autoComplete="new-password"
                        />
                    </Box>
                ) : (
                    <Alert severity="warning">{L.builtin.admin.keep_initial_warning}</Alert>
                )}
            </Box>

            <Box style={styles.group}>
                <WithHelp
                    id="settings.db"
                    label={L.app_user.title}
                    text={separated
                        ? L.builtin.app_user.separated_note
                            .replace("{schema}", String(value.system_schema ?? ""))
                            .replace("{role}", EffectiveOwnerRole(value, "public") ?? "-")
                        : L.builtin.app_user.same_note.replace("{user}", String(value.su_user ?? ""))}
                >
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.app_user.title}</Typography>
                </WithHelp>
                <FormControlLabel
                    control={<Checkbox size="small" checked={separated} disabled={separateLocked} onChange={(_e, on) => onToggleSeparate(on)} />}
                    label={<Typography variant="body2">{L.builtin.app_user.separate}</Typography>}
                />
                {separateLocked && <Typography variant="caption" color="text.secondary">{L.builtin.app_user.strict_locked}</Typography>}
                {separated
                    ? <AppUserFields value={value} onChange={onChange} onGenerated={onGenerated} showErrors={showErrors} />
                    // The admin user of the bundled DB is a superuser (a minimal safeguard)
                    : <Alert severity="info">{L.builtin.app_user.superuser_note}</Alert>}
            </Box>
        </>
    )
}

export default BuiltinDbFields
