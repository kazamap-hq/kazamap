import * as Icon from "@_resources/icons"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import { DetectOidcPreset } from "kazamap-shared/setup/oidc_presets"
import { DetectMailPreset } from "kazamap-shared/setup/mail_presets"
import { AI_DEFAULT_ANTHROPIC_MODEL } from "kazamap-shared/setup/ai_models"
import type { AiProvider } from "kazamap-shared/types/import_assist"
import { IsSeparatedUser } from "kazamap-shared/setup/owner_role"
import { NormalizePublicUrl } from "kazamap-shared/setup/public_url"
import AiForm from "./ai"
import { AI_CHAT_ONLY_PROVIDERS, IsAiKeyPlaintext, IsAiOllamaLocalhost, IsSecretEncryption } from "./ai_rules"
import AppForm from "./app"
import ErrorReportForm from "./error_report"
import { ERROR_REPORT_SEND_MODES, type ErrorReportSendMode } from "kazamap-shared/types/error_report"
import AuthForm, { StartAuthType } from "./auth"
import DbForm, { IsExternalDb, StartExternalDb, StartStrictDb } from "./db"
import { IsStrictDb } from "./db_strict"
import StrictReviewSql from "./db_strict_review"
import MailForm, { MailPresetLabel } from "./mail"
import RedisForm, { StartExternalRedis } from "./redis"
import RegionMapForm from "./region_map"
import TileServerForm from "./tile_server"
import { SecretPatternsOf } from "./secrets"
import type { SetupSectionDef } from "./types"
import { ListSeparator, Paren } from "@_locales/punct"

// Order of the section definitions. The customize screen, the review screen and "Choose by purpose" on the choice screen are built from this order.
// A definition without a Form can only be written in YAML

/** host:port/database (summary of the destination; user@ is added when there is a user) */
const connectionSummary = (v: AnyObject) => {
    if (!v.host) { return "" }
    const user = v.user ? `${v.user}@` : ""
    const port = v.port ? `:${v.port}` : ""
    const database = v.database !== undefined && v.database !== "" ? `/${v.database}` : ""
    return `${user}${v.host}${port}${database}`
}

/** All section definitions of the setup, in display order */
export const SETUP_SECTIONS: SetupSectionDef[] = [
    {
        id: "db",
        help: { id: "settings.db" },
        icon: Icon.Database,
        summary: (v, L) => connectionSummary(v) + (IsStrictDb(v) ? L.sections.db.strict_suffix : ""),
        Form: DbForm,
        ReviewExtra: StrictReviewSql,
        // Besides the table, the new password of the bundled DB's admin user (setup only)
        secrets: SecretPatternsOf("db", ["su_new_password"]),
        warnings: (v, base) => {
            // The bundled DB's admin user password is left at its initial value (a well-known value)
            if (!IsExternalDb(v, base)) {
                return [
                    ...(_.isNil(v.su_new_password) ? [{ code: "DB_BUILTIN_INITIAL_PASSWORD" as const, severity: "warning" as const }] : []),
                    // Without separating, the app runs as a superuser (the bundled DB's admin user; a minimal safeguard). For an external DB, the connection check in the form shows it
                    ...(IsSeparatedUser(v) ? [] : [{ code: "DB_USER_SUPERUSER" as const, severity: "info" as const }]),
                ]
            }
            if (!v.su_user) { return [] }
            return v.su_user === v.user
                ? [{ code: "DB_SU_AS_USER", severity: "warning" }]
                : [{ code: "DB_SU_NOT_SAVED", severity: "info" }]
        },
        entries: [
            { id: "external_db", apply: StartExternalDb },
            // Strict mode. The bundled DB separates the app user and generates its password
            { id: "strict_mode", apply: StartStrictDb, generated: ["password"] },
        ],
        modes: ["setup", "settings"],
    },
    {
        id: "redis",
        help: { id: "settings.redis" },
        icon: Icon.Redis,
        summary: v => connectionSummary(v),
        Form: RedisForm,
        secrets: SecretPatternsOf("redis"),
        entries: [{ id: "external_redis", apply: StartExternalRedis }],
        modes: ["setup", "settings"],
    },
    {
        id: "auth",
        help: { id: "settings.auth" },
        icon: Icon.Auth,
        summary: (v, L) => {
            const items = L.customize.auth.items as AnyObject<{ title: string }>
            const title = items[v.type as string]?.title ?? String(v.type ?? "")
            if (v.type !== "oidc" || !v.issuer_url) { return title }
            const { preset } = DetectOidcPreset(v)
            return `${title}${Paren(preset.label ?? L.customize.auth.oidc.other)}`
        },
        Form: AuthForm,
        secrets: SecretPatternsOf("auth"),
        warnings: v => ["none"].includes(v.type as string) ? [{ code: "AUTH_NONE", severity: "warning" }] : [],
        acknowledgements: v => [
            ...(["none"].includes(v.type as string) ? ["AUTH_NONE" as const] : []),
        ],
        // The none check is placed inside the "No authentication" warning below the form
        formAcknowledgements: ["AUTH_NONE"],
        entries: [
            { id: "oidc", apply: StartAuthType("oidc") },
            { id: "firebase", apply: StartAuthType("firebase") },
        ],
        modes: ["setup", "settings"],
    },
    {
        id: "mail",
        help: { id: "settings.mail" },
        icon: Icon.Mail,
        // Empty is not sent (default). Otherwise the preset and the sender
        summary: (v, L, mode) => {
            // The settings screen does not add "(default)" (base is the saved value, not the defaults)
            if (_.isEmpty(v)) { return mode === "settings" ? L.settings.forms.mail_none : L.sections.mail.none }
            const { preset } = DetectMailPreset(v)
            const label = MailPresetLabel(preset, L.customize.mail)
            return v.from ? `${label}${ListSeparator()}${v.from}` : label
        },
        Form: MailForm,
        secrets: SecretPatternsOf("mail"),
        modes: ["setup", "settings"],
    },
    {
        id: "ai",
        help: { id: "settings.ai" },
        icon: Icon.AI,
        // Not used (no provider; user_key and draft alone are possible), or provider, (the destination for ollama) and model
        summary: (v, L, mode) => {
            if (!v.provider) { return mode === "settings" ? L.settings.forms.ai_none : L.sections.ai.none }
            const label = (L.customize.ai.providers as AnyObject<string>)[v.provider as string] ?? String(v.provider)
            const model = (v.model as string) || (v.provider === "anthropic" ? AI_DEFAULT_ANTHROPIC_MODEL : "")
            // gemini is chat only (a misspelling that is merely not in the toggle does not get it; same judgment as the warning AI_GEMINI_CHAT_ONLY)
            const chatOnly = AI_CHAT_ONLY_PROVIDERS.includes(v.provider as AiProvider) ? L.sections.ai.chat_only : ""
            return [label, v.provider === "ollama" ? v.base_url as string : "", model].filter(Boolean).join(ListSeparator()) + chatOnly
        },
        Form: AiForm,
        secrets: SecretPatternsOf("ai"),
        // The plaintext key warning applies only to configurations that do not encrypt settings secrets (off in simple mode); with encryption it is written as ciphertext in app.yaml
        warnings: (v, _base, values) => [
            ...(AI_CHAT_ONLY_PROVIDERS.includes(v.provider as AiProvider) ? [{ code: "AI_GEMINI_CHAT_ONLY" as const, severity: "info" as const }] : []),
            ...(v.provider && IsAiKeyPlaintext(v) && !IsSecretEncryption(values) ? [{ code: "AI_KEY_PLAINTEXT" as const, severity: "warning" as const }] : []),
            ...(IsAiOllamaLocalhost(v) ? [{ code: "AI_OLLAMA_LOCALHOST" as const, severity: "info" as const }] : []),
        ],
        // Pressing opens ai of the customize screen (the provider is chosen on the screen)
        entries: [{ id: "ai" }],
        modes: ["setup", "settings"],
    },
    {
        id: "error_report",
        help: {
            id: "settings.error_report",
            // The explanation and the two explanations of how it is sent (gathered from under the form's radio buttons)
            text: L => [L.customize.error_report.description, ...ERROR_REPORT_SEND_MODES.map(m => `${L.customize.error_report.modes[m].title}\n${L.customize.error_report.modes[m].description}`)].join("\n\n"),
        },
        icon: Icon.ErrorReport,
        // The chosen one. When nothing is chosen yet, "Please choose" (the settings screen writes nothing = nothing is sent)
        summary: (v, L, mode) => ERROR_REPORT_SEND_MODES.includes(v.send as ErrorReportSendMode)
            ? L.customize.error_report.modes[v.send as ErrorReportSendMode].title
            : mode === "settings" ? L.sections.error_report.unset_settings : L.sections.error_report.unset,
        Form: ErrorReportForm,
        unanswered: v => !ERROR_REPORT_SEND_MODES.includes(v.send as ErrorReportSendMode),
        modes: ["setup", "settings"],
    },
    {
        id: "tile_server",
        help: { id: "settings.tile_server" },
        icon: Icon.TileServer,
        // When empty, the API's db is reused (InitialSetup of the API)
        summary: (v, L) => v.db ? connectionSummary(v.db as AnyObject) : L.sections.tile_server.same_db,
        Form: TileServerForm,
        // The db of tile-server has the same shape as the API's db
        secrets: SecretPatternsOf("db").map(p => `db.${p}`),
        modes: ["setup"],
    },
    {
        // Saved to app.yaml (regions, default_locale, map, map_raster_url). The draft holds them apart and they go back into app when sent (FoldRegionMap in map_config.ts)
        id: "region_map",
        help: { id: "settings.region_map" },
        icon: Icon.Region,
        summary: (v, L) => L.sections.region_map.summary
            .replace("{regions}", _.size(v.regions) ? (v.regions as string[]).join(ListSeparator()) : L.sections.region_map.no_regions)
            .replace("{basemaps}", String(_.size(_.get(v, "map.basemaps"))))
            .replace("{fonts}", String(_.size(_.get(v, "map.fonts")))),
        Form: RegionMapForm,
        entries: [{ id: "map" }],
        modes: ["setup", "settings"],
    },
    {
        id: "app",
        // The guidance for keys without a form (import, notify, etc.) is also in the "?"
        help: { id: "settings.app", text: (L, mode) => [L.sections.app.help, mode === "settings" ? L.settings.forms.app_yaml_only : L.customize.app.yaml_only].join("\n") },
        icon: Icon.AppSettings,
        // The screen URL (as written; ${KZ_ENV_PUBLIC_URL} too. When empty it falls to the environment variable or the default)
        summary: (v, L) => typeof v.public_url === "string" && v.public_url ? v.public_url : L.sections.app.no_public_url,
        Form: AppForm,
        // mail is written in its own section. It is masked also when mail is written directly in the app YAML (mail.pass in the table)
        secrets: SecretPatternsOf("app"),
        // The screen URL differs from the origin currently open (a warning only). ${KZ_ENV_PUBLIC_URL} is not expanded here, so it is not examined
        warnings: v => {
            const url = NormalizePublicUrl(v.public_url)
            return url && url !== window.location.origin ? [{ code: "PUBLIC_URL_OTHER_ORIGIN", severity: "warning" }] : []
        },
        modes: ["setup", "settings"],
    },
]
