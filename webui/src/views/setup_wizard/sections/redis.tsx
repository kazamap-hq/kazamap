import UseApiManager from "@_manager/api"
import { HelpAdornment, WithHelp } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, CircularProgress, FormControlLabel, Switch, TextField, ToggleButton, ToggleButtonGroup, Typography } from "@mui/material"
import _ from "ansuko"
import { ParseRedisUrl } from "kazamap-shared/setup/connection"
import { RestoreSecrets } from "kazamap-shared/setup/secrets"
import type { AnyObject } from "kazamap-shared/types"
import type { BuiltinRedisTarget } from "kazamap-shared/types/setup"
import { useCallback, useState } from "react"
import { SecretInput } from "./secret_input"
import type { SectionFormProps } from "./types"

// Form of Redis. The method (bundled Redis (default) / connect to an existing Redis), pasting a connection string, the fields, and the connection check (POST /setup/valid_redis).
// Pasting rediss:// turns TLS on, and redis:// turns it off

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
    small: {
        width: 120,
    },
} satisfies StyleSet

/** Keys replaced by the method (GET /setup/builtins returns database; the API's buildRedisYaml also reads db when written in YAML) */
const CONNECTION_KEYS = ["host", "port", "user", "password", "database", "db", "tls"]

type TestState =
    | { state: "running", key: string }
    | { state: "done", key: string, status: true | string }
    | { state: "error", key: string, message: string }

/** Whether a connection key was changed from the default (if so the form opens with the existing Redis fields) */
const isConnectionChanged = (v: AnyObject, base: AnyObject) => !_.isEqual(_.pick(v, CONNECTION_KEYS), _.pick(base, CONNECTION_KEYS))

/**
 * Whether the saved or edited values point to the bundled Redis (settings screen). Every connection key is compared, so a value that
 * differs only in the DB number, for example, opens with the fields and can be seen. When the bundled one has a password it cannot be compared
 */
const isBuiltinTarget = (v: AnyObject, builtin: BuiltinRedisTarget | undefined) => !!builtin
    && _.trim(String(v.host ?? "")) === builtin.host
    && (_.toNumber(v.port) ?? 6379) === builtin.port
    && (_.toNumber(v.database ?? v.db) ?? 0) === builtin.database
    && (v.user || undefined) === builtin.user
    && !!v.tls === !!builtin.tls
    && (!!builtin.has_password || !v.password)

/** Values when switching to an existing Redis (if there is a previous external value it is restored) */
const externalRedisValue = (value: AnyObject, external?: AnyObject): AnyObject =>
    ({ ..._.omit(value, CONNECTION_KEYS), ...(external ?? { host: "", port: 6379, database: 0 }) })

/** "I have a separate Redis" of "Choose by purpose". If a connection key is already changed it is kept as is */
export const StartExternalRedis = (value: AnyObject, base: AnyObject) => isConnectionChanged(value, base) ? value : externalRedisValue(value)

/** Keeps the external connection in the form's memory (SectionFormProps.memory may be rewritten) */
const rememberExternal = (memory: AnyObject, value: AnyObject) => { memory.redis = { external: _.pick(value, CONNECTION_KEYS) } }

/** The set of values that were checked (when it changes, the result is stale) */
const connectionKey = (v: AnyObject) => JSON.stringify(_.pick(v, CONNECTION_KEYS))

const RedisForm = ({ value, base, onChange, onReplace, memory, mode, builtinRedis }: SectionFormProps) => {

    const { customize: { redis: L }, progress: { status: statusLabels, error_fallback } } = useSetupLocale()
    const { PostFirst } = UseApiManager()

    // On the settings screen base is the saved connection, not the bundled Redis, so the values are compared with what the API knows
    const settings = mode === "settings"
    const [external, setExternal] = useState(() => settings ? !isBuiltinTarget(value, builtinRedis) : isConnectionChanged(value, base))
    /** Connection keys of the bundled Redis. When the saved values are the bundled one they are used as they are (the password stays saved) */
    const builtinValue: AnyObject = _.pick(settings && !isBuiltinTarget(base, builtinRedis) ? builtinRedis : base, CONNECTION_KEYS)
    const [url, setUrl] = useState("")
    const [urlState, setUrlState] = useState<"applied" | "invalid">()
    const [showErrors, setShowErrors] = useState(false)
    const [test, setTest] = useState<TestState>()

    // Values from before returning to the bundled one (restored when switched again; kept in memory so they survive tab changes; same way of writing as the auth form)
    const lastExternal = (memory.redis as { external?: AnyObject } | undefined)?.external

    // The same rule as the api's (base still holds the marker, which is enough to compare), so the field says it before a test or a save does
    const reenterPassword = RestoreSecrets("redis", value, base).errors.includes("password")

    const key = connectionKey(value)
    const current = test?.key === key ? test : undefined

    const onChangeMethod = (next: "builtin" | "external" | null) => {
        if (!next || (next === "external") === external) { return }
        if (next === "external") {
            onReplace(externalRedisValue(value, lastExternal))
        } else {
            rememberExternal(memory, value)
            onReplace({ ..._.omit(value, CONNECTION_KEYS), ...builtinValue })
        }
        setExternal(next === "external")
        setShowErrors(false)
        setUrl("")
        setUrlState(undefined)
        setTest(undefined)
    }

    const onChangeUrl = (text: string) => {
        setUrl(text)
        const trimmed = _.trim(text)
        if (!trimmed) { setUrlState(undefined); return }
        const parsed = ParseRedisUrl(trimmed)
        if (!parsed) { setUrlState("invalid"); return }
        // Values not written are removed (the previous destination's user and password are not carried over). db and database are unified to database
        onReplace({
            ..._.omit(value, CONNECTION_KEYS),
            ..._.pickBy({ host: parsed.host, port: parsed.port, user: parsed.user, password: parsed.password, database: parsed.database, tls: parsed.tls }, v => v !== undefined),
        })
        setUrlState("applied")
    }

    /** Emptying removes the key (user and password are absent by default; empty keys are not left in redis.yaml) */
    const setOptional = (k: string, raw: unknown) => raw === "" ? onReplace(_.omit(value, [k])) : onChange({ [k]: raw })

    const onTest = useCallback(async () => {
        if (!_.trim(String(value.host ?? ""))) { setShowErrors(true); return }
        const k = connectionKey(value)
        setTest({ state: "running", key: k })
        try {
            const r = await PostFirst<{ status: true | string }>("setup/valid_redis", value)
            setTest({ state: "done", key: k, status: r?.status ?? "system_error" })
        } catch (e) {
            setTest({ state: "error", key: k, message: String((e as Error)?.message ?? e) })
        }
    }, [value, PostFirst])

    const statusText = (code: string) => (statusLabels as AnyObject<string>)[code] ?? error_fallback
    // Without a bundled Redis there is nothing to switch to (settings screen)
    const canSwitch = !settings || !!builtinRedis
    const methodToggle = (
        <ToggleButtonGroup size="small" exclusive value={external ? "external" : "builtin"} onChange={(_e, v) => onChangeMethod(v)}>
            <ToggleButton value="builtin">{L.method.builtin}</ToggleButton>
            <ToggleButton value="external">{L.method.external}</ToggleButton>
        </ToggleButtonGroup>
    )

    if (!external) {
        return (
            <Box style={styles.root}>
                <WithHelp id="settings.redis" label={L.method.builtin} text={L.builtin_summary.replace("{target}", `${value.host ?? ""}:${value.port ?? 6379}`)}>
                    {methodToggle}
                </WithHelp>
                {/* The API does not return the bundled Redis's password, so after switching back to it the user enters it */}
                {settings && builtinRedis?.has_password && (
                    <Box style={styles.group}>
                        {!value.password && <Alert severity="warning">{L.builtin_password_required}</Alert>}
                        <SecretInput
                            size="small"
                            fullWidth
                            label={L.fields.password}
                            value={value.password}
                            original={builtinValue.password}
                            onChange={v => setOptional("password", v)}
                            autoComplete="new-password"
                        />
                    </Box>
                )}
            </Box>
        )
    }

    return (
        <Box style={styles.root}>
            {canSwitch && methodToggle}

            <TextField
                size="small"
                label={L.url.label}
                placeholder={L.url.placeholder}
                value={url}
                onChange={e => onChangeUrl(e.target.value)}
                error={urlState === "invalid"}
                helperText={urlState ? L.url[urlState] : undefined}
                // It contains a secret, so the browser is not allowed to remember it
                autoComplete="off"
                slotProps={{ htmlInput: { spellCheck: false }, input: { endAdornment: <HelpAdornment id="settings.redis" label={L.url.label} text={L.url.hint} /> } }}
            />

            <Box style={styles.row}>
                <TextField
                    size="small"
                    label={L.fields.host}
                    value={value.host ?? ""}
                    onChange={e => onChange({ host: e.target.value })}
                    error={showErrors && !_.trim(String(value.host ?? ""))}
                    style={styles.grow}
                />
                <TextField
                    size="small"
                    type="number"
                    label={L.fields.port}
                    value={value.port ?? ""}
                    onChange={e => onChange({ port: e.target.value === "" ? "" : _.toNumber(e.target.value) })}
                    style={styles.small}
                />
                <TextField
                    size="small"
                    type="number"
                    label={L.fields.database}
                    value={value.database ?? value.db ?? ""}
                    // Even when written as db it is unified to database (buildRedisYaml of the API reads db first, so when both exist db wins)
                    onChange={e => onReplace({ ..._.omit(value, ["db", "database"]), ...(e.target.value === "" ? {} : { database: _.toNumber(e.target.value) }) })}
                    style={styles.small}
                />
            </Box>
            <Box style={styles.row}>
                <TextField
                    size="small"
                    label={L.fields.user}
                    value={value.user ?? ""}
                    onChange={e => setOptional("user", e.target.value)}
                    helperText={L.fields.user_hint}
                    autoComplete="off"
                    style={styles.grow}
                />
                <Box style={styles.grow}>
                    <SecretInput
                        size="small"
                        fullWidth
                        label={L.fields.password}
                        value={value.password}
                        original={base.password}
                        onChange={v => setOptional("password", v)}
                        reenter={reenterPassword}
                        autoComplete="new-password"
                    />
                </Box>
            </Box>
            <WithHelp id="settings.redis" label={L.fields.tls} text={L.fields.tls_hint}>
                <FormControlLabel
                    control={<Switch size="small" checked={!!value.tls} onChange={(_e, on) => on ? onChange({ tls: true }) : onReplace(_.omit(value, ["tls"]))} />}
                    label={L.fields.tls}
                />
            </WithHelp>

            <Box style={styles.group}>
                <Box style={{ ...styles.row, alignItems: "center" }}>
                    <Button
                        variant="outlined"
                        startIcon={current?.state === "running" ? <CircularProgress size={16} /> : <Icon.TestConnection />}
                        onClick={onTest}
                        disabled={current?.state === "running"}
                    >
                        {current?.state === "running" ? L.test.running : L.test.button}
                    </Button>
                    {current?.state === "done" && (current.status === true
                        ? <Typography variant="body2" color="success.main" sx={{ display: "flex", alignItems: "center", gap: 0.5 }}><Icon.Success fontSize="small" />{L.test.ok}</Typography>
                        : <Typography variant="body2" color="error" sx={{ display: "flex", alignItems: "center", gap: 0.5, whiteSpace: "pre-line" }}><Icon.Error fontSize="small" />{statusText(current.status)}</Typography>)}
                </Box>
                {showErrors && !_.trim(String(value.host ?? "")) && <Typography variant="caption" color="error">{L.test.required}</Typography>}
                {current?.state === "error" && <Alert severity="warning">{L.test.request_failed.replace("{message}", current.message)}</Alert>}
            </Box>
        </Box>
    )
}

export default RedisForm
