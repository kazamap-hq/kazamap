// How the layers of a map are ordered. Shared by the screen's open map (web UI useOpenMapUserLayers) and the export (maplibre.ts),
// so that an exported style looks the same as the screen (not kept in two places).
// The screen's list also holds rows of tables that are not layers, so how to look up a layer (layerOf) is decided per item by the caller
// (a saved map holds no table rows, so the export has layers only). layerOf is also where a map-specific style is applied

import type { Layer, LayerTableStatus } from "../../types/layers"
import type { ArrangeItem } from "./types"

/** Source table states that cannot be drawn on a map (the layer is kept, but it cannot be shown on the map) */
export const UNDRAWABLE_TABLE_STATUSES: LayerTableStatus[] = ["deleted", "untracked", "not_visible"]

/** Whether it can be drawn (a table layer whose source table is deleted, untracked or not visible is not drawn) */
export const IsLayerDrawable = (layer: Pick<Layer, "source" | "table">) =>
    layer.source.kind !== "table" || !UNDRAWABLE_TABLE_STATUSES.includes(layer.table?.status ?? "ok")

export interface ArrangedLayers<L> {
    /** What to draw (bottom first = the reverse of the list order) with the opacity to apply */
    placed: { layer: L, opacity: number }[]
    /** In the list but not drawn: invisible ones (not in the layer list) and ones that cannot be drawn (in list order; items switched off are not included) */
    skipped: { uid: string, reason: "missing" | "undrawable" }[]
}

/**
 * List order (top is front) -> drawing order (bottom first). Items switched off, invisible ones and ones that cannot be drawn are left out.
 * Opacity is multiplied into the sublayers' `*-opacity` (ApplyOpacity, by the caller)
 */
export const ArrangeMapLayers = <L, I extends ArrangeItem = ArrangeItem>(items: readonly I[], layerOf: (item: I) => L | undefined, drawable: (layer: L) => boolean): ArrangedLayers<L> => {
    const placed: ArrangedLayers<L>["placed"] = []
    const skipped: ArrangedLayers<L>["skipped"] = []
    for (const item of items.toReversed()) {
        if (!item.visible) { continue }
        const layer = layerOf(item)
        if (!layer) {
            skipped.unshift({ uid: item.uid, reason: "missing" })
        } else if (!drawable(layer)) {
            skipped.unshift({ uid: item.uid, reason: "undrawable" })
        } else {
            placed.push({ layer, opacity: item.opacity })
        }
    }
    return { placed, skipped }
}
