// Benchmark of the size and time of GET /queries/catalog (not golden: results are not compared, only a table is printed).
//
// Creates schema bench_qc in the verification DB (kazamap_golden; same connection and lock as golden) with N tables (COLUMNS columns each,
// mixing Japanese column names and comments), scans them, then calls catalog. For each N it prints the scan time, the catalog time (median),
// the response JSON size (raw / gzip) and the breakdown into tables and functions. At the end it drops the schema and empties tables_info.
//
//   cd api && npx tsx test/bench/queries_catalog.ts
//   BENCH_TABLES=300,1000 BENCH_COLUMNS=30 npx tsx test/bench/queries_catalog.ts
//   BENCH_KEEP=1 keeps the schema and tables_info of the last N (for looking inside with EXPLAIN; removed on the next run)

import "ansuko/plugins/prototype"
import pg from "pg"
import { gzipSync } from "node:zlib"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, resetSql, setupConfig } from "../golden/common"

// Scanning thousands of tables exceeds the default statement_timeout, so extend it (catalog is what is measured)
setupConfig({ sql_access: "user", transaction: { scan: { statement_timeout: "10min" } } }, { roles: {} })

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")

const SIZES = (process.env.BENCH_TABLES ?? "300,1000,3000").split(",").map(Number)
const COLUMNS = Number(process.env.BENCH_COLUMNS ?? 20)
const RUNS = 5
const ROLES = ["bench_reader"]

const user = (pgRole: string | null) => ({ userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })

/** N tables. Columns: id, name, address and geom, then English (col_1...) and Japanese (item_1...) names alternately. Half of the columns have comments. */
const SCHEMA_SQL = `
CREATE SCHEMA bench_qc;
GRANT USAGE ON SCHEMA bench_qc TO kazamap_app, bench_reader;
`
/** Creates tables from..to (create, GRANT and drop run in separate calls: thousands in one transaction hit max_locks_per_transaction). */
const tablesSql = (from: number, to: number) => `
DO $$
DECLARE i int; j int; cols text;
BEGIN
    FOR i IN ${from}..${to} LOOP
        cols := 'id int PRIMARY KEY, "名称" text, "住所" text, geom geometry(Point, 4326)';
        FOR j IN 5..${COLUMNS} LOOP
            cols := cols || CASE WHEN j % 2 = 0 THEN format(', col_%s numeric', j) ELSE format(', "項目_%s" text', j) END;
        END LOOP;
        EXECUTE format('CREATE TABLE bench_qc.%I (%s)', 'table_' || lpad(i::text, 5, '0'), cols);
        EXECUTE format('COMMENT ON COLUMN bench_qc.%I."名称" IS %L', 'table_' || lpad(i::text, 5, '0'), '施設の名称（' || i || '）');
        FOR j IN 5..${COLUMNS} BY 2 LOOP
            EXECUTE format('COMMENT ON COLUMN bench_qc.%I.%I IS %L', 'table_' || lpad(i::text, 5, '0'),
                CASE WHEN j % 2 = 0 THEN 'col_' || j ELSE '項目_' || j END, '列 ' || j || ' の説明');
        END LOOP;
        EXECUTE format('GRANT SELECT ON bench_qc.%I TO kazamap_app, bench_reader', 'table_' || lpad(i::text, 5, '0'));
    END LOOP;
END $$;
`
const CHUNK = 500
const DROP_CHUNK_SQL = `
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'bench_qc'::regnamespace AND c.relkind = 'r' LIMIT ${CHUNK} LOOP
        EXECUTE format('DROP TABLE bench_qc.%I', r.relname);
    END LOOP;
END $$;
`
const dropSchema = async (admin: pg.Client) => {
    if (!(await admin.query("SELECT 1 FROM pg_namespace WHERE nspname = 'bench_qc'")).rowCount) { return }
    while ((await admin.query("SELECT 1 FROM pg_class WHERE relnamespace = 'bench_qc'::regnamespace AND relkind = 'r' LIMIT 1")).rowCount) {
        await admin.query(DROP_CHUNK_SQL)
    }
    await admin.query("DROP SCHEMA bench_qc CASCADE")
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const kb = (bytes: number) => `${(bytes / 1024).toFixed(0)} KB`

const catalogOnce = async (pgRole: string | null) => {
    const t0 = performance.now()
    const res = await (Services.queries.get_catalog as [Function, unknown])[0]({ path: [], queryString: {} }, user(pgRole))
    const ms = performance.now() - t0
    if (res.statusCode && res.statusCode !== 200) { throw new Error(`catalog failed ${res.statusCode}`) }
    return { ms, body: res.body.rows[0] }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const rows: Record<string, unknown>[] = []

try {
    await admin.query(resetSql(ROLES))
    for (const n of SIZES) {
        let t0 = performance.now()
        await dropSchema(admin)
        await admin.query(SCHEMA_SQL)
        for (let from = 1; from <= n; from += CHUNK) { await admin.query(tablesSql(from, Math.min(n, from + CHUNK - 1))) }
        const createMs = performance.now() - t0
        await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`)
        t0 = performance.now()
        const scan = await Services.tables.post_scan[0]({ path: [], queryString: {}, data: {} }, user(null))
        if (scan.statusCode && scan.statusCode !== 200) { throw new Error("scan failed") }
        const scanMs = performance.now() - t0

        for (const role of [null, "bench_reader"]) {
            await catalogOnce(role) // warm up
            const runs = []
            for (let i = 0; i < RUNS; i++) { runs.push(await catalogOnce(role)) }
            const body = runs[0].body
            const all = JSON.stringify(body)
            const tablesJson = JSON.stringify(body.tables)
            const functionsJson = JSON.stringify(body.functions)
            rows.push({
                tables: n,
                role: role ?? "kazamap_app",
                "create": `${(createMs / 1000).toFixed(1)} s`,
                scan: `${(scanMs / 1000).toFixed(1)} s`,
                "catalog（中央値）": `${median(runs.map(r => r.ms)).toFixed(0)} ms`,
                "応答": kb(Buffer.byteLength(all)),
                "gzip": kb(gzipSync(all).length),
                "うちテーブル": kb(Buffer.byteLength(tablesJson)),
                "うち関数": kb(Buffer.byteLength(functionsJson)),
                "テーブル数": body.tables.filter((t: any) => t.schema === "bench_qc").length,
                "関数の名前数": body.functions.length,
            })
        }
        console.info("[BENCH]", JSON.stringify(rows.slice(-2)))
    }
} finally {
    if (process.env.BENCH_KEEP !== "1") {
        await dropSchema(admin).catch(e => console.error("[BENCH] cleanup failed", e))
        await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    }
    await admin.end()
    await Close()
}

console.table(rows)
