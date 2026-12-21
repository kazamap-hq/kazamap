import UseApiManager from "@_manager/api"
import { getDialog } from "@_components/useDialog"
import { useMainLocale } from "@_src/locales/helper"
import { useQueryClient } from "@tanstack/react-query"
import type { Layer, LayerErrorReason, LayerUpdateRequest } from "kazamap-shared/types/layers"
import type { MapDoc } from "kazamap-shared/types/maps"
import { Bullet, LabelSeparator } from "@_locales/punct"

// Structure update, from the more menu of layers and maps. It does two things:
// 1. Reread the DB (POST /tables/scan; only when there are table layers; matches the table's column list to the current DB)
// 2. Rebuild the layer from the saved source with the current columns (rebuild: true of PUT /layers/:uid; tile-server rebuilds via bump_cache_buster = rebuilds the tile cache)
// A dialog says what will be done, and it runs only on OK. For a map, only the layers on it that are the user's own (admin: others' too).
// This is the remedy when a column was added to a table later but does not show on the map (the columns at layer creation and the tile cache remain)

type WriteResponse = { rows?: Layer[], reason?: LayerErrorReason, message?: string }
type ScanResponse = { result?: boolean, reason?: string }

/** Result of running (null to the caller on cancel) */
export type StructureUpdateResult = {
    /** Layers that were rebuilt */
    done: Layer[]
    /** Layers that could not be rebuilt, with the reason (LayerErrorReason; undefined if unknown) */
    failed: { layer: Layer, reason: string | undefined, message?: string }[]
    /** The DB could not be reread (scan_running is someone else rereading, so it is not counted as a failure) */
    scanFailed: boolean
}

/** Layers whose structure can be updated (only the owner and admin can replace the data; owner of access includes admin) */
export const CanUpdateStructure = (layer: Layer) => layer.access === "owner"

const RAW = { responseRaw: true as const, validateStatus: () => true }

export const useStructureUpdate = () => {
    const { structure_update: L, layer_save: LS, maps: LM } = useMainLocale()
    const { Get, Post, Put } = UseApiManager()
    const queryClient = useQueryClient()

    /**
     * Shows a confirmation dialog (what it does, OK / Cancel) and runs it on OK. target is the name for the title and, for a map, the number of layers on it (including ones that are not the user's).
     * If there is nothing to rebuild, tells the user and returns null
     */
    const run = async (target: { kind: "layer" | "map", name: string, total?: number }, layers: Layer[]): Promise<StructureUpdateResult | null> => {
        const own = layers.filter(CanUpdateStructure)
        if (!own.length) {
            await getDialog().alert(L.none, { title: L.title[target.kind].replace("{name}", target.name) })
            return null
        }
        const steps = [
            ...(own.some(l => l.source.kind === "table") ? [L.steps.scan] : []),
            L.steps.rebuild,
            L.steps.cache,
            L.steps.role,
        ].map(s => `${Bullet()}${s}`).join("\n")
        // For a map, if every layer on it can be fixed, do not say "of n"
        const partial = target.kind === "map" && own.length < (target.total ?? layers.length)
        const lead = target.kind === "map"
            ? (partial ? L.lead.map : L.lead.map_all).replace("{total}", String(target.total ?? layers.length)).replace("{count}", String(own.length))
            : L.lead.layer
        const notes = [L.note, ...(partial ? [L.note_others] : [])].join("\n")
        const ok = await getDialog().confirm(`${lead}\n${steps}\n\n${notes}`, {
            title: L.title[target.kind].replace("{name}", target.name),
            okLabel: L.ok,
        })
        if (!ok) { return null }

        const progress = getDialog().progress(L.running, { title: L.title[target.kind].replace("{name}", target.name) })
        const result: StructureUpdateResult = { done: [], failed: [], scanFailed: false }
        try {
            // 1. Reread the DB (409 scan_running means someone else is rereading, so go on without waiting)
            if (own.some(l => l.source.kind === "table")) {
                progress.update(undefined, L.steps.scan)
                try {
                    const res = await Post<ScanResponse, true>("tables/scan", undefined, RAW)
                    if (!res.data?.result && res.data?.reason !== "scan_running") { result.scanFailed = true }
                } catch (e) {
                    console.error("[STRUCTURE_UPDATE]", "scan failed", e)
                    result.scanFailed = true
                }
                // Also reload the data list, completion candidates (["tables", "catalog"], by prefix) and the open table (same as "Reread DB" in the data list)
                void queryClient.invalidateQueries({ queryKey: ["tables"] })
                void queryClient.invalidateQueries({ queryKey: ["table"] })
            }
            // 2. Rebuild one at a time (tile-server rebuilds are heavy, so not in parallel)
            for (const [i, layer] of own.entries()) {
                progress.update(Math.round(i / own.length * 100), L.progress.replace("{name}", layer.name))
                try {
                    const res = await Put<WriteResponse, true>(`layers/${encodeURIComponent(layer.uid)}`, {
                        base_created_at: layer.updated_at, rebuild: true,
                    } satisfies LayerUpdateRequest, RAW)
                    if (res.status === 200) {
                        result.done.push(layer)
                    } else {
                        result.failed.push({ layer, reason: res.data?.reason ?? (res.status === 404 ? "not_found" : undefined), message: res.data?.message })
                    }
                } catch (e) {
                    console.error("[STRUCTURE_UPDATE]", "rebuild failed", layer.uid, e)
                    result.failed.push({ layer, reason: undefined })
                }
            }
        } finally {
            progress.close()
            void queryClient.invalidateQueries({ queryKey: ["layers"] })
            void queryClient.invalidateQueries({ queryKey: ["maps"] })
        }
        return result
    }

    /**
     * Structure update of a map (more menu of the map list): rereads the saved map's contents (GET /maps/:uid), looks up the layers on it in known (the list of GET /layers, including shared ones) and runs it.
     * Rows marked missing (layers not handed to the current user) and layers not in the list are only counted, not touched. The result is shown in a dialog
     */
    const runMap = async (map: { uid: string, name: string }, known: Layer[] | undefined) => {
        let doc: MapDoc | null = null
        try {
            const res = await Get<{ rows?: MapDoc[] }, true>(`maps/${encodeURIComponent(map.uid)}`, undefined, RAW)
            doc = res.status === 200 ? res.data?.rows?.[0] ?? null : null
        } catch (e) {
            console.error("[STRUCTURE_UPDATE]", "map load failed", map.uid, e)
        }
        if (!doc) {
            await getDialog().alert(LM.errors.failed, { severity: "error" })
            return
        }
        const byUid = new Map((known ?? []).map(l => [l.uid.trim(), l]))
        const layers = doc.layers.filter(e => !e.missing).flatMap(e => byUid.get(e.layer_uid.trim()) ?? [])
        const result = await run({ kind: "map", name: doc.name, total: doc.layers.length }, layers)
        if (!result) { return }
        const failedLines = result.failed.map(f => {
            const reason = f.reason && f.reason in LS.errors ? LS.errors[f.reason as keyof typeof LS.errors] : LS.errors.load_failed
            return `${Bullet()}${f.layer.name}${LabelSeparator()}${reason}`
        })
        const lines = [
            ...(result.done.length ? [L.done.map.replace("{name}", doc.name).replace("{count}", String(result.done.length))] : []),
            ...(result.failed.length ? [L.failed, ...failedLines] : []),
            ...(result.scanFailed ? [L.scan_failed] : []),
        ]
        await getDialog().alert(lines.join("\n"), {
            title: L.title.map.replace("{name}", doc.name),
            ...(result.failed.length ? { severity: "error" as const } : {}),
        })
    }

    return { run, runMap }
}
