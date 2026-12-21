import _ from "ansuko"
import {
    CleanQueue, CloseServerAdmin, FlushSessions, FlushSessionsResult, ListQueueJobs, ProbeRedis, RedisProbeMs, QueueCleanResult, QueueCounts, QueueListResult,
    QueueRetryResult, RedisInfo, RedisInfoResult, RetryQueue, ServerAdminError,
} from "@src/manager/server_admin"
import { CloseStatusQueues, CollectStatus, QueueReport, StatusReport } from "@src/manager/status"
import { CloseIngestQueue } from "@src/manager/ingest/queue"
import { CloseDataExportQueue } from "@src/manager/data_export/queue"

/**
 * Where `kazamap queue`, `kazamap redis` and `kazamap status` run.
 * First connects directly to the Redis of redis.yaml (gives up after KAZAMAP_REDIS_PROBE_SEC seconds, 3 by default). If reachable,
 * runs directly (manager/server_admin.ts); otherwise, with a URL and key, goes through the api's `/system/*` with an admin's API key.
 * Which route was used is printed as one line on stderr (keeps the --json output clean).
 * The URL and key come from --api-url and --api-key, or the environment variables KAZAMAP_API_URL and KAZAMAP_API_KEY
 * (the environment variable is recommended for the key, so it stays out of the shell history).
 */

/** How long to wait for an api call (clean can take a while with many jobs) */
const API_TIMEOUT_MS = 120_000

/** CLI options for going through the api */
export const API_OPTIONS = { "api-url": { type: "string" }, "api-key": { type: "string" } } as const

export interface ApiTarget { url: string, key: string }

export interface AdminBackend {
    via: "direct" | "api"
    queueCounts: () => Promise<Record<string, QueueReport> | null>
    listJobs: (name: string, opts: { state?: string, limit?: number }) => Promise<QueueListResult>
    clean: (name: string, kind: string, dryRun: boolean) => Promise<QueueCleanResult>
    retry: (name: string, jobId: string | null, dryRun: boolean) => Promise<QueueRetryResult>
    redisInfo: () => Promise<RedisInfoResult>
    flushSessions: (dryRun: boolean) => Promise<FlushSessionsResult>
    /** direct: checks once on the spot. api: the latest result the api checked at its interval (GET /system/status) */
    status: () => Promise<StatusReport>
    close: () => Promise<void>
}

/** The api URL and key from the arguments or environment (null when both are missing; an error when only one is given) */
export const ApiTargetOf = (values: { "api-url"?: string, "api-key"?: string }): ApiTarget | null => {
    const url = _.trim(values["api-url"] ?? process.env.KAZAMAP_API_URL)
    const key = _.trim(values["api-key"] ?? process.env.KAZAMAP_API_KEY)
    if (!url && !key) { return null }
    if (!url || !key) { throw new ServerAdminError("usage", 0, "give both --api-url and --api-key (or KAZAMAP_API_URL and KAZAMAP_API_KEY)") }
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        throw new ServerAdminError("usage", 0, `--api-url is not a URL: ${url}`)
    }
    if (!["http:", "https:"].includes(parsed.protocol)) { throw new ServerAdminError("usage", 0, "--api-url must start with http:// or https://") }
    if (parsed.username || parsed.password) { throw new ServerAdminError("usage", 0, "--api-url must not contain a user name or password; give the key with --api-key") }
    return { url: parsed.toString(), key }
}

const directBackend = (): AdminBackend => ({
    via: "direct",
    queueCounts: () => QueueCounts(),
    listJobs: (name, opts) => ListQueueJobs(name, opts),
    clean: (name, kind, dryRun) => CleanQueue(name, kind, dryRun),
    retry: (name, jobId, dryRun) => RetryQueue(name, jobId, dryRun),
    redisInfo: () => RedisInfo(),
    flushSessions: dryRun => FlushSessions(dryRun),
    status: () => CollectStatus({ inProcess: false }),
    close: async () => {
        await CloseServerAdmin()
        await CloseStatusQueues()
        // Connections opened by the cancel signal of clean --active
        await CloseIngestQueue()
        await CloseDataExportQueue()
    },
})

/** Turns an api error response into one line readable in the CLI */
const apiErrorMessage = (status: number, body: { position?: string, reason?: string, message?: unknown } | null): string => {
    const reason = body?.reason ?? "-"
    // The router also returns 401 for keys of non-admins (insufficient role)
    if (status === 401) { return "the api did not accept the API key (HTTP 401): it is wrong, revoked or expired, or its owner is not an admin. Check --api-key / KAZAMAP_API_KEY" }
    if (status === 403 && reason === "api_key_write_not_allowed") { return "in strict mode this API key cannot write (HTTP 403). Use a key with write permission" }
    if (status === 403 && reason === "mcp_token_not_allowed") { return "AI connection (MCP) tokens cannot do this (HTTP 403). Use an admin's API key" }
    if (status === 403) { return `the api refused this (HTTP 403, ${body?.position ?? "-"} ${reason})` }
    if (typeof body?.message === "string" && body.message) { return `${body.message} (HTTP ${status})` }
    return `the api returned HTTP ${status} (${body?.position ?? "-"} ${reason})`
}

const apiBackend = (target: ApiTarget): AdminBackend => {
    const base = target.url.endsWith("/") ? target.url : `${target.url}/`
    const call = async <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
        let res: Response
        try {
            res = await fetch(new URL(path, base), {
                method,
                headers: { authorization: `Bearer ${target.key}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(API_TIMEOUT_MS),
            })
        } catch (e) {
            const cause = (e as { cause?: { code?: string } })?.cause?.code ?? (e as Error)?.name ?? "error"
            throw new ServerAdminError("api_unreachable", 0, `cannot reach the api at ${new URL(base).origin} (${cause})`)
        }
        const json = await res.json().catch(() => null) as { result?: boolean, rows?: unknown[], position?: string, reason?: string, message?: unknown } | null
        if (!res.ok || !json || json.result === false) { throw new ServerAdminError(json?.reason ?? "api_error", res.status, apiErrorMessage(res.status, json)) }
        return (Array.isArray(json.rows) ? json.rows[0] : json.rows) as T
    }
    const q = (name: string) => `system/queues/${encodeURIComponent(name)}`
    return {
        via: "api",
        queueCounts: async () => (await call<{ queues: Record<string, QueueReport> | null }>("GET", "system/queues")).queues,
        listJobs: (name, { state, limit }) => {
            const params = new URLSearchParams()
            if (state !== undefined) { params.set("state", state) }
            if (limit !== undefined) { params.set("limit", String(limit)) }
            return call("GET", `${q(name)}${params.size ? `?${params}` : ""}`)
        },
        clean: (name, kind, dryRun) => call("POST", `${q(name)}/clean`, { kind, dry_run: dryRun }),
        retry: (name, jobId, dryRun) => call("POST", `${q(name)}/retry`, { job_id: jobId, dry_run: dryRun }),
        redisInfo: () => call("GET", "system/redis"),
        flushSessions: dryRun => call("POST", "system/redis/flush_sessions", { dry_run: dryRun }),
        status: () => call("GET", "system/status"),
        close: async () => undefined,
    }
}

/**
 * Picks the route. Direct if Redis is reachable; otherwise the api if its URL and key are given. With neither,
 * fails with guidance when requireReach (queue, redis), or stays direct otherwise (status: an unreachable Redis is part of the status).
 */
export const SelectBackend = async (target: ApiTarget | null, { requireReach }: { requireReach: boolean }): Promise<AdminBackend> => {
    // status without URL and key: direct, with no probe and no route line
    if (!target && !requireReach) { return directBackend() }
    const unreachable = await ProbeRedis(RedisProbeMs())
    if (!unreachable) {
        console.error("[kazamap] direct (Redis is reachable from here)")
        return directBackend()
    }
    if (target) {
        console.error(`[kazamap] via the api at ${new URL(target.url).origin} (Redis is not reachable from here: ${unreachable})`)
        return apiBackend(target)
    }
    throw new ServerAdminError("unreachable", 0, `Redis is not reachable from here (${unreachable}). Run this in the api container, or add --api-url and --api-key `
        + "(or KAZAMAP_API_URL and KAZAMAP_API_KEY) with an admin's API key to go through the api")
}
