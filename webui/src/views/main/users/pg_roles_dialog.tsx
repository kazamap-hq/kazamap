import UseApiManager from "@_manager/api"
import { useUsersLocale } from "@_src/locales/helper"
import {
    Alert, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControl, FormControlLabel, FormGroup, InputLabel, MenuItem, Select, Typography,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import type { GetPgRolesResult, SetPgRolesRequest, UserListItem } from "kazamap-shared/types/users"
import { useState } from "react"
import { useUsersApi } from "./api"
import { Paren } from "@_locales/punct"

// Allowed roles and the default role of a user. Opened by an admin from the row menu in user management.
// Candidates come from GET /users/pg_roles (in strict mode roles without a login connection cannot be chosen; the api rejects them on
// the same condition). The default role is in the set, or "None".

export const PgRolesDialog = ({ user, onClose, onSaved }: {
    user: UserListItem | null
    onClose: () => void
    onSaved: (name: string) => void
}) => {
    const L = useUsersLocale()
    const { GetFirst } = UseApiManager()
    const call = useUsersApi()
    const candidates = useQuery({
        queryKey: ["users", "pg_roles"],
        queryFn: () => GetFirst<GetPgRolesResult>("users/pg_roles").then(r => r ?? null),
        enabled: !!user,
    })
    // Remounted on every open (by key), so the initial value is the user's current one
    const [roles, setRoles] = useState<string[]>(user?.pg_roles ?? [])
    const [defaultRole, setDefaultRole] = useState<string>(user?.pg_role ?? "")
    const [error, setError] = useState<string | null>(null)
    const [saving, setSaving] = useState(false)
    if (!user) { return null }

    const strict = candidates.data?.sql_mode === "strict"
    const name = user.display_name || user.email || user.uid
    // Current roles missing from the candidates (dropped, or no longer a member of the connection role) are listed so they can be removed
    const options = [
        ...(candidates.data?.roles ?? []),
        ...roles.filter(r => !candidates.data?.roles.some(c => c.name === r)).map(r => ({ name: r, connection: false })),
    ]
    const toggle = (role: string, on: boolean) => {
        const next = on ? [...roles, role] : roles.filter(r => r !== role)
        setRoles(next)
        if (!next.includes(defaultRole)) { setDefaultRole("") }
    }
    const save = async () => {
        setSaving(true)
        setError(null)
        const res = await call("put", `users/${user.uid}/pg_roles`, { pg_roles: roles, pg_role: defaultRole || null } satisfies SetPgRolesRequest)
        setSaving(false)
        if (!res.ok) {
            setError(L.errors[res.reason as keyof typeof L.errors] ?? L.errors.system_error)
            return
        }
        onSaved(name)
    }

    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogTitle>{L.pg_roles.title.replace("{name}", name)}</DialogTitle>
            <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>{L.pg_roles.description}</Typography>
                {strict && <Alert severity="info">{L.pg_roles.strict}</Alert>}
                {error && <Alert severity="error">{error}</Alert>}
                <FormGroup>
                    {options.map(c => (
                        <FormControlLabel
                            key={c.name}
                            control={<Checkbox size="small" checked={roles.includes(c.name)} onChange={e => toggle(c.name, e.target.checked)} />}
                            // In strict mode roles without a connection cannot be added (assigned ones can still be removed)
                            disabled={strict && !c.connection && !roles.includes(c.name)}
                            label={strict && !c.connection ? `${c.name}${Paren(L.pg_roles.no_connection)}` : c.name}
                        />
                    ))}
                </FormGroup>
                <FormControl size="small">
                    <InputLabel>{L.pg_roles.default}</InputLabel>
                    <Select label={L.pg_roles.default} value={defaultRole} onChange={e => setDefaultRole(e.target.value)}>
                        <MenuItem value="">{L.pg_roles.none}</MenuItem>
                        {roles.map(r => <MenuItem key={r} value={r}>{r}</MenuItem>)}
                    </Select>
                </FormControl>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{L.pg_roles.cancel}</Button>
                <Button variant="contained" disabled={saving} onClick={() => void save()}>{L.pg_roles.save}</Button>
            </DialogActions>
        </Dialog>
    )
}
