import { HelpAdornment, WithHelp } from "@_components/help_tip"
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
    Divider,
    FormControlLabel,
    IconButton,
    Switch,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import { ApplyOidcPreset, DetectOidcPreset, OIDC_PRESETS, type OidcPreset } from "kazamap-shared/setup/oidc_presets"
import { ENV_REF_PREFIX, EnvRefsOf, IsExpandableEnvName } from "kazamap-shared/setup/env"
import { OidcRegisterUrlsOf } from "kazamap-shared/setup/public_url"
import { RequireMfaEnabled } from "kazamap-shared/helpers/oidc_assurance"
import type { AnyObject } from "kazamap-shared/types"
import type { ValidAuthResult } from "kazamap-shared/types/setup"
import { useCallback, useState } from "react"
import { SecretInput } from "../secret_input"
import type { SectionFormProps } from "../types"
import { FirstAdminRolesFields } from "./first_admin_roles"
import { NewUserFields } from "./new_user"
import { ListSeparator } from "@_locales/punct"

// Form of oidc. Choose from the provider presets (shared/setup/oidc_presets.ts), ask only what each preset needs, and build issuer_url.
// The values to register with the IdP (callback URL and the return URL after logout) are built from app.public_url of the draft with the same function as the API. The connection check is POST /setup/valid_auth (discovery)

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
    register: {
        display: "grid",
        gridTemplateColumns: "minmax(0, max-content) minmax(0, 1fr) auto",
        alignItems: "center",
        columnGap: "0.75rem",
        rowGap: "0.25rem",
    },
    url: {
        fontFamily: "monospace",
        fontSize: "0.8rem",
        wordBreak: "break-all",
    },
    advanced: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))",
        gap: "0.75rem",
    },
} satisfies StyleSet

/**
 * Fields not shown for the Cognito preset. ACR requests cannot be used: the Cognito sign-in screen returns "Invalid parameter" for acr_values.
 * MFA requests can be used: Cognito now puts amr in the ID token (pwd for password only; mfa, otp and pwd after TOTP).
 * Confirmed with a current Cognito user pool; older pools did not return it yet
 */
const COGNITO_UNSUPPORTED = ["require_acr"]

/** Hint of a preset's field (a locale key). Decided by the field key and the preset */
const fieldHintKey = (preset: OidcPreset, key: string) =>
    key === "domain" ? `${preset.id}_domain` : key

type TestState =
    | { state: "running", key: string }
    | { state: "done", key: string, result: ValidAuthResult }
    | { state: "error", key: string, message: string }

/** The set of values that were checked (when it changes, the result is stale) */
const testKey = (v: AnyObject) => JSON.stringify(_.pick(v, ["issuer_url", "client_id", "client_secret", "logout_url", "post_logout_redirect_uri"]))

const OidcForm = ({ value, base, values, onChange, onReplace, hints, memory, mode }: SectionFormProps) => {

    const LSetup = useSetupLocale()
    const { customize: { auth: { oidc: L } }, progress: { status: statusLabels, error_fallback } } = LSetup
    const { PostFirst } = UseApiManager()

    const [{ preset, fields }, setPresetState] = useState(() => DetectOidcPreset(value))
    // Last values of the per-preset fields (restored when switching back)
    const lastFields = (memory.oidcFields ??= {}) as Partial<Record<string, Record<string, string>>>
    const [showErrors, setShowErrors] = useState(false)
    const [test, setTest] = useState<TestState>()

    const register: { redirectUri?: string, postLogout?: string } = hints ? OidcRegisterUrlsOf(values.app?.public_url, hints) : {}
    const postLogout = String(value.post_logout_redirect_uri || register.postLogout || "")
    const key = testKey(value)
    const current = test?.key === key ? test : undefined

    /** Rebuilt when the fields, client_id or the return URL change (the Cognito logout_url also uses client_id and the return URL) */
    const rebuild = (next: AnyObject, p: OidcPreset = preset, f: Record<string, string> = fields) => {
        const back = String(next.post_logout_redirect_uri || register.postLogout || "")
        onReplace(ApplyOidcPreset(next, p, f, { postLogoutRedirectUri: back || undefined }))
    }

    const onChangePreset = (id: string | null) => {
        const next = OIDC_PRESETS.find(p => p.id === id)
        if (!next || next.id === preset.id) { return }
        lastFields[preset.id] = fields
        const nextFields = lastFields[next.id] ?? {}
        setPresetState({ preset: next, fields: nextFields })
        // Removes the values built by the previous preset, then builds with the new one. Cognito shows no MFA or ACR requests, so they are removed
        const base = _.omit(value, preset.keys)
        rebuild(next.id === "cognito" ? _.omit(base, COGNITO_UNSUPPORTED) : base, next, nextFields)
        setShowErrors(false)
    }

    const onChangeField = (k: string, v: string) => {
        const nextFields = { ...fields, [k]: v }
        setPresetState({ preset, fields: nextFields })
        rebuild(value, preset, nextFields)
    }

    /** Emptying removes the key (optional values in Details) */
    const setOptional = (k: string, v: unknown, withRebuild = false) => {
        const next = v === undefined || v === "" || (_.isArray(v) && !v.length) ? _.omit(value, [k]) : { ...value, [k]: v }
        if (withRebuild) {
            rebuild(next)
        } else if (k in next) {
            onChange({ [k]: v })
        } else {
            onReplace(next)
        }
    }

    const onTest = useCallback(async () => {
        if (!value.issuer_url || !value.client_id || !value.client_secret) { setShowErrors(true); return }
        const k = testKey(value)
        setTest({ state: "running", key: k })
        try {
            const result = await PostFirst<ValidAuthResult>("setup/valid_auth", value)
            setTest({ state: "done", key: k, result: result ?? { status: "system_error" } })
        } catch (e) {
            setTest({ state: "error", key: k, message: String((e as Error)?.message ?? e) })
        }
    }, [value, PostFirst])

    const statusText = (code: string) => (statusLabels as AnyObject<string>)[code] ?? error_fallback
    const required = (v: unknown) => showErrors && !_.trim(String(v ?? ""))
    const isCognito = preset.id === "cognito"
    // ACR is not shown for Cognito. If written in YAML it is shown so it can be removed
    const showAcr = !isCognito || !!value.require_acr
    /** Adds, to a field written as ${NAME}, which environment variable it is read from (it is empty if it was not passed to the API container). The API does not read names that do not start with KZ_ENV_ */
    const envHint = (v: unknown) => {
        const names = EnvRefsOf(v)
        const denied = names.filter(name => !IsExpandableEnvName(name))
        if (denied.length) { return L.env_not_allowed.replace("{names}", denied.join(ListSeparator())).replace("{prefix}", ENV_REF_PREFIX) }
        return names.length ? L.env_hint.replace("{names}", names.join(ListSeparator())) : undefined
    }
    const copy = (text: string) => { void navigator.clipboard?.writeText(text) }

    const registerRow = (label: string, url: string | undefined) => (
        <>
            <Typography variant="body2" color="text.secondary">{label}</Typography>
            {url
                ? <Typography style={styles.url}>{url}</Typography>
                : <Typography variant="body2" color="warning.main">{L.register.unknown}</Typography>}
            <Tooltip title={L.register.copy}>
                <span>
                    <IconButton size="small" disabled={!url} onClick={() => url && copy(url)}><Icon.Copy fontSize="small" /></IconButton>
                </span>
            </Tooltip>
        </>
    )

    const oidc = current?.state === "done" && current.result.status === true ? current.result.oidc : undefined

    return (
        <Box style={styles.root}>
            <Box style={styles.group}>
                {/* How to write the secret (${KZ_ENV_...}) is in the "?" */}
                <WithHelp id="settings.auth" label={L.preset_title} text={L.secret_hint}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.preset_title}</Typography>
                </WithHelp>
                <ToggleButtonGroup
                    size="small"
                    exclusive
                    value={preset.id}
                    onChange={(_e, v) => onChangePreset(v)}
                    sx={{ flexWrap: "wrap" }}
                >
                    {OIDC_PRESETS.map(p => <ToggleButton key={p.id} value={p.id} sx={{ textTransform: "none" }}>{p.label ?? L.other}</ToggleButton>)}
                </ToggleButtonGroup>
                {preset.fields.length > 0 && (
                    <Box style={styles.row}>
                        {preset.fields.map(f => (
                            <TextField
                                key={`${preset.id}.${f.key}`}
                                size="small"
                                label={(L.fields as AnyObject<string>)[f.key] ?? f.key}
                                value={fields[f.key] ?? ""}
                                onChange={e => onChangeField(f.key, e.target.value)}
                                placeholder={f.placeholder}
                                required={f.required}
                                error={f.required && required(fields[f.key])}
                                helperText={(L.field_hints as AnyObject<string>)[fieldHintKey(preset, f.key)]}
                                slotProps={{ inputLabel: { shrink: true }, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                                style={styles.grow}
                            />
                        ))}
                    </Box>
                )}
                {preset.id !== "other" && (
                    <Typography variant="caption" color={value.issuer_url ? "text.secondary" : "warning.main"} style={styles.url}>
                        {value.issuer_url ? L.issuer_built.replace("{url}", String(value.issuer_url)) : L.issuer_pending}
                    </Typography>
                )}
            </Box>

            <Box style={styles.row}>
                <TextField
                    size="small"
                    required
                    label={L.client_id}
                    value={value.client_id ?? ""}
                    error={required(value.client_id)}
                    helperText={envHint(value.client_id)}
                    onChange={e => isCognito ? rebuild({ ...value, client_id: e.target.value }) : onChange({ client_id: e.target.value })}
                    autoComplete="off"
                    style={styles.grow}
                />
                <Box style={styles.grow}>
                    <SecretInput
                        size="small"
                        fullWidth
                        // Also required by the API (DiscoverOidc in manager/setup/auth.ts). Without the marker it went on to save with empty values and only showed "the setting values are not valid"
                        required
                        label={L.client_secret}
                        value={value.client_secret}
                        original={base.client_secret}
                        onChange={v => onChange({ client_secret: v })}
                        error={required(value.client_secret)}
                        helperText={envHint(value.client_secret)}
                        autoComplete="new-password"
                    />
                </Box>
            </Box>

            <Alert severity="info" sx={{ "& .MuiAlert-message": { width: "100%", minWidth: 0 } }}>
                <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.register.title}</Typography>
                <Typography variant="body2" sx={{ mb: 1 }}>{L.register.description}</Typography>
                <Box style={styles.register}>
                    {registerRow(L.register.redirect_uri, register.redirectUri)}
                    {registerRow(L.register.post_logout_redirect_uri, postLogout || undefined)}
                </Box>
            </Alert>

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
                    {current?.state === "done" && (current.result.status === true
                        ? <Typography variant="body2" color="success.main" sx={{ display: "flex", alignItems: "center", gap: 0.5 }}><Icon.Success fontSize="small" />{L.test.ok.replace("{issuer}", oidc?.issuer ?? "")}</Typography>
                        // When the missing environment variable name is known, only the box below is shown (the wording for the review screen says "the name is in the form")
                        : !current.result.missing_env?.length && <Typography variant="body2" color="error" sx={{ display: "flex", alignItems: "center", gap: 0.5, whiteSpace: "pre-line" }}><Icon.Error fontSize="small" />{statusText(current.result.status)}</Typography>)}
                </Box>
                {showErrors && (!value.issuer_url || !value.client_id || !value.client_secret) && <Typography variant="caption" color="error">{L.test.required}</Typography>}
                {current?.state === "done" && !!current.result.missing_env?.length && (
                    <Alert severity="error">{L.test.env_missing.replace("{names}", current.result.missing_env.join(ListSeparator()))}</Alert>
                )}
                {current?.state === "error" && <Alert severity="warning">{L.test.request_failed.replace("{message}", current.message)}</Alert>}
                {/* An IdP without a logout endpoint (Cognito, etc.) needs logout_url */}
                {oidc && !oidc.end_session_endpoint && !value.logout_url && (
                    <Alert severity="warning">{isCognito ? L.test.no_end_session_cognito : L.test.no_end_session}</Alert>
                )}
            </Box>

            <Divider />

            <Accordion variant="outlined" disableGutters>
                <AccordionSummary expandIcon={<Icon.Expand />}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.advanced.title}</Typography>
                </AccordionSummary>
                <AccordionDetails style={styles.advanced}>
                    <Autocomplete
                        multiple
                        freeSolo
                        size="small"
                        options={["openid", "profile", "email", "offline_access"]}
                        value={_.isArray(value.scopes) ? (value.scopes as string[]) : []}
                        onChange={(_e, v) => setOptional("scopes", _.uniq((v as string[]).map(s => s.trim()).filter(Boolean)))}
                        renderValue={(v, getItemProps) => v.map((s, i) => <Chip size="small" label={s} {...getItemProps({ index: i })} key={s} />)}
                        renderInput={p => <TextField {...p} label={L.advanced.scopes} placeholder={_.isEmpty(value.scopes) ? "openid profile email" : undefined} helperText={L.advanced.scopes_hint} />}
                        sx={{ gridColumn: "1 / -1" }}
                    />
                    <FormControlLabel
                        control={<Switch size="small" checked={value.require_mfa === true} onChange={(_e, v) => setOptional("require_mfa", v || undefined)} />}
                        label={L.advanced.require_mfa}
                    />
                    {showAcr && <TextField size="small" label={L.advanced.require_acr} value={value.require_acr ?? ""} onChange={e => setOptional("require_acr", e.target.value)} />}
                    {isCognito && <Typography variant="caption" color="text.secondary" sx={{ gridColumn: "1 / -1", whiteSpace: "pre-line" }}>{L.advanced.assurance_cognito}</Typography>}
                    <TextField
                        size="small"
                        type="number"
                        label={L.advanced.max_age_seconds}
                        value={value.max_age_seconds ?? ""}
                        onChange={e => setOptional("max_age_seconds", e.target.value === "" ? undefined : _.toNumber(e.target.value) ?? undefined)}
                        placeholder="28800"
                        slotProps={{ inputLabel: { shrink: true } }}
                    />
                    {/* The strength of authentication is read from a claim of the ID token. Setting it for an IdP that does not emit the claim would let nobody through OIDC sign-in */}
                    {(RequireMfaEnabled(value.require_mfa) || !!value.require_acr || !!value.max_age_seconds) && (
                        <Alert severity="warning" sx={{ gridColumn: "1 / -1", whiteSpace: "pre-line" }}>{L.advanced.assurance_hint}</Alert>
                    )}
                    <TextField
                        size="small"
                        label={L.advanced.logout_url}
                        value={value.logout_url ?? ""}
                        onChange={e => setOptional("logout_url", e.target.value)}
                        helperText={isCognito ? L.advanced.logout_url_cognito : undefined}
                        disabled={isCognito}
                        sx={{ gridColumn: "1 / -1" }}
                        slotProps={{
                            htmlInput: { style: styles.url },
                            input: isCognito ? undefined : { endAdornment: <HelpAdornment id="settings.auth" label={L.advanced.logout_url} text={L.advanced.logout_url_hint} /> },
                        }}
                    />
                    <TextField
                        size="small"
                        label={L.advanced.post_logout_redirect_uri}
                        value={value.post_logout_redirect_uri ?? ""}
                        onChange={e => setOptional("post_logout_redirect_uri", e.target.value, isCognito)}
                        placeholder={register.postLogout}
                        sx={{ gridColumn: "1 / -1" }}
                        slotProps={{ inputLabel: { shrink: true } }}
                    />
                </AccordionDetails>
            </Accordion>

            <FirstAdminRolesFields value={value} values={values} onChange={onChange} mode={mode} />
            <NewUserFields value={value} onChange={onChange} onReplace={onReplace} mode={mode} />
        </Box>
    )
}

export default OidcForm
