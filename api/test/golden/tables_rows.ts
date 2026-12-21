// Golden test for GET /tables/:uid/rows.
//
// Creates schema golden_r in the test DB (default: kazamap_golden in docker's kazamap-dev-db-1), scans it, and
// calls the rows API while switching the effective role. Results are compared with tables_rows.golden.json. UPDATE_GOLDEN=1 rewrites it.
//
//   cd api && npm run test:golden
//
// Keyset scans are compared with a direct ORDER BY as superuser, recording true / false (forward, backward, OFFSET).
// At the end golden_r is dropped and the role memberships given to kazamap_app are removed (so tables_scan.ts's results are not affected).

import "ansuko/plugins/prototype"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tables_rows.golden.json")

setupConfig({
    // A value different from the default is set to check that the override in app.yaml takes effect (it also keeps the timeout check short).
    transaction: { rows: { statement_timeout: "2s", count_statement_timeout: "200ms", sample_statement_timeout: "100ms" } },
})

const { Services } = await import("@src/service/index")
const { Close, Rows } = await import("kazamap-shared/helpers/db")

const ROLES = ["golden_reader", "golden_writer", "golden_colreader", "golden_blind", "golden_owner"]
// kazamap_app can only SET ROLE and does not inherit privileges (INHERIT FALSE; keeps kazamap_app's visibility in tables_scan.ts unchanged).
const MEMBERSHIP = ["golden_reader", "golden_writer", "golden_colreader"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_r CASCADE;
DO $$
DECLARE r text;
BEGIN
    FOREACH r IN ARRAY ARRAY[${MEMBERSHIP.map(r => `'${r}'`).join(",")}] LOOP
        IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                   WHERE g.rolname = r AND u.rolname = 'kazamap_app') THEN
            EXECUTE format('REVOKE %I FROM kazamap_app', r);
        END IF;
    END LOOP;
END $$;
`

const SETUP_SQL = `
CREATE SCHEMA golden_r AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_r TO kazamap_app, golden_reader, golden_writer, golden_colreader;
SET ROLE golden_owner;

-- PK, a column with NULLs, timestamptz with microseconds, geometry, bytea, jsonb
CREATE TABLE golden_r.items (id int PRIMARY KEY, name text, score int, ts timestamptz, geom geometry(Point, 4326), payload bytea, attrs jsonb);
INSERT INTO golden_r.items
SELECT g,
       'item ' || g || CASE WHEN g % 50 = 0 THEN ' 50%_off' ELSE '' END,
       CASE WHEN g % 7 = 0 THEN NULL ELSE (g * 37) % 20 END,
       '2026-01-01 00:00:00+00'::timestamptz + g * interval '1.000001 second',
       CASE WHEN g % 5 = 0 THEN NULL ELSE ST_SetSRID(ST_MakePoint(g, g), 4326) END,
       CASE WHEN g % 10 = 0 THEN '\\xdeadbeef'::bytea END,
       jsonb_build_object('g', g)
FROM generate_series(1, 250) g;
-- composite PK
CREATE TABLE golden_r.comp (a int, b text, v int, PRIMARY KEY (a, b));
INSERT INTO golden_r.comp SELECT g % 3, 'k' || lpad(g::text, 3, '0'), g FROM generate_series(1, 120) g;
-- NOT NULL UNIQUE standing in for a PK
CREATE TABLE golden_r.uq (code text NOT NULL UNIQUE, v int);
INSERT INTO golden_r.uq SELECT 'c' || g, g FROM generate_series(1, 5) g;
-- no PK -> ctid
CREATE TABLE golden_r.nopk (v int, w text);
INSERT INTO golden_r.nopk SELECT g % 13, 'w' || g FROM generate_series(1, 150) g;
-- partitioned table without a PK -> (tableoid, ctid)
CREATE TABLE golden_r.part (d date, v int) PARTITION BY RANGE (d);
CREATE TABLE golden_r.part_a PARTITION OF golden_r.part FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE golden_r.part_b PARTITION OF golden_r.part FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
INSERT INTO golden_r.part SELECT '2025-06-01'::date + (g * 3 % 400), g FROM generate_series(1, 150) g;
-- VIEWs: key_columns set later / broken setting / no key
CREATE VIEW golden_r.v_items AS SELECT id, name, score FROM golden_r.items;
CREATE VIEW golden_r.v_badkey AS SELECT id, name FROM golden_r.items;
-- VIEW that shows runtime settings (current_user etc. are evaluated on the reader's side)
CREATE VIEW golden_r.v_env AS
SELECT current_user::text AS who,
       current_setting('application_name') AS app,
       current_setting('transaction_read_only') AS read_only,
       current_setting('statement_timeout') AS statement_timeout,
       current_setting('lock_timeout') AS lock_timeout,
       current_setting('idle_in_transaction_session_timeout') AS idle_timeout;
-- VIEW whose count(*) does not finish in 200ms (one block does)
CREATE VIEW golden_r.v_slow_count AS SELECT g AS id, pg_sleep(0.003) IS NOT NULL AS z FROM generate_series(1, 300) g;
-- VIEW whose block itself does not finish within statement_timeout (2s)
CREATE VIEW golden_r.v_timeout AS SELECT g AS id, pg_sleep(0.05) IS NOT NULL AS z FROM generate_series(1, 100) g;
-- MVIEW (columns have no NOT NULL, so even with a UNIQUE index it is not primary_columns -> ctid)
CREATE MATERIALIZED VIEW golden_r.mv AS SELECT id, name FROM golden_r.items WHERE id <= 30;
CREATE UNIQUE INDEX ON golden_r.mv (id);
CREATE MATERIALIZED VIEW golden_r.mv_empty AS SELECT 1 AS x WITH NO DATA;
-- RLS: each role sees only its own rows
CREATE TABLE golden_r.rls (id int PRIMARY KEY, owner_role text);
INSERT INTO golden_r.rls VALUES (1, 'golden_reader'), (2, 'golden_writer'), (3, 'golden_reader');
ALTER TABLE golden_r.rls ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON golden_r.rls USING (owner_role = current_user);
-- table with a slow RLS policy: count(*) does not finish, so reltuples (an estimate) is used
CREATE TABLE golden_r.slow_rls (id int PRIMARY KEY);
INSERT INTO golden_r.slow_rls SELECT generate_series(1, 300);
ALTER TABLE golden_r.slow_rls ENABLE ROW LEVEL SECURITY;
CREATE POLICY slow ON golden_r.slow_rls USING (pg_sleep(0.002) IS NOT NULL);
-- identifier escaping (a quote, a space, upper case and a reserved word)
CREATE TABLE golden_r."we""ird tab" ("col ""x""" int PRIMARY KEY, "Upper" text, "select" text);
INSERT INTO golden_r."we""ird tab" VALUES (1, 'b', 'x'), (2, 'a', 'y'), (3, 'c', 'x');
-- name containing the same sequence as the shared helper's template (rejected because ExpandSchema would break it)
CREATE TABLE golden_r."tpl$T{x}" (id int PRIMARY KEY);
-- objects whose privileges or names change after the scan
CREATE TABLE golden_r.colgrant (id int PRIMARY KEY, pub text, secret text);
INSERT INTO golden_r.colgrant VALUES (1, 'p1', 's1'), (2, 'p2', 's2');
CREATE TABLE golden_r.colgrant_nopk (pub text, secret text);
INSERT INTO golden_r.colgrant_nopk VALUES ('p1', 's1');
CREATE TABLE golden_r.revoked (id int PRIMARY KEY);
CREATE TABLE golden_r.renamed (id int PRIMARY KEY);
-- long values: a block returns only the head, a single-row fetch returns the full text. A json value shaped like the marker is not mistaken for it. char(n) padding and the geography summary
CREATE TABLE golden_r.longv (id int PRIMARY KEY, t text, j jsonb, c char(5), arr int[], gg geography(Point, 4326));
INSERT INTO golden_r.longv VALUES
    (1, repeat('x', 12000), '{"truncated": "y", "length": 1}', 'ab', '{1,2}', 'POINT(139 35)'),
    (2, 'short', jsonb_build_object('k', repeat('y', 12000)), NULL, NULL, NULL);

GRANT SELECT ON ALL TABLES IN SCHEMA golden_r TO kazamap_app;
GRANT SELECT ON golden_r.items, golden_r.v_items, golden_r.v_env, golden_r.rls, golden_r.slow_rls,
    golden_r.colgrant, golden_r.colgrant_nopk, golden_r.revoked TO golden_reader;
GRANT SELECT ON golden_r.rls TO golden_writer;
RESET ROLE;
GRANT ${MEMBERSHIP.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
ANALYZE golden_r.items, golden_r.slow_rls;
`

// Run after the scan: key_columns of VIEWs (tables_info is append-only, so add a row that copies the live row and changes only properties),
// and privilege and rename changes (tables_info stays as at scan time).
const AFTER_SCAN_SQL = `
CREATE TEMP TABLE golden_props AS
SELECT * FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_r' AND table_name IN ('v_items', 'v_badkey');
UPDATE golden_props SET properties = CASE table_name WHEN 'v_items' THEN '{"key_columns": ["id"]}'::json
                                                     ELSE '{"key_columns": ["nope"]}'::json END,
                        created_at = clock_timestamp();
INSERT INTO ${SYSTEM_SCHEMA}.tables_info (uid, structure_hash, created_at, properties, tags, type, table_type, table_schema,
    table_name, table_oid, columns, primary_columns, geom_columns, is_writable, has_live, is_hidden, read_roles, write_roles, status)
SELECT uid, structure_hash, created_at, properties, tags, type, table_type, table_schema,
    table_name, table_oid, columns, primary_columns, geom_columns, is_writable, has_live, is_hidden, read_roles, write_roles, status
FROM golden_props;
DROP TABLE golden_props;

REVOKE SELECT ON golden_r.revoked FROM golden_reader;
REVOKE SELECT ON golden_r.colgrant, golden_r.colgrant_nopk FROM golden_reader;
GRANT SELECT (id, pub) ON golden_r.colgrant TO golden_reader;
GRANT SELECT (pub) ON golden_r.colgrant_nopk TO golden_reader;
ALTER TABLE golden_r.renamed RENAME TO renamed2;
`

type Query = Record<string, string>

const callService = async (method: "get_index" | "post_scan", pgRole: string | null, routePath: string[] = [], queryString: Query = {}) => {
    const def = Services.tables[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, queryString }, { userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })
    return { statusCode: res.statusCode ?? 200, body: res.body }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

let uids = new Map<string, string>()
const uidOf = (name: string) => {
    const uid = uids.get(name)
    if (!uid) { throw new Error(`not scanned: ${name}`) }
    return uid
}

/** Calls the rows API. On failure returns { status, reason }. */
const rows = async (pgRole: string | null, table: string, q: Query = {}) => {
    const res = await callService("get_index", pgRole, [uidOf(table), "rows"], q)
    const body = res.body as any
    if (res.statusCode !== 200) { return { status: res.statusCode, reason: body?.reason ?? null } }
    return { status: 200, ...body.rows[0] }
}

/** Shrinks the result for the golden (only the first n rows, generation as presence only, tableoid hidden). */
const brief = (r: any, n = 3) => {
    if (r.status !== 200) { return r }
    const maskKey = (k: (string | null)[] | null) => r.key_kind === "ctid" && k?.length === 2 ? ["<tableoid>", k[1]] : k
    return {
        status: r.status,
        key_kind: r.key_kind,
        columns: r.columns,
        rows: r.data.length,
        head: r.data.slice(0, n),
        first_key: maskKey(r.first_key),
        last_key: maskKey(r.last_key),
        ...("total" in r ? { total: r.total, total_estimated: r.total_estimated } : {}),
        generation: r.generation === null ? null : "<relfilenode>",
    }
}

/**
 * Reads all blocks 3 ways (following after / following before from the end / all by OFFSET)
 * and returns whether each matches the order read directly as superuser. pick makes a comparison value from a row.
 */
const walk = async (pgRole: string | null, table: string, q: Query, expectedSql: string, pick: (row: unknown[]) => unknown[] = r => [r[0]]) => {
    const expected = (await admin.query({ text: expectedSql, rowMode: "array" })).rows.map(r => JSON.stringify(r))
    const first = await rows(pgRole, table, { ...q, block: "0", total: "1" })
    if (first.status !== 200) { return first }
    const total = first.total as number
    const last = Math.max(0, Math.ceil(total / 100) - 1)
    const ids = (b: any) => b.data.map((r: unknown[]) => JSON.stringify(pick(r)))

    const forward = [...ids(first)]
    let b: any = first
    for (let i = 1; i <= last; i++) {
        b = await rows(pgRole, table, { ...q, block: String(i), after: JSON.stringify(b.last_key) })
        forward.push(...ids(b))
    }
    b = await rows(pgRole, table, { ...q, block: String(last) })
    const backward: string[][] = [ids(b)]
    for (let i = last - 1; i >= 0; i--) {
        b = await rows(pgRole, table, { ...q, block: String(i), before: JSON.stringify(b.first_key) })
        backward.unshift(ids(b))
    }
    const offset: string[] = []
    for (let i = 0; i <= last; i++) {
        offset.push(...ids(await rows(pgRole, table, { ...q, block: String(i) })))
    }
    const same = (a: string[]) => JSON.stringify(a) === JSON.stringify(expected)
    return { total, key_kind: first.key_kind, forward: same(forward), backward: same(backward.flat()), offset: same(offset) }
}

const count = async (sql: string) => Number((await admin.query(sql)).rows[0].count)

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    const scan = await callService("post_scan", null)
    if (scan.statusCode !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan.body)}`) }
    await admin.query(AFTER_SCAN_SQL)
    uids = new Map((await admin.query(`
        SELECT table_schema || '.' || table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_r'`))
        .rows.map(r => [r.name, r.uid]))

    // ---- How the key is chosen: PK -> UNIQUE NOT NULL -> ctid. VIEWs: key_columns -> OFFSET ----
    result["01 how keys are chosen"] = {
        "items (PK)": brief(await rows(null, "golden_r.items", { block: "0", total: "1" })),
        "comp (composite PK)": brief(await rows(null, "golden_r.comp", { block: "0" })),
        "uq (NOT NULL UNIQUE)": brief(await rows(null, "golden_r.uq", { block: "0" })),
        "nopk (ctid)": brief(await rows(null, "golden_r.nopk", { block: "0" })),
        "part (partitioned table without a PK -> tableoid, ctid)": brief(await rows(null, "golden_r.part", { block: "0" })),
        "v_items (key_columns = [id])": brief(await rows(null, "golden_r.v_items", { block: "0" })),
        "v_badkey (column not in key_columns -> OFFSET)": brief(await rows(null, "golden_r.v_badkey", { block: "0" })),
        "mv (MVIEW; no NOT NULL so ctid, with a generation)": brief(await rows(null, "golden_r.mv", { block: "0" })),
        "mv_empty (not REFRESHed)": await rows(null, "golden_r.mv_empty", { block: "0" }),
    }

    // ---- Scans: after / before / OFFSET all match a direct ORDER BY ----
    const items = "golden_r.items"
    result["02 traversal (keyset / OFFSET)"] = {
        "items unsorted": await walk(null, items, {}, "SELECT id FROM golden_r.items ORDER BY id"),
        "items score asc (NULL last)": await walk(null, items, { sort: "score", dir: "asc" }, "SELECT id FROM golden_r.items ORDER BY score ASC, id ASC"),
        "items score desc (NULL first)": await walk(null, items, { sort: "score", dir: "desc" }, "SELECT id FROM golden_r.items ORDER BY score DESC, id DESC"),
        "items ts desc (down to microseconds)": await walk(null, items, { sort: "ts", dir: "desc" }, "SELECT id FROM golden_r.items ORDER BY ts DESC, id DESC"),
        "items name asc (with filter score >= 5)": await walk(null, items,
            { sort: "name", dir: "asc", filter: JSON.stringify([{ column: "score", op: "ge", value: "5" }]) },
            "SELECT id FROM golden_r.items WHERE score >= 5 ORDER BY name ASC, id ASC"),
        "comp (composite PK) v desc": await walk(null, "golden_r.comp", { sort: "v", dir: "desc" },
            "SELECT a, b FROM golden_r.comp ORDER BY v DESC, a DESC, b DESC", r => [r[0], r[1]]),
        "nopk (ctid) v asc": await walk(null, "golden_r.nopk", { sort: "v" },
            "SELECT w FROM golden_r.nopk ORDER BY v, ctid", r => [r[1]]),
        "part (tableoid, ctid)": await walk(null, "golden_r.part", {},
            "SELECT v FROM golden_r.part ORDER BY tableoid, ctid", r => [r[1]]),
        "v_items (key_columns) score desc": await walk(null, "golden_r.v_items", { sort: "score", dir: "desc" },
            "SELECT id FROM golden_r.items ORDER BY score DESC, id DESC"),
    }

    // ---- Filters: the count per operator is compared with superuser's count ----
    const filterCases: [string, unknown[], string][] = [
        ["eq name", [{ column: "name", op: "eq", value: "item 1" }], "name = 'item 1'"],
        ["ne score (NULL not included)", [{ column: "score", op: "ne", value: "3" }], "score <> 3"],
        ["lt score", [{ column: "score", op: "lt", value: "10" }], "score < 10"],
        ["le score", [{ column: "score", op: "le", value: "10" }], "score <= 10"],
        ["gt score", [{ column: "score", op: "gt", value: "10" }], "score > 10"],
        ["ge score", [{ column: "score", op: "ge", value: "10" }], "score >= 10"],
        ["eq ts (text with microseconds parsed as the column type)", [{ column: "ts", op: "eq", value: "2026-01-01 00:00:05.000005+00" }], "ts = '2026-01-01 00:00:05.000005+00'"],
        ["contains '50%_' (% and _ are literal characters)", [{ column: "name", op: "contains", value: "50%_" }], "strpos(name, '50%_') > 0"],
        ["contains '5_' (_ is not a wildcard)", [{ column: "name", op: "contains", value: "5_" }], "strpos(name, '5_') > 0"],
        ["contains 'ITEM 1' (case-insensitive)", [{ column: "name", op: "contains", value: "ITEM 1" }], "name ILIKE '%item 1%'"],
        ["contains on jsonb (compared as text)", [{ column: "attrs", op: "contains", value: "\"g\": 25}" }], "attrs::text LIKE '%\"g\": 25}'"],
        ["starts_with 'item 1'", [{ column: "name", op: "starts_with", value: "item 1" }], "name LIKE 'item 1%'"],
        ["is_null score", [{ column: "score", op: "is_null" }], "score IS NULL"],
        ["not_null geom", [{ column: "geom", op: "not_null" }], "geom IS NOT NULL"],
        ["AND (score >= 10 and name contains '1')", [{ column: "score", op: "ge", value: "10" }, { column: "name", op: "contains", value: "1" }], "score >= 10 AND name LIKE '%1%'"],
        ["SQL in a value is treated as a value", [{ column: "name", op: "eq", value: "'; DROP TABLE golden_r.items; --" }], "false"],
    ]
    const filters: Record<string, unknown> = {}
    for (const [name, f, where] of filterCases) {
        const r = await rows(null, items, { block: "0", total: "1", filter: JSON.stringify(f) })
        filters[name] = r.status === 200
            ? { total: r.total, matches_direct_sql: r.total === await count(`SELECT count(*) FROM golden_r.items WHERE ${where}`) }
            : r
    }
    filters["items still exists"] = await count("SELECT count(*) FROM golden_r.items") === 250
    result["03 filters"] = filters

    // ---- Rejections (400): column names, sort, operators, values, boundary keys ----
    const bad = (q: Query, table = items) => rows(null, table, { block: "0", ...q })
    result["04 rejection of invalid parameters"] = {
        "sort with a nonexistent column": await bad({ sort: "nope" }),
        "sort with a string that breaks the identifier": await bad({ sort: "id\" DESC; --" }),
        "sort on geometry": await bad({ sort: "geom" }),
        "sort on jsonb": await bad({ sort: "attrs" }),
        "sort on bytea": await bad({ sort: "payload" }),
        "dir other than asc / desc": await bad({ sort: "id", dir: "sideways" }),
        "filter is not JSON": await bad({ filter: "score>1" }),
        "filter is not an array": await bad({ filter: JSON.stringify({ column: "id", op: "eq", value: "1" }) }),
        "filter operator not in the enumeration": await bad({ filter: JSON.stringify([{ column: "name", op: "like", value: "%" }]) }),
        "filter column does not exist": await bad({ filter: JSON.stringify([{ column: "\"; DROP TABLE x; --", op: "eq", value: "1" }]) }),
        "filter value missing": await bad({ filter: JSON.stringify([{ column: "id", op: "eq" }]) }),
        "filter value is not a string": await bad({ filter: JSON.stringify([{ column: "id", op: "eq", value: 1 }]) }),
        "filter comparison on geometry": await bad({ filter: JSON.stringify([{ column: "geom", op: "lt", value: "0101000000" }]) }),
        "filter string comparison on geometry": await bad({ filter: JSON.stringify([{ column: "geom", op: "contains", value: "01" }]) }),
        "filter comparison on jsonb": await bad({ filter: JSON.stringify([{ column: "attrs", op: "lt", value: "{}" }]) }),
        "filter value too long": await bad({ filter: JSON.stringify([{ column: "name", op: "eq", value: "x".repeat(1001) }]) }),
        "filter value cannot be parsed as the column type (PG 22P02 -> 400)": await bad({ filter: JSON.stringify([{ column: "id", op: "eq", value: "abc" }]) }),
        "after length does not match the key": await bad({ block: "1", after: JSON.stringify(["1", "2"]) }),
        "after is not an array": await bad({ block: "1", after: "\"1\"" }),
        "NULL in the after key": await bad({ block: "1", sort: "score", after: JSON.stringify([null, null]) }),
        "after on a table without a key": await bad({ block: "1", after: JSON.stringify(["x"]) }, "golden_r.v_badkey"),
        "block is negative": await bad({ block: "-1" }),
        "block is not a number": await bad({ block: "abc" }),
    }

    // ---- Identifier escaping ----
    result["05 identifier escaping"] = {
        "\"we\"\"ird tab\" (a quote, a space, upper case and a reserved word)": brief(await rows(null, "golden_r.we\"ird tab", { block: "0", total: "1" })),
        "sort by \"Upper\" desc, filter by \"select\"": brief(await rows(null, "golden_r.we\"ird tab", {
            block: "0", sort: "Upper", dir: "desc", filter: JSON.stringify([{ column: "select", op: "eq", value: "x" }]),
        })),
        "after with \"col \"\"x\"\"\" as the key": brief(await rows(null, "golden_r.we\"ird tab", { block: "1", after: JSON.stringify(["1"]) })),
        "name containing $T{ (readable without rewriting)": await rows(null, "golden_r.tpl$T{x}", { block: "0" }),
    }

    // ---- Privileges (SET LOCAL ROLE to the effective role; PG decides in the end) ----
    result["06 privileges"] = {
        "items as golden_reader": brief(await rows("golden_reader", items, { block: "0", total: "1" }), 1),
        "items as golden_blind (not in read_roles -> 404)": await rows("golden_blind", items, { block: "0" }),
        "items as golden_writer (not in read_roles -> 404)": await rows("golden_writer", items, { block: "0" }),
        "rls as golden_reader (own rows only; total also respects RLS)": brief(await rows("golden_reader", "golden_r.rls", { block: "0", total: "1" })),
        "rls as golden_writer": brief(await rows("golden_writer", "golden_r.rls", { block: "0", total: "1" })),
        "rls as kazamap_app (no row matches the policy)": brief(await rows(null, "golden_r.rls", { block: "0", total: "1" })),
        "revoked as golden_reader (REVOKEd after the scan -> unreadable in the current catalog, so invisible -> 404)": await rows("golden_reader", "golden_r.revoked", { block: "0" }),
        "colgrant as golden_reader (changed to column-level GRANT after the scan -> only readable columns; the PK can be used as the key)": brief(await rows("golden_reader", "golden_r.colgrant", { block: "0", total: "1" })),
        "sort by secret of colgrant (unreadable column -> invalid_column)": await rows("golden_reader", "golden_r.colgrant", { block: "0", sort: "secret" }),
        "colgrant_nopk as golden_reader (ctid needs table-level SELECT -> OFFSET)": brief(await rows("golden_reader", "golden_r.colgrant_nopk", { block: "0" })),
        "renamed (renamed after the scan -> 409)": await rows(null, "golden_r.renamed", { block: "0" }),
    }

    // ---- Transaction settings: SET LOCAL ROLE, READ ONLY, timeouts, application_name ----
    const env = async (pgRole: string | null) => {
        const r = await rows(pgRole, "golden_r.v_env", { block: "0" })
        return r.status === 200 ? Object.fromEntries(r.columns.map((c: string, i: number) => [c, r.data[0][i]])) : r
    }
    const asReader = await env("golden_reader")
    const asApp = await env(null)
    // Nothing is left on the returned connection (SET LOCAL is undone at the end of the transaction).
    const after = await Rows(`SELECT current_user::text AS who, current_setting('application_name') AS app,
                                     current_setting('transaction_read_only') AS read_only`)
    result["07 transaction settings"] = { "as golden_reader": asReader, "as kazamap_app": asApp, "connection after being returned": after?.[0] }

    // ---- total: an estimate if count(*) is not in time ----
    result["08 total"] = {
        "items (exact count)": brief(await rows(null, items, { block: "0", total: "1" }), 0),
        "v_slow_count (VIEW; no estimate either -> null)": brief(await rows(null, "golden_r.v_slow_count", { block: "0", total: "1" }), 0),
        "slow_rls as golden_reader (estimate from reltuples)": brief(await rows("golden_reader", "golden_r.slow_rls", { block: "0", total: "1" }), 0),
        "no count unless total is specified (no total in the response)": !("total" in await rows(null, items, { block: "0" })),
    }

    // ---- A block that misses statement_timeout -> 504 ----
    result["09 statement_timeout"] = await rows(null, "golden_r.v_timeout", { block: "0" })

    // ---- MVIEW generation (relfilenode): changes on a REFRESH without CONCURRENTLY ----
    const gen1 = (await rows(null, "golden_r.mv", { block: "0" })).generation
    await admin.query("REFRESH MATERIALIZED VIEW golden_r.mv")
    const gen2 = (await rows(null, "golden_r.mv", { block: "0" })).generation
    // ---- Long values ----
    {
        const mask = (v: unknown): unknown => typeof v === "string" && v.length > 40 ? `<${v.length} chars: ${v.slice(0, 3)}…>`
            : Array.isArray(v) ? v.map(mask)
                : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x)])) : v
        const block = await rows(null, "golden_r.longv", { block: "0" })
        const one = await callService("get_index", null, [uidOf("golden_r.longv"), "rows", encodeURIComponent(JSON.stringify(["1"]))])
        const two = await callService("get_index", null, [uidOf("golden_r.longv"), "rows", encodeURIComponent(JSON.stringify(["2"]))])
        result["11 long values"] = {
            "one block (long text / json: head only)": block.status === 200 ? { columns: block.columns, data: mask(block.data) } : block,
            "single-row fetch (full text)": [one, two].map(r => (r.body as any)?.rows?.[0]?.row).map(mask),
        }
    }

    // ---- Sample table (sample=1): only ROWS_SAMPLE_SIZE rows; cut by sample_statement_timeout (100ms here) ----
    {
        const sampleOf = async (name: string) => {
            const r = await rows(null, name, { block: "0", sample: "1" })
            return r.status === 200 ? { rows: r.data.length, columns: r.columns.length } : r
        }
        result["12 sample"] = {
            "items (5 rows only)": await sampleOf(items),
            "v_slow_count (3ms per row; 5 rows finish in time)": await sampleOf("golden_r.v_slow_count"),
            "v_timeout (50ms per row; 5 rows exceed 100ms -> 504)": await sampleOf("golden_r.v_timeout"),
            "100 rows without sample": (await rows(null, "golden_r.v_slow_count", { block: "0" })).data.length,
        }
    }

    // ---- Choosing from a list of values (in; GET .../rows/distinct) ----
    {
        const inCases: [string, unknown[], string][] = [
            ["in score (compared as text)", [{ column: "score", op: "in", values: ["3", "10"] }], "score IN (3, 10)"],
            ["in score and blank (null)", [{ column: "score", op: "in", values: ["3", null] }], "score = 3 OR score IS NULL"],
            ["in blank only", [{ column: "score", op: "in", values: [null] }], "score IS NULL"],
            ["in with nothing selected (no rows remain)", [{ column: "score", op: "in", values: [] }], "false"],
            ["in name (% and _ are literal characters)", [{ column: "name", op: "in", values: ["item 50 50%_off", "item 1"] }], "name IN ('item 50 50%_off', 'item 1')"],
            ["AND of in and ge", [{ column: "score", op: "in", values: ["3", "10", "15"] }, { column: "score", op: "ge", value: "10" }], "score IN (10, 15)"],
            ["not_in score (NULL remains)", [{ column: "score", op: "not_in", values: ["3", "10"] }], "score IS NULL OR score NOT IN (3, 10)"],
            ["not_in score and blank (NULL excluded too)", [{ column: "score", op: "not_in", values: ["3", null] }], "score IS NOT NULL AND score <> 3"],
            ["not_in blank only", [{ column: "score", op: "not_in", values: [null] }], "score IS NOT NULL"],
            ["not_in empty (no narrowing)", [{ column: "score", op: "not_in", values: [] }], "true"],
            ["AND of not_in name and ge", [{ column: "name", op: "not_in", values: ["item 10"] }, { column: "score", op: "ge", value: "10" }], "name <> 'item 10' AND score >= 10"],
            ["SQL in an in value is treated as a value", [{ column: "name", op: "in", values: ["') OR true --"] }], "false"],
        ]
        const ins: Record<string, unknown> = {}
        for (const [name, f, where] of inCases) {
            const r = await rows(null, items, { block: "0", total: "1", filter: JSON.stringify(f) })
            ins[name] = r.status === 200
                ? { total: r.total, matches_direct_sql: r.total === await count(`SELECT count(*) FROM golden_r.items WHERE ${where}`) }
                : r
        }
        ins["in value is not an array"] = await bad({ filter: JSON.stringify([{ column: "score", op: "in", values: "3" }]) })
        ins["in value is a number"] = await bad({ filter: JSON.stringify([{ column: "score", op: "in", values: [3] }]) })
        ins["too many in values"] = await bad({ filter: JSON.stringify([{ column: "score", op: "in", values: Array.from({ length: 1001 }, (_v, i) => String(i)) }]) })
        ins["not_in value is not an array"] = await bad({ filter: JSON.stringify([{ column: "score", op: "not_in", value: "3" }]) })
        ins["in on geometry"] = await bad({ filter: JSON.stringify([{ column: "geom", op: "in", values: ["01"] }]) })

        const distinct = async (pgRole: string | null, table: string, q: Query) => {
            const res = await callService("get_index", pgRole, [uidOf(table), "rows", "distinct"], q)
            const body = res.body as any
            return res.statusCode === 200 ? body.rows[0] : { status: res.statusCode, reason: body?.reason ?? null }
        }
        const scores = await distinct(null, items, { column: "score" })
        const direct = (await admin.query({ text: "SELECT score::text, count(*)::int FROM golden_r.items GROUP BY 1 ORDER BY 2 DESC, 1", rowMode: "array" })).rows
        ins["distinct score (most frequent first; blank is null)"] = {
            head: scores.values?.slice(0, 3), truncated: scores.truncated,
            matches_direct_sql: JSON.stringify(scores.values?.map((v: any) => [v.value, v.count])) === JSON.stringify(direct),
        }
        ins["distinct score (reflects filters on other columns)"] = await distinct(null, items, {
            column: "score", filter: JSON.stringify([{ column: "name", op: "starts_with", value: "item 1" }, { column: "score", op: "ge", value: "18" }]),
        })
        ins["distinct name (search is a case-insensitive partial match)"] = await distinct(null, items, { column: "name", search: "50%_OFF" })
        const names = await distinct(null, items, { column: "name" })
        ins["distinct name (250 items, not truncated)"] = { count: names.values?.length, truncated: names.truncated }
        ins["distinct column does not exist"] = await distinct(null, items, { column: "nope" })
        ins["distinct column omitted"] = await distinct(null, items, {})
        ins["distinct on geometry"] = await distinct(null, items, { column: "geom" })
        ins["distinct on an unreadable column (secret of colgrant)"] = await distinct("golden_reader", "golden_r.colgrant", { column: "secret" })
        ins["distinct as golden_blind (not in read_roles -> 404)"] = await distinct("golden_blind", items, { column: "score" })
        result["13 selecting from a list of values (in / distinct)"] = ins
    }

    // ---- Date-time ranges (the web UI turns the grid's day range into ge and le; timestamptz gets a time zone name) ----
    {
        const tsCases: [string, unknown[], string][] = [
            ["timestamptz by an Asia/Tokyo day (Jan 1 9:00-9:01:59 JST)", [
                { column: "ts", op: "ge", value: "2026-01-01 09:00:00 Asia/Tokyo" },
                { column: "ts", op: "le", value: "2026-01-01 09:01:59.999999 Asia/Tokyo" },
            ], "ts >= '2026-01-01 00:00:00+00' AND ts < '2026-01-01 00:02:00+00'"],
            ["timestamptz by a UTC day", [{ column: "ts", op: "le", value: "2025-12-31 23:59:59.999999 UTC" }], "false"],
        ]
        const ts: Record<string, unknown> = {}
        for (const [name, f, where] of tsCases) {
            const r = await rows(null, items, { block: "0", total: "1", filter: JSON.stringify(f) })
            ts[name] = r.status === 200
                ? { total: r.total, matches_direct_sql: r.total === await count(`SELECT count(*) FROM golden_r.items WHERE ${where}`) }
                : r
        }
        result["14 datetime ranges"] = ts
    }

    result["10 MVIEW generation"] = { "has a generation": gen1 !== null, "changes on REFRESH": gen1 !== gen2, "null for a table": (await rows(null, items, { block: "0" })).generation }
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
