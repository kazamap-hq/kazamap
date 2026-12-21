import { Get as GetConfig } from "kazamap-shared/helpers/config"
import type { AppConfig } from "kazamap-shared/types/setup"
import { ApiBaseOfPublicUrl, DEFAULT_API_BASE_URL, NormalizePublicUrl, PUBLIC_URL_ENV_NAME, PUBLIC_URL_ENV_REF, type PublicUrlEnv } from "kazamap-shared/setup/public_url"

// The public URL of the web UI. Every absolute URL the api builds (OIDC callback, post-sign-out destination, mail links, TOTP label,
// URLs printed by the CLI) goes through here. Do not read process.env.API_BASE_URL directly.
// Order: public_url in app.yaml -> the API_BASE_URL environment variable -> none (app.yaml wins).
// GetConfig re-reads app.yaml when its mtime changes, so changes in system settings take effect at once.

/** The public_url value already warned about (so re-reads do not repeat the warning) */
let warnedPublicUrl: unknown = undefined

const warnPublicUrl = (value: unknown, message: string) => {
    if (warnedPublicUrl === value) { return }
    warnedPublicUrl = value
    console.error("[CONFIG]", `app.yaml: public_url ${JSON.stringify(value)} ${message}; using API_BASE_URL instead.`)
}

/**
 * public_url (an origin) from app.yaml. null when absent or unusable.
 * The environment variable is expanded only when the value is exactly ${KZ_ENV_PUBLIC_URL} (any other ${...} is treated as absent).
 * An expanded value that is not an origin is treated as absent too.
 */
export const ConfiguredPublicUrl = (): string | null => {
    const raw = (GetConfig<AppConfig>("app") || {}).public_url
    if (raw === undefined || raw === null || raw === "") { return null }
    if (typeof raw === "string" && raw.includes("${")) {
        if (raw !== PUBLIC_URL_ENV_REF) {
            warnPublicUrl(raw, `may only be ${PUBLIC_URL_ENV_REF}`)
            return null
        }
        const expanded = process.env[PUBLIC_URL_ENV_NAME]
        if (!expanded) { return null }
        const url = NormalizePublicUrl(expanded)
        if (!url) { warnPublicUrl(raw, `expands to ${JSON.stringify(expanded)}, which is not an origin (http(s)://host[:port])`) }
        return url
    }
    const url = NormalizePublicUrl(raw)
    if (!url) { warnPublicUrl(raw, "is not an origin (http(s)://host[:port])") }
    return url
}

/** The api URL (pointing at /api of the web UI): public_url, then API_BASE_URL. undefined if neither */
export const ConfiguredApiBaseUrl = (): string | undefined => {
    const publicUrl = ConfiguredPublicUrl()
    if (publicUrl) { return ApiBaseOfPublicUrl(publicUrl) }
    return process.env.API_BASE_URL || undefined
}

/** The api URL; the api itself when neither is set (for development) */
export const ApiBaseUrl = (): string => ConfiguredApiBaseUrl() ?? DEFAULT_API_BASE_URL

/** The public origin (public_url, then the origin of API_BASE_URL). undefined if neither or unreadable (callers then use only the path) */
export const AppOrigin = (): string | undefined => {
    const base = ConfiguredApiBaseUrl()
    if (!base) { return undefined }
    try {
        return new URL(base).origin
    } catch {
        return undefined
    }
}

/** Environment values the screen needs to build URLs from a draft public_url (setup defaults, the value to register with the IdP) */
export const PublicUrlEnvOf = (): PublicUrlEnv => ({
    env_api_base_url: process.env.API_BASE_URL || null,
    kz_env_public_url: NormalizePublicUrl(process.env[PUBLIC_URL_ENV_NAME]),
})
