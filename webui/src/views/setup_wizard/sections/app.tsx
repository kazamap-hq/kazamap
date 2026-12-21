import { HelpAdornment, WithHelp } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Autocomplete, Box, Chip, FormControlLabel, Switch, TextField, ToggleButton, ToggleButtonGroup, Typography } from "@mui/material"
import _ from "ansuko"
import { RebuildOidcLogoutUrl } from "kazamap-shared/setup/oidc_presets"
import { ApiBaseOfDraft, OidcRegisterUrlsOf, PUBLIC_URL_ENV_NAME, PUBLIC_URL_ENV_REF, PublicUrlError } from "kazamap-shared/setup/public_url"
import type { AnyObject } from "kazamap-shared/types"
import { EXPORT_ACCESS_VALUES, type ExportAccess } from "kazamap-shared/types/layers"
import { ACCESS_ROLES, SQL_WRITE_ROLES, type SqlAccess, type SqlWriteAccess } from "kazamap-shared/types/queries"
import { useState } from "react"
import type { SectionFormProps } from "./types"

// Form of the app settings: only the screen URL (public_url) and CORS.
// Countries or regions and the map (regions, default_locale, map, map_raster_url) are in the same app.yaml but are shown in the separate region_map section (region_map.tsx).
// Only the settings screen (mode: settings) also shows sql_access and sql_write_access of the query tab, and export.access and data_export.access of exports.
// import, ai, notify, transaction and others have no form here (they can be written in YAML, and changed on the settings screen after setup).
// How the API reads CORS (gateway/cors.ts): true (from anywhere), false (no header = same origin only), or an object (CorsOptions of the cors package)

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
} satisfies StyleSet

type CorsMode = "same_origin" | "all" | "origins"

const corsModeOf = (cors: unknown): CorsMode => cors === true ? "all" : _.isPlainObject(cors) ? "origins" : "same_origin"

/** Of the origin of CorsOptions (a string, an array, a regular expression, ...), lists only the strings. Regular expressions and the like were written in YAML */
const originsOf = (cors: unknown): string[] => {
    const origin = _.isPlainObject(cors) ? (cors as AnyObject).origin : undefined
    return (_.isArray(origin) ? origin : [origin]).filter((o): o is string => typeof o === "string")
}

/** Whether it is the shape of an origin (scheme, host and port only; no path and no trailing /, because it is compared with the browser's Origin header) */
const isOrigin = (text: string) => {
    try {
        const url = new URL(text)
        return ["http:", "https:"].includes(url.protocol) && url.origin === text
    } catch {
        return false
    }
}

/** The origin of a URL (null when it cannot be read) */
const originOf = (url: string) => {
    try {
        return new URL(url).origin
    } catch {
        return null
    }
}

/**
 * The screen URL field. Required in the first setup (the API also returns PUBLIC_URL_REQUIRED); on the settings screen, emptying it falls back to the environment variable API_BASE_URL.
 * ${KZ_ENV_PUBLIC_URL} also shows the expanded value.
 * If the URL actually used (built by the same function as the API) differs from the origin currently open, only a warning is shown (it does not block)
 */
const PublicUrlField = ({ value, settings, hints, onChange }: { value: unknown, settings: boolean, hints: SectionFormProps["hints"], onChange: (v: string) => void }) => {
    const { customize: { app: { public_url: L } } } = useSetupLocale()
    const text = typeof value === "string" ? value : ""
    const error = PublicUrlError(value)
    const required = !settings && !text
    // The screen URL actually used (not shown until the value of the API's environment variable can be read)
    const used = hints && !error ? originOf(ApiBaseOfDraft(value, hints)) : null
    const here = window.location.origin
    const helper = required ? L.required
        : error === "env_name" ? L.env_name.replace("{ref}", PUBLIC_URL_ENV_REF)
        : error === "invalid" ? L.invalid
        : undefined
    return (
        <>
            <TextField
                size="small"
                label={L.label}
                value={text}
                placeholder={here}
                onChange={e => onChange(e.target.value.trim())}
                error={required || !!error}
                helperText={helper}
                slotProps={{ input: { endAdornment: <HelpAdornment id="settings.public_url" label={L.label} text={L.hint} /> } }}
            />
            {text === PUBLIC_URL_ENV_REF && hints && (
                <Typography variant="caption" color="text.secondary">
                    {hints.kz_env_public_url ? L.env_value.replace("{name}", PUBLIC_URL_ENV_NAME).replace("{url}", hints.kz_env_public_url)
                        : L.env_missing.replace("{name}", PUBLIC_URL_ENV_NAME)}
                </Typography>
            )}
            {/* Empty (settings screen) or an unexpandable variable falls to the environment variable API_BASE_URL. Without it, the API's own default applies */}
            {settings && hints && !error && (!text || (text === PUBLIC_URL_ENV_REF && !hints.kz_env_public_url)) && (
                hints.env_api_base_url
                    ? <Typography variant="caption" color="text.secondary">{L.fallback_env.replace("{url}", used ?? hints.env_api_base_url)}</Typography>
                    : <Alert severity="warning">{L.unset.replace("{url}", used ?? "")}</Alert>
            )}
            {used && used !== here && (text || hints?.env_api_base_url) && (
                <Alert severity="warning">{L.other_origin.replace("{url}", used).replace("{here}", here)}</Alert>
            )}
        </>
    )
}

const AppForm = ({ mode: sectionMode, value, base, values, onChange, onChangeOther, onReplace, memory, hints }: SectionFormProps) => {

    const { customize: { app: L }, settings: { forms: LS } } = useSetupLocale()
    const settings = sectionMode === "settings"
    const mode = corsModeOf(value.cors)
    const baseMode = corsModeOf(base.cors)
    const origins = originsOf(value.cors)
    // An object for the specified origins is restored when switched again (same way of writing as the auth form)
    const last = (memory.app ??= {}) as { cors?: AnyObject }
    const [input, setInput] = useState("")
    const [invalid, setInvalid] = useState<string>()

    /** Changes the screen URL. If auth is OIDC and the Cognito logout_url was built from the previous URL, it is rebuilt from the new URL */
    const onChangePublicUrl = (next: string) => {
        if (next) { onChange({ public_url: next }) } else { onReplace(_.omit(value, "public_url")) }
        const auth = values.auth ?? {}
        if (!hints || auth.type !== "oidc") { return }
        const logoutUrl = RebuildOidcLogoutUrl(auth, OidcRegisterUrlsOf(value.public_url, hints).postLogout, OidcRegisterUrlsOf(next || undefined, hints).postLogout)
        if (logoutUrl) { onChangeOther("auth", { logout_url: logoutUrl }) }
    }

    const onChangeMode = (next: CorsMode | null) => {
        if (!next || next === mode) { return }
        if (mode === "origins") { last.cors = value.cors as AnyObject }
        const cors = next === "all" ? true
            : next === "same_origin" ? false
            : last.cors ?? { origin: [] }
        onChange({ cors })
    }

    const setOrigins = (next: string[]) => {
        const bad = next.find(o => !isOrigin(o))
        if (bad) { setInvalid(bad); setInput(bad); return }
        setInvalid(undefined)
        setInput("")
        // Other keys of the object (credentials, methods, etc.; added in YAML) are kept
        onChange({ cors: { ...(value.cors as AnyObject), origin: _.uniq(next) } })
    }

    // The base of the settings screen is the saved value, so "(default)" is not added
    const label = (m: CorsMode) => m === baseMode && !settings ? `${L.cors[m]}${L.cors.default_suffix}` : L.cors[m]
    // Origins that are not strings (regular expressions, etc.) were written in YAML. The chips do not touch them
    const hasNonString = _.isPlainObject(value.cors) && !_.isNil((value.cors as AnyObject).origin)
        && originsOf(value.cors).length !== _.castArray((value.cors as AnyObject).origin).length

    return (
        <Box style={styles.root}>
            <Box style={styles.group}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.public_url.title}</Typography>
                <PublicUrlField
                    value={value.public_url}
                    settings={settings}
                    hints={hints}
                    // Emptying removes the key (YAML cannot hold undefined; on the settings screen it falls back to the environment variable)
                    onChange={onChangePublicUrl}
                />
            </Box>

            <Box style={styles.group}>
                <WithHelp id="settings.cors" label={L.cors.title} text={[L.cors.description, L.cors.all_notice].join("\n")}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.cors.title}</Typography>
                </WithHelp>
                <ToggleButtonGroup size="small" exclusive value={mode} onChange={(_e, v) => onChangeMode(v)}>
                    {(["same_origin", "all", "origins"] as const).map(m => <ToggleButton key={m} value={m}>{label(m)}</ToggleButton>)}
                </ToggleButtonGroup>
                {mode === "origins" && (
                    <>
                        <Autocomplete
                            multiple
                            freeSolo
                            options={[]}
                            value={origins}
                            inputValue={input}
                            // If the input were cleared by the reset after Enter, a rejected origin could not be fixed (when added, setOrigins empties it)
                            onInputChange={(_e, v, reason) => { if (reason === "reset") { return } setInput(v); setInvalid(undefined) }}
                            onChange={(_e, v) => setOrigins(v as string[])}
                            renderValue={(items, getItemProps) => items.map((o, index) => {
                                const { key, ...itemProps } = getItemProps({ index })
                                return <Chip key={key} size="small" label={o} {...itemProps} />
                            })}
                            renderInput={params => (
                                <TextField
                                    {...params}
                                    size="small"
                                    label={L.cors.origins_label}
                                    placeholder={L.cors.origins_placeholder}
                                    error={!!invalid || !origins.length}
                                    helperText={invalid ? L.cors.origin_invalid.replace("{origin}", invalid) : !origins.length ? L.cors.origins_empty : L.cors.origins_hint}
                                />
                            )}
                        />
                        {hasNonString && <Typography variant="caption" color="text.secondary">{L.cors.non_string}</Typography>}
                    </>
                )}
            </Box>

            {settings && (
                <Box style={styles.group}>
                    <WithHelp id="settings.sql" label={LS.sql.title} text={[LS.sql.description, LS.sql.write_hint].join("\n")}>
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{LS.sql.title}</Typography>
                    </WithHelp>
                    {/* Omitted or unknown values use the same default as the API (sql_access is user, sql_write_access is admin; see query_tx.ts) */}
                    <Typography variant="body2">{LS.sql.access_label}</Typography>
                    <ToggleButtonGroup
                        size="small"
                        exclusive
                        value={Object.hasOwn(ACCESS_ROLES, value.sql_access as string) ? value.sql_access : "user"}
                        onChange={(_e, v: SqlAccess | null) => { if (v) { onChange({ sql_access: v }) } }}
                    >
                        {(Object.keys(ACCESS_ROLES) as SqlAccess[]).map(a => <ToggleButton key={a} value={a}>{LS.sql.access[a]}</ToggleButton>)}
                    </ToggleButtonGroup>
                    <Typography variant="body2">{LS.sql.write_label}</Typography>
                    <ToggleButtonGroup
                        size="small"
                        exclusive
                        value={Object.hasOwn(SQL_WRITE_ROLES, value.sql_write_access as string) ? value.sql_write_access : "admin"}
                        onChange={(_e, v: SqlWriteAccess | null) => { if (v) { onChange({ sql_write_access: v }) } }}
                    >
                        {(Object.keys(SQL_WRITE_ROLES) as SqlWriteAccess[]).map(a => <ToggleButton key={a} value={a}>{LS.sql.write[a]}</ToggleButton>)}
                    </ToggleButtonGroup>
                </Box>
            )}

            {settings && (
                <Box style={styles.group}>
                    <WithHelp id="settings.export" label={LS.export.title} text={[LS.export.description, LS.export.hint].join("\n")}>
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{LS.export.title}</Typography>
                    </WithHelp>
                    {/* Omitted or unknown values use the same default as the API (export is admin, data_export is user; see export_access.ts). Other nested keys (data_export.ttl_hours, etc.) are kept */}
                    {([["export", "admin"], ["data_export", "user"]] as const).map(([key, fallback]) => {
                        const current = (_.isPlainObject(value[key]) ? value[key] : {}) as AnyObject
                        return (
                            <Box key={key} style={styles.group}>
                                <Typography variant="body2">{LS.export[`${key}_label`]}</Typography>
                                <ToggleButtonGroup
                                    size="small"
                                    exclusive
                                    value={EXPORT_ACCESS_VALUES.includes(current.access) ? current.access : fallback}
                                    onChange={(_e, v: ExportAccess | null) => { if (v) { onChange({ [key]: { ...current, access: v } }) } }}
                                >
                                    {EXPORT_ACCESS_VALUES.map(a => <ToggleButton key={a} value={a}>{LS.export.access[a]}</ToggleButton>)}
                                </ToggleButtonGroup>
                            </Box>
                        )
                    })}
                </Box>
            )}

            {settings && (
                <Box style={styles.group}>
                    <WithHelp id="settings.public_link" label={LS.public_link.title} text={LS.public_link.description}>
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{LS.public_link.title}</Typography>
                    </WithHelp>
                    {/* Omitted means allowed (PublicLinkAllowed of the API). Switching back to allowed (the default) removes the key */}
                    <FormControlLabel
                        control={<Switch size="small" checked={value.public_link !== false} onChange={(_e, v) => onChange({ public_link: v })} />}
                        label={<Typography variant="body2">{LS.public_link.enabled}</Typography>}
                    />
                    {/* The explanation is in the "?". Only the fact that the API key in a basemap URL is visible is kept here */}
                    {value.public_link !== false && <Typography variant="caption" color="text.secondary">{LS.public_link.api_key_notice}</Typography>}
                    <TextField
                        size="small"
                        label={LS.public_link.role_label}
                        value={value.public_link_role ?? ""}
                        // Emptying removes the key (YAML cannot hold undefined)
                        onChange={e => { const v = e.target.value.trim(); if (v) { onChange({ public_link_role: v }) } else { onReplace(_.omit(value, "public_link_role")) } }}
                        slotProps={{ input: { endAdornment: <HelpAdornment id="settings.public_link" label={LS.public_link.role_label} text={LS.public_link.role_hint} /> } }}
                    />
                </Box>
            )}

            {settings && (
                <Box style={styles.group}>
                    <WithHelp id="settings.api_key" label={LS.api_key.title} text={LS.api_key.description}>
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{LS.api_key.title}</Typography>
                    </WithHelp>
                    {/* Omitted or unknown values use the same default as the API (user; ApiKeyAccessSetting in api_keys.ts). Other nested keys are kept */}
                    <Typography variant="body2">{LS.api_key.access_label}</Typography>
                    <ToggleButtonGroup
                        size="small"
                        exclusive
                        value={Object.hasOwn(ACCESS_ROLES, (value.api_key?.access ?? "") as string) ? value.api_key!.access : "user"}
                        onChange={(_e, v: SqlAccess | null) => { if (v) { onChange({ api_key: { ...(_.isPlainObject(value.api_key) ? value.api_key : {}), access: v } }) } }}
                    >
                        {(Object.keys(ACCESS_ROLES) as SqlAccess[]).map(a => <ToggleButton key={a} value={a}>{LS.api_key.access[a]}</ToggleButton>)}
                    </ToggleButtonGroup>
                </Box>
            )}

        </Box>
    )
}

export default AppForm
