import UseApiManager from "@_manager/api"
import { FormatText, type useRasterLocale } from "@_src/locales/helper"
import { useQuery } from "@tanstack/react-query"
import type { Layer, LayerRasterFormat, LayerRasterShape } from "kazamap-shared/types/layers"
import { absoluteTileUrl } from "../map/utils"

// Types, constants and URL building for the shape of image (raster) tiles, and whether tile-server can render images.
// The screen component is raster_tiles.tsx

/** Tile format (pbf is vector) */
export type TileFormat = "pbf" | LayerRasterFormat

/** Chosen shape (for pbf, ratio and colors are not used) */
export interface TileShape {
    format: TileFormat
    ratio: number
    colors: number | null
}

export const VECTOR_SHAPE: TileShape = { format: "pbf", ratio: 1, colors: null }
export const DEFAULT_RASTER_SHAPE: TileShape = { format: "png", ratio: 1, colors: null }

/** Choices for reducing colors (PNG only. tile-server accepts 2 to 256, but the screen offers only rough steps) */
export const COLOR_STEPS = [256, 128, 64, 32, 16] as const

/** Image shape (null for vector) */
export const RasterShapeOf = (shape: TileShape): LayerRasterShape | null =>
    shape.format === "pbf" ? null : { format: shape.format, ratio: shape.ratio, colors: shape.format === "png" ? shape.colors : null }

/** Saved image shape to the selection shape (null is vector) */
export const TileShapeOf = (raster: LayerRasterShape | null | undefined): TileShape =>
    raster ? { format: raster.format, ratio: raster.ratio, colors: raster.colors } : VECTOR_SHAPE

/** Shape added to the body of seed and export (nothing is added for vector = the body stays as before; the default resolution and full color are not sent either) */
export const ShapeBody = (shape: TileShape): { format?: LayerRasterFormat, ratio?: number, colors?: number } => {
    const raster = RasterShapeOf(shape)
    if (!raster) { return {} }
    return { format: raster.format, ...(raster.ratio > 1 ? { ratio: raster.ratio } : {}), ...(raster.colors ? { colors: raster.colors } : {}) }
}

/** Format column of the list (from format, ratio and colors of the body; omitted means vector) */
export const ShapeLabel = (request: { format?: string, ratio?: number, colors?: number }, L: ReturnType<typeof useRasterLocale>): string => {
    const format = request.format && request.format !== "pbf" ? request.format : "pbf"
    if (format === "pbf") { return L.formats.pbf }
    return [
        format in L.formats ? L.formats[format as TileFormat] : format,
        (request.ratio ?? 1) > 1 ? FormatText(L.ratio_n, { n: String(request.ratio) }) : null,
        request.colors ? FormatText(L.colors_n, { n: String(request.colors) }) : null,
    ].filter(Boolean).join(" ")
}

/** Adds the shape to the head of an XYZ URL (`.../{z}/{x}/{y}`) (`@2x.png?colors=64`) */
export const RasterUrlOf = (base: string, shape: TileShape): string => {
    const raster = RasterShapeOf(shape) ?? { format: "png", ratio: 1, colors: null }
    return `${base}${raster.ratio > 1 ? `@${raster.ratio}x` : ""}.${raster.format}${raster.colors ? `?colors=${raster.colors}` : ""}`
}

/**
 * Builds the head of an image URL from the layer's tile_url (`/tiles/<id>/{z}/{x}/{y}.pbf?v=...`). `?v=` is not added: changing the look does not raise cache_buster for images,
 * so if they were held immutable with `?v=`, old images would remain
 */
export const LayerRasterBase = (layer: Pick<Layer, "tile_url">): string => absoluteTileUrl(layer.tile_url.replace(/\?.*$/, "").replace(/\.pbf$/, ""))

/** Whether tile-server can render images. false until known (the image choices are not shown) */
export const useRasterEnabled = (): boolean => {
    const { GetFirst } = UseApiManager()
    const q = useQuery({
        queryKey: ["system", "raster"],
        queryFn: () => GetFirst<{ enabled: boolean }>("system/raster").then(r => r?.enabled === true),
        staleTime: 5 * 60 * 1000,
    })
    return q.data === true
}
