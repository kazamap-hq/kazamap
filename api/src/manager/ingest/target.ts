import { First, pgClient } from "kazamap-shared/helpers/db"
import { IMPORT_COLUMN_TYPES, IMPORT_LIVE_SUFFIX, ImportColumnType, ImportErrorReason, ImportTablePlan, IsReservedImportColumn } from "kazamap-shared/types/import"
import { Rows } from "kazamap-shared/helpers/db"
import _ from "ansuko"
import { FetchPrivileges, SystemSchemas } from "@src/service/system"

// Checks the import target (schema and table).
// SECURITY (authorization, user database):
// - Tables are created only in schemas where the effective role has CREATE
// - A new schema can be created only when the effective role has CREATE on the database
// - Never in kazamap's system schemas
// - When a table with the same name exists (plus <name>_live for append), target.if_exists = error fails.
//   A reference data scenario replace passes only for a table kazamap imported with the same scenario
//   (tables_info type = 'kazamap' with the same properties.source.scenario).
//   A re-import (replace / append) passes only for a table kazamap imported (type = 'kazamap', table_type = 'table'; kazamap does not
//   write to tables the user already had) with the same table_mode (has_live in tables_info for append).
//   Whether the columns match and whether there are dependencies is checked when writing (write.ts)
// - Existing tables kazamap did not import (external tables: type = 'external', table or partitioned) are written with DML only:
//   plain appends (INSERT without a key, or upsert on target.conflict_key) and replace with a conflict_key (upsert, then delete rows
//   whose keys are not in the file). Replace without a key (recreate / TRUNCATE), fit_columns (ADD COLUMN), append tables (kz_ columns)
//   and imports split by world grid square (split; including raster tables and splitting an existing table, which would bring
//   properties.split and kazamap's column layout) stay not_imported.
//   conflict_key must match the table's primary key or a plain UNIQUE. CREATE on the schema is not required (the definition does not
//   change; PG decides INSERT / UPDATE / DELETE privileges in the end). Views, materialized views, foreign tables and kazamap's _live stay not_imported
// Checked when POST /imports accepts the import, to fail early. When actually creating, the worker checks again in the same transaction (write.ts).
// The checks run in the API, but PG makes the final privilege decision (the worker does SET LOCAL ROLE and then CREATE).
// When changing: keep this check and the one in write.ts the same, and never let a write reach a table the user owns that kazamap did not import, except through the DML-only external table path.

const TARGET_SQL = `
SELECT
    EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname = $1) AS schema_exists,
    EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = ANY($2::text[])
    ) AS table_exists
`

// Whether the table may be replaced (kazamap imported it with the same scenario)
const REPLACEABLE_SQL = `
SELECT 1 FROM $T{tables_info_live}
WHERE table_schema = $1 AND table_name = $2 AND type = 'kazamap' AND table_type = 'table'
  AND properties::jsonb -> 'source' ->> 'scenario' = $3
LIMIT 1`

// Whether the table may be re-imported (a table kazamap imported; has_live gives its table_mode), or is an external table (table, partitioned).
// kazamap rows come first (if a row with the same name remains, the table is treated as kazamap's)
const REIMPORTABLE_SQL = `
SELECT type, has_live FROM $T{tables_info_live}
WHERE table_schema = $1 AND table_name = $2
  AND ((type = 'kazamap' AND table_type = 'table') OR (type = 'external' AND table_type IN ('table', 'partitioned')))
ORDER BY type = 'kazamap' DESC, updated_at DESC
LIMIT 1`

/** Indexes usable for ON CONFLICT. i is pg_index */
const CONFLICT_INDEX_WHERE = "i.indisunique AND i.indisvalid AND i.indimmediate AND i.indpred IS NULL AND i.indexprs IS NULL"

/**
 * Keys usable for ON CONFLICT: the primary key and UNIQUE constraints or indexes that are not partial, not expression indexes and not
 * deferrable (indimmediate false). The value is an array of column name arrays (primary key first, then fewer columns first), or null.
 * Columns are the key columns without INCLUDE (indnkeyatts). The same set of columns appears once
 */
export const ConflictKeysSql = (oid: string) => `(
    SELECT pg_catalog.jsonb_agg(k.cols ORDER BY k.is_primary DESC, k.n, k.indexrelid)
    FROM (
        SELECT DISTINCT ON (cols) cols, is_primary, n, indexrelid
        FROM (
            SELECT i.indexrelid, i.indisprimary AS is_primary, i.indnkeyatts AS n,
                   (SELECT pg_catalog.jsonb_agg(a.attname ORDER BY u.ord)
                      FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY u(attnum, ord)
                      JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum
                     WHERE u.ord <= i.indnkeyatts) AS cols
            FROM pg_catalog.pg_index i
            WHERE i.indrelid = ${oid} AND ${CONFLICT_INDEX_WHERE}
        ) c
        ORDER BY cols, is_primary DESC, n, indexrelid
    ) k
)`

// Key candidates of an external table (looked up by name; table and partitioned only)
const CONFLICT_KEYS_SQL = `
SELECT ${ConflictKeysSql("c.oid")} AS keys, c.oid::int8::text AS oid
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`

/**
 * The equality operator per conflict_key column (write.ts uses it to match rows of an external table and to pick rows to delete).
 * Taken from the operator classes of an ON CONFLICT-capable index whose columns match conflict_key (primary key first): the btree equality (strategy 3).
 * kazamap connections have only pg_catalog and pg_temp on search_path, so = for types in other schemas (citext, ...) is not found by name.
 * Using the index's operator qualified with its schema compares with the same meaning as the UNIQUE. The value is
 * "column name -> schema.operator" (the inside of OPERATOR()), or null when there is none
 */
const CONFLICT_KEY_OPERATORS_SQL = `
SELECT i.indexrelid::int8::text AS index, a.attname AS name, pg_catalog.format('%I.%s', opn.nspname, op.oprname) AS op
FROM pg_catalog.pg_index i
CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(i.indkey::int2[]), pg_catalog.unnest(i.indclass::oid[])) WITH ORDINALITY AS u(attnum, opclass, ord)
JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum
JOIN pg_catalog.pg_opclass oc ON oc.oid = u.opclass
JOIN pg_catalog.pg_amop ao ON ao.amopfamily = oc.opcfamily AND ao.amopstrategy = 3 AND ao.amoplefttype = oc.opcintype AND ao.amoprighttype = oc.opcintype
JOIN pg_catalog.pg_operator op ON op.oid = ao.amopopr
JOIN pg_catalog.pg_namespace opn ON opn.oid = op.oprnamespace
WHERE i.indrelid = $1::oid AND ${CONFLICT_INDEX_WHERE} AND u.ord <= i.indnkeyatts
ORDER BY i.indisprimary DESC, i.indexrelid, u.ord`

/** Operator name (only characters valid in PG operators). SECURITY (SQL): checked before being embedded in OPERATOR() */
const OPERATOR_NAME_RE = /^("(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)\.[-+*/<>=~!@#%^&|`?]+$/

export const ConflictKeyOperators = async (oid: string, key: string[], client?: pgClient): Promise<Record<string, string> | null> => {
    const rows = await Rows<{ index: string, name: string, op: string }>(CONFLICT_KEY_OPERATORS_SQL, [oid], client) ?? []
    const want = [...key].sort().join("\u0000")
    for (const cols of Object.values(_.groupBy(rows, r => r.index))) {
        if (cols.map(c => c.name).sort().join("\u0000") !== want) { continue }
        if (!cols.every(c => OPERATOR_NAME_RE.test(c.op))) { throw new Error(`unexpected operator name: ${cols.map(c => c.op).join(", ")}`) }
        return Object.fromEntries(cols.map(c => [c.name, c.op]))
    }
    return null
}

/** Whether writes to external tables are accepted (true since write.ts supports the DML-only path) */
const EXTERNAL_TARGETS = true

export interface ImportTargetError {
    reason: ImportErrorReason
    statusCode: number
}

/**
 * null when the import target can be created / written, otherwise the reason and the HTTP status code.
 * opts.external: whether external tables are accepted (default EXTERNAL_TARGETS; false for non-table imports such as raster tables
 * and splitting an existing table)
 */
export const CheckImportTarget = async (plan: ImportTablePlan, pgRole: string | null, client?: pgClient, opts: { external?: boolean } = {}): Promise<ImportTargetError | null> =>
    (await ResolveImportTarget(plan, pgRole, client, opts)).error

/**
 * Same checks as CheckImportTarget; when writable, also returns whether it is an external table (write.ts uses the DML-only path for those)
 */
export const ResolveImportTarget = async (
    plan: ImportTablePlan, pgRole: string | null, client?: pgClient, opts: { external?: boolean } = {},
): Promise<{ error: ImportTargetError | null, external: boolean }> => {
    const error = (e: ImportTargetError | null) => ({ error: e, external: false })
    const { schema, table, create_schema, conflict_key } = plan.target
    if (SystemSchemas().includes(schema)) {
        return error({ reason: "system_schema", statusCode: 403 })
    }
    const tables = plan.table_mode === "append" ? [table, table + IMPORT_LIVE_SUFFIX] : [table]
    const [privileges, found] = await Promise.all([
        FetchPrivileges(pgRole, client),
        First<{ schema_exists: boolean, table_exists: boolean }>(TARGET_SQL, [schema, tables], client),
    ])
    if (create_schema) {
        if (found?.schema_exists) {
            return error({ reason: "schema_exists", statusCode: 409 })
        }
        if (!privileges?.can_create_schema) {
            return error({ reason: "cannot_create_schema", statusCode: 403 })
        }
        return error(null)
    }
    if (!found?.schema_exists) {
        return error({ reason: "schema_not_found", statusCode: 400 })
    }
    const creatable = (privileges?.creatable_schemas ?? []).includes(schema)
    // New tables, stopping on an existing table, and reference data replaces: only schemas the role can CREATE in, as before
    if (!found.table_exists || plan.target.if_exists === "error" || plan.scenario) {
        if (!creatable) {
            return error({ reason: "forbidden_schema", statusCode: 403 })
        }
        if (!found.table_exists) {
            // A key update is only for existing tables (without a table, a kazamap table is created and no key is used)
            return error(conflict_key ? { reason: "conflict_key_no_table", statusCode: 409 } : null)
        }
        if (plan.target.if_exists === "error") {
            return error({ reason: "table_exists", statusCode: 409 })
        }
        const replaceable = await First(REPLACEABLE_SQL, [schema, table, plan.scenario!.id], client)
        return error(replaceable ? null : { reason: "not_replaceable", statusCode: 409 })
    }
    const imported = await First<{ type: "kazamap" | "external", has_live: boolean }>(REIMPORTABLE_SQL, [schema, table], client)
    if (imported?.type === "kazamap") {
        if (!creatable) {
            return error({ reason: "forbidden_schema", statusCode: 403 })
        }
        if (imported.has_live !== (plan.table_mode === "append")) {
            return error({ reason: "table_mode_mismatch", statusCode: 409 })
        }
        // Tables kazamap imported are matched by kz_uid (key updates are for external tables only)
        return error(conflict_key ? { reason: "conflict_key_kazamap_table", statusCode: 409 } : null)
    }
    if (imported?.type === "external" && (opts.external ?? EXTERNAL_TARGETS)) {
        const e = await checkExternalTarget(plan, client)
        return { error: e, external: !e }
    }
    return error({ reason: "not_imported", statusCode: 409 })
}

/**
 * Whether an external table can be written with DML only. Ways that change the definition (replace without a key = recreate / TRUNCATE,
 * fit_columns = ADD COLUMN, append tables = kz_ columns and _live) and imports split by world grid square (split) are not_imported.
 * conflict_key must match the columns of one of the table's keys
 */
const checkExternalTarget = async (plan: ImportTablePlan, client?: pgClient): Promise<ImportTargetError | null> => {
    const { schema, table, conflict_key } = plan.target
    if (plan.table_mode !== "plain" || plan.target.fit_columns || plan.split || (plan.target.if_exists === "replace" && !conflict_key)) {
        return { reason: "not_imported", statusCode: 409 }
    }
    if (!conflict_key) {
        return null
    }
    const found = await First<{ keys: string[][] | null, oid: string }>(CONFLICT_KEYS_SQL, [schema, table], client)
    const want = [...conflict_key].sort().join("\u0000")
    // The key's equality operators used when writing (btree = of the index's operator classes) must also resolve, so acceptance and execution agree
    const usable = (found?.keys ?? []).some(k => [...k].sort().join("\u0000") === want) && !!await ConflictKeyOperators(found!.oid, conflict_key, client)
    return usable ? null : { reason: "conflict_key_not_unique", statusCode: 409 }
}

/**
 * Whether the import target is an external table. The runner looks this up before reading, so that the file's kz_uid becomes a
 * src_kz_uid column instead of the row's kz_uid. When writing, the worker checks again with ResolveImportTarget
 */
export const ExternalImportTarget = async (plan: ImportTablePlan, client?: pgClient): Promise<boolean> => {
    if (!EXTERNAL_TARGETS || plan.target.if_exists === "error" || plan.target.create_schema || plan.scenario) { return false }
    const imported = await First<{ type: string }>(REIMPORTABLE_SQL, [plan.target.schema, plan.target.table], client)
    return imported?.type === "external"
}

// Multi geometry columns of an existing table. The type is checked by its pg_type name; format_type qualifies it as
// public.geometry(MultiPolygon,6673) when the PostGIS schema is not on search_path, so only the typmod part is matched
const EXISTING_MULTI_GEOMETRY_SQL = `
SELECT a.attname AS name
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
  AND t.typname = 'geometry' AND pg_catalog.format_type(a.atttypid, a.atttypmod) ~* '\\(Multi'`

/**
 * For re-imports (target.if_exists replace / append): names of Multi geometry columns of the existing table. Reading reduces
 * single-part Multi geometries to the single type (read.ts), but not for Multi columns (otherwise a replace becomes not_replaceable
 * and an append has mismatched types). Empty when there is no table or if_exists is error
 */
export const ExistingMultiGeometryColumns = async (plan: ImportTablePlan, client?: pgClient): Promise<string[]> => {
    if (plan.target.if_exists === "error" || plan.target.create_schema) { return [] }
    return (await Rows<{ name: string }>(EXISTING_MULTI_GEOMETRY_SQL, [plan.target.schema, plan.target.table], client) ?? []).map(r => r.name)
}

// Column types of an existing table (format_type -> IMPORT_COLUMN_TYPES; other types are left to the guess)
const EXISTING_COLUMNS_SQL = `
SELECT a.attname AS name, format_type(a.atttypid, NULL) AS type
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`

const PG_TYPE_ALIASES: Record<string, ImportColumnType> = {
    "timestamp without time zone": "timestamp",
    "timestamp with time zone": "timestamptz",
    "time without time zone": "time",
}

/**
 * For re-imports (target.if_exists replace / append): column types of the existing table (imported column name -> type).
 * Columns without a type in the Plan are read with this type instead of the per-file guess (prevents a column of only "F" becoming
 * boolean and writing "false" into a text column, and column types changing on every scheduled run). Empty when there is no table
 * or if_exists is error
 */
export const ExistingColumnTypes = async (plan: ImportTablePlan, client?: pgClient): Promise<Partial<Record<string, ImportColumnType>>> => {
    if (plan.target.if_exists === "error" || plan.target.create_schema) { return {} }
    const rows = await Rows<{ name: string, type: string }>(EXISTING_COLUMNS_SQL, [plan.target.schema, plan.target.table], client) ?? []
    return Object.fromEntries(rows.flatMap(r => {
        const type = PG_TYPE_ALIASES[r.type] ?? r.type
        return !IsReservedImportColumn(r.name) && (IMPORT_COLUMN_TYPES as readonly string[]).includes(type) ? [[r.name, type as ImportColumnType]] : []
    }))
}
