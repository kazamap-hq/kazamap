// The layers of an exported style document -> sublayers for the style editor (the document pasted into the JSON tab).
// Only kazamap's own layers are picked: the basemap and the overview levels are not part of a layer's style.
// The minzoom raised for the overview levels goes back to the saved one: a saved style that starts there would show nothing when zoomed out
// (the levels follow the style's minzoom). What else the export changed inside a layer (replaced fonts, map opacity) stays as written

import _ from "ansuko"
import { LABEL_LAYER_SUFFIX } from "../labels"
import { LAYER_META_KEY } from "./maplibre"

export interface PickedLayer {
    /** Position in the document's layers */
    index: number
    layer: Record<string, unknown>
}

/** Set by the export, meaningless in a saved style (a sublayer always draws its own layer's tiles) */
const EXPORT_ONLY_KEYS = ["source", "sourceLayer", "source-layer"]

const metaOf = (layer: unknown): Record<string, unknown> | undefined => {
    const metadata = _.isPlainObject(layer) ? (layer as { metadata?: unknown }).metadata : undefined
    const meta = _.isPlainObject(metadata) ? (metadata as Record<string, unknown>)[LAYER_META_KEY] : undefined
    return _.isPlainObject(meta) ? meta as Record<string, unknown> : undefined
}

/** Undoes the raised minzoom (raised_minzoom of the export). A minzoom edited after the export is kept */
const restoreMinzoom = (layer: Record<string, unknown>, raised: unknown): Record<string, unknown> => {
    if (!_.isPlainObject(raised)) { return layer }
    const { from, to } = raised as { from?: unknown, to?: unknown }
    // MapLibre format, kazamap format
    const key = ["minzoom", "minZoom"].find(k => layer[k] !== undefined)
    if (!key || layer[key] !== to) { return layer }
    return typeof from === "number" ? { ...layer, [key]: from } : _.omit(layer, [key])
}

/**
 * Picks the sublayers out of the layers of an exported document (either MapLibre or kazamap format). null if none of them was written by kazamap's export.
 * Polygon labels were split in two (SplitPolygonLabels); the `<id>:label` half has the original filter, so that one is taken.
 * Sublayer ids go back to the saved ones unless that would make two the same (layers of several kazamap layers in a map)
 */
export const PickExportedLayers = (layers: readonly unknown[]): PickedLayer[] | null => {
    const marked = layers.flatMap((layer, index) => {
        const meta = metaOf(layer)
        return meta ? [{ index, meta, layer: layer as Record<string, unknown> }] : []
    })
    if (marked.length === 0) { return null }
    const ids = new Set(marked.map(m => m.layer.id))
    const own = marked.filter(m => m.meta.overview === undefined && !ids.has(`${String(m.layer.id)}${LABEL_LAYER_SUFFIX}`))
    const saved = own.map(m => m.meta.sublayer_id)
    const unique = saved.every(id => typeof id === "string") && new Set(saved).size === saved.length
    return own.map(({ index, meta, layer }) => {
        const metadata = _.omit(layer.metadata as Record<string, unknown>, [LAYER_META_KEY])
        return {
            index,
            layer: {
                ..._.omit(restoreMinzoom(layer, meta.raised_minzoom), [...EXPORT_ONLY_KEYS, "metadata"]),
                ...(unique ? { id: meta.sublayer_id } : {}),
                ...(_.isEmpty(metadata) ? {} : { metadata }),
            },
        }
    })
}
