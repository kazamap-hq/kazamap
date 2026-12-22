// A layer (a row of GET /layers, or the PublicLayer of a public link) -> the layer to export. Shared by the web UI's export dialog and the API's style.json,
// so that both export the same thing. Data sources (for CartoCSS) are added by the web UI

import type { Layer } from "../../types/layers"
import { GeomKindOf, InitialStyle } from "@kazamap/style"
import { CanUseLabelPoints, LabelSourceLayerOf } from "../labels"
import { ToMaplibreLayers } from "@kazamap/style"
import type { ExportLayer } from "./types"

/** The fields of a layer an export needs (PublicLayer has all of them) */
export type ExportableLayer = Pick<Layer, "uid" | "name" | "style" | "color" | "tile_url" | "source_layer" | "label_columns" | "geom_type" | "overview">

export interface ExportLayerOptions {
    /** Color of the initial style and of the overview heatmap for a layer that has no color */
    fallbackColor: string
    /** Whether it can be drawn on a map (IsLayerDrawable) */
    drawable: boolean
    attribution?: string
    /** Replaces the tile source (a PMTiles export) */
    tileUrl?: string
}

/** Whether a point layer can place polygon labels (the tile server's label_columns has every column the labels use; not used for a style that cannot be converted) */
const canUseLabelPoints = (layer: ExportableLayer, style: readonly unknown[]): boolean => {
    try {
        return CanUseLabelPoints(ToMaplibreLayers(style, { sourceId: "", sourceLayer: layer.source_layer }), layer.label_columns)
    } catch {
        return false
    }
}

/** The saved style (the same initial style as on screen if there is none), with polygon label points and finished overview levels as on screen */
export const ToExportLayer = (layer: ExportableLayer, { fallbackColor, drawable, attribution, tileUrl }: ExportLayerOptions): ExportLayer => {
    const color = layer.color ?? fallbackColor
    const style = layer.style?.style.layers ?? InitialStyle(GeomKindOf(layer.geom_type ?? "Geometry"), color)
    const levels = layer.overview?.levels
    return {
        uid: layer.uid,
        name: layer.name,
        tile_url: tileUrl ?? layer.tile_url,
        source_layer: layer.source_layer,
        style,
        // Not used with PMTiles (the file may have been exported before the point layer was added)
        ...(!tileUrl && canUseLabelPoints(layer, style) ? { label_source_layer: LabelSourceLayerOf(layer.source_layer) } : {}),
        drawable,
        ...(attribution ? { attribution } : {}),
        ...(levels?.length && levels.every(l => l.ready) ? { overview: { levels, color } } : {}),
    }
}
