import UseApiManager, { API_BASE_URL } from "@_manager/api"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { SplitBBox, type LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import {
    DATA_EXPORT_FINISHED_STATUSES, type DataExportAccepted, type DataExportError, type DataExportErrorReason, type DataExportRecord, type DataExportRegionCountPhase,
    type DataExportRegionCountRequest, type DataExportRegionCountResult, type DataExportRegionMaster, type DataExportRegionValue, type DataExportRequest,
} from "kazamap-shared/types/data_export"
import { createContext, useCallback } from "react"

// Calls for data export: the api's POST /exports, GET /exports, DELETE /exports/:uid, GET /exports/:uid/file and
// GET /exports/regions (region choice). The screens are ./index.tsx (dialog) and ./my_exports.tsx (list, header icon, notices)

/** Refetch interval for the list (only while an export is waiting or running) */
const POLL_MS = 2000

/** Query key of the list (refetch after starting or canceling an export) */
export const EXPORTS_QUERY_KEY = ["exports"] as const

/** Not finished (waiting or running) */
export const IsExportActive = (r: DataExportRecord) => !DATA_EXPORT_FINISHED_STATUSES.includes(r.status)

/** The finished file can be downloaded (completed and before expiry) */
export const IsExportDownloadable = (r: DataExportRecord, now = Date.now()) =>
    r.status === "succeeded" && !!r.expires_at && new Date(r.expires_at).getTime() > now

/** The user's own exports (newest first, up to 50). Keeps refetching while any is waiting or running. enabled is the export permission (canDataExport from /auth/me) */
export const useMyExports = (enabled: boolean) => {
    const { GetRows } = UseApiManager()
    return useQuery({
        queryKey: EXPORTS_QUERY_KEY,
        queryFn: () => GetRows<DataExportRecord>("exports").then(r => r ?? []),
        enabled,
        refetchInterval: q => q.state.data?.some(IsExportActive) ? POLL_MS : false,
    })
}

export type StartExportResult = { ok: true, exportId: string } | { ok: false, reason: DataExportErrorReason | "failed", message?: string }

/** Starts an export (202 { export_id }). Reloads the list after starting */
export const useStartExport = () => {
    const { Post } = UseApiManager()
    const queryClient = useQueryClient()
    return useCallback(async (body: DataExportRequest): Promise<StartExportResult> => {
        try {
            const res = await Post<{ rows?: DataExportAccepted[], reason?: DataExportErrorReason, message?: string }, true>(
                "exports", body, { responseRaw: true, validateStatus: () => true },
            )
            const exportId = res.data?.rows?.[0]?.export_id
            if (res.status === 202 && exportId) {
                void queryClient.invalidateQueries({ queryKey: EXPORTS_QUERY_KEY })
                return { ok: true, exportId }
            }
            return { ok: false, reason: res.data?.reason ?? "failed", message: res.data?.message }
        } catch (e) {
            console.error("[DataExport]", "start", e)
            return { ok: false, reason: "failed" }
        }
    }, [Post, queryClient])
}

/** Cancel (waiting ones become canceled; running ones are told to the worker. The result is seen in the list) */
export const useCancelExport = () => {
    const { Delete } = UseApiManager()
    const queryClient = useQueryClient()
    return useCallback(async (uid: string) => {
        try {
            await Delete(`exports/${encodeURIComponent(uid)}`, undefined, { validateStatus: () => true })
        } catch (e) {
            console.error("[DataExport]", "cancel", e)
        }
        void queryClient.invalidateQueries({ queryKey: EXPORTS_QUERY_KEY })
    }, [Delete, queryClient])
}

/** URL to download the finished file (downloaded with the browser session; the file name is in Content-Disposition) */
export const ExportDownloadUrl = (uid: string): string => `${API_BASE_URL}/exports/${encodeURIComponent(uid)}/file`

/** Region masters usable for filtering by range (those of enabled packs) */
export const useRegionMasters = (enabled: boolean) => {
    const { GetRows } = UseApiManager()
    return useQuery({
        queryKey: ["exports", "regions"],
        queryFn: () => GetRows<DataExportRegionMaster>("exports/regions").then(r => r ?? []),
        enabled,
        staleTime: Infinity,
    })
}

/** Regions of a master level (valid today). They do not change until a version upgrade, so they are not refetched */
export const useRegionValues = (master: string | null, level: string | null) => {
    const { GetRows } = UseApiManager()
    return useQuery({
        queryKey: ["exports", "regions", master, level],
        queryFn: () => GetRows<DataExportRegionValue>(`exports/regions/${encodeURIComponent(master!)}/${encodeURIComponent(level!)}`).then(r => r ?? []),
        enabled: !!master && !!level,
        staleTime: Infinity,
        retry: false,
    })
}

/** Condition for counting per region (export source, geometry column, master level) */
export interface RegionCountKey {
    master: string
    level: string
    source: DataExportRegionCountRequest["source"]
    geometryColumn?: string
}

/** Counting failure (the api's reason) */
export class RegionCountError extends Error {
    readonly error: DataExportError
    constructor(error: DataExportError) {
        super(error.reason)
        this.error = error
    }
}

/** Last line of the response (application/x-ndjson; empty lines while waiting, the result on the last line) */
const lastJsonLine = (text: unknown): unknown => {
    const lines = typeof text === "string" ? text.split("\n").filter(l => l.trim()) : []
    try {
        return lines.length ? JSON.parse(lines[lines.length - 1]) : null
    } catch {
        return null
    }
}

/**
 * Regions that have data (exists) and their counts (count; only after exists is done). Cancel closes the request and the api stops counting.
 * The caller disables enabled for a stopped step (a query with no data is treated as stale, so without that it would recount on focus)
 */
export const useRegionCounts = (key: RegionCountKey | null, countEnabled: boolean) => {
    const { Post } = UseApiManager()
    const queryClient = useQueryClient()
    const fetchCounts = useCallback(async (k: RegionCountKey, phase: DataExportRegionCountPhase, signal: AbortSignal) => {
        const body: DataExportRegionCountRequest = { source: k.source, ...(k.geometryColumn ? { geometry_column: k.geometryColumn } : {}), phase }
        const res = await Post<string, true>(`exports/regions/${encodeURIComponent(k.master)}/${encodeURIComponent(k.level)}`, body, {
            responseRaw: true, responseType: "text", validateStatus: () => true, signal,
        })
        const result = lastJsonLine(res.data) as DataExportRegionCountResult | { reason?: DataExportErrorReason, message?: string } | null
        if (res.status === 200 && result && "counts" in result) { return result.counts }
        throw new RegionCountError({ reason: result && "reason" in result && result.reason ? result.reason : "internal_error", message: result && "message" in result ? result.message : undefined })
    }, [Post])
    const queryKey = (phase: DataExportRegionCountPhase) => ["exports", "region-counts", key, phase] as const
    const exists = useQuery({
        queryKey: queryKey("exists"),
        queryFn: ({ signal }) => fetchCounts(key!, "exists", signal),
        enabled: !!key,
        staleTime: Infinity,
        retry: false,
    })
    const count = useQuery({
        queryKey: queryKey("count"),
        queryFn: ({ signal }) => fetchCounts(key!, "count", signal),
        enabled: !!key && countEnabled && exists.isSuccess,
        staleTime: Infinity,
        retry: false,
    })
    const cancel = useCallback(() => queryClient.cancelQueries({ queryKey: ["exports", "region-counts", key] }), [queryClient, key])
    return { exists, count, cancel }
}

/** Locale name (else another region of the same language, else the first) */
export const LocalizedName = (names: Record<string, string>, localeKey: string): string =>
    names[localeKey] ?? Object.entries(names).find(([k]) => k.split("_")[0] === localeKey.split("_")[0])?.[1] ?? Object.values(names)[0] ?? ""

/**
 * Map view bounds (getBounds [west, south, east, north]; when wrapped, west < -180 and east > 180) -> one or two boxes.
 * A longitude span of 360 or more means the whole world. Latitude is clamped to +-90
 */
export const MapBoundsToBoxes = (bounds: readonly [number, number, number, number]): LonLatBoxes | null => {
    const [w, s, e, n] = bounds
    const south = Math.max(-90, s)
    const north = Math.min(90, n)
    if (e - w >= 360) { return [[-180, south, 180, north]] }
    // Bring the west edge into +-180 and shift the east by the same amount (if east > 180, SplitBBox splits it into two)
    const shift = Math.floor((w + 180) / 360) * 360
    return SplitBBox([w - shift, south, e - shift, north])
}

/**
 * Endpoint for "the map's current extent" (the main screen passes it from the right map; null when there is no map). Read by the export dialogs of the table, query tab and layer sections
 */
export const DataExportMapContext = createContext<(() => LonLatBoxes | null) | null>(null)
