import type { TableListItem } from "kazamap-shared/types/tables"
import { useCallback, useMemo, useState } from "react"
import { previewGeomColumn } from "../table/preview"

// Tables selected in the data section. Pressing a row once selects it, pressing again deselects. Selected tables are drawn on the preview map with full tiles
// as lines only, in the same color as the legend and the list chips (A, B, ...).
// - Held only in MainView's memory (not in the URL or storage. It stays across sections and when a table is opened and closed, and is cleared by reload)
// - The limit is the smaller of SELECTION_LIMIT and the number of basemap palette colors. Selection beyond it is refused
// - Tables without a geometry column are not selectable (nothing to compare on the map, so they do not use a frame)
// - Chip and color are decided by the "frame" (0 to 5). The smallest free frame is used in selection order, and deselecting does not change the chips and colors of the rest (colors do not swap mid-comparison)

export const SELECTION_LIMIT = 6
const SLOT_LETTERS = ["A", "B", "C", "D", "E", "F"] as const

export interface SelectedTable {
    table: TableListItem
    /** Geometry column to draw (the first; same as the hover preview) */
    geomColumn: string
    geomType: string | null
    /** Frame for the chip and color (0 to SELECTION_LIMIT - 1) */
    slot: number
}

export const slotLetter = (slot: number) => SLOT_LETTERS[slot] ?? String(slot + 1)

/** Result of selecting (full: not selected because the limit was reached; no_geom: not selected because there is no geometry column) */
export type SelectResult = "added" | "removed" | "full" | "no_geom"

export const useDataSelection = (limit: number = SELECTION_LIMIT) => {
    const [items, setItems] = useState<SelectedTable[]>([])
    const byUid = useMemo(() => new Map(items.map(i => [i.table.uid, i])), [items])
    const get = useCallback((uid: string) => byUid.get(uid), [byUid])

    const toggle = useCallback((table: TableListItem): SelectResult => {
        if (items.some(i => i.table.uid === table.uid)) {
            setItems(prev => prev.filter(i => i.table.uid !== table.uid))
            return "removed"
        }
        const geomColumn = previewGeomColumn(table) ?? null
        if (!geomColumn) { return "no_geom" }
        if (items.length >= limit) { return "full" }
        const used = new Set(items.map(i => i.slot))
        const slot = [...Array(SELECTION_LIMIT).keys()].find(s => !used.has(s)) ?? items.length
        const geomType = table.geom_columns?.find(g => g.name === geomColumn)?.geom_type ?? null
        setItems(prev => [...prev, { table, geomColumn, geomType, slot }])
        return "added"
    }, [items, limit])

    const clear = useCallback(() => setItems([]), [])

    /** When the list is reloaded, replace the contents (display name etc.) with the new rows. Items that vanished from the list are dropped */
    const sync = useCallback((tables: TableListItem[] | undefined) => {
        if (!tables) { return }
        const byUid = new Map(tables.map(t => [t.uid, t]))
        setItems(prev => {
            const next = prev.flatMap(i => {
                const t = byUid.get(i.table.uid)
                return t ? [t === i.table ? i : { ...i, table: t }] : []
            })
            return next.length === prev.length && next.every((n, k) => n === prev[k]) ? prev : next
        })
    }, [])

    return { items, get, toggle, clear, sync, limit, full: items.length >= limit }
}

export type DataSelectionStore = ReturnType<typeof useDataSelection>

// ---- Anchor (hovering does not move the map. Default OFF; stored in this device's localStorage) ----

const ANCHOR_KEY = "kazamap:preview_anchor"

const readAnchor = () => {
    try {
        return localStorage.getItem(ANCHOR_KEY) === "1"
    } catch {
        return false
    }
}

export const useAnchor = () => {
    const [anchored, setAnchoredState] = useState(readAnchor)
    const setAnchored = useCallback((v: boolean) => {
        setAnchoredState(v)
        try {
            if (v) { localStorage.setItem(ANCHOR_KEY, "1") } else { localStorage.removeItem(ANCHOR_KEY) }
        } catch { /* Take effect right now even if it cannot be saved */ }
    }, [])
    return [anchored, setAnchored] as const
}

/**
 * Number added to the tile URL of the data section. Even if the DB is rewritten outside kazamap, tiles stay in the browser while ?v= is the same (immutable),
 * so the number is raised when entering the data section or reloading the DB to change the URL.
 * The api and tile-server are unchanged (tile-server ignores unknown arguments). Not added to low-zoom (cache) layers (their contents stay the same until rebuilt)
 */
export const withTileSession = (url: string, session: number) =>
    session > 0 ? `${url}${url.includes("?") ? "&" : "?"}s=${session}` : url
