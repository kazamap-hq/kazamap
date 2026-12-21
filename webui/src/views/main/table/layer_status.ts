import UseApiManager from "@_manager/api"
import { useTableLocale } from "@_src/locales/helper"
import { useQueries } from "@tanstack/react-query"
import type { TableLayer } from "kazamap-shared/types/tables"
import { useMemo, useState } from "react"
import { tableLayerErrorText, tableLayerQuery } from "./layer_query"

// Fetch status of a table's on-the-fly layer (POST /tables/:uid/layer, `kazamap:auto`). Used by table rows in the open map's item list that are not layers yet,
// and by the table chosen in the data section.

/** Fetch status of the on-the-fly layer (data is the response of POST /tables/:uid/layer; error is the message) */
export interface TableLayerStatus {
    data: TableLayer | undefined
    error: string | null
    loading: boolean
}

/**
 * Fetch status of tables' on-the-fly layers (same key as the table view, no filter) per uid. Used by the table rows of the item list (the map preview and
 * the map section's item list both use it, so main/index.tsx holds one and passes it down) and by the table chosen in the data section
 */
export const useTableLayerStatus = (items: readonly { uid: string, geomColumn: string }[]): Map<string, TableLayerStatus> => {
    const { PostFirst } = UseApiManager()
    const { map: LT } = useTableLocale()
    // Map that counts refetches (kept across renders)
    const [pollFrom] = useState(() => new Map<string, number>())
    const results = useQueries({
        queries: items.map(t => tableLayerQuery(PostFirst, t.uid, t.geomColumn, null, pollFrom)),
        combine: rs => rs.map(r => ({ data: r.data, error: r.isError ? tableLayerErrorText(LT.errors, r.error) : null, loading: r.isPending })),
    })
    return useMemo(
        () => new Map<string, TableLayerStatus>(items.map((t, k) => [t.uid, results[k] ?? { data: undefined, error: null, loading: true }])),
        [items, results],
    )
}

