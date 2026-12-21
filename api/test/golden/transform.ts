// Golden test for transform SQL. Does not touch the DB (DuckDB only).
//
// - shared/ingest/transform.ts: validation (what passes and what is rejected) and the SQL rebuilt from the AST
// - read.ts: applies the transform right after reading, then applies columns / geometry / lookups to its output. A column with a CSV type is
//   read as a string if the original file also has that name (so "01101" does not become 1101)
// - A kz_uid made by a per-input SQL is used as the row ID
// - For a Plan that merges inputs (source.entries), the transform is applied to the table after the files are merged (UNION). The import screen
//   lets users write a SQL transform per destination, so this checks that the Plan for a merging destination runs
//
//   cd api && npx tsx test/golden/transform.ts

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "transform.golden.json")

const { CanonicalTransformSql, TransformError } = await import("kazamap-shared/ingest/transform")
const { ParseImportPlan } = await import("kazamap-shared/types/import")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { ReadSource } = await import("@src/manager/ingest/read")

const result: Record<string, unknown> = {}
const workDir = mkdtempSync(path.join(tmpdir(), "golden-transform-"))
const { instance, connection: conn } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })

// ------------------------------------------------------------------ Validation

const scalar = async (query: string, param: string) => {
    const v = (await conn.runAndReadAll(query, [param])).getRowsJS()[0]?.[0]
    return v === null || v === undefined ? "" : String(v)
}
const check = async (sql: string) => {
    try {
        return { ok: await CanonicalTransformSql(sql, scalar) }
    } catch (e) {
        if (e instanceof TransformError) { return { reason: e.reason, detail: e.detail ?? null } }
        throw e
    }
}

const ACCEPTED: Record<string, string> = {
    simple: "SELECT upper(name) AS name, CAST(pop AS INTEGER) AS pop FROM source WHERE pop IS NOT NULL",
    upper_case_source: "SELECT * FROM SOURCE",
    cte: "WITH a AS (SELECT * FROM source), b AS (SELECT * FROM a WHERE pop > 1) SELECT * FROM b",
    join_values: "SELECT s.*, v.label FROM source s LEFT JOIN (VALUES ('1', 'one')) v(k, label) ON s.code = v.k",
    union: "SELECT name FROM source UNION ALL SELECT name FROM source",
    window: "SELECT *, row_number() OVER (PARTITION BY code ORDER BY pop DESC) AS rn FROM source QUALIFY rn = 1",
    spatial: "SELECT name, ST_Point(CAST(lon AS DOUBLE), CAST(lat AS DOUBLE)) AS geom FROM source",
    // Comments and a trailing ; disappear when rebuilt (so the outer SQL is not broken).
    comment_and_semicolon: "SELECT * FROM source -- ) AS x\n;",
    subquery_in_expr: "SELECT *, (SELECT count(*) FROM source) AS total FROM source",
    recursive_cte: "WITH RECURSIVE r AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT s.*, r.n FROM source s, r",
    cte_in_subquery: "SELECT * FROM (WITH a AS (SELECT * FROM source) SELECT * FROM a)",
}
const REJECTED: Record<string, string> = {
    copy: "COPY source TO 'x.csv'",
    attach: "ATTACH 'x.db'",
    set: "SET enable_external_access = true",
    two_statements: "SELECT 1; SELECT 2",
    read_text: "SELECT * FROM read_text('/etc/passwd')",
    read_csv_in_join: "SELECT * FROM source JOIN read_csv('/etc/passwd') ON true",
    st_read: "SELECT * FROM ST_Read('/tmp/x.vrt')",
    query_function: "SELECT * FROM query('SELECT 1')",
    table_function_in_subquery: "SELECT *, (SELECT count(*) FROM read_blob('/etc/hosts')) AS n FROM source",
    settings_function: "SELECT * FROM duckdb_settings()",
    schema_qualified: "SELECT * FROM main.source",
    catalog_view: "SELECT * FROM information_schema.tables",
    other_table: "SELECT * FROM sqlite_master",
    describe: "SELECT * FROM (DESCRIBE source)",
    parameter_q: "SELECT * FROM source WHERE code = ?",
    parameter_dollar: "SELECT * FROM source WHERE code = $1",
    current_setting: "SELECT current_setting('allowed_directories') AS d FROM source",
    syntax: "SELEC * FROM source",
    break_out: "SELECT * FROM source) AS x; SELECT * FROM (SELECT 1",
    // A CTE name is scoped to inside it (the same name outside is the default view).
    cte_out_of_scope: "SELECT (WITH pg_settings AS (SELECT 1) SELECT 1) AS x, * FROM pg_settings",
    cte_self_reference: "WITH duckdb_databases AS (SELECT * FROM duckdb_databases) SELECT * FROM duckdb_databases",
    cte_forward_reference: "WITH a AS (SELECT * FROM b), b AS (SELECT * FROM source) SELECT * FROM a",
    cte_sibling_subquery: "SELECT * FROM source, (WITH sqlite_master AS (SELECT 1) SELECT 1) t, sqlite_master",
}
result.check = {
    accepted: Object.fromEntries(await Promise.all(Object.entries(ACCEPTED).map(async ([k, sql]) => [k, await check(sql)]))),
    rejected: Object.fromEntries(await Promise.all(Object.entries(REJECTED).map(async ([k, sql]) => [k, await check(sql)]))),
}

// ------------------------------------------------------------------ Reading

const csv = path.join(workDir, "cities.csv")
writeFileSync(csv, [
    "code,name,pop,lon,lat",
    "01101,札幌市中央区,250000,141.354,43.055",
    "13101,千代田区,67000,139.753,35.694",
    "13102,中央区,170000,139.772,35.670",
    "99999,不明,,,",
].join("\n") + "\n")

const read = async (plan: Record<string, unknown>) => {
    const parsed = ParseImportPlan({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "cities.csv" },
        target: { schema: "golden_transform", table: "t" }, geometry: { type: "none" }, ...plan,
    })
    if (!parsed.ok) { return { issues: parsed.issues.map(i => ({ path: i.path.join("."), reason: i.reason ?? i.code })) } }
    const { instance: inst, connection } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })
    try {
        const r = await ReadSource(connection, parsed.plan as any, csv, workDir)
        const rows: unknown[] = []
        for await (const chunk of r.rows()) { rows.push(...chunk) }
        return { columns: r.columns, geometry: r.geometry, rows: r.rowCount, null_geometry_rows: r.nullGeometryRows, values: rows }
    } catch (e) {
        return { error: (e as any).reason ?? String(e), message: (e as any).message }
    } finally {
        connection.closeSync()
        inst.closeSync()
    }
}

result.read = {
    // Filtered and computed columns. If columns is omitted, the transform's output is used as is.
    filter_and_compute: await read({
        transform: { sql: "SELECT code, name, CAST(pop AS INTEGER) / 1000 AS pop_k FROM source WHERE pop IS NOT NULL ORDER BY code" },
    }),
    // columns is written with the transform's output column names. code, which has a type, also exists in the original file, so it is read as a string (the 0 of 01101 is kept).
    columns_and_code: await read({
        transform: { sql: "SELECT code, name || '（' || code || '）' AS label FROM source" },
        columns: [
            { source: "code", name: "city_code", type: "text" },
            { source: "label", name: "label" },
        ],
    }),
    // Geometry made by the transform, as native (the SRID is decided by the Plan).
    native_geometry: await read({
        transform: { sql: "SELECT code, ST_Point(lon, lat) AS geom FROM source WHERE lon IS NOT NULL" },
        geometry: { type: "native", srid: 4326 },
    }),
    // xy and lookups also use the transform's output column names.
    xy_and_lookup: await read({
        transform: { sql: "SELECT code, lon * 1 AS x, lat * 1 AS y FROM source" },
        columns: [{ source: "code", name: "code", type: "text" }],
        geometry: { type: "xy", x: "x", y: "y", srid: 4326 },
        lookups: [{ source: "code", name: "ward", values: { "13101": "千代田", "13102": "中央" } }],
    }),
    // A column name that does not exist is returned as a SQL error.
    unknown_column: await read({ transform: { sql: "SELECT nope FROM source" } }),
    // Rejected by validation
    forbidden: await read({ transform: { sql: "SELECT * FROM read_text('/etc/passwd')" } }),
    not_select: await read({ transform: { sql: "DROP TABLE source" } }),
    // A Plan column's source is not in the transform's output.
    missing_source: await read({ transform: { sql: "SELECT code FROM source" }, columns: [{ source: "name", name: "name" }] }),
    // 0 rows
    no_rows: await read({ transform: { sql: "SELECT * FROM source WHERE false" } }),
}

// ------------------------------------------------------------------ A Plan that merges inputs (source.entries)

const csvB = path.join(workDir, "cities_b.csv")
writeFileSync(csvB, [
    "code,name,pop,lon,lat",
    "27100,大阪市,2750000,135.502,34.694",
    "40130,福岡市,1640000,130.402,33.590",
].join("\n") + "\n")

/** Reads with a Plan that merges the two files in the zip (cities.csv, cities_b.csv). */
const readMerged = async (plan: Record<string, unknown>) => {
    const parsed = ParseImportPlan({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "cities.zip", entries: ["cities.csv", "cities_b.csv"] },
        target: { schema: "golden_transform", table: "t" }, geometry: { type: "none" }, ...plan,
    })
    if (!parsed.ok) { return { issues: parsed.issues.map(i => ({ path: i.path.join("."), reason: i.reason ?? i.code })) } }
    const { instance: inst, connection } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })
    try {
        const r = await ReadSource(connection, parsed.plan as any, [csv, csvB], workDir)
        const rows: unknown[] = []
        for await (const chunk of r.rows()) { rows.push(...chunk) }
        return { columns: r.columns, geometry: r.geometry, rows: r.rowCount, values: rows }
    } catch (e) {
        return { error: (e as any).reason ?? String(e), message: (e as any).message }
    } finally {
        connection.closeSync()
        inst.closeSync()
    }
}

result.merged = {
    // Applied after merging: counting gives the total of the two files' rows (4 + 2).
    union_then_aggregate: await readMerged({ transform: { sql: "SELECT count(*) AS n, min(code) AS first_code, max(code) AS last_code FROM source" } }),
    // Filtering and computation apply to the rows of both files.
    filter_both: await readMerged({ transform: { sql: "SELECT code, name, CAST(pop AS INTEGER) / 1000 AS pop_k FROM source WHERE pop IS NOT NULL ORDER BY code" } }),
    // When columns are written, use the transform's output column names.
    columns_and_geometry: await readMerged({
        transform: { sql: "SELECT code, name, ST_Point(lon, lat) AS geom FROM source WHERE lon IS NOT NULL ORDER BY code" },
        columns: [{ source: "code", name: "city_code", type: "text" }, { source: "name", name: "name" }],
        geometry: { type: "native", srid: 4326 },
    }),
    // Not combined with kz_source (source_column); Plan validation returns not_applicable.
    with_source_column: await readMerged({ transform: { sql: "SELECT * FROM source" }, source_column: true }),
}

// When a per-input SQL (the transform of source.input_reads) makes a kz_uid column: it is used as the row ID, like a file's kz_uid
// (when columns are written, only if kz_uid is listed with include). If some input has no kz_uid, that row's kz_uid is empty and invalid_key results.
const uidCsv = path.join(workDir, "uid_a.csv")
const uidCsvB = path.join(workDir, "uid_b.csv")
writeFileSync(uidCsv, "name,id\n東京,AAAA-BBBB-CCCC-0001\n新宿,AAAA-BBBB-CCCC-0002\n")
writeFileSync(uidCsvB, "name,id\n品川,AAAA-BBBB-CCCC-0003\n")
const uidSql = { transform: { sql: "SELECT name, id AS kz_uid FROM source" } }
const readUid = async (inputReads: Record<string, unknown>, plan: Record<string, unknown> = {}) => {
    const parsed = ParseImportPlan({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "uid.zip", entries: ["uid_a.csv", "uid_b.csv"], input_reads: inputReads },
        target: { schema: "golden_transform", table: "t" }, geometry: { type: "none" }, ...plan,
    })
    if (!parsed.ok) { return { issues: parsed.issues.map(i => ({ path: i.path.join("."), reason: i.reason ?? i.code })) } }
    const { instance: inst, connection } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })
    try {
        const r = await ReadSource(connection, parsed.plan as any, [uidCsv, uidCsvB], workDir, [], {}, [{ label: "uid_a.csv" }, { label: "uid_b.csv" }])
        const rows: unknown[] = []
        for await (const chunk of r.rows()) { rows.push(...chunk) }
        return { columns: r.columns, source_uid: r.sourceUid, values: rows }
    } catch (e) {
        return { error: (e as any).reason ?? String(e), message: (e as any).message }
    } finally {
        connection.closeSync()
        inst.closeSync()
    }
}
result.input_uid = {
    both_inputs: await readUid({ "uid_a.csv": uidSql, "uid_b.csv": uidSql }),
    columns_include_uid: await readUid({ "uid_a.csv": uidSql, "uid_b.csv": uidSql }, { columns: [{ source: "name", name: "name" }, { source: "kz_uid", name: "uid" }] }),
    columns_without_uid: await readUid({ "uid_a.csv": uidSql, "uid_b.csv": uidSql }, { columns: [{ source: "name", name: "name" }] }),
    one_input_only: await readUid({ "uid_a.csv": uidSql }),
}

conn.closeSync()
instance.closeSync()
compareGolden(GOLDEN_PATH, result)
