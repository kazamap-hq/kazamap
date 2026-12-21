import { useRoleLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Alert, Button, Divider, ListItemIcon, ListItemText, Menu, MenuItem, Tooltip } from "@mui/material"
import { useState } from "react"
import { ListSeparator } from "@_locales/punct"
import { useAuthRoles, useSwitchRole } from "./auth_roles"

// Current role (like USE ROLE in Snowflake). Shows the current role at the top of the screen and switches among the roles the user may use.
// Shown in strict mode (nothing works without a role), when the user may use two or more roles, or when there is a current role
// (so a user running with a single role also sees what they run as). In simple mode with no role, nothing is shown.
// A switch is stored in the session and affects every tab. Visible tables and maps change, so the whole screen is reloaded.

/** Header control showing the current role; opens a menu to switch. Renders nothing when there is nothing to show (see the head of the file). */
export const RoleSwitcher = () => {
    const L = useRoleLocale()
    const roles = useAuthRoles().data
    const switchRole = useSwitchRole()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)

    if (!roles || (!roles.strict && roles.roles.length < 2 && !roles.active)) { return null }

    const choose = async (role: string | null) => {
        setAnchor(null)
        await switchRole(roles, role)
    }

    return (
        <>
            <Tooltip title={roles.strict ? L.hint_strict : L.hint}>
                <Button
                    size="small"
                    color={roles.active ? "inherit" : "warning"}
                    variant={roles.active ? "text" : "outlined"}
                    endIcon={roles.roles.length ? <Icon.DropdownMenu /> : undefined}
                    onClick={e => roles.roles.length && setAnchor(e.currentTarget)}
                    sx={{ textTransform: "none" }}
                    aria-label={L.label}
                >
                    {L.label}: {roles.active ?? L.none}
                </Button>
            </Tooltip>
            <Menu open={!!anchor} anchorEl={anchor} onClose={() => setAnchor(null)}>
                {roles.roles.map(r => (
                    <MenuItem key={r} selected={r === roles.active} onClick={() => void choose(r)}>
                        <ListItemIcon>{r === roles.active && <Icon.Done fontSize="small" />}</ListItemIcon>
                        <ListItemText
                            primary={r}
                            // Roles without a connection (strict mode) are marked so that the user knows before choosing
                            secondary={[r === roles.default ? L.default_mark : "", roles.not_configured_roles?.includes(r) ? L.not_configured_mark : ""].filter(Boolean).join(ListSeparator()) || undefined}
                        />
                    </MenuItem>
                ))}
                {roles.default && roles.active !== roles.default && [
                    <Divider key="d" />,
                    <MenuItem key="default" onClick={() => void choose(null)}>{L.use_default}</MenuItem>,
                ]}
            </Menu>
        </>
    )
}

/**
 * Guidance when tables, maps, SQL and import fail with 403 role_required (the api's required flag: strict mode with no role, or simple mode where
 * the user may use roles but has not chosen one), and in strict mode when the current role has no login connection (not_configured).
 * Renders nothing otherwise.
 */
export const RoleRequiredBanner = ({ admin }: { admin: boolean }) => {
    const L = useRoleLocale()
    const roles = useAuthRoles().data
    // The current role has no login connection (strict mode). If another role has a connection, switching to it works
    if (roles?.not_configured && !roles.required) {
        const text = (admin ? L.not_configured_admin : L.not_configured).replace("{role}", roles.active ?? "")
        const other = roles.roles.some(r => r !== roles.active && !roles.not_configured_roles?.includes(r))
        return <Alert severity="warning" sx={{ borderRadius: 0, whiteSpace: "pre-line" }}>{other ? `${text}\n${L.not_configured_other}` : text}</Alert>
    }
    if (!roles?.required) { return null }
    if (!roles.strict) { return <Alert severity="warning" sx={{ borderRadius: 0 }}>{L.required_unchosen}</Alert> }
    // An admin can assign roles to themselves (the path the first admin must be able to take)
    return <Alert severity="warning" sx={{ borderRadius: 0, whiteSpace: "pre-line" }}>{roles.roles.length ? L.required : admin ? L.required_none_admin : L.required_none}</Alert>
}
