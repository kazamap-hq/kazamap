import type { ExpressionSpecification } from "maplibre-gl"
import type { MapColors } from "kazamap-shared/types/map"
import type { GeomKind } from "../layer/default_layers"
import type { UserLayerSpec } from "../map/utils"

// How the preview map of the data section is drawn. No fill colors are chosen; readability comes from an outline (halo).
// - selected items: lines only (polygons only their outline). The color is the frame color of the basemap palette
// - the item being viewed (active): fill plus a thick outline, on top. The color is the basemap's active color
// For lines and polygon outlines, a halo line 2px wider is laid underneath. For points, circle-stroke is the halo.
// Colors are the basemap's tone and colors (already resolved by GET /system/map). When the basemap changes, MapView applies the layers rebuilt here as a diff.
// Not in the saved style format (kazamap format): they are not saved and are not the user's colors

export type DataLayerRole = "selected" | "active"

const POLYGONS = ["Polygon", "MultiPolygon"]
const LINES = ["LineString", "MultiLineString"]
const POINTS = ["Point", "MultiPoint"]
const isType = (types: string[]): ExpressionSpecification => ["in", ["geometry-type"], ["literal", types]]

/** Width (px). The halo is the line width + HALO_EXTRA */
const WIDTH = { selected: 1.75, active: 3 }
const HALO_EXTRA = 2
const RADIUS = { selected: 4, active: 6 }

/**
 * Layers of one table (MapLibre shape; the caller supplies source). sourceLayer is for vector (geojson has none).
 * color is the line color of selected (active uses colors.active)
 */
export const dataLayerSpecs = (
    kind: GeomKind, role: DataLayerRole, color: string, colors: MapColors, sourceLayer?: string,
): UserLayerSpec[] => {
    const sl = sourceLayer ? { "source-layer": sourceLayer } : {}
    const any = kind === "any"
    const only = (types: string[]) => any ? { filter: isType(types) } : {}
    const stroke = role === "active" ? colors.active : color
    const width = WIDTH[role]
    const halo = (id: string, types: string[]): UserLayerSpec => ({
        id, type: "line", ...sl, ...only(types),
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": colors.halo, "line-width": width + HALO_EXTRA },
    })
    const line = (id: string, types: string[]): UserLayerSpec => ({
        id, type: "line", ...sl, ...only(types),
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": stroke, "line-width": width },
    })
    const layers: UserLayerSpec[] = []
    if (kind === "polygon" || any) {
        if (role === "active") {
            layers.push({ id: "fill", type: "fill", ...sl, ...only(POLYGONS), paint: { "fill-color": colors.active, "fill-opacity": colors.fill_opacity } })
        }
        layers.push(halo("outline_halo", POLYGONS), line("outline", POLYGONS))
    }
    if (kind === "line" || any) {
        layers.push(halo("line_halo", LINES), line("line", LINES))
    }
    if (kind === "point" || any) {
        layers.push({
            id: "circle", type: "circle", ...sl, ...only(POINTS),
            paint: { "circle-color": stroke, "circle-radius": RADIUS[role], "circle-stroke-color": colors.halo, "circle-stroke-width": role === "active" ? 2 : 1.5 },
        })
    }
    return layers
}

/** Frame color of the selected items (palette in order; wraps around if there are more frames than the palette) */
export const slotColor = (colors: MapColors, slot: number) => colors.palette[slot % colors.palette.length] ?? colors.active
