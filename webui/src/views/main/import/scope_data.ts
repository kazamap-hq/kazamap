import UseApiManager from "@_manager/api"
import { useQueries } from "@tanstack/react-query"
import type { ScenarioDef, ScenarioScopeDef, ScenarioScopeValueDef } from "kazamap-shared/plugin/types"
import type { ScenarioScopeValue } from "kazamap-shared/types/scenarios"
import { useMemo } from "react"

// The list of data files for the range of open data (list.data: 30,000 tiles of building outlines, geoBoundaries, countries or regions of COD-AB) is held only by the API
// (it is not put in the web UI bundle). It is fetched with GET /scenarios/:id/scopes/:scope and returns a scenario in the same shape as the fixed list (values)
// (the rest of the screen keeps reading values). Until it arrives, values stays absent (the range field is loading)

/** Key of the query for the list of range values (same as the range field ScopeField) */
export const ScopeValuesQueryKey = (scenarioId: string, scopeId: string) => ["scenarios", scenarioId, "scopes", scopeId]

/** The list of data files does not change until a version upgrade, so it is not fetched again (kept for a while even after the field is closed) */
export const SCOPE_DATA_STALE_TIME = Infinity

export const IsScopeDataList = (s: ScenarioScopeDef) => !!s.list && "data" in s.list

/** One item of GET /scenarios/:id/scopes/:scope -> a value of the fixed list (names per locale; a single name if there are none) */
const toValueDef = (v: ScenarioScopeValue): ScenarioScopeValueDef => ({
    value: v.value,
    label: v.labels ?? { "": v.label },
    ...(v.license ? { license: v.license } : {}),
    ...(v.approxBytes !== undefined ? { approxBytes: v.approxBytes } : {}),
    ...(v.bbox ? { bbox: v.bbox } : {}),
})

/** A scenario whose data file list range has the values fetched from the API (as is if there are none) */
export const useScopeData = <T extends ScenarioDef | undefined>(scenario: T): T => {
    const { GetRows } = UseApiManager()
    const scopes = scenario?.acquire?.scopes?.filter(IsScopeDataList) ?? []
    const results = useQueries({
        queries: scopes.map(s => ({
            queryKey: ScopeValuesQueryKey(scenario!.id, s.id),
            queryFn: () => GetRows<ScenarioScopeValue>(`scenarios/${encodeURIComponent(scenario!.id)}/scopes/${encodeURIComponent(s.id)}`),
            retry: false,
            staleTime: SCOPE_DATA_STALE_TIME,
        })),
    })
        // Rebuild only when the fetched list changes (results is a new array on every render)
    const stamp = results.map(r => r.dataUpdatedAt).join(",")
    return useMemo(() => {
        if (!scenario?.acquire || scopes.length === 0) { return scenario }
        const byId = new Map(scopes.map((s, i) => [s.id, results[i].data]))
        return {
            ...scenario,
            acquire: {
                ...scenario.acquire,
                scopes: scenario.acquire.scopes!.map(s => (rows => rows ? { ...s, values: rows.map(toValueDef) } : s)(byId.get(s.id))),
            },
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scenario, stamp])
}
