import { PreTypography } from "@_components/preTypography"
import UseApiManager from "@_manager/api"
import { HelpAdornment, HelpTip, WithHelp } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import { LocaleKeys, LocaleLabel, LocaleTag } from "@_src/locales/keys"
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
    FormControlLabel,
    MenuItem,
    Switch,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import { ENV_REF_PREFIX, EnvRefsOf, IsExpandableEnvName } from "kazamap-shared/setup/env"
import { ApplyMailPreset, DetectMailPreset, MAIL_PRESETS, MailFromAddress, SesIamPolicy, type MailPreset } from "kazamap-shared/setup/mail_presets"
import { RestoreSecrets } from "kazamap-shared/setup/secrets"
import type { AnyObject } from "kazamap-shared/types"
import type { ValidMailResult } from "kazamap-shared/types/setup"
import { useCallback, useState } from "react"
import { SecretInput } from "./secret_input"
import type { SectionFormProps } from "./types"
import { ListSeparator } from "@_locales/punct"

// Form of how mail is sent (mail). Choose not to use it (default) or a preset (shared/setup/mail_presets.ts), and ask only what the preset needs.
// The connection check is POST /setup/valid_mail (it sends nothing). Whether mail arrives (SPF, DKIM, DMARC, SES sandbox) cannot be fixed by kazamap, so only guidance is shown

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
    policy: {
        fontFamily: "monospace",
        fontSize: "0.75rem",
        whiteSpace: "pre",
        overflowX: "auto",
        padding: "0.5rem 0.75rem",
        borderRadius: 4,
    },
} satisfies StyleSet

/** Values kept when the preset is switched */
const CARRIED_KEYS = ["from", "default_locale"]


type PresetChoice = MailPreset["id"] | "none"

type TestState =
    | { state: "running", key: string }
    | { state: "done", key: string, result: ValidMailResult }
    | { state: "error", key: string, message: string }

/** The set of values that were checked (when it changes, the result is stale; the language of the text does not matter) */
const testKey = (v: AnyObject) => JSON.stringify(_.omit(v, ["default_locale"]))

/** Display name of how mail is sent (customize.mail of the locale; "Other SMTP" when absent). Also used by the summary (sections/index.ts) */
export const MailPresetLabel = (preset: MailPreset, L: { preset_labels: Record<string, string>, other: string }): string =>
    L.preset_labels[preset.id] ?? L.other

/** A multi-line locale text (with the indentation of a template string): trims each line and keeps only the newlines */
const plainLines = (text: string) => text.split("\n").map(l => l.trim()).filter(Boolean).join("\n")

const MailForm = ({ mode, value, base, onChange, onReplace, memory }: SectionFormProps) => {

    const { customize: { mail: L }, progress: { status: statusLabels, error_fallback }, settings: { forms: LS } } = useSetupLocale()
    const { PostFirst } = UseApiManager()

    const used = !_.isEmpty(value)
    const [{ preset, fields }, setPresetState] = useState(() => DetectMailPreset(value))
    // Last fields and values per preset (restored when switching back, credentials too; same as the per-method values of the auth form) and the value before "Do not use"
    const last = (memory.mail ??= { fields: {}, values: {} }) as {
        fields: Partial<Record<string, Record<string, string>>>
        values: Partial<Record<string, AnyObject>>
        unused?: AnyObject
    }
    const [showErrors, setShowErrors] = useState(false)
    const [test, setTest] = useState<TestState>()
    const [copied, setCopied] = useState(false)

    // The same rule as the api's (base still holds the marker, which is enough to compare), so the field says it before a test or a save does
    const reenterPassword = RestoreSecrets("mail", value, base).errors.includes("pass")

    const key = testKey(value)
    const current = test?.key === key ? test : undefined

    const onChangePreset = (id: PresetChoice | null) => {
        if (!id || id === (used ? preset.id : "none")) { return }
        setShowErrors(false)
        if (used) {
            last.fields[preset.id] = fields
            last.values[preset.id] = value
        }
        if (id === "none") {
            last.unused = value
            onReplace({})
            return
        }
        const next = MAIL_PRESETS.find(p => p.id === id)!
        const nextFields = last.fields[next.id] ?? {}
        setPresetState({ preset: next, fields: nextFields })
        // When returning from "Do not use", start from the previous value. Values independent of the preset (sender, etc.) carry over from the current one
        const from = used ? value : last.unused ?? {}
        const remembered = last.values[next.id]
        onReplace(remembered
            ? { ...remembered, ..._.pick(from, CARRIED_KEYS) }
            // Removes the values built by the previous preset, then builds with the new one
            : ApplyMailPreset(_.omit(from, DetectMailPreset(from).preset.keys), next, nextFields))
    }

    const onChangeField = (k: string, v: string) => {
        const nextFields = { ...fields, [k]: v }
        setPresetState({ preset, fields: nextFields })
        onReplace(ApplyMailPreset(value, preset, nextFields))
    }

    /** Emptying removes the key */
    const setOptional = (k: string, v: unknown) =>
        v === undefined || v === "" ? onReplace(_.omit(value, [k])) : onChange({ [k]: v })

    const fromHasEnv = EnvRefsOf(value.from).length > 0
    const fromInvalid = !!_.trim(String(value.from ?? "")) && !fromHasEnv && !MailFromAddress(String(value.from))
    const isOther = preset.id === "other"
    /** Whether something required before checking is missing */
    const incomplete = !_.trim(String(value.from ?? "")) || fromInvalid
        || preset.fields.some(f => f.required && !_.trim(fields[f.key] ?? ""))
        || (isOther && !_.trim(String(value.host ?? "")))
        || (preset.credentials === "required" && (!_.trim(String(value.user ?? "")) || !_.trim(String(value.pass ?? ""))))

    const onTest = useCallback(async () => {
        if (incomplete) { setShowErrors(true); return }
        const k = testKey(value)
        setTest({ state: "running", key: k })
        try {
            const result = await PostFirst<ValidMailResult>("setup/valid_mail", value)
            setTest({ state: "done", key: k, result: result ?? { status: "system_error" } })
        } catch (e) {
            setTest({ state: "error", key: k, message: String((e as Error)?.message ?? e) })
        }
    }, [value, incomplete, PostFirst])

    const statusText = (code: string) => (statusLabels as AnyObject<string>)[code] ?? error_fallback
    const required = (v: unknown) => showErrors && !_.trim(String(v ?? ""))
    /** Adds, to a field written as ${NAME}, which environment variable it is read from (it is empty if it was not passed to the API container). The API does not read names that do not start with KZ_ENV_ */
    const envHint = (v: unknown) => {
        const names = EnvRefsOf(v)
        const denied = names.filter(name => !IsExpandableEnvName(name))
        if (denied.length) { return L.env_not_allowed.replace("{names}", denied.join(ListSeparator())).replace("{prefix}", ENV_REF_PREFIX) }
        return names.length ? L.env_hint.replace("{names}", names.join(ListSeparator())) : undefined
    }
    const policy = preset.id === "ses_api" ? SesIamPolicy(value) : ""
    const copyPolicy = () => {
        void navigator.clipboard?.writeText(policy)
        setCopied(true)
    }

    const presetToggle = (
        <Box style={styles.group}>
            {/* The explanation of the chosen method (when nothing is sent, per-provider guidance, and how to write ${KZ_ENV_...} for methods that take a password) is in the "?" */}
            <WithHelp
                id="settings.mail"
                label={L.preset_title}
                text={used ? [plainLines(L.guides[preset.id]), ...(preset.credentials !== "none" ? [L.secret_hint] : [])].join("\n") : plainLines(L.none_description)}
            >
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.preset_title}</Typography>
            </WithHelp>
            <ToggleButtonGroup size="small" exclusive value={used ? preset.id : "none"} onChange={(_e, v) => onChangePreset(v)} sx={{ flexWrap: "wrap" }}>
                <ToggleButton value="none" sx={{ textTransform: "none" }}>{mode === "settings" ? LS.mail_none : L.none}</ToggleButton>
                {MAIL_PRESETS.map(p => <ToggleButton key={p.id} value={p.id} sx={{ textTransform: "none" }}>{MailPresetLabel(p, L)}</ToggleButton>)}
            </ToggleButtonGroup>
        </Box>
    )

    if (!used) {
        return (
            <Box style={styles.root}>
                {presetToggle}
            </Box>
        )
    }

    const ses = current?.state === "done" && current.result.status === true ? current.result.ses : undefined

    return (
        <Box style={styles.root}>
            {presetToggle}

            {preset.id === "ses_api" && (
                <Box style={styles.group}>
                    <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                        <Box sx={{ flex: 1 }}>
                            <WithHelp id="settings.mail" label={L.iam_policy.title} text={L.iam_policy.description}>
                                <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.iam_policy.title}</Typography>
                            </WithHelp>
                        </Box>
                        <Button size="small" startIcon={<Icon.Copy fontSize="small" />} onClick={copyPolicy}>{copied ? L.iam_policy.copied : L.iam_policy.copy}</Button>
                    </Box>
                    <Box component="pre" style={styles.policy} sx={{ bgcolor: "action.hover", m: 0 }}>{policy}</Box>
                </Box>
            )}

            <Box style={styles.row}>
                <TextField
                    size="small"
                    required
                    label={L.from}
                    placeholder="kazamap <noreply@example.jp>"
                    value={value.from ?? ""}
                    onChange={e => onChange({ from: e.target.value })}
                    error={required(value.from) || fromInvalid}
                    helperText={fromInvalid ? L.from_invalid : envHint(value.from) ?? L.from_hint}
                    slotProps={{ inputLabel: { shrink: true } }}
                    style={styles.grow}
                />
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
                        helperText={(L.field_hints as AnyObject<string>)[`${preset.id}_${f.key}`]}
                        slotProps={{ inputLabel: { shrink: true } }}
                        style={styles.grow}
                    />
                ))}
            </Box>

            {isOther && (
                <Box style={{ ...styles.row, alignItems: "center" }}>
                    <TextField
                        size="small"
                        required
                        label={L.host}
                        value={value.host ?? ""}
                        onChange={e => onChange({ host: e.target.value })}
                        error={required(value.host)}
                        style={styles.grow}
                    />
                    <TextField
                        size="small"
                        type="number"
                        label={L.port}
                        value={value.port ?? ""}
                        placeholder={value.secure === true ? "465" : "587"}
                        onChange={e => setOptional("port", e.target.value === "" ? undefined : _.toNumber(e.target.value))}
                        slotProps={{ inputLabel: { shrink: true } }}
                        style={styles.small}
                    />
                    <FormControlLabel
                        control={<Switch size="small" checked={value.secure === true} onChange={(_e, on) => setOptional("secure", on || undefined)} />}
                        label={L.secure}
                    />
                </Box>
            )}

            {preset.credentials !== "none" && (
                <Box style={styles.row}>
                    <TextField
                        size="small"
                        required={preset.credentials === "required"}
                        label={preset.id === "gmail" ? L.user_gmail : L.user}
                        value={value.user ?? ""}
                        onChange={e => setOptional("user", e.target.value)}
                        error={preset.credentials === "required" && required(value.user)}
                        helperText={envHint(value.user)}
                        autoComplete="off"
                        style={styles.grow}
                    />
                    <Box style={styles.grow}>
                        <SecretInput
                            size="small"
                            fullWidth
                            required={preset.credentials === "required"}
                            label={preset.id === "gmail" ? L.pass_gmail : L.pass}
                            value={value.pass}
                            original={base.pass}
                            onChange={v => setOptional("pass", v)}
                            error={preset.credentials === "required" && required(value.pass)}
                            helperText={envHint(value.pass)}
                            reenter={reenterPassword}
                            autoComplete="new-password"
                        />
                    </Box>
                </Box>
            )}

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
                    <HelpTip id="settings.mail" label={L.test.button} text={mode === "settings" ? LS.mail_no_send : L.test.no_send} />
                    {current?.state === "done" && (current.result.status === true
                        ? <Typography variant="body2" color="success.main" sx={{ display: "flex", alignItems: "center", gap: 0.5 }}><Icon.Success fontSize="small" />{L.test.ok}</Typography>
                        : !current.result.missing_env?.length && <Typography variant="body2" color="error" sx={{ display: "flex", alignItems: "center", gap: 0.5, whiteSpace: "pre-line" }}><Icon.Error fontSize="small" />{statusText(current.result.status)}</Typography>)}
                </Box>
                {showErrors && incomplete && <Typography variant="caption" color="error">{L.test.required}</Typography>}
                {current?.state === "done" && !!current.result.missing_env?.length && (
                    <Alert severity="error">{L.test.env_missing.replace("{names}", current.result.missing_env.join(ListSeparator()))}</Alert>
                )}
                {ses?.sandbox && (
                    <Alert severity="warning" sx={{ whiteSpace: "pre-line" }}>{L.test.ses_sandbox.replace("{max}", String(ses.max_24_hour_send ?? "-"))}</Alert>
                )}
                {current?.state === "error" && <Alert severity="warning">{L.test.request_failed.replace("{message}", current.message)}</Alert>}
            </Box>

            <Accordion variant="outlined" disableGutters>
                <AccordionSummary expandIcon={<Icon.Expand />}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.delivery.title}</Typography>
                </AccordionSummary>
                <AccordionDetails>
                    <PreTypography variant="body2">{plainLines(L.delivery.body)}</PreTypography>
                </AccordionDetails>
            </Accordion>

            <Accordion variant="outlined" disableGutters>
                <AccordionSummary expandIcon={<Icon.Expand />}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.advanced.title}</Typography>
                </AccordionSummary>
                <AccordionDetails style={styles.group}>
                    <TextField
                        select
                        size="small"
                        label={L.advanced.default_locale}
                        value={value.default_locale ?? ""}
                        onChange={e => setOptional("default_locale", e.target.value)}
                        slotProps={{
                            inputLabel: { shrink: true },
                            select: { displayEmpty: true },
                            // The guidance for the notification destination (notify in YAML) is also in this "?"
                            input: { endAdornment: <HelpAdornment select id="settings.mail" label={L.advanced.default_locale} text={[L.advanced.default_locale_hint, L.advanced.notify_hint].join("\n")} /> },
                        }}
                        sx={{ maxWidth: 360 }}
                    >
                        <MenuItem value="">{L.advanced.default_locale_default}</MenuItem>
                        {/* The choices for the text language when the user's language is unknown are the languages the screen can choose (English of the core and the languages of the packs in the build) */}
                        {LocaleKeys().map(l => <MenuItem key={l} value={l} lang={LocaleTag(l)}>{LocaleLabel(l)}</MenuItem>)}
                    </TextField>
                </AccordionDetails>
            </Accordion>
        </Box>
    )
}

export default MailForm
