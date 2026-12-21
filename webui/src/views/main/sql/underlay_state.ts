import type { Layer } from "kazamap-shared/types/layers"
import type { TableListItem } from "kazamap-shared/types/tables"
import { useMemo } from "react"
import { useTableLayerStatus } from "../table/layer_status"
import { previewGeomColumn } from "../table/preview"
import { type OpenMapItem, type OpenMapTableItem, docItems, useMapDoc, usePeekExtraLayers } from "../map/open_map"

// State and items of what is shown underneath the right map (SQL section and data section pick it the same way).
// The window is in sql/underlay.tsx (split out for Fast Refresh).

/** The underlay. Keeps the name from when it was picked (shown on the chip even if gone from the list). Nothing is selected by default */
export type SqlUnderlay =
    | { kind: "map", uid: string, name: string }
    | { kind: "layer", uid: string, name: string }
    | { kind: "table", item: Omit<OpenMapTableItem, "kind" | "visible" | "opacity">, name: string }

export interface SqlUnderlayState {
    on: boolean
    /** null when nothing is selected (the chip says "Choose...") */
    choice: SqlUnderlay | null
}

export const SQL_UNDERLAY_DEFAULT: SqlUnderlayState = { on: false, choice: null }

/** Table -> underlay table item (null without a geometry column). The color is the caller's */
export const tableUnderlay = (table: TableListItem, color: string): SqlUnderlay | null => {
    const geom = previewGeomColumn(table)
    const column = table.geom_columns?.find(g => g.name === geom)
    if (!geom || !column) { return null }
    return { kind: "table", item: { uid: table.uid, geom, geomType: column.geom_type, name: table.table_name, color }, name: table.display_name || table.table_name }
}

const NO_ITEMS: OpenMapItem[] = []
const NO_TABLES: { uid: string, geomColumn: string }[] = []

/**
 * Items of the underlay (OpenMapItem) and what is needed to draw them (layers not in the list, on-the-fly layers of tables).
 * A map uses its saved version (GET /maps/:uid, as in the list preview); a layer or table is a single item.
 */
export const useSqlUnderlayItems = (choice: SqlUnderlay | null, layers: Layer[] | undefined) => {
    const doc = useMapDoc(choice?.kind === "map" ? choice.uid : null).data ?? null
    const docExtra = usePeekExtraLayers(choice?.kind === "map" ? doc : null, layers)
    const tableItems = useMemo(
        () => choice?.kind === "table" ? [{ uid: choice.item.uid, geomColumn: choice.item.geom }] : NO_TABLES,
        [choice],
    )
    const tables = useTableLayerStatus(tableItems)
    const items = useMemo<OpenMapItem[]>(() => {
        if (!choice) { return NO_ITEMS }
        switch (choice.kind) {
            case "map": return doc ? docItems(doc) : NO_ITEMS
            case "layer": return [{ kind: "layer", uid: choice.uid, visible: true, opacity: 1 }]
            case "table": return [{ kind: "table", ...choice.item, visible: true, opacity: 1 }]
        }
    }, [choice, doc])
    const extraLayers = choice?.kind === "map" ? docExtra : []
    return { items, extraLayers, tables, doc }
}

