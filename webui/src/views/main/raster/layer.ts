import type { RasterRecord } from "kazamap-shared/types/raster"
import { LayerAttribution, type UserLayer, absoluteTileUrl } from "../map/utils"

// Makes an imported raster a map layer. Reads the EPSG:3857 COG served by tile-server directly
// with maplibre-cog-protocol (cog:// is registered in map_view.tsx).

/** Color ramp applied to a single band (DEM, classes; the name in maplibre-cog-protocol) */
const SINGLE_BAND_SCHEME = "CartoEarth"

/**
 * cog:// URL. RGB and palette are drawn as they are. A single band gets a color ramp over the value range (rough min / max recorded at import):
 * continuous values (converted with bilinear etc.) use a continuous ramp (c), classes (nearest / mode) use step colors
 */
export const CogSourceUrl = (r: RasterRecord): string => {
    const url = `cog://${absoluteTileUrl(r.cog_url)}`
    const band = r.bands.length === 1 ? r.bands[0] : null
    if (!band || band.color_interp === "Palette" || band.min === null || band.max === null || !(band.min < band.max)) { return url }
    const continuous = !["nearest", "mode"].includes(r.resampling)
    return `${url}#color:${SINGLE_BAND_SCHEME},${band.min},${band.max}${continuous ? ",c" : ""}`
}

export const RasterUserLayer = (id: string, r: RasterRecord, opacity: number): UserLayer => ({
    id,
    source: { type: "raster", url: CogSourceUrl(r), tileSize: 256 },
    layers: [{ id: "raster", type: "raster", paint: { "raster-opacity": opacity } }],
    // Attribution of an open-data scenario (e.g. WorldPop), shown in "Data attribution" at the map corner like tables
    ...LayerAttribution(r.properties),
})
