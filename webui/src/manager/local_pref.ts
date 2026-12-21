// Reads and writes personal settings kept in this device's localStorage. Where localStorage is unavailable (private mode and so on), memory makes them apply for now.
// hints.ts, start_view.ts, main_region.ts and map_click.ts each write the same pattern themselves (unifying them is a separate task).

const memory = new Map<string, string>()

/** Reads a setting (from memory if localStorage is unavailable). */
export const ReadPref = (key: string): string | null => {
    try { return localStorage.getItem(key) } catch { return memory.get(key) ?? null }
}

/** Writes a setting. null removes it. */
export const WritePref = (key: string, value: string | null) => {
    try {
        if (value === null) { localStorage.removeItem(key) } else { localStorage.setItem(key, value) }
    } catch { /* Even if saving fails, the memory below makes it apply */ }
    if (value === null) { memory.delete(key) } else { memory.set(key, value) }
}
