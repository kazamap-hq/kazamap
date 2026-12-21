import { RequestEvent } from "@src/app"
import { ResponseApiError, ResponseData } from "@src/manager/api_gateway"
import { GuardOperation, GuardTransaction } from "@src/manager/db_guard"
import { QueryRunError, ToQueryError } from "@src/manager/query_run"
import { TableLayerError } from "@src/manager/table_layer"
import { PostgisSchema } from "@src/manager/pg_type"
import { Client, GetSqlMode, MarkClientBroken, pgClient, Query, RoleClient, RollbackAndRelease, Rows, UseSearchPath } from "kazamap-shared/helpers/db"
import { RoleMissingFor } from "@src/manager/role_conn"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"
import { ACCESS_ROLES, QueryErrorReason, SQL_WRITE_ROLES, SqlAccess, SqlWriteAccess } from "kazamap-shared/types/queries"
import pg from "pg"
import _ from "ansuko"

// Transactions that run the user's SQL (shared by the query tab, query layers and data export).
// Who may run SQL (sql_access) and write SQL (sql_write_access) is decided here too.

/** sql_access in app.yaml. The API roles allowed for each value are ACCESS_ROLES. none hides the query tab (a feature flag) */
export const SqlAccessSetting = (): SqlAccess => {
    const v = (GetConfig<AppConfig>("app") || {}).sql_access
    return v && Object.hasOwn(ACCESS_ROLES, v) ? v : "user"
}

export const CanUseSql = (event: RequestEvent) => ACCESS_ROLES[SqlAccessSetting()].includes(event.userInfo?.user?.role ?? "guest")

/** Unknown value already reported (so the same one is not logged on every reload) */
let warnedSqlWriteAccess: unknown = undefined

/**
 * sql_write_access in app.yaml. admin when omitted.
 * SECURITY (authorization): an unknown value becomes none and is logged with [CONFIG] (fails closed, so a typo meant to close writes
 * never leaves them open). Setup and system settings (CheckAppConfig) reject unknown values with an error.
 */
export const SqlWriteAccessSetting = (): SqlWriteAccess => {
    const v = (GetConfig<AppConfig>("app") || {}).sql_write_access
    if (_.isNil(v)) { return "admin" }
    if (typeof v === "string" && Object.hasOwn(SQL_WRITE_ROLES, v)) { return v as SqlWriteAccess }
    if (!_.isEqual(warnedSqlWriteAccess, v)) {
        warnedSqlWriteAccess = v
        console.error("[CONFIG]", `app.yaml: unknown sql_write_access ${JSON.stringify(v)}; writes from the query tab are disabled. Use none or admin.`)
    }
    return "none"
}

/**
 * Whether the query tab may run writes (user SQL is otherwise read-only). Requires: simple mode (strict mode is always read-only),
 * access to the query tab, sql_write_access other than none, and either the sql_write_access role (admin) or a user an admin allowed
 * (sql_write in users).
 * SECURITY (authorization): user.sqlWrite is the value RefreshUserRole re-read from users_live (for API keys, the value AuthGateway took
 * from the key's owner). none closes writes even for allowed users (SQL_WRITE_ROLES.none is empty, so the allowance is also stopped by
 * access). API key requests also need the key itself to allow writes (apiKeySqlWrite), even for an admin's key.
 * When changing: keep strict mode, none and the API key check ahead of the role and allowance checks.
 */
export const CanWriteSql = (event: RequestEvent) => {
    if (GetSqlMode() === "strict" || !CanUseSql(event)) { return false }
    const access = SqlWriteAccessSetting()
    if (access === "none") { return false }
    const user = event.userInfo?.user
    if (user?.isApi && user.apiKeySqlWrite !== true) { return false }
    return SQL_WRITE_ROLES[access].includes(user?.role ?? "guest") || user?.sqlWrite === true
}

/** Error response (position differs per service) */
export const QueryErrorResponse = (position: string, reason: QueryErrorReason, statusCode: number, message?: string, detail?: unknown): ResponseData =>
    ({ ...ResponseApiError({ position, reason, message, detail }), statusCode })

/**
 * Borrows a connection for the user's SQL and runs the start of the transaction (READ ONLY, guard, search_path, role switch).
 * Used by WithQueryTransaction and by data export of query results and query layers. The rules are in WithQueryTransaction's SECURITY note.
 * Returns a reason when no connection can be had (strict mode with no role, or no connection settings for it).
 * The caller must RollbackAndRelease the returned connection.
 */
export const BeginUserSqlTransaction = async (
    pgRole: string | null, userUid: string | undefined, operation: Extract<GuardOperation, "query" | "stats" | "export">, searchPath: string[] | null,
    { write = false }: { write?: boolean } = {},
): Promise<{ client: pg.PoolClient, postgis: string | null } | { reason: "role_required" | "sql_role_not_configured" }> => {
    const strict = GetSqlMode() === "strict"
    let client: pg.PoolClient
    if (strict) {
        // No current role: role_required (the user picks one). A role without connection settings: sql_role_not_configured (admin's setup)
        if (!pgRole) { return { reason: "role_required" } }
        const roleClient = await RoleClient(pgRole, true)
        if (!roleClient) { return { reason: "sql_role_not_configured" } }
        client = roleClient
    } else {
        client = await Client(true)
    }
    try {
        if (!write) { await Query({ text: "SET TRANSACTION READ ONLY" }, client) }
        await GuardTransaction(client, operation, userUid)
        if (!strict || searchPath) { await UseSearchPath(client, searchPath) }
        if (!strict && pgRole) {
            await Rows("SELECT pg_catalog.set_config('role', $1, true)", [pgRole], client)
        }
        return { client, postgis: await PostgisSchema(client) }
    } catch (e) {
        await RollbackAndRelease(client)
        throw e
    }
}

/**
 * One transaction that runs the user's SQL (always ROLLBACK, unless write).
 *
 * SECURITY (SQL sandbox, role switching): the path user SQL takes.
 * - sql_access (app.yaml) limits the API roles (403 forbidden).
 * - Simple mode: on kazamap's connection (kazamap_app): BEGIN -> SET TRANSACTION READ ONLY -> GuardTransaction("query") (timeouts,
 *   application_name) -> the user's search_path (Client() puts kazamap's system schema first, so without this the user's
 *   `SELECT * FROM users` would hit kazamap's table) -> set_config('role', pg_role, true) (= SET LOCAL ROLE).
 *   pg_role is not a boundary here (user SQL can RESET ROLE). Effective privileges equal kazamap_app's, by design.
 * - Strict mode: on the pg_role's login connection from roles in db.yaml: BEGIN -> READ ONLY -> guard. The role is not switched
 *   (nothing can go beyond the role it logged in as). Users with no pg_role or no connection settings get 403 (never falls back to simple mode).
 * - READ ONLY prevents writes (runaway or mistaken statements); it is not a privilege boundary.
 * - SECURITY (search_path): with searchPath (the order the user chose or the one saved with the layer, already validated by
 *   NormalizeSearchPath), UseSearchPath binds it as a set_config value. With null, simple mode uses the connection default
 *   (SET LOCAL search_path TO DEFAULT) and strict mode keeps the login connection's default. Schemas where others can CREATE are not
 *   blocked (the web UI warns).
 * - SECURITY (writes): write skips READ ONLY and COMMITs once fn returns a response (errors still ROLLBACK). Only allowed with CanWriteSql
 *   (403 in strict mode). A committed connection is discarded instead of going back to the pool, so session state the user's SQL left
 *   after COMMIT (PREPARE, temp tables, WITH HOLD cursors, LISTEN, ...) never reaches the next user (RESET ALL in RollbackAndRelease does
 *   not clear it).
 * When changing: keep the no-fallback rule in strict mode and MarkClientBroken before COMMIT.
 */
export const WithQueryTransaction = async (
    event: RequestEvent,
    position: string,
    fn: (client: pgClient, postgis: string | null) => Promise<ResponseData>,
    /** Guard operation (timeouts). Default is query for the query tab; layer stats use stats */
    operation: Extract<GuardOperation, "query" | "stats"> = "query",
    /** search_path for the user's SQL (passed through NormalizeSearchPath). null is the connection default */
    searchPath: string[] | null = null,
    { write = false }: { write?: boolean } = {},
): Promise<ResponseData> => {
    if (!CanUseSql(event) || (write && !CanWriteSql(event))) { return QueryErrorResponse(position, "forbidden", 403) }
    // A regular user who has not chosen a role does not run as the connection role, even in simple mode
    // (no role in strict mode is handled by BeginUserSqlTransaction below)
    if (RoleMissingFor(event.userInfo?.user)) { return QueryErrorResponse(position, "role_required", 403) }
    const begun = await BeginUserSqlTransaction(event.userInfo?.user?.pgRole ?? null, event.userInfo?.user?.uid, operation, searchPath, { write })
    if ("reason" in begun) { return QueryErrorResponse(position, begun.reason, 403) }
    const { client, postgis } = begun
    try {
        const res = await fn(client, postgis)
        if (write) {
            MarkClientBroken(client)
            // Deferred constraints and the like fail at COMMIT (the position does not map to the user's SQL, so null)
            await Query({ text: "COMMIT" }, client).catch(e => {
                throw ToQueryError(e, { text: "", offset: 0, ordered: null, kind: "write", stmtType: null, selectInto: false, effect: "commit" }, 0)
            })
        }
        return res
    } catch (e) {
        if (e instanceof QueryRunError) {
            return QueryErrorResponse(position, e.reason, e.statusCode, e.pgMessage, e.detail)
        }
        if (e instanceof TableLayerError) {
            return QueryErrorResponse(position, e.reason as QueryErrorReason, e.statusCode)
        }
        throw e
    } finally {
        await RollbackAndRelease(client)
    }
}
