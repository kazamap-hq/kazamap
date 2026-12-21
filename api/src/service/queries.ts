import { RequestEvent, RequestParams } from "@src/app"
import { ResponseData, ResponseJson } from "@src/manager/api_gateway"
import { CheckUserSqlSyntax, NeedsRescan, ParseLimit, SQL_PARSER_PG_MAJOR, ParseOffset, ParseSort, QueryRunError, RunUserQuery, RunUserWrite, SplitUserSql, UserStatement } from "@src/manager/query_run"
import { ScanAfterWrite } from "@src/manager/ingest/write"
import { CanUseSql, CanWriteSql, QueryErrorResponse, SqlAccessSetting, SqlWriteAccessSetting, WithQueryTransaction } from "@src/manager/query_tx"
import { ServiceDef } from "@src/router"
import { Client, First, GetSqlMode, HasRoleConnection, NormalizeSearchPath, pgClient, Query, RoleConnectionUser, RollbackAndRelease, Rows, ValidConfig } from "kazamap-shared/helpers/db"
import { RoleMissingFor } from "@src/manager/role_conn"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { PostgisManualEntryOf } from "kazamap-shared/helpers/postgis_manual"
import { AnyObject, DBOptions } from "kazamap-shared/types"
import {
    QUERY_LAYER_NAME_MAX_LENGTH, QUERY_LIMIT_DEFAULT, QUERY_LIMIT_MAX, QUERY_LIMIT_MIN, QUERY_SQL_MAX_LENGTH,
    QueryErrorReason, QueryLayer, QueryParseResult, QuerySchema, QuerySchemas, QuerySettings, QueryWriteResult,
} from "kazamap-shared/types/queries"
import { Layer } from "kazamap-shared/types/layers"
import { QueryCatalog, QueryCatalogFunction, QueryCatalogSignature, QueryCatalogTable } from "kazamap-shared/types/query_catalog"
import _ from "ansuko"
import { CreateMapLayer, CreateQueryTiles, ListMapLayers } from "./layers"
import { SystemSchemas } from "./system"
import { VISIBLE_TABLES_SQL } from "./tables"

// Query tab endpoints (simple / strict mode and the minimal safeguards for user SQL).
//   GET  /queries/settings  whether it can be used, whether the connection role is a superuser, the row limit range
//   GET  /queries/schemas   schemas selectable for search_path and the default search_path
//   GET  /queries/catalog   completion candidates for the SQL editor (tables and columns visible to the effective role, PostGIS functions)
//   POST /queries/run       runs the user's SQL in one go up to the row limit (not materialized)
//   POST /queries/parse     checks syntax only (no execution; before confirming a write)
//   POST /queries/layer     saves the query as a named layer (map_layers + tile-server)
//   POST /queries/tiles     an unsaved, ad-hoc query layer that draws all results on the map (tile-server direct, kazamap:auto)
//   GET  /queries/layers    list of the caller's saved layers (to overlay existing layers on the map)
// The two layer endpoints are legacy paths now served by saved layers (service/layers.ts); response shapes are unchanged.
// The transaction for user SQL (WithQueryTransaction) is in manager/query_tx.ts (shared with query layers).

const queryError = (reason: QueryErrorReason, statusCode: number, message?: string, detail?: unknown): ResponseData =>
    QueryErrorResponse("QUERIES", reason, statusCode, message, detail)

const canUseSql = CanUseSql
const sqlAccess = SqlAccessSetting
const withQueryTransaction = (
    event: RequestEvent, fn: (client: pgClient, postgis: string | null) => Promise<ResponseData>, searchPath: string[] | null = null, write = false,
) => WithQueryTransaction(event, "QUERIES", fn, "query", searchPath, { write })

/** Saved layer -> response shape of POST /queries/layer and GET /queries/layers */
const toQueryLayer = (l: Layer): QueryLayer => ({
    uid: l.uid,
    name: l.name,
    layer_id: l.layer_id,
    tile_url: l.tile_url,
    source_layer: l.source_layer,
    geom_column: l.geom_column,
    srid: l.srid,
})

/** Splits the body SQL into one statement (a 400 is returned as a response) */
const splitOr400 = async (sql: unknown, allowWrite = false): Promise<UserStatement | ResponseData> => {
    try {
        return await SplitUserSql(sql, { allowWrite })
    } catch (e) {
        if (e instanceof QueryRunError) { return queryError(e.reason, e.statusCode, e.pgMessage, e.detail) }
        throw e
    }
}
const isStatement = (v: UserStatement | ResponseData): v is UserStatement => typeof (v as UserStatement).text === "string"

/**
 * Scan after a write statement (DDL, GRANT and the like can change a table's shape or visibility). The write is already committed,
 * so this runs in a separate kazamap_app transaction. A failure does not undo the write (returns false; a rescan via GET /tables picks it up).
 */
const rescanAfterWrite = async (event: RequestEvent): Promise<boolean> => {
    const user = event.userInfo?.user
    const client = await Client(true)
    try {
        await ScanAfterWrite(client, user?.pgRole ?? null, user?.uid ?? null)
        await Query({ text: "COMMIT" }, client)
        return true
    } catch (e) {
        console.warn("[QUERIES]", "scan after the write failed; rescan the tables", (e as Error)?.message)
        return false
    } finally {
        await RollbackAndRelease(client)
    }
}

/** PostgreSQL major version of the database (cached once read; the connection can change but the version rarely does. POST /queries/parse) */
let dbMajor: number | null = null
const DbMajor = async (): Promise<number> => {
    if (dbMajor === null) {
        const v = Number((await First<{ v: string }>("SELECT pg_catalog.current_setting('server_version_num') AS v"))?.v ?? 0)
        if (v > 0) { dbMajor = Math.floor(v / 10000) }
        return Math.floor(v / 10000)
    }
    return dbMajor
}

// Whether the connection role is a superuser (for the warning). $1 = role name (session_user when null)
const SUPERUSER_SQL = `
SELECT r.rolname, r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = COALESCE($1::text, session_user)`

/**
 * Schemas selectable for search_path: those where the effective role (current_user, inside WithQueryTransaction) has USAGE.
 * $1 = kazamap's system schemas to exclude (so `users` and the like in user SQL never point at kazamap's tables).
 * - public_create: PUBLIC has CREATE
 * - others_can_create: someone other than the effective role can CREATE (owner, grantees, including PUBLIC). Superusers and the
 *   database owner (pg_database_owner, the owner of public since PG 15) are not counted: they can do anything or administer the
 *   database, and counting them would always flag public. A granted group is counted even if the effective role is a member,
 *   since other members can CREATE.
 * SECURITY (search_path hijacking): such schemas stay selectable (reference data and shared schemas should be listable);
 * the web UI shows a warning instead.
 */
const SCHEMAS_SQL = `
WITH me AS (
    SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
    UNION ALL
    SELECT r.oid FROM pg_catalog.pg_roles r
    WHERE r.rolsuper OR r.rolname = 'pg_database_owner'
       OR r.oid = (SELECT d.datdba FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
)
SELECT n.nspname AS name,
       EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
               WHERE a.privilege_type = 'CREATE' AND a.grantee = 0) AS public_create,
       n.nspowner NOT IN (SELECT oid FROM me)
       OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
                  WHERE a.privilege_type = 'CREATE' AND a.grantee NOT IN (SELECT oid FROM me)) AS others_can_create
FROM pg_catalog.pg_namespace n
WHERE pg_catalog.has_schema_privilege(n.oid, 'USAGE')
  AND n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
  AND n.nspname <> 'information_schema'
  AND n.nspname <> ALL($1::text[])
ORDER BY n.nspname`

/** Extensions whose functions are completion candidates (postgis_tiger_geocoder is excluded) */
const CATALOG_EXTENSIONS = ["postgis", "postgis_raster", "postgis_topology", "postgis_sfcgal"]

/**
 * Tables and columns for completion. $1 = effective role (null means current_user = kazamap_app).
 *
 * SECURITY (visibility, completion candidates): never list names the role cannot see.
 * - Tables come straight from VISIBLE_TABLES_SQL (the same check as GET /tables)
 * - Columns come from tables_info.columns. If the table still exists (same oid, name and schema), only columns that exist with the
 *   same name in the current catalog and pass has_column_privilege(SELECT) are kept, so column names do not stay visible after a
 *   REVOKE until the next rescan (the same idea as in VISIBLE_TABLES_SQL). If the table is gone, the snapshot is used as is.
 *   The scan-time read_roles per column (columns[].read_roles) are not used: rows that pass VISIBLE_TABLES_SQL are superuser or
 *   match the table's read_roles, and PG column-level GRANTs only add (table-level SELECT reads every column), so column
 *   read_roles cannot narrow anything further.
 * - Functions and operators are qualified with pg_catalog and only exact type matches on both sides are used (see the comment on
 *   VISIBLE_TABLES_SQL). When changing: keep this qualification.
 *
 * Speed (3000 tables x 20 columns went from 10 s to 3 s): the column JSON is parsed once with json_to_recordset (->> per element
 * re-parses each time and is slow). Readable column names in the current catalog are collected into one array per table
 * (cur.readable). has_table_privilege is only for speed: with table-level SELECT, has_column_privilege is true for every column,
 * so the result is the same.
 */
const CATALOG_TABLES_SQL = `
SELECT v.table_schema AS schema, v.table_name AS name, v.table_type, v.is_hidden,
       COALESCE((
           SELECT pg_catalog.json_agg(pg_catalog.json_build_object('name', col.name, 'type', col.type, 'comment', col.comment) ORDER BY col.ord)
           FROM ROWS FROM (pg_catalog.json_to_recordset(v.columns) AS (name text, type text, comment text)) WITH ORDINALITY col(name, type, comment, ord)
           WHERE cur.oid IS NULL OR col.name::name = ANY (cur.readable)
       ), '[]'::json) AS columns
FROM (${VISIBLE_TABLES_SQL}) v
LEFT JOIN LATERAL (
    SELECT c.oid, ARRAY(
               SELECT a.attname FROM pg_catalog.pg_attribute a
               WHERE a.attrelid = c.oid AND a.attnum > 0::int2 AND NOT a.attisdropped
                 AND (pg_catalog.has_table_privilege(v.effective_role, c.oid, 'SELECT')
                      OR pg_catalog.has_column_privilege(v.effective_role, c.oid, a.attnum, 'SELECT'))
           ) AS readable
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = v.table_oid AND c.relname = v.table_name::name AND n.nspname = v.table_schema
) cur ON true
ORDER BY v.table_schema, v.table_name, v.uid
`

/**
 * PostGIS functions for completion. $1 = effective role (current_user when null), $2 = extension names.
 * Only functions that belong to the extensions (pg_depend deptype 'e'), so user functions are not picked up even when PostGIS is in public.
 * Filtered by schema USAGE and EXECUTE (PostGIS functions are normally executable by PUBLIC, so nothing more is checked).
 * Names starting with _ (internal functions) are excluded.
 * Filtering to functions with a manual page and merging overloads happen in the service (PostgisManualEntryOf).
 */
const CATALOG_FUNCTIONS_SQL = `
WITH params AS (
    SELECT COALESCE($1::name, current_user) AS role
)
SELECT n.nspname AS schema, p.proname AS name, e.extname AS extension,
       pg_catalog.pg_get_function_arguments(p.oid) AS args,
       pg_catalog.pg_get_function_result(p.oid) AS result,
       p.proisstrict AS strict
FROM pg_catalog.pg_extension e
JOIN pg_catalog.pg_depend d
  ON d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass::pg_catalog.oid AND d.refobjid = e.oid
 AND d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass::pg_catalog.oid AND d.deptype = 'e'
JOIN pg_catalog.pg_proc p ON p.oid = d.objid
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN params
WHERE e.extname = ANY($2::name[])
  AND p.prokind IN ('f', 'a', 'w')
  AND NOT pg_catalog.starts_with(p.proname::text, '_')
  AND pg_catalog.has_schema_privilege(params.role, n.oid, 'USAGE')
  AND pg_catalog.has_function_privilege(params.role, p.oid, 'EXECUTE')
ORDER BY n.nspname, p.proname, args
`

const POSTGIS_VERSION_SQL = `SELECT e.extversion FROM pg_catalog.pg_extension e WHERE e.extname = 'postgis'`

interface CatalogFunctionRow extends QueryCatalogSignature {
    schema: string
    name: string
    extension: string
}

/** Merges overloads by (schema, name) and keeps only functions with a manual page */
const toCatalogFunctions = (rows: CatalogFunctionRow[]): QueryCatalogFunction[] => {
    const groups = _.groupBy(rows, r => JSON.stringify([r.schema, r.name]))
    return Object.values(groups).flatMap(g => {
        const entry = PostgisManualEntryOf(g[0].name, _.uniq(g.map(r => r.extension)))
        return entry
            ? [{ schema: g[0].schema, name: entry.label, pages: entry.pages, signatures: g.map(r => ({ args: r.args, result: r.result, strict: r.strict })) }]
            : []
    })
}

/**
 * Startup warning (a minimal safeguard): warns when the SQL feature is enabled and the connection role that runs user SQL is a superuser.
 * Does nothing when the database is not configured yet (before setup).
 */
export const WarnSuperuserSqlConnection = async () => {
    if (!ValidConfig() || sqlAccess() === "none") { return }
    try {
        const strict = GetSqlMode() === "strict"
        // In strict mode, checks every login role in roles of db.yaml
        const roles = strict ? Object.keys((GetConfig<DBOptions>("db") || null)?.roles ?? {}).map(r => RoleConnectionUser(r)) : [null]
        for (const role of roles) {
            const row = await First<{ rolname: string, rolsuper: boolean }>(SUPERUSER_SQL, [role])
            if (row?.rolsuper) {
                console.warn("[QUERIES]", `SQL feature is enabled (sql_access: ${sqlAccess()}) and the connection role "${row.rolname}" is a superuser. Users who can write SQL are equivalent to the DB superuser.`)
            }
        }
    } catch (e) {
        console.warn("[QUERIES]", "superuser check failed", (e as Error)?.message)
    }
}

const QueriesService = () => {

    /** GET /queries/settings - lets the web UI decide whether to show the query tab and warnings */
    const get_settings: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent) => {
            const mode = GetSqlMode()
            const pgRole = event.userInfo?.user?.pgRole ?? null
            const roleConfigured = mode === "simple" || (!!pgRole && HasRoleConnection(pgRole))
            const loginRole = mode === "simple" ? null : pgRole ? RoleConnectionUser(pgRole) : null
            const row = mode === "simple" || loginRole
                ? await First<{ rolname: string, rolsuper: boolean }>(SUPERUSER_SQL, [loginRole])
                : null
            const settings: QuerySettings = {
                enabled: canUseSql(event),
                sql_access: sqlAccess(),
                sql_mode: mode,
                connection_superuser: row?.rolsuper === true,
                connection_role: row?.rolname ?? null,
                role_configured: roleConfigured,
                limit: { min: QUERY_LIMIT_MIN, max: QUERY_LIMIT_MAX, default: QUERY_LIMIT_DEFAULT },
                sql_write: { access: SqlWriteAccessSetting(), allowed: CanWriteSql(event) },
            }
            return ResponseJson(settings)
        },
        { role: "user" },
    ]

    /**
     * POST /queries/run - body { sql, limit?, offset?, sort? }, response QueryRunResult. PG errors carry SQLSTATE, position and hint in detail.
     * offset / sort are for lazy loading; omitted for a one-shot run.
     * SECURITY (SQL, writes): when a user allowed to write (CanWriteSql, simple mode only) sends a non-SELECT statement, it runs once
     * unwrapped and is committed, returning QueryWriteResult (offset and sort are not used). Others get not_a_query.
     * With read_only: true even users allowed to write never enter the write path (not_a_query; used by the AI's read tool run_query).
     * When changing: keep read_only able to block writes for every user.
     */
    const post_run: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const data = (params.data ?? {}) as AnyObject
            if (!canUseSql(event)) { return queryError("forbidden", 403) }
            const stmt = await splitOr400(data.sql, CanWriteSql(event) && data.read_only !== true)
            if (!isStatement(stmt)) { return stmt }
            // SQL that failed to parse (stmtType null) cannot be read by PG either unless the database is newer than libpg-query's grammar,
            // so return the syntax error at its real position instead of sending it wrapped (wrapped, PG stops where the wrapper
            // cannot hold it, e.g. INTO of an INSERT, and the position shifts)
            if (stmt.stmtType === null && typeof data.sql === "string" && await DbMajor() <= SQL_PARSER_PG_MAJOR) {
                const { error: err } = await CheckUserSqlSyntax(data.sql)
                if (err) { return queryError(err.reason, err.statusCode, err.pgMessage, err.detail) }
            }
            const searchPath = NormalizeSearchPath(data.search_path)
            if (searchPath === undefined) { return queryError("invalid_search_path", 400) }
            let limit: number
            let offset: number
            let sort: ReturnType<typeof ParseSort>
            try {
                limit = ParseLimit(data.limit)
                offset = ParseOffset(data.offset)
                sort = ParseSort(data.sort)
            } catch (e) {
                if (e instanceof QueryRunError) { return queryError(e.reason, e.statusCode) }
                throw e
            }
            if (stmt.kind === "write") {
                let written: QueryWriteResult | null = null
                const res = await withQueryTransaction(event, async client => {
                    written = await RunUserWrite(client, stmt, limit)
                    return ResponseJson([written])
                }, searchPath, true)
                // written is set even when COMMIT failed (deferred constraints etc.), so check the response
                if (!written || (res.statusCode && res.statusCode !== 200)) { return res }
                const w = written as QueryWriteResult
                // SECURITY (audit): who, with which key, which role, which kind of statement, how many rows. The SQL text is not logged
                // (it can contain secrets). api_key_uid is the key's uid for key requests (null for cookies), so a leaked key can be found and revoked.
                console.info("[QUERIES_AUDIT]", _.jsonStringify({
                    kind: "write", user_uid: event.userInfo?.user?.uid ?? null, api_key_uid: event.userInfo?.user?.apiKeyUid ?? null,
                    ...(event.userInfo?.user?.mcpGrantUid ? { mcp_grant_uid: event.userInfo.user.mcpGrantUid } : {}),
                    pg_role: event.userInfo?.user?.pgRole ?? null,
                    statement: stmt.stmtType, command: w.command, row_count: w.row_count,
                }))
                if (!NeedsRescan(stmt)) { return res }
                return ResponseJson([{ ...w, rescanned: await rescanAfterWrite(event) }])
            }
            // QueryRunResult has rows, so passing it to ResponseJson directly would make only its rows the response rows. Wrap it as a one-row array
            return withQueryTransaction(event, async (client, postgis) =>
                ResponseJson([await RunUserQuery(client, stmt, limit, postgis, { offset, sort })]), searchPath)
        },
        { role: "user", readOnly: true },
    ]

    /**
     * GET /queries/schemas - response QuerySchemas (schemas selectable for search_path and the default search_path).
     * Read inside the query execution path (WithQueryTransaction) with the effective role. default_search_path is the connection's
     * default resolved with current_schemas(false).
     * SECURITY (operator hijacking): SCHEMAS_SQL runs with only pg_catalog after the default path is read. `a.grantee = 0` compares
     * oid with int4, which has no exact match in pg_catalog, so an `=(oid, integer)` placed in public on the default path would be
     * chosen (confirmed on PG17). When changing: keep the SET LOCAL search_path before SCHEMAS_SQL.
     */
    const get_schemas: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent) =>
            withQueryTransaction(event, async client => {
                const row = await First<{ path: string[] }>("SELECT pg_catalog.current_schemas(false)::text[] AS path", [], client)
                await client.query("SET LOCAL search_path = pg_catalog, pg_temp")
                const schemas = await Rows<QuerySchema>(SCHEMAS_SQL, [SystemSchemas()], client) ?? []
                const result: QuerySchemas = { schemas, default_search_path: row?.path ?? [] }
                return ResponseJson(result)
            }),
        { role: "user" },
    ]

    /**
     * GET /queries/catalog - response QueryCatalog (completion candidates for the SQL editor).
     * Tables and columns visible to the effective role (pg_role, or the connection role) from tables_info (unscanned tables are not
     * listed), and functions of PostGIS extensions that have a manual page. search_path is not returned (the web UI resolves it from
     * GET /queries/schemas and the editor's selection).
     * 403 forbidden without SQL access (sql_access), 403 role_required in strict mode without a current role, 403
     * sql_role_not_configured without connection info for pg_role (no candidates when queries cannot run; same check as
     * WithQueryTransaction).
     * Runs on the kazamap_app connection with the effective role as a parameter (same as GET /tables; tables_info may not be
     * readable by the effective role). API keys may call it (like GET /tables, it lists what is visible).
     */
    const get_catalog: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent) => {
            if (!canUseSql(event)) { return queryError("forbidden", 403) }
            const pgRole = event.userInfo?.user?.pgRole ?? null
            // A regular user who has not picked a role also gets 403 in simple mode (same as WithQueryTransaction)
            if (RoleMissingFor(event.userInfo?.user)) { return queryError("role_required", 403) }
            if (GetSqlMode() === "strict" && !HasRoleConnection(pgRole!)) { return queryError("sql_role_not_configured", 403) }
            const [tables, functions, version] = await Promise.all([
                Rows<QueryCatalogTable>(CATALOG_TABLES_SQL, [pgRole]),
                Rows<CatalogFunctionRow>(CATALOG_FUNCTIONS_SQL, [pgRole, CATALOG_EXTENSIONS]),
                First<{ extversion: string }>(POSTGIS_VERSION_SQL),
            ])
            const m = version?.extversion.match(/^(\d+)\.(\d+)/)
            const catalog: QueryCatalog = {
                postgis_version: m ? `${m[1]}.${m[2]}` : null,
                tables: tables ?? [],
                functions: toCatalogFunctions(functions ?? []),
            }
            return ResponseJson(catalog)
        },
        { role: "user" },
    ]

    /**
     * POST /queries/layer - body { sql, name, geom_column (index of the result column), table_uid?, search_path? }, response QueryLayer
     * (shape unchanged). The query version of POST /layers for saved layers. The logic and its SECURITY notes are in CreateMapLayer.
     */
    const post_layer: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const data = (params.data ?? {}) as AnyObject
            if (!canUseSql(event)) { return queryError("forbidden", 403) }
            const name = typeof data.name === "string" ? data.name.trim() : ""
            if (!name || name.length > QUERY_LAYER_NAME_MAX_LENGTH) { return queryError("invalid_name", 400) }
            if (!_.isNil(data.table_uid) && typeof data.table_uid !== "string") { return queryError("invalid_body", 400) }
            const searchPath = NormalizeSearchPath(data.search_path)
            if (searchPath === undefined) { return queryError("invalid_search_path", 400) }
            const res = await CreateMapLayer(event, {
                name,
                source: { kind: "query", sql: data.sql, geom_column: data.geom_column, table_uid: data.table_uid ?? null, search_path: searchPath },
                style: null,
                origin: "query_tab",
            }, "QUERIES")
            if (res.statusCode !== 200) { return res }
            return ResponseJson(toQueryLayer((res.body as { rows: Layer[] }).rows[0]))
        },
        { role: "user" },
    ]

    /**
     * POST /queries/tiles - body { sql, geom_column (index of the result column), search_path? }, response QueryTiles.
     * An unsaved, ad-hoc query layer that draws all results on the map. The grid's row limit stays; only the map uses tiles.
     * The logic and its SECURITY notes are in CreateQueryTiles.
     */
    const post_tiles: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const data = (params.data ?? {}) as AnyObject
            if (!canUseSql(event)) { return queryError("forbidden", 403) }
            const searchPath = NormalizeSearchPath(data.search_path)
            if (searchPath === undefined) { return queryError("invalid_search_path", 400) }
            return CreateQueryTiles(event, { sql: data.sql, geom_column: data.geom_column, search_path: searchPath }, "QUERIES_TILES")
        },
        { role: "user", readOnly: true },
    ]

    /**
     * GET /queries/layers - the caller's layers (QueryLayer array, newest first). Legacy path: returns the same as GET /layers in
     * QueryLayer form. Not limited by sql_access (no SQL runs, and layers saved earlier are still served even if saving is not allowed now).
     */
    const get_layers: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent) => ResponseJson((await ListMapLayers(event)).map(toQueryLayer)),
        { role: "user" },
    ]

    /**
     * POST /queries/parse - body { sql }. Checks syntax only with libpg-query (PostgreSQL's own parser). Nothing runs, so it touches
     * neither the database nor the user's privileges.
     * Errors are the same 400 query_error as POST /queries/run (detail.code 42601, detail.position). Response QueryParseResult.
     * When the database is newer than libpg-query's grammar (SQL_PARSER_PG_MAJOR), the syntax may be new, so it is not an error but
     * checked: false (PG decides). statements is the statement count (the AI's draft_sql checks it is one; null when unreadable).
     * The web UI calls it before the confirmation dialog when a user allowed to write runs what looks like a write.
     */
    const post_parse: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            if (!canUseSql(event)) { return queryError("forbidden", 403) }
            const sql = (params.data as AnyObject | undefined)?.sql
            if (typeof sql !== "string") { return queryError("invalid_body", 400) }
            if (sql.length > QUERY_SQL_MAX_LENGTH) { return queryError("sql_too_long", 400) }
            const checked = await CheckUserSqlSyntax(sql)
            const err = checked.error
            if (!err) { return ResponseJson({ ok: true, checked: true, statements: checked.statements } satisfies QueryParseResult) }
            if (await DbMajor() > SQL_PARSER_PG_MAJOR) { return ResponseJson({ ok: true, checked: false, statements: null } satisfies QueryParseResult) }
            return queryError(err.reason, err.statusCode, err.pgMessage, err.detail)
        },
        { role: "user", readOnly: true },
    ]

    return {
        get_settings,
        get_schemas,
        get_catalog,
        post_run,
        post_parse,
        post_layer,
        post_tiles,
        get_layers,
    }
}

export default QueriesService
