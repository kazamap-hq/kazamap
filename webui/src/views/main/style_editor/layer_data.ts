import UseApiManager from "@_manager/api"
import { useQuery } from "@tanstack/react-query"
import type { Layer, LayerColumn, LayerErrorReason, LayerStatsRequest, LayerStatsResult } from "kazamap-shared/types/layers"
import { createContext, useCallback, useContext } from "react"

// Layer data used by the style editor (the StyleEditor inputs "column list and a function to get statistics") and the current zoom of the map.
// Property rows (data and zoom modes) and the starting flow read them through context.

export class LayerStatsError extends Error {
    reason: LayerErrorReason | "load_failed"
    constructor(reason: LayerErrorReason | "load_failed") {
        super(reason)
        this.reason = reason
    }
}

/**
 * Columns of the data (GET /layers/:uid/columns; all columns, before tile columns are narrowed). Re-read when the data (SQL) version changes. Not fetched while null.
 * Places that use tile values (style, reference labels of the map) narrow them with TileLayerColumns.
 */
export const useLayerColumns = (layer: Layer | null) => {
    const { GetRows } = UseApiManager()
    return useQuery({
        queryKey: ["layer_columns", layer?.uid, layer?.source],
        queryFn: () => GetRows<LayerColumn>(`layers/${encodeURIComponent(layer!.uid)}/columns`),
        enabled: !!layer,
        staleTime: 5 * 60_000,
        retry: false,
    })
}

/** Columns of the data that go into tiles (Layer.tile_columns; null means all columns). */
export const TileLayerColumns = (columns: LayerColumn[] | undefined, tileColumns: readonly string[] | null): LayerColumn[] | undefined =>
    columns && tileColumns ? columns.filter(c => tileColumns.includes(c.name)) : columns

type StatsResponse = { rows?: LayerStatsResult[], reason?: LayerErrorReason }

/** Function that gets statistics (POST /layers/:uid/stats). A failure is LayerStatsError (reason is used for the error text). */
export const useLayerStats = (uid: string) => {
    const { Post } = UseApiManager()
    return useCallback(async (req: LayerStatsRequest): Promise<LayerStatsResult> => {
        const res = await Post<StatsResponse, true>(`layers/${encodeURIComponent(uid)}/stats`, req, { responseRaw: true, validateStatus: () => true })
        const row = res.status === 200 ? res.data?.rows?.[0] : undefined
        if (row) { return row }
        throw new LayerStatsError(res.data?.reason ?? (res.status === 404 ? "not_found" as LayerErrorReason : "load_failed"))
    }, [Post, uid])
}

export interface StyleEditorData {
    columns: LayerColumn[] | undefined
    columnsLoading: boolean
    columnsFailed: boolean
    stats: (req: LayerStatsRequest) => Promise<LayerStatsResult>
    /** Current zoom of the map (the scale of the zoom mode; null if there is no map). */
    zoom: number | null
}

export const StyleEditorDataContext = createContext<StyleEditorData | null>(null)

export const useStyleEditorData = () => useContext(StyleEditorDataContext)
