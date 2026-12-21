import { useTheme } from "@mui/material"
import type { LayerColumn } from "kazamap-shared/types/layers"
import { TABLE_LAYER_RESERVED_COLUMNS } from "kazamap-shared/types/tables"
import type { ExpressionSpecification } from "maplibre-gl"
import { useMemo } from "react"
import type { UserLayerSpec } from "./utils"

// Reference labels of the map: the selected columns and the symbol layer for the map text (the button and panel are in label_control.tsx).
// A reference label is a text shown on features for orientation only; it is not saved with the map.

/** Selected columns for reference labels */
export interface RefLabel {
    /** Columns for the text in the list (in the order selected) */
    list: string[]
    /** Column for the text on the map (null for none) */
    map: string | null
}

export const NO_REF_LABEL: RefLabel = { list: [], map: null }
export const hasRefLabel = (l: RefLabel) => l.list.length > 0 || l.map !== null

/** Keeps only columns that can still be chosen (when what is shown changes and a column disappears it is dropped; nothing is shown while the column list is loading) */
export const usableRefLabel = (l: RefLabel, columns: readonly string[] | undefined): RefLabel => {
    if (!columns) { return NO_REF_LABEL }
    const list = l.list.filter(c => columns.includes(c))
    const map = l.map !== null && columns.includes(l.map) ? l.map : null
    return list.length === l.list.length && map === l.map ? l : { list, map }
}

/**
 * Columns of a saved layer that can be chosen: those in the layer's tiles (GET /layers/:uid/columns narrowed by the layer's tile_columns).
 * A jsonb column (other) is expanded per key in MVT and does not become a property named after the column. TABLE_LAYER_RESERVED_COLUMNS are excluded too.
 */
export const layerLabelColumns = (columns: readonly LayerColumn[] | undefined, tileColumns: readonly string[] | null): string[] | undefined =>
    columns?.filter(c => c.kind !== "other" && !TABLE_LAYER_RESERVED_COLUMNS.includes(c.name) && (!tileColumns || tileColumns.includes(c.name))).map(c => c.name)

/** One value for the list text or the map text (null for NULL and empty; objects such as json become JSON text) */
export const refLabelText = (value: unknown): string | null =>
    value === null || value === undefined || value === "" ? null
        : typeof value === "object" ? JSON.stringify(value)
            : String(value)

/** Text for the list: skips NULL columns and joins the rest with " / " in the order selected. Null when all are NULL or no column is selected (the key is shown instead) */
export const refListText = (get: (column: string) => unknown, columns: readonly string[]): string | null => {
    const parts = columns.map(c => refLabelText(get(c))).filter(v => v !== null)
    return parts.length ? parts.join(" / ") : null
}

/** Colors of the map text: fixed neutral colors (inverted in dark mode) */
export const useRefLabelColors = () => {
    const { palette } = useTheme()
    return useMemo(() => palette.mode === "dark" ? { text: "#eeeeee", halo: "#1e1e1e" } : { text: "#333333", halo: "#ffffff" }, [palette.mode])
}
export type RefLabelColors = ReturnType<typeof useRefLabelColors>

/** Id prefix of the reference label layers (to tell them from style layers and highlight layers) */
export const REF_LABEL_LAYER_PREFIX = "kazamap-ref-label:"

/**
 * Symbol layer for the map text (to be added to the source of the target layer). Points, lines and polygons are all placed horizontally
 * (MapLibre picks an inner point for polygons). Placing text along lines (line, line-center) was tried, but on winding lines such as coastlines
 * the text cannot bend enough and almost nothing was placed.
 * Overlaps are left to MapLibre collision handling (crowded areas are thinned out). No font is set (the default font is applied by ResolveTextFont in index.tsx).
 * minzoom is the zoom where the zoom-simplified display stops (no text while simplified).
 */
export const refLabelSpecs = (textField: ExpressionSpecification, colors: RefLabelColors, sourceLayer?: string, minzoom = 0): UserLayerSpec[] => {
    const common = {
        type: "symbol" as const,
        ...(sourceLayer ? { "source-layer": sourceLayer } : {}),
        ...(minzoom > 0 ? { minzoom } : {}),
        paint: { "text-color": colors.text, "text-halo-color": colors.halo, "text-halo-width": 1.5 },
    }
    const layout = { "text-field": textField, "text-size": 12, "text-allow-overlap": false }
    return [{ ...common, id: `${REF_LABEL_LAYER_PREFIX}text`, layout: { ...layout, "text-max-width": 10 } }]
}
