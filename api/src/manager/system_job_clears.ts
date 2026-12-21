import { Query, Rows } from "kazamap-shared/helpers/db"

// "Seen up to here" for the job panel in the header. Finished jobs (succeeded or failed) are shown until that admin clears them.
// Per admin, job_key -> when cleared. Without a row, from when the user was created (admins added later do not see older results).

/**
 * The cutoff for showing this admin's finished jobs (job_key -> only jobs finished after this time), with the user's creation time
 * as the cutoff when there is no row.
 */
export const SystemJobClears = async (userUid: string): Promise<{ since: (key: string) => number }> => {
    const [rows, created] = await Promise.all([
        Rows<{ job_key: string, cleared_at: Date }>("SELECT job_key, cleared_at FROM $T{system_job_clears} WHERE user_uid = $1", [userUid]),
        Rows<{ created_at: Date | null }>("SELECT pg_catalog.min(created_at) AS created_at FROM $T{users} WHERE uid = $1", [userUid]),
    ])
    const cleared = new Map((rows ?? []).map(r => [r.job_key, r.cleared_at.getTime()]))
    // If the user row cannot be read (server admin accounts and others not in users), older results are shown too
    const base = created?.[0]?.created_at?.getTime() ?? 0
    return { since: key => cleared.get(key) ?? base }
}

/** Clears jobs (records the current time; the caller limits keys to those currently shown) */
export const ClearSystemJobs = async (userUid: string, keys: readonly string[]): Promise<void> => {
    if (!keys.length) { return }
    await Query({
        text: `INSERT INTO $T{system_job_clears} (user_uid, job_key, cleared_at)
               SELECT $1, k, pg_catalog.clock_timestamp() FROM pg_catalog.unnest($2::text[]) AS k
               ON CONFLICT (user_uid, job_key) DO UPDATE SET cleared_at = EXCLUDED.cleared_at`,
        values: [userUid, keys],
    })
}
