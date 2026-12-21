import { getDialog } from "@_components/useDialog"
import { AppDataContext } from "@_src/data"
import UseApiManager from "@_manager/api"
import { useUsersLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { KazamapGrid, type GridRowAction, type KazamapColumnDef, type KazamapGridPlugin } from "@kazamap/grid"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Chip, IconButton, LinearProgress, Menu, MenuItem, Switch, Tooltip, Typography } from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { UserRole } from "kazamap-shared/types/auth"
import type { AuthRoles } from "kazamap-shared/types/auth_role"
import { ACCESS_ROLES } from "kazamap-shared/types/queries"
import type { ExportGrantRequest, GetUsersResult, PasswordLinkResult, SetSqlWriteRequest, SetUserDisabledRequest, SetUserRoleRequest, UserListItem, GetPgRolesResult } from "kazamap-shared/types/users"
import { useContext, useMemo, useState } from "react"
import { StashAiChatBeforeReload, StopAiChat } from "../ai/chat_api"
import { ApiKeysDialog } from "../api_keys"
import { FormatDateTime, useUsersApi } from "./api"
import { InviteDialog, LinkDialog, TempPasswordDialog, type IssuedLink, type IssuedTempPassword } from "./invite_dialog"
import { PgRolesDialog } from "./pg_roles_dialog"
import { ListSeparator } from "@_locales/punct"
import { AUTH_ROLES_KEY } from "../auth_roles"

// User management (admin only). Opened from the account menu.
//   List (GET /users), invite (POST /users), reissue invitation and reset links (POST /users/:uid/password_link), cancel invitation (DELETE /users/:uid).
//   Grant and revoke export (PUT /users/:uid/export_grant; the column appears only when export.access in app.yaml is granted).
//   Allowed roles (pg_roles) and the default role (PUT /users/:uid/pg_roles).
//   Query tab write permission (PUT /users/:uid/sql_write; always on for admins; with sql_write_access: none and in strict mode the switch
//   is disabled with the reason).
//   Disable and enable users (PUT /users/:uid/disabled; not on your own row or local-admin; disabled users get no invitation or reset links).
//   Users can be created only with type: password. Deleting users who have set a password does not exist yet.
// SECURITY (authorization): every action here is enforced by the api (admin only); the screen only hides what does not apply.

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
    },
    header: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.5rem",
        minHeight: "44px",
    },
    body: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        padding: "1rem",
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
    },
    // The list fills the remaining height and scrolls inside (a few rows stay visible on small screens)
    grid: {
        flex: 1,
        minHeight: "240px",
    },
} satisfies StyleSet

type RowMenu = { anchor: HTMLElement, user: UserListItem }

// The status column is a list (the filter matches rows containing any chosen status), but it is drawn by the column cell (chips).
// The grid uses the dataType plugin's renderer before the column cell, so this table hands list rendering back to cell
// (filtering and width calculation stay core-list).
const GRID_PLUGINS: KazamapGridPlugin[] = [{ name: "users-state-cell", dataTypes: ["list"], renderCell: ctx => ctx.renderDefault() }]

export const UsersView = ({ onClose }: { onClose: () => void }) => {
    const L = useUsersLocale()
    const { GetFirst } = UseApiManager()
    const call = useUsersApi()
    const users = useQuery({
        queryKey: ["users"],
        queryFn: () => GetFirst<GetUsersResult>("users").then(r => r ?? null),
    })
    const data = users.data
    // Whether the role for auto-created users (new_user in auth.yaml) is usable. Same key as the pg_roles dialog
    const pgRoles = useQuery({
        queryKey: ["users", "pg_roles"],
        queryFn: () => GetFirst<GetPgRolesResult>("users/pg_roles").then(r => r ?? null),
    })
    const newUser = pgRoles.data?.new_user
    const queryClient = useQueryClient()
    const { state: appState } = useContext(AppDataContext)
    const selfUid = appState.user?.uid
    const [inviting, setInviting] = useState(false)
    const [link, setLink] = useState<IssuedLink | null>(null)
    const [temp, setTemp] = useState<IssuedTempPassword | null>(null)
    const [menu, setMenu] = useState<RowMenu | null>(null)
    const [notice, setNotice] = useState<{ severity: "success" | "error", text: string } | null>(null)
    // Owner of the API keys being viewed (admins can only view and revoke).
    // The owner is kept while closing, so the dialog does not switch to your own keys during the close animation.
    const [apiKeysOf, setApiKeysOf] = useState<{ uid: string, name: string } | null>(null)
    const [apiKeysOpen, setApiKeysOpen] = useState(false)
    // User whose allowed roles are being changed
    const [rolesOf, setRolesOf] = useState<UserListItem | null>(null)

    const errorText = (reason: string) => L.errors[reason as keyof typeof L.errors] ?? L.errors.system_error

    const issueLink = async (user: UserListItem, send: boolean) => {
        setMenu(null)
        setNotice(null)
        const res = await call<PasswordLinkResult>("post", `users/${user.uid}/password_link`, { send })
        if (!res.ok) {
            setNotice({ severity: "error", text: errorText(res.reason) })
            return
        }
        const purpose = ["invited", "invite_expired"].includes(user.state) ? "invite" : "reset"
        if (res.data.sent) {
            setNotice({ severity: "success", text: L.sent.replace("{email}", user.email ?? "") })
        } else {
            setLink({ purpose, url: res.data.url, expires_at: res.data.expires_at })
        }
        void users.refetch()
    }

    const cancelInvite = async (user: UserListItem) => {
        setMenu(null)
        setNotice(null)
        const name = user.display_name || user.email || user.uid
        if (!await getDialog().confirm(L.cancel_confirm.replace("{name}", name), { okLabel: L.cancel_ok, okProps: { color: "error" } })) { return }
        const res = await call("delete", `users/${user.uid}`)
        if (!res.ok) { setNotice({ severity: "error", text: errorText(res.reason) }) }
        void users.refetch()
    }

    // Deletes the decryption key of the user's personal AI key (DELETE /users/:uid/ai_user_key). Keys stored on any device stop working
    const forgetAiKey = async (user: UserListItem) => {
        setMenu(null)
        setNotice(null)
        const name = user.display_name || user.email || user.uid
        if (!await getDialog().confirm(L.forget_ai_key_confirm.replace("{name}", name), { okLabel: L.forget_ai_key_ok, okProps: { color: "error" } })) { return }
        const res = await call<{ deleted: boolean }>("delete", `users/${user.uid}/ai_user_key`)
        setNotice(res.ok
            ? { severity: "success", text: (res.data.deleted ? L.forget_ai_key_done : L.forget_ai_key_none).replace("{name}", name) }
            : { severity: "error", text: errorText(res.reason) })
    }

    // Changes role between admin and user (PUT /users/:uid/role). Privileges change a lot, so confirm first
    const setRole = async (user: UserListItem, role: SetUserRoleRequest["role"]) => {
        setMenu(null)
        setNotice(null)
        const name = user.display_name || user.email || user.uid
        if (!await getDialog().confirm(L.role_confirm[role].replace("{name}", name), { okLabel: L.role_ok[role] })) { return }
        const res = await call("put", `users/${user.uid}/role`, { role } satisfies SetUserRoleRequest)
        setNotice(res.ok
            ? { severity: "success", text: L.role_done[role].replace("{name}", name) }
            : { severity: "error", text: errorText(res.reason) })
        void users.refetch()
    }

    // Disable / enable (PUT /users/:uid/disabled). Both confirm first (enabling restores the privileges the user had when disabled)
    const setDisabled = async (user: UserListItem, disabled: boolean) => {
        setMenu(null)
        setNotice(null)
        const name = user.display_name || user.email || user.uid
        const ok = await getDialog().confirm(
            (disabled ? L.disable_confirm : L.enable_confirm).replace("{name}", name),
            disabled ? { okLabel: L.disable_ok, okProps: { color: "error" } } : { okLabel: L.enable_ok },
        )
        if (!ok) { return }
        const res = await call("put", `users/${user.uid}/disabled`, { disabled } satisfies SetUserDisabledRequest)
        setNotice(res.ok
            ? { severity: "success", text: (disabled ? L.disable_done : L.enable_done).replace("{name}", name) }
            : { severity: "error", text: errorText(res.reason) })
        void users.refetch()
    }

    // Export permissions (seed and PMTiles = export; data export = data_export). The user's toggle is disabled while changing
    const [granting, setGranting] = useState<string | null>(null)
    const exportGrantable = data?.export_access === "granted"
    const dataExportGrantable = data?.data_export_access === "granted"
    const setExportGrant = async (user: UserListItem, granted: boolean, kind: "export" | "data_export" = "export") => {
        setNotice(null)
        setGranting(`${kind}:${user.uid}`)
        const res = await call("put", `users/${user.uid}/${kind}_grant`, { granted } satisfies ExportGrantRequest)
        const name = user.display_name || user.email || user.uid
        const done = kind === "data_export" ? (granted ? L.data_export_grant_done : L.data_export_revoke_done) : (granted ? L.export_grant_done : L.export_revoke_done)
        setNotice(res.ok
            ? { severity: "success", text: done.replace("{name}", name) }
            : { severity: "error", text: errorText(res.reason) })
        await users.refetch()
        setGranting(null)
    }

    // Query tab write permission. Where it has no effect (none, strict mode) the switch is disabled with the reason
    const [sqlWriting, setSqlWriting] = useState<string | null>(null)
    const sqlWriteOff = data?.sql_mode === "strict" ? L.sql_write_off_strict : data?.sql_write_access === "none" ? L.sql_write_off_none : null
    const setSqlWrite = async (user: UserListItem, enabled: boolean) => {
        setNotice(null)
        setSqlWriting(user.uid)
        const res = await call("put", `users/${user.uid}/sql_write`, { enabled } satisfies SetSqlWriteRequest)
        const name = user.display_name || user.email || user.uid
        setNotice(res.ok
            ? { severity: "success", text: (enabled ? L.sql_write_done : L.sql_write_revoke_done).replace("{name}", name) }
            : { severity: "error", text: errorText(res.reason) })
        await users.refetch()
        setSqlWriting(null)
    }

    // Password and invitation actions exist only for password users with type: password (API keys exist for everyone)
    const hasPasswordActions = (u: UserListItem) => !!data?.password_auth && u.kind === "password"
    const menuUser = menu?.user

    // Row actions. The same items appear in the grid row context menu and the "..." menu at the row's right end
    const invited = (u: UserListItem) => hasPasswordActions(u) && ["invited", "invite_expired"].includes(u.state)
    const settled = (u: UserListItem) => hasPasswordActions(u) && ["active", "password_change_required"].includes(u.state)
    const noMail = (u: UserListItem) => !data?.mail || !u.email
    // Disabled users get no links (invitation, reset): they could not sign in after setting a password. Other actions stay so things can be set up before enabling
    const disabledUser = (u: UserListItem) => !!u.disabled_at
    // For your own row and local-admin the api returns 403 for both disable and enable
    const disablable = (u: UserListItem) => u.uid !== selfUid && u.kind !== "local-admin"
    const rowActions: GridRowAction<UserListItem>[] = [
        { id: "reinvite_send", label: L.actions.reinvite_send, menuOnly: true, hidden: u => !invited(u) || disabledUser(u), disabled: noMail, onClick: u => void issueLink(u, true) },
        { id: "reinvite_copy", label: L.actions.reinvite_copy, menuOnly: true, hidden: u => !invited(u) || disabledUser(u), onClick: u => void issueLink(u, false) },
        { id: "cancel_invite", label: L.actions.cancel_invite, menuOnly: true, danger: true, hidden: u => !invited(u), onClick: u => void cancelInvite(u) },
        { id: "reset_send", label: L.actions.reset_send, menuOnly: true, hidden: u => !settled(u) || disabledUser(u), disabled: noMail, onClick: u => void issueLink(u, true) },
        { id: "reset_copy", label: L.actions.reset_copy, menuOnly: true, hidden: u => !settled(u) || disabledUser(u), onClick: u => void issueLink(u, false) },
        { id: "pg_roles", label: L.actions.pg_roles, menuOnly: true, onClick: u => setRolesOf(u) },
        // The local-admin row is always admin (the api returns 400 too)
        { id: "make_admin", label: L.actions.make_admin, menuOnly: true, hidden: u => u.kind === "local-admin" || u.role !== "user", onClick: u => void setRole(u, "admin") },
        { id: "make_user", label: L.actions.make_user, menuOnly: true, hidden: u => u.kind === "local-admin" || u.role !== "admin", onClick: u => void setRole(u, "user") },
        // Invited users have not signed in yet (no key)
        { id: "forget_ai_key", label: L.actions.forget_ai_key, menuOnly: true, danger: true, hidden: u => invited(u), onClick: u => void forgetAiKey(u) },
        {
            id: "api_keys", label: L.actions.api_keys, menuOnly: true,
            onClick: u => {
                setApiKeysOf({ uid: u.uid, name: u.display_name || u.email || u.uid })
                setApiKeysOpen(true)
            },
        },
        { id: "disable", label: L.actions.disable, menuOnly: true, danger: true, hidden: u => !disablable(u) || disabledUser(u), onClick: u => void setDisabled(u, true) },
        { id: "enable", label: L.actions.enable, menuOnly: true, hidden: u => !disablable(u) || !disabledUser(u), onClick: u => void setDisabled(u, false) },
    ]

    const sqlAccess = data?.sql_access
    const columns = useMemo<KazamapColumnDef<UserListItem>[]>(() => {
        /** Why the switch is disabled for this user. Users whose role cannot use the query tab (sql_access) just get "No permission" */
        const sqlWriteOffOf = (role: UserRole) =>
            sqlWriteOff ?? (sqlAccess && !ACCESS_ROLES[sqlAccess].includes(role) ? L.sql_write_off_no_access : null)
        const stateChip = (u: UserListItem) => {
            if (u.state === "invited") {
                return <Chip size="small" color="info" label={L.states.invited.replace("{date}", u.invite_expires_at ? FormatDateTime(u.invite_expires_at) : "")} />
            }
            if (u.state === "invite_expired") { return <Chip size="small" color="warning" label={L.states.invite_expired} /> }
            if (u.state === "password_change_required") { return <Chip size="small" color="info" variant="outlined" label={L.states.password_change_required} /> }
            return <Chip size="small" variant="outlined" label={L.states.active} />
        }
        // Filter values (translated text; invited without the date). Disabled users have both "Disabled" and their original status (either filter keeps them)
        const stateValues = (u: UserListItem) => [
            ...(u.disabled_at ? [L.states.disabled] : []),
            u.state === "invited" ? L.states.invited_plain : L.states[u.state],
        ]
        // Disabled users get "Disabled" first. Invited users can be disabled too, so the original status stays next to it
        const stateLabel = (u: UserListItem) => !u.disabled_at ? stateChip(u) : (
            <Box sx={{ display: "flex", gap: 0.5, flexWrap: "wrap" }}>
                <Tooltip title={L.disabled_hint.replace("{date}", FormatDateTime(u.disabled_at))}>
                    <Chip size="small" color="error" label={L.states.disabled} />
                </Tooltip>
                {stateChip(u)}
            </Box>
        )
        const roleLabels = Object.values(L.roles)
        const kindLabels = Object.values(L.kinds)
        return [
            // Email under the name (the filter matches either)
            {
                id: "name", accessorFn: u => [u.display_name, u.email].filter(Boolean).join(" "), header: `${L.columns.name} / ${L.columns.email}`, size: 240,
                floatingFilter: { operator: "contains" },
                // Disabled users' names are dimmed (visible at a glance in the list)
                cell: ({ row }) => row.original.disabled_at
                    ? <Box component="span" sx={{ color: "text.disabled" }}>{row.original.display_name}</Box>
                    : row.original.display_name,
                secondary: u => u.email,
            },
            { id: "role", accessorFn: u => L.roles[u.role] ?? u.role, header: L.columns.role, size: 110, dataType: "enum", options: roleLabels },
            {
                id: "pg_role", accessorFn: u => u.pg_roles.join(", "), header: L.columns.pg_role, size: 220, wrap: true,
                floatingFilter: { operator: "contains" },
                cell: ({ row }) => {
                    const u = row.original
                    return (
                        <>
                            {/* Allowed roles. The default role is bold */}
                            {u.pg_roles.map((r, i) => (
                                <span key={r}>{i > 0 && ", "}{r === u.pg_role ? <b>{r}</b> : r}</span>
                            ))}
                            {u.pg_role_missing && (
                                <Tooltip title={L.pg_role_missing_hint} slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}>
                                    <Chip size="small" color="error" variant="outlined" label={L.pg_role_missing} sx={{ ml: 1 }} />
                                </Tooltip>
                            )}
                        </>
                    )
                },
            },
            { id: "kind", accessorFn: u => L.kinds[u.kind], header: L.columns.kind, size: 120, dataType: "enum", options: kindLabels },
            { id: "state", accessorFn: stateValues, header: L.columns.state, size: 200, dataType: "list", cell: ({ row }) => stateLabel(row.original) },
            {
                id: "created_at", accessorFn: u => u.created_at, header: L.columns.created_at, size: 140, floatingFilter: false,
                cell: ({ row }) => FormatDateTime(row.original.created_at),
            },
            ...(exportGrantable ? [{
                id: "export_granted", accessorFn: u => u.role === "admin" || u.export_granted, size: 110, floatingFilter: false,
                header: () => <Tooltip title={L.export_granted_hint}><span>{L.columns.export_granted}</span></Tooltip>,
                cell: ({ row }) => {
                    const u = row.original
                    // Admins can always export (CanExport), so no toggle. Guests get none either: a grant would have no effect (grants apply to user only)
                    return u.role === "admin"
                        ? <Tooltip title={L.export_granted_admin}><span><Switch size="small" checked disabled /></span></Tooltip>
                        : ["guest"].includes(u.role) ? null : (
                            <Switch
                                size="small"
                                checked={u.export_granted}
                                disabled={granting === `export:${u.uid}`}
                                onChange={e => void setExportGrant(u, e.target.checked)}
                                slotProps={{ input: { "aria-label": L.columns.export_granted } }}
                            />
                        )
                },
            } satisfies KazamapColumnDef<UserListItem>] : []),
            ...(dataExportGrantable ? [{
                id: "data_export_granted", accessorFn: u => u.role === "admin" || u.data_export_granted, size: 130, floatingFilter: false,
                header: () => <Tooltip title={L.data_export_granted_hint}><span>{L.columns.data_export_granted}</span></Tooltip>,
                cell: ({ row }) => {
                    const u = row.original
                    // Admins can always export data (CanDataExport). Guests get no toggle: a grant would have no effect (user only; same as tile export)
                    return u.role === "admin"
                        ? <Tooltip title={L.export_granted_admin}><span><Switch size="small" checked disabled /></span></Tooltip>
                        : ["guest"].includes(u.role) ? null : (
                            <Switch
                                size="small"
                                checked={u.data_export_granted}
                                disabled={granting === `data_export:${u.uid}`}
                                onChange={e => void setExportGrant(u, e.target.checked, "data_export")}
                                slotProps={{ input: { "aria-label": L.columns.data_export_granted } }}
                            />
                        )
                },
            } satisfies KazamapColumnDef<UserListItem>] : []),
            {
                id: "sql_write", accessorFn: u => u.role === "admin" ? !sqlWriteOffOf(u.role) : u.sql_write, size: 130, floatingFilter: false,
                header: () => <Tooltip title={sqlWriteOff ?? L.sql_write_hint}><span>{L.columns.sql_write}</span></Tooltip>,
                cell: ({ row }) => {
                    const u = row.original
                    // Admins can always write (cannot be changed). Guests cannot use the query tab, so no switch
                    return u.role === "admin"
                        ? <Tooltip title={sqlWriteOffOf(u.role) ?? L.sql_write_admin}><span><Switch size="small" checked={!sqlWriteOffOf(u.role)} disabled /></span></Tooltip>
                        : ["guest"].includes(u.role) ? null : (
                            <Tooltip title={sqlWriteOffOf(u.role) ?? ""}>
                                <span>
                                    <Switch
                                        size="small"
                                        checked={u.sql_write}
                                        disabled={!!sqlWriteOffOf(u.role) || sqlWriting === u.uid}
                                        onChange={e => void setSqlWrite(u, e.target.checked)}
                                        slotProps={{ input: { "aria-label": L.columns.sql_write } }}
                                    />
                                </span>
                            </Tooltip>
                        )
                },
            },
            {
                id: "menu", header: "", size: 48, pinned: "right", enableSorting: false, enableResizing: false, floatingFilter: false, hideInToolPanel: true,
                cellStyle: { padding: 0, textAlign: "center", textOverflow: "clip" },
                cell: ({ row }) => (
                    <IconButton size="small" aria-label={L.actions.menu} onClick={e => setMenu({ anchor: e.currentTarget, user: row.original })}>
                        <Icon.MoreMenu fontSize="small" />
                    </IconButton>
                ),
            },
        ]
        // setExportGrant and setSqlWrite are recreated every render (they only read their arguments and setters)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [L, exportGrantable, dataExportGrantable, sqlWriteOff, sqlAccess, granting, sqlWriting])

    return (
        <Box style={styles.root}>
            <Box style={styles.header} sx={{ borderBottom: 1, borderColor: "divider", bgcolor: "background.paper" }}>
                <Tooltip title={L.back}>
                    <IconButton size="small" onClick={onClose} aria-label={L.back}><Icon.Back fontSize="small" /></IconButton>
                </Tooltip>
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{L.title}</Typography>
                <Box sx={{ flex: 1 }} />
                {data?.password_auth && (
                    <Button size="small" variant="contained" startIcon={<Icon.AddUser />} onClick={() => setInviting(true)}>{L.invite}</Button>
                )}
            </Box>
            {users.isFetching && <LinearProgress />}
            <Box style={styles.body}>
                {users.isError && <Alert severity="error">{L.load_failed}</Alert>}
                {notice && <Alert severity={notice.severity} onClose={() => setNotice(null)}>{notice.text}</Alert>}
                {data && !data.password_auth && <Alert severity="info">{L.not_password}</Alert>}
                {data?.password_auth && !data.mail && <Alert severity="info">{L.no_mail}</Alert>}
                {newUser && (newUser.invalid || newUser.unusable.length > 0) && (
                    <Alert
                        severity="warning"
                        sx={{ whiteSpace: "pre-line" }}
                        action={
                            <Button color="inherit" size="small" sx={{ whiteSpace: "nowrap" }} disabled={pgRoles.isFetching} onClick={() => void pgRoles.refetch()}>
                                {L.new_user.recheck}
                            </Button>
                        }
                    >
                        {newUser.invalid ? L.new_user.invalid : L.new_user.unusable.replace("{names}", newUser.unusable.join(ListSeparator()))}
                    </Alert>
                )}
                {data && (
                    <Box style={styles.grid}>
                        <KazamapGrid
                            mode="entity"
                            data={data.users}
                            columns={columns}
                            getRowId={u => u.uid}
                            rowActions={rowActions}
                            plugins={GRID_PLUGINS}
                            toolbar={false}
                            enableColumnsToolPanel={false}
                            aria-label={L.title}
                        />
                    </Box>
                )}
            </Box>

            <Menu open={!!menu} anchorEl={menu?.anchor} onClose={() => setMenu(null)}>
                {menuUser && rowActions.filter(a => !a.hidden?.(menuUser)).map(a => (
                    <MenuItem
                        key={a.id}
                        disabled={a.disabled?.(menuUser)}
                        sx={a.danger ? { color: "error.main" } : undefined}
                        onClick={() => {
                            setMenu(null)
                            a.onClick(menuUser, menuUser.uid)
                        }}
                    >
                        {a.label}
                    </MenuItem>
                ))}
            </Menu>

            <InviteDialog
                open={inviting}
                mail={!!data?.mail}
                policy={data?.policy ?? null}
                onClose={() => setInviting(false)}
                onChanged={() => void users.refetch()}
                onCreated={({ email, link: issued, temp: issuedTemp, message, severity }) => {
                    void users.refetch()
                    setInviting(false)
                    if (issued) { setLink(issued) } else if (issuedTemp) { setTemp(issuedTemp) } else {
                        setNotice({ severity: severity ?? "success", text: message ?? L.sent.replace("{email}", email) })
                    }
                }}
            />
            <PgRolesDialog
                key={rolesOf?.uid ?? ""}
                user={rolesOf}
                onClose={() => setRolesOf(null)}
                onSaved={name => {
                    setRolesOf(null)
                    setNotice({ severity: "success", text: L.pg_roles.done.replace("{name}", name) })
                    void users.refetch()
                    // Also refetch the current role at the top of the screen and its banner (otherwise your own change shows "No role" until a reload).
                    // If your current role changed (a default role was set, or the current role was removed from the set), the visible
                    // tables and maps change, so the whole page reloads (same as the switcher at the top).
                    const activeRole = () => queryClient.getQueryData<AuthRoles | null>(AUTH_ROLES_KEY)?.active ?? null
                    const before = activeRole()
                    void queryClient.invalidateQueries({ queryKey: AUTH_ROLES_KEY }).then(() => {
                        if (activeRole() !== before) {
                            // If an AI chat is running, wait for its tool batch to finish before leaving
                            void StopAiChat().then(() => {
                                StashAiChatBeforeReload()
                                window.location.reload()
                            })
                        }
                    })
                }}
            />
            <LinkDialog link={link} onClose={() => setLink(null)} />
            <TempPasswordDialog temp={temp} onClose={() => setTemp(null)} />
            {apiKeysOf && <ApiKeysDialog open={apiKeysOpen} owner={apiKeysOf} onClose={() => setApiKeysOpen(false)} />}
        </Box>
    )
}
