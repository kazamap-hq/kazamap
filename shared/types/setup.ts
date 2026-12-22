// Config types shared by the api, the setup screens and the tile server: app.yaml (AppConfig and its sections),
// the results of the /setup/* check endpoints, and the DB switch / strict-mode switch payloads.
// Types only (plus a few constant lists); keep it free of Node APIs so the web UI can import it.
import type { CorsOptions } from "cors"
import type { AnyObject, AuthOptions } from "."
import type { MapConfig } from "./map"
import type { AiProvider } from "./import_assist"
import type { SqlAccess, SqlWriteAccess } from "./queries"
import type { ExportAccess } from "./layers"
import type { ConnectionResult, RedisConfig } from "./connection"
import type { PublicUrlEnv } from "../setup/public_url"

// Connection types live in connection.ts, which has no dependencies: the tile server reads them via helpers/db and must not pull in region pack types.
export type { ConnectionResult, DBConfig, RedisConfig } from "./connection"
// The table of when each setting takes effect also lives in a dependency-free file (config_apply.ts), read by shared/helpers/config.ts.
export { CONFIG_APPLY, CONFIG_RECHECK_MS, CONFIG_RESTART_KEYS } from "./config_apply"
export type { ConfigApply, ConfigApplyKey } from "./config_apply"

/**
 * Runaway-prevention settings for transactions issued by kazamap.
 * Values are passed to the PG GUCs as is (a string with a unit such as "120s"; a number means milliseconds).
 */
export interface TransactionTimeouts {
    statement_timeout?: string | number
    lock_timeout?: string | number
    idle_in_transaction_session_timeout?: string | number
    /** PG14 or later only. Not set on older PG. */
    client_connection_check_interval?: string | number
}

export interface TransactionConfig {
    /** First argument of the advisory lock. Defaults to hashtext('kazamap:<system_schema>:<system_prefix>'). */
    advisory_lock_class?: number
    scan?: TransactionTimeouts & {
        /** statement_timeout for each query that samples the SRID from one row. */
        sample_statement_timeout?: string | number
    }
    /** Editing table metadata (PUT /tables/:uid). The advisory lock is shared with the scan. */
    meta?: TransactionTimeouts
    /** Reading rows for the grid (GET /tables/:uid/rows). */
    rows?: TransactionTimeouts & {
        /** statement_timeout for the count(*) that computes the total. When exceeded, the estimate from reltuples is used. */
        count_statement_timeout?: string | number
        /** statement_timeout for the sample table of the data section (GET /tables/:uid/rows?sample=1). Defaults to 3s. */
        sample_statement_timeout?: string | number
    }
    /** Saving direct edits from the grid (POST /tables/:uid/rows). lock_timeout is short so it does not wait forever on locks held by the user's own app. */
    edit?: TransactionTimeouts
    /** Running the query tab (POST /queries/run, POST /queries/layer). Runaway prevention, not a privilege boundary. */
    query?: TransactionTimeouts
    /**
     * REFRESH of a MVIEW (POST /tables/:uid/refresh). Runs asynchronously, so statement_timeout is longer.
     * lock_timeout is short so it does not wait forever for ACCESS EXCLUSIVE / EXCLUSIVE locks while the user's app reads the MVIEW.
     */
    refresh?: TransactionTimeouts & {
        /**
         * Connections in the dedicated REFRESH pool (= REFRESHes that can run at once per api process). When full, 429 refresh_busy.
         * Defaults to 2; 0 means REFRESH is not run. A REFRESH holds one connection until it finishes, which is why the pool is separate from the shared one.
         */
        max_concurrent?: number
    }
    /** Writes of data import (CREATE TABLE, COPY, indexes, _live, ANALYZE, the tables_info scan). */
    ingest?: TransactionTimeouts
    /** Adding a geometry to an already imported table later. */
    geometry?: TransactionTimeouts
    /** Queueing one scheduled run (from the check until it is added to imports). The per-schedule lock keeps the same schedule from being queued twice. */
    schedule_run?: TransactionTimeouts
    /** Updating or deleting a saved layer (PUT / DELETE /layers/:uid). The transaction stays open while waiting for the tile server, so idle is longer. */
    layer?: TransactionTimeouts
    /** Updating or deleting a map (PUT / DELETE /maps/:uid). Only adds one row to maps. */
    map?: TransactionTimeouts
    /** Class-break statistics and the column list of a layer (POST /layers/:uid/stats, GET /layers/:uid/columns). READ ONLY. */
    stats?: TransactionTimeouts
    /**
     * Data export. Only reads from PG with COPY (READ ONLY). No default cutoff (statement_timeout is 0); what stops it is cancelling the job.
     * lock_timeout is short so it does not wait forever on an ACCESS EXCLUSIVE lock held by the user's app.
     */
    export?: TransactionTimeouts
}

export interface AppConfig {
    /**
     * URL of the screens (origin only, e.g. https://map.example.jp). The base for the OIDC callback, the return URL after sign out, links in mail and public links.
     * The api URL is {public_url}/api. When omitted, the env var API_BASE_URL is used. Only ${KZ_ENV_PUBLIC_URL} can be written here (see shared/setup/public_url.ts).
     */
    public_url?: string
    cors?: CorsOptions | boolean
    tile_server_endpoint?: string
    /**
     * Where to fetch imported rasters (COGs) from (points at the tile server's /cogs/<uid>/<generation>.tif; default /cogs).
     * Kept separate from tile_server_endpoint because the tile endpoint is by convention the tile server's /tiles.
     */
    cog_endpoint?: string
    /**
     * What to do when the tile server on the other side is loose (not in strict mode, accepts admin endpoints without a key).
     * With a loose tile server, pg_role is not a boundary and an unauthenticated GET /tiles can leak values the owner's role can read.
     * When the api is in strict mode, it checks the tile server periodically by default and, while it is loose, stops new write operations
     * (POST /layers, PATCH, refresh, seed, export) with 503 tile_server_not_strict (tiles already served are the tile server's concern).
     * allow_loose: true accepts that risk and does not stop them (logs [SECURITY] at startup). An api in simple mode does not check (enforcement is strict mode only).
     */
    tile_server?: {
        allow_loose?: boolean
    }
    /**
     * Regions in use (region pack ids). Basemaps, fonts and so on of regions that are turned off are not shown anywhere.
     * When omitted, the env var KAZAMAP_DEFAULT_REGIONS (comma separated) is used; without it, no country or region pack is used.
     */
    regions?: string[]
    /**
     * System default language (ja_JP, en_US, ...). The initial language of screens where the user has not chosen one, and the mail language
     * (when mail.default_locale is not set). Setup writes the recommendation of the first selected country or region (recommended.locale in kazamap-plugin.json).
     * A personal choice (the language selector on screen) wins.
     */
    default_locale?: string
    /** Maps (the basemap list and the default). Chosen in setup and written to app.yaml. */
    map?: MapConfig
    transaction?: TransactionConfig
    /**
     * Seconds the process keeps in memory the role / pg_role that the router re-read before running a request.
     * Defaults to 5. With 0 nothing is cached and users_live is queried every time. After users change, it takes at most this many seconds to take effect.
     */
    role_check_cache_sec?: number
    /**
     * API role that can use the SQL features (query tab, saving a query as a layer). Defaults to user.
     * none hides the query tab (it doubles as the feature flag).
     */
    sql_access?: SqlAccess
    /**
     * API role that can run writes in the query tab. Defaults to admin; none means nobody can write. An unknown value is rejected by setup and system settings;
     * while running it is treated as none (reported with [CONFIG]). Simple mode only (strict mode is always read-only).
     */
    sql_write_access?: SqlWriteAccess
    /** Resource limits of the query tab (not a privilege boundary). */
    query?: {
        /** Maximum size of the result JSON (bytes). Rows past it are not returned and the result is marked truncated. Defaults to QUERY_RESULT_MAX_BYTES_DEFAULT. */
        max_result_bytes?: number
    }
    /** Data import. */
    import?: ImportConfig
    /** AI assistance (BYOK). Not used when omitted or without a provider (every feature works without a key). */
    ai?: AiConfig
    /** Notifications to administrators (scheduled run failures and so on). Nothing is sent when omitted (the run history on screen only). */
    notify?: NotifyConfig
    /**
     * Status check. token is a monitoring token: sending `GET /healthz?detail=1` with `Authorization: Bearer <token>` returns details
     * (when omitted, details are only available to an admin through GET /system/status). It is a secret (shared/setup/secrets.ts) and can be read from an env var with `${KZ_ENV_...}`. At least 16 characters.
     */
    status?: {
        token?: string
    }
    /** How mail is sent. Notifications, password resets and invitations use it. No mail is sent when omitted. */
    mail?: MailConfig
    /** Output of seed and PMTiles. */
    export?: {
        /** API role that can run seed / export (ExportAccess). Defaults to admin. granted means admins and users who were given the permission. */
        access?: ExportAccess
    }
    /** Data export (xlsx, CSV, geospatial formats). Separate from the seed / PMTiles export. */
    data_export?: DataExportConfig
    /** API keys. */
    api_key?: {
        /**
         * API role that can use API keys (same shape as sql_access; the key is evaluated with its owner's role). Defaults to user. A user whose role falls outside cannot create keys,
         * and existing keys get 403 api_key_not_allowed (the keys are kept and work again once the role is restored). Listing and revoking still work. Stopped separately from ai.mcp_oauth.access.
         */
        access?: SqlAccess
    }
    /**
     * Allows public links (/p/<token>, openable without signing in). Allowed when omitted. With false, no new links can be created and existing ones cannot be opened
     * (tile URLs are still unauthenticated, so someone who knows them can read the tiles).
     */
    public_link?: boolean
    /**
     * In strict mode, the role that judges the layers of a public link (a name in roles of db.yaml; the same check as for a share recipient's role is run with this role).
     * In strict mode without it, public links cannot be created or opened. Not used in simple mode.
     */
    public_link_role?: string
    /**
     * How the id in the URL of per-map raster tiles (/maps/<id>/{z}/{x}/{y}.png) is chosen. random (omitted, the default) is an unguessable id separate from the map uid.
     * map_uid is the map's uid (people a map is shared with know it, so in strict mode they can see even layers they could not otherwise see, as images;
     * the administrator accepts this by choosing it, and it can be chosen in strict mode too). When changed, the api resends all map styles to replace the URLs.
     */
    map_raster_url?: MapRasterUrl
}

/** How the id in per-map raster tile URLs is chosen (map_raster_url in app.yaml; the same values as url_id of the tile server). */
export const MAP_RASTER_URLS = ["random", "map_uid"] as const
export type MapRasterUrl = typeof MAP_RASTER_URLS[number]

/** Data export settings (data_export in app.yaml). */
export interface DataExportConfig {
    /**
     * API role that can export (same shape as ExportAccess). Defaults to user (everyone who signed in).
     * granted means admins and users the admin gave the permission (properties.data_export_granted of users).
     */
    access?: ExportAccess
    /** Hours generated files are kept. Defaults to 24. */
    ttl_hours?: number
    /** Exports run at once (workers of this process). Defaults to 1. */
    concurrency?: number
}

/** How mail is sent. May grow, so test with includes. */
export const MAIL_TRANSPORTS = ["smtp", "ses"] as const
export type MailTransport = (typeof MAIL_TRANSPORTS)[number]

/**
 * How mail is sent (mail in app.yaml). Values can point to env vars with `${ENV}` (expanded by the api, same as auth).
 * - smtp: host, port, secure, user, pass (SES SMTP, a Google relay, a Gmail app password, an on-premises relay, ...)
 * - ses: the Amazon SES API. No credentials are written; they are left to the ECS task role, the EC2 instance profile or the SSO profile of a dev machine.
 * No API response includes pass.
 */
export interface MailConfig {
    /** Defaults to smtp. */
    transport?: MailTransport
    /** Sender ("kazamap <noreply@example.jp>" or an address). */
    from?: string
    host?: string
    /** Defaults to 465 when secure, otherwise 587. */
    port?: number
    /** true means TLS from the start (465). false means STARTTLS (if the server supports it). */
    secure?: boolean
    user?: string
    /** Points to an env var in the form `${KZ_ENV_SMTP_PASSWORD}`. */
    pass?: string
    /** Region of ses. Defaults to the standard AWS lookup (AWS_REGION and so on). */
    region?: string
    /** Language of the text when the user's language is unknown (ja_JP, en_US). Defaults to default_locale of app.yaml, then en_US. */
    default_locale?: string
}

/**
 * Notification settings. Email (and how it is sent) and webhooks (a Slack bot and so on) are configured by the administrator.
 * Destinations and credentials are only what the administrator writes in app.yaml (users cannot choose destinations). Passwords and tokens point to env vars in the form `${ENV}`.
 * No API response includes credentials.
 */
export interface NotifyConfig {
    /** Email. No mail is sent when omitted. */
    email?: NotifyEmailConfig
    /** Webhooks (a Slack Incoming Webhook, a Slack bot, a JSON POST to any URL). */
    webhooks?: NotifyWebhookConfig[]
    /** Events to send (NOTIFY_EVENTS). Defaults to all. */
    events?: NotifyEvent[]
    /**
     * Language of the notification text (ja_JP, en_US, ...; translations are in texts.notify of the language pack). The recipient is a shared destination, not a person,
     * so this is used instead of the user's language. Defaults to default_locale of app.yaml, then en_US.
     */
    locale?: string
}

/**
 * Recipients of notification mail. How mail is sent is configured in one place, mail of app.yaml; this is only "who to send to".
 * Nothing is sent without mail. The old notation (notify.email.host and so on) is not supported (not released yet).
 */
export interface NotifyEmailConfig {
    /** Addresses that always receive mail (administrators and so on). */
    to?: string[]
    /** Whether to also notify the user who registered the schedule (email of users). Defaults to true. */
    notify_owner?: boolean
}

/**
 * Webhook destinations.
 * - slack: POST { text } to the Incoming Webhook URL (`${KZ_ENV_SLACK_WEBHOOK_URL}`)
 * - slack_bot: chat.postMessage with a bot token (`${KZ_ENV_SLACK_BOT_TOKEN}`) (channel is a channel id or name)
 * - json: POST { event, title, text, data } to any URL (headers expand `${ENV}`; for authentication headers and so on)
 */
export type NotifyWebhookConfig =
    | { type: "slack", url: string }
    | { type: "slack_bot", token: string, channel: string }
    | { type: "json", url: string, headers?: Record<string, string> }

export const NOTIFY_WEBHOOK_TYPES = ["slack", "slack_bot", "json"] as const satisfies NotifyWebhookConfig["type"][]

/**
 * Events to notify about. May grow or shrink, so test with includes. import_schedule_changed is for a successful run of a whole-scenario schedule,
 * when a table of a new series was created or a file was skipped because no reader matched.
 */
export const NOTIFY_EVENTS = ["import_schedule_failed", "import_schedule_disabled", "import_schedule_recovered", "import_schedule_changed"] as const
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number]

/** Anthropic effort (AiConfig.effort). May grow, so test with includes. */
export const AI_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
export type AiEffort = (typeof AI_EFFORTS)[number]

/**
 * AI assistance settings. There is one key for the whole system, written in app.yaml; it is not stored in the DB or the browser.
 * api_key points to an env var in the form `${KZ_ENV_ANTHROPIC_API_KEY}`, like client_secret of auth.yaml (it can be written directly in the file, but that is discouraged).
 * The key is used only inside the api process and is not included in any API response.
 */
export interface AiConfig {
    /** Destination of the organization key. gemini is only for in-app chat (relay) and cannot be used for import assistance. */
    provider?: AiProvider
    /** For anthropic, defaults to claude-opus-5-5. Required for openai, gemini and ollama. */
    model?: string
    /** Required for anthropic, openai and gemini. Not needed for ollama. */
    api_key?: string
    /**
     * API entry point. For openai and ollama, up to /v1 like baseURL of the OpenAI SDK (ollama defaults to http://localhost:11434/v1; in compose e.g.
     * http://ollama:11434/v1). For anthropic and gemini, only when going through a proxy (up to just before /v1).
     */
    base_url?: string
    /** API role that can use the AI with the organization key (import assistance and the in-app chat relay), same shape as sql_access. Defaults to user. none disables it. */
    access?: SqlAccess
    /** Time limit of one request (seconds). Defaults to 120. */
    timeout_sec?: number
    /** Anthropic effort (low / medium / high / xhigh / max). Defaults to medium. The same value is sent through the relay. */
    effort?: AiEffort
    /** The user's own key (used from the browser straight to the provider in the in-app chat). Works without provider. */
    user_key?: {
        /**
         * API role that can use a personal key (same shape as sql_access). Defaults to user. With none, the decryption key is not handed out and the screen
         * does not show the key registration field (not a security boundary).
         */
        access?: SqlAccess
    }
    /**
     * Automatic English translation on import. When on, after the preread, only table names and column names written in Japanese are translated by the AI and used as names of the new table
     * (POST /imports/translate). Both default to true. Effective only when import assistance can use the organization key.
     */
    auto_translate?: {
        table_names?: boolean
        column_names?: boolean
    }
    /** Drafts the AI creates (ai_drafts). */
    draft?: {
        /** Days drafts are kept. Defaults to 7 (removed by the periodic cleanup). The expiry is computed when reading, as the time it was stored plus the current value (changing it changes the expiry of existing drafts). */
        ttl_days?: number
        /** Maximum body size of PUT /ai/drafts/:uid (bytes). Defaults to 1 MB (AI_DRAFT_DEFAULT_MAX_BODY_BYTES). */
        max_body_bytes?: number
    }
    /** OAuth for the remote MCP. AI clients connect through kazamap's sign-in and consent screens. */
    mcp_oauth?: McpOauthConfig
}

/** ai.mcp_oauth */
export interface McpOauthConfig {
    /**
     * API role that can connect AI clients with OAuth (same shape as sql_access). Defaults to user. With none, the authorization server endpoints (metadata, authorize,
     * token, register) are closed and tokens already issued also get 403 (can be stopped separately from API keys).
     */
    access?: SqlAccess
    /** Lifetime of an access token (seconds). Defaults to 3600. */
    access_token_ttl_sec?: number
    /** Lifetime of a refresh token (days). Extended on every use (each rotation issues a new one with this many days). Defaults to 30. */
    refresh_token_ttl_days?: number
    /**
     * Redirect URIs allowed in strict mode (exact match). Defaults to MCP_OAUTH_DEFAULT_REDIRECT_URIS (claude.ai, chatgpt.com, vscode.dev, cursor.com).
     * Not checked in simple mode (anything over https or loopback).
     */
    redirect_uris?: string[]
    /** Whether strict mode allows loopback redirects (localhost, 127.0.0.1, [::1]; any port). Defaults to true (local clients such as Claude Code and Gemini CLI). */
    allow_loopback?: boolean
}

export interface ImportConfig {
    /** Default schema to import into. Defaults to public. */
    default_schema?: string
    /** Upload limit (bytes) for multipart POST /imports. Defaults to 1 GB. Larger files use the resumable upload (upload) or import from a URL. */
    max_upload_bytes?: number
    /** Resumable upload (tus). The web UI sends files this way. */
    upload?: ImportUploadConfig
    /** Hours temp files are kept. Files of finished jobs are deleted right away, so this is cleanup of leftovers. Defaults to 24. */
    temp_ttl_hours?: number
    /** Imports run at once (workers of this process). Defaults to 1. */
    concurrency?: number
    /**
     * Memory limit of reading one import (DuckDB in a child process), in the notation of DuckDB memory_limit ("2GB" and so on). Defaults to 2GB.
     * Anything over it is written to the temp directory. Memory GDAL allocates by itself is not included.
     */
    memory_limit?: string
    /** Time limit of reading one import (child process), in seconds. When exceeded, the child is stopped with timeout. Defaults to 3600. */
    read_timeout_sec?: number
    /**
     * Reference data tables (used by code_join, SRID scoring and geocoding). Decided as one table per kind.
     * The key is the kind of reference data of a region pack (jp.municipality, jp.postal, jp.abr_town and so on; the keys from before packs, municipality, abr_town and so on, are also read).
     * When omitted, the schema is default_schema and the table is the default name of the scenario that creates the kind (jp_municipalities and so on).
     * The columns must be as defined by the kind (ReferenceKindDef.columns; importing with the scenario produces them).
     */
    reference?: Record<string, { schema?: string, table?: string } | undefined>
    /** Days import reports (the list of addresses geocoding could not resolve and so on; not stored in the DB) are kept. Defaults to 30. */
    report_ttl_days?: number
    /** Whether kazamap fetches open data scenarios automatically. Defaults to true. On closed networks (LGWAN and so on) set false and hand over the files. */
    scenario_fetch?: boolean
    /** Import from a URL. The api fetches URLs users enter, so SSRF protection is tightened here. */
    url?: ImportUrlConfig
    /** Scheduled runs of saved Plans (Sync tables). */
    sync?: ImportSyncConfig
}

/** Resumable upload (tus). A limit separate from multipart. */
export interface ImportUploadConfig {
    /** Maximum size of one file (bytes). Defaults to 20 GB. */
    max_bytes?: number
    /** Hours uploaded files (partial uploads and ones that were not imported) are kept, counted from the last write. Defaults to 24. */
    ttl_hours?: number
}

/** Settings of Sync tables (scheduled runs of saved Plans). */
export interface ImportSyncConfig {
    /** Whether scheduled runs can be used. Defaults to true. With false, none can be registered and registered ones do not run. */
    enabled?: boolean
    /** Stops after this many failures in a row (notification import_schedule_disabled). Defaults to 3. With 0 it never stops. */
    max_failures?: number
}

/**
 * Settings of import from a URL.
 * Private, loopback, link-local and similar addresses are always refused, judged on the IP after the DNS lookup (also for redirect targets).
 * Use allow_private_cidrs only when fetching from an on-premises server (a municipality's GeoServer and so on).
 */
export interface ImportUrlConfig {
    /** Whether import from a URL is possible. Defaults to true. false on closed networks. */
    enabled?: boolean
    /**
     * API role that can import from a URL (same shape as sql_access). Defaults to user.
     * Narrow it when there are public endpoints that trust the source address (an S3 bucket that allows a VPC endpoint or a NAT IP, for example).
     */
    access?: SqlAccess
    /** Hosts that may be fetched. Empty or omitted means no restriction. "example.jp" (that host only), "*.example.jp" (hosts below it and example.jp itself). */
    allow_hosts?: string[]
    /** Hosts that are not fetched (wins over allow_hosts; same notation). */
    deny_hosts?: string[]
    /**
     * Private addresses to open (CIDR, e.g. "10.1.2.0/24"). Loopback, private, CGNAT, ULA and so on can be opened individually.
     * Link-local (169.254.0.0/16 and fe80::/10, which includes the cloud metadata address 169.254.169.254) and 0.0.0.0/8 stay closed even if listed.
     * An opened range is reachable on every port (with 172.16.0.0/12 of compose, redis and postgres too), so list only the hosts you need as /32.
     */
    allow_private_cidrs?: string[]
    /** Whether plain http (unencrypted) is allowed. Defaults to true (some municipality sites are still http only). */
    allow_http?: boolean
    /** Total bytes fetched for one import. Defaults to import.max_upload_bytes. */
    max_bytes?: number
    /** Time limit of fetching for one import (seconds). Defaults to 1800. */
    timeout_sec?: number
    /** Maximum bytes the api receives for a preview (defaults to 100 MB). Tabular text (CSV and so on) returns only the head. */
    preview_max_bytes?: number
}

export type AuthConfig = AuthOptions

/** Values the api knows that the setup screen shows (to be registered with the IdP). */
/** Values of api env vars the screen uses to build URLs from the draft public_url. */
export type SetupHints = PublicUrlEnv

export interface GetBuiltinsResult {
    db: ConnectionResult
    redis: RedisConfig
    auth: AuthOptions
    app: AppConfig
    /** Default way to send mail (empty means no mail). */
    mail?: MailConfig
    /** Default AI settings (empty means the AI with the organization key is not used). */
    ai?: AiConfig
    /** Default error report settings (empty; no default value is set, the screen always requires a choice). */
    error_report?: AnyObject
    hints?: SetupHints
}

/**
 * Where the bundled Redis is (BUILTIN_REDIS_INTERNAL_URL of the api). The settings screen compares the saved redis values with it.
 * The password itself is never returned, only whether there is one.
 */
export interface BuiltinRedisTarget {
    host: string
    port: number
    database: number
    user?: string
    tls?: true
    has_password?: true
}

/**
 * Result of GET /setup/current. values has the same shape as the setup values, with secrets replaced by markers (shared/setup/secrets.ts).
 * revision is the version of the config files (sent back at the top level of the PUT /setup body, which contains the markers). hints is the same as GET /setup/builtins (for the auth form of the settings screen).
 */
export interface GetCurrentSetupResult {
    values: Record<"db" | "redis" | "auth" | "app" | "mail" | "ai" | "error_report", AnyObject>
    revision: string
    hints: SetupHints
    /** Absent when the api does not know a bundled Redis (the env var is missing or unreadable). */
    builtin_redis?: BuiltinRedisTarget
}

/** Result of POST /setup/valid_auth. Only for OIDC, adds what discovery found out. */
export interface ValidAuthResult {
    status: true | string
    /** For AUTH_ENV_NOT_SET: names of the ${NAME} written in values that the api has no env var for. */
    missing_env?: string[]
    oidc?: {
        issuer: string
        /** Whether there is an RP-Initiated Logout endpoint. If not, the screen prompts for logout_url (Cognito and so on). */
        end_session_endpoint: boolean
    }
}

/**
 * Result of POST /setup/valid_new_user. The body is { new_user }. It can only be checked after the DB is configured (before that, DB_NOT_CONFIGURED).
 * unusable lists pg_roles that cannot be used now, candidates lists the selectable roles (same condition as GET /users/pg_roles).
 */
export interface ValidNewUserResult {
    status: true | string
    unusable?: string[]
    candidates?: string[]
}

/** Result of POST /setup/valid_mail. Checks without sending (smtp up to connect, STARTTLS and authentication; ses with GetAccount). */
export interface ValidMailResult {
    status: true | string
    /** For MAIL_ENV_NOT_SET: names of the ${NAME} written in values that the api has no env var for. */
    missing_env?: string[]
    /** For ses (GetAccount). In the sandbox, mail only reaches verified recipients. */
    ses?: {
        sandbox: boolean
        /** Messages that can be sent in 24 hours. */
        max_24_hour_send?: number
    }
}

/**
 * Result of POST /setup/valid_ai. By default it only reads the model list (sends nothing, no cost). send: true (admins only, after setup) sends once.
 * status codes: AI_ENV_NOT_SET, AI_KEY_REQUIRED, AI_MODEL_REQUIRED, invalid_parameter, NOT_DEFINED (ResolveAiConfig), SECRET_REENTER_REQUIRED,
 * ai_auth_failed, ai_rate_limited, ai_timeout, ai_invalid_output, ai_context_too_long, ai_failed (AI_CHAT_ERRORS), ai_list_unavailable (a destination without a list endpoint; informational).
 * The provider's response text and the key are not returned.
 */
export interface ValidAiResult {
    status: true | string
    /** For AI_ENV_NOT_SET: names of the ${NAME} written in values that the api has no env var for. */
    missing_env?: string[]
    /** Model ids in the list (not used as suggestions). Only strings shaped like ids. */
    models?: string[]
    /** Whether the entered model is in this key's list (ollama is compared after adding :latest to names without a tag). false is a warning (saving is not blocked). */
    model_found?: boolean
    /** The entered model is scheduled to be retired (Anthropic lifecycle: deprecated). Warning. */
    model_deprecated?: { retires_at: string | null }
    /** The entered model does not support the effort (medium when omitted) (Anthropic capabilities.effort). Warning. */
    effort_unsupported?: boolean
    /** Tokens used when send: true succeeded (the body of the reply is not returned). */
    usage?: { input: number, output: number }
}

/** Relation between the DB version and this api (same as DbVersionStatus in api/src/migrate.ts). */
export type DbVersionStatus = "ok" | "uninitialized" | "outdated" | "too_new" | "incomplete"

/** Result of POST /setup/inspect_db (api/src/manager/setup/inspect_db.ts). */
export interface InspectDbCandidate {
    schema: string
    prefix: string
    /** Owner of the schema (when separating the admin user from the app user, make this system_role). */
    owner: string
    /** unreadable when db_versions cannot be read (the admin user lacks privileges). */
    status: DbVersionStatus | "unreadable"
    db: string | null
    api: string | null
}

export interface InspectDbResult {
    server: { version: string, version_num: number }
    postgis: { available: string | null, installed: string | null }
    /** Privileges of the admin user (su_user). CREATE EXTENSION postgis needs a superuser (rds_superuser on RDS). */
    su: { user: string, superuser: boolean, rds_superuser: boolean, createrole: boolean, create_on_database: boolean }
    /** The app user (user). exists: false when missing (InitialDB does not create it; have it created first). If superuser, the db form warns. */
    user?: { name: string, exists: boolean, can_login: boolean, superuser: boolean }
    /** The schema written in system_schema. Not returned for public. */
    schema?: { name: string, exists: boolean, owner: string | null }
    /** Existing kazamap schemas (those with db_versions and tables_info). */
    candidates: InspectDbCandidate[]
    /**
     * Per user schema, the number of tables (including views, MVIEWs and foreign tables) and how many the app user can see (USAGE plus SELECT on the table).
     * kazamap, tile and system schemas are excluded. visible is 0 while there is no app user yet.
     */
    schemas?: { name: string, tables: number, visible: number }[]
    /** schemas was cut at the limit. */
    schemas_truncated?: boolean
    /**
     * Anyone (PUBLIC) can CREATE in the public schema (the PG14 and earlier default; it also remains in DBs upgraded from there). Functions placed there by other users
     * could be called from the admin user or from kazamap's SQL. kazamap does not fix this (it never touches the user's DB); the db form points to REVOKE.
     */
    public_create?: boolean
    /**
     * Role checks for using an existing DB in strict mode (sql_mode: strict and roles written, no create_roles).
     * kazamap does not create roles or run GRANT. Missing things are warnings, and grants is SQL for the DBA to run.
     */
    strict?: InspectStrictResult
}

/** One role (one entry of roles) in the strict-mode checks of inspect_db. null means it cannot be checked (the role is missing or does not apply). */
export interface InspectStrictRole {
    pg_role: string
    /** Login role (user of roles; pg_role when omitted). */
    user: string
    /** Connecting as the login role worked (SELECT 1). */
    connect: boolean
    pg_role_exists: boolean
    user_exists: boolean
    /** The login role has LOGIN. */
    can_login: boolean | null
    /** The login role is a member of pg_role (can move with SET ROLE). */
    login_member: boolean | null
    /** The app user (user of db) can SET ROLE to pg_role (on PG16 or later, judged by the SET privilege). */
    app_member: boolean | null
    /** The tile server's connection user (when connecting to the same DB as another user) can SET ROLE to pg_role. null when it does not apply (same user, or another DB). */
    tile_member: boolean | null
    /** pg_role has USAGE and CREATE on the cache schema. null when the schema does not exist yet or the tile server uses another DB. */
    cache: boolean | null
}

export interface InspectStrictResult {
    roles: InspectStrictRole[]
    /** Result of the startup role checks (the same as the [SECURITY] warnings at startup; RoleLoginProblems in shared/helpers/role_check.ts, in English). */
    problems: string[]
    /** Missing GRANTs (SQL for the DBA to run; kazamap does not run them). When a role is missing, what to run after creating it. */
    grants: string[]
    /**
     * Cache schema of the tile server. While it does not exist yet (the tile server's initialization creates it), run its GRANTs after the initialization.
     * null means the tile server uses another DB (the cache schema and the tile server's connection user are not checked here; the tile server warns at startup).
     */
    cache_schema: { name: string, exists: boolean } | null
}

/**
 * Changing the DB connection target. Body of POST /setup/db_check and POST /setup/db_switch.
 * Only the connection (host, port, database, user, password, ssl) can be changed. system_schema, system_prefix, system_role, pool_options, roles and so on
 * stay as in the current db.yaml (the same kazamap schema is viewed over another connection). password may stay as the marker of GET /setup/current (restored only when the destination is the same).
 */
export interface DbSwitchInput {
    db: {
        host: string
        port?: number
        database: string
        user: string
        password?: string | AnyObject
        ssl?: unknown
        /**
         * Admin user. Not written to db.yaml. Used to run migrate when switching to a DB with an older version (outdated; needed in a split setup).
         * Always needed when moving to another DB (new), because the schema and roles are created (same as in setup).
         */
        su_user?: string
        su_password?: string
        /**
         * Owner role (when the admin user and the app user are separate; same as in setup). Used only when moving to another DB (new, other).
         * With new, defaults to the same name as the schema. Roles are shared by the cluster, so moving to another database in the same cluster needs a name different from the current one.
         * With other, defaults to the owner of the destination schema (unless it is the app user).
         */
        system_role?: string
    }
    tile_server?: {
        /** Also change the tile server's connection target (only the one tile server the api knows, TILE_SERVER_INTERNAL_URL). */
        enabled?: boolean
        /** When the tile server's connection user differs from the api's. Without it, the api's new user and password are used. */
        db?: { user?: string, password?: string }
    }
    /** Stop jobs that cannot be waited for and switch anyway (imports fail, running statements are stopped; only switch looks at this). */
    cancel_running?: boolean
}

/**
 * Kind of connection target. Same kazamap: same (version is also the latest) / outdated (migrate first).
 * Moving to another DB: new (no kazamap schema; create the schema and roles and copy over the admin who switched) /
 * other (another kazamap exists; only when the person who switched is an admin there). Moving does not carry metadata over, and deletes sessions.
 */
export type DbSwitchCase = "same" | "outdated" | "new" | "other"

/** Connection target before and after (no password; the same shape as db_before and db_after of the config_changes record table). */
export interface DbTarget { host: string, port: number, database: string, user: string }

export interface DbSwitchCheckResult {
    status: true | string
    case?: DbSwitchCase
    /**
     * Whether it is the same kazamap (judged by started_at of v0.0.0). unverified when the previous DB is unreachable and this cannot be checked
     * (switching is still possible; the screen shows a caution). Moving to another DB (new, other) is other.
     */
    installation?: "same" | "unverified" | "other"
    version?: { db: string | null, api: string | null }
    before?: DbTarget
    after?: DbTarget
    /** What will be done (the list on screen). create_schema, create_admin and clear_sessions occur only when moving to another DB. */
    steps?: ("wait_jobs" | "create_schema" | "migrate" | "create_admin" | "tile_server" | "replace_config" | "reset_pools" | "clear_sessions")[]
    /** su_user is needed (to run migrate in a split setup, or to create the schema when moving to new; if missing, status is db_switch_su_required). */
    su_required?: boolean
    /**
     * Moving to another DB (new, other): switching deletes all sessions, so the admin who switched must also sign in again.
     * Metadata (import history, tables_info, styles, users) stays in the previous DB (a move, not a migration; warnings DB_SWITCH_METADATA_NOT_MOVED).
     */
    relogin?: boolean
    /** What is running now (this process only). Jobs of the import worker (import_id for imports, gc and sync:<schedule_uid> for others) and the number of DB connections borrowed. */
    running?: { jobs: string[], db_sessions: number }
    tile_server?: {
        /** The api knows the tile server (TILE_SERVER_INTERNAL_URL and TILE_SERVER_API_KEY exist). */
        available: boolean
        /** The tile server's current connection target (the password is not returned). null when unreachable. */
        current: DbTarget | null
        /** The current target is the same as the api's current target (host, port, database). The default of "also change the tile server" on screen. */
        same_as_api: boolean
        /** The connection user differs from the api's (have the user enter user and password of tile_server.db). */
        user_differs: boolean
        /** When moving to another DB (new, other) the tile server is always changed too (tile_server.enabled is not looked at). */
        required?: boolean
    }
    /**
     * Things to tell on screen although switching is possible. INSTALLATION_UNVERIFIED (the previous DB is unreachable so it cannot be checked whether this is the same kazamap) /
     * DB_SWITCH_METADATA_NOT_MOVED (moving to another DB; always shown) / DB_SWITCH_TARGET_PASSWORD (with other, local-admin users sign in with the destination's password) /
     * DB_SWITCH_SCHEMA_EXISTS (with new, a schema of the same name that is not kazamap exists at the destination; it is created there) /
     * DB_SWITCH_ROLES_KEPT (roles of db.yaml, the strict-mode login roles, stay as they are; the destination needs those roles).
     */
    warnings?: string[]
}

/** Privilege chosen per role and per schema when switching from simple to strict mode. none grants nothing. */
export type StrictSchemaAccess = "read" | "write" | "none"

/**
 * Switching from simple mode to strict mode (body of POST /setup/strict_check and POST /setup/strict_switch).
 * Either a bundled DB (roles are created with create_roles) or an existing DB (write the login connections of roles the DBA created into roles).
 */
export interface StrictSwitchInput {
    /** Bundled DB: roles to create (same shape as create_roles of strict setup; access is the default per schema). */
    create_roles?: { pg_role: string, access: "read" | "write" }[]
    /**
     * Bundled DB: privileges per schema ({ schema: { pg_role: read / write / none } }). Schemas and roles not written use access of create_roles.
     * The target schemas are data_schemas of the check (a schema name that is not listed is invalid_parameter).
     */
    schema_access?: Record<string, Record<string, StrictSchemaAccess>>
    /** Existing DB: login connections of the roles (same shape as roles of db.yaml; kazamap does not create roles or run GRANT). */
    roles?: Record<string, AnyObject>
    /** Bundled DB where the app user is not separate yet: the admin user's password (not saved, so it is not in db.yaml). */
    su_password?: string
    /** The roles the person switching can use and their default role (required; prevents locking oneself out). */
    self?: { pg_roles: string[], default_pg_role: string }
    /** Role given to every other user who has no role (not given when omitted). */
    others_pg_role?: string
    /**
     * Role to record on layers and scheduled imports that have no recorded role. With a bundled DB it is also made the owner of the data created in simple mode (a role that can write).
     * Defaults to self.default_pg_role.
     */
    resave_role?: string
    /** POST /setup/strict_switch only: running imports and exports may be stopped if they cannot be waited for (same as cancel_running of db_switch). */
    cancel_running?: boolean
}

/**
 * Content of event: done of POST /setup/strict_switch. Passwords were generated here, so they are returned only this once (db.yaml holds ciphertext; same as created_roles of strict setup).
 */
export interface StrictSwitchDone {
    result: true
    /** Bundled DB: the roles and login roles created (with passwords). */
    created_roles?: { pg_role: string, user: string, password: string }[]
    /** builtin_unseparated: the app user after separating (the password is written only to db.yaml and not returned). */
    app_user?: string
    /**
     * builtin_unseparated: the new password of the admin user (the bundled superuser). After separating it no longer remains in kazamap, so the user must keep a copy.
     * Absent when it could not be changed, with STRICT_SWITCH_ADMIN_PASSWORD_NOT_CHANGED in warnings.
     */
    admin_password?: string
    /**
     * Re-saving layers and scheduled imports that had no recorded role. layers and schedules are the numbers recorded; failed_* are the ones left unrecorded
     * (reason: owner_without_role = the owner has no pg_role or does not exist / busy, conflict / an error from rebuilding the layer (table_deleted, permission_denied,
     * table_not_visible = the table is not visible to that role, tile_server_error and so on) / system_error). What was left is fixed one by one the usual way
     * (the layer's "save again with the current role", editing the schedule). incomplete means an unexpected error stopped it midway and the count could not be finished.
     */
    resaved?: {
        pg_role: string
        layers: number
        schedules: number
        failed_layers: StrictSwitchResaveFailure[]
        failed_schedules: StrictSwitchResaveFailure[]
        incomplete?: true
    }
    /**
     * Things to tell on screen although the switch is done: STRICT_SWITCH_RESAVE_INCOMPLETE (some layers or scheduled imports could not be saved again; see resaved) /
     * STRICT_SWITCH_SELF_ROLES_NOT_SET (the person's own roles could not be granted; grant them in user management) /
     * STRICT_SWITCH_OTHERS_ROLES_NOT_SET (roles could not be granted to some other users) / STRICT_SWITCH_ADMIN_PASSWORD_NOT_CHANGED /
     * STRICT_SWITCH_TILE_ENCRYPTION_FAILED (encryption of the tile server's config could not be turned on; strict db.yaml is written encrypted) /
     * STRICT_SWITCH_RESCAN_INCOMPLETE (the table list could not be rescanned for some roles before re-saving; rescan in the list, then fix).
     */
    warnings?: string[]
}

/** A layer or scheduled import that could not be saved again by the switch. name is the layer name or the destination of the scheduled import. */
export interface StrictSwitchResaveFailure {
    uid: string
    name: string | null
    reason: string
}

/** Something whose owner the switch moves or drops. */
export interface StrictSwitchObject {
    schema: string
    name: string
    kind: "table" | "partitioned_table" | "view" | "mview" | "sequence" | "foreign_table" | "routine" | "type" | "domain"
    /** Arguments of a routine (pg_get_function_identity_arguments). */
    args?: string
    /**
     * Sequence attached to a table column (serial, identity; deptype a and i in pg_depend). Its owner moves with the table so OwnerMoveSql does not emit it,
     * but it goes into the GRANTs of the writable role (INSERT into a serial column needs USAGE).
     */
    column?: true
}

/** Result of POST /setup/strict_check (writes nothing). */
export interface StrictSwitchCheckResult {
    status: true | string
    /**
     * Kind of DB: builtin_unseparated (bundled, app user = admin user; separated during the switch) / builtin_separated (bundled and already separated;
     * the admin user's password is needed) / existing (an existing DB; the DBA creates the roles).
     */
    db_kind?: "builtin_unseparated" | "builtin_separated" | "existing"
    /** The admin user's password is needed (builtin_separated). */
    su_required?: boolean
    /** STRICT_SWITCH_ROLE_EXISTS: names among the roles to create, the app user to separate and the owner roles that already exist in the cluster. */
    conflicts?: string[]
    /** builtin_unseparated: the form after separating (the app user and the owner roles of the api and the tile server). The app user's password is generated by switch. */
    separate?: { app_user: string, owner_role: string, tile_owner_role: string | null }
    /** Bundled DB: schemas that hold data (the default import destination is included even if empty). tables counts tables, views, MVIEWs and foreign tables; owned is how many get a new owner. */
    data_schemas?: { name: string, tables: number, owned: number, default_target: boolean }[]
    /** Bundled DB: the role that owns the data created in simple mode. */
    data_owner?: string
    /** Bundled DB: SQL that switch will run (shown on the confirmation screen; passwords are hidden). Run in order. */
    sql?: string[]
    /** Existing DB: role checks (same as inspect_db; missing GRANTs are for the DBA to run). */
    inspect?: InspectStrictResult
    /** Users other than the person switching who have no role (stopped users are excluded). */
    users_without_role?: { uid: string, display_name: string | null, email: string | null, role: string }[]
    /** Number of layers and scheduled imports without a recorded role (re-saved by the switch). */
    layers_without_role?: number
    schedules_without_role?: number
    /**
     * How many of them are expected to be recordable with resave_role (those whose owner has resave_role after the switch). The rest stay with owner_without_role
     * (users other than the person switching only get others_pg_role, so other people's items stay unless it equals resave_role). Items whose origin cannot be read are counted as expected.
     */
    layers_resavable?: number
    schedules_resavable?: number
    /** Encryption of config secrets: if off now, switch turns it on (the screen points to backing up the key). */
    encryption?: { enabled: boolean }
    /** The tile server (the one the api knows). same_db means it uses the same DB as the api. */
    tile_server?: { available: boolean, current: DbTarget | null, same_db: boolean }
    /**
     * Things to tell on screen although switching is possible. STRICT_SWITCH_TILE_SERVER_UNAVAILABLE (the api does not know a tile server) /
     * STRICT_SWITCH_TILE_OTHER_DB (existing DB where the tile server uses another DB; the roles are needed there too) / STRICT_SWITCH_APP_SUPERUSER (the app user of an existing DB is a superuser) /
     * STRICT_SWITCH_PUBLIC_LINK (public links stay stopped until a role for public links is chosen; always shown).
     */
    warnings?: string[]
}
