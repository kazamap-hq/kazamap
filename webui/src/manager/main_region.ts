import { ActiveRegionPacks } from "kazamap-shared/plugin/registry"
import type { LoadedPack } from "kazamap-shared/plugin/types"
import { BBoxView, type MapView } from "kazamap-shared/types/map"
import { useSyncExternalStore } from "react"

// The user's main region (the display section of My account). Decides the initial view when a map is opened. Kept only in this device's localStorage.
//   kazamap:main_region  a pack id (that pack's extent) or "global" (the whole world). When absent, the default applies (default_view of GET /system/map:
//                        map.default_view in app.yaml -> the extent of the only active region -> the whole world)
//   Choices are the packs of active regions (regions in app.yaml) that have an extent. With only one region there is nothing to choose (it is the default).

const KEY = "kazamap:main_region"
/** Value for choosing the whole world (never equal to a pack id) */
export const GLOBAL_REGION = "global"

const listeners = new Set<() => void>()
// Even where localStorage is unavailable (private mode and so on), the setting still applies for now
let memory: string | null = null
const emit = () => listeners.forEach(l => l())
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** The chosen main region (a pack id or GLOBAL_REGION). null if none (use the default). */
export const ReadMainRegion = (): string | null => {
    try { return localStorage.getItem(KEY) } catch { return memory }
}

/** Saves the main region (null returns to the default) and notifies subscribers. */
export const SetMainRegion = (value: string | null) => {
    try {
        if (value === null) { localStorage.removeItem(KEY) } else { localStorage.setItem(KEY, value) }
    } catch { /* Even if saving fails, the memory below makes it apply */ }
    memory = value
    emit()
}

/** Subscribes to the main region. */
export const useMainRegion = () => useSyncExternalStore(subscribe, ReadMainRegion)

/** The pack's initial view (the recommended view, or its extent). null if it has none. */
export const PackView = (p: LoadedPack): MapView | null => {
    const bbox = p.manifest.recommended?.view ?? p.manifest.bbox
    return bbox ? BBoxView(bbox) : null
}

/** Packs that can be chosen as the main region (active regions with an extent) */
export const MainRegionChoices = (): LoadedPack[] => ActiveRegionPacks().filter(p => PackView(p) !== null)

/**
 * Initial map view: the user's main region (null for the whole world), otherwise default_view of GET /system/map.
 * If the chosen pack is no longer active (region turned off, or another server), it falls back to the default.
 */
export const InitialMapView = (main: string | null, defaultView: MapView | null): MapView | null => {
    if (main === GLOBAL_REGION) { return null }
    const pack = main ? MainRegionChoices().find(p => p.manifest.id === main) : undefined
    return pack ? PackView(pack) : defaultView
}
