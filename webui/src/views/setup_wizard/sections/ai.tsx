import { PreTypography } from "@_components/preTypography"
import UseApiManager from "@_manager/api"
import { HelpAdornment, HelpTip, WithHelp } from "@_components/help_tip"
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
    Chip,
    Button,
    CircularProgress,
    FormControlLabel,
    FormGroup,
    MenuItem,
    Switch,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Typography,
} from "@mui/material"
import _ from "ansuko"
import { AI_DEFAULT_ANTHROPIC_MODEL, AI_DEFAULT_OLLAMA_BASE_URL, AI_KEY_ENV_EXAMPLES, AI_KEY_REQUIRED_PROVIDERS, AI_MODEL_CANDIDATES, type AiModelCandidate } from "kazamap-shared/setup/ai_models"
import { ENV_REF_PREFIX, EnvRefsOf, IsExpandableEnvName } from "kazamap-shared/setup/env"
import { IsSecretMark } from "kazamap-shared/setup/secrets"
import type { AnyObject } from "kazamap-shared/types"
import { AI_DRAFT_DEFAULT_MAX_BODY_BYTES, AI_DRAFT_DEFAULT_TTL_DAYS } from "kazamap-shared/types/ai"
import {
    MCP_OAUTH_DEFAULT_ACCESS_TOKEN_TTL_SEC, MCP_OAUTH_DEFAULT_REDIRECT_URIS, MCP_OAUTH_DEFAULT_REFRESH_TOKEN_TTL_DAYS,
    MCP_OAUTH_MAX_ACCESS_TOKEN_TTL_SEC, MCP_OAUTH_MAX_REFRESH_TOKEN_TTL_DAYS,
} from "kazamap-shared/types/mcp_oauth"
import { AI_PROVIDERS, type AiProvider } from "kazamap-shared/types/import_assist"
import { ACCESS_ROLES } from "kazamap-shared/types/queries"
import { AI_EFFORTS, type ValidAiResult } from "kazamap-shared/types/setup"
import { useCallback, useState } from "react"
import { AI_CHAT_ONLY_PROVIDERS, AI_FORM_PROVIDERS, AI_ORG_KEYS, IsAiKeyPlaintext, IsAiOllamaLocalhost, IsSecretEncryption } from "./ai_rules"
import { IsStrictDb } from "./db_strict"
import { SecretInput } from "./secret_input"
import type { SectionFormProps } from "./types"
import { ListSeparator } from "@_locales/punct"

// Form of the AI settings (ai in app.yaml). The organization key provider is chosen with a toggle, and only the fields that provider needs are asked.
// The connection test is POST /setup/valid_ai (by default it only reads the model list, which costs nothing). "Send once" (send: true) is only on the settings screen (the API also allows it only for an admin after setup).
// "Do not use" removes only the organization key fields; personal keys and drafts (user_key, draft) and keys the form does not know are kept.
// user_key.access, draft.ttl_days and draft.max_body_bytes are shown even when no organization key is used (personal keys and drafts work without an organization key).
// mcp_oauth (connections from AI clients) is also shown regardless of the organization key. Its redirect allow list only applies in strict mode.

const MB = 1024 * 1024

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
        width: 160,
    },
    option: {
        display: "flex",
        justifyContent: "space-between",
        gap: "1rem",
        width: "100%",
    },
} satisfies StyleSet

/** Fields per provider (not carried over when switching: remembered per provider and restored when switching back) */
const PROVIDER_KEYS = ["model", "api_key", "base_url", "effort"]

type ProviderChoice = AiProvider | "none"

type TestState =
    | { state: "running", key: string, send: boolean }
    | { state: "done", key: string, send: boolean, result: ValidAiResult }
    | { state: "error", key: string, send: boolean, message: string }

/** The set of values that were checked (when it changes, the result is stale; who can use it, the wait time, user_key and draft do not matter) */
const testKey = (v: AnyObject) => JSON.stringify(_.pick(v, ["provider", ...PROVIDER_KEYS]))

/** A multi-line locale text (with the indentation of a template string): trims each line and keeps only the newlines */
const plainLines = (text: string) => text.split("\n").map(l => l.trim()).filter(Boolean).join("\n")

/** Whether the row is loopback (localhost, 127.0.0.1, [::1]); it is allowed by a switch, not by the allow list */
const redirectLineLoopback = (line: string) => {
    try {
        return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(line).hostname)
    } catch {
        return false
    }
}

/** Whether a lifetime value is within the range of CheckAiConfig (an integer from 1 up to the maximum; absent is fine) */
const ttlValid = (v: unknown, max: number) => _.isNil(v) || (Number.isInteger(v) && (v as number) > 0 && (v as number) <= max)

/** Form to write in the allow list (normalized as a URL, e.g. host in lowercase; a row that cannot be written is kept as is, and the API stops it with invalid_parameter) */
const normalizeRedirectLine = (line: string) => redirectLineValid(line) ? new URL(line).href : line

/** Whether a row of the redirect allow list can be written (an https URL without a fragment; CheckAiConfig of the API also accepts loopback, but loopback is allowed by allow_loopback) */
const redirectLineValid = (line: string) => {
    try {
        const u = new URL(line)
        return u.protocol === "https:" && !line.includes("#") && !u.username && !u.password
    } catch {
        return false
    }
}

const AiForm = ({ mode, value, base, values, onChange, onReplace, memory }: SectionFormProps) => {

    const { customize: { ai: L }, progress: { status: statusLabels, error_fallback }, settings: { forms: LS } } = useSetupLocale()
    const { PostFirst } = UseApiManager()
    const settings = mode === "settings"

    const provider = value.provider as string | undefined
    const used = !!provider
    const known = used && (AI_PROVIDERS as readonly string[]).includes(provider!)
    // Last values of the per-provider fields (restored when switching back, including key markers) and the organization key fields before "Do not use"
    const last = (memory.ai ??= { values: {} }) as {
        values: Partial<Record<string, AnyObject>>
        unused?: AnyObject
    }
    const [showErrors, setShowErrors] = useState(false)
    const [test, setTest] = useState<TestState>()

    const key = testKey(value)
    const current = test?.key === key ? test : undefined
    // A configuration that encrypts settings secrets (a key entered in plaintext is also written as ciphertext in app.yaml)
    const encrypted = IsSecretEncryption(values)

    const onChangeProvider = (next: ProviderChoice | null) => {
        if (!next || next === (provider ?? "none")) { return }
        setShowErrors(false)
        if (used) { last.values[provider!] = _.pick(value, PROVIDER_KEYS) }
        if (next === "none") {
            last.unused = _.pick(value, AI_ORG_KEYS)
            onReplace(_.omit(value, AI_ORG_KEYS))
            return
        }
        // Fields that do not depend on the provider (who can use it, the wait time, user_key, draft, unknown keys) are carried over. When returning from "Do not use", the previous access and wait time come back too
        const carried = used ? _.omit(value, ["provider", ...PROVIDER_KEYS]) : { ..._.omit(last.unused ?? {}, ["provider", ...PROVIDER_KEYS]), ...value }
        onReplace({ provider: next, ...(last.values[next] ?? {}), ...carried })
    }

    /** Emptying the field removes the key */
    const setOptional = (k: string, v: unknown) =>
        v === undefined || v === "" || v === null ? onReplace(_.omit(value, [k])) : onChange({ [k]: v })

    const keyRequired = known && AI_KEY_REQUIRED_PROVIDERS.includes(provider as AiProvider)
    const modelRequired = known && provider !== "anthropic"
    const filled = (v: unknown) => IsSecretMark(v) || !!_.trim(String(v ?? ""))
    /** Whether something required before checking is missing */
    const incomplete = !known || (keyRequired && !filled(value.api_key)) || (modelRequired && !filled(value.model))
    const required = (v: unknown) => showErrors && !filled(v)

    const onTest = useCallback(async (send: boolean) => {
        if (incomplete) { setShowErrors(true); return }
        const k = testKey(value)
        setTest({ state: "running", key: k, send })
        try {
            const result = await PostFirst<ValidAiResult>("setup/valid_ai", send ? { ...value, send: true } : value)
            setTest({ state: "done", key: k, send, result: result ?? { status: "system_error" } })
        } catch (e) {
            setTest({ state: "error", key: k, send, message: String((e as Error)?.message ?? e) })
        }
    }, [value, incomplete, PostFirst])

    const statusText = (code: string) => (statusLabels as AnyObject<string>)[code] ?? error_fallback
    /** Adds, to a field written as ${NAME}, which environment variable it is read from. The API does not read names that do not start with KZ_ENV_ (same as the mail form) */
    const envHint = (v: unknown) => {
        const names = EnvRefsOf(v)
        const denied = names.filter(name => !IsExpandableEnvName(name))
        if (denied.length) { return L.env_not_allowed.replace("{names}", denied.join(ListSeparator())).replace("{prefix}", ENV_REF_PREFIX) }
        return names.length ? L.env_hint.replace("{names}", names.join(ListSeparator())) : undefined
    }
    const providerLabel = (p: string) => (L.providers as AnyObject<string>)[p] ?? p

    // Personal key (user_key.access). Emptying removes access, and when user_key becomes empty the whole user_key is removed
    const userKey = (_.isPlainObject(value.user_key) ? value.user_key : {}) as AnyObject
    const setUserKeyAccess = (v: string) => {
        const next = v ? { ...userKey, access: v } : _.omit(userKey, ["access"])
        onReplace(_.isEmpty(next) ? _.omit(value, ["user_key"]) : { ...value, user_key: next })
    }
    const userKeyBox = (
        <Box style={styles.group}>
            <WithHelp id="settings.ai_user_key" label={L.user_key.title} text={[L.user_key.description, L.user_key.access_hint].join("\n")}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.user_key.title}</Typography>
            </WithHelp>
            <Box style={styles.row}>
                <TextField
                    select
                    size="small"
                    label={L.user_key.access}
                    value={typeof userKey.access === "string" ? userKey.access : ""}
                    onChange={e => setUserKeyAccess(e.target.value)}
                    slotProps={{ inputLabel: { shrink: true }, select: { displayEmpty: true } }}
                    style={styles.grow}
                >
                    <MenuItem value="">{L.advanced.access_default}</MenuItem>
                    {Object.keys(ACCESS_ROLES).map(a => <MenuItem key={a} value={a}>{(L.advanced.access_items as AnyObject<string>)[a] ?? a}</MenuItem>)}
                </TextField>
            </Box>
        </Box>
    )

    // Automatic translation of imports (auto_translate). It is on by default, so only the ones turned off are written as false, and when both are on auto_translate is removed
    const autoTranslate = (_.isPlainObject(value.auto_translate) ? value.auto_translate : {}) as AnyObject
    const setAutoTranslate = (key: "table_names" | "column_names", on: boolean) => {
        const next = on ? _.omit(autoTranslate, [key]) : { ...autoTranslate, [key]: false }
        onReplace(_.isEmpty(next) ? _.omit(value, ["auto_translate"]) : { ...value, auto_translate: next })
    }
    const autoTranslateBox = (
        <Box style={styles.group}>
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.auto_translate.title}</Typography>
            <FormGroup sx={{ gap: 1 }}>
                {(["table_names", "column_names"] as const).map(k => (
                    <FormControlLabel
                        key={k}
                        control={<Switch size="small" checked={autoTranslate[k] !== false} onChange={e => setAutoTranslate(k, e.target.checked)} />}
                        label={<Typography variant="body2">{L.auto_translate[k]}</Typography>}
                    />
                ))}
            </FormGroup>
        </Box>
    )

    // Drafts made by the AI (draft). An emptied field is removed, and when draft becomes empty the whole draft is removed. The limit is asked in MB and written in bytes
    const draft = (_.isPlainObject(value.draft) ? value.draft : {}) as AnyObject
    const setDraft = (key: "ttl_days" | "max_body_bytes", v: number | null | undefined) => {
        const next = _.isNil(v) ? _.omit(draft, [key]) : { ...draft, [key]: v }
        onReplace(_.isEmpty(next) ? _.omit(value, ["draft"]) : { ...value, draft: next })
    }
    const draftBox = (
        <Box style={styles.group}>
            <WithHelp id="settings.ai_draft" label={L.draft.title} text={L.draft.description}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.draft.title}</Typography>
            </WithHelp>
            <Box style={styles.row}>
                <TextField
                    size="small"
                    type="number"
                    label={L.draft.ttl_days}
                    value={draft.ttl_days ?? ""}
                    placeholder={String(AI_DRAFT_DEFAULT_TTL_DAYS)}
                    onChange={e => setDraft("ttl_days", e.target.value === "" ? undefined : _.toNumber(e.target.value))}
                    error={!_.isNil(draft.ttl_days) && !(typeof draft.ttl_days === "number" && draft.ttl_days > 0)}
                    helperText={L.draft.ttl_days_hint}
                    slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: 1 } }}
                    style={styles.grow}
                />
                <TextField
                    size="small"
                    type="number"
                    label={L.draft.max_body_mb}
                    value={typeof draft.max_body_bytes === "number" ? draft.max_body_bytes / MB : ""}
                    placeholder={String(AI_DRAFT_DEFAULT_MAX_BODY_BYTES / MB)}
                    onChange={e => { const mb = _.toNumber(e.target.value); setDraft("max_body_bytes", e.target.value === "" || _.isNil(mb) ? undefined : Math.round(mb * MB)) }}
                    error={!_.isNil(draft.max_body_bytes) && !(Number.isInteger(draft.max_body_bytes) && draft.max_body_bytes > 0)}
                    helperText={L.draft.max_body_hint}
                    slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: 0.1, step: 0.1 }, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                    style={styles.grow}
                />
            </Box>
        </Box>
    )

    // Connections from AI clients (mcp_oauth). An emptied field is removed, and when mcp_oauth becomes empty the whole mcp_oauth is removed. Lifetimes are asked in minutes and written in seconds
    const mcpOauth = (_.isPlainObject(value.mcp_oauth) ? value.mcp_oauth : {}) as AnyObject
    const setMcpOauth = (key: string, v: unknown) => {
        const next = _.isNil(v) ? _.omit(mcpOauth, [key]) : { ...mcpOauth, [key]: v }
        onReplace(_.isEmpty(next) ? _.omit(value, ["mcp_oauth"]) : { ...value, mcp_oauth: next })
    }
    const strict = IsStrictDb(values.db)
    // The allow list is held as text so a half-written row (empty line, partial URL) is kept. It is not written when equal to the default (it follows if the default changes)
    const redirectUris: string[] = Array.isArray(mcpOauth.redirect_uris) ? mcpOauth.redirect_uris.filter((u: unknown): u is string => typeof u === "string") : MCP_OAUTH_DEFAULT_REDIRECT_URIS
    const [redirectText, setRedirectText] = useState(() => redirectUris.join("\n"))
    const redirectLines = redirectText.split("\n").map(l => l.trim()).filter(Boolean)
    const redirectInvalid = redirectLines.filter(l => !redirectLineValid(l))
    const redirectLoopback = redirectInvalid.filter(redirectLineLoopback)
    const changeRedirectText = (text: string) => {
        setRedirectText(text)
        const lines = text.split("\n").map(l => l.trim()).filter(Boolean).map(normalizeRedirectLine)
        setMcpOauth("redirect_uris", _.isEqual(lines, MCP_OAUTH_DEFAULT_REDIRECT_URIS) ? undefined : lines)
    }
    const accessTtlMin = typeof mcpOauth.access_token_ttl_sec === "number" ? mcpOauth.access_token_ttl_sec / 60 : ""
    const mcpOauthBox = (
        <Box style={styles.group}>
            <WithHelp id="settings.ai_mcp_oauth" label={L.mcp_oauth.title} text={[L.mcp_oauth.description, L.mcp_oauth.access_hint].join("\n")}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.mcp_oauth.title}</Typography>
            </WithHelp>
            <Box style={styles.row}>
                <TextField
                    select
                    size="small"
                    label={L.mcp_oauth.access}
                    value={typeof mcpOauth.access === "string" ? mcpOauth.access : ""}
                    onChange={e => setMcpOauth("access", e.target.value || undefined)}
                    slotProps={{ inputLabel: { shrink: true }, select: { displayEmpty: true } }}
                    style={styles.grow}
                >
                    <MenuItem value="">{L.advanced.access_default}</MenuItem>
                    {Object.keys(ACCESS_ROLES).map(a => <MenuItem key={a} value={a}>{(L.advanced.access_items as AnyObject<string>)[a] ?? a}</MenuItem>)}
                </TextField>
            </Box>
            {mcpOauth.access !== "none" && (
                <>
                    <Box style={styles.row}>
                        <TextField
                            size="small"
                            type="number"
                            label={L.mcp_oauth.access_token_ttl}
                            value={accessTtlMin}
                            placeholder={String(MCP_OAUTH_DEFAULT_ACCESS_TOKEN_TTL_SEC / 60)}
                            onChange={e => { const min = _.toNumber(e.target.value); setMcpOauth("access_token_ttl_sec", e.target.value === "" || _.isNil(min) ? undefined : Math.round(min * 60)) }}
                            error={!ttlValid(mcpOauth.access_token_ttl_sec, MCP_OAUTH_MAX_ACCESS_TOKEN_TTL_SEC)}
                            helperText={L.mcp_oauth.access_token_ttl_hint}
                            slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: 1, max: MCP_OAUTH_MAX_ACCESS_TOKEN_TTL_SEC / 60, step: 1 } }}
                            style={styles.grow}
                        />
                        <TextField
                            size="small"
                            type="number"
                            label={L.mcp_oauth.refresh_token_ttl}
                            value={mcpOauth.refresh_token_ttl_days ?? ""}
                            placeholder={String(MCP_OAUTH_DEFAULT_REFRESH_TOKEN_TTL_DAYS)}
                            onChange={e => setMcpOauth("refresh_token_ttl_days", e.target.value === "" ? undefined : _.toNumber(e.target.value))}
                            error={!ttlValid(mcpOauth.refresh_token_ttl_days, MCP_OAUTH_MAX_REFRESH_TOKEN_TTL_DAYS)}
                            helperText={L.mcp_oauth.refresh_token_ttl_hint}
                            slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: 1, max: MCP_OAUTH_MAX_REFRESH_TOKEN_TTL_DAYS, step: 1 }, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                            style={styles.grow}
                        />
                    </Box>
                    {/* The redirect allow list and loopback only take effect in strict mode (simple mode accepts any https or loopback URL) */}
                    {strict && (
                        <>
                            <TextField
                                size="small"
                                multiline
                                minRows={3}
                                label={L.mcp_oauth.redirect_uris}
                                value={redirectText}
                                onChange={e => changeRedirectText(e.target.value)}
                                error={redirectInvalid.length > 0}
                                helperText={redirectInvalid.length > 0
                                    ? [L.mcp_oauth.redirect_uris_invalid.replace("{lines}", redirectInvalid.join(ListSeparator())), ...(redirectLoopback.length ? [L.mcp_oauth.redirect_uris_loopback] : [])].join("\n")
                                    : L.mcp_oauth.redirect_uris_hint}
                                slotProps={{ inputLabel: { shrink: true }, htmlInput: { sx: { fontFamily: "monospace", fontSize: "0.85rem" } }, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                            />
                            {!_.isNil(mcpOauth.redirect_uris) && (
                                <Box>
                                    <Button size="small" onClick={() => changeRedirectText(MCP_OAUTH_DEFAULT_REDIRECT_URIS.join("\n"))}>{L.mcp_oauth.redirect_uris_reset}</Button>
                                </Box>
                            )}
                            <Box>
                                <FormControlLabel
                                    control={<Switch size="small" checked={mcpOauth.allow_loopback !== false} onChange={e => setMcpOauth("allow_loopback", e.target.checked ? undefined : false)} />}
                                    label={<Typography variant="body2">{L.mcp_oauth.allow_loopback}</Typography>}
                                />
                                <Typography variant="caption" color="text.secondary" component="div" sx={{ ml: 5.5 }}>{L.mcp_oauth.allow_loopback_hint}</Typography>
                            </Box>
                        </>
                    )}
                </>
            )}
        </Box>
    )

    // The explanation of the chosen provider (when not used, where it sends and what, how to write the key) is in the "?". A provider the form does not know is shown in the red area of the screen
    const keyHelp = keyRequired
        ? (IsAiKeyPlaintext(value) && encrypted ? L.api_key.encrypted : L.api_key.hint).replace("{example}", AI_KEY_ENV_EXAMPLES[provider as AiProvider] ?? "")
        : ""
    const providerHelp = !used
        ? (settings ? LS.ai_none_description : plainLines(L.none_description))
        : known ? [plainLines((L.guides as AnyObject<string>)[provider!] ?? ""), keyHelp].filter(Boolean).join("\n") : undefined
    const providerToggle = (
        <Box style={styles.group}>
            {providerHelp
                ? <WithHelp id="settings.ai_org_key" label={L.provider_title} text={providerHelp}><Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.provider_title}</Typography></WithHelp>
                : <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.provider_title}</Typography>}
            <ToggleButtonGroup size="small" exclusive value={provider ?? "none"} onChange={(_e, v) => onChangeProvider(v)} sx={{ flexWrap: "wrap" }}>
                <ToggleButton value="none" sx={{ textTransform: "none" }}>{settings ? LS.ai_none : L.none}</ToggleButton>
                {AI_FORM_PROVIDERS.map(p => (
                    <ToggleButton key={p} value={p} sx={{ textTransform: "none", gap: 1 }}>
                        {providerLabel(p)}
                        {AI_CHAT_ONLY_PROVIDERS.includes(p) && <Chip size="small" label={L.chat_only_chip} sx={{ pointerEvents: "none" }} />}
                    </ToggleButton>
                ))}
                {/* A provider written in YAML that is not among the toggles is shown, not removed. Choosing another one switches normally */}
                {known && !AI_FORM_PROVIDERS.includes(provider as AiProvider) && (
                    <ToggleButton value={provider} sx={{ textTransform: "none" }}>{L.yaml_provider.replace("{provider}", providerLabel(provider!))}</ToggleButton>
                )}
            </ToggleButtonGroup>
        </Box>
    )

    if (!used) {
        return (
            <Box style={styles.root}>
                {providerToggle}
                {userKeyBox}
                {draftBox}
                {mcpOauthBox}
            </Box>
        )
    }

    if (!known) {
        return (
            <Box style={styles.root}>
                {providerToggle}
                <Alert severity="error">{L.unknown_provider.replace("{provider}", provider!)}</Alert>
            </Box>
        )
    }

    const p = provider as AiProvider
    const candidates = AI_MODEL_CANDIDATES[p] ?? []
    const memoryText = (c?: AiModelCandidate) => {
        if (!c?.memory) { return "" }
        const { min, max } = c.memory
        return (max === undefined ? L.model.memory_over : min === max ? L.model.memory_about : L.model.memory_range)
            .replace("{min}", String(min)).replace("{max}", String(max ?? ""))
    }
    const model = typeof value.model === "string" ? value.model : ""
    const heavy = candidates.find(c => c.id === model)?.heavy

    // Key: plaintext (stays in the YAML) and the marker that the destination changed (enter it again; bound in the secrets table)
    const plaintext = IsAiKeyPlaintext(value)
    const reenter = IsSecretMark(value.api_key) && (value.provider !== base.provider || (value.base_url ?? "") !== (base.base_url ?? ""))
    // Shown under the field only when it stays in plaintext (a configuration without encryption). How to write it is explained in the provider's "?"
    const keyHint = envHint(value.api_key)
        ?? (plaintext && !encrypted ? L.api_key.plaintext.replace("{example}", AI_KEY_ENV_EXAMPLES[p] ?? "") : undefined)

    const result = current?.state === "done" ? current.result : undefined
    const sendResult = current?.send ? result : undefined
    const listResult = current && !current.send ? result : undefined

    const baseUrlField = (
        <TextField
            size="small"
            label={L.base_url.label}
            value={value.base_url ?? ""}
            placeholder={p === "ollama" ? AI_DEFAULT_OLLAMA_BASE_URL : (L.base_url.placeholders as AnyObject<string>)[p]}
            onChange={e => setOptional("base_url", e.target.value)}
            helperText={envHint(value.base_url) ?? (L.base_url.hints as AnyObject<string>)[p]}
            slotProps={{ inputLabel: { shrink: true }, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
            style={styles.grow}
        />
    )

    return (
        <Box style={styles.root}>
            {providerToggle}

            {AI_CHAT_ONLY_PROVIDERS.includes(p) && <Alert severity="info">{L.gemini_chat_only}</Alert>}

            {p === "ollama" && (
                <Box style={styles.row}>
                    {baseUrlField}
                </Box>
            )}
            {IsAiOllamaLocalhost(value) && <Alert severity="info">{L.ollama_localhost}</Alert>}

            <Box style={styles.row}>
                <Autocomplete
                    freeSolo
                    size="small"
                    options={candidates.map(c => c.id)}
                    value={model || null}
                    inputValue={model}
                    onInputChange={(_e, v) => setOptional("model", _.trim(v) ? v : undefined)}
                    renderOption={({ key: optionKey, ...props }, option) => (
                        <li key={optionKey} {...props}>
                            <Box style={styles.option}>
                                <span>{option}</span>
                                <Typography variant="caption" color="text.secondary">{memoryText(candidates.find(c => c.id === option))}</Typography>
                            </Box>
                        </li>
                    )}
                    renderInput={params => (
                        <TextField
                            {...params}
                            label={L.model.label}
                            required={modelRequired}
                            placeholder={p === "anthropic" ? AI_DEFAULT_ANTHROPIC_MODEL : (L.model.placeholders as AnyObject<string>)[p]}
                            error={modelRequired && required(value.model)}
                            helperText={heavy ? L.model.heavy : p === "anthropic" ? L.model.anthropic_default.replace("{model}", AI_DEFAULT_ANTHROPIC_MODEL) : L.model.hint}
                            slotProps={{ ...params.slotProps, inputLabel: { shrink: true } }}
                        />
                    )}
                    style={styles.grow}
                />
                {keyRequired && (
                    <Box style={styles.grow}>
                        <SecretInput
                            size="small"
                            fullWidth
                            required
                            label={L.api_key.label}
                            value={value.api_key}
                            original={base.api_key}
                            onChange={v => setOptional("api_key", v)}
                            placeholder={AI_KEY_ENV_EXAMPLES[p]}
                            error={required(value.api_key)}
                            helperText={keyHint}
                            autoComplete="new-password"
                        />
                        {IsSecretMark(value.api_key) && (reenter || (plaintext && !encrypted)) && (
                            <Typography variant="caption" color={reenter ? "error" : "warning.main"} sx={{ display: "block", mt: 0.5 }}>
                                {reenter ? L.api_key.reenter : L.api_key.kept_plaintext}
                            </Typography>
                        )}
                    </Box>
                )}
            </Box>

            <Box style={styles.group}>
                <Box style={{ ...styles.row, alignItems: "center" }}>
                    <Button
                        variant="outlined"
                        startIcon={current?.state === "running" && !current.send ? <CircularProgress size={16} /> : <Icon.TestConnection />}
                        onClick={() => onTest(false)}
                        disabled={current?.state === "running"}
                    >
                        {current?.state === "running" && !current.send ? L.test.running : L.test.button}
                    </Button>
                    {/* "Send once" (it costs money) is only on the settings screen (an admin after setup) */}
                    {settings && (
                        <Button
                            variant="outlined"
                            startIcon={current?.state === "running" && current.send ? <CircularProgress size={16} /> : <Icon.Send />}
                            onClick={() => onTest(true)}
                            disabled={current?.state === "running"}
                        >
                            {current?.state === "running" && current.send ? L.test.sending : L.test.send}
                        </Button>
                    )}
                    <HelpTip id="settings.ai_org_key" label={L.test.button} text={settings ? L.test.no_send_settings : L.test.no_send} />
                    {result && (result.status === true
                        ? <Typography variant="body2" color="success.main" sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
                            <Icon.Success fontSize="small" />
                            {sendResult
                                ? (sendResult.usage ? L.test.sent_usage.replace("{input}", String(sendResult.usage.input)).replace("{output}", String(sendResult.usage.output)) : L.test.sent)
                                : L.test.ok.replace("{count}", String(_.size(result.models)))}
                        </Typography>
                        : !result.missing_env?.length && result.status !== "ai_list_unavailable" && (
                            <Typography variant="body2" color="error" sx={{ display: "flex", alignItems: "center", gap: 0.5, whiteSpace: "pre-line" }}><Icon.Error fontSize="small" />{statusText(result.status)}</Typography>
                        ))}
                </Box>
                {showErrors && incomplete && <Typography variant="caption" color="error">{L.test.required}</Typography>}
                {!!result?.missing_env?.length && (
                    <Alert severity="error">{L.test.env_missing.replace("{names}", result.missing_env.join(ListSeparator()))}</Alert>
                )}
                {result?.status === "ai_list_unavailable" && (
                    <Alert severity="info" sx={{ whiteSpace: "pre-line" }}>{settings ? L.test.list_unavailable_settings : L.test.list_unavailable}</Alert>
                )}
                {listResult?.status === true && listResult.model_found === false && (
                    <Alert severity="warning">{L.test.model_not_found.replace("{model}", model || AI_DEFAULT_ANTHROPIC_MODEL)}</Alert>
                )}
                {listResult?.status === true && listResult.model_deprecated && (
                    <Alert severity="warning">{listResult.model_deprecated.retires_at
                        ? L.test.model_deprecated_at.replace("{date}", listResult.model_deprecated.retires_at.slice(0, 10))
                        : L.test.model_deprecated}</Alert>
                )}
                {listResult?.status === true && listResult.effort_unsupported && (
                    <Alert severity="warning">{L.test.effort_unsupported.replace("{effort}", String(value.effort ?? "medium"))}</Alert>
                )}
                {current?.state === "error" && <Alert severity="warning">{L.test.request_failed.replace("{message}", current.message)}</Alert>}
            </Box>

            {p !== "ollama" && (
                <Accordion variant="outlined" disableGutters>
                    <AccordionSummary expandIcon={<Icon.Expand />}>
                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.policy.title}</Typography>
                    </AccordionSummary>
                    <AccordionDetails>
                        <PreTypography variant="body2">{plainLines(L.policy.body)}</PreTypography>
                    </AccordionDetails>
                </Accordion>
            )}
            {p === "ollama" && (
                <Accordion variant="outlined" disableGutters>
                    <AccordionSummary expandIcon={<Icon.Expand />}>
                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.ollama_sizes.title}</Typography>
                    </AccordionSummary>
                    <AccordionDetails>
                        <PreTypography variant="body2">{plainLines(L.ollama_sizes.body)}</PreTypography>
                    </AccordionDetails>
                </Accordion>
            )}

            <Accordion variant="outlined" disableGutters>
                <AccordionSummary expandIcon={<Icon.Expand />}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.advanced.title}</Typography>
                </AccordionSummary>
                <AccordionDetails style={styles.group}>
                    {p !== "ollama" && <Box style={styles.row}>{baseUrlField}</Box>}
                    <Box style={styles.row}>
                        {p === "anthropic" && (
                            <TextField
                                select
                                size="small"
                                label={L.advanced.effort}
                                value={value.effort ?? ""}
                                onChange={e => setOptional("effort", e.target.value)}
                                helperText={L.advanced.effort_hint}
                                slotProps={{ inputLabel: { shrink: true }, select: { displayEmpty: true } }}
                                style={styles.small}
                            >
                                <MenuItem value="">{L.advanced.effort_default}</MenuItem>
                                {AI_EFFORTS.map(e => <MenuItem key={e} value={e}>{e}</MenuItem>)}
                            </TextField>
                        )}
                        <TextField
                            size="small"
                            type="number"
                            label={L.advanced.timeout_sec}
                            value={value.timeout_sec ?? ""}
                            placeholder="120"
                            onChange={e => setOptional("timeout_sec", e.target.value === "" ? undefined : _.toNumber(e.target.value))}
                            error={!_.isNil(value.timeout_sec) && !(typeof value.timeout_sec === "number" && value.timeout_sec > 0)}
                            helperText={p === "ollama" ? L.advanced.timeout_hint_ollama : L.advanced.timeout_hint}
                            slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: 1 } }}
                            style={styles.small}
                        />
                        <TextField
                            select
                            size="small"
                            label={L.advanced.access}
                            value={value.access ?? ""}
                            onChange={e => setOptional("access", e.target.value)}
                            slotProps={{
                                inputLabel: { shrink: true },
                                select: { displayEmpty: true },
                                input: { endAdornment: <HelpAdornment select id="settings.ai_org_key" label={L.advanced.access} text={L.advanced.access_hint} /> },
                            }}
                            style={styles.grow}
                        >
                            <MenuItem value="">{L.advanced.access_default}</MenuItem>
                            {Object.keys(ACCESS_ROLES).map(a => <MenuItem key={a} value={a}>{(L.advanced.access_items as AnyObject<string>)[a] ?? a}</MenuItem>)}
                        </TextField>
                    </Box>
                </AccordionDetails>
            </Accordion>

            {!AI_CHAT_ONLY_PROVIDERS.includes(p) && autoTranslateBox}
            {userKeyBox}
            {draftBox}
            {mcpOauthBox}
        </Box>
    )
}

export default AiForm
