import { rename, stat } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import path from "node:path"
import { CanAcquireScenario, CanAcquireRasterScenario, IsAllowedScenarioUrl, ScenarioDownloads, type ScenarioScopes } from "kazamap-shared/ingest/scenarios"
import { ScenarioOf, RasterScenarioOf } from "kazamap-shared/plugin/registry"
import type { ScenarioAcquireDef, ScenarioDef, ScenarioDownload } from "kazamap-shared/plugin/types"
import { ImportProgress, ImportRasterPlan, ImportTablePlan } from "kazamap-shared/types/import"
import { IngestError } from "./error"
import { ExpandScenarioScopes } from "./reference"
import { ContentLengthOf, type FetchPolicy, SafeFetch, WriteBodyToFile } from "./safe_fetch"
import { IsEmptyZipFile, IsZipFile } from "./source"

// Automatic fetch of open data scenarios. Only the URLs from expanding the URL templates in the region pack's scenario definition
// (for jp, plugins/all_jp/jp/shared/scenarios.ts) are fetched (a Plan never carries a URL).
// Outbound HTTP goes through the same safe_fetch.ts as URL imports (checks the IP after DNS resolution and every redirect destination).
//
// SECURITY (SSRF, outbound HTTP):
// - The URLs fetched are only those built from the scenario definition (the acquire.files templates) with the Plan's scenario.id and scopes
//   (source.scopes; only values from the fixed list or that pass the pattern (plus codeKey); ScenarioScopeIssues).
//   The rules: https only, IsAllowedScenarioUrl (the scenario's acquire.hosts, no port, no userinfo) and import.url.deny_hosts in app.yaml.
//   Private network addresses cannot be opened (allow_private_cidrs is not used).
// - Redirects are followed by safe_fetch.ts, and only destinations that pass the same rules are followed.
// - A size limit (import.max_upload_bytes; both Content-Length and the bytes actually received) and a time limit (FETCH_TIMEOUT_MS).
// - Only fixed names (download_<n>.<ext>) inside the import's temp directory are written. Names inside the URL are never used in paths.
// - On closed networks, import.scenario_fetch: false in app.yaml turns it off (scenario_fetch_disabled at intake).
// - Transient failures (connection dropped, 5xx and 429 from the server) retry the same URL several times (a nationwide N03 download was cut at 97%).
//   If the server honors Range (Accept-Ranges: bytes) and has a strong ETag or Last-Modified, it resumes with If-Range.
//   Only a 206 whose start matches is appended; a 200 (the content changed, or Range was ignored) rewrites from the start.
//   The retry URL is the same as the first (SafeFetch checks redirects again). The time limit covers the whole file including retries.
// When changing: keep every URL going through ScenarioDownloadsOf and SafeFetch.

/** Time limit for one file (a nationwide N03 is about 800 MB) */
export const FETCH_TIMEOUT_MS = 30 * 60 * 1000
/** Interval between progress reports */
const PROGRESS_INTERVAL_MS = 1000
// The 60 s and 120 s delays exist because e-Stat kept returning 503 for nearly 2 minutes and the fetch of 47 prefectures stopped midway
const DEFAULT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000]
/** Intervals between retries after a transient failure (retries stop at this count) */
let retryDelaysMs = DEFAULT_RETRY_DELAYS_MS
/** For golden tests: replaces the retry intervals (null restores them) */
export const SetScenarioFetchRetryDelays = (ms: number[] | null) => { retryDelaysMs = ms ?? DEFAULT_RETRY_DELAYS_MS }

/** Failures that may be retried (connection error codes, 5xx and 429 from the server). URLs not allowed, size limit, 4xx, time limit and cancel are not retried */
const RETRYABLE_CODES = ["ECONNRESET", "ECONNABORTED", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]
const isRetryable = (e: unknown): boolean =>
    e instanceof IngestError && e.reason === "fetch_failed" && (RETRYABLE_CODES.includes(e.message) || /^HTTP (?:5\d\d|429) /.test(e.message))

/** Start of Content-Range of a 206 (bytes <start>-<end>/<total>; null if unreadable) */
const contentRangeStart = (res: Response): number | null => {
    const m = /^bytes (\d+)-\d+\/(?:\d+|\*)$/.exec(res.headers.get("content-range")?.trim() ?? "")
    return m ? Number(m[1]) : null
}

/** The value usable for If-Range (a strong ETag or Last-Modified). null if the server does not honor Range */
const rangeValidatorOf = (res: Response): string | null => {
    if (res.headers.get("accept-ranges")?.toLowerCase() !== "bytes") { return null }
    const etag = res.headers.get("etag")
    return etag && !etag.startsWith("W/") ? etag : res.headers.get("last-modified")
}

/**
 * Fetches one URL to dest. Transient failures retry at retryDelaysMs intervals and resume midway when possible (see the top of the file).
 * onLength receives Content-Length of the first response (a hint for the total; not called on retries)
 */
export const FetchToFile = async (url: string, dest: string, policy: FetchPolicy, counter: { received: number, maxBytes: number, onBytes?: () => void },
    signal: AbortSignal, onLength: (length: number | null) => void): Promise<void> => {
    let written = 0
    let validator: string | null = null
    let first = true
    for (let attempt = 0; ; attempt++) {
        try {
            const range = written > 0 && validator ? { start: written, validator } : undefined
            const { res } = await SafeFetch(url, { policy, signal, ...range ? { range } : {} })
            const resumed = !!range && res.status === 206 && contentRangeStart(res) === written
            if (!resumed) {
                if (res.status === 206) {
                    await res.body?.cancel()
                    throw new IngestError("fetch_failed", `unexpected partial content: ${new URL(url).host}`)
                }
                // From the start (first try, the server ignores Range, or the content changed). Undo what was counted before
                counter.received -= written
                written = 0
                validator = rangeValidatorOf(res)
                if (first) { onLength(ContentLengthOf(res)) }
                first = false
            }
            const before = counter.received
            try {
                await WriteBodyToFile(res, dest, counter, signal, resumed)
            } finally {
                // The resume position is the size actually written to the file (when cut, counted bytes may not be written yet). The count is adjusted to match
                const size = (await stat(dest).catch(() => null))?.size ?? 0
                counter.received = before + size - written
                written = size
            }
            return
        } catch (e) {
            if (attempt >= retryDelaysMs.length || !isRetryable(e)) { throw e }
            // The URL is not logged (a key can be in the query)
            console.warn("[Ingest]", "fetch failed, retrying", `${attempt + 1}/${retryDelaysMs.length}`, (e as Error).message, written > 0 && validator ? `resume at ${written}` : "from the start")
            try {
                await sleep(retryDelaysMs[attempt], undefined, { signal })
            } catch {
                if ((signal.reason as Error)?.name === "TimeoutError") { throw new IngestError("fetch_failed", "timeout") }
                throw signal.reason
            }
        }
    }
}

export interface FetchedSource {
    path: string
    /** The target inside the zip (entry of ScenarioDownload) */
    entry: string
    /** The ABR position reference (part of ScenarioDownload) */
    part?: "pos"
    /** entry is a `*` pattern (every matching .shp is taken; SourceFile.entryPattern in source.ts) */
    entryPattern?: true
}

/** Fetch rules of a scenario (only that scenario's hosts, including redirect destinations) */
type FetchScenarioDef = ScenarioDef & { acquire: ScenarioAcquireDef }

const scenarioPolicy = (scenario: FetchScenarioDef, denyHosts: string[]): FetchPolicy => ({
    allowHosts: [],
    denyHosts,
    allowPrivate: null,
    allowHttp: false,
    extraCheck: u => IsAllowedScenarioUrl(u.toString(), scenario.acquire.hosts),
})

/**
 * The files (fixed URLs) to fetch from the Plan's scenario and source.scopes. The scopes are already validated in the Plan, but they go into the URL, so they are checked again here.
 * A table Plan gets only table scenarios and a raster Plan only raster scenarios.
 * expanded has the scope values replaced by their children (ExpandScenarioScopes; e-Stat designated cities -> wards)
 */
export const ScenarioDownloadsOf = (plan: ImportTablePlan | ImportRasterPlan, expanded?: ScenarioScopes): { scenario: FetchScenarioDef, downloads: ScenarioDownload[] } => {
    if (plan.source.type !== "scenario" || !plan.scenario) { throw new IngestError("invalid_plan", "scenario source requires scenario") }
    const scenario = plan.kind === "raster" ? RasterScenarioOf(plan.scenario.id) : ScenarioOf(plan.scenario.id)
    if (!scenario) { throw new IngestError("invalid_plan", `unknown scenario: ${plan.scenario.id}`) }
    if (!(plan.kind === "raster" ? CanAcquireRasterScenario(scenario) : CanAcquireScenario(scenario))) { throw new IngestError("invalid_plan", `scenario cannot be fetched: ${plan.scenario.id}`) }
    try {
        return { scenario: scenario as FetchScenarioDef, downloads: ScenarioDownloads(scenario as FetchScenarioDef, plan.source.scopes, expanded) }
    } catch (e) {
        throw new IngestError("invalid_plan", (e as Error).message)
    }
}

/**
 * Fetches the scenario's files into the import's temp directory (one at a time).
 * fetch_failed when the total exceeds maxBytes (before fetching if Content-Length tells, otherwise cut off by the bytes received)
 */
export const FetchScenarioSources = async (
    plan: ImportTablePlan | ImportRasterPlan,
    workDir: string,
    options: { maxBytes: number, signal: AbortSignal, progress: (p: ImportProgress) => void, denyHosts?: string[] },
): Promise<FetchedSource[]> => {
    // Replaces designated cities with wards (list.master expand; e-Stat does not serve files for the cities themselves). The scopes are checked first
    ScenarioDownloadsOf(plan)
    const expanded = plan.source.type === "scenario" && plan.scenario && plan.kind !== "raster"
        ? await ExpandScenarioScopes(ScenarioOf(plan.scenario.id)!, plan.source.scopes) : {}
    const { scenario, downloads } = ScenarioDownloadsOf(plan, expanded)
    const policy = scenarioPolicy(scenario, options.denyHosts ?? [])
    const fetched: FetchedSource[] = []
    const counter = { received: 0, maxBytes: options.maxBytes, onBytes: () => report() }
    let total: number | null = 0
    let last = 0
    const report = (force = false) => {
        if (!force && Date.now() - last < PROGRESS_INTERVAL_MS) { return }
        last = Date.now()
        options.progress({ stage: "downloading", processed_rows: null, total_rows: null, processed_bytes: counter.received, total_bytes: total })
    }
    report(true)
    for (const [i, d] of downloads.entries()) {
        const signal = AbortSignal.any([options.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
        const ext = path.extname(new URL(d.url).pathname).toLowerCase()
        let dest = path.join(workDir, `download_${i}${/^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ""}`)
        await FetchToFile(d.url, dest, policy, counter, signal, length => {
            if (length === null) { total = null } else if (total !== null) { total += length }
        })
        // A URL path with no extension (an e-Stat zip chosen by query) becomes .zip when the content is a zip (preprocessing tells zips by extension).
        // The name in the response header is not used
        if (ext === "" && await IsZipFile(dest)) {
            await rename(dest, `${dest}.zip`)
            dest = `${dest}.zip`
        }
        // For scenarios that treat an empty zip as a fetch failure (e-Stat returns a 22-byte zip with 200 even for a code that does not exist;
        // going on would give entry_not_found and not tell which scope value is wrong)
        if (scenario.acquire.emptyZipIsError && path.extname(dest) === ".zip" && await IsEmptyZipFile(dest)) {
            throw new IngestError("fetch_failed", `empty zip: ${d.url}`)
        }
        fetched.push({ path: dest, entry: d.entry, ...(d.part ? { part: d.part } : {}), ...(d.entry.includes("*") ? { entryPattern: true as const } : {}) })
    }
    report(true)
    return fetched
}
