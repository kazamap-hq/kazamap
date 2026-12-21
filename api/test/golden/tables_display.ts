// Golden test for table and column display names and groups.
//
// Creates schemas golden_d and golden_d2 with comments in the test DB (default: kazamap_golden in docker's kazamap-dev-db-1), scans them, and checks
// display_name etc. in GET /tables and GET /tables/:uid, label/group/column_labels of PUT /tables/:uid, and scans that pick up comment changes.
// Results are compared with tables_display.golden.json. UPDATE_GOLDEN=1 rewrites it.
//
//   cd api && npx tsx test/golden/tables_display.ts
//
// Times are not kept in the golden (reduced to the difference in version counts). golden_d and golden_d2 are dropped at the end.

import "ansuko/plugins/prototype"
import _ from "ansuko"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tables_display.golden.json")

setupConfig({})

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_d CASCADE;
DROP SCHEMA IF EXISTS golden_d2 CASCADE;
`

const SETUP_SQL = `
CREATE SCHEMA golden_d;
CREATE SCHEMA golden_d2;
GRANT USAGE ON SCHEMA golden_d, golden_d2 TO kazamap_app;
-- kz[group] on a schema is the default group. Anything after the comma is not used
COMMENT ON SCHEMA golden_d IS 'Schema description kz[Admin, ignored]';

CREATE TABLE golden_d.t_full (id int PRIMARY KEY, name text, note text, extra int);
-- The name is everything after the first comma (it may contain commas)
COMMENT ON TABLE golden_d.t_full IS 'kz[Statistics,Population, 2020] Census population';
COMMENT ON COLUMN golden_d.t_full.id IS 'kz[Identifier] Primary key';
COMMENT ON COLUMN golden_d.t_full.name IS 'kz[Name, Full name]';
COMMENT ON COLUMN golden_d.t_full.note IS 'Description only';
CREATE TABLE golden_d.t_name (id int PRIMARY KEY);
COMMENT ON TABLE golden_d.t_name IS 'kz[Population]';
CREATE TABLE golden_d.t_group_only (id int PRIMARY KEY);
COMMENT ON TABLE golden_d.t_group_only IS 'kz[Statistics,]';
CREATE TABLE golden_d.t_tail (id int PRIMARY KEY);
COMMENT ON TABLE golden_d.t_tail IS 'Description first  kz[ Boundary , Municipality ]  ';
CREATE TABLE golden_d.t_plain (id int PRIMARY KEY);
COMMENT ON TABLE golden_d.t_plain IS 'This table stores addresses';
CREATE TABLE golden_d.t_empty (id int PRIMARY KEY);
COMMENT ON TABLE golden_d.t_empty IS 'kz[]';
-- Uppercase KZ[ is not read as the notation
CREATE TABLE golden_d.t_upper (id int PRIMARY KEY);
COMMENT ON TABLE golden_d.t_upper IS 'KZ[Upper,Name]';
-- Only the first kz[...] is used
CREATE TABLE golden_d.t_twice (id int PRIMARY KEY);
COMMENT ON TABLE golden_d.t_twice IS 'kz[First] and kz[Second]';
-- Inner [ ] are kept in the content when balanced; when unbalanced, it is cut at the first ]
CREATE TABLE golden_d.t_nested (id int PRIMARY KEY);
COMMENT ON TABLE golden_d.t_nested IS 'kz[Road,National route[General]] Description';
CREATE TABLE golden_d.t_unbalanced (id int PRIMARY KEY);
COMMENT ON TABLE golden_d.t_unbalanced IS 'kz[Road[General] Description';
CREATE TABLE golden_d.t_none (id int PRIMARY KEY);
-- Without a schema comment there is no group
CREATE TABLE golden_d2.t_nogroup (id int PRIMARY KEY);
CREATE VIEW golden_d2.v AS SELECT id FROM golden_d2.t_nogroup;
COMMENT ON VIEW golden_d2.v IS 'kz[Views,View name]';

GRANT SELECT ON ALL TABLES IN SCHEMA golden_d, golden_d2 TO kazamap_app;
`

type Body = Record<string, unknown> | unknown

const APP = { pgRole: null }
const ADMIN = { pgRole: null, apiRole: "admin" }
type User = typeof APP | typeof ADMIN

const call = async (method: "get_index" | "put_index" | "post_scan", user: User, routePath: string[] = [], data?: Body) => {
    const def = Services.tables[method] as [Function, unknown]
    const res = await def[0](
        { path: routePath, data, queryString: {} },
        { userInfo: { user: { uid: TEST_USER_UID, role: (user as typeof ADMIN).apiRole ?? "user", pgRole: user.pgRole } } },
    )
    return { status: res.statusCode ?? 200, body: res.body as any }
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

const scan = async () => {
    const res = await call("post_scan", APP)
    if (res.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(res.body)}`) }
    return res.body.rows[0]
}

const DISPLAY_KEYS = ["display_name", "display_name_source", "display_group", "display_group_source", "description"]

/** Display fields of the golden_d and golden_d2 rows of GET /tables (schema.name -> value). */
const listDisplay = async () => {
    const res = await call("get_index", APP)
    const rows = (res.body.rows as any[]).filter(t => ["golden_d", "golden_d2"].includes(t.table_schema))
    return Object.fromEntries(rows.map(t => [`${t.table_schema}.${t.table_name}`, _.pick(t, DISPLAY_KEYS)]))
}

const detail = async (table: string) => {
    const res = await call("get_index", APP, [uidOf(table)])
    if (res.status !== 200) { throw new Error(`detail failed: ${res.status}`) }
    return res.body.rows[0]
}

const columnsDisplay = async (table: string) =>
    Object.fromEntries(((await detail(table)).columns as any[]).map(c => [c.name, _.pick(c, ["display_name", "display_name_source", "description"])]))

/** PUTs with the current updated_at as base (admin). */
const put = async (table: string, body: Record<string, unknown>) => {
    const current = await detail(table)
    const res = await call("put_index", ADMIN, [uidOf(table)], { base_updated_at: new Date(current.updated_at).toISOString(), ...body })
    if (res.status !== 200) {
        return { status: res.status, reason: res.body?.reason ?? null }
    }
    const d = res.body.rows[0]
    return { status: 200, properties: d.properties, ..._.pick(d, DISPLAY_KEYS) }
}

const logCount = async (table: string) =>
    Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.tables_info WHERE uid = $1`, [uidOf(table)])).rows[0].count)

const logCounts = async (tables: string[]) => Object.fromEntries(await Promise.all(tables.map(async t => [t, await logCount(t)])))

/** How the version count grew since before. */
const grown = (before: Record<string, number>, after: Record<string, number>) =>
    Object.fromEntries(Object.keys(before).map(k => [k, after[k] - before[k]]))

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(SETUP_SQL)
    await scan()
    uids = new Map((await admin.query(`
        SELECT table_schema || '.' || table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema IN ('golden_d', 'golden_d2')`))
        .rows.map(r => [r.name, r.uid]))

    // ---- Each comment notation and the schema's default group ----
    result["01 comment notation (GET /tables)"] = await listDisplay()
    const full = await detail("golden_d.t_full")
    result["02 detail"] = {
        ..._.pick(full, DISPLAY_KEYS),
        comment: full.comment,
        schema_comment: full.schema_comment,
        "the list does not include the raw comment": !("comment" in (await call("get_index", APP)).body.rows[0]),
    }

    // ---- kz[name] in a column comment ----
    result["03 column display names (comment)"] = await columnsDisplay("golden_d.t_full")

    // ---- A kazamap alias wins; removing it falls back to the comment ----
    result["04 alias"] = {
        "label and group": await put("golden_d.t_full", { label: "  Alias  ", group: "Other group" }),
        "table without a comment": await put("golden_d.t_none", { label: "Name only" }),
        "alias over the schema group": await put("golden_d.t_name", { group: "Overridden" }),
        "remove (null and empty)": await put("golden_d.t_full", { label: null, group: "" }),
        "the same value does not add a version": await (async () => {
            const before = await logCount("golden_d.t_none")
            await put("golden_d.t_none", { label: "Name only" })
            return await logCount("golden_d.t_none") - before
        })(),
    }

    result["05 alias errors"] = {
        "label 129 chars": await put("golden_d.t_full", { label: "あ".repeat(129) }),
        "label 128 chars": (await put("golden_d.t_full", { label: "あ".repeat(128) })).status,
        "label is a number": await put("golden_d.t_full", { label: 1 }),
        "group 65 chars": await put("golden_d.t_full", { group: "a".repeat(65) }),
        "group 64 chars": (await put("golden_d.t_full", { group: "a".repeat(64) })).status,
        "group is an array": await put("golden_d.t_full", { group: ["a"] }),
    }
    await put("golden_d.t_full", { label: null, group: null })

    // ---- Column aliases ----
    result["06 column aliases"] = {
        "set": (await put("golden_d.t_full", { column_labels: { name: "Full name" } })).properties,
        "merge per key": (await put("golden_d.t_full", { column_labels: { note: " Remarks ", extra: "Extra" } })).properties,
        "column display names": await columnsDisplay("golden_d.t_full"),
        "remove (null and empty)": (await put("golden_d.t_full", { column_labels: { name: null, extra: "" } })).properties,
        "column display names after removing": await columnsDisplay("golden_d.t_full"),
        "removing all removes the key": (await put("golden_d.t_full", { column_labels: { note: null } })).properties,
    }
    result["07 column alias errors"] = {
        "no such column": await put("golden_d.t_full", { column_labels: { nope: "x" } }),
        "129 chars": await put("golden_d.t_full", { column_labels: { name: "あ".repeat(129) } }),
        "value is a number": await put("golden_d.t_full", { column_labels: { name: 1 } }),
        "array": await put("golden_d.t_full", { column_labels: ["name"] }),
        "null": await put("golden_d.t_full", { column_labels: null }),
    }

    // ---- Kind of column filter (properties.column_filters) ----
    result["07b column filter kinds"] = {
        "set to select": (await put("golden_d.t_full", { column_filters: { name: "select" } })).properties,
        "merge per key": (await put("golden_d.t_full", { column_filters: { note: "search" } })).properties,
        "remove with null (back to default)": (await put("golden_d.t_full", { column_filters: { note: null } })).properties,
        "removing all removes the key": (await put("golden_d.t_full", { column_filters: { name: null } })).properties,
        "no such column": await put("golden_d.t_full", { column_filters: { nope: "select" } }),
        "unknown kind": await put("golden_d.t_full", { column_filters: { name: "range" } }),
        "array": await put("golden_d.t_full", { column_filters: ["name"] }),
    }

    // ---- Scan: no new version when nothing changes; a comment-only change is also a new version ----
    const watched = ["golden_d.t_full", "golden_d.t_name", "golden_d.t_none", "golden_d2.t_nogroup"]
    await put("golden_d.t_name", { label: "Alias stays" })
    let before = await logCounts(watched)
    await scan()
    const unchanged = grown(before, await logCounts(watched))

    before = await logCounts(watched)
    await admin.query("COMMENT ON TABLE golden_d.t_name IS 'kz[New name] New description'")
    await scan()
    const tableComment = { versions: grown(before, await logCounts(watched)), display: _.pick(await detail("golden_d.t_name"), [...DISPLAY_KEYS, "comment"]) }

    before = await logCounts(watched)
    await admin.query("COMMENT ON COLUMN golden_d.t_full.extra IS 'kz[Extra column]'")
    await scan()
    const columnComment = { versions: grown(before, await logCounts(watched)), column: (await columnsDisplay("golden_d.t_full")).extra }

    before = await logCounts(watched)
    await admin.query("COMMENT ON SCHEMA golden_d IS 'kz[Boundary]'")
    await scan()
    const schemaComment = {
        versions: grown(before, await logCounts(watched)),
        groups: _.mapValues(await listDisplay(), (d: any) => d.display_group),
    }

    before = await logCounts(watched)
    await admin.query("COMMENT ON TABLE golden_d.t_name IS NULL")
    await scan()
    const removedComment = { versions: grown(before, await logCounts(watched)), display: _.pick(await detail("golden_d.t_name"), [...DISPLAY_KEYS, "comment"]) }

    result["08 scan and comments"] = {
        "no new version if nothing changes": unchanged,
        "table comment": tableComment,
        "column comment only": columnComment,
        "schema comment (all tables of that schema)": schemaComment,
        "remove the comment (the alias stays)": removedComment,
    }

    // ---- Renaming a column drops its alias (looked up by column name) ----
    await put("golden_d.t_full", { column_labels: { note: "Remarks" } })
    await admin.query("ALTER TABLE golden_d.t_full RENAME COLUMN note TO memo")
    await scan()
    result["09 column rename"] = {
        column: _.pick(await columnsDisplay("golden_d.t_full"), ["memo"]),
        "can be set again with the new column name": (await put("golden_d.t_full", { column_labels: { memo: "Memo" } })).status,
        "the old column name can no longer be set": await put("golden_d.t_full", { column_labels: { note: "Remarks" } }),
    }
    // An old key (note) is dropped the next time column aliases are saved.
    result["09b old keys are dropped on save"] = (await put("golden_d.t_full", { column_labels: { memo: "Memo 2" } })).properties

    // ---- Update history: a comment-only version is comment_changed ----
    const history = async (table: string) => {
        const res = await call("get_index", APP, [uidOf(table), "history"])
        return (res.body.rows as any[]).map(h => _.pick(h, ["first", "structure_changed", "comment_changed"]))
    }
    result["10 update history (newest first)"] = { "golden_d.t_name": await history("golden_d.t_name"), "golden_d2.t_nogroup": await history("golden_d2.t_nogroup") }

    // ---- Aliases can be set and looked up even when the column name is a property name of Object ----
    await admin.query(`CREATE TABLE golden_d.t_odd (id int PRIMARY KEY, "constructor" text, "__proto__" text); GRANT SELECT ON golden_d.t_odd TO kazamap_app`)
    await scan()
    uids.set("golden_d.t_odd", (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_d' AND table_name = 't_odd'`)).rows[0].uid)
    result["11 column names constructor and __proto__"] = {
        "column display names before setting": await columnsDisplay("golden_d.t_odd"),
        "set": (await put("golden_d.t_odd", { column_labels: JSON.parse('{"__proto__": "Proto", "constructor": "Constructor"}') })).properties,
        "column display names after setting": await columnsDisplay("golden_d.t_odd"),
    }
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
