import UseApiManager from "@_manager/api"
import { PackInfos, UseActiveRegions } from "kazamap-shared/plugin/registry"
import type { PluginFailure, PluginInfo } from "kazamap-shared/plugin/types"
import { useQuery } from "@tanstack/react-query"
import { useEffect } from "react"

// Warns when the region packs bundled into the api and the webui differ (so that mismatched images built separately are noticed).
// Also receives the active regions (regions in app.yaml) and limits the webui registry to the packs of those regions.

interface PluginsResponse {
    packs: PluginInfo[]
    failures: PluginFailure[]
    regions: string[]
}

/** Describes the mismatches (packs whose id or version differ). Empty when there are none. */
export const PluginMismatches = (api: PluginInfo[], web: PluginInfo[]): string[] => [
    ...api.filter(a => !web.some(w => w.id === a.id)).map(a => `${a.id}: api only (${a.version})`),
    ...web.filter(w => !api.some(a => a.id === w.id)).map(w => `${w.id}: webui only (${w.version})`),
    ...api.flatMap(a => {
        const w = web.find(x => x.id === a.id)
        return w && w.version !== a.version ? [`${a.id}: api ${a.version} / webui ${w.version}`] : []
    }),
]

/**
 * Called once by the main screen. Passes the active regions to the registry (so open data, SRID candidates, etc. of disabled regions are not offered)
 * and console.warns on mismatches (packs disabled in the api too). Returns whether the regions are decided.
 * The screen is held back until then, otherwise things of disabled regions would flash. If the regions cannot be read, everything in the build is used.
 */
export const usePluginCheck = (): boolean => {
    const { GetFirst } = UseApiManager()
    const { data, isError } = useQuery({
        queryKey: ["system", "plugins"],
        queryFn: async () => {
            const r = await GetFirst<PluginsResponse>("system/plugins")
            // Swap the registry before the screen receives data (never during rendering)
            if (r) { UseActiveRegions(() => r.regions) }
            return r ?? null
        },
        staleTime: Infinity,
    })
    useEffect(() => {
        if (!data) { return }
        const mismatches = PluginMismatches(data.packs, PackInfos())
        if (mismatches.length) { console.warn("[kazamap] region packs differ between api and webui:", mismatches.join(", ")) }
        if (data.failures.length) { console.warn("[kazamap] region packs disabled in api:", data.failures.map(f => `${f.id} (${f.error})`).join(", ")) }
    }, [data])
    useEffect(() => {
        if (isError) { console.warn("[kazamap] failed to read the active regions; using every region pack in this build") }
    }, [isError])
    return data !== undefined || isError
}
