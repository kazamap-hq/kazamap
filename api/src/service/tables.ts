import { RequestEvent, RequestParams } from "@src/app"
import { ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { GuardTransaction, IsGuardLockHeld } from "@src/manager/db_guard"
import { AuditActorOf, AuditLog } from "@src/manager/audit_log"
import { ScanTables, SystemScanScope } from "@src/manager/table_scan"
import { POSTGIS_SCHEMA_SQL } from "@src/manager/pg_type"
import { FetchRowByKey, FetchRowGeom, FetchRowRank, FetchRowsBlock, FetchRowsDistinct, RowGeomError, RowsMeta, ToRowsError } from "@src/manager/table_rows"
import {
    BuildTableLayerSql, BuildTableOverviewSql, CanWriteTable, CheckOverviewSql, EstimateExtent, IsTableDeleted, OverviewSettingOf, RebuildSavedOverviews, RefreshTableLayer,
    RegisterTableLayer,
    ResolveTableOverview, TableLayerError, TileUrl, WantsOverview,
} from "@src/manager/table_layer"
import { ApplyRowChanges, RowChangesError } from "@src/manager/table_edit"
import { ApplyRowRevert, FetchChanges, FetchRowVersions, FetchVersion, HISTORY_HEAD_COLUMNS } from "@src/manager/table_history"
import { IsSameBase, META_EDITABLE_SQL, META_INSERT_SQL, MetaTarget, ResolveMetaUpdate, TableMetaError } from "@src/manager/table_meta"
import { IDLE_REFRESH_STATUS, LocalRefreshStatus, REFRESH_INFO_SQL, RefreshTarget, StartRefresh, RefreshClient } from "@src/manager/table_refresh"
import { ApplyTableGeometry, FetchTableSample, TableGeometryError, TableGeometryTarget } from "@src/manager/table_geometry"
import { ScanAfterWrite } from "@src/manager/ingest/write"
import { EnsureRegionMasters } from "@src/manager/region_masters"
import { ConflictKeysSql } from "@src/manager/ingest/target"
import { HidesUserTables, RequireStrictRole, RoleMissingFor, RoleNotConfiguredError, StrictRoleMissing, UserRoleClient, UsesRoleLogin } from "@src/manager/role_conn"
import { ServiceDef } from "@src/router"
import { Client, First, pgClient, Query, RollbackAndRelease, Rows } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"
import { AnyObject } from "kazamap-shared/types"
import { UserRole } from "kazamap-shared/types/auth"
import { ParseTableGeometryRequest, TableGeometryErrorReason, TableGeometryResult } from "kazamap-shared/types/import"
import {
    RowsQuery, TABLE_HISTORY_LIMIT, TABLE_LAYER_KEY_PROPERTY, TableColumn, TableDetail, TableHistoryEntry, TableLayer, TableListItem, TableMetaErrorReason,
    TableRefreshErrorReason, TableRefreshStatus, TableChanges, TableRowVersions, TableVersionDetail, TableVersionHead, RowRevertResult, TableOverviewSetting,
} from "kazamap-shared/types/tables"
import { IMPORT_COLUMNS } from "kazamap-shared/types/import"
import { ColumnLabelsOf, ResolveColumnDisplay, ResolveTableDisplay } from "kazamap-shared/helpers/kz_comment"
import _ from "ansuko"

// Table list, metadata, row access and scan endpoints.

// SECURITY (privileges): live rows the effective role ($1; null means current_user = kazamap_app) may see.
// - at least one of read_roles satisfies pg_has_role(effective role, r, 'USAGE') (inherited roles count); 'PUBLIC' means everyone
// - the effective role has USAGE on the current schema (read_roles is a snapshot from the last scan, so it is checked again here)
// - superusers see everything regardless of ACLs (same as has_table_privilege)
// Roles are matched against pg_roles and passed by oid, so a role dropped after the scan does not make pg_has_role raise an error.
// 'PUBLIC' in read_roles means everyone only when no real role with that name exists (CREATE ROLE "PUBLIC" is allowed;
// otherwise a table granted only to that role would be visible to all). When both exist, it errs on the side of hiding.
// The effective role is carried as name (effective_role too). With text, has_*_privilege(text, ...) and pg_has_role(text, ...) would not
// exactly match the pg_catalog name versions, and a same-typed function placed in the system schema would be picked and run with kazamap_app's privileges.
// When changing: functions in this SQL and in SQL that takes v (DETAIL_SQL, META_EDITABLE_SQL, REFRESH_INFO_SQL, ...) must stay qualified with pg_catalog,
// and operators may be used only when pg_catalog has an exact match for both operand types (otherwise cast the literal to fit).
export const VISIBLE_TABLES_SQL = `
WITH params AS (
    SELECT COALESCE($1::name, current_user) AS role
)
SELECT t.*, p.role AS effective_role
FROM $T{tables_info_live} t
CROSS JOIN params p
LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = t.table_schema
WHERE COALESCE((SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = p.role), false)
   OR (
        COALESCE(pg_catalog.has_schema_privilege(p.role, n.oid, 'USAGE'), false)
        AND EXISTS (
            SELECT 1
            FROM pg_catalog.unnest(t.read_roles) r(name)
            LEFT JOIN pg_catalog.pg_roles pr ON pr.rolname = r.name
            WHERE (r.name = 'PUBLIC' AND pr.oid IS NULL) OR COALESCE(pg_catalog.pg_has_role(p.role, pr.oid, 'USAGE'), false)
        )
        -- If the table still exists, the role must be able to read it in the current catalog too (read_roles is from the
        -- last scan, so without this a REVOKE would leave column names and comments visible until the next scan). A table
        -- that is gone stays as in the snapshot (opening it returns 409 rescan_required).
        -- Both the same oid (renamed) and the same name (recreated outside) are checked; if either is unreadable, it is hidden.
        -- A table moved to another schema with the same oid (SET SCHEMA) also needs USAGE on the schema it moved to
        AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_class c
            WHERE (c.oid = t.table_oid OR (c.relname = t.table_name::name AND c.relnamespace = n.oid))
              AND (NOT pg_catalog.has_any_column_privilege(p.role::name, c.oid, 'SELECT')
                   OR NOT pg_catalog.has_schema_privilege(p.role::name, c.relnamespace, 'USAGE'))
        )
   )
`

// Estimated row count of one relation (r = alias of pg_class). reltuples is the count at the last ANALYZE, so a table analyzed while empty
// (a table created empty or imported empty) stays at 0 after rows are added until autovacuum's ANALYZE (50 rows + 10%).
// When reltuples is 0 and the live tuple count from the statistics (pg_stat_get_live_tuples, updated within seconds of INSERT/DELETE) is 1 or more, that count is used.
// Before the first ANALYZE (-1) it stays NULL, so the value does not flicker while waiting for statistics. When statistics are lost (reset, crash) it is also 0, so reltuples is kept.
// reltuples is real. Comparing real with integer (< 0, = in NULLIF) has no exact match in pg_catalog, so 0 is cast to real.
const relTuplesOf = (r: string) => `
    CASE
        WHEN ${r}.relkind IN ('r', 'm') AND ${r}.reltuples = 0::real AND pg_catalog.pg_stat_get_live_tuples(${r}.oid) > 0::bigint
            THEN pg_catalog.pg_stat_get_live_tuples(${r}.oid)::float8
        WHEN ${r}.reltuples < 0::real THEN NULL
        ELSE ${r}.reltuples::float8
    END`

// Estimated row count (c = pg_class). reltuples of a partitioned parent is meaningless (-1 / 0), so the sum over leaf partitions is returned.
const RELTUPLES_SQL = `
    CASE
        WHEN c.oid IS NULL THEN NULL
        WHEN c.relkind = 'p' THEN (
            SELECT NULLIF(pg_catalog.sum(GREATEST(${relTuplesOf("pc")}, 0::float8)), 0::float8)
            FROM pg_catalog.pg_partition_tree(c.oid) pt
            JOIN pg_catalog.pg_class pc ON pc.oid = pt.relid
            WHERE pt.isleaf
        )
        ELSE ${relTuplesOf("c")}
    END`

// The list. The estimated row count is shown as "about n rows".
const LIST_SQL = `
SELECT v.uid, v.type, v.table_type, v.table_schema, v.table_name, v.primary_columns, v.geom_columns,
       v.is_writable, v.is_hidden, v.tags, v.properties, v.status, v.created_at, v.updated_at, v.comment, v.schema_comment,
       ${RELTUPLES_SQL} AS reltuples
FROM (${VISIBLE_TABLES_SQL}) v
LEFT JOIN pg_catalog.pg_class c ON c.oid = v.table_oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
ORDER BY v.table_schema, v.table_name, v.uid
`

// For an append _live (an MVIEW imported by kazamap): the paired base (the kazamap row whose live_uid matches). v = the visible table row.
// Direct edits INSERT versions into the base, so the base's privileges are returned.
const APPEND_BASE_FROM = `
    FROM $T{tables_info_live} b
    LEFT JOIN pg_catalog.pg_class bc ON bc.oid = b.table_oid AND bc.relkind = 'r'
    LEFT JOIN pg_catalog.pg_namespace bn ON bn.oid = bc.relnamespace
    WHERE v.type = 'kazamap' AND v.table_type = 'mview' AND b.live_uid = v.uid AND b.type = 'kazamap' AND b.table_type = 'table'`

const APPEND_EDIT_SQL = `(
    SELECT pg_catalog.json_build_object(
        'base_uid', b.uid,
        'insert', COALESCE(pg_catalog.has_table_privilege(v.effective_role, bc.oid, 'INSERT'), false),
        'columns', COALESCE((
            SELECT pg_catalog.json_agg(pg_catalog.json_build_object('name', a.attname, 'insert', pg_catalog.has_column_privilege(v.effective_role, bc.oid, a.attnum, 'INSERT')) ORDER BY a.attnum)
            FROM pg_catalog.pg_attribute a
            WHERE a.attrelid = bc.oid AND a.attnum > 0 AND NOT a.attisdropped
        ), '[]'::json)
    )
    ${APPEND_BASE_FROM} AND bc.oid IS NOT NULL
    ORDER BY b.updated_at DESC
    LIMIT 1
)`

// Row version history of an append _live. The first version is read from the base, so this returns whether an index exists that starts with the common version columns
// (HISTORY_HEAD_COLUMNS in table_history.ts, fixed kazamap names) followed by (kz_created_at), excluding partial and expression indexes. It speeds up the change list.
const APPEND_HISTORY_SQL = `(
    SELECT pg_catalog.json_build_object(
        'base_uid', b.uid,
        'select', COALESCE((
            SELECT pg_catalog.count(*) = ${HISTORY_HEAD_COLUMNS.length}
                   AND pg_catalog.bool_and(pg_catalog.has_column_privilege(v.effective_role, bc.oid, a.attnum, 'SELECT'))
            FROM pg_catalog.pg_attribute a
            WHERE a.attrelid = bc.oid AND a.attnum > 0 AND NOT a.attisdropped
              AND a.attname = ANY(ARRAY[${HISTORY_HEAD_COLUMNS.map(n => `'${n}'`).join(", ")}]::pg_catalog.name[])
        ), false),
        'created_at_index', EXISTS (
            SELECT 1 FROM pg_catalog.pg_index i
            JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
            WHERE i.indrelid = bc.oid AND i.indpred IS NULL AND a.attname = '${IMPORT_COLUMNS.created_at}'::pg_catalog.name
        )
    )
    ${APPEND_BASE_FROM} AND bc.oid IS NOT NULL
    ORDER BY b.updated_at DESC
    LIMIT 1
)`

// The append base used for row access and editing (ROWS_META_SQL). Also returns whether the name matches pg_class (name_matches).
const APPEND_BASE_SQL = `(
    SELECT pg_catalog.json_build_object(
        'uid', b.uid, 'table_schema', b.table_schema, 'table_name', b.table_name, 'table_oid', b.table_oid::int8::text,
        'name_matches', COALESCE(bn.nspname = b.table_schema AND bc.relname = b.table_name, false)
    )
    ${APPEND_BASE_FROM}
    ORDER BY b.updated_at DESC
    LIMIT 1
)`

// Metadata + effective role's privileges (including column level) + estimated row count + whether metadata is editable (admin is added on the service side).
// Privileges are looked up by oid with has_*_privilege (so the same table is meant even if it was renamed after the scan).
// If the table is gone, privileges / column_privileges / reltuples / primary_kind are null.
// primary_kind: whether primary_columns is a PK or a NOT NULL UNIQUE substitute (the scan does not record the difference, so the current pg_index is consulted).
// conflict_keys: candidate keys usable for import-by-key updates (primary_columns holds only one set, so they are looked up again in the current pg_index).
// generated_columns: columns whose values cannot be written (GENERATED ALWAYS identity and generated columns), for the import warning. columns is the scan's record, so the current pg_attribute is used.
// before_insert_trigger: row-level BEFORE INSERT triggers (internal and disabled ones excluded). The import screen uses it to downgrade the red mark on NOT NULL columns missing from the file to yellow.
// tgtype bits: 1 = ROW, 2 = BEFORE, 4 = INSERT. Read only (no triggers are created).
const DETAIL_SQL = `
SELECT
    v.*,
    CASE WHEN c.oid IS NOT NULL THEN pg_catalog.json_build_object(
        'select', pg_catalog.has_table_privilege(v.effective_role, c.oid, 'SELECT'),
        'insert', pg_catalog.has_table_privilege(v.effective_role, c.oid, 'INSERT'),
        'update', pg_catalog.has_table_privilege(v.effective_role, c.oid, 'UPDATE'),
        'delete', pg_catalog.has_table_privilege(v.effective_role, c.oid, 'DELETE')
    ) END AS privileges,
    (
        SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
            'name', a.attname,
            'select', pg_catalog.has_column_privilege(v.effective_role, c.oid, a.attnum, 'SELECT'),
            'insert', pg_catalog.has_column_privilege(v.effective_role, c.oid, a.attnum, 'INSERT'),
            'update', pg_catalog.has_column_privilege(v.effective_role, c.oid, a.attnum, 'UPDATE')
        ) ORDER BY a.attnum)
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    ) AS column_privileges,
    ${RELTUPLES_SQL} AS reltuples,
    CASE
        WHEN v.primary_columns IS NULL OR c.oid IS NULL THEN NULL
        WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid AND i.indisprimary) THEN 'primary_key'
        ELSE 'unique'
    END AS primary_kind,
    CASE WHEN c.relkind IN ('r', 'p') THEN ${ConflictKeysSql("c.oid")} END AS conflict_keys,
    CASE WHEN c.relkind IN ('r', 'p') THEN (
        SELECT pg_catalog.json_agg(a.attname ORDER BY a.attnum)
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND (a.attidentity = 'a' OR a.attgenerated <> '')
    ) END AS generated_columns,
    CASE WHEN c.relkind IN ('r', 'p') THEN EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgenabled <> 'D' AND (t.tgtype & 7) = 7
    ) END AS before_insert_trigger,
    ${META_EDITABLE_SQL} AS role_can_edit_meta,
    ${REFRESH_INFO_SQL} AS refresh,
    ${APPEND_EDIT_SQL} AS append_edit,
    ${APPEND_HISTORY_SQL} AS append_history
FROM (${VISIBLE_TABLES_SQL}) v
LEFT JOIN pg_catalog.pg_class c ON c.oid = v.table_oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
WHERE v.uid = $2
`

// Target of a metadata edit (MetaTarget in manager/table_meta.ts). $1 = effective role, $2 = uid. 0 rows when not visible (-> 404).
const META_TARGET_SQL = `
SELECT v.uid, v.table_type, v.columns, v.properties, v.tags, v.is_hidden, v.updated_at,
       ${META_EDITABLE_SQL} AS role_can_edit_meta
FROM (${VISIBLE_TABLES_SQL}) v
WHERE v.uid = $2
`

// Update history, newest first. $1 = effective role, $2 = uid, $3 = limit. 0 rows when not viewable (-> 404; a visible table always has at least 1 row).
// structure_hash itself is not returned, only whether it changed from the previous row (lag is computed over the full history before the limit).
// Comments (table, schema, column) are not returned verbatim either, only whether they changed (compared the same way as the scan diff in table_scan.ts).
const HISTORY_SQL = `
WITH h AS (
    SELECT t.*,
           pg_catalog.lag(t.structure_hash) OVER w AS prev_hash,
           pg_catalog.lag(t.comment) OVER w AS prev_comment,
           pg_catalog.lag(t.schema_comment) OVER w AS prev_schema_comment,
           cc.comments AS column_comments,
           pg_catalog.lag(cc.comments) OVER w AS prev_column_comments,
           pg_catalog.row_number() OVER w AS n
    FROM $T{tables_info} t
    LEFT JOIN LATERAL (
        SELECT pg_catalog.jsonb_object_agg(o->>'name', o->>'comment') AS comments FROM pg_catalog.json_array_elements(t.columns::json) o
    ) cc ON true
    WHERE t.uid = $2
    WINDOW w AS (ORDER BY t.created_at, t.id)
)
SELECT
    h.created_at,
    h.created_user_uid,
    u.display_name AS created_user_name,
    h.deleted_at IS NOT NULL AS deleted,
    h.n = 1 AS first,
    (h.n > 1 AND h.structure_hash IS DISTINCT FROM h.prev_hash) AS structure_changed,
    (h.n > 1 AND (h.comment IS DISTINCT FROM h.prev_comment
                  OR h.schema_comment IS DISTINCT FROM h.prev_schema_comment
                  OR h.column_comments IS DISTINCT FROM h.prev_column_comments)) AS comment_changed,
    h.table_type, h.table_schema, h.table_name, h.read_roles, h.write_roles,
    h.properties, h.tags, h.is_hidden, h.status
FROM h
LEFT JOIN $T{users_live} u ON u.uid = h.created_user_uid
WHERE EXISTS (SELECT 1 FROM (${VISIBLE_TABLES_SQL}) v WHERE v.uid = $2)
ORDER BY h.created_at DESC, h.id DESC
LIMIT $3
`

/** Role of the API that may edit metadata regardless of write_roles. */
const META_ADMIN_ROLES: UserRole[] = ["admin"]

// Information used to fetch rows (RowsMeta in manager/table_rows.ts). $1 = effective role, $2 = uid.
// SECURITY (identifiers): schema, table and column names come from tables_info. pg_class is looked up by oid, and only whether the name
// matches tables_info (name_matches) and the columns readable by the effective role are checked.
// An oid can be reused by another table after DROP, so the name in pg_class is never trusted on the oid alone.
const ROWS_META_SQL = `
SELECT
    v.uid, v.table_type, v.table_schema, v.table_name, v.columns, v.primary_columns, v.geom_columns, v.properties, v.is_writable, v.structure_hash,
    v.table_oid::int8::text AS table_oid,
    COALESCE(cn.nspname = v.table_schema AND c.relname = v.table_name, false) AS name_matches,
    COALESCE(pg_catalog.has_table_privilege(v.effective_role, c.oid, 'SELECT'), false) AS table_select,
    (
        SELECT pg_catalog.json_agg(a.attname ORDER BY a.attnum)
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND pg_catalog.has_column_privilege(v.effective_role, c.oid, a.attnum, 'SELECT')
    ) AS readable_columns,
    c.relfilenode::text AS relfilenode,
    ${RELTUPLES_SQL} AS reltuples,
    (${POSTGIS_SCHEMA_SQL}) AS postgis_schema,
    ${APPEND_BASE_SQL} AS append_base
FROM (${VISIBLE_TABLES_SQL}) v
LEFT JOIN pg_catalog.pg_class c ON c.oid = v.table_oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
WHERE v.uid = $2
`

// Target of an MVIEW REFRESH (RefreshTarget in manager/table_refresh.ts). $1 = effective role, $2 = uid. 0 rows when not visible (-> 404).
// SECURITY (identifiers): as in ROWS_META_SQL, names come from tables_info, and pg_class (looked up by oid) must match the name.
const REFRESH_TARGET_SQL = `
SELECT v.uid, v.table_type, v.table_schema, v.table_name,
       COALESCE(cn.nspname = v.table_schema AND c.relname = v.table_name, false) AS name_matches,
       ${REFRESH_INFO_SQL} AS refresh
FROM (${VISIBLE_TABLES_SQL}) v
LEFT JOIN pg_catalog.pg_class c ON c.oid = v.table_oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
WHERE v.uid = $2
`

// Target for adding a geometry later (TableGeometryTarget in manager/table_geometry.ts). $1 = effective role, $2 = uid. 0 rows when not visible (-> 404).
// When the uid of an append _live is given, the paired base (the kazamap row whose live_uid matches) is the target.
// SECURITY (identifiers): as in ROWS_META_SQL, names come from tables_info, and pg_class (looked up by oid) must match the name.
// Restricting the target to tables imported by kazamap (type = 'kazamap', table_type = 'table') is done on the service side (kazamap never changes the user's own tables).
const GEOMETRY_TARGET_SQL = `
WITH v AS (SELECT * FROM (${VISIBLE_TABLES_SQL}) v WHERE v.uid = $2),
b AS (
    SELECT COALESCE(
        (SELECT l.uid FROM $T{tables_info_live} l WHERE l.live_uid = v.uid AND l.type = 'kazamap' ORDER BY l.updated_at DESC LIMIT 1),
        v.uid) AS uid
    FROM v
)
SELECT t.uid, t.type, t.table_type, t.table_schema, t.table_name, t.table_oid::int8::text AS table_oid,
       COALESCE(cn.nspname = t.table_schema AND c.relname = t.table_name, false) AS name_matches,
       t.live_uid, li.table_name AS live_name, lc.oid::int8::text AS live_oid,
       CASE WHEN t.live_uid IS NULL THEN NULL
            ELSE COALESCE(lcn.nspname = li.table_schema AND lc.relname = li.table_name AND li.table_schema = t.table_schema, false) END AS live_name_matches,
       (${POSTGIS_SCHEMA_SQL}) AS postgis_schema
FROM b
JOIN $T{tables_info_live} t ON t.uid = b.uid
LEFT JOIN pg_catalog.pg_class c ON c.oid = t.table_oid AND c.relkind = 'r'
LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
LEFT JOIN $T{tables_info_live} li ON li.uid = t.live_uid
LEFT JOIN pg_catalog.pg_class lc ON lc.oid = li.table_oid AND lc.relkind = 'm'
LEFT JOIN pg_catalog.pg_namespace lcn ON lcn.oid = lc.relnamespace
`

/** Operation of withUserTable (the operation of GuardTransaction). Read-only ones use READ ONLY. export is the data export worker. */
type UserTableOperation = "rows" | "edit" | "stats" | "export"
const READ_ONLY_OPERATIONS: UserTableOperation[] = ["rows", "stats", "export"]

const VISIBLE_UID_SQL = `SELECT v.uid FROM (${VISIBLE_TABLES_SQL}) v WHERE v.uid = $2`

/** One path segment (the router does not decode). A broken encoding is returned as is and rejected by key validation. */
const decodePathSegment = (s: string) => {
    try {
        return decodeURIComponent(s)
    } catch {
        return s
    }
}

/**
 * One transaction that touches a user's table (shared by rows, rows/:pk, rows/:pk/rank, rows/:pk/geom/:column, layer, saving edits and saved layers in service/layers.ts).
 * Read-only operations (operation = "rows" / "stats") are READ ONLY and always ROLLBACK. Saving edits ("edit") is not READ ONLY and
 * COMMITs inside fn on success (the ROLLBACK afterwards does nothing; it only warns).
 *
 * SECURITY (role switching):
 * Simple mode (or a user without pg_role):
 *   BEGIN -> (for rows) SET TRANSACTION READ ONLY -> GuardTransaction (timeouts, application_name = kazamap:<operation>:<user_uid>)
 *   -> fetch metadata (still as kazamap_app; tables_info may not be readable by the effective role)
 *   -> set_config('role', effective role, true) (= SET LOCAL ROLE; it takes a bind parameter, so no string is built)
 *   -> fn (reads the user's table) -> ROLLBACK (SET LOCAL is undone here too)
 *   A user without pg_role (null) is not switched and reads with the connection role (kazamap_app).
 *   The user's code (triggers, functions in views, RLS, ...) can return to kazamap_app with RESET ROLE (pg_role is not a boundary in simple mode).
 * Strict mode with a pg_role:
 *   Metadata is read on a kazamap_app connection (READ ONLY, returned at once). The user's table is read on the pg_role login connection
 *   (UserRoleClient; search_path is only pg_catalog, pg_temp, and SET LOCAL ROLE to the pg_role already done): BEGIN -> (for rows) READ ONLY
 *   -> GuardTransaction -> check it is the same table -> fn -> ROLLBACK. The user's code can go back only as far as the login role.
 *   Without connection info it is 403 role_not_configured.
 *   The two connections are not held at the same time (the metadata connection is released before borrowing the login one, so pools never wait on each other).
 *   If the table was renamed or recreated in between, the login connection compares oid and name and returns 409 rescan_required.
 * When not visible, onMissing is used (default 404); a table that vanished or was renamed after the scan is 409 rescan_required.
 */
export const WithUserTable = async (
    uid: string,
    event: RequestEvent,
    position: string,
    fn: (client: pgClient, meta: RowsMeta) => Promise<ResponseData>,
    { onMissing, operation = "rows" }: { onMissing?: (client: pgClient) => Promise<ResponseData>, operation?: UserTableOperation } = {},
): Promise<ResponseData> => {
    const pgRole = event.userInfo?.user?.pgRole ?? null
    // In strict mode with no current role, and for a regular user who has not chosen a role even in simple mode, the result is 403 role_required.
    if (RoleMissingFor(event.userInfo?.user)) { return { ...ResponseApiError({ position, reason: "role_required" }), statusCode: 403 } }
    const roleLogin = UsesRoleLogin(pgRole)
    const readOnly = READ_ONLY_OPERATIONS.includes(operation)
    const client = await Client(true)
    let released = false
    try {
        // In strict mode the metadata connection only reads (writing is done on the login connection).
        if (readOnly || roleLogin) {
            await Query({ text: "SET TRANSACTION READ ONLY" }, client)
        }
        if (!roleLogin) {
            await GuardTransaction(client, operation, event.userInfo?.user?.uid)
        }
        const meta = await First<RowsMeta>(ROWS_META_SQL, [pgRole, uid], client)
        if (!meta) {
            return onMissing ? onMissing(client) : ResponseStatusCode(404)
        }
        if (!meta.name_matches) {
            return { ...ResponseApiError({ position, reason: "rescan_required" }), statusCode: 409 }
        }
        if (!roleLogin) {
            if (pgRole) {
                await Rows("SELECT pg_catalog.set_config('role', $1, true)", [pgRole], client)
            }
            return await fn(client, meta)
        }
        released = true
        await RollbackAndRelease(client)
        const roleClient = await UserRoleClient(pgRole)
        try {
            if (readOnly) {
                await Query({ text: "SET TRANSACTION READ ONLY" }, roleClient)
            }
            await GuardTransaction(roleClient, operation, event.userInfo?.user?.uid)
            if (!await sameRelations(roleClient, meta)) {
                return { ...ResponseApiError({ position, reason: "rescan_required" }), statusCode: 409 }
            }
            return await fn(roleClient, meta)
        } finally {
            await RollbackAndRelease(roleClient)
        }
    } catch (e) {
        if (e instanceof RoleNotConfiguredError) {
            return { ...ResponseApiError({ position, reason: e.reason }), statusCode: e.statusCode }
        }
        if (e instanceof RowChangesError) {
            return { ...ResponseApiError({ position, reason: e.reason, message: e.pgMessage, detail: e.detail }), statusCode: e.statusCode }
        }
        if (e instanceof RowGeomError) {
            return { ...ResponseApiError({ position, reason: e.reason, detail: e.detail }), statusCode: e.statusCode }
        }
        const err = e instanceof TableLayerError ? e : ToRowsError(e)
        if (!err) { throw e }
        return { ...ResponseApiError({ position, reason: err.reason }), statusCode: err.statusCode }
    } finally {
        if (!released) {
            await RollbackAndRelease(client)
        }
    }
}

// Whether the table with oid ($1) is still in the same schema ($2) and name ($3). In strict mode the metadata connection is returned first, then this is checked on the login connection.
const SAME_RELATION_SQL = `
SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.oid = $1::oid AND n.nspname = $2::name AND c.relname = $3::name`

/** Whether the metadata table (and the base for an append _live) looks the same from the login connection as at scan time. */
const sameRelations = async (client: pgClient, meta: RowsMeta): Promise<boolean> => {
    // If the base was removed or renamed (name_matches is false), reading is not stopped (same as simple mode; saving is rejected with 409 by saveRows).
    const targets = [meta, ...(meta.append_base?.name_matches ? [meta.append_base] : [])]
    for (const t of targets) {
        if (!t.table_oid || !await First(SAME_RELATION_SQL, [t.table_oid, t.table_schema, t.table_name], client)) { return false }
    }
    return true
}

/** When not visible: only a table whose disappearance was recorded by a scan (it used to be readable) gets 410 table_deleted; anything else is 404. */
export const DeletedOrNotFound = (uid: string, event: RequestEvent, position: string) => async (client: pgClient): Promise<ResponseData> =>
    await IsTableDeleted(client, uid, event.userInfo?.user?.pgRole ?? null)
        ? { ...ResponseApiError({ position, reason: "table_deleted" }), statusCode: 410 }
        : ResponseStatusCode(404)

/** Row that carries the original comments (LIST_SQL, DETAIL_SQL). */
type CommentedRow = { properties: Record<string, unknown> | null, comment: string | null, schema_comment: string | null }

/** One row of GET /tables: display name and group are resolved, and the original comments are not returned (the list carries only interpreted values). */
const toListItem = (row: TableListItem & CommentedRow): TableListItem =>
    ({ ..._.omit(row, ["comment", "schema_comment"]), ...ResolveTableDisplay(row) }) as TableListItem

/** Display names of columns. A kazamap alias is looked up by the current version's column name (keys not in the columns are not returned). */
const withColumnDisplay = (columns: TableColumn[] | null, properties: Record<string, unknown> | null): TableColumn[] | null => {
    if (!columns) { return null }
    const labels = ColumnLabelsOf(properties)
    return columns.map(c => ({ ...c, ...ResolveColumnDisplay(c.name, c.comment, labels) }))
}

const TablesService = () => {

    /** Response of GET /tables/:uid (null when not visible). can_edit_meta is the write_roles check plus the API admin. */
    const getDetail = async (uid: string, event: RequestEvent): Promise<TableDetail | null> => {
        const user = event.userInfo?.user
        const row = await First<TableDetail & { id?: number, table_oid?: string, structure_hash?: string, role_can_edit_meta: boolean }>(
            DETAIL_SQL, [user?.pgRole ?? null, uid])
        if (!row) {
            return null
        }
        const isAdmin = META_ADMIN_ROLES.includes(user?.role ?? "guest")
        // Internal tracking values are not returned.
        return {
            ..._.omit(row, ["id", "table_oid", "structure_hash", "role_can_edit_meta"]),
            ...ResolveTableDisplay(row),
            columns: withColumnDisplay(row.columns, row.properties),
            can_edit_meta: isAdmin || row.role_can_edit_meta === true,
            // A user without pg_role is not shown the name of kazamap's connection role. In strict mode with no role it is not shown to admin either
            // (every operation would be 403 role_required and nothing runs on the connection role).
            effective_role: (user?.pgRole || isAdmin) && !StrictRoleMissing(user?.pgRole) ? row.effective_role : null,
        } as TableDetail
    }

    const metaError = (reason: TableMetaErrorReason, statusCode: number) =>
        ({ ...ResponseApiError({ position: "TABLES_META", reason }), statusCode })

    /**
     * Scan of a single table. Only visible tables (404 otherwise).
     * - POST /tables/:uid/scan: "Update structure" in the data list's context menu. Same lock as POST /tables/scan (concurrent runs are 409 scan_running).
     * - GET /tables/:uid/scan: writes nothing; returns only whether the table differs from the current DB (counts of updated, removed, added). The refresh button on the table screen.
     *   It takes no lock (it does BEGIN for the sampling SAVEPOINT, and rolls back at the end).
     */
    const scanOne = async (uid: string, event: RequestEvent, check: boolean): Promise<ResponseData> => {
        const user = event.userInfo?.user
        // Not visible to a regular user who has no current role.
        if (HidesUserTables(user)) { return ResponseStatusCode(404) }
        const pgRole = user?.pgRole ?? null
        const client = await Client(true)
        try {
            if (!await First(`SELECT 1 FROM (${VISIBLE_TABLES_SQL}) v WHERE v.uid = $2`, [pgRole, uid], client)) {
                return ResponseStatusCode(404)
            }
            if (!check && !await GuardTransaction(client, "scan", user?.uid)) {
                return { ...ResponseApiError({ position: "TABLES_SCAN", reason: "scan_running" }), statusCode: 409 }
            }
            const result = await ScanTables(client, pgRole, user?.uid ?? null, SystemScanScope(), { uid, check })
            if (!check) { await client.query("COMMIT") }
            return ResponseJson(result)
        } finally {
            await RollbackAndRelease(client)
        }
    }

    const refreshError = (reason: TableRefreshErrorReason, statusCode: number) =>
        ({ ...ResponseApiError({ position: "TABLES_REFRESH", reason }), statusCode })

    /**
     * POST /tables/:uid/refresh: starts an MVIEW REFRESH (asynchronous).
     * When started it returns 202 and a TableRefreshStatus (running). Whether it finished is seen with GET /tables/:uid/refresh.
     *
     * SECURITY (REFRESH privileges, role switching):
     * In strict mode with no current role, 403 role_required before borrowing from the dedicated pool
     * -> borrow a connection already in BEGIN from the dedicated REFRESH pool (RefreshClient; not READ ONLY; if the pool is full it returns 429 refresh_busy without waiting.
     *   The target is not checked yet, so even an invisible uid gets 429 when busy, but all that reveals is "busy")
     * -> target (still as kazamap_app; 404 when not visible)
     * -> GuardTransaction("refresh", target uid) (advisory lock per MVIEW; if it cannot be taken, 409 refresh_running)
     * -> 400 when it is not an MVIEW, 409 rescan_required when it vanished or was renamed
     * -> privilege (allowed in REFRESH_INFO_SQL: MAINTAIN on PG17 or later, owner before that; 403 otherwise. This is for the UI; the final decision is PG's)
     * -> set_config('role', effective role, true) (= SET LOCAL ROLE) -> pass the client to StartRefresh (which does the cleanup from then on)
     */
    const startRefresh = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const user = event.userInfo?.user
        const pgRole = user?.pgRole ?? null
        // In strict mode with no current role, and for a regular user who has not chosen a role, 403. Checked before borrowing so no slot of the dedicated pool is used.
        if (RoleMissingFor(user)) { return refreshError("role_required", 403) }
        const client = await RefreshClient()
        if (!client) {
            return refreshError("refresh_busy", 429)
        }
        let handedOff = false
        try {
            const target = await First<RefreshTarget>(REFRESH_TARGET_SQL, [pgRole, uid], client)
            if (!target) {
                return ResponseStatusCode(404)
            }
            // SECURITY (advisory lock): the lock is taken with the uid known to be visible (the tables_info value). Taking it with the path string as is would let anyone hold a lock
            // on an arbitrary string (a hashtext collision could make another MVIEW return 409), and would reveal whether an invisible uid is running (409 / 404).
            if (!await GuardTransaction(client, "refresh", user?.uid, target.uid)) {
                return refreshError("refresh_running", 409)
            }
            if (target.table_type !== "mview") {
                return refreshError("not_mview", 400)
            }
            if (!target.name_matches || !target.refresh) {
                return refreshError("rescan_required", 409)
            }
            if (!target.refresh.allowed) {
                return refreshError("forbidden", 403)
            }
            if (pgRole) {
                await Rows("SELECT pg_catalog.set_config('role', $1, true)", [pgRole], client)
            }
            const status = StartRefresh(client, target, event.userInfo?.user?.uid ?? null)
            handedOff = true
            return { ...ResponseJson([status]), statusCode: 202 }
        } finally {
            if (!handedOff) {
                await RollbackAndRelease(client)
            }
        }
    }

    /**
     * GET /tables/:uid/refresh: REFRESH status (404 when not visible).
     * A REFRESH running in this process uses the in-memory state (still running between COMMIT and lock release). Otherwise pg_locks is used to see
     * whether one is running (also those started by another instance or user); if none is running, this process's last result or idle is returned.
     */
    const getRefreshStatus = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const visible = await First(VISIBLE_UID_SQL, [event.userInfo?.user?.pgRole ?? null, uid])
        if (!visible) {
            return ResponseStatusCode(404)
        }
        const local = LocalRefreshStatus(uid, {
            uid: event.userInfo?.user?.uid ?? null, isAdmin: META_ADMIN_ROLES.includes(event.userInfo?.user?.role ?? "guest"),
        })
        if (local?.status === "running") {
            return ResponseJson([local])
        }
        const status: TableRefreshStatus = await IsGuardLockHeld("refresh", uid)
            ? { ...IDLE_REFRESH_STATUS, status: "running" }
            : local ?? IDLE_REFRESH_STATUS
        return ResponseJson([status])
    }

    const geometryError = (reason: TableGeometryErrorReason, statusCode: number, message?: string, detail?: unknown) =>
        ({ ...ResponseApiError({ position: "TABLES_GEOMETRY", reason, ...(message ? { message } : {}), ...(detail ? { detail } : {}) }), statusCode })

    /**
     * POST /tables/:uid/geometry: adds a geometry later to an imported table. Body TableGeometryRequest,
     * response TableGeometryResult. Done in one transaction; on failure nothing is left behind.
     *
     * SECURITY (target restriction, role switching):
     * BEGIN -> GuardTransaction("geometry", uid) (advisory lock per table; if it cannot be taken, 409 busy)
     * -> validate the body (400) -> target (still as kazamap_app; 404 when not visible; the paired base for a _live)
     * -> 403 not_imported unless it is a table imported by kazamap (type = 'kazamap', table_type = 'table'; kazamap never changes the user's own tables)
     * -> 409 rescan_required when it vanished or was renamed (base or _live)
     * -> ApplyTableGeometry (inside: SET LOCAL ROLE effective role -> DDL / UPDATE -> restore the role and scan) -> COMMIT.
     * The final privilege decision is PG's (ALTER TABLE is owner only; 42501 -> 403 permission_denied).
     */
    const addGeometry = async (uid: string, params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
        const user = event.userInfo?.user
        const pgRole = user?.pgRole ?? null
        // In strict mode with no current role, and for a regular user who has not chosen a role, 403.
        if (RoleMissingFor(user)) { return geometryError("role_required", 403) }
        const parsed = ParseTableGeometryRequest(params.data)
        if (!parsed.ok) {
            return geometryError("invalid_request", 400, undefined, parsed.issues)
        }
        const roleLogin = UsesRoleLogin(pgRole)
        // code_join and geocode may read region masters: when the copy is missing or stale, copy it before borrowing a connection
        // (so no connection is held while waiting for a lock).
        if (["code_join", "geocode"].includes(parsed.request.geometry.type)) { await EnsureRegionMasters() }
        const client = await Client(true)
        try {
            const target = await First<TableGeometryTarget>(GEOMETRY_TARGET_SQL, [pgRole, uid], client)
            if (!target) {
                return ResponseStatusCode(404)
            }
            // The lock is taken on the base's uid (so the same table is serialized even when the _live uid is given).
            if (!await GuardTransaction(client, "geometry", user?.uid, target.uid)) {
                return geometryError("busy", 409)
            }
            if (target.type !== "kazamap" || target.table_type !== "table") {
                return geometryError("not_imported", 403)
            }
            if (!target.name_matches || target.live_name_matches === false) {
                return geometryError("rescan_required", 409)
            }
            const scan = () => ScanAfterWrite(client, pgRole, user?.uid ?? null)
            if (!roleLogin) {
                const result = await ApplyTableGeometry(client, target, parsed.request, pgRole, { switchRole: true, afterWrite: scan, userUid: user?.uid ?? null })
                await Query({ text: "COMMIT" }, client)
                AuditLog("TABLES", "geometry", AuditActorOf(event), { table_uid: target.uid, column: result.column })
                return ResponseJson([result])
            }
            // Strict mode: DDL / UPDATE run on the pg_role login connection. The lock, the scan and tables_info use the kazamap_app connection (this transaction).
            // The login connection is COMMITted first, then the scan runs (READ COMMITTED, so the next statement sees the committed table).
            // If the scan fails the table change remains (the next scan puts it into tables_info; the uid is carried over by matching (schema, name)).
            const work = await UserRoleClient(pgRole)
            // While waiting for a statement on the login connection (up to transaction.geometry's statement_timeout), this transaction stays idle holding the lock.
            // The idle limit (60 seconds) is lifted so it is not cut off (the wait is bounded by the login connection's timeouts; it COMMITs right after it ends).
            await Rows("SELECT pg_catalog.set_config('idle_in_transaction_session_timeout', '0', true)", [], client)
            let result: TableGeometryResult
            try {
                await GuardTransaction(work, "geometry", user?.uid, target.uid, { lock: false })
                result = await ApplyTableGeometry(work, target, parsed.request, pgRole, {
                    switchRole: false,
                    // Reading the shape of region masters and writing properties is done on the kazamap_app connection.
                    apiClient: client, userUid: user?.uid ?? null,
                    afterWrite: async () => { await Query({ text: "COMMIT" }, work) },
                })
            } finally {
                await RollbackAndRelease(work)
            }
            try {
                await scan()
            } catch (e) {
                console.warn("[TABLES_GEOMETRY]", "scan after the geometry was added failed; rescan the tables", uid, (e as Error)?.message)
            }
            await Query({ text: "COMMIT" }, client)
            AuditLog("TABLES", "geometry", AuditActorOf(event), { table_uid: target.uid, column: result.column })
            return ResponseJson([result])
        } catch (e) {
            if (e instanceof TableGeometryError) {
                return geometryError(e.reason, e.statusCode, e.pgMessage)
            }
            if (e instanceof RoleNotConfiguredError) {
                return geometryError(e.reason, e.statusCode)
            }
            throw e
        } finally {
            // Nothing to do if already COMMITted (it only warns).
            await RollbackAndRelease(client)
        }
    }

    /** GET /tables/:uid/sample (inference and map for the screen that adds a geometry later; READ ONLY, effective role). */
    const getSample = (uid: string, event: RequestEvent) =>
        WithUserTable(uid, event, "TABLES_SAMPLE", async (client, meta) => ResponseJson([await FetchTableSample(client, meta)]))

    /** GET /tables/:uid/rows */
    const getRows = (uid: string, params: RequestParams, event: RequestEvent) =>
        WithUserTable(uid, event, "TABLES_ROWS", async (client, meta) =>
            ResponseJson(await FetchRowsBlock(client, meta, (params.queryString ?? {}) as Partial<Record<keyof RowsQuery, unknown>>)))

    /**
     * GET /tables/:uid/rows/distinct?column=&search=&filter= (picking a filter value from the grid's value list; the response is RowsDistinct).
     * Its shape differs from :pk (a URL-encoded JSON array), so it is matched before rows/:pk.
     */
    const getRowsDistinct = (uid: string, params: RequestParams, event: RequestEvent) =>
        WithUserTable(uid, event, "TABLES_ROWS", async (client, meta) =>
            ResponseJson(await FetchRowsDistinct(client, meta, (params.queryString ?? {}) as Record<string, unknown>)))

    /** GET /tables/:uid/rows/:pk (the map popup). :pk is a URL-encoded JSON array. */
    const getRow = (uid: string, rawKey: string, event: RequestEvent) =>
        WithUserTable(uid, event, "TABLES_ROWS", async (client, meta) => {
            const row = await FetchRowByKey(client, meta, decodePathSegment(rawKey))
            return row ? ResponseJson(row) : ResponseStatusCode(404)
        })

    /**
     * GET /tables/:uid/rows/:pk/geom/:column (edit a geometry on the map). The response is TableRowGeom.
     * 400 invalid_column (not in geom_columns), not_editable_geom (detail.code), 413 too_many_vertices, 404 (no such row).
     * SECURITY (role switching): withUserTable (READ ONLY). The column name is matched in FetchRowGeom.
     */
    const getRowGeom = (uid: string, rawKey: string, rawColumn: string, event: RequestEvent) =>
        WithUserTable(uid, event, "TABLES_ROWS", async (client, meta) => {
            const geom = await FetchRowGeom(client, meta, decodePathSegment(rawKey), decodePathSegment(rawColumn))
            return geom ? ResponseJson(geom) : ResponseStatusCode(404)
        })

    /**
     * Fills in the name of the person who wrote a version (display_name of users_live) and the revert source (row_reverts).
     * Looked up on kazamap_app after the WithUserTable transaction ends (the strict-mode login connection may not see kazamap's schema,
     * and in simple mode it would mean holding two connections). Only the kz_id of versions that the effective role can read and that are returned are looked up.
     */
    const withVersionInfo = async <T extends TableVersionHead>(uid: string, heads: T[]): Promise<T[]> => {
        if (_.isEmpty(heads)) { return heads }
        const uids = _.uniq(heads.map(h => h.created_user_uid).filter((u): u is string => !!u))
        const rows = _.isEmpty(uids) ? [] : await Rows<{ uid: string, display_name: string | null }>(
            "SELECT u.uid::text AS uid, u.display_name FROM $T{users_live} u WHERE u.uid::text = ANY($1::text[])", [uids]) ?? []
        const names = new Map(rows.map(r => [r.uid, r.display_name]))
        const reverts = await Rows<{ kz_id: string, reverted_from_kz_id: string }>(
            "SELECT r.kz_id, r.reverted_from_kz_id FROM $T{row_reverts} r WHERE r.table_uid = $1 AND r.kz_id = ANY($2::text[])",
            [uid, heads.map(h => h.kz_id)]) ?? []
        const from = new Map(reverts.map(r => [r.kz_id, r.reverted_from_kz_id]))
        return heads.map(h => ({
            ...h,
            created_user_name: h.created_user_uid ? names.get(h.created_user_uid) ?? null : null,
            reverted_from_kz_id: from.get(h.kz_id) ?? null,
        }))
    }

    /**
     * GET /tables/:uid/rows/:key/versions: versions of one entity, newest first. The response is TableRowVersions.
     * 404 when it is not an append _live or the base's common version columns cannot be read; 404 when there are no versions.
     * SECURITY (role switching): withUserTable (READ ONLY). Identifiers and what is read are in manager/table_history.ts.
     */
    const getRowVersions = async (uid: string, rawKey: string, params: RequestParams, event: RequestEvent) => {
        let found = null as TableRowVersions | null
        const res = await WithUserTable(uid, event, "TABLES_HISTORY", async (client, meta) => {
            found = await FetchRowVersions(client, meta, decodePathSegment(rawKey), params.queryString ?? {})
            return found ? ResponseJson(found) : ResponseStatusCode(404)
        })
        return found ? ResponseJson({ ...found, versions: await withVersionInfo(uid, found.versions) }) : res
    }

    /** GET /tables/:uid/versions/:kz_id: all values of one version. The response is TableVersionDetail. */
    const getVersion = async (uid: string, rawId: string, event: RequestEvent) => {
        let found = null as TableVersionDetail | null
        const res = await WithUserTable(uid, event, "TABLES_HISTORY", async (client, meta) => {
            found = await FetchVersion(client, meta, decodePathSegment(rawId))
            return found ? ResponseJson(found) : ResponseStatusCode(404)
        })
        return found ? ResponseJson((await withVersionInfo(uid, [found]))[0]) : res
    }

    /** GET /tables/:uid/changes: list of changes of the whole table (a period is required). The response is TableChanges. */
    const getChanges = async (uid: string, params: RequestParams, event: RequestEvent) => {
        let found = null as TableChanges | null
        const res = await WithUserTable(uid, event, "TABLES_HISTORY", async (client, meta) => {
            found = await FetchChanges(client, meta, params.queryString ?? {})
            return ResponseJson(found)
        })
        return found ? ResponseJson({ ...found, changes: await withVersionInfo(uid, found.changes) }) : res
    }

    /** GET /tables/:uid/rows/:pk/rank (jump from the map to the grid). sort / dir / filter are the same as rows. */
    const getRowRank = (uid: string, rawKey: string, params: RequestParams, event: RequestEvent) =>
        WithUserTable(uid, event, "TABLES_ROWS", async (client, meta) => {
            const rank = await FetchRowRank(client, meta, (params.queryString ?? {}) as Partial<Record<keyof RowsQuery, unknown>>, decodePathSegment(rawKey))
            return rank ? ResponseJson(rank) : ResponseStatusCode(404)
        })

    /**
     * POST /tables/:uid/rows: saves direct edits. The body is RowChanges, the response RowChangesResult.
     * One transaction does delete -> update -> insert. A conflict (0 rows updated) is 409 conflict (detail.conflicts has the current rows);
     * a failed statement puts the position, SQLSTATE, constraint name and column in detail (message is PG's message). Both ROLLBACK everything.
     * An append _live INSERTs versions into the base and REFRESHes the _live (ApplyAppendChanges in manager/table_edit.ts).
     *
     * SECURITY (role switching): withUserTable (not READ ONLY). The final privilege decision is PG's (42501 -> 403).
     */
    const saveRows = (uid: string, params: RequestParams, event: RequestEvent) =>
        WithUserTable(uid, event, "TABLES_EDIT", async (client, meta) => {
            if (meta.append_base && !meta.append_base.name_matches) {
                return { ...ResponseApiError({ position: "TABLES_EDIT", reason: "rescan_required" }), statusCode: 409 }
            }
            const result = await ApplyRowChanges(client, meta, params.data, event.userInfo?.user?.uid ?? null)
            await Query({ text: "COMMIT" }, client)
            AuditLog("TABLES", "edit", AuditActorOf(event), { table_uid: uid, inserted: result.inserted, updated: result.updated, deleted: result.deleted })
            return ResponseJson(result)
        }, { operation: "edit" })

    /**
     * POST /tables/:uid/rows/:key/revert: reverts to an earlier version. The body is RowRevertRequest, the response RowRevertResult.
     * An invalid target is 400 invalid_revert (detail.code), a latest version of the entity that is not base is 409 conflict (detail.latest_kz_id),
     * unreadable versions or not an append _live is 404, no write or REFRESH privilege is 403. All of them ROLLBACK everything.
     * After COMMIT it is recorded in row_reverts on kazamap_app (the strict-mode login connection cannot see kazamap's schema).
     * If recording fails the version is already added, so 200 is returned with a warning.
     *
     * SECURITY (role switching): withUserTable (operation "edit", same as saveRows). For privileges and conflicts see ApplyRowRevert in manager/table_history.ts.
     */
    const revertRow = async (uid: string, rawKey: string, params: RequestParams, event: RequestEvent) => {
        const userUid = event.userInfo?.user?.uid ?? null
        let done = null as RowRevertResult | null
        const res = await WithUserTable(uid, event, "TABLES_REVERT", async (client, meta) => {
            const result = await ApplyRowRevert(client, meta, decodePathSegment(rawKey), params.data, userUid)
            await Query({ text: "COMMIT" }, client)
            AuditLog("TABLES", "revert", AuditActorOf(event), { table_uid: uid, kz_uid: result.kz_uid, kz_id: result.kz_id, reverted_from_kz_id: result.reverted_from_kz_id })
            // Recorded only when the COMMIT succeeded.
            done = result
            return ResponseJson(result)
        }, { operation: "edit" })
        if (!done) { return res }
        const result = done as RowRevertResult
        try {
            await Rows(`INSERT INTO $T{row_reverts} (created_user_uid, table_uid, kz_uid, kz_id, reverted_from_kz_id) VALUES ($1, $2, $3, $4, $5)`,
                [userUid, uid, result.kz_uid, result.kz_id, result.reverted_from_kz_id])
        } catch (e) {
            console.warn("[TABLES_REVERT]", "record failed", uid, result.kz_id, (e as Error)?.message)
        }
        return res
    }

    /**
     * GET /tables: tables the effective role may view
     * GET /tables/:uid: metadata + effective role's privileges + estimated row count (404 when not visible)
     * GET /tables/:uid/rows: one block (100 rows)
     * GET /tables/:uid/rows/distinct: distinct column values and row counts (picking a filter value)
     * GET /tables/:uid/rows/:pk/geom/:column: geometry of one row to edit on the map
     * GET /tables/:uid/rows/:key/versions, /versions/:kz_id, /changes: version history of an append _live
     * GET /tables/:uid/refresh: MVIEW REFRESH status
     * GET /tables/:uid/sample: strings of the first rows (the screen that adds a geometry later)
     * GET /tables/:uid/scan: whether the structure differs from the current DB (writes nothing; scanOne)
     */
    const get_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const pgRole = event.userInfo?.user?.pgRole ?? null
            const uid = _.first(params.path ?? [])

            // A regular user with no current role is not shown tables visible on the connection role.
            const hidden = HidesUserTables(event.userInfo?.user)
            if (!uid) {
                return ResponseJson(hidden ? [] : (await Rows<TableListItem & CommentedRow>(LIST_SQL, [pgRole]) ?? []).map(toListItem))
            }
            const sub = params.path!.slice(1)
            // Rows, changes, versions and the first rows get 403 role_required from WithUserTable (the screen shows the role message). The rest (detail, metadata history, REFRESH status, scan) are 404, same as not visible.
            if (hidden && !["rows", "changes", "versions", "sample"].includes(sub[0] ?? "")) {
                return ResponseStatusCode(404)
            }
            if (_.isEqual(sub, ["rows"])) {
                return getRows(uid, params, event)
            }
            if (_.isEqual(sub, ["rows", "distinct"])) {
                return getRowsDistinct(uid, params, event)
            }
            if (sub.length === 2 && sub[0] === "rows") {
                return getRow(uid, sub[1], event)
            }
            if (sub.length === 3 && sub[0] === "rows" && sub[2] === "rank") {
                return getRowRank(uid, sub[1], params, event)
            }
            if (sub.length === 4 && sub[0] === "rows" && sub[2] === "geom") {
                return getRowGeom(uid, sub[1], sub[3], event)
            }
            if (sub.length === 3 && sub[0] === "rows" && sub[2] === "versions") {
                return getRowVersions(uid, sub[1], params, event)
            }
            if (sub.length === 2 && sub[0] === "versions") {
                return getVersion(uid, sub[1], event)
            }
            if (_.isEqual(sub, ["changes"])) {
                return getChanges(uid, params, event)
            }
            if (_.isEqual(sub, ["refresh"])) {
                return getRefreshStatus(uid, event)
            }
            if (_.isEqual(sub, ["sample"])) {
                return getSample(uid, event)
            }
            if (_.isEqual(sub, ["scan"])) {
                return scanOne(uid, event, true)
            }
            if (_.isEqual(sub, ["history"])) {
                const rows = await Rows<TableHistoryEntry>(HISTORY_SQL, [pgRole, uid, TABLE_HISTORY_LIMIT]) ?? []
                return _.isEmpty(rows) ? ResponseStatusCode(404) : ResponseJson(rows)
            }
            if (!_.isEmpty(sub)) {
                return ResponseStatusCode(404)
            }
            const detail = await getDetail(uid, event)
            return detail ? ResponseJson(detail) : ResponseStatusCode(404)
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * PUT /tables/:uid: partial update of metadata (key_columns, is_hidden, tags, overview, label, group, column_labels, column_filters). The response is the same detail as GET /tables/:uid.
     *
     * SECURITY (authorization, writes to tables_info):
     * BEGIN -> GuardTransaction("meta"; the advisory lock is shared with the scan; if it cannot be taken, 409 busy)
     * -> the live row and privileges of the target (404 when not visible; 403 when the effective role is not in write_roles and the caller is not an API admin)
     * -> validate the body (400) -> 409 conflict when base_updated_at differs from live
     * -> do nothing when no value changes; otherwise META_INSERT_SQL (re-checks the latest row and base in the same statement; 0 rows is 409) -> COMMIT.
     * Authorization is decided only inside the API (the user's table is not touched, so there is no role switching).
     */
    const put_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const user = event.userInfo?.user
            const uid = _.first(params.path ?? [])
            // Not visible to a regular user with no current role (the connection role's write_roles must not let them edit metadata).
            if (!uid || (params.path ?? []).length !== 1 || HidesUserTables(user)) {
                return ResponseStatusCode(404)
            }
            const isAdmin = META_ADMIN_ROLES.includes(user?.role ?? "guest")
            const client = await Client(true)
            try {
                if (!await GuardTransaction(client, "meta", user?.uid)) {
                    return metaError("busy", 409)
                }
                const target = await First<MetaTarget>(META_TARGET_SQL, [user?.pgRole ?? null, uid], client)
                if (!target) {
                    return ResponseStatusCode(404)
                }
                if (!isAdmin && target.role_can_edit_meta !== true) {
                    return metaError("forbidden", 403)
                }
                const { base, values } = ResolveMetaUpdate(target, params.data)
                if (!IsSameBase(target, base)) {
                    return metaError("conflict", 409)
                }
                if (values) {
                    const inserted = await First(META_INSERT_SQL, [
                        uid, base, user?.uid ?? null, values.properties === null ? null : JSON.stringify(values.properties), values.tags, values.is_hidden,
                    ], client)
                    if (!inserted) {
                        return metaError("conflict", 409)
                    }
                }
                await Query({ text: "COMMIT" }, client)
            } catch (e) {
                if (e instanceof TableMetaError) {
                    return metaError(e.reason, 400)
                }
                throw e
            } finally {
                // Nothing to do if already COMMITted (it only warns). Rolled back on an early return / throw.
                await RollbackAndRelease(client)
            }
            const detail = await getDetail(uid, event)
            return detail ? ResponseJson(detail) : ResponseStatusCode(404)
        },
        { role: "user" },
    ]

    /**
     * POST /tables/:uid/layer: registers a layer for map display with the tile-server.
     * Body { geom_column, filter?, columns?, refresh? } (with filter it is a filtered mode; columns are the reference label columns). The response is TableLayer.
     * refresh: true re-fetches tiles after saving edits: the layer is decided the same way, then
     * POST /layers/:id/refresh (bump_cache_buster) is called and a tile_url with a new ?v= is returned (extent is not computed, null).
     * refresh is ignored unless the effective role has INSERT / UPDATE / DELETE on the table (the base for an append _live) (CanWriteTable).
     * Without a filter, if the table's zoom simplification (properties.overview) is "on", or automatic (unset) and the estimated row count
     * exceeds TABLE_OVERVIEW_ROW_THRESHOLD, a low-zoom layer is also registered and put into overview (cache, asynchronous; with refresh a rebuild is queued).
     * "off" does not create one. If the low-zoom layer fails, the table layer is still returned (overview: null).
     * POST /tables/:uid/rows: saves direct edits (saveRows)
     * POST /tables/:uid/refresh: starts an MVIEW REFRESH (startRefresh)
     * POST /tables/:uid/geometry: adds a geometry later (addGeometry)
     *
     * SECURITY (privileges, role switching):
     * - Before registering, the layer's SQL is run with LIMIT 0 as the effective role to check privileges (403). For a user without pg_role, the tile-server's
     *   connection role may hold broader privileges than kazamap_app, so this is the only check made with kazamap_app's privileges (RLS excluded).
     * - The initial extent is computed in the same transaction (effective role). The HTTP call to the tile-server is made after the transaction is closed.
     * - The low-zoom layer's SQL is also checked with LIMIT 0 (inside a SAVEPOINT; on failure only the low-zoom layer is skipped).
     * - When not visible: only a table whose disappearance was recorded by a scan (it used to be readable) gets 410 table_deleted; anything else is 404.
     * - columns are matched against columns of tables_info by ResolveLayerColumns (a single rejected column is 400 invalid_columns).
     *   The low-zoom layer does not depend on columns (it is collected points), so the same level is reused even when columns differ.
     */
    const post_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, action, ...rest] = params.path ?? []
            if (uid && action === "rows" && !rest.length) {
                return saveRows(uid, params, event)
            }
            if (uid && action === "rows" && rest.length === 2 && rest[1] === "revert") {
                return revertRow(uid, rest[0], params, event)
            }
            if (uid && action === "refresh" && !rest.length) {
                return startRefresh(uid, event)
            }
            if (uid && action === "scan" && !rest.length) {
                return scanOne(uid, event, false)
            }
            if (uid && action === "geometry" && !rest.length) {
                return addGeometry(uid, params, event)
            }
            if (!uid || action !== "layer" || rest.length) {
                return ResponseStatusCode(404)
            }
            const pgRole = event.userInfo?.user?.pgRole ?? null
            const data = (params.data ?? {}) as AnyObject
            // Prepared inside the transaction (HTTP is done after the transaction is closed).
            const prepared: {
                built?: ReturnType<typeof BuildTableLayerSql>, overview?: ReturnType<typeof BuildTableOverviewSql>, extent?: TableLayer["extent"],
                refresh?: boolean, overviewSetting?: TableOverviewSetting | null,
            } = {}
            const res = await WithUserTable(uid, event, "TABLES_LAYER", async (client, meta) => {
                const built = BuildTableLayerSql(meta, data.geom_column, data.filter, { columns: data.columns })
                await Query({ text: `SELECT * FROM (${built.sql}) s LIMIT 0`, values: built.values, expandSchema: false }, client)
                prepared.built = built
                // Only users who can write may rebuild (so a read-only user cannot keep queuing low-zoom layer rebuilds).
                prepared.refresh = data.refresh === true && await CanWriteTable(client, meta)
                prepared.extent = prepared.refresh ? null : await EstimateExtent(client, meta, built.geom)
                // No low-zoom layer is created with a filter (every filter change would read the whole table and add cache layers). With a filter the table layer draws.
                // No low-zoom layer when zoom simplification is off (and no check either).
                prepared.overviewSetting = OverviewSettingOf(meta.properties)
                prepared.overview = built.plan.filterSql.length || prepared.overviewSetting === "off"
                    ? null : await CheckOverviewSql(client, BuildTableOverviewSql(meta, built), uid)
                return ResponseJson([])
            }, { onMissing: DeletedOrNotFound(uid, event, "TABLES_LAYER") })
            const { built, overview: overviewSql = null, extent = null, refresh = false, overviewSetting = null } = prepared
            if (!built) {
                return res
            }
            try {
                const registered = await RegisterTableLayer(uid, built, pgRole)
                const row = refresh ? await RefreshTableLayer(registered.layer_id) : registered
                // After saving edits, the saved-layer level of this table is rebuilt too (not awaited; failures are only logged).
                if (refresh) { void RebuildSavedOverviews(uid) }
                const endpoint = (GetConfig<AppConfig>("app") || {}).tile_server_endpoint || "/tiles"
                const estimate = registered.row_count_estimate ?? row.row_count_estimate ?? null
                const overview = overviewSql && WantsOverview(overviewSetting, estimate)
                    ? await ResolveTableOverview(uid, overviewSql, pgRole, { refresh, endpoint }).catch(e => {
                        console.warn("[TABLES_LAYER]", "overview layer failed", uid, (e as Error)?.message)
                        return null
                    })
                    : null
                const layer: TableLayer = {
                    layer_id: row.layer_id,
                    tile_url: TileUrl(row, endpoint),
                    source_layer: row.layer_id,
                    key_property: built.plan.keyKind === "offset" ? null : TABLE_LAYER_KEY_PROPERTY,
                    key_kind: built.plan.keyKind,
                    geom_column: built.geom.name,
                    geom_type: built.geom.geom_type,
                    srid: built.geom.srid,
                    extent,
                    overview,
                    row_count_estimate: estimate,
                }
                return ResponseJson(layer)
            } catch (e) {
                if (!(e instanceof TableLayerError)) { throw e }
                return { ...ResponseApiError({ position: "TABLES_LAYER", reason: e.reason }), statusCode: e.statusCode }
            }
        },
        { role: "user", enableSubPath: true },
    ]

    /** POST /tables/scan: runs the scan and returns {added, updated, removed, unchanged} (concurrent runs are 409). */
    const post_scan: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent) => {
            // A regular user with no current role must not read all tables visible on the connection role (counts are not returned either).
            if (HidesUserTables(event.userInfo?.user)) {
                return { ...ResponseApiError({ position: "TABLES_SCAN", reason: "role_required" }), statusCode: 403 }
            }
            const pgRole = event.userInfo?.user?.pgRole ?? null
            const client = await Client(true)
            try {
                if (!await GuardTransaction(client, "scan", event.userInfo?.user?.uid)) {
                    return { ...ResponseApiError({ position: "TABLES_SCAN", reason: "scan_running" }), statusCode: 409 }
                }
                const result = await ScanTables(client, pgRole, event.userInfo?.user?.uid ?? null, SystemScanScope())
                await client.query("COMMIT")
                return ResponseJson(result)
            } finally {
                // Nothing to do if already COMMITted (it only warns).
                await RollbackAndRelease(client)
            }
        },
        { role: "user" },
    ]

    return {
        get_index,
        post_index,
        put_index,
        post_scan,
    }
}

export default TablesService
