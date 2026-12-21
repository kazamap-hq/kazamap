import type { GeneratedBuildProgress } from "./generated_basemap"

// Types of the management endpoints for the town block and lot number data built for the search box.
// GET /system/geocode_places (state per source, build in progress, estimate before pressing the button), GET /system/geocode_places/files (files to supply for closed networks),
// POST /system/geocode_places/build (build or rebuild). All are admin only.

/** Current state of a source (scenario). missing: not built yet. stale: the scenario version changed. current: up to date. */
export type GeocodePlaceStateName = "missing" | "stale" | "current"

export interface GeocodePlaceState {
    /** Id of the scenario to fetch */
    scenario: string
    /** Id of the declared geocoder */
    geocoder: string
    /** Scenario name (locale to text) */
    title: Record<string, string>
    /** Approximate total size (bytes) */
    approx_bytes: number
    state: GeocodePlaceStateName
    /** Number of rows loaded (null if not built yet) */
    row_count: number | null
    /** Estimate in seconds before pressing the button (excluding download time): the previous duration, or a rough estimate from the size if none */
    estimate_seconds: number
}

/** A build in progress or failed (one job builds all sources in turn; null once finished) */
export interface GeocodePlaceBuild {
    /** queued: only enqueued (a previous job is running). building: in progress. error: failed (the latest one). */
    status: "queued" | "building" | "error"
    /** Progress of fetching and loading (same shape as the source boundary fetch: scenario, index, total, step, ratio, chunks) */
    progress: GeneratedBuildProgress | null
    error: string | null
    started_at: string | null
    /** When the job last responded (ISO; when it last wrote a heartbeat or progress; null if not building) */
    updated_at: string | null
}

/** The latest build that finished (shown in the header's job area until cleared) */
export interface GeocodePlaceFinish {
    status: "done" | "error"
    error: string | null
    /** Finish time (ISO) */
    finished_at: string
}

export interface GetGeocodePlacesResult {
    places: GeocodePlaceState[]
    build: GeocodePlaceBuild | null
}

/**
 * Body of POST /system/geocode_places/build. force refetches sources that are already built. uploads are files placed with tus (/imports/uploads) for closed networks
 * (scenario to upload ids; names stay as the distributor named them, same as for blank basemaps).
 */
export interface GeocodePlaceBuildRequest {
    force?: boolean
    uploads?: Record<string, string[]>
}

/**
 * Progress of the town block and lot number data built after the setup is applied (event: geocode_places of the POST /setup SSE).
 * building: enqueued or in progress (build has the progress). done: finished. error: could not start or failed (error has the reason).
 */
export interface SetupGeocodePlaceProgress {
    status: "building" | "done" | "error"
    build: GeocodePlaceBuild | null
    error: string | null
}
