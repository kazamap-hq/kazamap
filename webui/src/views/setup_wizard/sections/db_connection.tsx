import { PasswordInput } from "@_components/forms"
import { HelpAdornment, WithHelp } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Checkbox, FormControlLabel, FormHelperText, Switch, TextField, Typography } from "@mui/material"
import _ from "ansuko"
import { GeneratePassword, IsRdsHost, IsRdsProxyHost, ParseDbUrl, RDS_DEFAULT_SSL } from "kazamap-shared/setup/connection"
import type { AnyObject } from "kazamap-shared/types"
import { useCallback, useState } from "react"

// DB connection fields. Reused by the db form and by the "separate DB" of the tile server section.
// Pasting a connection string (ParseDbUrl of shared; read the same way as the API), destination, admin user, app user (automatic password creation) and SSL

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
        flex: "1 1 240px",
        minWidth: 0,
    },
    port: {
        width: 120,
    },
} satisfies StyleSet

interface Props {
    value: AnyObject
    onChange: (patch: AnyObject) => void
    /** Tells the parent when a password was generated (the path is inside this component; the user converts it to the section's path) */
    onGenerated?: (path: string) => void
    /** Shows empty required fields in red (e.g. after trying the connection check) */
    showErrors?: boolean
}

/** Whether the fields needed for the connection check are filled (host, database, user, su_user) */
export const HasDbConnectionFields = (v: AnyObject) => ["host", "database", "user", "su_user"].every(k => !!_.trim(String(v[k] ?? "")))

/** Whether SSL is used (true or an object) */
/** Rough size of the CA PEM field in characters (the API body limit of 100 KB minus the other fields) */
const CA_MAX_CHARS = 90_000

const sslEnabled = (ssl: unknown) => ssl === true || _.isPlainObject(ssl)
/** Whether certificate verification is off */
const sslNoVerify = (ssl: unknown) => _.isPlainObject(ssl) && (ssl as AnyObject).rejectUnauthorized === false

const DbConnectionFields = ({ value, onChange, onGenerated, showErrors }: Props) => {

    const { customize: { db: L } } = useSetupLocale()
    const [url, setUrl] = useState("")
    const [urlState, setUrlState] = useState<"applied" | "invalid">()

    const required = (key: string) => showErrors && !_.trim(String(value[key] ?? ""))
    const sameAsSu = !!value.user && value.user === value.su_user
    // Use the admin user as the app user as is (not recommended; selectable with a strong warning). Not held in the value but in this component.
    // While on, changing the admin user fields sets the app user (user, password) to the same values
    const [suAsUser, setSuAsUser] = useState(() => sameAsSu && value.password === value.su_password)
    const withSuSync = useCallback((patch: AnyObject) => !suAsUser ? patch : {
        ...patch,
        user: patch.su_user ?? value.su_user,
        password: patch.su_password ?? value.su_password,
    }, [suAsUser, value.su_user, value.su_password])

    const onToggleSuAsUser = (on: boolean) => {
        setSuAsUser(on)
        onChange(on ? { user: value.su_user ?? "", password: value.su_password ?? "" } : { user: "", password: "" })
    }

    /** If ssl is not decided yet for an RDS host, turns it on */
    const withRdsSsl = useCallback((host: string, patch: AnyObject) =>
        IsRdsHost(host) && value.ssl === undefined ? { ...patch, ssl: RDS_DEFAULT_SSL } : patch, [value.ssl])

    const onChangeUrl = useCallback((text: string) => {
        setUrl(text)
        if (!_.trim(text)) { setUrlState(undefined); return }
        const parsed = ParseDbUrl(text)
        if (!parsed) { setUrlState("invalid"); return }
        // The user of the connection string goes to the admin user (the setup connects as the admin user; the app user is decided separately)
        const patch = _.pickBy({
            host: parsed.host,
            port: parsed.port,
            database: parsed.database,
            su_user: parsed.user,
            su_password: parsed.password,
            ssl: parsed.ssl,
        }, v => v !== undefined)
        onChange(withSuSync(withRdsSsl(parsed.host, patch)))
        setUrlState("applied")
    }, [onChange, withRdsSsl, withSuSync])

    const onChangeHost = (host: string) => onChange(withRdsSsl(host, { host }))

    return (
        <Box style={styles.root}>

            <TextField
                size="small"
                label={L.url.label}
                placeholder={L.url.placeholder}
                value={url}
                onChange={e => onChangeUrl(e.target.value)}
                error={urlState === "invalid"}
                helperText={urlState === "invalid" ? L.url.invalid : urlState === "applied" ? L.url.applied : undefined}
                // It contains a secret, so the browser is not allowed to remember it
                autoComplete="off"
                slotProps={{ htmlInput: { spellCheck: false }, input: { endAdornment: <HelpAdornment id="settings.db" label={L.url.label} text={L.url.hint} /> } }}
            />

            <Box style={styles.group}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.target.title}</Typography>
                <Box style={styles.row}>
                    <TextField
                        size="small"
                        label={L.target.host}
                        value={value.host ?? ""}
                        onChange={e => onChangeHost(e.target.value)}
                        error={required("host")}
                        style={styles.grow}
                    />
                    <TextField
                        size="small"
                        type="number"
                        label={L.target.port}
                        value={value.port ?? ""}
                        onChange={e => onChange({ port: e.target.value === "" ? "" : _.toNumber(e.target.value) })}
                        style={styles.port}
                    />
                    <TextField
                        size="small"
                        label={L.target.database}
                        value={value.database ?? ""}
                        onChange={e => onChange({ database: e.target.value })}
                        error={required("database")}
                        style={styles.grow}
                    />
                </Box>
            </Box>

            <Box style={styles.group}>
                <WithHelp id="settings.db_external" label={L.su.title} text={L.su.description}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.su.title}</Typography>
                </WithHelp>
                <Box style={styles.row}>
                    <TextField
                        size="small"
                        label={L.su.user}
                        value={value.su_user ?? ""}
                        onChange={e => onChange(withSuSync({ su_user: e.target.value }))}
                        error={required("su_user")}
                        autoComplete="off"
                        style={styles.grow}
                    />
                    <Box style={styles.grow}>
                        <PasswordInput
                            size="small"
                            fullWidth
                            label={L.su.password}
                            value={value.su_password ?? ""}
                            onChange={e => onChange(withSuSync({ su_password: e.target.value }))}
                            autoComplete="new-password"
                        />
                    </Box>
                </Box>
            </Box>

            <Box style={styles.group}>
                <WithHelp id="settings.db_external" label={L.app_user.title} text={L.app_user.description}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.app_user.title}</Typography>
                </WithHelp>
                <FormControlLabel
                    control={<Checkbox size="small" checked={suAsUser} onChange={(_e, on) => onToggleSuAsUser(on)} />}
                    label={<Typography variant="body2">{L.app_user.su_as_user}</Typography>}
                />
                {suAsUser ? (
                    <Alert severity="error">
                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.app_user.su_as_user_warning.title}</Typography>
                        <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                            {L.app_user.su_as_user_warning.items.map(item => <li key={item}><Typography variant="body2">{item}</Typography></li>)}
                        </Box>
                    </Alert>
                ) : (
                    <AppUserFields value={value} onChange={onChange} onGenerated={onGenerated} showErrors={showErrors} />
                )}
            </Box>

            <DbSslFields value={value} onChange={onChange} />
        </Box>
    )
}

/** SSL fields (use, do not verify the certificate). Reused by DbConnectionFields and by switching the connection in the system settings (system_settings/db_switch_input.tsx) */
export const DbSslFields = ({ value, onChange }: Pick<Props, "value" | "onChange">) => {

    const { customize: { db: L } } = useSetupLocale()

    const onToggleSsl = (on: boolean) => onChange({ ssl: on ? { rejectUnauthorized: false } : false })
    const onToggleNoVerify = (noVerify: boolean) => {
        const rest = _.omit(_.isPlainObject(value.ssl) ? value.ssl : {}, ["rejectUnauthorized"])
        onChange({ ssl: noVerify ? { ...rest, rejectUnauthorized: false } : (_.isEmpty(rest) ? true : rest) })
    }
    // CA (PEM) used for verification. When empty, Node's built-in CAs verify. RDS CAs are not built in, so paste them here to verify.
    // (api and tile-server use ssl.ca as is)
    const ca = _.isPlainObject(value.ssl) && _.isString((value.ssl as AnyObject).ca) ? (value.ssl as AnyObject).ca as string : ""
    const onChangeCa = (text: string) => {
        const rest = _.omit(_.isPlainObject(value.ssl) ? value.ssl : {}, ["ca"])
        onChange({ ssl: _.trim(text) ? { ...rest, ca: text } : (_.isEmpty(rest) ? true : rest) })
    }
    // Only the shape is checked (red is only a marker; the connection test and PG decide in the end)
    const caInvalid = !!_.trim(ca) && !ca.includes("-----BEGIN CERTIFICATE-----")
    // A rough size: the body limit of /setup and /system of the API (the express default of 100 KB) minus the other fields. A bundle of the CAs of all RDS regions (about 170 KB)
    // returned 413 when sent, and the screen showed no reason
    const caTooLarge = ca.length > CA_MAX_CHARS

    return (
        <Box>
            <WithHelp id="settings.db" label={L.ssl.label} text={L.ssl.verify_hint}>
                <FormControlLabel
                    control={<Switch checked={sslEnabled(value.ssl)} onChange={(_e, on) => onToggleSsl(on)} />}
                    label={L.ssl.label}
                    sx={{ mr: 0 }}
                />
            </WithHelp>
            {sslEnabled(value.ssl) && (
                <Box sx={{ pl: 4 }}>
                    <FormControlLabel
                        control={<Checkbox size="small" checked={sslNoVerify(value.ssl)} onChange={(_e, on) => onToggleNoVerify(on)} />}
                        label={<Typography variant="body2">{L.ssl.no_verify}</Typography>}
                    />
                    {!sslNoVerify(value.ssl) && (
                        <TextField
                            size="small"
                            fullWidth
                            multiline
                            minRows={2}
                            maxRows={6}
                            label={L.ssl.ca}
                            placeholder="-----BEGIN CERTIFICATE-----"
                            value={ca}
                            onChange={e => onChangeCa(e.target.value)}
                            error={caInvalid || caTooLarge}
                            helperText={caInvalid ? L.ssl.ca_invalid : caTooLarge ? L.ssl.ca_too_large : IsRdsProxyHost(value.host) ? L.ssl.ca_rds_proxy_hint : IsRdsHost(value.host) ? L.ssl.ca_rds_hint : L.ssl.ca_hint}
                            slotProps={{ input: { sx: { fontFamily: "monospace", fontSize: "0.75rem" } } }}
                            sx={{ mt: 1 }}
                        />
                    )}
                </Box>
            )}
            {IsRdsHost(value.host) && sslEnabled(value.ssl) && <FormHelperText>{L.ssl.rds}</FormHelperText>}
        </Box>
    )
}

/**
 * App user fields (user, password, automatic password creation). Used by DbConnectionFields for an existing DB, and when the bundled DB separates the app user (db_builtin.tsx).
 * Red when the name equals the admin user's (these fields are for separating)
 */
export const AppUserFields = ({ value, onChange, onGenerated, showErrors }: Props) => {

    const { customize: { db: L } } = useSetupLocale()
    const sameAsSu = !!value.user && value.user === value.su_user

    return (
        <>
            <Box style={styles.row}>
                <TextField
                    size="small"
                    label={L.app_user.user}
                    value={value.user ?? ""}
                    onChange={e => onChange({ user: e.target.value })}
                    error={(showErrors && !_.trim(String(value.user ?? ""))) || sameAsSu}
                    helperText={sameAsSu ? L.app_user.same_as_su : undefined}
                    autoComplete="off"
                    style={styles.grow}
                />
                <Box style={styles.grow}>
                    <PasswordInput
                        size="small"
                        fullWidth
                        label={L.app_user.password}
                        value={value.password ?? ""}
                        onChange={e => onChange({ password: e.target.value })}
                        autoComplete="new-password"
                    />
                </Box>
            </Box>
            <Box>
                <Button size="small" startIcon={<Icon.Password />} onClick={() => { onChange({ password: GeneratePassword() }); onGenerated?.("password") }}>
                    {L.app_user.generate}
                </Button>
            </Box>
        </>
    )
}

export default DbConnectionFields
