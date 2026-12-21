import UseApiManager, { API_BASE_URL } from "@_manager/api"
import { useQuery } from "@tanstack/react-query"
import type { Layer, LayerDestination, LayerPmtilesJob, LayerPmtilesRequest } from "kazamap-shared/types/layers"
import { useCallback } from "react"
import { API_KEY_ENV } from "../../api_keys/api"
import { SeedApiPath, SeedJobStatus, ShellQuote, type SeedStartResult, type SeedTargetKind } from "../seed/api"

// Calls for PMTiles export (the api's POST /layers/:uid/export/pmtiles, GET /layers/:uid/exports,
// GET /layers/:uid/destinations?usage=pmtiles and GET /layers/:uid/jobs/:job_uid/file). The screen is ./index.tsx.
// Exporting a map image (/maps/:uid/...) has the same shape, and kind chooses the endpoint

/** Source layers for which vector (MVT) PMTiles can be exported (those that can be cache; tile-server returns 409 for direct). The menu in layer_panel uses the same check */
export const PMTILES_VECTOR_SOURCE_KINDS: Layer["source"]["kind"][] = ["query"]

/** Interval for rechecking the list (only while an export is running) */
const POLL_MS = 2000

/** PMTiles exports of this layer (records plus tile-server job rows, newest first). Keeps refetching while any is running */
export const useLayerPmtilesExports = (layerUid: string | null, kind: SeedTargetKind = "layers") => {
    const { GetRows } = UseApiManager()
    return useQuery({
        queryKey: [kind, layerUid, "exports"],
        queryFn: () => GetRows<LayerPmtilesJob>(SeedApiPath(kind, layerUid!, "exports")).then(r => r ?? []),
        enabled: !!layerUid,
        refetchInterval: q => q.state.data?.some(s => SeedJobStatus(s) === "building") ? POLL_MS : false,
    })
}

/** Destinations usable for PMTiles export (including download; only name and kind) */
export const usePmtilesDestinations = (layerUid: string | null, kind: SeedTargetKind = "layers") => {
    const { GetRows } = UseApiManager()
    return useQuery({
        queryKey: [kind, layerUid, "destinations", "pmtiles"],
        queryFn: () => GetRows<LayerDestination>(SeedApiPath(kind, layerUid!, "destinations?usage=pmtiles")).then(r => r ?? []),
        enabled: !!layerUid,
        staleTime: 5 * 60 * 1000,
    })
}

/** Starts an export (the api always goes to tile-server asynchronously; the end is seen in the list) */
export const useStartPmtilesExport = () => {
    const { Post } = UseApiManager()
    return useCallback(async (layerUid: string, body: LayerPmtilesRequest, kind: SeedTargetKind = "layers"): Promise<SeedStartResult> => {
        try {
            const res = await Post<{ result?: boolean, rows?: { job_uid?: string }[], reason?: string, message?: string, detail?: Record<string, unknown> }, true>(
                SeedApiPath(kind, layerUid, "export/pmtiles"), body, { responseRaw: true, validateStatus: () => true },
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
            console.error("[LayerPmtiles]", "start", e)
            return { ok: false, reason: "failed" }
        }
    }, [Post])
}

/** URL to download the PMTiles of a download destination (api; downloaded with the browser session or an API key). absolute adds this screen's origin */
export const PmtilesDownloadUrl = (layerUid: string, jobUid: string, absolute = false, kind: SeedTargetKind = "layers"): string =>
    `${absolute ? window.location.origin : ""}${API_BASE_URL}/${SeedApiPath(kind, layerUid, `jobs/${encodeURIComponent(jobUid)}/file`)}`

/**
 * cURL that starts an export with the same body (the api is always async, so look at GET /layers/:uid/jobs/:job_uid with job_uid from the response).
 * The key is a reference to an environment variable, so no secret is embedded
 */
export const PmtilesCurl = (layerUid: string, body: LayerPmtilesRequest, kind: SeedTargetKind = "layers"): string => [
    "curl -X POST",
    `  -H "Authorization: Bearer $${API_KEY_ENV}"`,
    "  -H 'Content-Type: application/json'",
    `  -d ${ShellQuote(JSON.stringify(body))}`,
    `  ${window.location.origin}${API_BASE_URL}/${SeedApiPath(kind, layerUid, "export/pmtiles")}`,
].join(" \\\n")

/** cURL that downloads a PMTiles file (-f makes a failure exit non-zero; -C - resumes a partial download) */
export const PmtilesDownloadCurl = (layerUid: string, jobUid: string, fileName: string, kind: SeedTargetKind = "layers"): string => [
    "curl -fL -C -",
    `  -H "Authorization: Bearer $${API_KEY_ENV}"`,
    `  -o ${ShellQuote(fileName)}`,
    `  ${ShellQuote(PmtilesDownloadUrl(layerUid, jobUid, true, kind))}`,
].join(" \\\n")
