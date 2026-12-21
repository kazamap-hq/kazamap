// Shapes of error reports (what the user can send to the developers) and the settings and API bodies around them.
// Shared by the api and the web UI, so it must not depend on Node APIs.
//
// The payload is an allow-list: only the fields listed here are kept, and any other field is dropped when the payload is rebuilt.
// The receiving endpoint also rejects fields it does not know.
// Rebuilding and redaction live in shared/helpers/error_redact.ts (the api side is authoritative).

/** Payload schema version. Bump it when a field changes (the receiving endpoint checks it). 3 added the import block (import failures). */
export const ERROR_REPORT_SCHEMA = 3

/**
 * Where the error came from. The set may grow or shrink, so check membership with includes.
 * import is an import failure caused by the data; it is recorded only when the user presses "send to developers".
 * It is separate from an uncaught exception in a worker.
 */
export const ERROR_REPORT_SOURCES = ["webui", "api", "worker", "tile-server", "import"] as const
export type ErrorReportSource = (typeof ERROR_REPORT_SOURCES)[number]

/**
 * Where in the UI the error was caught (schema 2 and later). root is the whole-screen error page (RootErrorBoundary),
 * area is a partial error (AreaErrorBoundary), window is a window error or unhandledrejection.
 * The triage rules read it (a whole-screen error is a P1 candidate). Server-side records do not have it.
 */
export const ERROR_REPORT_BOUNDARIES = ["root", "area", "window"] as const
export type ErrorReportBoundary = (typeof ERROR_REPORT_BOUNDARIES)[number]

/** Maximum payload size (bytes of UTF-8 JSON). Over the limit, the stack is cut from the bottom. */
export const ERROR_REPORT_MAX_BYTES = 32 * 1024

/** Maximum length of the user's comment (characters). */
export const ERROR_REPORT_COMMENT_MAX = 500

/** Maximum length of the unredacted failure message (import.raw_message), in characters. Same as the redacted message. */
export const ERROR_REPORT_RAW_MESSAGE_MAX = 1000

/** Maximum length of the URL path of an import origin (characters). */
export const ERROR_REPORT_ORIGIN_PATH_MAX = 200

/** Kinds of import plan (ImportPlan.kind in shared/types/import.ts). */
export const ERROR_REPORT_IMPORT_KINDS = ["table", "raster", "split", "create"] as const
export type ErrorReportImportKind = (typeof ERROR_REPORT_IMPORT_KINDS)[number]

/**
 * Kinds of import input (ImportPlan.source.type). table is the source table of a plan that splits an existing table
 * by world grid square (kind split); none is a plan that creates an empty table (kind create).
 */
export const ERROR_REPORT_IMPORT_INPUTS = ["upload", "url", "scenario", "table", "none"] as const
export type ErrorReportImportInput = (typeof ERROR_REPORT_IMPORT_INPUTS)[number]

/** One stack frame (kazamap code only). file is a name relative to the bundle or repository. */
export interface ErrorFrame {
    fn?: string
    file: string
    line?: number
    col?: number
}

/** The running environment (family and major version only). */
export interface ErrorReportEnv {
    /** "Chrome 141" */
    browser?: string
    /** "macOS", "Windows 11" */
    os?: string
    /** Major versions of PostgreSQL and PostGIS ("17", "3.5") */
    pg?: string
    postgis?: string
    /** Authentication type ("oidc" etc.) */
    auth?: string
    /** Simple or strict mode */
    mode?: string
    /** IDs and versions of official packs ("jp@1.3") */
    packs?: string[]
    /** Number of custom (unsigned) packs. Their IDs are not sent. */
    custom_packs?: number
}

/**
 * Where an import came from. Present only when the user allowed it.
 * scenario carries an id and version only for scenarios of official packs; a custom pack sends just custom: true (same as env.packs).
 * Until pack signatures exist, official packs cannot be told apart, so the api always sets custom: true.
 * url is present only when the user ticked the box: the host and path of an https:// or http:// URL
 * (query, fragment, credentials and port are dropped; private or loopback addresses and intranet-looking host names are discarded.
 * See SanitizeImportOriginUrl in shared/helpers/error_redact.ts).
 */
export interface ErrorReportImportOrigin {
    scenario?: { id: string, version: string } | { custom: true }
    url?: { host: string, path: string }
}

/**
 * Details of an import failure (when source is import).
 * Only the failure reason (ImportErrorReason in shared/types/import.ts) and the shape of the plan; never the file itself, column names, values or table names.
 * The redacted message is payload.message. raw_message is included unredacted (column names and values intact)
 * only when the user chose to include the failure message as is. Fingerprints and automatic triage use the redacted side (message, reason).
 */
export interface ErrorReportImport {
    /** Failure reason (ImportErrorReason: invalid_value, read_failed, ...) */
    reason: string
    kind: ErrorReportImportKind
    /** Format (csv, xlsx, shapefile, geotiff, jp.fgd, ...). A custom pack's reader sends "custom" instead of its id. */
    format?: string
    input: ErrorReportImportInput
    /** Table imports only: plain or append, and what to do when a table of the same name exists */
    table_mode?: string
    if_exists?: string
    /** Number of columns to import and their types (no names; a column without a specified type is "auto") */
    columns?: number
    column_types?: string[]
    /** How the geometry is built (native, xy, wkt, geojson, code_join, geocode, ...) and the SRID */
    geometry?: string
    srid?: number
    /** Whether transform SQL, dissolve, split (by world grid square) and lookups are used, and how many; number of grouped inputs (entries or layers) */
    transform?: boolean
    dissolve?: boolean
    split?: boolean
    lookups?: number
    inputs?: number
    /** For a failure while writing to PG, its SQLSTATE (22P02, 23505, ...). Like the reason, it contains no values. */
    sqlstate?: string
    origin?: ErrorReportImportOrigin
    /** Unredacted failure message (up to ERROR_REPORT_RAW_MESSAGE_MAX; control characters dropped). Only when the user chose it. */
    raw_message?: string
}

/**
 * The payload after redaction. The local record (kazamap.error_reports.payload) keeps exactly this shape.
 * comment and install are added when sending (the local record does not have them).
 */
export interface ErrorReportPayload {
    schema: typeof ERROR_REPORT_SCHEMA
    version: { build: string, channel?: string }
    source: ErrorReportSource
    /** Error type (Error.name) */
    kind: string
    /** kazamap error code */
    code?: string
    /** Only when there is no code. The message after redaction. */
    message?: string
    stack: ErrorFrame[]
    /** Route pattern of the screen ("/table/:uid") */
    route?: string
    /** Where in the UI it was caught (web UI only) */
    boundary?: ErrorReportBoundary
    env?: ErrorReportEnv
    /** For an api 5xx, the api's stack */
    server_stack?: ErrorFrame[]
    /** Import failure (only when source is import; otherwise the payload has a different shape) */
    import?: ErrorReportImport
    comment?: string
    /** Installation ID (an HMAC that changes monthly; 16 characters) */
    install?: string
}

/** Default number of days to keep local records (error_report.retention_days, counted from last_at). */
export const ERROR_REPORT_DEFAULT_RETENTION_DAYS = 90

/** Lifetime of the send ticket (send_token), in seconds. */
export const ERROR_REPORT_SEND_TOKEN_TTL_SEC = 30 * 60

/**
 * Result of recording a report (the response of POST /error_reports, and the report field of an api 5xx response).
 * send_token lets this user send this record (30 minutes; absent without Redis). can_send means the setting (send: users) allows it and a token exists.
 */
export interface ErrorReportRef {
    uid: string
    can_send: boolean
    send_token?: string
}

/**
 * Body of POST /error_reports. payload is what the web UI built (the api redacts it again and fixes source to webui).
 * import_uid is for import failures: only when the user presses "send to developers" on the failed card, the api reads the reason, message and plan
 * from imports, builds the payload and records it (no payload is passed). Only the user's own imports: someone else's gives 403,
 * one that has not failed gives 409 not_failed, and a missing one gives 404.
 */
export interface ErrorReportCreateRequest {
    payload?: unknown
    /** When the UI error came from an api 5xx, report.send_token of that response (if it is the user's own, the api stack is added to server_stack) */
    server_send_token?: string
    /** Records an import failure (instead of payload): the uid of the failed import */
    import_uid?: string
}

/** Body of POST /error_reports/:uid/count (the UI sends repeat counts in batches; send_token is the ticket from when it was recorded) */
export interface ErrorReportCountRequest {
    n: number
    send_token: string
}

// ------------------------------------------------------------------ Sending

/** error_report.send in app.yaml. off only records locally; users lets users send (admins also from the list). off when omitted. */
export const ERROR_REPORT_SEND_MODES = ["off", "users"] as const
export type ErrorReportSendMode = (typeof ERROR_REPORT_SEND_MODES)[number]

/** Default destination (kazamap's receiving endpoint). It is opened only after the company is set up; until then requests fail and the UI shows the could-not-send screen. */
export const ERROR_REPORT_DEFAULT_ENDPOINT = "https://report.kazamap.com/v1/reports"

/**
 * Public key of the default endpoint (PEM; GetPublicKey of a KMS asymmetric RSA_3072 key). Reports to the default endpoint are always wrapped with it.
 * Empty until the key is created; while empty, nothing is sent to the default endpoint (endpoint_invalid, no_public_key).
 * To rotate, release a version with the new key here, and keep the old key on the triage side for decryption
 * until the SQS retention period (14 days) plus a margin has passed.
 */
export const ERROR_REPORT_DEFAULT_PUBLIC_KEY = ""

/** How long to wait for the receiving endpoint (milliseconds). */
export const ERROR_REPORT_SEND_TIMEOUT_MS = 10 * 1000

/** Where users can file an issue themselves when sending fails (they review and paste the contents; same public repository as the website). */
export const ERROR_REPORT_ISSUE_URL = "https://github.com/kazamap-hq/kazamap/issues/new"

/** error_report in app.yaml */
export interface ErrorReportConfig {
    send?: ErrorReportSendMode
    /** https:// only */
    endpoint?: string
    /** Public key of a self-hosted endpoint (PEM, RSA 3072 bits). Reports are wrapped and sent only when this is set. Not used for the default endpoint (ERROR_REPORT_DEFAULT_PUBLIC_KEY). */
    public_key?: string
    retention_days?: number
}

/**
 * Body of POST /error_reports/:uid/preview and /send. send_token is the user's ticket (not needed for admins).
 * with_origin and with_raw_message apply to import failures only (source import): the origin URL (import.origin.url) and the unredacted
 * message (import.raw_message) are kept in the payload only when the user ticked them (dropped by default).
 * preview_token is derived from the payload itself, so pass the same value to preview and send (otherwise 409 preview_mismatch).
 * Ignored for records from other sources.
 */
export interface ErrorReportPreviewRequest {
    send_token?: string
    /** The user's comment (up to ERROR_REPORT_COMMENT_MAX; not redacted) */
    comment?: string
    with_origin?: boolean
    with_raw_message?: boolean
}

/** Response of POST /error_reports/:uid/preview: the exact payload to be sent (redacted, with comment and install added) and the token to return when sending */
export interface ErrorReportPreviewResult {
    payload: ErrorReportPayload
    preview_token: string
}

export interface ErrorReportSendRequest extends ErrorReportPreviewRequest {
    preview_token: string
}

/** Response of POST /error_reports/:uid/send (the endpoint's response). fixed_in is only reserved: it is read but nothing is shown for it yet. */
export interface ErrorReportSendResult {
    receipt: string
    fixed_in?: string | null
}

/** One row of the admin list (GET /error_reports) */
export interface ErrorReportSummary {
    uid: string
    fingerprint: string
    version: string
    source: ErrorReportSource
    kind: string
    code: string | null
    /** Reason of an import failure (source import), from payload.import.reason; shown in the list instead of the kind */
    import_reason: string | null
    count: number
    first_at: string
    last_at: string
    last_user_uid: string | null
    /** Number of successful sends */
    sent_count: number
    /** The last send attempt (including failures) */
    last_send: ErrorReportSendRecord | null
}

/** One row of the send history (including failures) */
export interface ErrorReportSendRecord {
    sent_at: string
    sent_by: string
    ok: boolean
    receipt: string | null
    /** Why it could not be sent (send_failed or endpoint_invalid) */
    reason: string | null
    /** Short cause (status_500, ENOTFOUND, timeout, ...) */
    why: string | null
}

/** Admin detail (GET /error_reports/:uid) */
export interface ErrorReportDetail extends ErrorReportSummary {
    payload: ErrorReportPayload
    /** Send history (newest first) */
    sends: ErrorReportSendRecord[]
    /** Whether the admin can send from here (send is users) */
    can_send?: boolean
}
