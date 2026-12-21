import UseApiManager from "@_manager/api"
import _ from "ansuko"
import { useQueryClient } from "@tanstack/react-query"
import type { RowChangeFailure, RowChangesErrorReason, RowChangesResult, RowConflict, TableDetail, TableLayer, TableRowDetail } from "kazamap-shared/types/tables"
import { type Dispatch, type SetStateAction, useCallback, useState } from "react"
import { EMPTY_BUFFER, type EditBuffer, toRowChanges, withConflicts } from "./edit_buffer"
import { ApiErrorReportOf } from "@_manager/error_report"
import type { ErrorReportRef } from "kazamap-shared/types/error_report"

// Saves the pending buffer. The grid and the map toolbar call the same logic, so TableView holds one and passes it to both.
// Columns omitted from an added row are not sent (the DB's defaults and triggers apply). If a NOT NULL column has no default, PG rejects it and the grid shows the reason (the client does not check in advance).
// Saved changes stay in settling: until the map refetches its tiles (tiles with the new ?v= arrive), saved rows are hidden from the old tiles
// and the saved shapes are shown as draw's base (avoids a flicker right after saving). The map (table/map.tsx) watches for the refetch and calls clearSettling.

export interface SaveError {
    reason: RowChangesErrorReason | "save_failed"
    message?: string
    detail?: RowChangeFailure | { conflicts: RowConflict[] }
    /** Report number for an api 5xx */
    report?: ErrorReportRef
}

export interface EditSaver {
    saving: boolean
    /** Whether it is still reselecting by the new key after saving with a rewritten key column of the selected row (part of saving; the screen grays out and shows it) */
    reselecting: boolean
    saveError: SaveError | null
    setSaveError: Dispatch<SetStateAction<SaveError | null>>
    /** Result of the last save (success banner) */
    saved: RowChangesResult | null
    setSaved: Dispatch<SetStateAction<RowChangesResult | null>>
    save: () => Promise<void>
    /** Refetches the tiles of the layers shown on the map */
    refreshLayers: () => Promise<void>
    /** Saved changes (until the map's tiles are refetched; added to if saved again in a row) */
    settling: EditBuffer | null
    /** Whether refreshLayers after saving (registering the new ?v=) is in progress */
    refreshing: boolean
    clearSettling: () => void
}

/** settling when saved again in a row (the later save wins; shapes of deleted rows are dropped) */
const mergeSettling = (prev: EditBuffer | null, next: EditBuffer): EditBuffer => {
    if (!prev) { return next }
    const deletes = _.uniq([...prev.deletes, ...next.deletes])
    return {
        ...EMPTY_BUFFER,
        updates: _.omit({ ...prev.updates, ...next.updates }, deletes),
        deletes,
        inserts: [...prev.inserts, ...next.inserts],
    }
}

export const useEditSave = ({ uid, edits, onEditsChange, selected, onSelectedChange }: {
    /** Table uid */
    uid: string
    edits: EditBuffer
    onEditsChange: Dispatch<SetStateAction<EditBuffer>>
    selected: string | null
    onSelectedChange: (key: string | null) => void
}): EditSaver => {
    const { Post, PostFirst, GetFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const [saving, setSaving] = useState(false)
    const [saveError, setSaveError] = useState<SaveError | null>(null)
    const [saved, setSaved] = useState<RowChangesResult | null>(null)
    const [settling, setSettling] = useState<EditBuffer | null>(null)
    const [refreshing, setRefreshing] = useState(false)
    const [reselecting, setReselecting] = useState(false)
    const clearSettling = useCallback(() => setSettling(null), [])

    /** Re-registers each ['table_layer', uid, geom, filter, columns] with refresh: true and swaps ?v= (columns are the reference label columns) */
    const refreshLayers = async () => {
        const entries = queryClient.getQueriesData<TableLayer>({ queryKey: ["table_layer", uid] })
        await Promise.all(entries.map(async ([key, data]) => {
            const [, , geom, filter, columns] = key as readonly unknown[]
            if (!data || typeof geom !== "string") { return }
            try {
                const next = await PostFirst<TableLayer>(`tables/${encodeURIComponent(uid)}/layer`, {
                    geom_column: geom,
                    ...(Array.isArray(filter) ? { filter } : {}),
                    ...(Array.isArray(columns) ? { columns } : {}),
                    refresh: true,
                })
                if (next) {
                    // extent is not fetched on refresh, so keep the previous one. A low-zoom layer becomes building (being rebuilt), and the map refetches it
                    queryClient.setQueryData<TableLayer>(key, prev => prev ? { ...prev, layer_id: next.layer_id, tile_url: next.tile_url, overview: next.overview } : prev)
                }
            } catch (e) {
                console.warn("[TABLE_EDIT]", "layer refresh failed", e)
            }
        }))
    }

    /**
     * After saving with a rewritten key column of the selected row, reselects by the new key (the selection is held by key, so the row would otherwise be deselected).
     * The key is PG's text form (numeric and date-times can differ from what was typed), so fetches one row by the entered values and uses the key in the response. Deselects if it cannot be fetched
     */
    const reselect = async (key: string, set: Record<string, unknown>) => {
        const detail = queryClient.getQueryData<TableDetail | null>(["table", uid])
        const keyColumns = detail?.primary_columns ?? []
        if (!keyColumns.some(c => c in set)) { return }
        const values = _.parseJSON(key)
        if (!Array.isArray(values) || values.length !== keyColumns.length) { return }
        const next = keyColumns.map((c, i) => c in set ? set[c] : values[i])
        if (!next.every(v => ["string", "number", "boolean"].includes(typeof v))) {
            onSelectedChange(null)
            return
        }
        setReselecting(true)
        try {
            const fetched = await GetFirst<TableRowDetail>(`tables/${encodeURIComponent(uid)}/rows/${encodeURIComponent(JSON.stringify(next.map(String)))}`).catch(() => undefined)
            onSelectedChange(fetched?.key ?? null)
        } finally {
            setReselecting(false)
        }
    }

    /** Saves (POST /tables/:uid/rows) once in one transaction. On a conflict, shows the current values and lets the user choose overwrite or discard */
    const save = async () => {
        setSaving(true)
        setSaveError(null)
        setSaved(null)
        try {
            const res = await Post<{ rows?: RowChangesResult[] } & SaveError, true>(
                `tables/${encodeURIComponent(uid)}/rows`,
                toRowChanges(edits),
                { responseRaw: true, validateStatus: s => s < 500 },
            )
            const body = res.data
            if (res.status === 200 && body?.rows?.[0]) {
                // Deselect the selected row if it was deleted by this save
                if (selected && edits.deletes.includes(selected)) { onSelectedChange(null) }
                onEditsChange(EMPTY_BUFFER)
                setSettling(prev => mergeSettling(prev, edits))
                setRefreshing(true)
                setSaved(body.rows[0])
                void queryClient.resetQueries({ queryKey: ["rows", uid] })
                void queryClient.invalidateQueries({ queryKey: ["table", uid] })
                void refreshLayers().finally(() => setRefreshing(false))
                // Stay saving until the reselect response arrives (the screen does not let rows be selected while saving)
                if (selected && edits.updates[selected]) { await reselect(selected, edits.updates[selected].set) }
                return
            }
            if (body?.reason === "conflict" && body.detail && "conflicts" in body.detail) {
                const conflicts = body.detail.conflicts
                onEditsChange(b => withConflicts(b, conflicts))
                // Redraw the grid with the current values (pending values are shown over them)
                void queryClient.resetQueries({ queryKey: ["rows", uid] })
            }
            setSaveError({ reason: body?.reason ?? "save_failed", message: body?.message, detail: body?.detail })
        } catch (e) {
            console.error("[TABLE_EDIT]", "save failed", e)
            const report = ApiErrorReportOf(e)
            setSaveError({ reason: "save_failed", ...(report ? { report } : {}) })
        } finally {
            setSaving(false)
        }
    }

    return { saving, reselecting, saveError, setSaveError, saved, setSaved, save, refreshLayers, settling, refreshing, clearSettling }
}
