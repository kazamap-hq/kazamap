import _ from "ansuko"
import pg from "pg"
import { Query, RollbackAndRelease, TryDedicatedClient } from "kazamap-shared/helpers/db"
import { TableRefreshErrorReason, TableRefreshInfo, TableRefreshStatus, TableType } from "kazamap-shared/types/tables"
import { GetTransactionConfig } from "@src/manager/db_guard"

// REFRESH of materialized views, run asynchronously: POST takes an advisory lock, checks privileges and returns 202, and the
// REFRESH continues in the background in the same transaction. GET shows the state (running: pg_locks; result: this process's memory).
//
// SECURITY (privileges, REFRESH execution):
// - Runs on the same path as withUserTable (kazamap_app connection: BEGIN -> GuardTransaction("refresh", MVIEW uid) -> metadata
//   -> set_config('role', effective role, true)). Not READ ONLY. PostgreSQL makes the final privilege decision (42501).
// - Identifiers are the tables_info values (checked to match pg_class by name), quoted with pg.escapeIdentifier.
//   Query uses expandSchema: false, so an MVIEW name containing $T{ etc. is not rewritten.
// - PostgreSQL runs the MVIEW's defining query with the owner's privileges (security-restricted operation). Whether the effective
//   role could read it does not matter (PostgreSQL behavior).
// - The advisory lock is held until the REFRESH transaction ends (only while REFRESH runs). If the API dies,
//   client_connection_check_interval makes PostgreSQL abort it too, and the lock is released.
// When changing: keep the role switch before REFRESH and keep identifiers from tables_info only.

/**
 * Whether an MVIEW can be refreshed (TableRefreshInfo as JSON; NULL for non-MVIEWs). c = pg_class, v.effective_role = effective role.
 * - Privilege: MAINTAIN on PG17 and later; before that, the owner (or a member: pg_has_role USAGE = can inherit privileges).
 *   superuser is true for both. 'MAINTAIN' is an unknown privilege name on PG16 and earlier and raises an error, so CASE skips evaluating it.
 * - CONCURRENTLY: populated, with a valid UNIQUE index on plain columns (no expressions) and no WHERE (PostgreSQL's conditions).
 */
export const REFRESH_INFO_SQL = `
    CASE WHEN c.relkind = 'm' THEN pg_catalog.json_build_object(
        'allowed', COALESCE(CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 170000
                                 THEN pg_catalog.has_table_privilege(v.effective_role, c.oid, 'MAINTAIN')
                                 ELSE pg_catalog.pg_has_role(v.effective_role, c.relowner, 'USAGE') END, false),
        'populated', c.relispopulated,
        'concurrently', c.relispopulated AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_index i
            WHERE i.indrelid = c.oid AND i.indisunique AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL
        )
    ) END`

/** Row returned by REFRESH_TARGET_SQL in the service. */
export interface RefreshTarget {
    uid: string
    table_type: TableType
    table_schema: string
    table_name: string
    /** Exists in pg_class and its name matches tables_info. */
    name_matches: boolean
    refresh: TableRefreshInfo | null
}

/** Default of transaction.refresh.max_concurrent. */
const DEFAULT_MAX_CONCURRENT = 2

/**
 * Borrows a connection (already in BEGIN) from the dedicated REFRESH pool. A REFRESH holds its connection until done
 * (up to transaction.refresh's statement_timeout), so it is kept apart from the shared pool.
 * Returns null without waiting when the dedicated pool is full (the caller answers 429 refresh_busy). The count is per API process
 * (multiplied by the number of API instances). Only POST /tables/:uid/refresh is counted; REFRESH of _live views during edits
 * and imports runs on that operation's connection (and finishes within its timeout).
 */
export const RefreshClient = (): Promise<pg.PoolClient | null> => {
    const configured = GetTransactionConfig("refresh").max_concurrent
    const max = typeof configured === "number" && Number.isFinite(configured) ? Math.floor(configured) : DEFAULT_MAX_CONCURRENT
    return TryDedicatedClient("refresh", max, true)
}

/** How long finished results stay in memory (and can be returned by GET). */
const RESULT_TTL_MS = 10 * 60 * 1000

// MVIEW uid -> state of the REFRESH run by this process. Per API instance and lost on restart (fine, since running is read from pg_locks).
// startedBy: uid of the user who started it. The PostgreSQL failure message is returned only to that user and admins (LocalRefreshStatus).
const statuses = new Map<string, TableRefreshStatus & { finishedAtMs?: number, startedBy?: string | null }>()

const prune = () => {
    const now = Date.now()
    for (const [uid, s] of statuses) {
        if (s.finishedAtMs && now - s.finishedAtMs > RESULT_TTL_MS) { statuses.delete(uid) }
    }
}

/** State when no REFRESH is known. */
export const IDLE_REFRESH_STATUS: TableRefreshStatus = {
    status: "idle", concurrently: null, started_at: null, finished_at: null, reason: null, message: null,
}

/**
 * State held by this process (response shape).
 * SECURITY (information leak): the failure message (PostgreSQL's) is returned only to the user who started it and admins.
 * The defining query runs with the owner's privileges, so the message may contain source table values not shown in the MVIEW
 * (`invalid input syntax for type integer: "..."`, etc.).
 */
export const LocalRefreshStatus = (uid: string, viewer: { uid: string | null, isAdmin: boolean }): TableRefreshStatus | null => {
    prune()
    const s = statuses.get(uid)
    if (!s) { return null }
    const showMessage = viewer.isAdmin || (!!viewer.uid && viewer.uid === s.startedBy)
    return { ..._.omit(s, ["finishedAtMs", "startedBy"]), message: showMessage ? s.message : null } as TableRefreshStatus
}

// SQLSTATE -> failure reason
const PG_ERRORS: Record<string, TableRefreshErrorReason> = {
    "57014": "statement_timeout",
    "55P03": "locked",
    "42501": "permission_denied",
}

const toFailure = (e: unknown): { reason: TableRefreshErrorReason, message: string | null } => {
    const err = _.parseJSON((e as Error)?.message ?? "") as { code?: string, message?: string } | null
    return {
        reason: (err?.code && PG_ERRORS[err.code]) || "refresh_failed",
        message: err?.message ?? (e as Error)?.message ?? null,
    }
}

/**
 * Starts the REFRESH in the background and returns the running state. client must be in BEGIN, hold the
 * GuardTransaction("refresh", uid) lock and have switched roles. This function takes over the client's cleanup
 * (COMMIT / ROLLBACK and release).
 */
export const StartRefresh = (client: pg.PoolClient, target: RefreshTarget, startedBy: string | null): TableRefreshStatus => {
    const concurrently = target.refresh?.concurrently === true
    const running: TableRefreshStatus = {
        ...IDLE_REFRESH_STATUS,
        status: "running",
        concurrently,
        started_at: new Date().toISOString(),
    }
    statuses.set(target.uid, { ...running, startedBy })
    const text = `REFRESH MATERIALIZED VIEW ${concurrently ? "CONCURRENTLY " : ""}${pg.escapeIdentifier(target.table_schema)}.${pg.escapeIdentifier(target.table_name)}`
    void (async () => {
        try {
            await Query({ text, expandSchema: false }, client)
            await Query({ text: "COMMIT" }, client)
            statuses.set(target.uid, { ...running, startedBy, status: "succeeded", finished_at: new Date().toISOString(), finishedAtMs: Date.now() })
        } catch (e) {
            const failure = toFailure(e)
            console.warn("[TABLES_REFRESH]", target.uid, failure.reason, failure.message)
            statuses.set(target.uid, { ...running, startedBy, status: "failed", ...failure, finished_at: new Date().toISOString(), finishedAtMs: Date.now() })
        } finally {
            // Nothing to do after COMMIT (only a warning). On failure, ROLLBACK; if that fails too, the connection is discarded.
            await RollbackAndRelease(client)
        }
    })()
    return running
}
