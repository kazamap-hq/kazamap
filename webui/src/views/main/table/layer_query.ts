import type { AxiosError } from "axios"
import type { RowsFilter, TableLayer, TableLayerErrorReason } from "kazamap-shared/types/tables"
import type { Query } from "@tanstack/react-query"

// Fetching a table's on-the-fly layer (POST /tables/:uid/layer, `kazamap:auto`). The map of the table view (table/map.tsx) and the tables
// temporarily overlaid on the open map use the same key (the same table reuses the layer already made)

/** Refetch interval while a low-zoom layer is being built, and the number of tries before giving up when it stays stuck */
const OVERVIEW_POLL_MS = 3000
const OVERVIEW_POLL_LIMIT = 200

const errorStatus = (e: unknown) => (e as AxiosError)?.response?.status

/** Do not refetch on 4xx (no privilege, unknown SRID, and so on; sending again gives the same result) */
export const shouldRetry = (count: number, e: unknown) => {
    const status = errorStatus(e)
    return count < 1 && !(status && status >= 400 && status < 500)
}

type PostFirst = <T>(path: string, body: unknown) => Promise<T | undefined | null>

/**
 * Normalizes the reference label columns for the key and the body (duplicates removed and sorted; null if none).
 * The api also removes duplicates and puts columns in order, but the screen does it too so the react-query key does not split by the order sent
 */
export const tableLayerColumns = (columns: readonly string[] | null | undefined): string[] | null =>
    columns?.length ? [...new Set(columns)].sort() : null

/**
 * react-query options of POST /tables/:uid/layer. While a low-zoom layer is being built, it keeps refetching (it is shown once built; after a rebuild the ?v= changes).
 * pollFrom is the fetch count when the build started (per key, counted again at each rebuild: dataUpdateCount is cumulative for the same key,
 * so comparing it to the limit directly would not refetch on a rebuild after the first build used it up). The caller keeps it in a useRef
 */
export const tableLayerQuery = (
    post: PostFirst, uid: string, geom: string | null, filter: RowsFilter[] | null, pollFrom: Map<string, number>,
    columns: string[] | null = null,
) => ({
    // columns are normalized by tableLayerColumns (a different layer for each combination of columns)
    queryKey: ["table_layer", uid, geom, filter, columns] as const,
    queryFn: () => post<TableLayer>(`tables/${encodeURIComponent(uid)}/layer`, {
        geom_column: geom,
        ...(filter ? { filter } : {}),
        ...(columns ? { columns } : {}),
    }).then(r => {
        if (!r) { throw new Error("empty layer response") }
        return r
    }),
    staleTime: Infinity,
    retry: shouldRetry,
    refetchInterval: (q: Query<TableLayer, Error, TableLayer, readonly unknown[]>) => {
        if (!q.state.data?.overview?.some(l => l.building)) {
            pollFrom.delete(q.queryHash)
            return false as const
        }
        if (!pollFrom.has(q.queryHash)) { pollFrom.set(q.queryHash, q.state.dataUpdateCount) }
        return q.state.dataUpdateCount - pollFrom.get(q.queryHash)! < OVERVIEW_POLL_LIMIT ? OVERVIEW_POLL_MS : false as const
    },
})

/** Message when it could not be fetched (table.map.errors in the locale; load_failed if there is no message for the reason) */
export const tableLayerErrorText = <E extends { untraceable: string, load_failed: string }>(errors: E, e: unknown): string => {
    const reason = (e as AxiosError<{ reason?: TableLayerErrorReason }>)?.response?.data?.reason
    return reason === "rescan_required" ? errors.untraceable
        : reason && reason in errors ? errors[reason as keyof E] as string
            : errors.load_failed
}
