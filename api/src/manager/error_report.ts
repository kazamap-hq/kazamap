import { existsSync, realpathSync } from "node:fs"
import path from "node:path"
import { createHash, createHmac, KeyObject, randomBytes, timingSafeEqual } from "node:crypto"
import { Agent as HttpsAgent, request as httpsRequest } from "node:https"
import { First, Rows } from "kazamap-shared/helpers/db"
import { DbErrorEnv } from "kazamap-shared/helpers/error_env"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { Delete as RedisDelete, Get as RedisGet, Set as RedisSet, ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import {
    BuildErrorPayload, ErrorFingerprint, ErrorFingerprintKey, FrameFileOf, IsUserSqlError, SanitizeErrorPayload, ServerFrameFileOf,
} from "kazamap-shared/helpers/error_redact"
import { ErrorReportEnvelope, ParseErrorReportPublicKey, SealErrorReport } from "kazamap-shared/helpers/error_seal"
import {
    ERROR_REPORT_DEFAULT_ENDPOINT, ERROR_REPORT_DEFAULT_PUBLIC_KEY, ERROR_REPORT_DEFAULT_RETENTION_DAYS, ERROR_REPORT_SEND_MODES, ERROR_REPORT_SEND_TIMEOUT_MS, ERROR_REPORT_SEND_TOKEN_TTL_SEC,
    type ErrorFrame, type ErrorReportDetail, type ErrorReportEnv, type ErrorReportPayload, type ErrorReportPreviewResult, type ErrorReportRef,
    type ErrorReportSendMode, type ErrorReportSendRecord, type ErrorReportSendResult, type ErrorReportSource, type ErrorReportSummary,
} from "kazamap-shared/types/error_report"
import { StableJson } from "kazamap-shared/ai/tools/stable_json"
import { GenerateUid } from "kazamap-shared/uid"
import { getAuthConfig } from "@src/manager/auth_config"
import { GetTileServerErrors, TileServerTarget } from "@src/manager/table_layer"

// Local records of errors (table error_reports): stores sanitized reports, collects tile-server errors, and previews/sends reports to the receiver.
//
// - Only kazamap errors are recorded. DB errors caused by the user's SQL or data (IsUserSqlError) are not recorded.
// - SanitizeErrorPayload always runs before saving (the api is authoritative; web UI preprocessing is not trusted). comment and install are not kept locally (added when sending).
// - Same fingerprint and same version share one row; only the count, last time and user advance. The body stays that of the first one.
// - A failure to record must not stop the real work (5xx response, worker cleanup), and must not wait too long when the DB is down (RECORD_TIMEOUT_MS).
// - The send ticket (send_token) lives in Redis for 30 minutes and points to this person's this record only (other people's errors cannot be sent by number).
// - Import failures (source import) are built from imports by error_report_import.ts and recorded one row per import.

/** Upper bound for waiting on recording (do not delay 5xx responses too much). */
const RECORD_TIMEOUT_MS = 2000
const DAY_SEC = 24 * 60 * 60
const SEND_TOKEN_KEY = (token: string) => `error_report:send:${token}`
const SEND_TOKEN_RE = /^[0-9a-f]{64}$/

/** Version of this api (KAZAMAP_BUILD_ID baked in at build time; "dev" under tsx in development). */
export const BuildVersion = () => ({ build: process.env.KAZAMAP_BUILD_ID || "dev" })

/**
 * File names of server frames: only under the api directory (/app in production, api/ in development) and under the parent of the real path of shared
 * (in development node_modules/kazamap-shared is a symlink to the repository shared/, and stacks show the real path).
 * The production bundle has no kazamap-shared node_modules, so only the api directory applies.
 */
const serverFileOf: FrameFileOf = (() => {
    const roots = [process.cwd()]
    const shared = path.resolve(process.cwd(), "node_modules", "kazamap-shared")
    if (existsSync(shared)) { roots.push(path.dirname(realpathSync(shared))) }
    return ServerFrameFileOf(roots)
})()

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> => {
    let timer: NodeJS.Timeout | undefined
    return Promise.race([
        p.finally(() => clearTimeout(timer)),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); timer.unref() }),
    ])
}

/**
 * Server environment (the env fields the server knows): PostgreSQL major version, PostGIS major and minor version, simple/strict mode (DbErrorEnv;
 * re-read every 10 minutes) and authentication type. Fields that could not be read are omitted. Region packs (packs, custom_packs) are not included
 * because there is no way (signing) to tell official packs from others yet, and a pack name would identify an organization.
 */
export const ServerErrorEnv = async (): Promise<ErrorReportEnv> => {
    const env = { ...await DbErrorEnv() }
    const auth = getAuthConfig().type
    if (typeof auth === "string") { env.auth = auth }
    return env
}

const errorReportConfig = () => (GetConfig<{ error_report?: Record<string, unknown> }>("app") || {}).error_report ?? {}

/** Days to keep local records (error_report.retention_days in app.yaml). */
export const ErrorReportRetentionDays = (): number => {
    const days = errorReportConfig().retention_days
    return typeof days === "number" && Number.isFinite(days) && days > 0 ? days : ERROR_REPORT_DEFAULT_RETENTION_DAYS
}

/** Whether reports may be sent out (error_report.send in app.yaml; missing or unknown values are off). Re-read every time, so neither editing the screen nor calling the API directly sends anything unless allowed. */
export const ErrorReportSendModeOf = (): ErrorReportSendMode => {
    const send = errorReportConfig().send
    return ERROR_REPORT_SEND_MODES.includes(send as ErrorReportSendMode) ? send as ErrorReportSendMode : "off"
}

/** Whether the destination is an https:// URL (http and malformed values are not accepted). */
export const IsErrorReportEndpoint = (v: unknown): v is string => {
    if (typeof v !== "string") { return false }
    try {
        const url = new URL(v)
        return url.protocol === "https:" && !url.username && !url.password && !!url.hostname
    } catch {
        return false
    }
}

/** Destination (the kazamap receiver when not set; null for a malformed one = do not send; CheckErrorReportConfig stops it before saving, so only hand-written config can reach this). */
export const ErrorReportEndpoint = (): string | null => {
    const endpoint = errorReportConfig().endpoint
    if (endpoint === undefined || endpoint === null || endpoint === "") { return ERROR_REPORT_DEFAULT_ENDPOINT }
    return IsErrorReportEndpoint(endpoint) ? endpoint : null
}

/**
 * Public key of the destination. The default receiver is always wrapped with the key embedded in the core (ERROR_REPORT_DEFAULT_PUBLIC_KEY; null = do not send if absent).
 * A custom receiver is wrapped only when error_report.public_key is set in app.yaml (undefined when not set = plain as before; null for a malformed key = do not send).
 */
export const ErrorReportSealKeyOf = (endpoint: string): KeyObject | null | undefined => {
    if (endpoint === ERROR_REPORT_DEFAULT_ENDPOINT) { return ParseErrorReportPublicKey(ERROR_REPORT_DEFAULT_PUBLIC_KEY) }
    const pem = errorReportConfig().public_key
    if (pem === undefined || pem === null || pem === "") { return undefined }
    return ParseErrorReportPublicKey(pem)
}

/** Whether the user may send their own records (send is users and the user is signed in; the ticket is attached by ErrorReportRefOf). */
const canSend = (userUid: string | null): boolean => !!userUid && ErrorReportSendModeOf() === "users"

/**
 * Records the sanitized payload (same fingerprint and version only advance the count). Returns the record uid (report number), or null for a malformed payload.
 * comment and install are dropped (not kept in local records).
 * With distinct (the import uid of an import failure), it is mixed into the fingerprint so each import gets its own row even when the fingerprint source is the same:
 * otherwise one person's message and origin could be sent as another person's. The fingerprint is not in the sent payload, so the receiver's fingerprint (reason, format, input, scenario) is unchanged.
 */
export const RecordErrorReport = async (raw: unknown, userUid: string | null, options: { distinct?: string } = {}): Promise<string | null> => {
    const sanitized = SanitizeErrorPayload(raw)
    if (!sanitized) { return null }
    const { comment: _comment, install: _install, ...payload } = sanitized
    const fingerprint = options.distinct
        ? createHash("sha256").update(`${ErrorFingerprintKey(payload)}\n#${options.distinct}`).digest("hex")
        : await ErrorFingerprint(payload)
    const row = await First<{ uid: string }>(
        `INSERT INTO $T{error_reports} AS r (uid, fingerprint, version, source, payload, last_user_uid)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (fingerprint, version) DO UPDATE SET
             count = r.count + 1, last_at = pg_catalog.clock_timestamp(), last_user_uid = EXCLUDED.last_user_uid
         RETURNING uid`,
        [GenerateUid(), fingerprint, payload.version.build, payload.source, payload, userUid],
    )
    return row?.uid ?? null
}

/**
 * Adds the counts of second and later sends batched by the screen (the screen sends the same defect to the records once and then only counts).
 * Does nothing (false) unless the ticket (send_token) belongs to this record and this user. No upper bound on the count (volume limits belong upstream).
 */
export const AddErrorReportCount = async (uid: string, n: number, sendToken: unknown, userUid: string): Promise<boolean> => {
    if (!Number.isSafeInteger(n) || n < 1) { return false }
    if (await ReadSendToken(sendToken, userUid) !== uid) { return false }
    const row = await First<{ uid: string }>(
        `UPDATE $T{error_reports} SET count = count + $2, last_at = pg_catalog.clock_timestamp(), last_user_uid = $3 WHERE uid = $1 RETURNING uid`,
        [uid, n, userUid],
    )
    return !!row
}

/**
 * Records an exception inside the server (api 5xx, internal_error of import/export workers). Not recorded when caused by the user's SQL or data.
 * Failure or timeout returns null (logged only, never thrown).
 */
export const RecordServerError = async (source: Extract<ErrorReportSource, "api" | "worker">, error: unknown, userUid: string | null): Promise<string | null> => {
    if (IsUserSqlError(error)) { return null }
    try {
        return await withTimeout((async () => {
            const payload = BuildErrorPayload({ source, version: BuildVersion(), error, fileOf: serverFileOf, env: await ServerErrorEnv() })
            return payload ? RecordErrorReport(payload, userUid) : null
        })(), RECORD_TIMEOUT_MS)
    } catch (e) {
        console.warn("[ERROR_REPORT]", "failed to record", (e as Error)?.message)
        return null
    }
}

/** Rows accepted from the tile-server per request, and the maximum per collection round (the rest on the next gc). */
const TILE_PULL_LIMIT = 500
const TILE_PULL_MAX_PAGES = 20
/** Continuation of collection (next of the tile-server), per connection (head of the URL sha256). Collected again from the start if it disappears (receiving the same rows repeatedly gives the same result). */
const TILE_SINCE_KEY = (target: string) => `error_report:tile_since:${createHash("sha256").update(target).digest("hex").slice(0, 16)}`
/** Time string of the tile-server (timestamptz ::text; same format as since of GET /errors). */
const TILE_TIME_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/

/**
 * Stores one tile-server row in the local records. source is fixed to tile-server and the row is redacted again; the fingerprint is recomputed by the api.
 * Count and first/last times follow the tile-server values (larger, earlier, later), so receiving the same row repeatedly gives the same result. Malformed rows are not stored.
 */
const recordTileServerRow = async (row: unknown): Promise<boolean> => {
    const r = row && typeof row === "object" ? row as Record<string, unknown> : {}
    const count = Number(r.count)
    if (!Number.isSafeInteger(count) || count < 1 || typeof r.first_at !== "string" || !TILE_TIME_RE.test(r.first_at)
        || typeof r.last_at !== "string" || !TILE_TIME_RE.test(r.last_at) || !r.payload || typeof r.payload !== "object") { return false }
    const sanitized = SanitizeErrorPayload({ ...r.payload as object, source: "tile-server" })
    if (!sanitized) { return false }
    const { comment: _comment, install: _install, server_stack: _serverStack, ...payload } = sanitized
    await First(
        `INSERT INTO $T{error_reports} AS r (uid, fingerprint, version, source, payload, count, first_at, last_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)
         ON CONFLICT (fingerprint, version) DO UPDATE SET
             count = GREATEST(r.count, EXCLUDED.count), first_at = LEAST(r.first_at, EXCLUDED.first_at), last_at = GREATEST(r.last_at, EXCLUDED.last_at)`,
        [GenerateUid(), await ErrorFingerprint(payload), payload.version.build, payload.source, payload, count, r.first_at, r.last_at],
    )
    return true
}

/**
 * Collects the tile-server error records into the local records (run by the gc of the import queue, every 30 minutes). Resumes from the previous position (Redis) with GET /errors.
 * Does nothing (logged only, never thrown) when there is no tile-server config, it is unreachable, or it has no such endpoint (old tile-server, serve-only). Returns the number of rows stored.
 */
export const PullTileServerErrors = async (): Promise<number> => {
    const target = TileServerTarget()
    if (!target) { return 0 }
    const key = TILE_SINCE_KEY(target)
    const saved = RedisValidConfig() ? await RedisGet(key).catch(() => null) : null
    let since: string | null = typeof saved?.since === "string" && TILE_TIME_RE.test(saved.since) ? saved.since : null
    let taken = 0
    try {
        for (let page = 0; page < TILE_PULL_MAX_PAGES; page++) {
            const { status, ok, body } = await GetTileServerErrors(since, TILE_PULL_LIMIT)
            if (!ok) {
                console.warn("[ERROR_REPORT]", "tile-server rejected the error lookup", status, body?.reason)
                break
            }
            const rows = Array.isArray(body?.rows) ? body.rows : []
            for (const row of rows) {
                if (await recordTileServerRow(row)) { taken++ }
            }
            const next = typeof body?.next === "string" && TILE_TIME_RE.test(body.next) ? body.next : since
            if (next !== since && RedisValidConfig()) { await RedisSet(key, { since: next }, ErrorReportRetentionDays() * DAY_SEC) }
            since = next
            if (rows.length < TILE_PULL_LIMIT) { break }
        }
    } catch (e) {
        console.warn("[ERROR_REPORT]", "failed to pull the tile-server errors", (e as Error)?.message)
    }
    return taken
}

/** Creates the send ticket (not attached when there is no Redis). */
const issueSendToken = async (uid: string, userUid: string): Promise<string | undefined> => {
    if (!RedisValidConfig()) { return undefined }
    const token = randomBytes(32).toString("hex")
    await RedisSet(SEND_TOKEN_KEY(token), { uid, user_uid: userUid }, ERROR_REPORT_SEND_TOKEN_TTL_SEC)
    return token
}

/** Record uid the ticket points to (null if it is not the user's ticket or has expired). */
export const ReadSendToken = async (token: unknown, userUid: string): Promise<string | null> => {
    if (typeof token !== "string" || !SEND_TOKEN_RE.test(token) || !RedisValidConfig()) { return null }
    const v = await RedisGet(SEND_TOKEN_KEY(token))
    return v && v.user_uid === userUid && typeof v.uid === "string" ? v.uid : null
}

/** Deletes the ticket (after sending). */
export const RevokeSendToken = async (token: string): Promise<void> => {
    if (SEND_TOKEN_RE.test(token) && RedisValidConfig()) { await RedisDelete(SEND_TOKEN_KEY(token)) }
}

/** Turns a recorded result into the response shape (only signed-in users get a ticket; a ticket failure returns without it; without a ticket the user cannot send, so can_send is false too). */
export const ErrorReportRefOf = async (uid: string, userUid: string | null): Promise<ErrorReportRef> => {
    const token = userUid ? await issueSendToken(uid, userUid).catch(e => {
        console.warn("[ERROR_REPORT]", "failed to issue a send token", (e as Error)?.message)
        return undefined
    }) : undefined
    return { uid, can_send: !!token && canSend(userUid), ...(token ? { send_token: token } : {}) }
}

/** Server-side stack of a record (added to the web UI report as server_stack; only for api and worker records). */
export const ServerStackOf = async (uid: string): Promise<ErrorFrame[] | undefined> => {
    const row = await First<{ payload: ErrorReportPayload }>(
        `SELECT payload FROM $T{error_reports} WHERE uid = $1 AND source = ANY($2)`, [uid, ["api", "worker"]],
    )
    return row?.payload.stack.length ? row.payload.stack : undefined
}

const SEND_COLUMNS = `s.sent_at, s.sent_by, s.ok, s.receipt, s.reason, s.why`

// Of the send history (error_report_sends), only the number of successful sends and the last one are shown in the list.
const SUMMARY_COLUMNS = `r.uid, r.fingerprint, r.version, r.source, r.payload->>'kind' AS kind, r.payload->>'code' AS code,
    r.payload->'import'->>'reason' AS import_reason, r.count::int AS count,
    r.first_at, r.last_at, r.last_user_uid,
    (SELECT pg_catalog.count(*)::int FROM $T{error_report_sends} s WHERE s.report_uid = r.uid AND s.ok) AS sent_count,
    (SELECT pg_catalog.row_to_json(x) FROM (SELECT ${SEND_COLUMNS} FROM $T{error_report_sends} s WHERE s.report_uid = r.uid ORDER BY s.sent_at DESC LIMIT 1) x) AS last_send`

/** Maximum number of send history entries in the detail (newest first). */
const SENDS_LIMIT = 50

/** Admin list (most recently occurred first). */
export const ListErrorReports = async (limit: number, offset: number): Promise<ErrorReportSummary[]> =>
    (await Rows<ErrorReportSummary>(`SELECT ${SUMMARY_COLUMNS} FROM $T{error_reports} r ORDER BY r.last_at DESC, r.uid LIMIT $1 OFFSET $2`, [limit, offset])) ?? []

/** Admin detail (can_send: whether the admin can send from the list = send is users). */
export const GetErrorReport = async (uid: string): Promise<ErrorReportDetail | null> => {
    const row = await First<Omit<ErrorReportDetail, "sends">>(`SELECT ${SUMMARY_COLUMNS}, r.payload FROM $T{error_reports} r WHERE r.uid = $1`, [uid])
    if (!row) { return null }
    const sends = await Rows<ErrorReportSendRecord>(
        `SELECT ${SEND_COLUMNS} FROM $T{error_report_sends} s WHERE s.report_uid = $1 ORDER BY s.sent_at DESC LIMIT $2`, [uid, SENDS_LIMIT],
    )
    return { ...row, sends: sends ?? [], can_send: ErrorReportSendModeOf() === "users" }
}

/** Deletes a local record (and its send history). Returns true if deleted. */
export const DeleteErrorReport = async (uid: string): Promise<boolean> =>
    !!(await First(
        `WITH s AS (DELETE FROM $T{error_report_sends} WHERE report_uid = $1)
         DELETE FROM $T{error_reports} WHERE uid = $1 RETURNING uid`, [uid],
    ))

/** Deletes rows past the retention period (from last_at), with their send history (gc of the import queue). Returns the number deleted. */
export const CleanupErrorReports = async (): Promise<number> => {
    const row = await First<{ count: string }>(
        `WITH d AS (DELETE FROM $T{error_reports} WHERE last_at <= pg_catalog.now() - pg_catalog.make_interval(secs => $1::double precision) RETURNING uid),
              s AS (DELETE FROM $T{error_report_sends} WHERE report_uid IN (SELECT uid FROM d))
         SELECT pg_catalog.count(*) AS count FROM d`,
        [ErrorReportRetentionDays() * DAY_SEC],
    )
    return Number(row?.count ?? 0)
}

// ------------------------------------------------------------------ sending
//
// SECURITY (outbound data, privacy):
// - Only the api sends data out. app.yaml send is re-read before every send (when off, both preview and send return 403). The destination is the single https location the admin wrote in YAML.
// - What is sent is the local record payload (redacted before saving) plus comment and install, passed through SanitizeErrorPayload again. Nothing absent from the record is added, including server_stack.
// - What is shown equals what is sent: preview returns the exact payload and a preview_token (HMAC with the installation secret over uid, issue time and StableJson of the payload),
//   and send rebuilds the payload by the same steps and compares the mark. A changed comment, a new month (install changes) or 10 minutes passing all force a rebuild (409).
// - Receiver responses are read small (up to 16 KiB). Only receipt (a format-checked string) and fixed_in (read only) are used. The response text is never shown on screen or logged.
// - Only sending uses HTTPS_PROXY and NO_PROXY (proxyEnv of the node https.Agent). Other outbound traffic is unchanged.
// - The default receiver gets only an envelope wrapped with the public key (shared/helpers/error_seal.ts). Matching (preview_token) is done on the plain text before wrapping,
//   and wrapping happens right before sending. A custom receiver is wrapped only when public_key is set. With no key or a malformed key nothing is sent (endpoint_invalid).

/** How long a preview mark is valid (milliseconds). Same as the two-step AI call. */
const PREVIEW_TOKEN_TTL_MS = 10 * 60 * 1000
const PREVIEW_ISSUED_HEX = 12
const PREVIEW_TOKEN_RE = /^[0-9a-f]{76}$/
/** Upper bound for reading the receiver response (bytes). */
const SEND_RESPONSE_MAX_BYTES = 16 * 1024
/** Shape of the receipt number and fixed version (a UUID issued by the receiver, a version number; other strings are not shown on screen). */
const RECEIPT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const FIXED_IN_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/
const INSTALL_SECRET_NAME = "error_report"

/** Per-installation secret (created on first use; if created concurrently, the first one stored wins). */
const installSecret = async (): Promise<string> => {
    await First(`INSERT INTO $T{install_secrets} (name, secret) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`, [INSTALL_SECRET_NAME, randomBytes(32).toString("hex")])
    const row = await First<{ secret: string }>(`SELECT secret FROM $T{install_secrets} WHERE name = $1`, [INSTALL_SECRET_NAME])
    if (!row?.secret) { throw new Error("install secret is missing") }
    return row.secret
}

/** Installation ID (first 16 characters of the HMAC of the installation secret and the year-month in UTC; a new month gives a different value). */
export const ErrorReportInstallId = async (now = new Date()): Promise<string> => {
    const month = now.toISOString().slice(0, 7)
    return createHmac("sha256", await installSecret()).update(`kazamap:error-report:install:${month}`).digest("hex").slice(0, 16)
}

/** Whether sending is allowed: an admin (everything from the list) or the owner of this record's ticket. */
export const CanSendErrorReport = async (uid: string, sendToken: unknown, user: { uid: string, role?: string }): Promise<boolean> =>
    ["admin", "system"].includes(user.role ?? "") || await ReadSendToken(sendToken, user.uid) === uid

/**
 * Choices made when sending (import failures only): the origin URL (import.origin.url) and the unredacted message (import.raw_message) stay in the payload
 * only when the user ticks them (dropped by default). A scenario origin ({ custom: true }) is kept. Records from other sources are untouched.
 */
export interface ErrorReportSendOptions {
    with_origin?: boolean
    with_raw_message?: boolean
}

const applySendOptions = (payload: ErrorReportPayload, options: ErrorReportSendOptions): ErrorReportPayload => {
    if (payload.source !== "import" || !payload.import) { return payload }
    const { raw_message, origin, ...rest } = payload.import
    const { url, ...originRest } = origin ?? {}
    const keptOrigin = { ...originRest, ...(options.with_origin === true && url ? { url } : {}) }
    return {
        ...payload,
        import: {
            ...rest,
            ...(Object.keys(keptOrigin).length ? { origin: keptOrigin } : {}),
            ...(options.with_raw_message === true && raw_message ? { raw_message } : {}),
        },
    }
}

/** Payload to send (record payload + comment + installation ID, passed through the redaction again). Null when the record is missing or malformed. */
const sendPayloadOf = async (uid: string, comment: unknown, options: ErrorReportSendOptions): Promise<ErrorReportPayload | null> => {
    const row = await First<{ payload: ErrorReportPayload }>(`SELECT payload FROM $T{error_reports} WHERE uid = $1`, [uid])
    if (!row) { return null }
    return SanitizeErrorPayload({
        ...applySendOptions(row.payload, options), ...(typeof comment === "string" && comment ? { comment } : {}), install: await ErrorReportInstallId(),
    }) ?? null
}

const previewTokenOf = async (uid: string, payload: ErrorReportPayload, issuedAt: number): Promise<string> => {
    const issued = issuedAt.toString(16).padStart(PREVIEW_ISSUED_HEX, "0")
    return createHmac("sha256", await installSecret()).update(`kazamap:error-report:preview\n${uid}\n${issued}\n${StableJson(payload)}`).digest("hex") + issued
}

/** Shows the payload to be sent (sends nothing). Null when there is no record. options (origin, unredacted message) go into the mark (preview_token), so pass the same ones to send. */
export const PreviewErrorReport = async (uid: string, comment: unknown, options: ErrorReportSendOptions = {}): Promise<ErrorReportPreviewResult | null> => {
    const payload = await sendPayloadOf(uid, comment, options)
    return payload && { payload, preview_token: await previewTokenOf(uid, payload, Date.now()) }
}

/**
 * POSTs to the receiver (aborted after 10 seconds, HTTPS_PROXY/NO_PROXY, response up to 16 KiB). A 2xx with a readable receipt number is a result; anything else is a failure reason (a short string for logs; the response text is not included)
 */
const postToEndpoint = (endpoint: string, payload: ErrorReportPayload | ErrorReportEnvelope): Promise<{ ok: true, result: ErrorReportSendResult } | { ok: false, why: string }> =>
    new Promise(resolve => {
        const body = Buffer.from(JSON.stringify(payload), "utf8")
        let settled = false
        const done = (v: { ok: true, result: ErrorReportSendResult } | { ok: false, why: string }) => { if (!settled) { settled = true; resolve(v) } }
        const req = httpsRequest(endpoint, {
            method: "POST",
            agent: new HttpsAgent({ proxyEnv: process.env, keepAlive: false } as ConstructorParameters<typeof HttpsAgent>[0]),
            headers: { "Content-Type": "application/json", "Content-Length": body.length, "User-Agent": "kazamap-error-report" },
            timeout: ERROR_REPORT_SEND_TIMEOUT_MS,
        }, res => {
            const chunks: Buffer[] = []
            let size = 0
            res.on("data", (c: Buffer) => {
                size += c.length
                if (size > SEND_RESPONSE_MAX_BYTES) { res.destroy(); done({ ok: false, why: "response_too_large" }); return }
                chunks.push(c)
            })
            res.on("end", () => {
                const status = res.statusCode ?? 0
                if (status < 200 || status >= 300) { return done({ ok: false, why: `status_${status}` }) }
                let parsed: unknown
                try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { return done({ ok: false, why: "invalid_response" }) }
                const r = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {}
                if (typeof r.receipt !== "string" || !RECEIPT_RE.test(r.receipt)) { return done({ ok: false, why: "invalid_response" }) }
                done({ ok: true, result: { receipt: r.receipt, fixed_in: typeof r.fixed_in === "string" && FIXED_IN_RE.test(r.fixed_in) ? r.fixed_in : null } })
            })
            res.on("error", () => done({ ok: false, why: "response_error" }))
        })
        // 10 seconds in total (connect, send, read). timeout only covers socket silence, so a separate overall timer is set
        const timer = setTimeout(() => { req.destroy(); done({ ok: false, why: "timeout" }) }, ERROR_REPORT_SEND_TIMEOUT_MS)
        timer.unref()
        req.on("timeout", () => { req.destroy(); done({ ok: false, why: "timeout" }) })
        req.on("error", e => done({ ok: false, why: (e as NodeJS.ErrnoException).code ?? "request_error" }))
        req.on("close", () => clearTimeout(timer))
        req.end(body)
    })

export type SendErrorReportOutcome =
    | { ok: true, result: ErrorReportSendResult }
    | { ok: false, reason: "not_found" | "preview_mismatch" | "preview_expired" | "endpoint_invalid" | "send_failed", why?: string }

/** Adds a row to the send history (both successful and failed sends; existing rows are not overwritten). */
const addSendRecord = async (uid: string, senderUid: string, r: { ok: true, receipt: string } | { ok: false, reason: string, why?: string }) => {
    await First(
        `INSERT INTO $T{error_report_sends} (report_uid, sent_by, ok, receipt, reason, why) VALUES ($1, $2, $3, $4, $5, $6)`,
        [uid, senderUid, r.ok, r.ok ? r.receipt : null, r.ok ? null : r.reason, r.ok ? null : r.why ?? null],
    )
}

/**
 * Verifies preview_token, sends to the receiver and adds to the send history (receipt number, sender, time). The ticket (the user's send_token) is deleted by the caller after a successful send.
 * Failed sends (endpoint_invalid, send_failed) are also added to the history. Verification failures (preview_mismatch, preview_expired) sent nothing, so they are not added.
 */
export const SendErrorReport = async (
    uid: string, comment: unknown, previewToken: unknown, senderUid: string, options: ErrorReportSendOptions = {},
): Promise<SendErrorReportOutcome> => {
    const payload = await sendPayloadOf(uid, comment, options)
    if (!payload) { return { ok: false, reason: "not_found" } }
    if (typeof previewToken !== "string" || !PREVIEW_TOKEN_RE.test(previewToken)) { return { ok: false, reason: "preview_mismatch" } }
    const issuedAt = parseInt(previewToken.slice(-PREVIEW_ISSUED_HEX), 16)
    const expected = Buffer.from(await previewTokenOf(uid, payload, issuedAt))
    if (!timingSafeEqual(expected, Buffer.from(previewToken))) { return { ok: false, reason: "preview_mismatch" } }
    const now = Date.now()
    // A time in the future is allowed only by the amount of clock step-backs (colima etc.)
    if (now - issuedAt > PREVIEW_TOKEN_TTL_MS || issuedAt - now > 60_000) { return { ok: false, reason: "preview_expired" } }
    const endpoint = ErrorReportEndpoint()
    if (!endpoint) {
        await addSendRecord(uid, senderUid, { ok: false, reason: "endpoint_invalid" })
        return { ok: false, reason: "endpoint_invalid" }
    }
    const key = ErrorReportSealKeyOf(endpoint)
    if (key === null) {
        const why = endpoint === ERROR_REPORT_DEFAULT_ENDPOINT ? "no_public_key" : "public_key_invalid"
        await addSendRecord(uid, senderUid, { ok: false, reason: "endpoint_invalid", why })
        return { ok: false, reason: "endpoint_invalid", why }
    }
    const sent = await postToEndpoint(endpoint, key ? SealErrorReport(JSON.stringify(payload), key) : payload)
    if (!sent.ok) {
        await addSendRecord(uid, senderUid, { ok: false, reason: "send_failed", why: sent.why })
        return { ok: false, reason: "send_failed", why: sent.why }
    }
    await addSendRecord(uid, senderUid, { ok: true, receipt: sent.result.receipt })
    return sent
}
