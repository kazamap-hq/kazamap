import { useSyncExternalStore } from "react"

// The user's start screen (the display section of My account): the section opened right after sign-in, from the logo, and at `/`. Kept only in this device's localStorage.
//   kazamap:start_view  "map" (the map section). When absent, data (/tables; the default).

const KEY = "kazamap:start_view"
export const START_VIEWS = ["data", "map"] as const
export type StartView = typeof START_VIEWS[number]

const listeners = new Set<() => void>()
// Even where localStorage is unavailable (private mode and so on), the setting still applies for now
let memory: StartView = "data"
const emit = () => listeners.forEach(l => l())
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** Reads the start screen setting. */
export const ReadStartView = (): StartView => {
    try {
        return localStorage.getItem(KEY) === "map" ? "map" : "data"
    } catch {
        return memory
    }
}

/** Saves the start screen setting and notifies subscribers. */
export const SetStartView = (value: StartView) => {
    try {
        if (value === "data") { localStorage.removeItem(KEY) } else { localStorage.setItem(KEY, value) }
    } catch { /* Even if saving fails, the memory below makes it apply */ }
    memory = value
    emit()
}

/** Subscribes to the start screen setting. */
export const useStartView = () => useSyncExternalStore(subscribe, ReadStartView)

/** Path of the start screen */
export const StartPath = (): "/tables" | "/map" => ReadStartView() === "map" ? "/map" : "/tables"
