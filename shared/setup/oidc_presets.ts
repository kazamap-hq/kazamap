import type { AuthOptions } from "../types"

// Presets of OIDC providers. Each preset asks only for what it needs and builds issuer_url (and logout_url for Cognito).
// To add one, add it only here (the web UI's auth form is built from this list; field labels are in
// customize.auth.oidc.fields in the web UI's locales).

type OidcOptions = Extract<AuthOptions, { type: "oidc" }>

export type OidcPresetId = "cognito" | "auth0" | "google" | "entra" | "keycloak" | "other"

export interface OidcPresetField {
    key: string
    required: boolean
    placeholder?: string
}

export interface OidcPresetContext {
    /** Return URL after sign-out (auth's post_logout_redirect_uri; the API's default if absent; hints of GET /setup/builtins) */
    postLogoutRedirectUri?: string
}

export interface OidcPreset {
    id: OidcPresetId
    /** Display name (kept here because it is a proper noun; other's is in the web UI's locales) */
    label?: string
    fields: OidcPresetField[]
    /** Keys this preset builds (switching presets removes values built by the previous one) */
    keys: (keyof OidcOptions)[]
    /**
     * Builds from the field values. Keys set to undefined are removed (removing the domain on Cognito also removes logout_url).
     * issuer_url is undefined until the fields it needs are filled in.
     */
    build: (fields: Record<string, string>, auth: Partial<OidcOptions>, ctx: OidcPresetContext) => Partial<OidcOptions>
    /** Returns the field values if the current value was built by this preset (when the form is reopened or written in YAML) */
    detect: (auth: Partial<OidcOptions>) => Record<string, string> | undefined
}

/** Trims spaces and trailing / */
const trimUrl = (v: string | undefined) => (v ?? "").trim().replace(/\/+$/, "")
/** Host without scheme and path (accepts a URL pasted into the domain field) */
const hostOf = (v: string | undefined) => trimUrl(v).replace(/^https?:\/\//i, "").split("/")[0]
/** Query value. ${ENV} stays as is (the API expands it) */
const queryValue = (v: string) => /^\$\{\w+\}$/.test(v) ? v : encodeURIComponent(v)

/** A Cognito user pool ID (ap-northeast-1_XXXXX) starts with the region */
const COGNITO_POOL_RE = /^([a-z]{2}(?:-[a-z]+)+-\d+)_[0-9A-Za-z]+$/
const COGNITO_ISSUER_RE = /^https:\/\/cognito-idp\.([a-z0-9-]+)\.amazonaws\.com\/([^/]+)$/

export const OIDC_PRESETS: OidcPreset[] = [
    {
        id: "cognito",
        label: "AWS Cognito",
        // The region is read from the user pool ID (less typing). The domain is used for sign-out (Cognito does not publish end_session_endpoint)
        fields: [
            { key: "user_pool_id", required: true, placeholder: "ap-northeast-1_XXXXXXXXX" },
            { key: "domain", required: false, placeholder: "example.auth.ap-northeast-1.amazoncognito.com" },
        ],
        keys: ["issuer_url", "logout_url"],
        build: (f, auth, ctx) => {
            const pool = (f.user_pool_id ?? "").trim()
            const region = pool.match(COGNITO_POOL_RE)?.[1]
            const domain = hostOf(f.domain)
            const back = ctx.postLogoutRedirectUri
            return {
                issuer_url: region ? `https://cognito-idp.${region}.amazonaws.com/${pool}` : undefined,
                logout_url: domain && auth.client_id && back
                    ? `https://${domain}/logout?client_id=${queryValue(auth.client_id)}&logout_uri=${encodeURIComponent(back)}`
                    : undefined,
            }
        },
        detect: auth => {
            const m = (auth.issuer_url ?? "").match(COGNITO_ISSUER_RE)
            if (!m) { return undefined }
            let domain = ""
            try {
                domain = auth.logout_url ? new URL(auth.logout_url).host : ""
            } catch { /* empty if not readable as a URL (e.g. ${ENV}) */ }
            return { user_pool_id: m[2], domain }
        },
    },
    {
        id: "auth0",
        label: "Auth0",
        fields: [{ key: "domain", required: true, placeholder: "example.jp.auth0.com" }],
        keys: ["issuer_url"],
        build: f => ({ issuer_url: hostOf(f.domain) ? `https://${hostOf(f.domain)}/` : undefined }),
        // Auth0 on a custom domain cannot be recognized, so it opens as "other"
        detect: auth => {
            const m = (auth.issuer_url ?? "").match(/^https:\/\/([^/]+\.auth0\.com)\/?$/)
            return m ? { domain: m[1] } : undefined
        },
    },
    {
        id: "google",
        label: "Google",
        fields: [],
        keys: ["issuer_url"],
        build: () => ({ issuer_url: "https://accounts.google.com" }),
        detect: auth => trimUrl(auth.issuer_url) === "https://accounts.google.com" ? {} : undefined,
    },
    {
        id: "entra",
        label: "Microsoft Entra ID",
        fields: [{ key: "tenant_id", required: true, placeholder: "00000000-0000-0000-0000-000000000000" }],
        keys: ["issuer_url"],
        build: f => {
            const tenant = (f.tenant_id ?? "").trim()
            return { issuer_url: tenant ? `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/v2.0` : undefined }
        },
        detect: auth => {
            const m = (auth.issuer_url ?? "").match(/^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0\/?$/)
            return m ? { tenant_id: decodeURIComponent(m[1]) } : undefined
        },
    },
    {
        id: "keycloak",
        label: "Keycloak",
        fields: [
            { key: "base_url", required: true, placeholder: "https://keycloak.example.jp" },
            { key: "realm", required: true, placeholder: "kazamap" },
        ],
        keys: ["issuer_url"],
        build: f => {
            const base = trimUrl(f.base_url)
            const realm = (f.realm ?? "").trim()
            return { issuer_url: base && realm ? `${base}/realms/${encodeURIComponent(realm)}` : undefined }
        },
        detect: auth => {
            const m = (auth.issuer_url ?? "").match(/^(https?:\/\/.+)\/realms\/([^/]+)\/?$/)
            return m ? { base_url: m[1], realm: decodeURIComponent(m[2]) } : undefined
        },
    },
    {
        id: "other",
        fields: [{ key: "issuer_url", required: true, placeholder: "https://idp.example.jp" }],
        keys: ["issuer_url"],
        build: f => ({ issuer_url: (f.issuer_url ?? "").trim() || undefined }),
        detect: auth => ({ issuer_url: auth.issuer_url ?? "" }),
    },
]

/** Preset and field values matching the current value. The first (Cognito) if issuer_url is empty, "other" if none matches */
export const DetectOidcPreset = (auth: Partial<OidcOptions>): { preset: OidcPreset, fields: Record<string, string> } => {
    if (!auth.issuer_url) { return { preset: OIDC_PRESETS[0], fields: {} } }
    for (const preset of OIDC_PRESETS) {
        const fields = preset.detect(auth)
        if (fields) { return { preset, fields } }
    }
    // Unreachable: other's detect always returns
    return { preset: OIDC_PRESETS[OIDC_PRESETS.length - 1], fields: { issuer_url: auth.issuer_url } }
}

/** Overlays the values built by the preset (undefined keys removed) */
export const ApplyOidcPreset = <T extends Partial<OidcOptions>>(auth: T, preset: OidcPreset, fields: Record<string, string>, ctx: OidcPresetContext): T => {
    const next: Record<string, unknown> = { ...auth, ...preset.build(fields, auth, ctx) }
    for (const k of Object.keys(next)) {
        if (next[k] === undefined) { delete next[k] }
    }
    return next as T
}

/**
 * Rebuilds the preset-built logout_url (Cognito) when the default return URL after sign-out (the top of the web UI's URL) changes
 * from before to after. Returns undefined (leave it alone) when the return URL is written in auth, when logout_url differs from what
 * before would build (edited by hand), or when the preset does not build logout_url.
 */
export const RebuildOidcLogoutUrl = (auth: Partial<OidcOptions>, before: string | undefined, after: string | undefined): string | undefined => {
    if (auth.post_logout_redirect_uri || !auth.logout_url || before === after) { return undefined }
    const { preset, fields } = DetectOidcPreset(auth)
    if (!preset.keys.includes("logout_url")) { return undefined }
    if (preset.build(fields, auth, { postLogoutRedirectUri: before }).logout_url !== auth.logout_url) { return undefined }
    return preset.build(fields, auth, { postLogoutRedirectUri: after }).logout_url
}
