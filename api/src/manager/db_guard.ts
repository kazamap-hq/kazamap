import _ from "ansuko"
import { AdvisoryLockClass, ExtendQueryTimeout, First, pgClient } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig, TransactionTimeouts } from "kazamap-shared/types/setup"

// Common guard for the transactions kazamap issues.
// An advisory lock prevents double runs, and SET LOCAL-style timeouts and application_name are set.
// PG releases the lock and restores the timeouts when the transaction ends (no long-held locks).

/**
 * Second argument of the advisory lock (operation kind). New operations are added here.
 * null takes no lock (reading the grid and the like: read-only operations need no protection from double runs).
 * "per_target" locks per target (second argument = hashtext('<operation>:<target>')); pass the target to GuardTransaction.
 */
const LOCK_OPERATIONS = {
    scan: 1,
    // Editing table metadata in tables_info (PUT /tables/:uid). It writes tables_info, so it shares the scan lock to serialize with it
    // (otherwise an edit could copy an old live row and INSERT it, undoing structure changes the scan recorded)
    meta: 1,
    rows: null,
    // Saving direct edits in the grid. Uses optimistic locking, so no advisory lock
    edit: null,
    // Running the query tab. Read-only under READ ONLY, so no lock
    query: null,
    // REFRESH of a materialized view. hashtext('refresh:<table_uid>') per materialized view.
    // If the hash collides with another operation's number or another view, the concurrent one just gets 409
    refresh: "per_target",
    // Writing an import. PG's locks serialize CREATE TABLE of the same name (the later one gets 42P07), so no advisory lock.
    // The final tables_info scan takes the "scan" lock again in the same transaction
    ingest: null,
    // Adding a geometry to an imported table later. hashtext('geometry:<table_uid>') per table.
    // PG's locks serialize ALTER TABLE, but the second one would wait for the first UPDATE and then fail on the same column name,
    // so it gets 409 up front
    geometry: "per_target",
    // Queuing one run of a schedule. hashtext('schedule_run:<schedule_uid>') per schedule, so no other process (the worker's cron
    // or "run now") gets between checking that the previous run finished and the INSERT into imports
    schedule_run: "per_target",
    // Updating or deleting a saved layer. hashtext('layer:<layer_uid>') per layer, so no other save of the same layer gets between
    // the optimistic lock check (base_created_at) and the version INSERT (409 busy if not taken)
    layer: "per_target",
    // Updating or deleting a map. hashtext('map:<map_uid>') per map. As with layers, no other save of the same map gets between
    // the optimistic lock check and the version INSERT (409 busy if not taken)
    map: "per_target",
    // Layer stats for classified styling and the column list. Read-only under READ ONLY, so no lock
    stats: null,
    // Data export. Read-only under READ ONLY, so no lock
    export: null,
} as const satisfies Record<string, number | "per_target" | null>
export type GuardOperation = keyof typeof LOCK_OPERATIONS

const DEFAULT_TIMEOUTS: Record<GuardOperation, Required<TransactionTimeouts>> = {
    // A scan reads the whole catalog, so it gets more time
    scan: {
        statement_timeout: "120s",
        lock_timeout: "3s",
        idle_in_transaction_session_timeout: "60s",
        client_connection_check_interval: "5s",
    },
    // A metadata edit only reads one row of tables_info and adds one
    meta: {
        statement_timeout: "5s",
        lock_timeout: "1s",
        idle_in_transaction_session_timeout: "10s",
        client_connection_check_interval: "5s",
    },
    // Fetching one grid block (100 rows) is kept short. Large views stop here
    rows: {
        statement_timeout: "10s",
        lock_timeout: "1s",
        idle_in_transaction_session_timeout: "15s",
        client_connection_check_interval: "5s",
    },
    // Saving direct edits (up to ROWS_EDIT_MAX_CHANGES INSERT / UPDATE / DELETE). lock_timeout is short so kazamap's UPDATE does not
    // keep waiting on row locks held by the user's own applications
    edit: {
        statement_timeout: "10s",
        lock_timeout: "1s",
        idle_in_transaction_session_timeout: "15s",
        client_connection_check_interval: "5s",
    },
    // Query tab (the user's SQL). Allows heavier queries than a grid block, so longer. Prevents runaways; not a privilege boundary
    query: {
        statement_timeout: "30s",
        lock_timeout: "1s",
        idle_in_transaction_session_timeout: "15s",
        client_connection_check_interval: "5s",
    },
    // REFRESH of a materialized view. It runs asynchronously, so statement_timeout is long. REFRESH takes ACCESS EXCLUSIVE on the view
    // (EXCLUSIVE with CONCURRENTLY), so lock_timeout is short to avoid waiting on the user's applications.
    // REFRESH is one statement, so idle practically never applies
    refresh: {
        statement_timeout: "30min",
        lock_timeout: "5s",
        idle_in_transaction_session_timeout: "60s",
        client_connection_check_interval: "5s",
    },
    // Import. COPY, indexes and creating _live can each take long (a 1 GB COPY and so on), so long.
    // Reading and converting with DuckDB finishes before the transaction opens, so there is hardly any idle time between statements.
    // lock_timeout is short to avoid waiting on locks of the destination schema or the catalog
    ingest: {
        statement_timeout: "60min",
        lock_timeout: "5s",
        idle_in_transaction_session_timeout: "60s",
        client_connection_check_interval: "5s",
    },
    // Adding a geometry later (ALTER TABLE -> UPDATE of every row -> index -> rebuilding _live for append). One statement can take long,
    // as with import. ALTER TABLE takes ACCESS EXCLUSIVE on the table, so lock_timeout is short to avoid waiting on the user's applications
    geometry: {
        statement_timeout: "60min",
        lock_timeout: "5s",
        idle_in_transaction_session_timeout: "60s",
        client_connection_check_interval: "5s",
    },
    // Queuing one run of a schedule (reads a few rows and adds one)
    schedule_run: {
        statement_timeout: "10s",
        lock_timeout: "1s",
        idle_in_transaction_session_timeout: "15s",
        client_connection_check_interval: "5s",
    },
    // Updating or deleting a saved layer (adds one row to map_layers). It INSERTs the version, calls tile-server and COMMITs on success
    // (ROLLBACK on failure, so map_layers and tile-server stay in step), so the transaction is idle while waiting for tile-server.
    // A query layer switched to cache rebuilds its cache table inside the PATCH, so idle is long
    layer: {
        statement_timeout: "10s",
        lock_timeout: "1s",
        idle_in_transaction_session_timeout: "10min",
        client_connection_check_interval: "5s",
    },
    // Updating or deleting a map (adds one row to maps; does not call tile-server)
    map: {
        statement_timeout: "5s",
        lock_timeout: "1s",
        idle_in_transaction_session_timeout: "10s",
        client_connection_check_interval: "5s",
    },
    // Layer stats for classified styling. Aggregates over the layer's SQL, so heavy ones give up after 5 seconds
    // (large tables are thinned with TABLESAMPLE)
    stats: {
        statement_timeout: "5s",
        lock_timeout: "1s",
        idle_in_transaction_session_timeout: "10s",
        client_connection_check_interval: "5s",
    },
    // Data export. No timeout by default (0); it is stopped by cancelling the job (pg_cancel_backend).
    // COPY reads everything in one statement, so idle can be short. lock_timeout is short to avoid waiting on ACCESS EXCLUSIVE
    // (ALTER and the like) from the user's applications
    export: {
        statement_timeout: "0",
        lock_timeout: "10s",
        idle_in_transaction_session_timeout: "60s",
        client_connection_check_interval: "5s",
    },
}

/** Timeouts for operation: the defaults, overridden by transaction.<operation> in app.yaml */
export const GetTransactionConfig = <K extends GuardOperation>(operation: K) => {
    const config = (GetConfig<AppConfig>("app") || {}).transaction
    return {
        ...DEFAULT_TIMEOUTS[operation],
        ..._.pickBy(config?.[operation] ?? {}, v => !_.isNil(v)),
    } as Required<TransactionTimeouts> & NonNullable<NonNullable<AppConfig["transaction"]>[K]>
}

// SECURITY (SQL): SET LOCAL does not accept bind parameters, so values are set with set_config(name, value, true)
// (is_local = true is the same as SET LOCAL). Every value is passed as $n; no SQL is built from strings.
// When changing: keep passing values as parameters.
// client_connection_check_interval does not exist in PG13 and earlier, where set_config would fail, so CASE skips evaluating it.
// application_name is 'kazamap:<operation>:<user_uid>' (a way to tell sessions apart in pg_stat_activity).
const GUARD_SQL = `
SELECT
    pg_catalog.set_config('statement_timeout', $3, true) IS NOT NULL                         AS statement_timeout,
    pg_catalog.set_config('lock_timeout', $4, true) IS NOT NULL                              AS lock_timeout,
    pg_catalog.set_config('idle_in_transaction_session_timeout', $5, true) IS NOT NULL       AS idle_timeout,
    CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 140000
         THEN pg_catalog.set_config('client_connection_check_interval', $6, true) END IS NOT NULL AS check_interval,
    pg_catalog.set_config('application_name', $7, true) IS NOT NULL                          AS application_name,
    CASE WHEN $2::int IS NULL AND $9::text IS NULL THEN true
         ELSE pg_catalog.pg_try_advisory_xact_lock(COALESCE($1::int, pg_catalog.hashtext($8::text)), COALESCE($2::int, pg_catalog.hashtext($9::text))) END AS locked
`

/**
 * First argument (NULL when not configured, then hashtext(<namespace>) in SQL) and the source of that hashtext.
 * Several kazamap instances on the same database do not collide.
 */
const lockClassParams = AdvisoryLockClass

/** Second argument: [number, string to hashtext in SQL] (one of the two; both null means no lock) */
const lockObject = (operation: GuardOperation, target: string | undefined): [number | null, string | null] => {
    const op = LOCK_OPERATIONS[operation]
    if (op !== "per_target") { return [op, null] }
    if (!target) { throw new Error(`advisory lock target is required for ${operation}`) }
    return [null, `${operation}:${target}`]
}

/**
 * Applies the guard to a client already in BEGIN. Returns false if the lock could not be taken (the caller ROLLBACKs and returns 409).
 * Always true for operations that take no lock (null in LOCK_OPERATIONS).
 * While this connection is borrowed, the client-side query_timeout is also extended to statement_timeout plus a margin (ExtendQueryTimeout).
 * lock: false sets only the timeouts and application_name, with no lock (strict mode's login connection: the kazamap_app connection of
 * the same operation already holds the lock, so taking it again would collide with itself).
 */
export const GuardTransaction = async (
    client: pgClient, operation: GuardOperation, userUid: string | undefined, target?: string, { lock = true }: { lock?: boolean } = {},
): Promise<boolean> => {
    const tx = GetTransactionConfig(operation)
    const [lockClass, namespace] = lockClassParams()
    const [objectId, objectKey] = lock ? lockObject(operation, target) : [null, null]
    const row = await First<{ locked: boolean }>(GUARD_SQL, [
        lockClass,
        objectId,
        String(tx.statement_timeout),
        String(tx.lock_timeout),
        String(tx.idle_in_transaction_session_timeout),
        String(tx.client_connection_check_interval),
        `kazamap:${operation}:${userUid ?? "-"}`,
        namespace,
        objectKey,
    ], client)
    // So node-pg's query_timeout does not cut in first when statement_timeout is longer than in db.yaml
    ExtendQueryTimeout(client, tx.statement_timeout)
    return row?.locked === true
}

// Whether a GuardTransaction lock is held right now (by any session). A two-argument advisory lock appears in pg_locks with
// classid = first argument, objid = second argument (both oid, so negative values have 2^32 added) and objsubid = 2.
// Anyone can read pg_locks (it only looks, without taking the lock)
const LOCK_HELD_SQL = `
SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks l
    WHERE l.locktype = 'advisory' AND l.objsubid = 2 AND l.granted
      AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
      AND l.classid = (COALESCE($1::int, pg_catalog.hashtext($2::text))::int8 & 4294967295)::oid
      AND l.objid = (COALESCE($3::int, pg_catalog.hashtext($4::text))::int8 & 4294967295)::oid
) AS held
`

/** Whether the lock of GuardTransaction(operation, target) is held (it is running). Always false for operations that take no lock */
export const IsGuardLockHeld = async (operation: GuardOperation, target?: string, client?: pgClient): Promise<boolean> => {
    const [objectId, objectKey] = lockObject(operation, target)
    if (objectId === null && objectKey === null) { return false }
    const [lockClass, namespace] = lockClassParams()
    const row = await First<{ held: boolean }>(LOCK_HELD_SQL, [lockClass, namespace, objectId, objectKey], client)
    return row?.held === true
}
