import type { LayoutStorage } from "react-resizable-panels"

// Storage shared by the resizable split screens (react-resizable-panels; the separator is components/pane_separator.tsx):
// the table view, the left/right panes of the main screen (main/index.tsx) and the top/bottom of the map and the open map list (map_preview.tsx).

/** Reads localStorage. localStorage can throw (private window, etc.), so every read and write is wrapped in try/catch. */
export const readStorage = (key: string): string | null => {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}
/** Writes localStorage; failures are only logged. */

export const writeStorage = (key: string, value: string) => {
    try {
        localStorage.setItem(key, value)
    } catch (e) {
        console.warn("PANE_LAYOUT_STORAGE", e)
    }
}

/** The storage passed to useDefaultLayout. Broken JSON would make useDefaultLayout throw in JSON.parse while rendering, so it is rejected on the read side. */
export const layoutStorage: LayoutStorage = {
    getItem: key => {
        const v = readStorage(key)
        try {
            if (v !== null) JSON.parse(v)
            return v
        } catch {
            return null
        }
    },
    setItem: writeStorage,
}
