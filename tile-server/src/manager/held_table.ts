import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import { First, GetClient, GetSqlMode, Query, pgClient } from "kazamap-shared/helpers/db"
import { CacheTableRef, LayerError, LockLayerBuild, ScheduleCacheTableDrops, UsesRoleLogin } from "./layer_sql"
import { ResolveRenderContext, TileRenderContext } from "./tile"
import { LayerMetaLocalTtlSeconds } from "./layer_meta"
import { TenantScopedKey } from "./tenant_scope"

/**
 * Holds on generation cache tables. A job that reads a cache layer for a long time (seeding to an external destination, writing PMTiles) reads the generation's
 * table directly without copying it, and while it reads, a rebuild must not DROP the previous generation. The hold is kept in held_table and held_schema
 * of the job's row (tile_seeds, pmtiles_exports).
 * - Holding, releasing, and a rebuild looking at the holds (recordLayerBuild in layer.ts) all happen inside the advisory lock `build:{layer_id}`.
 * - Only rows in building count as holds (a rebuild may drop a table even if a finished or stopped row still names it).
 * - A released table is dropped when it is no longer an active generation and no other building job holds it (it was left behind by a rebuild; GC drops it after a grace period).
 * - Leftover holds are cleaned up by GC (dropLostHolds in gc.ts); deleting a layer is handled by PurgeLayerObjects.
 */
export type HoldingJobTable = "tile_seeds" | "pmtiles_exports"
/** Tables of jobs that hold tables (when adding one, add it here and give that table held_table, held_schema and updated_at). */
export const HOLDING_JOB_TABLES: HoldingJobTable[] = ["tile_seeds", "pmtiles_exports"]

/** Interval of the liveness write (comfortably shorter than GC's "no progress for 1 hour"). */
const HEARTBEAT_MS = 2 * 60_000

/**
 * Raises updated_at periodically while a job (seed, PMTiles export, basemap build in basemap.ts) runs. It is written separately from progress, so even if a heavy tile (no timeout),
 * a whole-world bbox or a large copy to an external destination shows no progress for an hour, GC (gc.ts) does not treat the running job's snapshot or holds as stopped.
 * Sync jobs have no BullMQ job, so this is how liveness is judged. Call stop when done (rows that are no longer building are not touched).
 */
export const StartHeartbeat = (jobTable: HoldingJobTable | "basemap_builds", id: string): { stop: () => void } => {
    const key = runningKey(jobTable, id)
    running.set(key, (running.get(key) ?? 0) + 1)
    const timer = setInterval(() => {
        // jobTable is one of the fixed names in HOLDING_JOB_TABLES (no user value goes in).
        // If the row is locked, skip without waiting: seed's createSnapshot holds the row FOR UPDATE until the snapshot is built, so waiting
        // would block one pool connection every 2 minutes. The lock holder is the same job, and the UPDATE at the end of the build advances updated_at in the meantime.
        void _.swallow(() => Query({
            text: `UPDATE $T{${jobTable}} SET updated_at = clock_timestamp()
                   WHERE id = (SELECT j.id FROM $T{${jobTable}} j WHERE j.id = $1 AND j.status = 'building' FOR UPDATE SKIP LOCKED)`,
            values: [id],
        }))
    }, HEARTBEAT_MS)
    timer.unref?.()
    let stopped = false
    return {
        stop: () => {
            clearInterval(timer)
            if (stopped) { return }
            stopped = true
            const n = (running.get(key) ?? 1) - 1
            if (n > 0) { running.set(key, n) } else { running.delete(key) }
        },
    }
}

/**
 * Jobs running in this process (from StartHeartbeat to stop; "table:id" scoped by tenant -> count). Treating a job as stopped (marking it error
 * by how old updated_at is: markLostJobs, dropLostHolds and dropLostSeedSnapshots in gc.ts, markLost in basemap.ts) excludes the rows listed here.
 * The age of updated_at is a wall-clock difference, so when the host sleeps and the VM stops, right after waking the clock jumps ahead by the stopped time, and even a live
 * job can read as "old" before the heartbeat (every 2 minutes) writes (the dev us_blank was marked lost at every Mac sleep of about 17 minutes).
 * A job of this process is alive if it is listed here. Jobs of other processes (another tile-server) are still judged by updated_at.
 */
const running = new Map<string, number>()
const runningKey = (jobTable: HoldingJobTable | "basemap_builds", id: string): string => TenantScopedKey(`${jobTable}:${id}`)

/** IDs of the jobs running in this process (for jobTable of the current tenant). */
export const RunningJobIds = (jobTable: HoldingJobTable | "basemap_builds"): string[] => {
    const prefix = TenantScopedKey(`${jobTable}:`)
    return [...running.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length))
}

/** Whether the job is running in this process. */
export const IsJobRunningHere = (jobTable: HoldingJobTable | "basemap_builds", id: string): boolean => running.has(runningKey(jobTable, String(id)))

/** Whether any row counts as a hold (except the row given in except). client is inside the lock. */
const isHeld = async (client: pgClient, layerId: string, table: CacheTableRef, except?: { jobTable: HoldingJobTable; id: string }): Promise<boolean> => {
    for (const jobTable of HOLDING_JOB_TABLES) {
        const skip = except?.jobTable === jobTable ? except.id : null
        // jobTable is one of the fixed names in HOLDING_JOB_TABLES (no user value goes in)
        const row = await First<{ found: number }>(
            `SELECT 1 AS found FROM $T{${jobTable}}
             WHERE layer_id = $1 AND status = 'building' AND held_table = $2 AND held_schema IS NOT DISTINCT FROM $3
               AND ($4::bigint IS NULL OR id <> $4::bigint) LIMIT 1`,
            [layerId, table.name, table.schema, skip], client)
        if (row) { return true }
    }
    return false
}

/** Whether a rebuild (recordLayerBuild) may drop the previous generation: it is kept if a building job holds it. client is inside the lock. */
export const IsCacheTableHeld = (client: pgClient, layerId: string, table: CacheTableRef): Promise<boolean> => isHeld(client, layerId, table)

/**
 * Drops a released (or re-pinned) table if it is no longer an active generation and no other building job holds it (it was left behind by a rebuild).
 * client is inside the transaction that took the `build:{layer_id}` lock.
 */
const dropIfUnheld = async (client: pgClient, layerId: string, table: CacheTableRef, self: { jobTable: HoldingJobTable; id: string }): Promise<void> => {
    const active = await First(
        `SELECT 1 AS found FROM $T{materialized_queries}
         WHERE layer_id = $1 AND status = 'active' AND cache_table_name = $2 AND cache_table_schema IS NOT DISTINCT FROM $3`,
        [layerId, table.name, table.schema], client)
    if (active || await isHeld(client, layerId, table, self)) { return }
    // Not dropped on the spot: GC drops it after a grace period (an old LayerMeta may still read it)
    await ScheduleCacheTableDrops(client, [table])
}

/**
 * Holds the generation cache table that ctx reads. Inside the same lock as a rebuild (finalizeLayerBuild in layer.ts), it checks that the table belongs to the currently active generation
 * before recording. If LayerMeta is older than the rebuild (within LAYER_META_LOCAL_TTL_SECONDS of another process) they disagree, so it returns false
 * and the caller re-reads. When re-holding after a BullMQ retry, the table held before (left behind by a rebuild in between) is released.
 */
const holdCacheTable = async (jobTable: HoldingJobTable, id: string, ctx: TileRenderContext): Promise<boolean> => {
    const client = await GetClient(undefined, true)
    try {
        await LockLayerBuild(client, ctx.layerId)
        const active = await First<{ built_with_login: boolean | null; pg_role: string | null }>(
            `SELECT built_with_login, (SELECT mc.pg_role FROM $T{map_configs} mc WHERE mc.layer_id = $1) AS pg_role FROM $T{materialized_queries}
             WHERE layer_id = $1 AND status = 'active' AND generation = $2 AND cache_table_name = $3 AND cache_table_schema IS NOT DISTINCT FROM $4`,
            [ctx.layerId, ctx.generation, ctx.source.cacheTable, ctx.source.cacheSchema], client)
        if (!active) {
            await client.query("ROLLBACK")
            return false
        }
        // SECURITY (strict mode, privileges): in strict mode, a generation that was not built over a login connection (contents from simple mode, still served until the rebuild queued at startup finishes)
        // must not be copied into anything long-lived (PMTiles, tiles in an external destination). Otherwise, exporting after switching and before the rebuild finishes would leave a PMTiles of the old
        // contents downloadable with GET /pmtiles until the layer is deleted (forgetPmtilesExports at startup runs only once). It passes once the rebuild is done.
        if (GetSqlMode() === "strict" && active.built_with_login !== true) {
            // A layer that cannot be served in strict mode (no role, or no login connection) will never be rebuilt, so it gets the same 403 as tiles
            // (role_required, role_not_configured), thrown by UsesRoleLogin. Telling the user to retry after the rebuild would never succeed.
            UsesRoleLogin(active.pg_role)
            throw new LayerError("rebuild_pending", 409,
                `layer "${ctx.layerId}" has not been rebuilt with the login connection yet (strict mode); run it again after the rebuild`)
        }
        const prev = await First<{ held_table: string | null; held_schema: string | null }>(
            `SELECT held_table, held_schema FROM $T{${jobTable}} WHERE id = $1 AND layer_id = $2 FOR UPDATE`, [id, ctx.layerId], client)
        // The whole layer was deleted (PurgeLayerObjects removed the row)
        if (!prev) { throw new LayerError("not_found", 404, `layer "${ctx.layerId}" not found`) }
        await Query({
            text: `UPDATE $T{${jobTable}} SET held_table = $1, held_schema = $2, updated_at = clock_timestamp() WHERE id = $3`,
            values: [ctx.source.cacheTable, ctx.source.cacheSchema, id],
        }, client)
        if (prev.held_table && (prev.held_table !== ctx.source.cacheTable || prev.held_schema !== ctx.source.cacheSchema)) {
            await dropIfUnheld(client, ctx.layerId, { schema: prev.held_schema, name: prev.held_table }, { jobTable, id })
        }
        await client.query("COMMIT")
        return true
    } catch (e) {
        await _.swallow(() => client.query("ROLLBACK"))
        throw e
    } finally {
        await _.swallow(() => client.end())
    }
}

/**
 * Holds the current generation's table and returns a ctx that reads it. Re-reads every second until LayerMeta catches up (LAYER_META_LOCAL_TTL_SECONDS + 5 seconds).
 * If it does not catch up, a 409 with staleReason. If the layer turns to direct in the meantime, returns that ctx without holding (the caller rejects it).
 */
export const HoldLiveCacheTable = async (
    jobTable: HoldingJobTable, id: string, layerId: string, params: AnyObject, initial: TileRenderContext, staleReason: string,
): Promise<TileRenderContext> => {
    const deadline = Date.now() + (LayerMetaLocalTtlSeconds() + 5) * 1000
    let ctx = initial
    while (ctx.source.strategy === "cache" && !(await holdCacheTable(jobTable, id, ctx))) {
        if (Date.now() > deadline) {
            throw new LayerError(staleReason, 409, `layer "${layerId}" is being rebuilt and its current cache table could not be pinned; run it again`)
        }
        await new Promise(resolve => setTimeout(resolve, 1000))
        ctx = { ...await ResolveRenderContext(layerId, params), statementTimeoutMs: initial.statementTimeoutMs }
    }
    return ctx
}

/**
 * Releases a held table (when a job finishes or stops, and from GC). Under the same lock, removes the hold and drops the table if a rebuild left it behind.
 * A failure is only a warning (GC picks up leftover holds). With layerId, it acts only if the row belongs to that layer (from a job: after a DB switch,
 * it must not release a different row with the same id in the new DB). opts.try takes the build lock without waiting and, if it cannot, returns without releasing (GC picks up the leftover hold).
 */
export const ReleaseHeldTable = async (jobTable: HoldingJobTable, id: string, layerId?: string, opts: { try?: boolean } = {}): Promise<void> => {
    // Borrowing the connection is also inside try (a failure to borrow would throw from the caller's finally and replace the original error or the finished result)
    let client: Awaited<ReturnType<typeof GetClient>> | undefined
    try {
        client = await GetClient(undefined, true)
        const row = await First<{ layer_id: string; held_table: string | null; held_schema: string | null }>(
            `SELECT layer_id, held_table, held_schema FROM $T{${jobTable}} WHERE id = $1 AND ($2::text IS NULL OR layer_id = $2)`, [id, layerId ?? null], client)
        if (!row?.held_table) {
            await client.query("ROLLBACK")
            return
        }
        if (!await LockLayerBuild(client, row.layer_id, { try: opts.try })) {
            await client.query("ROLLBACK")
            return
        }
        const released = await First(
            `UPDATE $T{${jobTable}} SET held_table = NULL, held_schema = NULL WHERE id = $1 AND held_table = $2 RETURNING id`,
            [id, row.held_table], client)
        if (released) { await dropIfUnheld(client, row.layer_id, { schema: row.held_schema, name: row.held_table }, { jobTable, id }) }
        await client.query("COMMIT")
    } catch (e) {
        await _.swallow(async () => { await client?.query("ROLLBACK") })
        console.warn("[HELD_TABLE]", "failed to release a held cache table", jobTable, id, (e as Error)?.message)
    } finally {
        await _.swallow(async () => { await client?.end() })
    }
}
