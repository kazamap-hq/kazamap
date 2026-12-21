import { WithHelp } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Checkbox, FormControl, FormControlLabel, FormGroup, InputLabel, MenuItem, Select, Typography } from "@mui/material"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import { StrictDefaultRoleOf, StrictRoleNamesOf } from "../db_strict"
import type { SectionFormProps } from "../types"

// Roles the first admin can use (oidc, firebase). Shown in the setup auth form only in strict mode.
// The value is auth.first_admin ({ pg_roles, pg_role }; not written to auth.yaml, but kept in the first-admin marker). When absent, the API uses all roles of the DB
// and the first writable role as the default (SetupFirstAdminPgRoles). Not shown in the system settings (re-issuing the marker copies the roles of the previous marker).
// For an existing DB the screen cannot tell which roles can write, so while untouched the default is "Auto" (the API picks the first role that can write to the import schema from the catalog,
// the same as POST /setup/user).

/** Option value of the default role "Auto" (auth.first_admin is not written = the API chooses) */
const AUTO = "__auto__"

const styles = {
    group: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
} satisfies StyleSet

/** Current auth.first_admin (when absent, all candidates, and the default is StrictDefaultRoleOf) */
const firstAdminOf = (auth: AnyObject, names: string[], fallback: string | undefined) => {
    const o = (_.isPlainObject(auth.first_admin) ? auth.first_admin : undefined) as AnyObject | undefined
    if (!o) { return { roles: names, defaultRole: fallback ?? "" } }
    const roles = _.isArray(o.pg_roles) ? (o.pg_roles as unknown[]).filter((r): r is string => _.isString(r) && names.includes(r)) : names
    const defaultRole = _.isString(o.pg_role) && roles.includes(o.pg_role) ? o.pg_role : ""
    return { roles, defaultRole }
}

/**
 * Drops an auth.first_admin that is unused or stale before sending (index.tsx, review.tsx).
 * Back to simple mode, or not oidc or firebase: removed. Strict with renamed roles: names not among the current candidates are removed, and if all are removed it is removed (back to the API's default = all)
 */
export const DropUnusedFirstAdmin = (values: AnyObject): AnyObject => {
    const auth = values.auth as AnyObject | undefined
    if (!auth || !_.isPlainObject(auth.first_admin)) { return values }
    const names = StrictRoleNamesOf(values.db as AnyObject | undefined)
    const drop = () => ({ ...values, auth: _.omit(auth, ["first_admin"]) })
    if (!names || !["oidc", "firebase"].includes(auth.type as string)) { return drop() }
    const fa = auth.first_admin as AnyObject
    if (!_.isArray(fa.pg_roles)) { return values }
    const kept = (fa.pg_roles as unknown[]).filter((r): r is string => _.isString(r) && names.includes(r))
    if (kept.length === fa.pg_roles.length && (!_.isString(fa.pg_role) || kept.includes(fa.pg_role))) { return values }
    if (fa.pg_roles.length && !kept.length) { return drop() }
    return { ...values, auth: { ...auth, first_admin: { pg_roles: kept, ...(_.isString(fa.pg_role) && kept.includes(fa.pg_role) ? { pg_role: fa.pg_role } : {}) } } }
}

/** Fields to choose the roles the first admin can use and the default role (strict mode only) */
export const FirstAdminRolesFields = ({ value, values, onChange, mode }: Pick<SectionFormProps, "value" | "values" | "onChange" | "mode">) => {

    const { customize: { auth: { first_admin_roles: L } } } = useSetupLocale()
    const db = values?.db
    const names = StrictRoleNamesOf(db)
    if (mode === "settings" || !names) { return null }
    // If the bundled DB makes a writable role, the default is known to be it. Otherwise (an existing DB), "Auto" while untouched
    const hasWrite = _.isArray(db?.create_roles) && (db.create_roles as AnyObject[]).some(r => r?.access === "write")
    const auto = !hasWrite && !_.isPlainObject(value.first_admin)
    const { roles, defaultRole } = firstAdminOf(value, names, StrictDefaultRoleOf(db))
    const reset = () => onChange({ first_admin: undefined })

    const set = (nextRoles: string[], nextDefault: string) => onChange({
        first_admin: {
            pg_roles: names.filter(n => nextRoles.includes(n)),
            ...(nextDefault && nextRoles.includes(nextDefault) ? { pg_role: nextDefault } : {}),
        },
    })

    return (
        <Box style={styles.group}>
            <WithHelp id="settings.db_strict" label={L.title} text={L.help}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.title}</Typography>
            </WithHelp>
            <FormGroup row>
                {names.map(n => (
                    <FormControlLabel
                        key={n}
                        control={<Checkbox size="small" checked={roles.includes(n)} onChange={(_e, on) => {
                            const next = on ? [...roles, n] : roles.filter(r => r !== n)
                            if (auto) {
                                // When the set changes while on "Auto", the default becomes the first one left (if all are restored, it stays "Auto")
                                if (next.length === names.length) { return }
                                set(next, next[0] ?? "")
                                return
                            }
                            set(next, next.includes(defaultRole) ? defaultRole : "")
                        }} />}
                        label={<Typography variant="body2">{n}</Typography>}
                    />
                ))}
            </FormGroup>
            {/* The width follows the selected one (so "Auto (...)" is not cut off; on narrow screens up to the parent's width) */}
            <FormControl size="small" disabled={!roles.length} sx={{ alignSelf: "flex-start", minWidth: 200, maxWidth: "100%" }}>
                <InputLabel>{L.default}</InputLabel>
                <Select label={L.default} value={auto ? AUTO : defaultRole}
                    onChange={e => e.target.value === AUTO ? reset() : set(roles, e.target.value)}>
                    {!hasWrite && <MenuItem value={AUTO}>{L.auto}</MenuItem>}
                    <MenuItem value="">{L.none}</MenuItem>
                    {roles.map(r => <MenuItem key={r} value={r}>{r}</MenuItem>)}
                </Select>
            </FormControl>
            {!roles.length && <Alert severity="warning">{L.no_roles}</Alert>}
        </Box>
    )
}
