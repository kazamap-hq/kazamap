import UseApiManager from "@_manager/api"
import { useTableLocale } from "@_src/locales/helper"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import type { TableLayer, TableListItem } from "kazamap-shared/types/tables"
import { useCallback, useEffect, useRef, useState } from "react"
import { tableLayerErrorText, tableLayerQuery } from "./layer_query"

// Hover preview of the data list. Receives the hover of a DataPanel row and decides what MapPreview shows.
// It draws the same on-the-fly layer as the table view (the tiles and the low-zoom layer of POST /tables/:uid/layer; a thinned GeoJSON did not appear until
// everything was built, which took 15 seconds for a table of large polygons). It uses the same key as the chosen table and the temporarily overlaid tables, so it is reused.
// - Starts fetching after the pointer stays on a row for HOVER_DELAY_MS (rows passed over are not fetched).
// - What was shown stays until the next row's is shown (no flicker).

const HOVER_DELAY_MS = 300

export type TablePreviewShown =
    | { kind: "layer", table: TableListItem, layer: TableLayer }
    /** No geometry column (nothing is fetched; the map stays empty and the extent does not move) */
    | { kind: "no_geometry", table: TableListItem }
    /** text is a message of table.map.errors */
    | { kind: "error", table: TableListItem, text: string }

export interface TablePreviewState {
    /** What is shown (null if nothing). seq increases on every hover (so the extent is fitted again when the same row is hovered again) */
    shown: (TablePreviewShown & { seq: number }) | null
    /** The hovered row is loading */
    loading: TableListItem | null
}

/** Geometry column used for the preview (the first; the others only get a count in the note) */
export const previewGeomColumn = (table: TableListItem) => _.first(table.geom_columns ?? [])?.name

/** The hovered row */
type Target = { table: TableListItem, seq: number }

export const useTablePreview = () => {
    const { PostFirst } = UseApiManager()
    const { map: LT } = useTableLocale()
    const [target, setTarget] = useState<Target | null>(null)
    const [shown, setShown] = useState<TablePreviewState["shown"]>(null)
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
    const seq = useRef(0)
    // Refetch count while a low-zoom layer is being built (layer_query.ts)
    const [pollFrom] = useState(() => new Map<string, number>())
    useEffect(() => () => clearTimeout(timer.current), [])

    const table = target?.table
    const geom = table ? previewGeomColumn(table) : undefined
    const query = useQuery({
        ...tableLayerQuery(PostFirst, table?.uid ?? "", geom ?? null, null, pollFrom),
        enabled: !!geom,
    })

    // Result for the hovered row (null if not yet). What was shown moves to shown and stays after leaving until the next one is shown
    // (state is updated during render by comparing with the previous render's value; setState in an effect would delay rendering by one step).
    // When a low-zoom layer finishes building and is refetched, layer changes, so it is shown again (seq stays the same: the extent is not fitted again)
    const current: TablePreviewShown | null = !table ? null
        : !geom ? { kind: "no_geometry", table }
            : query.data ? { kind: "layer", table, layer: query.data }
                : query.isError ? { kind: "error", table, text: tableLayerErrorText(LT.errors, query.error) }
                    : null
    if (current && target && (shown?.seq !== target.seq || shown.kind !== current.kind || (current.kind === "layer" && shown.kind === "layer" && shown.layer !== current.layer))) {
        setShown({ ...current, seq: target.seq })
    }

    const enter = useCallback((t: TableListItem) => {
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setTarget({ table: t, seq: ++seq.current }), HOVER_DELAY_MS)
    }, [setTarget])

    const leave = useCallback(() => {
        clearTimeout(timer.current)
        setTarget(null)
    }, [setTarget])

    /** Also clears what is shown (when leaving the data list; unlike leave, the last one is not kept) */
    const clear = useCallback(() => {
        clearTimeout(timer.current)
        setTarget(null)
        setShown(null)
    }, [setTarget, setShown])

    const state: TablePreviewState = { shown, loading: table && geom && query.isPending ? table : null }
    return { state, enter, leave, clear }
}
