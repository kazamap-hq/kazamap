import type { Layer, LayerTableStatus } from "kazamap-shared/types/layers"
import { createContext } from "react"

// Moves to where the layer's data is fixed (the Data tab of style editing, and the more menu of a row in the map section). Passed by MainView.
// - openTable: opens the table view
// - editSql: opens the dialog to fix the layer's SQL (layer_sql_dialog.tsx; absent when SQL is not available)
// When absent (outside MainView), the buttons that go there are not shown
export const LayerDataActionsContext = createContext<{ openTable: (uid: string) => void, editSql?: (layer: Layer) => void } | null>(null)

/** State of the source table, which decides whether it can be opened (cannot open when it is gone, untraceable or not visible) */
export const OPENABLE_TABLE_STATUSES: LayerTableStatus[] = ["ok", "changed"]

/** The layer's data can be read (owner and admin only) */
export const CanReadLayerData = (layer: Layer) => layer.access === "owner"

/** uid of the source table of a table layer that can be opened (null if it cannot be) */
export const OpenableTableUid = (layer: Layer): string | null => layer.source.kind === "table"
    && !!layer.table?.status && OPENABLE_TABLE_STATUSES.includes(layer.table.status) ? layer.table.uid : null
