// Golden test for table scanning.
//
// Creates roles and schemas for the test in the test DB (default: kazamap_golden in docker's kazamap-dev-db-1, with v0.0.0 applied)
// and repeats DDL -> scan -> snapshot step by step.
// Snapshots are compared with tables_scan.golden.json. UPDATE_GOLDEN=1 rewrites it.
//
//   cd api && npm run test:golden
//
// The connection target can be changed with environment variables (common.ts).
//
// The api connects as kazamap_app (non-superuser). uids are random, so snapshots are compared with the "schema.name" recorded first as the label.

import "ansuko/plugins/prototype"
import assert from "node:assert/strict"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tables_scan.golden.json")

setupConfig({
    // A value different from the default is set to check that the override in app.yaml takes effect.
    transaction: { scan: { lock_timeout: "4s", sample_statement_timeout: "1500ms" } },
})

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { GuardTransaction } = await import("@src/manager/db_guard")
const { ScanTables } = await import("@src/manager/table_scan")
const { Client } = await import("kazamap-shared/helpers/db")

// ---- Roles and schemas for the test ----
const ROLES = ["golden_reader", "golden_member", "golden_writer", "golden_colreader", "golden_blind", "golden_owner"]

const RESET_SQL = `
DROP SCHEMA IF EXISTS golden_a CASCADE;
DROP SCHEMA IF EXISTS golden_b CASCADE;
DROP SCHEMA IF EXISTS golden_hidden CASCADE;
${resetSql(ROLES)}
GRANT golden_reader TO golden_member;
`

// golden_a: the full set of cases. kazamap_app can SELECT (except secret).
const SETUP_SQL = `
CREATE SCHEMA golden_a AUTHORIZATION golden_owner;
CREATE SCHEMA golden_b AUTHORIZATION golden_owner;
-- kazamap_app has no schema USAGE either (cannot read even with a table GRANT)
CREATE SCHEMA golden_hidden AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_a TO kazamap_app, golden_reader, golden_writer, golden_colreader;
GRANT USAGE ON SCHEMA golden_b TO kazamap_app, golden_reader;
SET ROLE golden_owner;

CREATE TABLE golden_a.points (id int PRIMARY KEY, name text, geom geometry(Point, 4326));
CREATE TABLE golden_a.multi_geom (id int PRIMARY KEY, g1 geometry(PolygonZ, 4326), g2 geometry(LineString, 3857), g3 geometry(PointZM, 6668));
CREATE TABLE golden_a.nopk (a int, b text);
CREATE TABLE golden_a.uniq (code text NOT NULL UNIQUE, opt text UNIQUE, v int);
CREATE TABLE golden_a.nosrid (id int PRIMARY KEY, geom geometry);
INSERT INTO golden_a.nosrid VALUES (1, NULL), (2, ST_SetSRID(ST_MakePoint(139.7, 35.6), 6668));
CREATE TABLE golden_a.nosrid_empty (id int PRIMARY KEY, geom geometry(Point));
CREATE TABLE golden_a.rls_geom (id int PRIMARY KEY, geom geometry);
INSERT INTO golden_a.rls_geom VALUES (1, ST_SetSRID(ST_MakePoint(0, 0), 4326));
ALTER TABLE golden_a.rls_geom ENABLE ROW LEVEL SECURITY;
CREATE POLICY p ON golden_a.rls_geom USING (true);
CREATE VIEW golden_a.v_points AS SELECT id, name, ST_Transform(geom, 3857) AS geom FROM golden_a.points;
CREATE MATERIALIZED VIEW golden_a.mv_nosrid AS SELECT id, geom FROM golden_a.nosrid;
CREATE TABLE golden_a.part (id int, d date, val text, PRIMARY KEY (id, d)) PARTITION BY RANGE (d);
CREATE TABLE golden_a.part_2025 PARTITION OF golden_a.part FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE golden_a.part_2026 PARTITION OF golden_a.part FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
INSERT INTO golden_a.part SELECT g, '2025-06-01'::date + (g % 400), 'x' FROM generate_series(1, 300) g;
CREATE TABLE golden_a.pub (id int PRIMARY KEY);
CREATE TABLE golden_a.secret (id int PRIMARY KEY, body text);
CREATE TABLE golden_b.other (id int PRIMARY KEY);
CREATE TABLE golden_hidden.h (id int PRIMARY KEY);
COMMENT ON COLUMN golden_a.points.name IS 'name';

GRANT SELECT ON golden_a.points, golden_a.multi_geom, golden_a.nopk, golden_a.uniq, golden_a.nosrid,
    golden_a.nosrid_empty, golden_a.rls_geom, golden_a.v_points, golden_a.mv_nosrid, golden_a.part TO kazamap_app;
GRANT SELECT ON golden_a.points, golden_a.v_points TO golden_reader;
GRANT SELECT, UPDATE ON golden_a.multi_geom TO golden_writer;
GRANT SELECT (id, name), UPDATE (name) ON golden_a.points TO golden_colreader;
-- GRANT to PUBLIC: roles with schema USAGE become read_roles as they are
GRANT SELECT ON golden_a.pub TO PUBLIC;
-- kazamap_app cannot read it; only golden_writer can
GRANT SELECT, INSERT ON golden_a.secret TO golden_writer;
GRANT SELECT ON golden_b.other TO kazamap_app, golden_reader;
GRANT SELECT ON golden_hidden.h TO kazamap_app;
RESET ROLE;
ANALYZE golden_a.points, golden_a.part, golden_a.secret;
`

interface Step {
    name: string
    /** SQL run as superuser before the scan. */
    sql?: string
    /** Effective role of the scan (users.pg_role). If undefined it is null (= kazamap_app). */
    pgRole?: string
    /** Do not run the scan (e.g. to check while locked). */
    noScan?: boolean
}

const STEPS: Step[] = [
    // golden_hidden.h is registered (the visibility check uses only has_table_privilege), but kazamap_app drops out of read_roles (no USAGE on the schema).
    { name: "01 new (kazamap system schema, extension objects and partition children are excluded)", sql: SETUP_SQL },
    { name: "02 unchanged (second scan)" },
    { name: "03 structure change (column added)", sql: `ALTER TABLE golden_a.points ADD COLUMN memo text;` },
    { name: "04 ACL change (GRANT)", sql: `GRANT SELECT ON golden_a.nopk TO golden_reader;` },
    { name: "05 rename", sql: `ALTER TABLE golden_a.uniq RENAME TO uniq2;` },
    { name: "06 schema move", sql: `ALTER TABLE golden_a.uniq2 SET SCHEMA golden_b;` },
    {
        name: "07 DROP and re-create with the same name (within one scan interval) -> keeps the uid, only table_oid is updated",
        sql: `DROP TABLE golden_a.nopk;
              CREATE TABLE golden_a.nopk (a int, b text);
              ALTER TABLE golden_a.nopk OWNER TO golden_owner;
              GRANT SELECT ON golden_a.nopk TO kazamap_app, golden_reader;`,
    },
    { name: "08 disappeared", sql: `DROP TABLE golden_a.multi_geom;` },
    {
        name: "09 re-created with the same name after disappearing -> new uid",
        sql: `CREATE TABLE golden_a.multi_geom (id int PRIMARY KEY, g1 geometry(PolygonZ, 4326));
              GRANT SELECT ON golden_a.multi_geom TO kazamap_app;`,
    },
    {
        name: "10 rename A to B and create a new A -> the old A keeps its uid as B, the new A is new",
        sql: `ALTER TABLE golden_a.points RENAME TO points_old;
              CREATE TABLE golden_a.points (id int PRIMARY KEY, label text);
              GRANT SELECT ON golden_a.points TO kazamap_app;`,
    },
    { name: "11 running with an invisible role does not count as disappeared", pgRole: "golden_blind" },
    { name: "12 filtered by effective role: golden_writer can see secret", pgRole: "golden_writer" },
    { name: "13 back to kazamap_app: secret is invisible but does not count as disappeared" },
    {
        name: "14 DROPping a table that became invisible counts as disappeared (judged by pg_class)",
        sql: `DROP TABLE golden_a.secret;`,
    },
    {
        name: "15 when a column whose type has no SRID gets filled, the sampling result changes and it counts as a structure change",
        sql: `INSERT INTO golden_a.nosrid_empty VALUES (1, ST_SetSRID(ST_MakePoint(1, 1), 3857));`,
    },
]

// ---- Snapshot ----

type Labels = Map<string, string>

const label = (labels: Labels, uid: string) => labels.get(uid) ?? `?${uid}`

const snapshot = async (admin: pg.Client, labels: Labels) => {
    const log = (await admin.query(`
        SELECT id, uid, table_schema, table_name, table_oid IS NOT NULL AS has_oid, deleted_at IS NOT NULL AS deleted, created_at
        FROM ${SYSTEM_SCHEMA}.tables_info ORDER BY id`)).rows
    for (const r of log) {
        if (labels.has(r.uid)) { continue }
        // If another uid with the same name appears later, #2, #3 ... are appended.
        const base = `${r.table_schema}.${r.table_name}`
        const used = new Set(labels.values())
        let name = base
        for (let i = 2; used.has(name); i++) { name = `${base}#${i}` }
        labels.set(r.uid, name)
    }
    // One scan must not hold two rows with the same uid (a precondition of the live UNIQUE index).
    const dup = (await admin.query(`
        SELECT uid, created_at, count(*) FROM ${SYSTEM_SCHEMA}.tables_info GROUP BY 1, 2 HAVING count(*) > 1`)).rows
    assert.deepEqual(dup, [], "same uid inserted twice in one scan")

    const live = (await admin.query(`
        SELECT l.*, c.oid IS NOT NULL AS oid_matches_catalog
        FROM ${SYSTEM_SCHEMA}.tables_info_live l
        LEFT JOIN pg_class c ON c.oid = l.table_oid AND c.relname = l.table_name
        ORDER BY l.table_schema, l.table_name`)).rows
    return live.map(r => ({
        uid: label(labels, r.uid),
        table: `${r.table_schema}.${r.table_name}`,
        type: r.type,
        table_type: r.table_type,
        oid_matches_catalog: r.oid_matches_catalog,
        primary_columns: r.primary_columns,
        is_writable: r.is_writable,
        status: r.status,
        read_roles: r.read_roles,
        write_roles: r.write_roles,
        geom_columns: r.geom_columns,
        columns: (r.columns ?? []).map((c: any) => [c.name, c.type, c.not_null, c.comment, c.read_roles, c.write_roles].filter(v => v !== null)),
        versions: log.filter(l => l.uid === r.uid).length,
    }))
}

const callService = async (method: "get_index" | "post_scan", pgRole: string | null, path: string[] = []) => {
    const def = Services.tables[method] as [Function, unknown]
    const res = await def[0]({ path }, { userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })
    return { statusCode: res.statusCode ?? 200, body: res.body }
}

const visibleTables = async (pgRole: string | null, labels: Labels) => {
    const res = await callService("get_index", pgRole)
    return (res.body as any).rows.map((r: any) => `${r.table_schema}.${r.table_name}`)
}

// ---- Run ----

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const labels: Labels = new Map()

try {
    await admin.query(RESET_SQL)

    for (const step of STEPS) {
        if (step.sql) { await admin.query(step.sql) }
        const scan = await callService("post_scan", step.pgRole ?? null)
        assert.equal(scan.statusCode, 200, `${step.name}: ${JSON.stringify(scan.body)}`)
        result[step.name] = {
            scan_as: step.pgRole ?? "kazamap_app",
            result: (scan.body as any).rows,
            live: await snapshot(admin, labels),
        }
    }

    // ---- Concurrent runs: 409 if another connection holds the lock ----
    const lockKey = (await admin.query(`SELECT hashtext($1) AS k`, [`kazamap:${SYSTEM_SCHEMA}:`])).rows[0].k
    await admin.query(`SELECT pg_advisory_lock($1, 1)`, [lockKey])
    const busy = await callService("post_scan", null)
    await admin.query(`SELECT pg_advisory_unlock($1, 1)`, [lockKey])
    result["90 concurrent run (409 while locked)"] = { statusCode: busy.statusCode, body: busy.body }

    // ---- When system_schema is a schema shared with users: excluded by prefix (the whole schema if the prefix is empty) ----
    // golden_b stands in for the shared system schema. It is rolled back, so it does not remain in tables_info.
    const scanWithScope = async (systemPrefix: string) => {
        const client = await Client(true)
        try {
            await GuardTransaction(client, "scan", TEST_USER_UID)
            return await ScanTables(client, null, TEST_USER_UID, { excludeSchemas: [SYSTEM_SCHEMA], systemSchema: "golden_b", systemPrefix })
        } finally {
            await client.query("ROLLBACK")
            client.release()
        }
    }
    result["89 exclusion of a shared schema (golden_b treated as system_schema)"] = {
        "prefix = 'uniq' (only golden_b.uniq2 excluded; not treated as disappeared)": await scanWithScope("uniq"),
        "prefix = '' (golden_b excluded together with the schema)": await scanWithScope(""),
    }

    // ---- Transaction settings (including the override in app.yaml) ----
    const client = await Client(true)
    try {
        const locked = await GuardTransaction(client, "scan", TEST_USER_UID)
        const settings = (await client.query(`
            SELECT current_setting('statement_timeout') AS statement_timeout,
                   current_setting('lock_timeout') AS lock_timeout,
                   current_setting('idle_in_transaction_session_timeout') AS idle_in_transaction_session_timeout,
                   current_setting('client_connection_check_interval') AS client_connection_check_interval,
                   current_setting('application_name') AS application_name,
                   (SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid())::int AS advisory_locks`)).rows[0]
        result["91 transaction settings"] = { locked, ...settings }
        await client.query("ROLLBACK")
        const after = (await client.query(`SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('application_name') AS application_name`)).rows[0]
        result["92 restored after ROLLBACK"] = after
    } finally {
        client.release()
    }

    // ---- GET /tables: only what the effective role can view ----
    result["93 GET /tables"] = {
        kazamap_app: await visibleTables(null, labels),
        golden_reader: await visibleTables("golden_reader", labels),
        golden_member: await visibleTables("golden_member", labels),
        golden_writer: await visibleTables("golden_writer", labels),
        golden_colreader: await visibleTables("golden_colreader", labels),
        golden_blind: await visibleTables("golden_blind", labels),
        kazamap: await visibleTables("kazamap", labels),
    }

    // Estimated row count in the list (same derivation as GET /tables/:uid; partitions sum their leaves; VIEWs and tables before ANALYZE (-1) are null).
    const listReltuples = async (names: string[]) => {
        const res = await callService("get_index", null)
        const rows = (res.body as any).rows as any[]
        return Object.fromEntries(names.map(n => {
            const row = rows.find(r => `${r.table_schema}.${r.table_name}` === n)
            return [n, row ? row.reltuples : "(not in the list)"]
        }))
    }
    result["93b reltuples of GET /tables"] = await listReltuples(["golden_a.part", "golden_a.points", "golden_a.v_points"])

    // ---- GET /tables/:uid ----
    const uidOf = (name: string) => [...labels.entries()].find(([, v]) => v === name)?.[0]
    const detail = async (pgRole: string | null, name: string) => {
        const res = await callService("get_index", pgRole, [uidOf(name)!])
        if (res.statusCode !== 200) { return { statusCode: res.statusCode } }
        const row = _omit((res.body as any).rows, ["created_at", "updated_at"])
        return { statusCode: res.statusCode, ...row, uid: label(labels, row.uid) }
    }
    const _omit = (o: any, keys: string[]) => Object.fromEntries(Object.entries(Array.isArray(o) ? o[0] : o).filter(([k]) => !keys.includes(k)))
    result["94 GET /tables/:uid"] = {
        "points_old as golden_reader": await detail("golden_reader", "golden_a.points"),
        "points_old as golden_colreader (a column-only GRANT is not listed -> 404)": await detail("golden_colreader", "golden_a.points"),
        "part as kazamap_app (reltuples is the sum of the leaves)": await detail(null, "golden_a.part"),
        "multi_geom (uid that has disappeared) -> 404": await detail(null, "golden_a.multi_geom"),
    }
} finally {
    await admin.end()
    await Close()
}

// ---- Comparison with the golden ----
compareGolden(GOLDEN_PATH, result)
