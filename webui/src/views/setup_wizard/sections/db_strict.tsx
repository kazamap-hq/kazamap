import { PasswordInput } from "@_components/forms"
import { GuideLink } from "@_components/guide"
import { WithHelp } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    Divider,
    IconButton,
    List,
    ListItem,
    ListItemText,
    MenuItem,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import { DEFAULT_CREATE_ROLES, IsCreatableRoleName, LoginRoleNameOf, type CreateRoleAccess, type CreateRoleSpec } from "kazamap-shared/setup/create_roles"
import { IsSeparatedUser } from "kazamap-shared/setup/owner_role"
import type { AnyObject } from "kazamap-shared/types"
import type { InspectStrictResult, InspectStrictRole } from "kazamap-shared/types/setup"
import { useState } from "react"
import { SeparatedDbValue } from "./db_builtin"
import { Paren } from "@_locales/punct"

// Operation mode of the db form (simple / strict).
// - Bundled DB: the table of roles the setup creates (create_roles: name and kind of privileges). In strict mode separating the app user is fixed (db_builtin.tsx).
// - Existing DB: login connections of the roles (roles: pg_role, login role, password). kazamap does not create them. The result of "Check connection" (strict of inspect_db) is shown below.
// In strict mode encryption of settings secrets is fixed on (encryptSwitch in db.tsx). Returning to simple mode removes sql_mode, roles and create_roles

const styles = {
    group: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
    row: {
        display: "flex",
        gap: "0.5rem",
        flexWrap: "wrap",
        alignItems: "flex-start",
    },
    name: {
        flex: "1 1 160px",
        minWidth: 0,
    },
    access: {
        flex: "0 1 220px",
        minWidth: 160,
    },
    sql: {
        margin: 0,
        padding: "0.5rem",
        fontSize: "0.75rem",
        overflowX: "auto",
        whiteSpace: "pre",
        borderRadius: 4,
    },
} satisfies StyleSet

/** Maximum number of roles to create (same as MAX_CREATE_ROLES in shared/setup/create_roles.ts) */
const MAX_ROLES = 20

/** Whether it is strict mode */
export const IsStrictDb = (db: AnyObject | undefined): boolean => db?.sql_mode === "strict"

/**
 * tile_db to send to inspect_db (the destination, connection user and system schema of db in the tile_server section). undefined when the section is absent (the API's db is reused).
 * The API checks whether it is the same DB, and for a different DB it does not look at the tile-server connection user or the cache schema
 */
export const TileDbForInspect = (values: Record<string, AnyObject | undefined> | undefined): AnyObject | undefined => {
    const db = values?.tile_server?.db as AnyObject | undefined
    if (!_.isPlainObject(db)) { return undefined }
    const picked = _.pickBy(_.pick(db, ["host", "port", "database", "user", "system_schema"]), v => !_.isNil(v) && v !== "")
    return _.isEmpty(picked) ? undefined : picked
}

/**
 * Names of the strict mode roles (pg_role). For the bundled DB the names in create_roles; for an existing DB the keys of roles. undefined in simple mode.
 * Candidates for the first admin's roles
 */
export const StrictRoleNamesOf = (db: AnyObject | undefined): string[] | undefined => {
    if (!IsStrictDb(db)) { return undefined }
    if (_.isArray(db?.create_roles)) { return (db.create_roles as AnyObject[]).map(r => r?.pg_role).filter(_.isString) }
    return _.isPlainObject(db?.roles) ? Object.keys(db?.roles as AnyObject) : []
}

/** Default role of the first admin (same as SetupFirstAdminPgRoles of the API: the first write role for create_roles, otherwise the first one) */
export const StrictDefaultRoleOf = (db: AnyObject | undefined): string | undefined => {
    const names = StrictRoleNamesOf(db)
    if (!names?.length) { return undefined }
    const write = _.isArray(db?.create_roles) ? (db.create_roles as AnyObject[]).find(r => r?.access === "write")?.pg_role : undefined
    return _.isString(write) && names.includes(write) ? write : names[0]
}

/**
 * Initial value of roles for an existing DB (role name and login role name; the user enters the password). When switching from the bundled table (create_roles), those names;
 * otherwise a template
 */
const defaultRoles = (createRoles: unknown): AnyObject => {
    const names = _.isArray(createRoles) ? createRoles.map(r => (r as AnyObject)?.pg_role).filter(IsCreatableRoleName) : []
    return Object.fromEntries((names.length ? _.uniq(names) : DEFAULT_CREATE_ROLES.map(r => r.pg_role)).map(n => [n, { user: LoginRoleNameOf(n) }]))
}

/**
 * Value for strict mode. The bundled DB separates the app user and gets the roles table (create_roles); an existing DB gets login connections (roles).
 * separated is true when it separated (it created the app user's password, so it goes into the values to note down)
 */
export const StrictDbValue = (value: AnyObject, external: boolean): { value: AnyObject, separated: boolean } => {
    if (external) {
        return { value: { ..._.omit(value, ["create_roles"]), sql_mode: "strict", roles: _.isPlainObject(value.roles) ? value.roles : defaultRoles(value.create_roles) }, separated: false }
    }
    const separated = !IsSeparatedUser(value)
    const base = separated ? SeparatedDbValue(value) : value
    return {
        value: { ..._.omit(base, ["roles"]), sql_mode: "strict", create_roles: _.isArray(value.create_roles) ? value.create_roles : DEFAULT_CREATE_ROLES.map(r => ({ ...r })) },
        separated,
    }
}

/** Value after returning to simple mode (the app user stays separated) */
export const SimpleDbValue = (value: AnyObject): AnyObject => _.omit(value, ["sql_mode", "roles", "create_roles"])

interface Props {
    value: AnyObject
    external: boolean
    onReplace: (value: AnyObject) => void
    onGenerated?: (path: string) => void
    /** Result of "Check connection" for an existing DB (strict of inspect_db). Only when it was checked with the current value */
    inspect?: InspectStrictResult
    showErrors?: boolean
}

const StrictModeFields = ({ value, external, onReplace, onGenerated, inspect, showErrors }: Props) => {

    const { customize: { db: { strict: L } } } = useSetupLocale()
    const strict = IsStrictDb(value)

    const onChangeMode = (next: "simple" | "strict" | null) => {
        if (!next || (next === "strict") === strict) { return }
        if (next === "simple") {
            onReplace(SimpleDbValue(value))
            return
        }
        const r = StrictDbValue(value, external)
        onReplace(r.value)
        if (r.separated) { onGenerated?.("password") }
    }

    return (
        <Box style={styles.group}>
            <Divider />
            <WithHelp id="settings.db_strict" label={L.title} text={L.help}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.title}</Typography>
            </WithHelp>
            <Box>
                <ToggleButtonGroup size="small" exclusive value={strict ? "strict" : "simple"} onChange={(_e, v) => onChangeMode(v)}>
                    <ToggleButton value="simple">{L.simple}</ToggleButton>
                    <ToggleButton value="strict">{L.strict}</ToggleButton>
                </ToggleButtonGroup>
            </Box>
            {strict && <Typography variant="caption" color="text.secondary">{L.encrypt_notice}</Typography>}
            {strict && (external
                ? <ExternalRoles value={value} onReplace={onReplace} inspect={inspect} showErrors={showErrors} />
                : <BuiltinRoles value={value} onReplace={onReplace} />)}
        </Box>
    )
}

export default StrictModeFields

/**
 * Table of the roles made on the bundled DB (name and kind of privileges; rows can be added and removed).
 * Also used by the switch from simple to strict mode (views/main/system_settings/strict_switch.tsx), where description replaces the explanation
 */
export const BuiltinRoles = ({ value, onReplace, description }: { value: AnyObject, onReplace: (value: AnyObject) => void, description?: string }) => {

    const { customize: { db: { strict: L } } } = useSetupLocale()
    const specs = (_.isArray(value.create_roles) ? value.create_roles : []) as CreateRoleSpec[]
    const names = specs.map(s => s.pg_role)

    const set = (next: CreateRoleSpec[]) => onReplace({ ...value, create_roles: next })
    const onAdd = () => {
        let n = specs.length + 1
        while (names.includes(`role${n}`)) { n++ }
        set([...specs, { pg_role: `role${n}`, access: "read" }])
    }

    return (
        <Box style={styles.group}>
            <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>{description ?? L.builtin.description}</Typography>
            {specs.map((s, i) => {
                const invalid = !IsCreatableRoleName(s.pg_role)
                const duplicated = !invalid && names.indexOf(s.pg_role) !== i
                return (
                    <Box key={i} style={styles.row}>
                        <TextField
                            size="small"
                            label={L.builtin.name}
                            value={s.pg_role}
                            onChange={e => set(specs.map((x, j) => j === i ? { ...x, pg_role: e.target.value } : x))}
                            error={invalid || duplicated}
                            helperText={invalid ? L.builtin.name_invalid : duplicated ? L.builtin.name_duplicated : L.builtin.login.replace("{user}", LoginRoleNameOf(s.pg_role))}
                            style={styles.name}
                        />
                        <TextField
                            size="small"
                            select
                            label={L.builtin.access}
                            value={s.access}
                            onChange={e => set(specs.map((x, j) => j === i ? { ...x, access: e.target.value as CreateRoleAccess } : x))}
                            style={styles.access}
                        >
                            <MenuItem value="read">{L.builtin.access_read}</MenuItem>
                            <MenuItem value="write">{L.builtin.access_write}</MenuItem>
                        </TextField>
                        <Tooltip title={L.remove}>
                            <span>
                                <IconButton aria-label={L.remove} onClick={() => set(specs.filter((_x, j) => j !== i))} disabled={specs.length <= 1}>
                                    <Icon.Delete fontSize="small" />
                                </IconButton>
                            </span>
                        </Tooltip>
                    </Box>
                )
            })}
            <Box>
                <Button size="small" startIcon={<Icon.Add />} onClick={onAdd} disabled={specs.length >= MAX_ROLES}>{L.add}</Button>
            </Box>
        </Box>
    )
}

/** One entry of roles (handled as an array to keep the order, and converted back when written) */
type RoleRow = { pg_role: string, connection: AnyObject }

const rowsOf = (roles: unknown): RoleRow[] => _.isPlainObject(roles)
    ? Object.entries(roles as AnyObject).map(([pg_role, connection]) => ({ pg_role, connection: (_.isPlainObject(connection) ? connection : {}) as AnyObject }))
    : []

/**
 * Login connections of the roles of an existing DB (kazamap does not create them; host and the like are in YAML).
 * Also used by the switch from simple to strict mode: description replaces the explanation, and the inspection result is shown on the review screen, so noInspect hides the guidance below too
 */
export const ExternalRoles = ({ value, onReplace, inspect, showErrors, description, noInspect }: {
    value: AnyObject, onReplace: (value: AnyObject) => void, inspect?: InspectStrictResult, showErrors?: boolean, description?: string, noInspect?: boolean,
}) => {

    const { customize: { db: { strict: L } } } = useSetupLocale()
    const rows = rowsOf(value.roles)
    // Held here while the name is being typed (empty or duplicated names cannot be keys; written once they can be)
    const [editing, setEditing] = useState<{ index: number, name: string }>()

    const set = (next: RoleRow[]) => onReplace({ ...value, roles: Object.fromEntries(next.map(r => [r.pg_role, r.connection])) })
    const setConnection = (i: number, patch: AnyObject) => set(rows.map((r, j) => j === i
        ? { ...r, connection: _.omitBy({ ...r.connection, ...patch }, v => v === "" || _.isNil(v)) }
        : r))
    const onRename = (i: number, name: string) => {
        const taken = rows.some((r, j) => j !== i && r.pg_role === name)
        if (!name || taken) {
            setEditing({ index: i, name })
            return
        }
        setEditing(undefined)
        set(rows.map((r, j) => j === i ? { ...r, pg_role: name } : r))
    }
    const onAdd = () => {
        let n = rows.length + 1
        while (rows.some(r => r.pg_role === `role${n}`)) { n++ }
        set([...rows, { pg_role: `role${n}`, connection: { user: LoginRoleNameOf(`role${n}`) } }])
    }

    return (
        <Box style={styles.group}>
            <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>
                {description ?? L.external.description} <GuideLink guide="existing-db" section="3.3" />
            </Typography>
            {rows.map((r, i) => {
                const name = editing?.index === i ? editing.name : r.pg_role
                const nameError = editing?.index === i ? (editing.name ? L.external.name_duplicated : L.external.name_required) : undefined
                return (
                    <Box key={i} style={styles.row}>
                        <TextField
                            size="small"
                            label={L.external.pg_role}
                            value={name}
                            onChange={e => onRename(i, e.target.value)}
                            onBlur={() => setEditing(undefined)}
                            error={!!nameError}
                            helperText={nameError}
                            style={styles.name}
                        />
                        <TextField
                            size="small"
                            label={L.external.user}
                            value={r.connection.user ?? ""}
                            placeholder={r.pg_role}
                            onChange={e => setConnection(i, { user: e.target.value })}
                            slotProps={{ inputLabel: { shrink: true } }}
                            style={styles.name}
                        />
                        <Box style={styles.name}>
                            <PasswordInput
                                size="small"
                                fullWidth
                                label={L.external.password}
                                value={_.isString(r.connection.password) ? r.connection.password : ""}
                                onChange={e => setConnection(i, { password: e.target.value })}
                                error={showErrors && !r.connection.password}
                                autoComplete="new-password"
                            />
                        </Box>
                        <Tooltip title={L.remove}>
                            <span>
                                <IconButton aria-label={L.remove} onClick={() => set(rows.filter((_x, j) => j !== i))} disabled={rows.length <= 1}>
                                    <Icon.Delete fontSize="small" />
                                </IconButton>
                            </span>
                        </Tooltip>
                    </Box>
                )
            })}
            <Box>
                <Button size="small" startIcon={<Icon.Add />} onClick={onAdd} disabled={rows.length >= MAX_ROLES}>{L.add}</Button>
            </Box>
            {noInspect ? null : inspect
                ? <StrictInspectAlerts result={inspect} appUser={String(value.user ?? "")} />
                : <Typography variant="caption" color="text.secondary">{L.external.test_hint}</Typography>}
        </Box>
    )
}

/** A box that shows SQL and lets the user copy it (kazamap does not run it) */
export const SqlBlock = ({ sql }: { sql: string }) => {
    const { customize: { db: { inspect: IL } } } = useSetupLocale()
    return (
        <Box>
            <Box component="pre" style={styles.sql} sx={{ bgcolor: "action.hover" }}>{sql}</Box>
            <Button size="small" startIcon={<Icon.Copy />} sx={{ mt: 0.5 }} onClick={() => { void navigator.clipboard?.writeText(sql) }}>
                {IL.copy_sql}
            </Button>
        </Box>
    )
}

/**
 * Result of the strict-mode role inspection of an existing DB (strict of inspect_db). It does not block (warnings only).
 * Also used by the review screen (review.tsx)
 */
export const StrictInspectAlerts = ({ result, appUser }: { result: InspectStrictResult, appUser: string }) => {

    const { customize: { db: { strict: { inspect: L } } } } = useSetupLocale()

    /** What one role lacks (null means it cannot be checked = not shown) */
    const issuesOf = (r: InspectStrictRole): string[] => [
        !r.connect ? L.connect : undefined,
        !r.pg_role_exists ? L.pg_role_missing : undefined,
        !r.user_exists ? L.user_missing.replace("{user}", r.user) : undefined,
        r.can_login === false ? L.no_login.replace("{user}", r.user) : undefined,
        r.login_member === false ? L.login_member.replace("{user}", r.user) : undefined,
        r.app_member === false ? L.app_member.replace("{user}", appUser) : undefined,
        r.tile_member === false ? L.tile_member : undefined,
        r.cache === false && result.cache_schema ? L.cache.replace("{schema}", result.cache_schema.name) : undefined,
    ].filter(_.isString)

    return (
        <Box style={styles.group}>
            <List dense disablePadding>
                {result.roles.map(r => {
                    const issues = issuesOf(r)
                    return (
                        <ListItem key={r.pg_role} disableGutters>
                            <ListItemText
                                primary={`${r.pg_role}${Paren(r.user)}`}
                                secondary={issues.length ? issues.join("\n") : L.ok}
                                slotProps={{ secondary: { color: issues.length ? "warning" : "success", sx: { whiteSpace: "pre-line" } } }}
                            />
                        </ListItem>
                    )
                })}
            </List>
            {result.problems.length > 0 && (
                <Alert severity="warning">
                    <Typography variant="body2">{L.problems}</Typography>
                    <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                        {result.problems.map(p => <li key={p}><Typography variant="body2">{p}</Typography></li>)}
                    </Box>
                </Alert>
            )}
            {!result.cache_schema && (
                <Alert severity="info"><Typography variant="body2">{L.tile_other_db}</Typography></Alert>
            )}
            {result.grants.length > 0 && (
                <Alert severity="info" sx={{ "& .MuiAlert-message": { width: "100%", minWidth: 0 } }}>
                    <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>
                        {L.grants}
                        {result.cache_schema && !result.cache_schema.exists && `\n${L.cache_later.replace("{schema}", result.cache_schema.name)}`}
                    </Typography>
                    <SqlBlock sql={result.grants.map(s => `${s};`).join("\n")} />
                </Alert>
            )}
        </Box>
    )
}
