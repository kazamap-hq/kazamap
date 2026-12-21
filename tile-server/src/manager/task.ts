import { hostname } from "node:os"
import _ from "ansuko"

/** When this process started (the status started_at, and deciding whether a reload / restart request predates startup). */
export const PROCESS_STARTED_AT = Date.now()

/** Prefix of the Redis keys holding each task's latest status (status.ts writes them; control.ts counts live tasks with them). */
export const TASK_STATUS_KEY_PREFIX = "tile-status:task:"

/**
 * Failure reason (the code only: the pg / Node error code, otherwise the reason of a kazamap error. The message is not used because it may contain the connection target).
 * Used in status, and in the logs and results of reload / restart (status.ts, control.ts).
 */
export const ShortError = (e: unknown): string => {
    const code = (e as { code?: unknown })?.code
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) { return code }
    try {
        const parsed = JSON.parse((e as Error)?.message ?? "")
        if (typeof parsed?.reason === "string") { return parsed.reason }
    } catch { /* not JSON */ }
    return "error"
}

/**
 * Task identity: TILE_SERVER_TASK_ID from the env if set; otherwise the ECS task ID (the end of TaskARN in the task metadata); otherwise the host name.
 * Looked up only once. When several processes run on one host (same host name), tell them apart with TILE_SERVER_TASK_ID (otherwise
 * status, reload results and restart order get mixed up). The CLI runs with the same value as that process (restart puts the task that ran the CLI last).
 */
let taskIdPromise: Promise<string> | null = null
export const TaskId = (): Promise<string> => {
    taskIdPromise ??= (async () => {
        const given = _.trim(process.env.TILE_SERVER_TASK_ID)
        if (given) { return given }
        const uri = _.trim(process.env.ECS_CONTAINER_METADATA_URI_V4)
        if (uri) {
            try {
                const res = await fetch(`${uri}/task`, { signal: AbortSignal.timeout(2_000) })
                const arn = String(((await res.json()) as { TaskARN?: string })?.TaskARN ?? "")
                const id = arn.split("/").pop()
                if (id) { return id }
            } catch (e) {
                console.warn("[STATUS]", "failed to read the ECS task metadata; using the host name", (e as { code?: string })?.code ?? (e as Error)?.name ?? "error")
            }
        }
        return hostname()
    })()
    return taskIdPromise
}
