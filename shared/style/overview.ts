// How to draw the zoom-simplification overview level: per-grid-cell counts drawn as points with a heatmap,
// and the real data (table or saved layer) is overlaid starting one zoom below the maxzoom of the upper level and swaps in. The web UI map (overviewUserLayers of map_utils.ts) and
// style export (export/maplibre.ts) use the same code.
//
// - The weight is the logarithm of the count (`__kazamap_count`) so that cells with one item are visible too, instead of only dense places being filled in.
// - The radius is 1.5 times the grid width of that level (4px at cellZoom) and doubles with zoom (so at any zoom adjacent cells join and look like a surface).
//   At the level switch (z7) the grid gets finer, so the radius gets smaller, and the counts get smaller too, so it looks a little lighter.
// - The real data is overlaid from one zoom below the maxzoom of the top level (z9), and the heatmap fades out over z9 to z10 (overlap and swap).
//   Real tiles are fetched from z9, so there are more tiles in that band.
// - It follows the minzoom of the real style: if the smallest minzoom among the style's sublayers is at or above the maxzoom of the upper level,
//   no level is drawn (the real data is not shown until that zoom either, so showing nothing when zoomed out is the owner's intent). If it is in between, the heatmap starts at that minzoom.
//   The style's filter is not looked at (counts are of all rows; mapping the filter into the level SQL would rebuild levels every time the style changes).

import type { HeatmapLayerSpecification } from "@maplibre/maplibre-gl-style-spec"
import { TABLE_OVERVIEW_COUNT_PROPERTY } from "../types/tables"

/** One level (what TableOverviewLevel needs for drawing; pass only finished ones) */
export interface OverviewLevelSource {
    tile_url: string
    source_layer: string
    minzoom: number
    maxzoom: number
}

/** How to draw one level. source is the tile source (callers adjust tile URLs); layer is the heatmap layer (callers add id and source). */
export interface OverviewHeatmapLevel {
    level: OverviewLevelSource
    source: { minzoom: number, maxzoom: number }
    layer: Omit<HeatmapLayerSpecification, "id" | "source">
}

export interface OverviewHeatmap {
    levels: OverviewHeatmapLevel[]
    /** Zoom where the real data starts to show (the minzoom of the real sublayers must not go below this) */
    realFrom: number
}

/**
 * Heatmap intensity (the color is darkest at density 1). The radius follows the grid width, so it looks about the same at any zoom.
 * 0.15 was chosen on the dev screen: buildings (hundreds per grid cell) are visible at z7 to z9. Counts are not normalized (it would look uniform).
 * It was raised to 0.3 because it was too faint (the color stops are darker too; OVERVIEW_HEAT_STOPS).
 */
const OVERVIEW_HEAT_INTENSITY = 0.3
/**
 * Heatmap color stops (density, opacity, darkening ratio). With fill colors as they are (mostly light; #b3c5ff for tables), raising opacity still melts into a light basemap,
 * so denser places get darker in the same hue (a middle setting chosen on the dev screen: up to 30% darker, opacity 0.45 to 0.85).
 */
const OVERVIEW_HEAT_STOPS: readonly [density: number, alpha: number, darken: number][] = [[0, 0, 0], [0.05, 0.45, 0], [0.4, 0.7, 0.15], [1, 0.85, 0.3]]
/** Width of zooms where the real data overlaps and swaps in (from one zoom below the maxzoom of the top level) */
const OVERVIEW_CROSSFADE_ZOOMS = 1

/** Adds opacity to a color (#rgb, #rrggbb, rgb()) and returns an rgba() darkened by the darken ratio. Unreadable colors are returned as is (builds the heatmap color stops). */
const withAlpha = (color: string, alpha: number, darken = 0): string => {
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())
    const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(color.trim())
    const h = hex ? (hex[1].length === 3 ? hex[1].split("").map(c => c + c).join("") : hex[1]) : null
    const channels = h ? [h.slice(0, 2), h.slice(2, 4), h.slice(4, 6)].map(v => parseInt(v, 16)) : rgb ? [rgb[1], rgb[2], rgb[3]].map(Number) : null
    if (!channels) { return color }
    const [r, g, b] = channels.map(v => Math.round(v * (1 - darken)))
    return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/** Smallest minzoom among the real style's sublayers (0 if none is written) */
export const StyleMinzoom = (layers: readonly { minzoom?: number }[]): number =>
    layers.length ? Math.min(...layers.map(l => l.minzoom ?? 0)) : 0

/**
 * Levels (finished ones) -> how to draw the heatmap. Null if there are no levels, or the style's minzoom is at or above the maxzoom of the top level (draw only the real data).
 * color is the layer's color (shades of the heatmap), and opacity is the opacity when overlaid (open map, overlaid items, map export).
 */
export const OverviewHeatmapOf = (
    levels: readonly OverviewLevelSource[], color: string, { opacity = 1, styleMinzoom = 0 }: { opacity?: number, styleMinzoom?: number } = {},
): OverviewHeatmap | null => {
    if (!levels.length) { return null }
    const top = Math.max(...levels.map(l => l.maxzoom))
    if (styleMinzoom >= top) { return null }
    const shownFrom = top - OVERVIEW_CROSSFADE_ZOOMS
    return {
        levels: levels.filter(l => l.maxzoom > styleMinzoom).map(l => {
            // The grid width is "4px on a 512px tile at maxzoom - 1 (cellZoom)". The radius is 1.5 times that and doubles per zoom
            const cellZoom = l.maxzoom - 1
            const radiusAt = (z: number) => Math.max(1.5, 6 * 2 ** (z - cellZoom))
            const fades = l.maxzoom === top
            return {
                level: l,
                // The grid is made for zoom maxzoom - 1. Above it (fractional zooms) it is scaled up
                source: { minzoom: l.minzoom, maxzoom: cellZoom },
                layer: {
                    type: "heatmap",
                    "source-layer": l.source_layer,
                    minzoom: Math.max(l.minzoom, styleMinzoom),
                    maxzoom: l.maxzoom,
                    paint: {
                        "heatmap-weight": ["ln", ["+", 1, ["to-number", ["get", TABLE_OVERVIEW_COUNT_PROPERTY], 1]]],
                        "heatmap-intensity": OVERVIEW_HEAT_INTENSITY,
                        "heatmap-radius": ["interpolate", ["exponential", 2], ["zoom"], l.minzoom, radiusAt(l.minzoom), l.maxzoom, radiusAt(l.maxzoom)],
                        "heatmap-color": [
                            "interpolate", ["linear"], ["heatmap-density"],
                            ...OVERVIEW_HEAT_STOPS.flatMap(([density, alpha, darken]) => [density, withAlpha(color, alpha, darken)]),
                        ],
                        "heatmap-opacity": fades
                            ? ["interpolate", ["linear"], ["zoom"], shownFrom, opacity, top, 0]
                            : opacity,
                    },
                },
            }
        }),
        realFrom: shownFrom,
    }
}
