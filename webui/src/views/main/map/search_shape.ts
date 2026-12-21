import * as maplibregl from "maplibre-gl"
import { type GeoJSONSource } from "maplibre-gl"

// Shapes left on the map by the search box (search.tsx) and its tree dialog (search_tree.tsx): outline and marker, plus the zoom table for fitting results.

export const SOURCE_ID = "kazamap:search"
const FILL_ID = `${SOURCE_ID}:fill`
const LINE_ID = `${SOURCE_ID}:line`
export const OUTLINE_COLOR = "#e8590c"

/** Zoom for results that are only a point, by precision rank (GEOCODE_RANKS). 14 when unknown */
export const RANK_ZOOM: Record<string, number> = { admin1: 7, admin2: 11, locality: 14, sublocality: 15, street: 16, block: 17, address: 18 }
export const DEFAULT_ZOOM = 14
export const COORDINATE_ZOOM = 15

/** Shape left on the map: a point marker and an outline. With neither, nothing is shown */
export interface Shape {
    point: [number, number] | null
    outline: GeoJSON.Geometry | null
}

/** Shows or removes the shape: the outline source and layers are created when missing, and there is only one marker */
export const applyShape = (map: maplibregl.Map, shape: Shape | null, marker: { current: maplibregl.Marker | null }) => {
    try {
        const data: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: shape?.outline ? [{ type: "Feature", properties: {}, geometry: shape.outline }] : [] }
        const source = map.getSource(SOURCE_ID) as GeoJSONSource | undefined
        if (source) {
            source.setData(data)
        } else if (shape?.outline) {
            map.addSource(SOURCE_ID, { type: "geojson", data })
            map.addLayer({ id: FILL_ID, type: "fill", source: SOURCE_ID, filter: ["==", "$type", "Polygon"], paint: { "fill-color": OUTLINE_COLOR, "fill-opacity": 0.12 } })
            map.addLayer({ id: LINE_ID, type: "line", source: SOURCE_ID, filter: ["==", "$type", "Polygon"], paint: { "line-color": OUTLINE_COLOR, "line-width": 2, "line-opacity": 0.9 } })
        }
    } catch (e) {
        // The style may not exist yet, or the basemap is being switched. Try again at the next styledata / idle (tiles loaded)
        console.warn("MAP_SEARCH_OUTLINE", e)
    }
    if (shape?.point) {
        marker.current ??= new maplibregl.Marker({ color: OUTLINE_COLOR })
        marker.current.setLngLat(shape.point).addTo(map)
    } else {
        marker.current?.remove()
        marker.current = null
    }
}

