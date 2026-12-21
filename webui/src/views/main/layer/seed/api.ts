import UseApiManager, { API_BASE_URL } from "@_manager/api"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import type { LayerDestination, LayerSeedJob, LayerSeedRequest } from "kazamap-shared/types/layers"
import { useCallback } from "react"
import { API_KEY_ENV } from "../../api_keys/api"

// Calls for seed (the api's POST /layers/:uid/seed and GET /layers/:uid/seeds). The screen is ./index.tsx.
// Seeding map images (POST /maps/:uid/seed, GET /maps/:uid/seeds) has the same shape, and kind chooses the endpoint

/** Kind of target of seed and export (the head of the api endpoint) */
export type SeedTargetKind = "layers" | "maps"

/** api endpoint (`layers/<uid>/seed` etc.) */
export const SeedApiPath = (kind: SeedTargetKind, uid: string, sub: string) => `${kind}/${encodeURIComponent(uid)}/${sub}`

/** [west, south, east, north] (EPSG:4326) */
export type SeedBbox = [number, number, number, number]

/** Maximum zoom tile-server accepts (the max_zoom check in seed.ts) */
export const SEED_MAX_ZOOM = 24

/** Coordinate digits (about 10 cm) */
const roundCoord = (v: number) => Number(v.toFixed(6))

/**
 * Turns the map extent (longitude exceeds +-180 when the world wraps) into a seed bbox. More than one full turn means the whole world.
 * If it crosses the antimeridian, it is one box with west inside +-180 and east over 180 (tile-server splits it into two)
 */
export const NormalizeSeedBbox = ([west, south, east, north]: SeedBbox): SeedBbox => {
    const s = roundCoord(Math.max(-90, Math.min(south, north)))
    const n = roundCoord(Math.min(90, Math.max(south, north)))
    if (east - west >= 360) { return [-180, s, 180, n] }
    const shift = Math.floor((west + 180) / 360) * 360
    return [roundCoord(west - shift), s, roundCoord(east - shift), n]
}

/** Interval for rechecking the list (only while a seed is running) */
const POLL_MS = 2000

/** Seeds of this layer (records plus tile-server job rows, newest first). Keeps refetching while any is running (the state exists only in tile-server) */
export const useLayerSeeds = (layerUid: string | null, kind: SeedTargetKind = "layers") => {
    const { GetRows } = UseApiManager()
    return useQuery({
        queryKey: [kind, layerUid, "seeds"],
        queryFn: () => GetRows<LayerSeedJob>(SeedApiPath(kind, layerUid!, "seeds")).then(r => r ?? []),
        enabled: !!layerUid,
        refetchInterval: q => q.state.data?.some(s => SeedJobStatus(s) === "building") ? POLL_MS : false,
    })
}

/**
 * Destinations this user can use for seeding this layer (GET /layers/:uid/destinations: those the administrator registered in tile-server's destinations.yaml
 * that match each destination's access). Only name and kind; no bucket or path is sent
 */
export const useLayerDestinations = (layerUid: string | null, kind: SeedTargetKind = "layers") => {
    const { GetRows } = UseApiManager()
    return useQuery({
        queryKey: [kind, layerUid, "destinations"],
        queryFn: () => GetRows<LayerDestination>(SeedApiPath(kind, layerUid!, "destinations")).then(r => r ?? []),
        enabled: !!layerUid,
        staleTime: 5 * 60 * 1000,
    })
}

export type SeedJobStatusKind = "building" | "active" | "error" | "unknown"
/** Job state (shared by the seed and PMTiles export records; job is a row of tile-server's jobs) */
export const SeedJobStatus = (s: { job: Record<string, unknown> | null }): SeedJobStatusKind => {
    const status = s.job?.status
    return ["building", "active", "error"].includes(String(status)) ? status as SeedJobStatusKind : "unknown"
}

/** Counts in a job row (columns of tile_seeds; total_estimate is a bigint, so it may arrive as a string) */
export const SeedJobCounts = (s: { job: Record<string, unknown> | null }) => {
    const n = (key: string): number | null => {
        const v = s.job?.[key]
        return _.isNil(v) ? null : Number(v)
    }
    const rendered = n("tile_count") ?? 0
    const cached = n("cached_count") ?? 0
    const skipped = n("skipped_count") ?? 0
    return { total: n("total_estimate"), rendered, cached, skipped, done: rendered + cached + skipped }
}

export type SeedStartResult =
    | { ok: true, jobUid: string }
    | { ok: false, reason: string, message?: string, detail?: Record<string, unknown> }

/** Start asynchronously (the web UI does not wait for the end; not sync because nginx's /api/ cuts at 60 seconds) */
export const useStartSeed = () => {
    const { Post } = UseApiManager()
    return useCallback(async (layerUid: string, body: LayerSeedRequest, kind: SeedTargetKind = "layers"): Promise<SeedStartResult> => {
        try {
            const res = await Post<{ result?: boolean, rows?: { job_uid?: string }[], reason?: string, message?: string, detail?: Record<string, unknown> }, true>(
                SeedApiPath(kind, layerUid, "seed"), { ...body, mode: "async" } satisfies LayerSeedRequest,
                { responseRaw: true, validateStatus: () => true },
            )
            const jobUid = res.data?.rows?.[0]?.job_uid
            if (res.status === 200 && jobUid) { return { ok: true, jobUid } }
            return {
                ok: false,
                reason: res.data?.reason ?? (res.status === 404 ? "not_found" : "failed"),
                message: res.data?.message,
                detail: res.data?.detail,
            }
        } catch (e) {
            console.error("[LayerSeed]", "start", e)
            return { ok: false, reason: "failed" }
        }
    }, [Post])
}

/** Put inside shell single quotes (the PMTiles cURL uses it too) */
export const ShellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * cURL with the same body (sync; Accept: text/plain streams progress by lines; `curl -N` so it is not buffered).
 * The key is a reference to an environment variable, so no secret is embedded
 */
export const SeedCurl = (layerUid: string, body: LayerSeedRequest, kind: SeedTargetKind = "layers"): string => [
    "curl -N -X POST",
    `  -H "Authorization: Bearer $${API_KEY_ENV}"`,
    "  -H 'Content-Type: application/json'",
    "  -H 'Accept: text/plain'",
    `  -d ${ShellQuote(JSON.stringify(_.omit(body, ["mode"])))}`,
    `  ${window.location.origin}${API_BASE_URL}/${SeedApiPath(kind, layerUid, "seed")}`,
].join(" \\\n")
