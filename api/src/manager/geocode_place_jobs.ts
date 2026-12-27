import { rm } from "node:fs/promises"
import { Job, Queue, type Worker } from "bullmq"
import IORedis from "ioredis"
import _ from "ansuko"
import { IsDbSwitchedError, RunInDbGeneration, ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import { ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import type { GeocodePlaceBuild, GeocodePlaceFinish, GeocodePlaceState } from "kazamap-shared/types/geocode_place"
import type { GeneratedBuildProgress } from "kazamap-shared/types/generated_basemap"
import { NewBullMQConnection } from "@src/manager/bullmq"
import { PausableWorker } from "@src/manager/pausable_worker"
import { RecordServerError } from "@src/manager/error_report"
import { IngestError } from "@src/manager/ingest/error"
import { ClaimScenarioUploads, DetailProgress, GeneratedBasemapError } from "@src/manager/generated_basemaps"
import {
    GeocodePlaceDeclarations, GeocodePlaceEstimates, GeocodePlaceScenarios, GeocodePlaceStatuses, LoadGeocodePlaces, type GeocodePlaceProgress,
} from "@src/manager/geocode_places"
import { RegionMasterDetailError, type RegionMasterDetailProgress } from "@src/manager/region_master_details"

// Jobs for building town-block and lot-number places for the search box. When an admin presses build on the settings screen (POST /system/geocode_places/build),
// a BullMQ job (geocode_places, one at a time) takes the sources declared via LoadGeocodePlaces in order and loads them (fetch and read work like the blank basemap build).
// Job state lives in the BullMQ job itself (active, waiting, failed, completed and progress); no table is kept for rows being built.
// Building = a queued job exists. Failed to build = the latest failure is newer than the latest success. Stalled jobs are left to BullMQ stalled detection.
// Unlike the blank basemap, search keeps working with the existing rows while building (each source is written in one transaction, and old rows stay until the moment of reload).

export class GeocodePlaceError extends Error {
    constructor(public reason: string, public statusCode: number, message?: string) {
        super(message ?? reason)
    }
}

/** Interval at which the job shows it is responsive (updated_at moves even in long steps that write no progress; same as the blank basemap heartbeat). */
const HEARTBEAT_MS = 30_000
/** Interval at which progress is written. */
const PROGRESS_MS = 1000

export const GEOCODE_PLACE_QUEUE_NAME = "geocode_places"
/** upload_dir is the directory the supplied files were moved to (deleted when the job ends). */
interface JobData { force: boolean, files?: Record<string, string[]>, upload_dir?: string }
/** Value written to the job progress (the key points shown on screen and the time of the last write). */
interface JobProgress { progress: GeneratedBuildProgress | null, updated_at: string }

let connection: IORedis | undefined
let jobQueue: Queue<JobData> | undefined
let worker: Worker<JobData> | undefined

const queue = (): Queue<JobData> => {
    connection ??= NewBullMQConnection("GEOCODE_PLACES_QUEUE")
    jobQueue ??= new Queue<JobData>(GEOCODE_PLACE_QUEUE_NAME, { connection })
    return jobQueue
}

const failureMessage = (e: unknown): string =>
    IsDbSwitchedError(e) ? "db_switched: the database connection was changed during the build"
        : e instanceof RegionMasterDetailError || e instanceof IngestError ? `${e.reason}: ${e.message}` : (e as Error)?.message ?? String(e)

/**
 * Body of the job (runs Load and writes progress. Failures are thrown, so the job becomes failed and the reason stays in failedReason).
 * It runs under the DB generation it started with: while files are being downloaded no connection is borrowed, so a switch of the DB connection
 * does not wait for it, and the job must not go on to write into the new DB.
 */
export const ProcessGeocodePlaceBuild = (
    data: JobData, signal: AbortSignal, write: (p: JobProgress) => Promise<unknown>,
): Promise<void> => RunInDbGeneration(() => runBuild(data, signal, write))

const runBuild = async (data: JobData, signal: AbortSignal, write: (p: JobProgress) => Promise<unknown>): Promise<void> => {
    let latest: GeneratedBuildProgress | null = null
    let lastAt = 0
    let step = { key: "", startedAt: "" }
    const put = () => write({ progress: latest, updated_at: new Date().toISOString() }).catch(e => console.warn("[GEOCODE_PLACES]", "progress failed", (e as Error)?.message))
    const heartbeat = setInterval(() => void put(), HEARTBEAT_MS)
    heartbeat.unref()
    try {
        await put()
        await LoadGeocodePlaces({
            force: data.force,
            ...data.files ? { files: data.files } : {},
            signal,
            progress: (p: GeocodePlaceProgress) => {
                // Look at stage changes (scenario, fetch or write) before thinning out updates
                const key = [p.scenario, p.stage === "writing" ? "writing" : "fetch"].join("|")
                const changed = key !== step.key
                if (changed) { step = { key, startedAt: new Date().toISOString() } }
                latest = DetailProgress(p as RegionMasterDetailProgress, step.startedAt)
                if (!changed && Date.now() - lastAt < PROGRESS_MS) { return }
                lastAt = Date.now()
                void put()
            },
        })
        signal.throwIfAborted()
    } catch (e) {
        const message = failureMessage(e)
        console.error("[GEOCODE_PLACES]", "build failed", message)
        if (!(e instanceof RegionMasterDetailError) && !(e instanceof IngestError) && !IsDbSwitchedError(e)) { void RecordServerError("worker", e as Error, null) }
        throw new Error(message)
    } finally {
        clearInterval(heartbeat)
    }
}

/** Starts the worker (only one in this process, concurrency 1). Does not start when the DB or Redis is not configured. */
export const StartGeocodePlaceWorker = async (): Promise<boolean> => {
    if (!DBValidConfig() || !RedisValidConfig()) { return false }
    if (worker) { return true }
    queue()
    worker = new PausableWorker<JobData>(GEOCODE_PLACE_QUEUE_NAME, async (job: Job<JobData>, _token, signal) => {
        try {
            await ProcessGeocodePlaceBuild(job.data, signal ?? new AbortController().signal, p => job.updateProgress(p as unknown as object))
        } finally {
            if (job.data.upload_dir) { await rm(job.data.upload_dir, { recursive: true, force: true }) }
        }
    }, {
        connection: connection!,
        concurrency: 1,
        // Each time the api restarts, a running job counts as stalled and fails once it exceeds the default (1 time), same as the blank basemap.
        // Re-running just refetches from the current state.
        maxStalledCount: 20,
    })
    worker.on("failed", (job, err) => console.error("[GEOCODE_PLACES]", "job failed", job?.id, err))
    return true
}

/** Stops this process's worker from taking new jobs (used when the DB connection target changes; same as PauseIngestWorker). A running one stops by itself (RunInDbGeneration). */
export const PauseGeocodePlaceWorker = async (): Promise<void> => {
    await worker?.pause(true)
}

/** Lets the worker take jobs again. */
export const ResumeGeocodePlaceWorker = (): void => {
    void worker?.resume()
}

export const CloseGeocodePlaceQueue = async (): Promise<void> => {
    await worker?.close()
    await jobQueue?.close()
    await connection?.quit()
    worker = undefined
    jobQueue = undefined
    connection = undefined
}

// ------------------------------------------------------------------ state

const isJobProgress = (v: unknown): v is JobProgress => _.isPlainObject(v) && typeof (v as JobProgress).updated_at === "string"

/** Whether a build is in progress (queued or running), or the latest failure. Null when there is no Redis. */
export const GeocodePlaceBuildState = async (): Promise<GeocodePlaceBuild | null> => {
    // Redis is not touched when there is no buildable source. To avoid hanging when it cannot connect, give up after 3 seconds (so the header job slot does not hang with it)
    if (!RedisValidConfig() || !GeocodePlaceDeclarations().length) { return null }
    return Promise.race([readBuildState(), new Promise<null>(resolve => setTimeout(() => resolve(null), STATE_TIMEOUT_MS).unref())])
}

const STATE_TIMEOUT_MS = 3000

/**
 * The most recently finished build (the newer of success and failure; shown until cleared in the header job slot). Null when one is running.
 * Null when there is no Redis or it cannot be read within 3 seconds.
 */
export const GeocodePlaceLastFinished = async (): Promise<GeocodePlaceFinish | null> => {
    if (!RedisValidConfig() || !GeocodePlaceDeclarations().length) { return null }
    const read = async (): Promise<GeocodePlaceFinish | null> => {
        const q = queue()
        if ((await q.getJobs(["active", "waiting", "delayed"], 0, 0, true)).length) { return null }
        const [[failed], [done]] = await Promise.all([q.getJobs(["failed"], 0, 0, false), q.getJobs(["completed"], 0, 0, false)])
        const last = [failed, done].filter(j => j?.finishedOn).sort((a, b) => b!.finishedOn! - a!.finishedOn!)[0]
        if (!last?.finishedOn) { return null }
        return last === failed
            ? { status: "error", error: failed.failedReason ?? "error", finished_at: new Date(last.finishedOn).toISOString() }
            : { status: "done", error: null, finished_at: new Date(last.finishedOn).toISOString() }
    }
    return Promise.race([read(), new Promise<null>(resolve => setTimeout(() => resolve(null), STATE_TIMEOUT_MS).unref())])
}

const readBuildState = async (): Promise<GeocodePlaceBuild | null> => {
    const q = queue()
    const running = await q.getJobs(["active", "waiting", "delayed"], 0, 20, true)
    const active = running.find(j => j.processedOn) ?? running[0]
    if (active) {
        const p = isJobProgress(active.progress) ? active.progress : null
        return {
            status: active.processedOn ? "building" : "queued",
            progress: p?.progress ?? null,
            error: null,
            started_at: active.processedOn ? new Date(active.processedOn).toISOString() : null,
            updated_at: p?.updated_at ?? null,
        }
    }
    // If the latest failure is newer than the latest success, show that failure (it disappears after a success)
    const [failed] = await q.getJobs(["failed"], 0, 0, false)
    if (!failed?.finishedOn) { return null }
    const [done] = await q.getJobs(["completed"], 0, 0, false)
    if (done?.finishedOn && done.finishedOn > failed.finishedOn) { return null }
    return { status: "error", progress: null, error: failed.failedReason ?? "error", started_at: failed.processedOn ? new Date(failed.processedOn).toISOString() : null, updated_at: null }
}

/** List for the settings screen: state of each declared source, an estimate before pressing, and the build in progress. */
export const GeocodePlaceStates = async (): Promise<{ places: GeocodePlaceState[], build: GeocodePlaceBuild | null }> => {
    const scenarios = GeocodePlaceScenarios()
    if (!scenarios.size) { return { places: [], build: null } }
    const [statuses, estimates] = await Promise.all([GeocodePlaceStatuses(), GeocodePlaceEstimates({ force: true })])
    const places = statuses.map((s): GeocodePlaceState => ({
        scenario: s.scenario,
        geocoder: s.geocoder,
        title: scenarios.get(s.scenario)?.title as Record<string, string> ?? {},
        approx_bytes: scenarios.get(s.scenario)?.acquire.approxBytes ?? 0,
        state: s.state,
        row_count: s.row_count,
        estimate_seconds: estimates.find(e => e.scenario === s.scenario)?.seconds ?? 0,
    }))
    return { places, build: await GeocodePlaceBuildState() }
}

// ------------------------------------------------------------------ start

/**
 * Builds or rebuilds (POST /system/geocode_places/build). 409 while building or queued. force refetches sources that are already built.
 * uploads are files placed with tus for closed networks (scenario -> upload id; the owner is userUid). 404 when nothing is declared.
 */
export const StartGeocodePlaceBuild = async (options: { force?: boolean, uploads?: Record<string, string[]>, userUid?: string | null } = {}): Promise<void> => {
    if (!RedisValidConfig()) { throw new GeocodePlaceError("queue_unavailable", 503) }
    const declared = new Set(GeocodePlaceDeclarations().map(d => d.scenario))
    if (!declared.size) { throw new GeocodePlaceError("not_found", 404) }
    // Placed files are deleted when moved, so return the 409s that can be known beforehand before moving
    if ((await queue().getJobs(["active", "waiting", "delayed"], 0, 0, true)).length) { throw new GeocodePlaceError("building", 409) }
    let claimed: { dir: string, files: Record<string, string[]> } | null = null
    if (options.uploads && !_.isEmpty(options.uploads)) {
        try {
            claimed = await ClaimScenarioUploads(options.uploads, options.userUid ?? null, declared, "geocode_place_uploads")
        } catch (e) {
            if (e instanceof GeneratedBasemapError) { throw new GeocodePlaceError(e.reason, e.statusCode, e.message) }
            throw e
        }
    }
    try {
        await StartGeocodePlaceWorker()
        await queue().add("build", { force: !!options.force, ...claimed ? { files: claimed.files, upload_dir: claimed.dir } : {} }, {
            jobId: `places-${Date.now()}`, attempts: 1,
            // The latest success and failure are shown until cleared in the header job slot, so keep them by count, not by time
            removeOnComplete: { count: 10 }, removeOnFail: { count: 10 },
        })
    } catch (e) {
        if (claimed) { await rm(claimed.dir, { recursive: true, force: true }) }
        throw e
    }
}
