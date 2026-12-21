import _ from "ansuko"
import { First, GetSqlMode, GetSystemPrefix, GetSystemSchemaName, Query, Rows, pgClient } from "kazamap-shared/helpers/db"
import { TablesScanResult } from "kazamap-shared/types/tables"
import { TileCacheSchema, TileSystemSchema } from "@src/manager/tile_schemas"
import { GetTransactionConfig } from "./db_guard"
import { TypeNameSql } from "./pg_type"

// Table scan.
// Reading the catalog -> computing structure_hash -> diffing -> INSERT, all in one statement (SCAN_SQL).
// tables_info has a FOR EACH STATEMENT refresh_mview trigger, so one statement means a single REFRESH.
//
// Shared parameters (numbered the same in SAMPLE_TARGETS_SQL and SCAN_SQL)
//   $1 = effective role (null means current_user = kazamap_app)
//   $2 = schemas excluded entirely (the tile server's system schemas)
//   $3 = kazamap's system schema / $4 = system_prefix
//        -> relations in $3 whose relname starts with $4 are excluded. An empty prefix excludes the whole schema.

// Relations to scan. has_table_privilege gets COALESCE($1, current_user), as in PRIVILEGES_SQL.
// SECURITY (search_path hijacking): runs with kazamap's connection search_path (only pg_catalog, pg_temp), but as an extra guard
// functions are qualified with pg_catalog and only operators with an exact match for both operand types in pg_catalog are used
// (there is none for oid and integer or oid and regclass, hence 0::oid and ::regclass::oid).
// - relkind: tables, partitioned parents, views, MVIEWs, foreign tables. Partitions are excluded.
// - Objects belonging to extensions (PostGIS spatial_ref_sys etc.; pg_depend deptype = 'e') are excluded.
const TARGET_RELKINDS_SQL = `('r', 'p', 'v', 'm', 'f')`
const REL_FILTER_SQL = `
          c.relkind IN ${TARGET_RELKINDS_SQL}
      AND NOT c.relispartition
      AND n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
      AND n.nspname <> 'information_schema'
      AND n.nspname <> ALL($2::text[])
      AND NOT COALESCE(n.nspname = $3::text AND pg_catalog.starts_with(c.relname::text, COALESCE($4::text, '')), false)
      AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend d
          WHERE d.classid = 'pg_catalog.pg_class'::regclass::oid AND d.objid = c.oid AND d.deptype = 'e'
      )
      AND pg_catalog.has_table_privilege(COALESCE($1::name, current_user), c.oid, 'SELECT')
`

// Scan of a single table (the data list's context menu "refresh structure", and the table view's refresh checking for changes).
// $n = tables_info uid (null for all). Restricts to relations matching the oid or (schema, name) of that uid's latest row
// (the same two as the scan's matching m1 / m2, so renames and re-creations are picked up). uid is CHAR(19), so it is cast to bpchar.
const onlyUidFilterSql = (n: number) => `
      AND ($${n}::text IS NULL OR EXISTS (
          SELECT 1 FROM (
              SELECT o.table_oid, o.table_schema, o.table_name FROM $T{tables_info} o
              WHERE o.uid = $${n}::bpchar ORDER BY o.created_at DESC, o.id DESC LIMIT 1
          ) o
          WHERE o.table_oid = c.oid OR (o.table_schema = n.nspname::text AND o.table_name = c.relname::text)
      ))
`

// Geometry columns without an SRID in their type, sampled one row each.
//
// SECURITY (identifiers): the sampling SQL is built with PostgreSQL's format('%I'). ST_SRID is qualified with the PostGIS
// schema (independent of search_path).
// SECURITY (whose privileges): sampling reads user tables as the connection role (kazamap_app).
// - Views and foreign tables are not sampled. Functions inside a view run with the reader's privileges, so anyone able to create
//   a view could run arbitrary functions with kazamap_app's privileges. Foreign tables would query a remote server.
// - Tables are read with row_security = off. RLS policy expressions also run with the reader's privileges, so tables with RLS
//   raise an error (and are not sampled) instead of evaluating the policy.
// - Columns the connection role cannot read are skipped (they stay unknown_srid).
// When changing: never sample views or foreign tables, and never turn row_security back on for sampling.
const SAMPLE_TARGETS_SQL = `
SELECT
    c.oid::int8 AS oid,
    a.attnum::int AS attnum,
    pg_catalog.format('SELECT %I.st_srid(%I) AS srid FROM %I.%I WHERE %I IS NOT NULL LIMIT 1',
           pn.nspname, a.attname, n.nspname, c.relname, a.attname) AS sql
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
JOIN pg_catalog.pg_extension e ON e.extname = 'postgis' AND t.typnamespace = e.extnamespace
JOIN pg_catalog.pg_namespace pn ON pn.oid = e.extnamespace
WHERE ${REL_FILTER_SQL}
  ${onlyUidFilterSql(5)}
  AND c.relkind IN ('r', 'p', 'm')
  AND t.typname = 'geometry'
  AND (pg_catalog.regexp_match(pg_catalog.format_type(a.atttypid, a.atttypmod), ',(\\d+)\\)$')) IS NULL
  AND pg_catalog.has_schema_privilege(current_user, n.oid, 'USAGE')
  AND pg_catalog.has_column_privilege(current_user, c.oid, a.attnum, 'SELECT')
ORDER BY c.oid, a.attnum
`

// Main statement. $5 = sampling results [{oid, attnum, srid}] (jsonb), $6 = uid of the user running the scan (created_user_uid),
// $7 = tables_info uid for a single-table scan (null for all). With write false, nothing is inserted and only counts are returned
// (just to see whether anything changed).
//
// Geometry column type, SRID and dimensions are taken from format_type() output ("geometry(PointZ,4326)", the string PostGIS's
// typmod_out produces), not from postgis_typmod_type() etc. Calling PostGIS functions directly would depend on search_path where
// PostGIS is installed outside public.
//
// ACL
// - When relacl is NULL, acldefault() supplies the default ACL (owner has all privileges). Includes owner and PUBLIC (grantee = 0).
// - Restricted to roles that also have schema USAGE. When a table grantee is PUBLIC, every role with schema USAGE qualifies.
// - Column-level grants (attacl) go into columns[].read_roles / write_roles.
// - Roles are kept by name (PUBLIC as 'PUBLIC').
//
// Matching: only live rows, by oid (plus matching table_type) first, then by (schema, name).
// Both use DISTINCT ON for 1-to-1 matches, so one scan never inserts two rows for the same uid (which would make REFRESH fail on
// live's UNIQUE index).
// Removed means "not found in pg_class by oid nor by (schema, name)". Not being visible to the current role changes nothing.
const scanSql = (write: boolean) => `
WITH rel AS (
    SELECT c.oid, c.relkind, c.relname, c.relowner, c.relacl,
           n.oid AS nsp_oid, n.nspname, n.nspowner, n.nspacl
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${REL_FILTER_SQL}
    ${onlyUidFilterSql(7)}
)
, postgis AS (
    SELECT extnamespace AS nsp FROM pg_catalog.pg_extension WHERE extname = 'postgis'
)
, sampled AS (
    SELECT (s->>'oid')::oid AS oid, (s->>'attnum')::int AS attnum, (s->>'srid')::int AS srid
    FROM pg_catalog.jsonb_array_elements(COALESCE($5::jsonb, '[]'::jsonb)) s
)
-- Roles with USAGE on the schema (grantee = 0 is PUBLIC)
, nsp_usage AS (
    SELECT DISTINCT r.nsp_oid, x.grantee
    FROM (SELECT DISTINCT nsp_oid, nspowner, nspacl FROM rel) r
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(r.nspacl, pg_catalog.acldefault('n', r.nspowner))) x
    WHERE x.privilege_type = 'USAGE'
)
-- Table-level privileges. kind = read (SELECT) / write (INSERT, UPDATE, DELETE)
, tbl_grant AS (
    SELECT r.oid, r.nsp_oid,
           CASE WHEN x.privilege_type = 'SELECT' THEN 'read' ELSE 'write' END AS kind,
           x.grantee
    FROM rel r
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(r.relacl, pg_catalog.acldefault('r', r.relowner))) x
    WHERE x.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
)
-- Column-level privileges. kind = read (SELECT) / write (INSERT, UPDATE)
, col_grant AS (
    SELECT a.attrelid AS oid, a.attnum, r.nsp_oid,
           CASE WHEN x.privilege_type = 'SELECT' THEN 'read' ELSE 'write' END AS kind,
           x.grantee
    FROM rel r
    JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
    CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) x
    WHERE x.privilege_type IN ('SELECT', 'INSERT', 'UPDATE')
)
-- Effective grantees, matched against USAGE on the schema (attnum = 0 is table-level)
, eff_grant AS (
    SELECT DISTINCT g.oid, g.attnum, g.kind, g.grantee
    FROM (
        SELECT oid, 0 AS attnum, nsp_oid, kind, grantee FROM tbl_grant
        UNION ALL
        SELECT oid, attnum, nsp_oid, kind, grantee FROM col_grant
    ) t
    CROSS JOIN LATERAL (
        -- A named role: whether the role itself has USAGE on the schema (inheritance included)
        SELECT t.oid, t.attnum, t.kind, t.grantee
        WHERE t.grantee <> 0::oid AND pg_catalog.has_schema_privilege(t.grantee, t.nsp_oid, 'USAGE')
        UNION ALL
        -- PUBLIC: every role with USAGE on the schema
        SELECT t.oid, t.attnum, t.kind, u.grantee
        FROM nsp_usage u
        WHERE t.grantee = 0::oid AND u.nsp_oid = t.nsp_oid
    ) g
)
, roles AS (
    SELECT oid, attnum, kind, pg_catalog.array_agg(name ORDER BY name COLLATE "C") AS names
    FROM (
        SELECT oid, attnum, kind, CASE WHEN grantee = 0::oid THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(grantee)::text END AS name
        FROM eff_grant
    ) g
    GROUP BY oid, attnum, kind
)
, col AS (
    SELECT a.attrelid AS oid, a.attnum, a.attname, a.attnotnull,
           ${TypeNameSql("a.atttypid", "a.atttypmod")} AS type_name,
           pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
           pg_catalog.col_description(a.attrelid, a.attnum) AS comment,
           COALESCE(t.typname = 'geometry' AND t.typnamespace = (SELECT nsp FROM postgis), false) AS is_geom,
           rr.names AS read_roles,
           rw.names AS write_roles
    FROM rel r
    JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    LEFT JOIN roles rr ON rr.oid = a.attrelid AND rr.attnum = a.attnum AND rr.kind = 'read'
    LEFT JOIN roles rw ON rw.oid = a.attrelid AND rw.attnum = a.attnum AND rw.kind = 'write'
)
, col_json AS (
    SELECT oid,
           pg_catalog.json_agg(pg_catalog.json_build_object(
               'name', attname, 'type', type_name, 'not_null', attnotnull,
               'default', default_expr, 'comment', comment, 'attnum', attnum,
               'read_roles', read_roles, 'write_roles', write_roles
           ) ORDER BY attnum) AS columns,
           -- For the hash: column order, names, types, NOT NULL and column ACLs. Comments and defaults are left out
           pg_catalog.string_agg(pg_catalog.concat_ws(':', attname, type_name, attnotnull, read_roles::text, write_roles::text), ',' ORDER BY attnum) AS hash_src,
           -- Column comments (name → comment), compared with the live columns in changed rather than put in the hash
           pg_catalog.jsonb_object_agg(attname, comment) AS comment_src
    FROM col
    GROUP BY oid
)
-- The PK, or else a UNIQUE index on NOT NULL columns only (partial and expression indexes excluded)
, pk AS (
    SELECT DISTINCT ON (i.indrelid)
           i.indrelid AS oid,
           (SELECT pg_catalog.json_agg(a.attname ORDER BY k.ord)
              FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
              JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
             WHERE k.ord <= i.indnkeyatts) AS cols
    FROM pg_catalog.pg_index i
    JOIN rel r ON r.oid = i.indrelid
    WHERE i.indisvalid
      AND (i.indisprimary OR (
              i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                  JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                  WHERE k.ord <= i.indnkeyatts AND NOT a.attnotnull
              )
          ))
    ORDER BY i.indrelid, i.indisprimary DESC, i.indnkeyatts, i.indexrelid
)
, geom AS (
    SELECT c.oid, c.attnum, c.attname, m[1] AS typmod_type, COALESCE(m[2]::int, 0) AS typmod_srid, s.srid AS sampled_srid
    FROM col c
    CROSS JOIN LATERAL pg_catalog.regexp_match(c.type_name, '\\(([A-Za-z]+)(?:,(\\d+))?\\)$') m
    LEFT JOIN sampled s ON s.oid = c.oid AND s.attnum = c.attnum
    WHERE c.is_geom
)
, geom_json AS (
    SELECT oid,
           pg_catalog.json_agg(pg_catalog.json_build_object(
               'name', attname,
               'geom_type', COALESCE(typmod_type, 'Geometry'),
               'srid', CASE WHEN typmod_srid <> 0 THEN typmod_srid ELSE COALESCE(sampled_srid, 0) END,
               'dims', CASE WHEN typmod_type IS NULL THEN NULL
                            WHEN typmod_type LIKE '%ZM' THEN 4
                            WHEN typmod_type ~ '[ZM]$' THEN 3
                            ELSE 2 END,
               'srid_sampled', typmod_srid = 0 AND sampled_srid IS NOT NULL
           ) ORDER BY attnum) AS geom_columns,
           pg_catalog.bool_or(typmod_srid = 0 AND sampled_srid IS NOT NULL) AS any_sampled,
           pg_catalog.bool_or(typmod_srid = 0 AND sampled_srid IS NULL) AS any_unknown,
           pg_catalog.string_agg(pg_catalog.concat_ws(':', attname, typmod_type,
                                CASE WHEN typmod_srid <> 0 THEN typmod_srid ELSE sampled_srid END), ',' ORDER BY attnum) AS hash_src
    FROM geom
    GROUP BY oid
)
, cat AS (
    SELECT
        r.oid AS table_oid,
        r.nspname AS table_schema,
        r.relname AS table_name,
        CASE r.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned' WHEN 'v' THEN 'view'
                       WHEN 'm' THEN 'mview' WHEN 'f' THEN 'foreign' END AS table_type,
        cj.columns,
        cj.comment_src,
        -- Table and schema comments (kz[…] is interpreted when the api responds)
        pg_catalog.obj_description(r.oid, 'pg_class') AS comment,
        pg_catalog.obj_description(r.nsp_oid, 'pg_namespace') AS schema_comment,
        pk.cols AS primary_columns,
        gj.geom_columns,
        r.relkind IN ('r', 'p') AND pk.cols IS NOT NULL AS is_writable,
        COALESCE(tr.names, '{}') AS read_roles,
        COALESCE(tw.names, '{}') AS write_roles,
        COALESCE(NULLIF(pg_catalog.concat_ws(',',
            -- The warning means "cannot be edited without a primary key", so it is not given to VIEWs / MVIEWs / foreign
            -- tables, which cannot be edited anyway
            CASE WHEN pk.cols IS NULL AND r.relkind IN ('r', 'p') THEN 'no_primary_key' END,
            CASE WHEN gj.any_unknown THEN 'unknown_srid' END,
            CASE WHEN gj.any_sampled THEN 'srid_sampled' END
        ), ''), 'ready') AS status,
        -- One hash of the structure and ACLs. Name and oid are left out (renames are detected separately)
        pg_catalog.md5(pg_catalog.concat_ws('|', r.relkind, cj.hash_src, pk.cols::text, gj.hash_src, tr.names::text, tw.names::text)) AS structure_hash
    FROM rel r
    LEFT JOIN col_json cj ON cj.oid = r.oid
    LEFT JOIN pk ON pk.oid = r.oid
    LEFT JOIN geom_json gj ON gj.oid = r.oid
    LEFT JOIN roles tr ON tr.oid = r.oid AND tr.attnum = 0 AND tr.kind = 'read'
    LEFT JOIN roles tw ON tw.oid = r.oid AND tw.attnum = 0 AND tw.kind = 'write'
)
-- The same rows as live (the latest row per uid, unless removed), read from the base table: reading tables_info_live
-- makes the REFRESH of the refresh_mview trigger, fired by the INSERT in this statement, fail with
-- "cannot REFRESH MATERIALIZED VIEW ... because it is being used by active queries in this session"
, live AS (
    SELECT * FROM (
        SELECT DISTINCT ON (uid) *, created_at AS updated_at
        FROM $T{tables_info}
        WHERE $7::text IS NULL OR uid = $7::bpchar
        ORDER BY uid, created_at DESC, id DESC
    ) t
    WHERE deleted_at IS NULL
)
-- 1. Match by oid (table_type must match too, in case the oid was reused)
, m1 AS (
    SELECT DISTINCT ON (c.table_oid) c.table_oid, l.uid
    FROM cat c
    JOIN live l ON l.table_oid = c.table_oid AND l.table_type = c.table_type
    ORDER BY c.table_oid, l.updated_at DESC
)
-- 2. Match the rest by (schema, name) (DROP and recreate, or a restore, gives a new oid).
--    A table imported by kazamap (type = 'kazamap') that had a kz_uid column is carried over only if the new table has
--    kz_uid too. Otherwise a table the user dropped and recreated under the same name would be treated as a kazamap table
--    and swapped, truncated or given new columns; it is registered again as a new external table instead. kazamap's own
--    swap and restore keep kz_uid (other kz_ columns such as kz_source can disappear in a swap, so they are not checked)
, m2 AS (
    SELECT DISTINCT ON (c.table_oid) c.table_oid, l.uid
    FROM cat c
    JOIN live l ON l.table_schema = c.table_schema AND l.table_name = c.table_name
    WHERE NOT EXISTS (SELECT 1 FROM m1 WHERE m1.table_oid = c.table_oid)
      AND NOT EXISTS (SELECT 1 FROM m1 WHERE m1.uid = l.uid)
      AND (l.type IS DISTINCT FROM 'kazamap' OR NOT EXISTS (
          SELECT 1 FROM pg_catalog.json_array_elements(l.columns::json) o
          WHERE o->>'name' = 'kz_uid'
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.json_array_elements(c.columns::json) x WHERE x->>'name' = o->>'name')
      ))
    ORDER BY c.table_oid, l.updated_at DESC
)
, matched AS (
    SELECT * FROM m1 UNION ALL SELECT * FROM m2
)
, changed AS (
    SELECT c.*, l.uid, l.type, l.properties, l.tags, l.is_hidden, l.has_live, l.live_uid, l.updated_at AS prev_created_at
    FROM matched m
    JOIN cat c ON c.table_oid = m.table_oid
    JOIN live l ON l.uid = m.uid
    WHERE l.structure_hash IS DISTINCT FROM c.structure_hash
       OR l.table_schema IS DISTINCT FROM c.table_schema
       OR l.table_name IS DISTINCT FROM c.table_name
       OR l.table_oid IS DISTINCT FROM c.table_oid
       -- A changed comment is a new version too. A changed schema comment changes every table in that schema
       OR l.comment IS DISTINCT FROM c.comment
       OR l.schema_comment IS DISTINCT FROM c.schema_comment
       OR (SELECT pg_catalog.jsonb_object_agg(o->>'name', o->>'comment') FROM pg_catalog.json_array_elements(l.columns::json) o)
          IS DISTINCT FROM c.comment_src
)
, added AS (
    SELECT c.* FROM cat c
    WHERE NOT EXISTS (SELECT 1 FROM matched m WHERE m.table_oid = c.table_oid)
)
, removed AS (
    SELECT l.* FROM live l
    WHERE NOT EXISTS (SELECT 1 FROM matched m WHERE m.uid = l.uid)
      AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_class pc
          WHERE pc.oid = l.table_oid AND pc.relkind IN ${TARGET_RELKINDS_SQL}
      )
      AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_class pc
          JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
          WHERE pn.nspname = l.table_schema AND pc.relname = l.table_name AND pc.relkind IN ${TARGET_RELKINDS_SQL}
            -- A kazamap table whose same-name successor m2 did not carry over (another table, without kz_uid) counts as removed
            AND NOT (l.type = 'kazamap' AND EXISTS (SELECT 1 FROM cat c WHERE c.table_oid = pc.oid))
      )
)
${write ? `, ins AS (
    INSERT INTO $T{tables_info} (
        uid, structure_hash, deleted_at, properties, tags, type, table_type, table_schema, table_name, table_oid,
        columns, primary_columns, geom_columns, is_writable, has_live, live_uid, is_hidden, read_roles, write_roles, status,
        created_user_uid, created_at, comment, schema_comment
    )
    -- created_at is not the default (current_timestamp = the start of the transaction): if an edit or import version is
    -- committed between BEGIN and taking the lock, the scan's version would get the older time and live would pick the
    -- older structure. As on the edit side (table_meta, ingest/write), it is the later of now and just after the previous version
    -- Changed: INSERT with the same uid. Values the user sets (properties / tags / is_hidden) and type, has_live, live_uid
    -- (the append table pair decided by the import) are carried over from the previous row
    SELECT uid, structure_hash, NULL::timestamptz, properties, tags, type, table_type, table_schema, table_name, table_oid,
           columns, primary_columns, geom_columns, is_writable, has_live, live_uid, is_hidden, read_roles, write_roles, status, $6::text,
           GREATEST(pg_catalog.clock_timestamp(), prev_created_at + interval '1 microsecond'), comment, schema_comment
    FROM changed
    UNION ALL
    -- Added
    SELECT $T{gen_uid}(), structure_hash, NULL, NULL, NULL, 'external', table_type, table_schema, table_name, table_oid,
           columns, primary_columns, geom_columns, is_writable, NULL, NULL, false, read_roles, write_roles, status, $6::text,
           pg_catalog.clock_timestamp(), comment, schema_comment
    FROM added
    UNION ALL
    -- Removed: copy the last state as it is, with deleted_at
    SELECT uid, structure_hash, pg_catalog.clock_timestamp(), properties, tags, type, table_type, table_schema, table_name, table_oid,
           columns, primary_columns, geom_columns, is_writable, has_live, live_uid, is_hidden, read_roles, write_roles, status, $6::text,
           GREATEST(pg_catalog.clock_timestamp(), updated_at + interval '1 microsecond'), comment, schema_comment
    FROM removed
    RETURNING 1
)` : ""}
SELECT
    (SELECT pg_catalog.count(*) FROM added)::int   AS added,
    (SELECT pg_catalog.count(*) FROM changed)::int AS updated,
    (SELECT pg_catalog.count(*) FROM removed)::int AS removed,
    ((SELECT pg_catalog.count(*) FROM matched) - (SELECT pg_catalog.count(*) FROM changed))::int AS unchanged${write ? `,
    -- ins runs once even if unreferenced; read here to check the count
    (SELECT pg_catalog.count(*) FROM ins)::int     AS inserted` : `,
    -- $6 is unused when not writing, but an unused parameter has no type and fails, so it is read here
    $6::text AS scanned_by`}
`
const SCAN_SQL = scanSql(true)
const SCAN_CHECK_SQL = scanSql(false)

interface SampleTarget {
    oid: string
    attnum: number
    sql: string
}

/** Samples one row per geometry column without an SRID in its type. Failed columns are left out (they become unknown_srid). */
const sampleSrids = async (client: pgClient, params: unknown[]): Promise<{ oid: string, attnum: number, srid: number }[]> => {
    const targets = await Rows<SampleTarget>(SAMPLE_TARGETS_SQL, params, client) ?? []
    const timeout = String(GetTransactionConfig("scan").sample_statement_timeout ?? "2s")
    const results: { oid: string, attnum: number, srid: number }[] = []
    for (const target of targets) {
        // Each column is wrapped in a SAVEPOINT and always rolled back (sampling only reads; SET LOCAL is undone here too).
        // Failures (timeout, lock wait, RLS via the row_security = off error, etc.) do not stop the whole scan.
        await Query({ text: "SAVEPOINT kazamap_srid_sample" }, client)
        try {
            await Rows(
                "SELECT pg_catalog.set_config('statement_timeout', $1, true), pg_catalog.set_config('row_security', 'off', true)",
                [timeout],
                client,
            )
            // target.sql contains the user's table and column names, so $T{ etc. must not be rewritten (expandSchema: false).
            const sampled = await Query<unknown[]>({ text: target.sql, rowMode: "array", expandSchema: false }, client) as unknown[][] | null
            const srid = _.toNumber(sampled?.[0]?.[0])
            if (srid) {
                results.push({ oid: target.oid, attnum: target.attnum, srid })
            }
        } catch (e) {
            console.debug("[TABLE_SCAN]", "srid sampling skipped", target.oid, target.attnum, (e as Error)?.message)
        } finally {
            await Query({ text: "ROLLBACK TO SAVEPOINT kazamap_srid_sample" }, client)
            await Query({ text: "RELEASE SAVEPOINT kazamap_srid_sample" }, client)
        }
    }
    return results
}

/** What a scan covers. */
export interface ScanScope {
    /** Schemas excluded entirely (the tile server's system schemas etc.). */
    excludeSchemas: string[]
    /** kazamap's system schema and prefix. Relations in it whose relname starts with the prefix are excluded (an empty prefix excludes the schema). */
    systemSchema: string | null
    systemPrefix: string | null
}

/** Scan scope from kazamap's settings (shared by POST /tables/scan and the scan after imports). */
export const SystemScanScope = (): ScanScope => ({
    excludeSchemas: [TileSystemSchema(), TileCacheSchema()],
    // kazamap's system schema is excluded by prefix, not as a whole schema.
    systemSchema: GetSystemSchemaName(),
    systemPrefix: GetSystemPrefix(),
})

/**
 * Runs a scan. client must be in BEGIN holding the GuardTransaction lock (not needed for check).
 * @param pgRole effective role (users.pg_role). null means the connection role (kazamap_app)
 * @param userUid user running the scan (created_user_uid of inserted rows)
 * @param opts.uid a single table (tables_info uid; the data list's "refresh structure")
 * @param opts.check returns counts only without writing (whether the database and tables_info disagree; the table view's refresh button)
 */
export const ScanTables = async (
    client: pgClient, pgRole: string | null, userUid: string | null, scope: ScanScope, opts: { uid?: string, check?: boolean } = {},
): Promise<TablesScanResult> => {
    const params = [pgRole, scope.excludeSchemas, scope.systemSchema, scope.systemPrefix ?? ""]
    const uid = opts.uid ?? null
    // SECURITY (strict mode): no sampling in strict mode (columns without an SRID in their type stay unknown_srid). Sampling reads user
    // tables directly as kazamap_app, which breaks the rule that statements touching user tables run on the login connection
    // (query planning may evaluate objects the owner attached).
    const sampled = GetSqlMode() === "strict" ? [] : await sampleSrids(client, [...params, uid])
    const row = await First<TablesScanResult>(opts.check ? SCAN_CHECK_SQL : SCAN_SQL, [...params, JSON.stringify(sampled), userUid, uid], client)
    return {
        added: row?.added ?? 0,
        updated: row?.updated ?? 0,
        removed: row?.removed ?? 0,
        unchanged: row?.unchanged ?? 0,
    }
}
