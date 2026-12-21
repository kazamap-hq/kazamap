import { GuideLink, GuideRefLink } from "@_components/guide"
import { HelpAdornment, HelpTip, WithHelp } from "@_components/help_tip"
import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Accordion,
    AccordionDetails,
    AccordionSummary,
    Alert,
    Box,
    Button,
    CircularProgress,
    Divider,
    FormControlLabel,
    List,
    ListItem,
    ListItemText,
    Switch,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import { EffectiveOwnerRole, IsPublicSchema, IsReservedSchemaName, IsSeparatedUser, IsValidSystemPrefix, SchemaNameTooLong } from "kazamap-shared/setup/owner_role"
import type { InspectDbCandidate, InspectDbResult } from "kazamap-shared/types/setup"
import { useCallback, useState } from "react"
import BuiltinDbFields from "./db_builtin"
import DbConnectionFields, { HasDbConnectionFields } from "./db_connection"
import DataSchemaGrantField from "./db_data_schema"
import StrictModeFields, { IsStrictDb, StrictDbValue, TileDbForInspect } from "./db_strict"
import type { SectionFormProps } from "./types"
import { ListSeparator, Paren } from "@_locales/punct"

// Form of the database (db). The method is chosen first: the bundled DB (default) shows only a summary; an existing DB has connection fields, a connection check, the schema and Details.
// The connection check is POST /setup/valid_db (app user and admin user); if it passes, POST /setup/inspect_db follows (version, PostGIS, privileges, existing schemas)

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
        alignItems: "center",
    },
    grow: {
        flex: "1 1 240px",
        minWidth: 0,
    },
    advanced: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
        gap: "0.75rem",
    },
} satisfies StyleSet

/**
 * Keys replaced by the method (switching to an existing DB empties them, and switching back to the bundled DB restores the defaults; pool_options and others in Details are kept).
 * su_new_password (changing the admin user's password) is for the bundled DB only (the API rejects it for an existing DB)
 */
const CONNECTION_KEYS = ["host", "port", "database", "user", "password", "su_user", "su_password", "su_new_password", "ssl", "system_schema", "system_prefix", "system_role", "grant_data_schema"]
/** Keys that can be changed in the bundled DB fields (the form opens with the bundled fields even when they are changed) */
const BUILTIN_EDITABLE_KEYS = ["user", "password", "su_new_password", "system_schema", "system_role"]

/** Whether the destination was changed from the bundled DB (default). The admin user (su_user) is handled differently for the bundled DB and an existing DB */
export const IsExternalDb = (v: AnyObject, base: AnyObject) => ["host", "port", "database"].some(k => !_.isEqual(v[k], base[k]))

/** Default schema for an existing DB (kazamap_ plus 6 characters; avoids sharing a schema with another instance by default) */
export const GenerateSchemaName = () => {
    const charset = "abcdefghijklmnopqrstuvwxyz0123456789"
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6))
    return `kazamap_${Array.from(bytes, b => charset[b % charset.length]).join("")}`
}

/** Whether a connection key was changed from the default (if so the form opens with the existing DB fields; the keys changeable in the bundled DB fields are not looked at) */
const isConnectionChanged = (v: AnyObject, base: AnyObject) => {
    const keys = CONNECTION_KEYS.filter(k => !BUILTIN_EDITABLE_KEYS.includes(k))
    return !_.isEqual(_.pick(v, keys), _.pick(base, keys))
}

/** Values when switching to an existing DB (the connection keys are emptied and the schema gets a hash; if there is a previous external value it is restored) */
const externalDbValue = (value: AnyObject, external?: AnyObject): AnyObject => ({
    ..._.omit(value, CONNECTION_KEYS),
    ...(external ?? {
        host: "",
        port: 5432,
        database: "",
        su_user: "",
        su_password: "",
        user: "",
        password: "",
        system_schema: GenerateSchemaName(),
    }),
})

/** "I want to use an existing PostgreSQL / PostGIS" of "Choose by purpose". If a connection key is already changed it is kept as is */
export const StartExternalDb = (value: AnyObject, base: AnyObject) => isConnectionChanged(value, base) ? value : externalDbValue(value)

/** "Separate the data users can see per user" of "Choose by purpose". If already strict it is kept as is; the method stays as it is */
export const StartStrictDb = (value: AnyObject, base: AnyObject) => IsStrictDb(value) ? value : StrictDbValue(value, isConnectionChanged(value, base)).value

/** Candidates that cannot be chosen (version too new, stopped midway, unreadable). The set may change in the future, so use includes */
const BLOCKED_STATUSES: InspectDbCandidate["status"][] = ["too_new", "incomplete", "unreadable"]

/** The public candidate cannot be chosen (public must not be used as system_schema; CheckDBConfig of the API rejects it). The guide describes the steps to move it */
const isPublicCandidate = (c: InspectDbCandidate) => IsPublicSchema(c.schema)

type TestState =
    | { state: "running", key: string }
    | { state: "done", key: string, status: true | string, userWillBeCreated?: boolean, inspect?: InspectDbResult }
    | { state: "error", key: string, message: string }

/** The set of values that were checked (when it changes, the result is stale). It includes the strict mode roles and the db of tile-server (they change the strict result of inspect_db) */
const connectionKey = (v: AnyObject, tileDb?: AnyObject) => JSON.stringify([
    _.pick(v, ["host", "port", "database", "user", "password", "su_user", "su_password", "ssl", "system_schema", "sql_mode", "roles"]),
    tileDb ?? null,
])

const DbForm = ({ value, base, values, onChange, onReplace, onGenerated, memory }: SectionFormProps) => {

    const LSetup = useSetupLocale()
    const { customize: { db: L }, progress: { status: statusLabels, error_fallback } } = LSetup
    const { PostFirst } = UseApiManager()

    // Even when the destination equals the bundled one, if the user, schema or the like were changed it opens with the existing DB fields (the bundled fields show only a summary and would hide the changed values)
    const [external, setExternal] = useState(() => isConnectionChanged(value, base))
    // Values of the existing DB from before returning to the bundled one (restored when switched again; kept in the memory of the customize screen so they survive tab changes; same way of writing as the auth form)
    const last = (memory.db ??= {}) as { external?: AnyObject }
    const [showErrors, setShowErrors] = useState(false)
    const [test, setTest] = useState<TestState>()

    const tileDb = TileDbForInspect(values)
    const key = connectionKey(value, tileDb)
    const current = test?.key === key ? test : undefined

    const onChangeMethod = (next: "builtin" | "external" | null) => {
        if (!next || (next === "external") === external) { return }
        // If the method is changed while in strict mode, the value takes that method's shape (bundled: the roles table = create_roles; existing DB: login connections = roles)
        const strict = IsStrictDb(value)
        if (next === "external") {
            const v = externalDbValue(value, last.external)
            onReplace(strict ? StrictDbValue(v, true).value : _.omit(v, ["roles"]))
        } else {
            last.external = { ..._.pick(value, CONNECTION_KEYS), ...(value.roles ? { roles: value.roles } : {}) }
            const v = { ..._.omit(value, [...CONNECTION_KEYS, "roles"]), ..._.pick(base, CONNECTION_KEYS) }
            if (strict) {
                const r = StrictDbValue(v, false)
                onReplace(r.value)
                if (r.separated) { onGenerated?.("password") }
            } else {
                onReplace(v)
            }
        }
        setExternal(next === "external")
        setShowErrors(false)
        setTest(undefined)
    }

    const onTest = useCallback(async () => {
        if (!HasDbConnectionFields(value)) { setShowErrors(true); return }
        const k = connectionKey(value, tileDb)
        setTest({ state: "running", key: k })
        try {
            const validResult = await PostFirst<{ status: true | string, user_will_be_created?: boolean }>("setup/valid_db", value)
            const valid = validResult?.status ?? "system_error"
            const userWillBeCreated = !!validResult?.user_will_be_created
            // If it fails with the app user, it is still read with the admin user when that works (this shows that the user is missing or has no LOGIN). It is not read when the admin user fails
            if (![true, "DB_CONNECT_ERROR"].includes(valid)) {
                setTest({ state: "done", key: k, status: valid })
                return
            }
            const inspect = await PostFirst<{ status: true | string } & InspectDbResult>("setup/inspect_db", { ...value, ...(tileDb ? { tile_db: tileDb } : {}) })
            setTest(inspect?.status === true
                ? { state: "done", key: k, status: valid, userWillBeCreated, inspect: _.omit(inspect, ["status"]) as InspectDbResult }
                : { state: "done", key: k, status: valid === true ? inspect?.status ?? "system_error" : valid })
        } catch (e) {
            setTest({ state: "error", key: k, message: String((e as Error)?.message ?? e) })
        }
    }, [value, tileDb, PostFirst])

    /** Emptying removes the key (optional values in Details) */
    const setOptional = (path: string, raw: string, numeric = false) => {
        const v = numeric ? (raw === "" ? undefined : _.toNumber(raw)) : (raw === "" ? undefined : raw)
        if (v !== undefined && !_.isNil(v)) {
            const [head, ...rest] = path.split(".")
            onChange({ [head]: rest.length ? { ...(value[head] as AnyObject), [rest[0]]: v } : v })
            return
        }
        const next = _.cloneDeep(value)
        _.unset(next, path)
        const [head] = path.split(".")
        if (path.includes(".") && _.isEmpty(next[head])) { delete next[head] }
        onReplace(next)
    }

    const statusText = (code: string) => (statusLabels as AnyObject<string>)[code] ?? error_fallback

    // Placed before the first return (a function called before its declaration makes React Compiler give up on analyzing this component).
    // The explanation of the method is in the "?"
    const methodToggle = () => (
        <Box style={styles.row}>
            <ToggleButtonGroup size="small" exclusive value={external ? "external" : "builtin"} onChange={(_e, v) => onChangeMethod(v)}>
                <ToggleButton value="builtin">{L.method.builtin}</ToggleButton>
                <ToggleButton value="external">{L.method.external}</ToggleButton>
            </ToggleButtonGroup>
            {external
                ? <HelpTip id="settings.db_external" label={L.method.external} text={L.external_description} />
                : <HelpTip id="settings.db" label={L.method.builtin} text={L.builtin_summary.replace("{target}", `${value.host ?? ""}/${value.database ?? ""}`)} />}
        </Box>
    )

    // Encryption of settings secrets (encrypt_secrets of db.yaml). Strict mode (sql_mode: strict) always encrypts, so it is not switchable there.
    // Off is not written (the default)
    const strictMode = value.sql_mode === "strict"
    const encryptOn = strictMode || value.encrypt_secrets === true
    const encryptSwitch = () => (
        <Box style={styles.group}>
            <Divider />
            <WithHelp id="settings.db" label={L.encrypt_secrets.label} text={L.encrypt_secrets.help}>
                <FormControlLabel
                    control={<Switch checked={encryptOn} disabled={strictMode} onChange={(_e, on) => onReplace(on ? { ...value, encrypt_secrets: true } : _.omit(value, ["encrypt_secrets"]))} />}
                    label={L.encrypt_secrets.label}
                    sx={{ mr: 0 }}
                />
            </WithHelp>
            {/* The explanation is in the "?". Only the notes for when it is on (back up the key, cannot be undone) are kept */}
            {encryptOn && (
                <Typography variant="caption" color="text.secondary">
                    {strictMode ? L.encrypt_secrets.strict_notice : L.encrypt_secrets.on_notice}
                </Typography>
            )}
        </Box>
    )

    if (!external) {
        return (
            <Box style={styles.root}>
                {methodToggle()}
                <BuiltinDbFields value={value} base={base} onChange={onChange} onReplace={onReplace} onGenerated={onGenerated} showErrors={showErrors} />
                <StrictModeFields value={value} external={false} onReplace={onReplace} onGenerated={onGenerated} />
                {encryptSwitch()}
            </Box>
        )
    }

    const inspect = current?.state === "done" ? current.inspect : undefined
    const schemaName = String(value.system_schema ?? "")
    const prefix = String(value.system_prefix ?? "")
    const usingCandidate = inspect?.candidates.find(c => c.schema === schemaName && c.prefix === prefix)
    // When the admin user and the app user are separated, the schema owner is system_role (shared/helpers/owner_role.ts).
    // A schema owned by the admin user (e.g. one made in the bundled form) cannot be used separated
    const separated = IsSeparatedUser(value)
    const ownerRole = EffectiveOwnerRole(value, "public")
    const ownedBySu = (owner: string | null | undefined) => separated && owner === value.su_user

    return (
        <Box style={styles.root}>
            {methodToggle()}

            <DbConnectionFields value={value} onChange={onChange} onGenerated={onGenerated} showErrors={showErrors} />

            <Box style={styles.group}>
                <Box style={styles.row}>
                    <Button
                        variant="outlined"
                        startIcon={current?.state === "running" ? <CircularProgress size={16} /> : <Icon.TestConnection />}
                        onClick={onTest}
                        disabled={current?.state === "running"}
                    >
                        {current?.state === "running" ? L.test.running : L.test.button}
                    </Button>
                    {current?.state === "done" && (current.status === true
                        ? <Typography variant="body2" color="success.main" sx={{ display: "flex", alignItems: "center", gap: 0.5 }}><Icon.Success fontSize="small" />{current.userWillBeCreated ? L.test.ok_will_create.replace("{user}", String(value.user ?? "")) : L.test.ok}</Typography>
                        : <Typography variant="body2" color="error" sx={{ display: "flex", alignItems: "center", gap: 0.5, whiteSpace: "pre-line" }}><Icon.Error fontSize="small" />{statusText(current.status)}</Typography>)}
                    {current?.state === "done" && current.status !== true && <GuideRefLink code={current.status} />}
                </Box>
                {showErrors && !HasDbConnectionFields(value) && <Typography variant="caption" color="error">{L.test.required}</Typography>}
                {current?.state === "error" && <Alert severity="warning">{L.test.request_failed.replace("{message}", current.message)}</Alert>}
                {inspect && inspectAlerts(inspect)}
            </Box>

            <Divider />

            <Box style={styles.group}>
                <WithHelp id="settings.db_external" label={L.schema.title} text={L.schema.hint}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.schema.title}</Typography>
                </WithHelp>
                <Box style={styles.row}>
                    <TextField
                        size="small"
                        label={L.schema.label}
                        value={schemaName}
                        onChange={e => onChange({ system_schema: e.target.value })}
                        error={(showErrors && !_.trim(schemaName)) || IsPublicSchema(schemaName) || IsReservedSchemaName(schemaName) || SchemaNameTooLong(schemaName)}
                        helperText={IsPublicSchema(schemaName) ? L.schema.public_not_allowed : IsReservedSchemaName(schemaName) ? L.schema.reserved_not_allowed : SchemaNameTooLong(schemaName) ? L.schema.too_long : undefined}
                        slotProps={{ formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                        style={styles.grow}
                    />
                    <Button size="small" startIcon={<Icon.Regenerate />} onClick={() => onReplace({ ..._.omit(value, ["system_prefix"]), system_schema: GenerateSchemaName() })}>
                        {L.schema.regenerate}
                    </Button>
                </Box>
                {inspect?.schema?.exists && !usingCandidate && (
                    separated && inspect.schema.owner !== ownerRole
                        ? <Alert severity="error">{L.schema.owner_mismatch.replace("{schema}", inspect.schema.name).replace("{owner}", inspect.schema.owner ?? "-")}</Alert>
                        : <Alert severity="warning">{L.schema.exists.replace("{schema}", inspect.schema.name)}</Alert>
                )}
                {!!inspect?.candidates.length && (
                    <Box>
                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.schema.candidates}</Typography>
                        <List dense disablePadding>
                            {inspect.candidates.map(c => {
                                const inUse = c === usingCandidate
                                const blocked = BLOCKED_STATUSES.includes(c.status) || isPublicCandidate(c) || ownedBySu(c.owner)
                                const label = isPublicCandidate(c) ? L.schema.status.public_not_allowed
                                    : ownedBySu(c.owner) ? L.schema.status.owned_by_su
                                    : L.schema.status[c.status]
                                return (
                                    <ListItem
                                        key={`${c.schema}.${c.prefix}`}
                                        disableGutters
                                        secondaryAction={(
                                            <Button size="small" disabled={blocked || inUse} onClick={() => onChange({ system_schema: c.schema, system_prefix: c.prefix, ...(separated ? { system_role: c.owner } : {}) })}>
                                                {inUse ? L.schema.in_use : L.schema.use}
                                            </Button>
                                        )}
                                    >
                                        <ListItemText
                                            primary={c.prefix ? `${c.schema}${Paren(c.prefix)}` : c.schema}
                                            secondary={label.replace("{db}", c.db ?? "-").replace("{api}", c.api ?? "-")}
                                            slotProps={{ secondary: { color: blocked ? "error" : "text.secondary" } }}
                                        />
                                    </ListItem>
                                )
                            })}
                        </List>
                    </Box>
                )}
                {usingCandidate && <Alert severity="info">{L.schema.shared_notice}</Alert>}
            </Box>

            <DataSchemaGrantField value={value} onReplace={onReplace} />

            <StrictModeFields value={value} external onReplace={onReplace} onGenerated={onGenerated} inspect={inspect?.strict} showErrors={showErrors} />

            <Accordion variant="outlined" disableGutters>
                <AccordionSummary expandIcon={<Icon.Expand />}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.advanced.title}</Typography>
                </AccordionSummary>
                <AccordionDetails style={styles.advanced}>
                    <TextField
                        size="small" label={L.advanced.system_prefix} value={value.system_prefix ?? ""} onChange={e => setOptional("system_prefix", e.target.value)}
                        error={!IsValidSystemPrefix(value.system_prefix)} helperText={IsValidSystemPrefix(value.system_prefix) ? undefined : L.advanced.system_prefix_invalid}
                    />
                    {/* The owner role is only for the separated case (writing it without separating makes CheckDBConfig reject it with db_owner_role_needs_separate_user). It is shown when a previously written value remains, so it stays visible */}
                    {(separated || !!value.system_role) && (
                        <TextField
                            size="small"
                            label={L.advanced.system_role}
                            value={value.system_role ?? ""}
                            onChange={e => setOptional("system_role", e.target.value)}
                            placeholder={ownerRole}
                            slotProps={{
                                inputLabel: { shrink: true },
                                input: separated ? { endAdornment: <HelpAdornment id="settings.db_external" label={L.advanced.system_role} text={L.advanced.system_role_hint} /> } : undefined,
                            }}
                        />
                    )}
                    <TextField size="small" type="number" label={L.advanced.job_timeout_sec} value={value.job_timeout_sec ?? ""} onChange={e => setOptional("job_timeout_sec", e.target.value, true)} />
                    <TextField size="small" type="number" label={L.advanced.max_connection} value={_.get(value, "pool_options.max_connection") ?? ""} onChange={e => setOptional("pool_options.max_connection", e.target.value, true)} />
                </AccordionDetails>
            </Accordion>

            {encryptSwitch()}
        </Box>
    )

    /**
     * Number of tables per existing schema and the number visible to the app user (only the visible ones appear in the data list).
     * If some tables are not visible, a statement that grants read privileges on that schema is attached (kazamap never runs GRANT on the user's DB)
     */
    function schemasSummary(r: InspectDbResult) {
        const schemas = (r.schemas ?? []).filter(x => x.tables > 0)
        if (!schemas.length) { return null }
        const user = String(value.user ?? "")
        const total = _.sumBy(schemas, x => x.tables)
        const visible = _.sumBy(schemas, x => x.visible)
        const hidden = schemas.filter(x => x.visible < x.tables)
        const grantSql = hidden.slice(0, 20).map(x => {
            const schema = `"${x.name.replace(/"/g, '""')}"`
            const role = `"${user.replace(/"/g, '""')}"`
            return `GRANT USAGE ON SCHEMA ${schema} TO ${role};\nGRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role};`
        }).join("\n")
        return (
            <Accordion variant="outlined" disableGutters defaultExpanded={hidden.length > 0 && visible === 0}>
                <AccordionSummary expandIcon={<Icon.Expand />}>
                    <Typography variant="body2" color={visible < total ? "warning.main" : "text.primary"}>
                        {L.inspect.schemas_summary
                            .replace("{schemas}", String(schemas.length))
                            .replace("{total}", String(total))
                            .replace("{user}", user)
                            .replace("{visible}", String(visible))}
                    </Typography>
                </AccordionSummary>
                <AccordionDetails style={styles.group}>
                    <List dense disablePadding>
                        {schemas.map(x => (
                            <ListItem key={x.name} disableGutters>
                                <ListItemText
                                    primary={x.name}
                                    secondary={L.inspect.schema_row.replace("{total}", String(x.tables)).replace("{visible}", String(x.visible))}
                                    slotProps={{ secondary: { color: x.visible < x.tables ? "warning.main" : "text.secondary" } }}
                                />
                            </ListItem>
                        ))}
                    </List>
                    {r.schemas_truncated && <Typography variant="caption" color="text.secondary">{L.inspect.schemas_truncated}</Typography>}
                    {hidden.length > 0 && user && (
                        <Alert severity="info" sx={{ "& .MuiAlert-message": { width: "100%", minWidth: 0 } }}>
                            <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{L.inspect.grant_hint.replace("{user}", user)} <GuideLink guide="existing-db" section="3.3" /></Typography>
                            <Box component="pre" sx={{ m: 0, mt: 1, p: 1, fontSize: "0.75rem", overflowX: "auto", bgcolor: "action.hover", borderRadius: 1 }}>{grantSql}</Box>
                            <Button size="small" startIcon={<Icon.Copy />} sx={{ mt: 0.5 }} onClick={() => { void navigator.clipboard?.writeText(grantSql) }}>
                                {L.inspect.copy_sql}
                            </Button>
                        </Alert>
                    )}
                </AccordionDetails>
            </Accordion>
        )
    }

    /** What can be known before running, from the inspect_db result (PostGIS, privileges, the app user) */
    function inspectAlerts(r: InspectDbResult) {
        const canInstall = r.su.superuser || r.su.rds_superuser
        const needsSchema = !IsPublicSchema(schemaName) && !r.schema?.exists
        return (
            <Box style={styles.group}>
                <Typography variant="caption" color="text.secondary">
                    {[
                        L.inspect.server.replace("{version}", r.server.version),
                        r.postgis.installed ? L.inspect.postgis_installed.replace("{version}", r.postgis.installed) : undefined,
                    ].filter(Boolean).join(ListSeparator())}
                </Typography>
                {!r.postgis.installed && (
                    !r.postgis.available
                        ? <Alert severity="error">{L.inspect.postgis_missing} <GuideLink guide="existing-db" section="3.1" /></Alert>
                        : canInstall
                            ? <Alert severity="info">{L.inspect.postgis_available.replace("{version}", r.postgis.available)}</Alert>
                            : <Alert severity="warning">{L.inspect.postgis_no_privilege} <GuideLink guide="existing-db" section="3.1" /></Alert>
                )}
                {needsSchema && !r.su.superuser && !r.su.create_on_database && <Alert severity="warning">{L.inspect.no_create} <GuideLink guide="existing-db" section="3.1" /></Alert>}
                {r.user && !r.user.exists && (
                    // If the admin user can be created and a password is given, it is created by the setup (InitialDB of the API)
                    (r.su.superuser || r.su.createrole) && value.password
                        ? <Alert severity="info">{L.inspect.user_will_create.replace("{user}", r.user.name)}</Alert>
                        : (r.su.superuser || r.su.createrole)
                            ? <Alert severity="warning">{L.inspect.user_missing_no_password.replace("{user}", r.user.name)}</Alert>
                            : <Alert severity="warning">{L.inspect.user_missing.replace("{user}", r.user.name)} <GuideLink guide="existing-db" section="3.2" /></Alert>
                )}
                {r.user?.exists && !r.user.can_login && <Alert severity="warning">{L.inspect.user_no_login.replace("{user}", r.user.name)} <GuideLink guide="existing-db" section="3.2" /></Alert>}
                {/* The app user is a superuser (a minimal safeguard; it does not block) */}
                {r.user?.exists && r.user.superuser && <Alert severity="warning">{L.inspect.user_superuser.replace("{user}", r.user.name)} <GuideLink guide="existing-db" section="3.2" /></Alert>}
                {r.public_create && (
                    <Alert severity="warning" sx={{ whiteSpace: "pre-line" }}>
                        {L.inspect.public_create} <GuideLink guide="existing-db" section="3.4" />
                        <Box component="code" sx={{ display: "block", mt: 0.5 }}>REVOKE CREATE ON SCHEMA public FROM PUBLIC;</Box>
                    </Alert>
                )}
                {schemasSummary(r)}
            </Box>
        )
    }
}

export default DbForm
