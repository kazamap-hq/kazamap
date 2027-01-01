import { createHash, timingSafeEqual } from "node:crypto"
import { Request, Response } from "express"
import { Queue } from "bullmq"
import type IORedis from "ioredis"
import _ from "ansuko"
import { TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"
import clc from "cli-color"
import { GetClient, GetSystemPrefix, GetSystemSchemaName, ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import { Client as RedisClient, ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { ExpandEnv } from "kazamap-shared/helpers/env"
import { AppConfig } from "kazamap-shared/types/setup"
import { CheckDbVersionAt } from "@src/migrate"
import { MailConfigOf, VerifyMail } from "@src/manager/mail"
import { NewBullMQConnection } from "@src/manager/bullmq"
import { INGEST_QUEUE_NAME } from "@src/manager/ingest/queue"
import { DATA_EXPORT_QUEUE_NAME } from "@src/manager/data_export/queue"
import { GENERATED_BASEMAP_QUEUE_NAME } from "@src/manager/generated_basemaps"
import { GEOCODE_PLACE_QUEUE_NAME } from "@src/manager/geocode_place_jobs"
import { STATUS_TOKEN_MIN_LENGTH } from "@src/manager/setup/app"

/**
 * api health status. Same shape as tile-server's tile-server/src/manager/status.ts.
 * - Checks at a fixed interval (API_STATUS_INTERVAL_SEC, default 30 seconds) and keeps the latest result in memory, so `/healthz`
 *   does not query the database and Redis on every call.
 * - Checks: database (SELECT 1 and version), app Redis (PING), mail (when app.yaml has mail: connects without sending; smtp signs in
 *   every time, so on the interval mail is checked only every API_STATUS_MAIL_INTERVAL_SEC, default 600 seconds, reusing the last
 *   result in between), counts of api's queues (imports, exports, blank basemaps, town blocks), and tile-server (reads `/status` at
 *   TILE_SERVER_INTERNAL_URL with TILE_SERVER_API_KEY and includes it).
 * - The tile Redis and tile queues are in tile-server's detail (api does not check them directly, so nothing is checked in two places).
 * - SECURITY (secrets): the detail never contains host names, user names, passwords, SQL or job contents. Failure reasons are error
 *   codes only (ECONNREFUSED, SQLSTATE and the like).
 * - Logs one line (`[STATUS]`) when the result changes.
 * - `kazamap status` (CLI) runs the same CollectStatus once on the spot (inProcess: false; no process information).
 */

export type OverallStatus = "ok" | "degraded" | "down"

/** Result of one check. error is only an error code (no connection strings or host names) */
export interface CheckResult {
    ok: boolean
    latency_ms: number | null
    error?: string
}

export interface DbReport extends CheckResult {
    /** Version check against db_versions (null if unreadable) */
    version: { status: string, db: string | null, api: string | null } | null
}

export interface QueueReport {
    waiting: number
    active: number
    delayed: number
    prioritized: number
    paused: number
    failed: number
    completed: number
    /** Age in seconds of the oldest waiting job. prioritized jobs are not considered */
    oldest_waiting_sec: number | null
    /** The oldest waiting job is older than API_STATUS_QUEUE_STALL_SEC (default 900 seconds) */
    stalled: boolean
}

export interface TileServerReport extends CheckResult {
    /** HTTP status (absent when it could not connect) */
    http_status?: number
    /** tile-server's overall status */
    status?: string
    /** Body of tile-server's `/status` (Redis, tenants, queues, tasks) */
    detail?: unknown
}

export interface ProcessReport {
    build_id: string | null
    started_at: string
    uptime_sec: number
}

export interface StatusReport {
    status: OverallStatus | "unknown"
    checked_at: string | null
    /** The api process that answered (absent when the CLI checked on the spot) */
    process?: ProcessReport
    /** null without db.yaml (before setup) */
    db: DbReport | null
    /** null without redis.yaml */
    redis: CheckResult | null
    /** null when app.yaml has no mail */
    mail: CheckResult | null
    /** null if Redis is unreachable */
    queues: Record<string, QueueReport> | null
    /** null without TILE_SERVER_INTERNAL_URL */
    tile_server: TileServerReport | null
    /** Why it is not ok (the same text as the [STATUS] log) */
    problems: string[]
}

/** Queues api counts (BullMQ, on the same Redis as the import worker) */
export const API_QUEUE_NAMES = [INGEST_QUEUE_NAME, DATA_EXPORT_QUEUE_NAME, GENERATED_BASEMAP_QUEUE_NAME, GEOCODE_PLACE_QUEUE_NAME] as const

const TIMEOUT_MS = 5_000
const PROCESS_STARTED_AT = Date.now()

const envSec = (name: string, fallback: number, min = 0): number => {
    const v = _.toNumber(process.env[name])
    return _.isNil(v) || !Number.isFinite(v) || v < min ? fallback : v
}

const withTimeout = <T>(p: Promise<T>, ms = TIMEOUT_MS): Promise<T> => {
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "TIMEOUT" })), ms)
        timer.unref()
    })
    return Promise.race([p, timedOut]).finally(() => clearTimeout(timer))
}

/** Reduces a failure to its error code (no connection target or credentials; same as tile-server's ShortError) */
export const ShortError = (e: unknown): string => {
    const code = (e as { code?: unknown })?.code
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) { return code }
    try {
        const parsed = JSON.parse((e as Error)?.message ?? "")
        if (typeof parsed?.reason === "string") { return parsed.reason }
    } catch { /* not JSON */ }
    return "error"
}

// ---- Checks ----

/**
 * SELECT 1 on the database, and the db_versions version on the same connection (a dedicated connection outside the pool, so it is ok
 * whenever the database is alive, even if the pool is exhausted). If the previous check has not finished, it waits for that instead
 * of connecting again (so an unresponsive database does not pile up connections).
 */
let dbProbe: Promise<DbReport["version"]> | null = null
const checkDb = async (): Promise<DbReport | null> => {
    if (!DBValidConfig()) { return null }
    const started = Date.now()
    if (!dbProbe) {
        dbProbe = (async () => {
            const c = await GetClient()
            try {
                await c.query("SELECT 1")
                const schemaName = GetSystemSchemaName()
                if (!schemaName) { return null }
                const check = await CheckDbVersionAt(c, schemaName, GetSystemPrefix() ?? "").catch(e => {
                    console.warn("[STATUS]", "failed to read the db version", ShortError(e))
                    return null
                })
                return check ? { status: check.status, db: check.db ?? null, api: check.api ?? null } : null
            } finally {
                await c.end().catch(() => undefined)
            }
        })()
        const probe = dbProbe
        void probe.catch(() => undefined).then(() => { if (dbProbe === probe) { dbProbe = null } })
    }
    try {
        const version = await withTimeout(dbProbe)
        return { ok: true, latency_ms: Date.now() - started, version }
    } catch (e) {
        return { ok: false, latency_ms: null, error: ShortError(e), version: null }
    }
}

const checkRedis = async (): Promise<CheckResult | null> => {
    if (!RedisValidConfig()) { return null }
    const started = Date.now()
    try {
        const pong = await withTimeout(RedisClient().then(c => c.ping()))
        return pong === "PONG" ? { ok: true, latency_ms: Date.now() - started } : { ok: false, latency_ms: null, error: "UNEXPECTED_PING_REPLY" }
    } catch (e) {
        return { ok: false, latency_ms: null, error: ShortError(e) }
    }
}

// Last mail result (reused by interval checks for API_STATUS_MAIL_INTERVAL_SEC; checked again when the settings change)
let lastMail: { key: string, at: number, result: CheckResult } | null = null

/**
 * Mail: checks the connection without sending (smtp: connect, STARTTLS, auth; ses: GetAccount; VerifyMail in mail.ts, the same as
 * setup's connection check). reuse: returns the last result when less than API_STATUS_MAIL_INTERVAL_SEC (default 600 seconds) has
 * passed and the mail settings are the same (interval checks only; the CLI always checks).
 */
const checkMail = async (reuse: boolean): Promise<CheckResult | null> => {
    const config = MailConfigOf(ConfigGet<AppConfig>("app") || null)
    if (!config || _.isEmpty(config)) {
        lastMail = null
        return null
    }
    // The comparison includes secrets, so only a hash is kept as the key
    const key = createHash("sha256").update(_.jsonStringify(config) ?? "").digest("base64")
    if (reuse && lastMail?.key === key && Date.now() - lastMail.at < envSec("API_STATUS_MAIL_INTERVAL_SEC", 600, 30) * 1000) { return lastMail.result }
    const started = Date.now()
    let result: CheckResult
    try {
        // VerifyMail gives up after 10 seconds itself; the 5 seconds here cut in first
        const r = await withTimeout(VerifyMail(config))
        result = r.status === true ? { ok: true, latency_ms: Date.now() - started } : { ok: false, latency_ms: null, error: r.status }
    } catch (e) {
        result = { ok: false, latency_ms: null, error: ShortError(e) }
    }
    lastMail = { key, at: Date.now(), result }
    return result
}

// Connection and queues for reading counts (separate from the worker's; only counts; closed by CloseStatusQueues)
let queueConnection: IORedis | null = null
let queueHandles: Record<string, Queue> | null = null
const statusQueues = (): Record<string, Queue> => {
    queueConnection ??= NewBullMQConnection("STATUS_QUEUES")
    queueHandles ??= Object.fromEntries(API_QUEUE_NAMES.map(name => [name, new Queue(name, { connection: queueConnection! })]))
    return queueHandles
}

/** Closes the counting connection (when stopping, or at the end of the CLI) */
export const CloseStatusQueues = async (): Promise<void> => {
    const handles = queueHandles
    const connection = queueConnection
    queueHandles = null
    queueConnection = null
    await Promise.all(Object.values(handles ?? {}).map(q => q.close().catch(() => undefined)))
    if (connection) { await connection.quit().catch(() => connection.disconnect()) }
}

const QUEUE_COUNT_TYPES = ["waiting", "active", "delayed", "prioritized", "failed", "completed"] as const

/** Counts per queue (BullMQ getJobCounts). null if Redis is unreachable. Also used by `kazamap queue list` and `GET /system/queues` */
export const ReadApiQueueCounts = async (): Promise<Record<string, QueueReport> | null> => {
    const stallSec = envSec("API_STATUS_QUEUE_STALL_SEC", 900, 1)
    try {
        const entries = await withTimeout(Promise.all(Object.entries(statusQueues()).map(async ([name, q]) => {
            const [counts, isPaused] = await Promise.all([q.getJobCounts(...QUEUE_COUNT_TYPES), q.isPaused()])
            // BullMQ counts the waiting jobs of a paused queue as waiting; they are reported as paused, and are not stalled
            const waiting = counts.waiting ?? 0
            const [oldest] = isPaused ? [] : await q.getJobs(["waiting"], 0, 0, true)
            const oldestSec = oldest?.timestamp ? Math.max(0, Math.floor((Date.now() - oldest.timestamp) / 1000)) : null
            const report: QueueReport = {
                waiting: isPaused ? 0 : waiting, active: counts.active ?? 0, delayed: counts.delayed ?? 0, prioritized: counts.prioritized ?? 0,
                paused: isPaused ? waiting : 0, failed: counts.failed ?? 0, completed: counts.completed ?? 0,
                oldest_waiting_sec: oldestSec, stalled: oldestSec !== null && oldestSec > stallSec,
            }
            return [name, report] as const
        })))
        return Object.fromEntries(entries)
    } catch (e) {
        console.warn("[STATUS]", "failed to read the job queues", ShortError(e))
        return null
    }
}

/** tile-server's `/status` (read with the admin key, the TILE_SERVER_API_KEY that api holds) */
const checkTileServer = async (): Promise<TileServerReport | null> => {
    const url = _.trim(process.env.TILE_SERVER_INTERNAL_URL)
    if (!url) { return null }
    const key = TileServerApiKey()
    const started = Date.now()
    try {
        const res = await fetch(`${url.replace(/\/+$/, "")}/status`, {
            headers: key ? { Authorization: `Bearer ${key}` } : {},
            signal: AbortSignal.timeout(TIMEOUT_MS),
        })
        if (!res.ok) {
            await res.body?.cancel().catch(() => undefined)
            return { ok: false, latency_ms: null, http_status: res.status, error: res.status === 401 ? "UNAUTHORIZED" : `HTTP_${res.status}` }
        }
        const body = await res.json() as { status?: string }
        const status = typeof body?.status === "string" ? body.status : undefined
        return { ok: true, latency_ms: Date.now() - started, http_status: res.status, status, detail: body }
    } catch (e) {
        const name = (e as Error)?.name
        return { ok: false, latency_ms: null, error: name === "TimeoutError" || name === "AbortError" ? "TIMEOUT" : ShortError((e as { cause?: unknown })?.cause ?? e) }
    }
}

/** Overall status from the results, and why it is not ok (log text) */
const summarize = (r: Omit<StatusReport, "status" | "checked_at" | "problems" | "process">) => {
    const problems: string[] = []
    if (r.db && !r.db.ok) { problems.push(`db: unreachable (${r.db.error})`) }
    if (r.db?.ok && r.db.version && r.db.version.status !== "ok") {
        problems.push(`db: version ${r.db.version.status} (db ${r.db.version.db ?? "-"}, api ${r.db.version.api ?? "-"})`)
    }
    if (r.redis && !r.redis.ok) { problems.push(`redis: unreachable (${r.redis.error})`) }
    if (r.mail && !r.mail.ok) { problems.push(`mail: ${r.mail.error}`) }
    for (const [name, q] of Object.entries(r.queues ?? {})) {
        if (q.stalled) { problems.push(`queue ${name}: stalled (the oldest waiting job is over ${envSec("API_STATUS_QUEUE_STALL_SEC", 900, 1)} s)`) }
    }
    if (r.tile_server && !r.tile_server.ok) { problems.push(`tile-server: unreachable (${r.tile_server.error})`) }
    if (r.tile_server?.ok && r.tile_server.status && r.tile_server.status !== "ok") { problems.push(`tile-server: ${r.tile_server.status}`) }
    // down: api cannot reach the database (nothing works without it). Not counted before setup (db is null)
    const status: OverallStatus = _.isEmpty(problems) ? "ok" : r.db && !r.db.ok ? "down" : "degraded"
    return { status, problems }
}

const processReport = (): ProcessReport => ({
    build_id: process.env.KAZAMAP_BUILD_ID || null,
    started_at: new Date(PROCESS_STARTED_AT).toISOString(),
    uptime_sec: Math.floor((Date.now() - PROCESS_STARTED_AT) / 1000),
})

/** Checks once. inProcess: include this api process's information (when run inside api; the CLI is another process, so it does not) */
export const CollectStatus = async ({ inProcess = true }: { inProcess?: boolean } = {}): Promise<StatusReport> => {
    const [db, redis, mail, tileServer] = await Promise.all([checkDb(), checkRedis(), checkMail(inProcess), checkTileServer()])
    const queues = redis?.ok ? await ReadApiQueueCounts() : null
    const parts = { db, redis, mail, queues, tile_server: tileServer }
    const { status, problems } = summarize(parts)
    return {
        status,
        checked_at: new Date().toISOString(),
        ...(inProcess ? { process: processReport() } : {}),
        ...parts,
        problems,
    }
}

// ---- Interval checks (inside api) ----

let latest: StatusReport | null = null
let monitorTimer: NodeJS.Timeout | null = null
let checking = false
let lastLogKey: string | null = null
let lastStatus: OverallStatus | null = null

/** Latest result of the interval checks (null before the first check) */
export const LatestStatus = (): StatusReport | null => latest

/** One log line when the result changes (overall status or the reasons it is not ok) */
const logResult = (r: StatusReport) => {
    const status = r.status as OverallStatus
    const key = `${status}|${r.problems.join("; ")}`
    if (key === lastLogKey) { return }
    const line = `${status} (was ${lastStatus ?? "-"})${_.isEmpty(r.problems) ? "" : `: ${r.problems.join("; ")}`}`
    // console.info, not console.log: console.log is silent outside development, and the line saying it is back to ok must reach production logs
    if (status === "ok") { console.info("[STATUS]", clc.green(line)) } else { console.warn("[STATUS]", clc.yellow(line)) }
    lastLogKey = key
    lastStatus = status
}

/** Starts the interval checks (once, at api startup). The first check runs at once */
export const StartStatusMonitor = (): void => {
    if (monitorTimer) { return }
    const intervalSec = envSec("API_STATUS_INTERVAL_SEC", 30, 1)
    const tick = async () => {
        if (checking) { return }
        checking = true
        try {
            const r = await CollectStatus()
            logResult(r)
            latest = r
        } catch (e) {
            console.warn("[STATUS]", "check failed", e)
        } finally {
            checking = false
        }
    }
    void tick()
    monitorTimer = setInterval(() => { void tick() }, intervalSec * 1000)
    monitorTimer.unref()
}

/** Stops the interval checks (when stopping) */
export const StopStatusMonitor = async (): Promise<void> => {
    if (monitorTimer) { clearInterval(monitorTimer) }
    monitorTimer = null
    await CloseStatusQueues()
}

// ---- HTTP ----

const notChecked = (): StatusReport => ({ status: "unknown", checked_at: null, db: null, redis: null, mail: null, queues: null, tile_server: null, problems: [] })

/** Latest result (an empty unknown result before the first check). The same as admin's GET /system/status */
export const LatestStatusOrEmpty = (): StatusReport => latest ?? notChecked()

const digest = (s: string) => createHash("sha256").update(s).digest()

/**
 * SECURITY (authentication): whether bearer matches the monitoring token (status.token in app.yaml; `${KZ_ENV_...}` is expanded).
 * A missing, empty or shorter-than-16-character token (a short hand-written value) matches nobody. Compared in constant time.
 */
export const MatchesStatusToken = (bearer: string | null): boolean => {
    const raw = (ConfigGet<AppConfig>("app") || null)?.status?.token
    const token = typeof raw === "string" ? ExpandEnv(raw).trim() : ""
    return Boolean(token.length >= STATUS_TOKEN_MIN_LENGTH && bearer !== null && timingSafeEqual(digest(bearer), digest(token)))
}

const bearerOf = (req: Request): string | null => {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")
    return m ? m[1].trim() : null
}

/**
 * SECURITY (authorization): what status is shown to whom. `GET /healthz` runs before every gateway (200 even before setup, with a
 * version mismatch, or during a database switch).
 * - `/healthz`: anyone. Only liveness (result) and the overall status (200 even with the database down, so a load balancer does not
 *   keep replacing tasks; look at status to take it out when down).
 * - `/healthz?detail=1`: details only with the monitoring token (status.token in app.yaml, `Authorization: Bearer`); otherwise 401.
 *   Admin sessions and API keys are not checked here, since this is before the gateways; admins see the same in `GET /system/status`.
 */
export const HealthzHandler = (req: Request, res: Response) => {
    // Keep it out of a front CDN (same as tile-server's /status): a CDN that forwards Authorization but still caches could serve the
    // details to someone without the token
    res.setHeader("Cache-Control", "no-store")
    const detail = ["1", "true"].includes(String(req.query.detail ?? ""))
    if (!detail) { return res.json({ result: true, status: latest?.status ?? "unknown" }) }
    if (!MatchesStatusToken(bearerOf(req))) { return res.status(401).end() }
    return res.json({ result: true, ...LatestStatusOrEmpty() })
}
