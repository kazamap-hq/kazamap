import UseApiManager from "@_manager/api"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { GetSystemJobsResult, PostSystemJobsBody, SystemJob } from "kazamap-shared/types/system_job"

// Loads the jobs shown in the header job tray (GET /system/jobs, admin only). Re-fetches only while something is still running.
// Finished jobs (succeeded or failed) keep being returned until they are cleared (POST /system/jobs).
// Where a job is started (the blank basemap box in the system settings) re-fetches SYSTEM_JOBS_QUERY_KEY.

export const SYSTEM_JOBS_QUERY_KEY = ["system", "jobs"] as const

/** Re-fetch interval while a job is running */
const POLL_MS = 5000

export const useSystemJobs = (enabled: boolean) => {
    const { GetFirst } = UseApiManager()
/** Loads the jobs. enabled is false for non-admins. */
    return useQuery({
        queryKey: SYSTEM_JOBS_QUERY_KEY,
        queryFn: () => GetFirst<GetSystemJobsResult>("system/jobs").then(r => r?.jobs ?? []),
        enabled,
        refetchInterval: q => q.state.data?.some(j => !j.finished_at) ? POLL_MS : false,
        retry: false,
    })
}

/** Clears finished jobs (pass their keys). The returned list replaces the cached one. */
export const useClearSystemJobs = () => {
    const { PostFirst } = UseApiManager()
    const client = useQueryClient()
    return useMutation({
        mutationFn: (keys: string[]) => PostFirst<GetSystemJobsResult>("system/jobs", { clear: keys } satisfies PostSystemJobsBody).then(r => r?.jobs ?? []),
        onSuccess: (jobs: SystemJob[]) => client.setQueryData(SYSTEM_JOBS_QUERY_KEY, jobs),
    })
}
