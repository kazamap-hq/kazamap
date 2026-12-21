import type { GeocodePlaceBuild } from "./geocode_place"
import type { GeneratedBasemapProgress } from "./generated_basemap"

// The header's job area. GET /system/jobs (admin). Shows jobs in progress and finished ones (success or failure) until that administrator clears them
// (clear of POST /system/jobs). When job kinds are added, add them separated by kind.

/**
 * Unit of clearing (generated_basemap:<id>, geocode_places). Only jobs that finished after the time that administrator cleared
 * (or the time the user was created, if never) are shown.
 */
export type SystemJobKey = string

/** Finish info (null while in progress) */
export type SystemJobFinish = { finished_at: string | null }

/** The job building town block and lot number data for the search box: in progress (enqueued or building) or finished */
export type GeocodePlaceJob = { kind: "geocode_places", key: SystemJobKey } & Pick<GeocodePlaceBuild, "progress" | "started_at" | "updated_at" | "error">
    & { status: "queued" | "building" | "done" | "error" } & SystemJobFinish

export type SystemJob = ({ kind: "generated_basemap", key: SystemJobKey } & GeneratedBasemapProgress & SystemJobFinish) | GeocodePlaceJob

export interface GetSystemJobsResult {
    jobs: SystemJob[]
}

/** Body of POST /system/jobs: the keys to clear (finished jobs only; jobs in progress are not removed) */
export interface PostSystemJobsBody {
    clear: SystemJobKey[]
}
