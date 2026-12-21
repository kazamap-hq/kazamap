// The basemap part of a style (basemap in app.yaml's map). Shared by the screen's map (web UI MapView) and the export (maplibre.ts)

import type { LayerSpecification, StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import type { BasemapDefinition } from "../../types/map"
import { SafeAttribution } from "../../helpers/attribution"

/** Id of the raster basemap's source and layer */
export const BASEMAP_SOURCE = "kazamap:basemap"
/** Id of the background layer */
export const BASEMAP_BACKGROUND = "kazamap:background"

/**
 * The basemap part of a style (a raster is one source plus one layer; a style basemap is the JSON at its URL).
 * Only the background if the style JSON is not loaded yet or unreadable, or if there is no basemap
 */
export const BasemapStyleOf = (basemap: BasemapDefinition | undefined, external: StyleSpecification | null | undefined, background: string): Pick<StyleSpecification, "sources" | "layers" | "glyphs" | "sprite"> => {
    const bg: LayerSpecification = { id: BASEMAP_BACKGROUND, type: "background", paint: { "background-color": background } }
    if (basemap?.type === "style") {
        return external
            ? { sources: external.sources, layers: external.layers, glyphs: external.glyphs, sprite: external.sprite }
            : { sources: {}, layers: [bg] }
    }
    if (basemap?.type !== "raster" || !basemap.tiles?.length) {
        return { sources: {}, layers: [bg] }
    }
    return {
        sources: {
            [BASEMAP_SOURCE]: {
                type: "raster",
                tiles: basemap.tiles,
                tileSize: basemap.tileSize ?? 256,
                scheme: basemap.scheme ?? "xyz",
                ...(basemap.minzoom !== undefined ? { minzoom: basemap.minzoom } : {}),
                ...(basemap.maxzoom !== undefined ? { maxzoom: basemap.maxzoom } : {}),
                // Keep only text and links so that scripts cannot run when read from other sites
                ...(basemap.attribution ? { attribution: SafeAttribution(basemap.attribution) } : {}),
            },
        },
        layers: [
            bg,
            {
                id: BASEMAP_SOURCE,
                type: "raster",
                source: BASEMAP_SOURCE,
                // Invert: swap the brightness minimum and maximum to invert colors, and desaturate to make a dark gray map
                paint: basemap.invert ? { "raster-brightness-min": 1, "raster-brightness-max": 0, "raster-saturation": -1, "raster-contrast": -0.2 } : {},
            },
        ],
    }
}
