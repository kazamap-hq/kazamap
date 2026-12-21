import { existsSync, realpathSync } from "node:fs"
import path from "node:path"
import _ from "ansuko"
import { CurrentTenant, DEFAULT_TENANT, First, IsDbSwitchedError, Rows, RunInTenant } from "kazamap-shared/helpers/db"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { DbErrorEnv } from "kazamap-shared/helpers/error_env"
import { BuildErrorPayload, ErrorFingerprint, FrameFileOf, IsUserSqlError, ServerFrameFileOf } from "kazamap-shared/helpers/error_redact"
import { ERROR_REPORT_DEFAULT_RETENTION_DAYS, type ErrorReportPayload } from "kazamap-shared/types/error_report"
import { GenerateUid } from "kazamap-shared/uid"

// Error recording for tile-server (the error_reports table).
//
// - A 500 from a management endpoint is recorded unless it is a DB error caused by the user's SQL or data (IsUserSqlError), the same as the api's router
//   (deliberately thrown errors are recorded too).
// - Failed jobs, periodic tasks and uncaught exceptions are recorded only when they look like a kazamap bug. Besides the user-SQL case above, DB switches (db_switched),
//   deliberately thrown errors (JSON of { position, reason }: status notices such as a version mismatch or a changed tenant connection) and BullMQ delays are not recorded.
// - The table lives in the DB of the tenant where the error happened (tile-server's schema). Outside a tenant context (uncaught exceptions etc.) it goes to default (db.yaml) if present,
//   otherwise it is only logged. GET /errors called with a tenant's key returns only that tenant's records.
// - SanitizeErrorPayload is always applied before saving (inside BuildErrorPayload). There is no end user, so there is no last-user field.
// - The same fingerprint and version collapse into one row; only the count and the last time advance. The contents stay those of the first one (same as the api's error_reports).
// - The api collects from where it left off (since) with GET /errors and stores the rows as source: tile-server (PullTileServerErrors in the api's manager/error_report.ts).
//   Serve-only mode (TILE_SERVER_MODE=serve) records errors but does not expose the endpoint (GuestServices of the router).

/** Maximum wait for recording (so the 500 response and cleanup after a failed job are not delayed too long; same as the api). */
const RECORD_TIMEOUT_MS = 2000
const DAY_SEC = 24 * 60 * 60
/** Rows per GET /errors call. */
export const ERRORS_LIST_DEFAULT = 200
export const ERRORS_LIST_MAX = 500

/** Version of this tile-server (KAZAMAP_BUILD_ID baked in at build time = the repository version; "dev" under tsx in development). */
const buildVersion = () => ({ build: process.env.KAZAMAP_BUILD_ID || "dev" })

/** Frame file names: only those under the tile-server directory (the contents of dist in production) and under the parent of the real shared package (same as the api's serverFileOf). */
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

/** A deliberately thrown error (`Error(JSON.stringify({ position, reason, ... }))`). It is a status notice, not a bug. */
const isDeliberate = (e: unknown): boolean => {
    const message = typeof e === "string" ? e : (e as Error)?.message
    if (typeof message !== "string" || !message.startsWith("{")) { return false }
    const v = _.parseJSON(message) as { position?: unknown, reason?: unknown } | null
    return !!v && typeof v.position === "string" && typeof v.reason === "string"
}

/** What BullMQ throws to delay or park a job (not a failure). */
const BULLMQ_CONTROL_ERRORS = ["DelayedError", "WaitingError", "WaitingChildrenError", "RateLimitError"]

/** Where it happened. response = a 500 from a management endpoint; background = a job, periodic task or uncaught exception. */
export type TileServerErrorFrom = "response" | "background"

/** Whether to record the error. For a management endpoint's 500: everything except what the user's SQL or data caused. Otherwise: only what looks like a kazamap bug. */
export const ShouldRecordTileServerError = (e: unknown, from: TileServerErrorFrom): boolean => {
    if (!e || IsUserSqlError(e)) { return false }
    if (from === "response") { return true }
    return !IsDbSwitchedError(e) && !isDeliberate(e) && !BULLMQ_CONTROL_ERRORS.includes((e as Error)?.name)
}

/** Records the redacted payload in the current tenant's table (the same fingerprint and version only advance the count). */
const record = async (error: unknown): Promise<boolean> => {
    const payload = BuildErrorPayload({ source: "tile-server", version: buildVersion(), error, fileOf: serverFileOf, env: await DbErrorEnv() })
    if (!payload) { return false }
    const { comment: _comment, install: _install, ...stored } = payload
    const row = await First<{ uid: string }>(
        `INSERT INTO $T{error_reports} AS r (uid, fingerprint, version, payload)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (fingerprint, version) DO UPDATE SET count = r.count + 1, last_at = pg_catalog.clock_timestamp()
         RETURNING uid`,
        [GenerateUid(), await ErrorFingerprint(stored), stored.version.build, stored],
    )
    return !!row
}

/**
 * Records an exception inside tile-server (does nothing for errors that are not recorded). Outside a tenant context it goes to default (db.yaml) if present.
 * Returns false on failure or timeout (only logs; never throws).
 */
export const RecordTileServerError = async (error: unknown, from: TileServerErrorFrom = "background"): Promise<boolean> => {
    if (!ShouldRecordTileServerError(error, from)) { return false }
    const inTenant = CurrentTenant() !== null
    if (!inTenant && !ConfigGet("db")) { return false }
    try {
        const run = () => record(error)
        return (await withTimeout(inTenant ? run() : RunInTenant(DEFAULT_TENANT, run), RECORD_TIMEOUT_MS)) ?? false
    } catch (e) {
        console.warn("[ERROR_REPORT]", "failed to record", (e as Error)?.message)
        return false
    }
}

/** One row of GET /errors (the shape the api stores in its own records; the api recomputes the fingerprint from the contents). */
export interface TileServerErrorRow {
    payload: ErrorReportPayload
    count: number
    first_at: string
    /** The value to pass as the next since (a time string, down to microseconds). */
    last_at: string
}

/** Shape of since (a PG timestamptz string; pass the next of GET /errors as is). */
const SINCE_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/
export const IsErrorsSince = (v: unknown): v is string => typeof v === "string" && SINCE_RE.test(v)

/**
 * Returns up to limit rows that happened after since (whose last_at advanced), oldest last_at first. next is the last_at of the last row (since itself if there are none).
 * The same row is returned again each time its count advances (the api keeps the larger count, so receiving it repeatedly gives the same result).
 */
export const ListTileServerErrors = async (since: string | null, limit: number): Promise<{ rows: TileServerErrorRow[], next: string | null }> => {
    const rows = (await Rows<TileServerErrorRow>(
        `SELECT payload, count::int AS count, first_at::text AS first_at, last_at::text AS last_at
         FROM $T{error_reports} WHERE $1::timestamptz IS NULL OR last_at > $1::timestamptz
         ORDER BY last_at, uid LIMIT $2`,
        [since, limit],
    )) ?? []
    return { rows, next: rows.at(-1)?.last_at ?? since }
}

/** Retention in days (TILE_SERVER_ERROR_RETENTION_DAYS from the env; 90 days, the same as the api default, when missing or not a positive number). */
const retentionDays = (): number => {
    const days = Number(_.trim(process.env.TILE_SERVER_ERROR_RETENTION_DAYS))
    return Number.isFinite(days) && days > 0 ? days : ERROR_REPORT_DEFAULT_RETENTION_DAYS
}

/** Deletes rows past the retention period (counted from last_at) (gc-stale-cache-tables). Returns the number deleted. */
export const CleanupTileServerErrors = async (): Promise<number> => {
    const row = await First<{ count: string }>(
        `WITH d AS (DELETE FROM $T{error_reports} WHERE last_at <= pg_catalog.now() - pg_catalog.make_interval(secs => $1::double precision) RETURNING 1)
         SELECT pg_catalog.count(*) AS count FROM d`,
        [retentionDays() * DAY_SEC],
    )
    return Number(row?.count ?? 0)
}
