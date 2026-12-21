import { getDialog } from "@_components/useDialog"
import UseApiManager, { API_BASE_URL } from "@_manager/api"
import { useMainLocale } from "@_src/locales/helper"
import { useQueryClient } from "@tanstack/react-query"
import {
    MAP_NAME_MAX_LENGTH,
    type MapCreateRequest,
    type MapDoc,
    type MapDuplicateRequest,
    type MapErrorReason,
    type MapUpdateRequest,
} from "kazamap-shared/types/maps"
import type { CoverUpdateRequest, TargetAccess } from "kazamap-shared/types/shares"
import type * as maplibregl from "maplibre-gl"
import { useState } from "react"
import { CaptureCover } from "./cover_capture"
import { type OpenMapItem, type OpenMapStore, toMapLayers } from "./open_map"

// Writes to saved maps (rename, duplicate, delete, cover image) and the shared way of reporting their failures.
// Used by the top bar (switcher.tsx) and the map list (list.tsx).

/** Target of rename, duplicate and delete: a row of the map list, or the version of the open map */
export type MapTarget = { uid: string, name: string, updated_at: string, access?: TargetAccess }

export type WriteResponse<T> = { rows?: T[], reason?: MapErrorReason }
type WriteResult<T> = { ok: true, row: T | undefined } | { ok: false, reason: MapErrorReason | "not_found" | undefined }
/** Options for map writes: read the body of 4xx responses (the reason) instead of throwing */

export const MAP_WRITE_RAW = { responseRaw: true as const, validateStatus: () => true }
/** API path of a map, optionally with a sub path such as "/duplicate" */
export const mapApiPath = (uid: string, sub = "") => `maps/${encodeURIComponent(uid)}${sub}`

/** URL of a cover image (img src). The ?v=sha256 part lets browsers cache it until the contents change */
export const coverUrl = (kind: "maps" | "layers", uid: string, sha256: string) => `${API_BASE_URL}/${kind}/${encodeURIComponent(uid)}/cover?v=${sha256}`

/** Default name for a copy ("Copy of <name>"). The original name is shortened when the result would exceed the length limit (same as the layer list) */
export const copyName = (template: string, name: string) => {
    const over = template.replace("{name}", name).length - MAP_NAME_MAX_LENGTH
    return template.replace("{name}", over > 0 ? name.slice(0, Math.max(1, name.length - over)) : name)
}

/** Name for a new map: the base name, or "base (2)" and up using the first free number if it is taken */
export const untitledName = (base: string, names: readonly string[]) => {
    const taken = new Set(names)
    if (!taken.has(base)) { return base }
    for (let n = 2; ; n++) {
        const name = `${base} (${n})`
        if (!taken.has(name)) { return name }
    }
}

/**
 * Hook for writing saved maps. Failures other than a conflict are reported with a dialog here;
 * a conflict is left to the caller (onConflict), which knows whether the map is the open one.
 */
export const useMapWrites = (openMap: OpenMapStore) => {
    const { maps: L } = useMainLocale()
    const { Post, Put, Delete } = UseApiManager()
    const queryClient = useQueryClient()
    const [busy, setBusy] = useState(false)
    const { current } = openMap
    const openUid = current.kind === "saved" ? current.uid : null

    const errorText = (reason: string | undefined) =>
        (reason && reason in L.errors ? L.errors[reason as keyof typeof L.errors] : L.errors.failed).replace("{max}", String(MAP_NAME_MAX_LENGTH))

    /** Runs a write (reads the reason in the body of 4xx responses, so it does not throw) and refetches the list. Failures other than conflict are reported here */
    const write = async <T,>(call: () => Promise<{ status: number, data?: WriteResponse<T> }>): Promise<WriteResult<T>> => {
        setBusy(true)
        try {
            const res = await call()
            void queryClient.invalidateQueries({ queryKey: ["maps"], exact: true })
            if (res.status === 200) { return { ok: true, row: res.data?.rows?.[0] } }
            const reason = res.data?.reason ?? (res.status === 404 ? "not_found" : undefined)
            if (reason !== "conflict") { await getDialog().alert(errorText(reason), { severity: "error" }) }
            return { ok: false, reason }
        } catch (e) {
            console.error("[MAP_WRITES]", "write failed", e)
            await getDialog().alert(errorText(undefined), { severity: "error" })
            return { ok: false, reason: undefined }
        } finally {
            setBusy(false)
        }
    }

    /** Someone else saved first: asks whether to reopen (reopening drops this map's unsaved changes; cancel keeps them) */
    const onConflict = async (uid: string) => {
        if (!await getDialog().confirm(L.errors.conflict)) { return }
        void queryClient.invalidateQueries({ queryKey: ["maps", uid], exact: true })
        openMap.discard(uid)
        openMap.switchTo(uid)
    }

    const rename = async (map: MapTarget) => {
        const name = (await getDialog().prompt(L.name, { title: L.rename_title, defaultValue: map.name }))?.trim()
        if (!name || name === map.name) { return }
        // The open map is based on the version that was loaded (the version in the list may be stale)
        const base = map.uid === openUid && current.kind === "saved" && current.doc ? current.doc.updated_at : map.updated_at
        const res = await write<MapDoc>(() => Put<WriteResponse<MapDoc>, true>(mapApiPath(map.uid), { base_created_at: base, name } satisfies MapUpdateRequest, MAP_WRITE_RAW))
        if (res.ok && res.row) { openMap.applyRenamed(res.row, base) }
        if (!res.ok && res.reason === "conflict") {
            if (map.uid === openUid) {
                await onConflict(map.uid)
            } else {
                await getDialog().alert(L.errors.retry, { severity: "error" })
            }
        }
    }

    const duplicate = async (map: MapTarget) => {
        await write(() => Post<WriteResponse<MapDoc>, true>(mapApiPath(map.uid, "/duplicate"), { name: copyName(L.copy_name, map.name) } satisfies MapDuplicateRequest, MAP_WRITE_RAW))
    }

    /**
     * Creates a new map named "Untitled map" without asking for a name, and opens it (names are the existing map names).
     * items are put in the map from the start (front first): layers go into the saved map, table rows stay in the item list
     * as unsaved changes (applySaved). Returns the new map. With openIt false the current map stays open
     * (used when adding to a new map from elsewhere).
     */
    const create = async (names: readonly string[], items: OpenMapItem[] = [], openIt = true) => {
        const res = await write<MapDoc>(() => Post<WriteResponse<MapDoc>, true>("maps", {
            name: untitledName(L.untitled, names),
            layers: toMapLayers(items, new Set()),
        } satisfies MapCreateRequest, MAP_WRITE_RAW))
        if (!res.ok || !res.row) { return null }
        openMap.applySaved(res.row, items, openIt)
        return res.row
    }

    /** Returns true when deleted. That map's unsaved changes are dropped, and if it was the open map, no map is open afterwards */
    const remove = async (map: MapTarget) => {
        if (!await getDialog().confirm(L.delete_confirm.replace("{name}", map.name))) { return false }
        const res = await write(() => Delete<WriteResponse<unknown>, true>(mapApiPath(map.uid), undefined, MAP_WRITE_RAW))
        if (res.ok) { openMap.discard(map.uid) }
        if (res.ok && map.uid === openUid) { openMap.switchTo(null) }
        return res.ok
    }

    /**
     * Captures the cover from the current view (map is the MapLibre of the open map). Every visible layer appears in it,
     * so a confirmation says so (a warning only, it does not block).
     * Each capture adds a version, so for the open map the loaded version and list are refetched
     * (otherwise base_created_at drifts and the next save reports a conflict).
     */
    const captureCover = async (target: MapTarget, map: maplibregl.Map) => {
        if (!await getDialog().confirm(L.cover.capture_confirm, { okLabel: L.cover.capture_ok })) { return }
        setBusy(true)
        let image: string | null
        try {
            image = await CaptureCover(map)
        } catch (e) {
            console.error("[MAP_WRITES]", "cover capture failed", e)
            image = null
        } finally {
            setBusy(false)
        }
        if (!image) { return await getDialog().alert(L.cover.failed, { severity: "error" }) }
        await coverWrite(target, () => Put<WriteResponse<MapDoc>, true>(mapApiPath(target.uid, "/cover"), { image } satisfies CoverUpdateRequest, MAP_WRITE_RAW))
    }

    // Asks for confirmation before deleting
    const removeCover = async (target: MapTarget) => {
        if (!await getDialog().confirm(L.cover.remove_confirm.replace("{name}", target.name), { title: L.cover.remove, okLabel: L.cover.remove_ok, okProps: { color: "error" } })) { return }
        await coverWrite(target, () => Delete<WriteResponse<MapDoc>, true>(mapApiPath(target.uid, "/cover"), undefined, MAP_WRITE_RAW))
    }

    const coverWrite = async (target: MapTarget, call: () => Promise<{ status: number, data?: WriteResponse<MapDoc> }>) => {
        const base = target.uid === openUid && current.kind === "saved" && current.doc ? current.doc.updated_at : target.updated_at
        const res = await write<MapDoc>(call)
        if (res.ok && res.row) { openMap.applyRenamed(res.row, base) }
    }

    return { busy, write, onConflict, create, rename, duplicate, remove, captureCover, removeCover }
}
