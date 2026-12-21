import { alpha, useTheme } from "@mui/material"
import { type LegendSymbol, LegendSymbolOf } from "kazamap-shared/style"
import type { Layer, LayerStyle } from "kazamap-shared/types/layers"
import { geomKind } from "../layer/default_layers"
import { type OpenMapItem, isDrawable, tableItemStyle, withMapStyle } from "./open_map"

// Legend symbols built from saved layer styles and from the items of the open map (they are drawn by legend_symbol.tsx).

/** Number of symbols overlaid on a row of the map list (same as LIST_SYMBOLS in the api) */
const MAP_SYMBOLS = 3

/** Saved layer style to symbol (null when there is no style or none can be made) */
export const layerSymbolOf = (style: LayerStyle | null | undefined, geomType: string | null | undefined): LegendSymbol | null =>
    Array.isArray(style?.style?.layers) ? LegendSymbolOf(style.style.layers, geomType ? geomKind(geomType) : "any") : null

/**
 * Symbols for the open map's item list: up to MAP_SYMBOLS visible items from the front (same selection as symbols in GET /maps).
 * A table row uses the simple color it is drawn with; a layer uses this map's style if it has one. geomTypeOf gives the geom_type of a table row.
 */
export const openMapSymbolsOf = (
    items: readonly OpenMapItem[], layers: ReadonlyMap<string, Layer>, fonts: readonly string[] | undefined, geomTypeOf: (uid: string) => string | null | undefined,
): LegendSymbol[] => {
    const out: LegendSymbol[] = []
    for (const item of items) {
        if (!item.visible) { continue }
        const layer = item.kind === "layer" ? layers.get(item.uid) : undefined
        const geomType = item.kind === "table" ? geomTypeOf(item.uid) ?? item.geomType : null
        const symbol = item.kind === "table" ? LegendSymbolOf(tableItemStyle(item, geomType ?? ""), geomKind(geomType ?? ""))
            : layer && isDrawable(layer) ? layerSymbolOf(withMapStyle(layer, item, fonts).style, layer.geom_type) : null
        if (symbol) { out.push({ ...symbol, opacity: symbol.opacity * item.opacity }) }
        if (out.length >= MAP_SYMBOLS) { break }
    }
    return out
}

/** Color of the faint outer edge of swatches (the same in symbols, legend boxes and ramp swatches): the text color on the paper, lightened */
export const useSwatchEdge = () => alpha(useTheme().palette.text.primary, 0.22)
