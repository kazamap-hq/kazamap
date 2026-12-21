import type * as maplibregl from "maplibre-gl"
import { useSyncExternalStore } from "react"

// Hit area when clicking a feature on the map (the display section of My account). Kept only in this device's localStorage.
//   kazamap:map_click_area  "around" (also includes 4px around the clicked point). When absent, only what is drawn at the clicked point (default).
//   When features overlap, everything drawn at the point is offered in a list to choose from (separate from the hit area width).

const KEY = "kazamap:map_click_area"
export const MAP_CLICK_AREAS = ["point", "around"] as const
export type MapClickArea = typeof MAP_CLICK_AREAS[number]
/** Width around the point for "around" (px) */
const AROUND_PX = 4

const listeners = new Set<() => void>()
// Even where localStorage is unavailable (private mode and so on), the setting still applies for now
let memory: MapClickArea = "point"
const emit = () => listeners.forEach(l => l())
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** Reads the hit area setting. */
export const ReadMapClickArea = (): MapClickArea => {
    try {
        return localStorage.getItem(KEY) === "around" ? "around" : "point"
    } catch {
        return memory
    }
}

/** Saves the hit area setting and notifies subscribers. */
export const SetMapClickArea = (value: MapClickArea) => {
    try {
        if (value === "point") { localStorage.removeItem(KEY) } else { localStorage.setItem(KEY, value) }
    } catch { /* Even if saving fails, the memory below makes it apply */ }
    memory = value
    emit()
}

/** Subscribes to the hit area setting. */
export const useMapClickArea = () => useSyncExternalStore(subscribe, ReadMapClickArea)

/** The clicked location to pass to queryRenderedFeatures (a point by default; a surrounding box for "around"). */
export const MapClickGeometry = (point: maplibregl.Point): maplibregl.PointLike | [maplibregl.PointLike, maplibregl.PointLike] => {
    if (ReadMapClickArea() === "point") { return point }
    const { x, y } = point
    return [[x - AROUND_PX, y - AROUND_PX], [x + AROUND_PX, y + AROUND_PX]]
}
