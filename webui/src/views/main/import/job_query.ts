import UseApiManager from "@_manager/api"
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import { IMPORT_FINISHED_STATUSES, type ImportRecord } from "kazamap-shared/types/import"
import { useEffect } from "react"

// Import job (GET /imports/:id), polled every second until it finishes. The same query is used by the job screen (job.tsx) and by the bottom right after leaving (sending_dock.tsx).
// Split out of job.tsx, which reads the raster screen and more, for the bottom right that MainView reads

const POLL_MS = 1000

/** Query options of one job (the same key and the same way of reading for useImportJobQuery, which watches one, and useImportJobs, which watches several) */
const useImportJobOptions = () => {
    const { Get } = UseApiManager()
    return (importId: string) => ({
        queryKey: ["import", importId],
        queryFn: () => Get<{ rows?: ImportRecord[] }, true>(
            `imports/${encodeURIComponent(importId)}`,
            undefined,
            { responseRaw: true, validateStatus: s => [200, 404].includes(s) },
        ).then(res => (res.status === 404 ? null : res.data?.rows?.[0]) ?? null),
        refetchInterval: (q: { state: { data?: ImportRecord | null } }) =>
            q.state.data === null || (q.state.data && IMPORT_FINISHED_STATUSES.includes(q.state.data.status)) ? false as const : POLL_MS,
    })
}

/** When successful jobs increase, reload the lists (data panel, candidates to overlay, reference data, matching with existing tables) */
const useInvalidateOnSucceeded = (succeeded: number) => {
    const queryClient = useQueryClient()
    useEffect(() => {
        if (succeeded) {
            void queryClient.invalidateQueries({ queryKey: ["tables"] })
            void queryClient.invalidateQueries({ queryKey: ["rasters"] })
                        // Once reference data (code_join, SRID scoring) is imported, the candidate import destinations (references) change too. New schemas can appear as well
            void queryClient.invalidateQueries({ queryKey: ["imports", "targets"] })
                        // Columns can change when importing again (target.fit_columns)
            void queryClient.invalidateQueries({ queryKey: ["imports", "target_columns"] })
        }
    }, [succeeded, queryClient])
}

/**
  * Several jobs (the result of importing chosen from a list). It is the same query as the StartedLine of each row, so each is fetched only once.
  * It keeps watching after the result screen is closed and step 3 is shown again, and when successful it reloads the lists (importing again shows the successful table as a table of the same name)
 */
export const useImportJobs = (importIds: string[]) => {
    const options = useImportJobOptions()
    const jobs = useQueries({ queries: importIds.map(options) }).map(q => q.data)
    useInvalidateOnSucceeded(jobs.filter(j => j?.status === "succeeded").length)
    return jobs
}

/** data is null if there is none or it is someone else's job (404). Not watched when importId is null */
export const useImportJobQuery = (importId: string | null) => {
    const job = useQuery({ ...useImportJobOptions()(importId ?? ""), enabled: importId !== null })
    useInvalidateOnSucceeded(job.data?.status === "succeeded" ? 1 : 0)
    return job
}
