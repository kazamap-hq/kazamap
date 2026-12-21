import UseApiManager from "@_manager/api"
import { useQuery } from "@tanstack/react-query"
import type { ImportPlan, ImportTablePlan } from "kazamap-shared/types/import"
import type { UserScenarioRecord } from "kazamap-shared/types/user_scenarios"

export const USER_SCENARIOS_QUERY_KEY = ["scenarios", "user"] as const

/** Imports that can be kept as a scenario (an import into a table whose source is a file or URL; pack automatic fetches, rasters, new tables and splits are not covered) */
export const CanSaveScenario = (plan: ImportPlan | null | undefined): plan is ImportTablePlan =>
    plan?.kind === "table" && (plan.source.type === "upload" || plan.source.type === "url")

/** List of user scenarios (everyone's, newest first) */
export const useUserScenarios = (enabled = true) => {
    const { GetRows } = UseApiManager()
    return useQuery({ queryKey: USER_SCENARIOS_QUERY_KEY, queryFn: () => GetRows<UserScenarioRecord>("scenarios/user"), enabled })
}
