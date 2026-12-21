import { WithHelp } from "@_components/help_tip"
import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Accordion,
    AccordionDetails,
    AccordionSummary,
    Alert,
    Autocomplete,
    Box,
    Button,
    Chip,
    CircularProgress,
    FormControl,
    InputLabel,
    MenuItem,
    Select,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import type { ValidNewUserResult } from "kazamap-shared/types/setup"
import { INVITABLE_ROLES, type InvitableRole } from "kazamap-shared/types/users"
import { useEffect, useState } from "react"
import type { SectionFormProps } from "../types"
import { ListSeparator } from "@_locales/punct"

// Role of automatically created users (new_user of auth). Shown below the oidc and firebase forms.
// role is user or admin, pg_roles are typed as names (the DB does not exist yet when setup starts, so candidates cannot be offered), and the default role is one of the set or "none".
// Whether the roles are usable is not checked on save. The system settings check with POST /setup/valid_new_user and warn, and offer "Check again" for when the role was created in the meantime

const styles = {
    details: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
    row: {
        display: "flex",
        gap: "0.75rem",
        flexWrap: "wrap",
        alignItems: "center",
    },
} satisfies StyleSet

/** Current new_user (a value of the wrong shape is shown as the default; the API reports INVALID_NEW_USER before saving) */
const newUserOf = (v: unknown) => {
    const o = (_.isPlainObject(v) ? v : {}) as AnyObject
    const role: InvitableRole = INVITABLE_ROLES.includes(o.role) ? o.role : "user"
    const roles = _.isArray(o.pg_roles) ? (o.pg_roles as unknown[]).filter(_.isString) : _.isString(o.pg_role) ? [o.pg_role] : []
    const defaultRole = _.isString(o.pg_role) && roles.includes(o.pg_role) ? o.pg_role : ""
    return { role, roles, defaultRole }
}

type CheckState =
    | { state: "running", key: string }
    | { state: "done", key: string, result: ValidNewUserResult }
    | { state: "error", key: string }

/** Fields for the role of automatically created users (user or admin, pg_roles and the default role) */
export const NewUserFields = ({ value, onChange, onReplace, mode }: Pick<SectionFormProps, "value" | "onChange" | "onReplace" | "mode">) => {

    const { customize: { auth: { new_user: L } } } = useSetupLocale()
    const { PostFirst } = UseApiManager()
    const { role, roles, defaultRole } = newUserOf(value.new_user)
    const [check, setCheck] = useState<CheckState>()
    // Setup that is just starting has no DB, so nothing is checked (the API also returns DB_NOT_CONFIGURED)
    const canCheck = mode === "settings"
    const key = roles.join("\n")

    /** The default (user, no role) removes the whole new_user (YAML cannot hold undefined, so it is replaced) */
    const set = (next: { role: InvitableRole, roles: string[], defaultRole: string }) => {
        if (next.role === "user" && !next.roles.length) {
            onReplace(_.omit(value, ["new_user"]))
            return
        }
        onChange({
            new_user: {
                role: next.role,
                ...(next.roles.length ? { pg_roles: next.roles } : {}),
                ...(next.defaultRole && next.roles.includes(next.defaultRole) ? { pg_role: next.defaultRole } : {}),
            },
        })
    }

    const runCheck = async (k: string) => {
        setCheck({ state: "running", key: k })
        try {
            const result = await PostFirst<ValidNewUserResult>("setup/valid_new_user", { new_user: { pg_roles: k.split("\n") } })
            setCheck({ state: "done", key: k, result: result ?? { status: "system_error" } })
        } catch {
            setCheck({ state: "error", key: k })
        }
    }

    // Checks again when the roles change (waits while typing)
    useEffect(() => {
        if (!canCheck || !key) { return }
        const tm = setTimeout(() => {
            setCheck({ state: "running", key })
            PostFirst<ValidNewUserResult>("setup/valid_new_user", { new_user: { pg_roles: key.split("\n") } })
                .then(result => setCheck({ state: "done", key, result: result ?? { status: "system_error" } }))
                .catch(() => setCheck({ state: "error", key }))
        }, 500)
        return () => clearTimeout(tm)
    }, [canCheck, key, PostFirst])

    const current = check?.key === key ? check : undefined
    const result = current?.state === "done" ? current.result : undefined
    const unusable = result?.status === true ? result.unusable ?? [] : []
    const summary = role === "user" && !roles.length
        ? L.summary_default
        : [role, roles.length ? roles.join(", ") : L.none].join(ListSeparator())

    return (
        <Accordion variant="outlined" disableGutters>
            <AccordionSummary expandIcon={<Icon.Expand />}>
                <Box>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.title}</Typography>
                    <Typography variant="caption" color={unusable.length ? "warning" : "textSecondary"}>{summary}</Typography>
                </Box>
            </AccordionSummary>
            <AccordionDetails style={styles.details}>
                <Box style={styles.row}>
                    {/* The explanation is in the "?" here (an accordion header is a button, so a "?" cannot be placed in it) */}
                    <WithHelp id="settings.auth" label={L.title} text={L.description}><Typography variant="body2">{L.role}</Typography></WithHelp>
                    <ToggleButtonGroup
                        size="small"
                        exclusive
                        value={role}
                        onChange={(_e, v: InvitableRole | null) => v && set({ role: v, roles, defaultRole })}
                    >
                        <ToggleButton value="user" sx={{ textTransform: "none" }}>{L.role_user}</ToggleButton>
                        <ToggleButton value="admin" sx={{ textTransform: "none" }}>{L.role_admin}</ToggleButton>
                    </ToggleButtonGroup>
                </Box>
                <Autocomplete
                    multiple
                    freeSolo
                    size="small"
                    options={result?.status === true ? result.candidates ?? [] : []}
                    value={roles}
                    onChange={(_e, v) => {
                        const next = _.uniq((v as string[]).map(s => s.trim()).filter(Boolean))
                        set({ role, roles: next, defaultRole: next.includes(defaultRole) ? defaultRole : "" })
                    }}
                    renderValue={(v, getItemProps) => v.map((s, i) => (
                        <Chip size="small" label={s} color={unusable.includes(s) ? "warning" : "default"} {...getItemProps({ index: i })} key={s} />
                    ))}
                    renderInput={p => <TextField {...p} label={L.pg_roles} helperText={L.pg_roles_hint} />}
                />
                <FormControl size="small" disabled={!roles.length}>
                    <InputLabel>{L.pg_role}</InputLabel>
                    <Select label={L.pg_role} value={defaultRole} onChange={e => set({ role, roles, defaultRole: e.target.value })}>
                        <MenuItem value="">{L.none}</MenuItem>
                        {roles.map(r => <MenuItem key={r} value={r}>{r}</MenuItem>)}
                    </Select>
                </FormControl>
                {!roles.length && <Alert severity="info">{L.no_role_hint}</Alert>}
                {!!roles.length && !canCheck && <Alert severity="info">{L.db_not_configured}</Alert>}
                {!!roles.length && canCheck && (
                    <Box style={styles.row}>
                        <Button
                            size="small"
                            variant="outlined"
                            startIcon={current?.state === "running" ? <CircularProgress size={14} /> : <Icon.Reload />}
                            disabled={current?.state === "running"}
                            onClick={() => void runCheck(key)}
                        >
                            {current?.state === "running" ? L.checking : L.check}
                        </Button>
                        {result?.status === true && !unusable.length && <Typography variant="body2" color="success">{L.ok}</Typography>}
                    </Box>
                )}
                {!!unusable.length && <Alert severity="warning">{L.unusable.replace("{names}", unusable.join(ListSeparator()))}</Alert>}
                {result && result.status === "DB_NOT_CONFIGURED" && <Alert severity="info">{L.db_not_configured}</Alert>}
                {(current?.state === "error" || (result && result.status !== true && result.status !== "DB_NOT_CONFIGURED")) && (
                    <Alert severity="warning">{L.check_failed}</Alert>
                )}
            </AccordionDetails>
        </Accordion>
    )
}
