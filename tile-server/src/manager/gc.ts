import type { Job } from "bullmq"
import _ from "ansuko"
import { Client, CurrentTenant, DEFAULT_TENANT, First, GetSqlMode, IsDbSwitchedError, Query, RollbackAndRelease, Rows } from "kazamap-shared/helpers/db"
import { Get as RedisGet, Set as RedisSet } from "kazamap-shared/helpers/redis"
import { AUTO_LAYER_TAG } from "kazamap-shared/types/tables"
import { CacheSchemaName, DropCacheTables, ScheduleCacheTableDrops } from "./layer_sql"
import { ForgetLayer, LockLayerBuild, PurgeLayerObjects, RebuildLayersForRoleLogin, RefreshLayer, ServableInStrict } from "./layer"
import { GetLayerBuildQueue, GetPmtilesExportQueue, GetTileSeedQueue, LayerBuildJobId, PmtilesExportJobId, TileSeedJobId } from "./queue"
import { HOLDING_JOB_TABLES, HoldingJobTable, IsJobRunningHere, ReleaseHeldTable } from "./held_table"
import { CleanupTileServerErrors } from "./error_report"

/**
 * Periodic task base. The core idea is to design away the need for coordination rather than work hard at it:
 * GC decides what is right or wrong from `materialized_queries.status` alone and never consults Redis.
 */

const STALE_GRACE_INTERVAL = "10 minutes"
const DELETED_GRACE_INTERVAL = "10 minutes"
/** Grace before a row in creation is considered "job gone" (so rows just enqueued, or racing the queue read, are not picked up) */
const LOST_BUILD_GRACE_INTERVAL = "10 minutes"
/** BullMQ states in which a job is considered still alive (waiting, active, delayed, waiting for parent) */
const LIVE_JOB_STATES = ["waiting", "active", "delayed", "prioritized", "waiting-children"]

/**
 * `ttl-refresh-scan` (every 5 minutes). Picks rows with `status='active' AND next_refresh_at <= now()` using
 * `FOR UPDATE SKIP LOCKED`, brings `next_refresh_at` forward in the same transaction, and then asynchronously enqueues a refresh for the layer.
 * The advance is committed first so that the next scan does not pick the same row twice before the build finishes after enqueue
 * (finalizeLayerBuild resets next_refresh_at then). If enqueue or the build fails, the row is simply picked again after the next
 * cache_ttl_seconds period, so no harm is done (there is deliberately no strict retry management for refresh failures).
 */
export const RunTtlRefreshScan = async (): Promise<void> => {
    const batchLimit = _.toNumber(process.env.TTL_REFRESH_SCAN_BATCH_LIMIT) || 100

    const client = await Client(true)
    let targets: { layer_id: string, pg_role: string | null }[] = []
    try {
        const rows = await Query<{ layer_id: string, pg_role: string | null }>({
            text: `
                WITH candidates AS (
                    SELECT mq.id, mq.layer_id, mc.cache_ttl_seconds, mc.pg_role
                    FROM $T{materialized_queries} mq
                    JOIN $T{map_configs} mc ON mc.layer_id = mq.layer_id
                    WHERE mq.status = 'active'
                      AND mq.next_refresh_at IS NOT NULL AND mq.next_refresh_at <= now()
                      AND mc.deleted_at IS NULL
                      AND mc.cache_ttl_seconds IS NOT NULL
                    ORDER BY mq.next_refresh_at
                    LIMIT $1
                    FOR UPDATE OF mq SKIP LOCKED
                )
                UPDATE $T{materialized_queries} mq
                SET next_refresh_at = clock_timestamp() + (candidates.cache_ttl_seconds || ' seconds')::interval
                FROM candidates
                WHERE mq.id = candidates.id
                RETURNING mq.layer_id, candidates.pg_role
            `,
            values: [batchLimit],
        }, client)
        targets = rows ?? []
        await client.query("COMMIT")
    } finally {
        // Nothing to do if already COMMITted (warn only)
        await RollbackAndRelease(client)
    }

    const strict = GetSqlMode() === "strict"
    for (const { layer_id: layerId, pg_role } of targets) {
        // Do not enqueue layers that strict mode may not serve (the rebuild would fail with 403 and set last_build_failed_at every TTL period; same as RenameLegacyCacheTables)
        if (strict && !ServableInStrict(pg_role)) { continue }
        try {
            // Bump cache_buster once the rebuild is done (otherwise ?v= stays the same as generations advance and the previous generation stays immutable)
            await RefreshLayer(layerId, { mode: "async", bump_cache_buster: true })
        } catch (e) {
            // If the connection target was switched, the rest would stop for the same reason, so bail out without recording per row (same for every per-row catch in this file)
            if (IsDbSwitchedError(e)) { throw e }
            console.error("[ttl-refresh-scan]", "failed to enqueue refresh", layerId, e)
        }
    }
}

/**
 * Grace before a job that writes no liveness mark is considered stalled. A running job bumps updated_at every few minutes, separately from progress
 * (StartHeartbeat in held_table.ts). Progress alone used to delete a seed that made none for an hour on heavy tiles.
 */
const LOST_SEED_GRACE_INTERVAL = "1 hour"

/**
 * Removes leftover seed snapshots (seed.ts). Finished or stalled seeds remove their own, so leftovers only come from a process crash:
 * - a name remains on a row that is not building (the removal failed)
 * - building, with no progress written for LOST_SEED_GRACE_INTERVAL and no live BullMQ job (a sync seed has no job). Marked error.
 * An async seed is redone by BullMQ even after a process crash, which drops the previous snapshot and rebuilds.
 */
const dropLostSeedSnapshots = async (): Promise<void> => {
    const rows = await Rows<{ id: string; status: string; snapshot_table: string; snapshot_schema: string | null }>(
        `SELECT id, status, snapshot_table, snapshot_schema FROM $T{tile_seeds}
         WHERE snapshot_table IS NOT NULL AND (status <> 'building' OR updated_at <= now() - interval '${LOST_SEED_GRACE_INTERVAL}')`) ?? []
    for (const row of rows) {
        try {
            if (row.status === "building") {
                // A seed running in this process is alive (guards against a clock jump after sleep; see RunningJobIds in held_table.ts)
                if (IsJobRunningHere("tile_seeds", row.id)) { continue }
                const job = await GetTileSeedQueue().getJob(TileSeedJobId(row.id))
                if (job && LIVE_JOB_STATES.includes(await job.getState())) { continue }
            }
            const client = await Client(true)
            try {
                // Do not DROP on the spot: detach the record and put it in cache_table_drops (no grace; dropScheduledCacheTables removes it next).
                // Tables whose DROP fails (referenced by another role's VIEW: 2BP01 etc.) must not be retried here every period and keep logging errors
                // (retries happen once a day in dropScheduledCacheTables).
                const cleared = await Query<{ id: string }>({
                    text: `UPDATE $T{tile_seeds} SET snapshot_table = NULL, snapshot_schema = NULL,
                               status = CASE WHEN status = 'building' THEN 'error' ELSE status END,
                               error_message = CASE WHEN status = 'building' THEN 'seed stopped making progress (the process may have exited)' ELSE error_message END,
                               updated_at = clock_timestamp()
                           WHERE id = $1 AND snapshot_table = $2 RETURNING id`,
                    values: [row.id, row.snapshot_table],
                }, client)
                if (!_.isEmpty(cleared)) { await ScheduleCacheTableDrops(client, [{ schema: row.snapshot_schema, name: row.snapshot_table }], 0) }
                await client.query("COMMIT")
            } finally {
                await RollbackAndRelease(client)
            }
        } catch (e) {
            if (IsDbSwitchedError(e)) { throw e }
            console.error("[gc-stale-cache-tables]", "failed to drop a seed snapshot", row.snapshot_table, e)
        }
    }
}

/** BullMQ jobs per table for jobs that hold a table (same jobId as in queue.ts) */
const HOLDING_JOBS: Record<HoldingJobTable, (id: string) => Promise<Job | undefined>> = {
    tile_seeds: id => GetTileSeedQueue().getJob(TileSeedJobId(id)),
    pmtiles_exports: id => GetPmtilesExportQueue().getJob(PmtilesExportJobId(id)),
}

/**
 * Releases leftover tables of generations held by seeds and PMTiles exports to external destinations (held_table). Finished or stalled jobs release
 * their own, so leftovers only come from a process crash or a failed release (same conditions as dropLostSeedSnapshots: a name remains on a row
 * that is not building, or building with no progress for LOST_SEED_GRACE_INTERVAL and no live BullMQ job). On release, a table left by a rebuild
 * (no longer active) is dropped (ReleaseHeldTable).
 */
const dropLostHolds = async (): Promise<void> => {
    for (const jobTable of HOLDING_JOB_TABLES) {
        // jobTable is a fixed name from HOLDING_JOB_TABLES
        const rows = await Rows<{ id: string; status: string }>(
            `SELECT id, status FROM $T{${jobTable}}
             WHERE held_table IS NOT NULL AND (status <> 'building' OR updated_at <= now() - interval '${LOST_SEED_GRACE_INTERVAL}')`) ?? []
        for (const row of rows) {
            try {
                if (row.status === "building") {
                    if (IsJobRunningHere(jobTable, row.id)) { continue }
                    const job = await HOLDING_JOBS[jobTable](row.id)
                    if (job && LIVE_JOB_STATES.includes(await job.getState())) { continue }
                    // Mark rows stuck in building as error, then release (so the release does not count them as building holds).
                    // The grace condition is also checked in the UPDATE (rows that progressed after the SELECT above are not marked error; same as markLostJobs).
                    // The row is taken with a FOR UPDATE SKIP LOCKED subquery (if it is held, 0 rows: not released, retried next period).
                    const stopped = await Query<{ id: string }>({
                        text: `UPDATE $T{${jobTable}} SET status = 'error', error_message = 'stopped making progress (the process may have exited)', updated_at = clock_timestamp()
                               WHERE id = (
                                   SELECT id FROM $T{${jobTable}}
                                   WHERE id = $1 AND status = 'building' AND updated_at <= now() - interval '${LOST_SEED_GRACE_INTERVAL}'
                                   FOR UPDATE SKIP LOCKED
                               ) RETURNING id`,
                        values: [row.id],
                    })
                    if (_.isEmpty(stopped)) { continue }
                }
                await ReleaseHeldTable(jobTable, row.id)
            } catch (e) {
                if (IsDbSwitchedError(e)) { throw e }
                console.error("[gc-stale-cache-tables]", "failed to release a held cache table", jobTable, row.id, e)
            }
        }
    }
}

/**
 * Marks as error building job rows that have neither a snapshot nor a hold (a sync seed to LocalFS whose process crashed, a BullMQ stalled failure that skipped the catch,
 * or a failure to enqueue after creating the row). dropLostSeedSnapshots and dropLostHolds only see rows that have a name, so these would stay building forever and
 * the web UI would keep re-reading them every 2 seconds. A running job bumps updated_at every few minutes (StartHeartbeat in held_table.ts), so a row with
 * no bump for LOST_SEED_GRACE_INTERVAL and no live BullMQ job is considered stopped.
 */
const markLostJobs = async (): Promise<void> => {
    for (const jobTable of HOLDING_JOB_TABLES) {
        // jobTable is a fixed name from HOLDING_JOB_TABLES. Rows with a name are handled by the two functions above
        const named = jobTable === "tile_seeds" ? "snapshot_table IS NULL AND held_table IS NULL" : "held_table IS NULL"
        const rows = await Rows<{ id: string }>(
            `SELECT id FROM $T{${jobTable}}
             WHERE status = 'building' AND ${named} AND updated_at <= now() - interval '${LOST_SEED_GRACE_INTERVAL}'`) ?? []
        for (const row of rows) {
            try {
                if (IsJobRunningHere(jobTable, row.id)) { continue }
                const job = await HOLDING_JOBS[jobTable](row.id)
                if (job && LIVE_JOB_STATES.includes(await job.getState())) { continue }
                // The same condition as the SELECT is checked in the UPDATE too. A seed's createSnapshot builds while holding the row FOR UPDATE, so the heartbeat
                // is skipped meanwhile (SKIP LOCKED); checking only id and status used to mark a snapshot seed running over an hour as error.
                // The row is taken with a FOR UPDATE SKIP LOCKED subquery (waiting on the row lock would stall the GC period until that CTAS finished).
                // If it is held, 0 rows and it is left to the next period. When it is taken, the condition is re-evaluated on the latest row (READ COMMITTED), so rows
                // that finished and got updated_at and snapshot_table written drop out.
                await Query({
                    text: `UPDATE $T{${jobTable}} SET status = 'error', error_message = 'stopped making progress (the process may have exited)', updated_at = clock_timestamp()
                           WHERE id = (
                               SELECT id FROM $T{${jobTable}}
                               WHERE id = $1 AND status = 'building' AND ${named} AND updated_at <= now() - interval '${LOST_SEED_GRACE_INTERVAL}'
                               FOR UPDATE SKIP LOCKED
                           )`,
                    values: [row.id],
                })
            } catch (e) {
                if (IsDbSwitchedError(e)) { throw e }
                console.error("[gc-stale-cache-tables]", "failed to check a job", jobTable, row.id, e)
            }
        }
    }
}

/** Number of finished or stalled auto-seed rows kept per layer */
const AUTO_SEED_ROWS_KEEP = 20

/**
 * Deletes finished or stalled rows of automatic seeds (queued on every rebuild), keeping only the newest AUTO_SEED_ROWS_KEEP per layer and per MVT/raster. Layers with a short TTL
 * grew hundreds of rows a day and made the GC scan heavy. Manually requested seeds are not deleted: the api's ledger (layer_seeds) looks them up by job_uid.
 */
const pruneAutoSeedRows = async (): Promise<void> => {
    await Query({
        text: `DELETE FROM $T{tile_seeds} t
               USING (SELECT id, row_number() OVER (PARTITION BY layer_id, raster IS NULL ORDER BY id DESC) AS rn
                      FROM $T{tile_seeds} WHERE auto AND status <> 'building') r
               WHERE t.id = r.id AND r.rn > $1 AND t.snapshot_table IS NULL AND t.held_table IS NULL`,
        values: [AUTO_SEED_ROWS_KEEP],
    })
}

/**
 * Also keeps only that many stalled (error) rows of automatic PMTiles exports. Finished rows are deleted by the next export (pruneAutoExports in pmtiles.ts),
 * but a layer that keeps failing (over the count limit, destination not writable) added one row per rebuild. Manual exports are looked up in the api's ledger, so not deleted.
 * MVT and raster are counted separately.
 */
const pruneAutoExportErrorRows = async (): Promise<void> => {
    await Query({
        text: `DELETE FROM $T{pmtiles_exports} t
               USING (SELECT id, row_number() OVER (PARTITION BY layer_id, raster IS NULL ORDER BY id DESC) AS rn
                      FROM $T{pmtiles_exports} WHERE auto AND status = 'error') r
               WHERE t.id = r.id AND r.rn > $1 AND t.held_table IS NULL`,
        values: [AUTO_SEED_ROWS_KEEP],
    })
}

/** Interval before retrying a cache table that failed to drop */
const FAILED_DROP_RETRY_INTERVAL = "1 day"

/** Upper limit of cache tables past their grace period dropped in one GC run (the rest wait for the next run) */
const SCHEDULED_DROPS_BATCH_LIMIT = 500

/**
 * Drops cache tables whose grace period has passed. A rebuild, a layer deletion or releasing a hold only records the previous generation's table in
 * cache_table_drops, and here, after the grace period (CacheDropGraceSeconds in layer_sql.ts), it is dropped with the owner's role.
 * If the active or in-creation generation, a hold (held_table) or a seed snapshot still points at the same name, the table is not dropped and only the record is detached
 * (a safeguard that should never fire because names are random). Each table is dropped in its own transaction (DropCacheTables does SET LOCAL ROLE).
 * On failure the record is kept and pushed one day ahead for a retry. Previously the record was detached regardless of the reason, so failures such as
 * statement_timeout, a dropped connection or a dependency from another role's VIEW (2BP01) left the table forever. A table that cannot be dropped costs one statement a day.
 */
const dropScheduledCacheTables = async (): Promise<void> => {
    const rows = await Query<{ id: string; table_schema: string | null; table_name: string }>({
        text: `SELECT id, table_schema, table_name FROM $T{cache_table_drops} WHERE drop_after <= now() ORDER BY drop_after LIMIT $1`,
        values: [SCHEDULED_DROPS_BATCH_LIMIT],
    })
    for (const row of rows ?? []) {
        const client = await Client(true)
        try {
            const inUse = await First(
                `SELECT 1 AS found FROM $T{materialized_queries}
                 WHERE status IN ('active', 'building') AND cache_table_name = $1 AND cache_table_schema IS NOT DISTINCT FROM $2
                 UNION ALL
                 SELECT 1 FROM $T{tile_seeds} WHERE status = 'building'
                   AND ((held_table = $1 AND held_schema IS NOT DISTINCT FROM $2) OR (snapshot_table = $1 AND snapshot_schema IS NOT DISTINCT FROM $2))
                 UNION ALL
                 SELECT 1 FROM $T{pmtiles_exports} WHERE status = 'building' AND held_table = $1 AND held_schema IS NOT DISTINCT FROM $2
                 LIMIT 1`,
                [row.table_name, row.table_schema], client)
            if (inUse) {
                console.warn("[gc-stale-cache-tables]", "a cache table scheduled to drop is still in use; kept it", row.table_name)
            } else {
                await DropCacheTables(client, [{ schema: row.table_schema, name: row.table_name }])
            }
            await Query({ text: `DELETE FROM $T{cache_table_drops} WHERE id = $1`, values: [row.id] }, client)
            await client.query("COMMIT")
        } catch (e) {
            if (IsDbSwitchedError(e)) { throw e }
            console.error("[gc-stale-cache-tables]", "failed to drop a scheduled cache table; it will be retried in a day", row.table_name, (e as Error)?.message)
            // Close this transaction first (the UPDATE below uses another connection; if it ran after a failure past the record's DELETE, it would wait on our own row lock)
            await _.swallow(() => client.query("ROLLBACK"))
            await _.swallow(() => Query({
                text: `UPDATE $T{cache_table_drops} SET drop_after = clock_timestamp() + interval '${FAILED_DROP_RETRY_INTERVAL}' WHERE id = $1`,
                values: [row.id],
            }))
        } finally {
            await RollbackAndRelease(client)
        }
    }
}

/**
 * `gc-stale-cache-tables` (every 10 minutes).
 *
 * Key premise: a rebuild (finalizeLayerBuild in layer.ts) creates a new table with a random name and records the previous generation's table in
 * cache_table_drops, to be dropped here (dropScheduledCacheTables) after the grace period. Deleting stale rows
 * does not touch the table itself (cache_table_drops owns it).
 */
export const RunGcStaleCacheTables = async (): Promise<void> => {
    await runGcStaleCacheTables()
    // Count what remains after cleanup and put it in the status (a failure to count does not fail the GC)
    await publishGcBacklog().catch(e => {
        if (IsDbSwitchedError(e)) { throw e }
        console.warn("[gc-stale-cache-tables]", "failed to count the gc backlog", e)
    })
}

const runGcStaleCacheTables = async (): Promise<void> => {
    await markLostBuilds()
    await dropLostSeedSnapshots()
    await dropLostHolds()
    await markLostJobs()
    await pruneAutoSeedRows().catch(e => console.error("[gc-stale-cache-tables]", "failed to prune auto seed rows", e))
    await pruneAutoExportErrorRows().catch(e => console.error("[gc-stale-cache-tables]", "failed to prune auto export rows", e))
    // Error records are deleted after the retention period (90 days from last_at; the api collects every 30 minutes, so they need not stay long here)
    await CleanupTileServerErrors().catch(e => console.error("[gc-stale-cache-tables]", "failed to prune error reports", e))
    await dropScheduledCacheTables()
    // Strict mode: pick up direct layers (and layers that may not be served) that could not be marked because the build lock was unavailable at startup or switchover
    // (otherwise tiles baked in simple mode could be served until the next restart or switchover). Cache rebuilds are not queued (startup only).
    if (GetSqlMode() === "strict") {
        await RebuildLayersForRoleLogin({ marksOnly: true }).catch(e => {
            if (IsDbSwitchedError(e)) { throw e }
            console.error("[gc-stale-cache-tables]", "failed to mark layers for the login connection", e)
        })
    }

    await Query({
        text: `DELETE FROM $T{materialized_queries}
               WHERE status IN ('stale', 'error') AND updated_at <= now() - interval '${STALE_GRACE_INTERVAL}'`,
    })

    // Physically delete soft-deleted map_configs. DELETE /layers/:id already removes the VIEW, cache tables and
    // materialized_queries/pmtiles_exports rows synchronously and immediately, so PurgeLayerObjects here is a safeguard
    // (removes what remains; idempotent).
    // Cache tables are dropped only by their recorded name (the name lives in the materialized_queries row, which the DELETE removed).
    const batchLimit = _.toNumber(process.env.GC_DELETED_LAYERS_BATCH_LIMIT) || 100
    const targets = await Query<{ layer_id: string }>({
        text: `SELECT layer_id FROM $T{map_configs}
               WHERE deleted_at IS NOT NULL AND deleted_at <= now() - interval '${DELETED_GRACE_INTERVAL}'
               LIMIT $1`,
        values: [batchLimit],
    })

    for (const row of targets ?? []) {
        try {
            // Needs a transaction because it drops with SET LOCAL ROLE to the owner. Before removing the row, clean up what remains (cache tables recorded after the DELETE, etc.)
            // with PurgeLayerObjects (once the materialized_queries row is gone the names are lost).
            // Take the build lock before the row (if unavailable, a rebuild is in progress: next time).
            const client = await Client(true)
            let purged = false
            try {
                if (await LockLayerBuild(client, row.layer_id, { try: true })) {
                    await PurgeLayerObjects(client, row.layer_id)
                    await Query({ text: `DELETE FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NOT NULL`, values: [row.layer_id] }, client)
                    await client.query("COMMIT")
                    purged = true
                }
            } finally {
                await RollbackAndRelease(client)
            }
            if (purged) { await ForgetLayer(row.layer_id) }
        } catch (e) {
            if (IsDbSwitchedError(e)) { throw e }
            console.error("[gc-stale-cache-tables]", "failed to purge deleted layer", row.layer_id, e)
        }
    }
}

/** Default days a generated layer goes unread before it is deleted (GC_AUTO_LAYER_IDLE_DAYS) */
const DEFAULT_AUTO_LAYER_IDLE_DAYS = 7

/**
 * `gc-idle-auto-layers` (hourly). Deletes layers tagged `kazamap:auto` (content-hash layers the api's table view creates for maps; they multiply with every filter change)
 * that have not been read for `GC_AUTO_LAYER_IDLE_DAYS` days (last_accessed_at, bumped by tile serving and by reuse via the 409 of POST /layers).
 * Saved layers (`kazamap:map_layer`) have a different tag and are not targeted. A layer with a row in creation waits until creation finishes.
 *
 * They are deleted physically, not softly: reopening the same content recreates a content-hash layer with the same layer_id, so while a soft-deleted row remains
 * (DELETED_GRACE_INTERVAL) the primary key would collide and creation would fail. Each row is locked one at a time with the condition re-checked
 * (if reused via the 409 of POST /layers meanwhile, last_accessed_at has advanced and it drops out), and its objects and row are removed in the same transaction.
 * If it is reopened after deletion, the api just registers it again (POST /tables/:uid/layer).
 */
export const RunGcIdleAutoLayers = async (): Promise<void> => {
    const idleDays = Math.max(1, Math.floor(_.toNumber(process.env.GC_AUTO_LAYER_IDLE_DAYS) || DEFAULT_AUTO_LAYER_IDLE_DAYS))
    const batchLimit = _.toNumber(process.env.GC_AUTO_LAYERS_BATCH_LIMIT) || 100
    const idleCondition = `mc.deleted_at IS NULL AND $1 = ANY(mc.tags)
        AND mc.last_accessed_at <= now() - make_interval(days => $2::int)
        AND NOT EXISTS (SELECT 1 FROM $T{materialized_queries} mq WHERE mq.layer_id = mc.layer_id AND mq.status = 'building')`

    const targets = await Query<{ layer_id: string }>({
        text: `SELECT mc.layer_id FROM $T{map_configs} mc WHERE ${idleCondition} ORDER BY mc.last_accessed_at LIMIT $3`,
        values: [AUTO_LAYER_TAG, idleDays, batchLimit],
    })

    let purged = 0
    for (const { layer_id } of targets ?? []) {
        const client = await Client(true)
        try {
            // Take the build lock before the row (if unavailable, a rebuild is in progress: skip)
            if (!await LockLayerBuild(client, layer_id, { try: true })) { continue }
            const row = await First<{ pg_role: string | null }>(
                `SELECT mc.pg_role FROM $T{map_configs} mc WHERE mc.layer_id = $3 AND ${idleCondition} FOR UPDATE OF mc SKIP LOCKED`,
                [AUTO_LAYER_TAG, idleDays, layer_id], client,
            )
            if (!row) { continue }
            await PurgeLayerObjects(client, layer_id)
            await Query({ text: `DELETE FROM $T{map_configs} WHERE layer_id = $1`, values: [layer_id] }, client)
            await client.query("COMMIT")
            await ForgetLayer(layer_id)
            purged++
        } catch (e) {
            if (IsDbSwitchedError(e)) { throw e }
            console.error("[gc-idle-auto-layers]", "failed to purge an idle layer", layer_id, e)
        } finally {
            // After COMMIT or on continue, just ROLLBACK
            await RollbackAndRelease(client)
        }
    }
    if (purged) { console.info("[gc-idle-auto-layers]", `purged ${purged} layer(s) idle for ${idleDays} day(s)`) }
}

/**
 * Marks as error rows left in creation (status = 'building'). If an async creation job is lost (Redis wiped, or the process crashed mid-run and no retry happens),
 * the row stays building and the layer's building flag stays true forever (the web UI keeps waiting for a low-zoom layer to be created).
 * Only rows without a live job in the queue (LayerBuildJobId) are targeted. A sync creation's building row is invisible until COMMIT, so it is not picked up.
 * Rows marked error are deleted by the DELETE below after the grace period.
 */
const markLostBuilds = async (): Promise<void> => {
    const rows = await Query<{ id: string, layer_id: string, generation: number }>({
        text: `SELECT id, layer_id, generation FROM $T{materialized_queries}
               WHERE status = 'building' AND updated_at <= now() - interval '${LOST_BUILD_GRACE_INTERVAL}'`,
    })
    if (_.isEmpty(rows)) { return }
    const queue = GetLayerBuildQueue()
    for (const row of rows ?? []) {
        try {
            const job = await queue.getJob(LayerBuildJobId(row.layer_id, row.generation, row.id))
            if (job && LIVE_JOB_STATES.includes(await job.getState())) { continue }
            // A lost rebuild that is still serving the previous generation also gets the "previous content" marker (same condition as an async job failure:
            // only when a previous generation is being served and it is older than this one).
            // Split into two statements (same as the failure path of ProcessLayerBuildJob): one statement would hold the lost row's lock and the map_configs row's lock at once,
            // the reverse of the deletion order (map_configs row -> materialized_queries row).
            const lost = await Query<{ id: string }>({
                text: `UPDATE $T{materialized_queries} SET status = 'error', error_message = 'build job lost', updated_at = clock_timestamp()
                       WHERE id = $1 AND status = 'building' RETURNING id`,
                values: [row.id],
            })
            if (_.isEmpty(lost)) { continue }
            await Query({
                text: `UPDATE $T{map_configs} SET last_build_failed_at = clock_timestamp()
                       WHERE layer_id = $1 AND deleted_at IS NULL
                         AND EXISTS (SELECT 1 FROM $T{materialized_queries} a WHERE a.layer_id = $1 AND a.status = 'active' AND a.generation < $2)`,
                values: [row.layer_id, row.generation],
            })
            console.warn("[gc-stale-cache-tables]", "marked a lost build as error", row.layer_id, row.generation)
        } catch (e) {
            if (IsDbSwitchedError(e)) { throw e }
            console.error("[gc-stale-cache-tables]", "failed to check a build job", row.layer_id, e)
        }
    }
}

// ---- Remaining GC work (status) ----

/**
 * Counts of layers, cache tables and things waiting for GC, counted after gc-stale-cache-tables finished (per tenant).
 * `*_due` is what remains past its due time = a sign that GC is not keeping up or keeps failing to delete (should be 0 right after a GC).
 * Generated layers to delete are picked hourly (gc-idle-auto-layers), so they stay in `auto_idle` until the next run.
 */
export interface GcBacklog {
    /** When counted (per GC period; if stale, GC is not running) */
    checked_at: string
    /** How long counting took */
    count_ms: number
    layers: {
        /** Layers not deleted (including generated ones) */
        active: number
        /** Of those, generated (kazamap:auto) */
        auto: number
        /** Of the generated, unread for GC_AUTO_LAYER_IDLE_DAYS days = targets of gc-idle-auto-layers */
        auto_idle: number
        /** Oldest last-read time among auto_idle */
        auto_idle_oldest_accessed_at: string | null
        /** Soft-deleted rows waiting for physical deletion, and how many are past the grace period */
        deleted: number
        deleted_due: number
    }
    /** Rows of materialized_queries (layer generations) */
    generations: {
        active: number
        building: number
        /** stale and error rows, and how many are past the grace period */
        stale: number
        stale_due: number
    }
    /** Scheduled drops (cache_table_drops), how many are past their time, and the time of the oldest one */
    drops: { pending: number, due: number, oldest_due_at: string | null }
    /** Number and size of tables in the dedicated cache schema (including indexes and TOAST) */
    cache_schema: { tables: number, bytes: number }
}

const GC_BACKLOG_KEY_PREFIX = "tile-status:gc:"
/** TTL in Redis (long, so an old count can still be read when GC stops; checked_at shows how old it is) */
const GC_BACKLOG_TTL_SEC = 7 * 24 * 3600

const gcBacklogKey = (tenant: string) => `${GC_BACKLOG_KEY_PREFIX}${tenant}`

const countGcBacklog = async (): Promise<GcBacklog> => {
    const started = Date.now()
    const idleDays = Math.max(1, Math.floor(_.toNumber(process.env.GC_AUTO_LAYER_IDLE_DAYS) || DEFAULT_AUTO_LAYER_IDLE_DAYS))
    const row = await First<Record<string, string | null>>(`
        SELECT
            (SELECT count(*) FROM $T{map_configs} WHERE deleted_at IS NULL) AS layers,
            (SELECT count(*) FROM $T{map_configs} WHERE deleted_at IS NULL AND $1 = ANY(tags)) AS auto,
            (SELECT count(*) FROM $T{map_configs} WHERE deleted_at IS NULL AND $1 = ANY(tags) AND last_accessed_at <= now() - make_interval(days => $2::int)) AS auto_idle,
            (SELECT min(last_accessed_at) FROM $T{map_configs} WHERE deleted_at IS NULL AND $1 = ANY(tags) AND last_accessed_at <= now() - make_interval(days => $2::int)) AS auto_idle_oldest,
            (SELECT count(*) FROM $T{map_configs} WHERE deleted_at IS NOT NULL) AS deleted,
            (SELECT count(*) FROM $T{map_configs} WHERE deleted_at IS NOT NULL AND deleted_at <= now() - interval '${DELETED_GRACE_INTERVAL}') AS deleted_due,
            (SELECT count(*) FROM $T{materialized_queries} WHERE status = 'active') AS gen_active,
            (SELECT count(*) FROM $T{materialized_queries} WHERE status = 'building') AS gen_building,
            (SELECT count(*) FROM $T{materialized_queries} WHERE status IN ('stale', 'error')) AS gen_stale,
            (SELECT count(*) FROM $T{materialized_queries} WHERE status IN ('stale', 'error') AND updated_at <= now() - interval '${STALE_GRACE_INTERVAL}') AS gen_stale_due,
            (SELECT count(*) FROM $T{cache_table_drops}) AS drops,
            (SELECT count(*) FROM $T{cache_table_drops} WHERE drop_after <= now()) AS drops_due,
            (SELECT min(drop_after) FROM $T{cache_table_drops} WHERE drop_after <= now()) AS drops_oldest_due,
            (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = $3 AND c.relkind IN ('r', 'p', 'm')) AS cache_tables,
            (SELECT coalesce(sum(pg_catalog.pg_total_relation_size(c.oid)), 0) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = $3 AND c.relkind IN ('r', 'p', 'm')) AS cache_bytes
    `, [AUTO_LAYER_TAG, idleDays, CacheSchemaName()])
    const n = (k: string): number => _.toNumber(row?.[k]) || 0
    const at = (k: string): string | null => row?.[k] ? new Date(row[k]!).toISOString() : null
    return {
        checked_at: new Date().toISOString(),
        count_ms: Date.now() - started,
        layers: {
            active: n("layers"), auto: n("auto"), auto_idle: n("auto_idle"), auto_idle_oldest_accessed_at: at("auto_idle_oldest"),
            deleted: n("deleted"), deleted_due: n("deleted_due"),
        },
        generations: { active: n("gen_active"), building: n("gen_building"), stale: n("gen_stale"), stale_due: n("gen_stale_due") },
        drops: { pending: n("drops"), due: n("drops_due"), oldest_due_at: at("drops_oldest_due") },
        cache_schema: { tables: n("cache_tables"), bytes: n("cache_bytes") },
    }
}

/** Counts the current tenant's remaining GC work and puts it in Redis (read by each task's status) */
const publishGcBacklog = async (): Promise<void> => {
    await RedisSet(gcBacklogKey(CurrentTenant() ?? DEFAULT_TENANT), await countGcBacklog(), GC_BACKLOG_TTL_SEC)
}

/** The tenant's last counted GC remainder (null if not counted yet) */
export const GcBacklogOf = async (tenant: string): Promise<GcBacklog | null> =>
    await RedisGet(gcBacklogKey(tenant)) as GcBacklog | null
