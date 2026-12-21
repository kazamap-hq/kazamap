// Golden test for PUT /tables/:uid (editing metadata) and GET /tables/:uid/history.
//
// Creates schema golden_m in the test DB (default: kazamap_golden in docker's kazamap-dev-db-1), scans it, and edits
// while switching the effective role and the API role. Results are compared with tables_meta.golden.json. UPDATE_GOLDEN=1 rewrites it.
//
//   cd api && npm run test:golden
//
// Times are not kept in the golden (reduced to counts, order and presence). At the end golden_m is dropped and the added role memberships are removed.

import "ansuko/plugins/prototype"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tables_meta.golden.json")
// Fixed so that the test can hold the same advisory lock when checking busy (409).
const LOCK_CLASS = 4242

setupConfig({ transaction: { advisory_lock_class: LOCK_CLASS } })

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")

const ROLES = ["golden_reader", "golden_writer", "golden_blind", "golden_owner", "golden_meta_member"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_m CASCADE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'golden_meta_member') THEN
        REVOKE golden_writer FROM golden_meta_member;
    END IF;
END $$;
`

const SETUP_SQL = `
CREATE SCHEMA golden_m AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_m TO kazamap_app, golden_reader, golden_writer;
SET ROLE golden_owner;
CREATE TABLE golden_m.pk (id int PRIMARY KEY, name text, note text);
INSERT INTO golden_m.pk SELECT g, 'n' || g, NULL FROM generate_series(1, 5) g;
-- NOT NULL UNIQUE instead of a PK
CREATE TABLE golden_m.uq (code text NOT NULL UNIQUE, v int);
-- no PK
CREATE TABLE golden_m.nopk (v int);
CREATE VIEW golden_m.v AS SELECT id, name FROM golden_m.pk;
-- writable by anyone (PUBLIC in write_roles)
CREATE TABLE golden_m.pub (id int PRIMARY KEY);
-- structure changed after the scan (structure_changed in the history)
CREATE TABLE golden_m.alter_me (id int PRIMARY KEY);

GRANT SELECT ON ALL TABLES IN SCHEMA golden_m TO kazamap_app, golden_reader, golden_writer;
GRANT INSERT, UPDATE ON golden_m.pk, golden_m.uq, golden_m.alter_me TO golden_writer;
GRANT UPDATE ON golden_m.v TO golden_writer;
GRANT SELECT, INSERT ON golden_m.pub TO PUBLIC;
RESET ROLE;
-- an inherited role also counts as being in write_roles
GRANT golden_writer TO golden_meta_member;
GRANT USAGE ON SCHEMA golden_m TO golden_meta_member;
`

type Body = Record<string, unknown> | unknown

/** Calls the tables service. apiRole is the role on the API (users.role); pgRole is the effective role. */
const call = async (method: "get_index" | "put_index" | "post_scan", user: { pgRole: string | null, apiRole?: string },
    routePath: string[] = [], data?: Body, queryString: Record<string, string> = {}) => {
    const def = Services.tables[method] as [Function, unknown]
    const res = await def[0](
        { path: routePath, data, queryString },
        { userInfo: { user: { uid: TEST_USER_UID, role: user.apiRole ?? "user", pgRole: user.pgRole } } },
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

const APP = { pgRole: null }
const WRITER = { pgRole: "golden_writer" }
const MEMBER = { pgRole: "golden_meta_member" }
const READER = { pgRole: "golden_reader" }
const READER_ADMIN = { pgRole: "golden_reader", apiRole: "admin" }
const BLIND = { pgRole: "golden_blind" }
const BLIND_ADMIN = { pgRole: "golden_blind", apiRole: "admin" }

const detail = async (user: typeof APP | typeof READER_ADMIN, table: string) => {
    const res = await call("get_index", user, [uidOf(table)])
    return res.status === 200 ? res.body.rows[0] : { status: res.status }
}

/** PUTs with the current updated_at as base. If base is given, it is used. */
const put = async (user: typeof APP | typeof READER_ADMIN, table: string, body: Record<string, unknown>, base?: string) => {
    // The service is called directly, so updated_at stays a Date (an ISO string in JSON over HTTP).
    const current = await detail(APP, table)
    const res = await call("put_index", user, [uidOf(table)], { base_updated_at: base ?? new Date(current.updated_at).toISOString(), ...body })
    if (res.status !== 200) {
        return { status: res.status, reason: res.body?.reason ?? null }
    }
    const d = res.body.rows[0]
    return { status: 200, properties: d.properties, tags: d.tags, is_hidden: d.is_hidden, can_edit_meta: d.can_edit_meta }
}

const logCount = async (table: string) =>
    Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.tables_info WHERE uid = $1`, [uidOf(table)])).rows[0].count)

const keyKind = async (table: string) => {
    const res = await call("get_index", APP, [uidOf(table), "rows"], undefined, { block: "0" })
    return res.status === 200 ? res.body.rows[0].key_kind : { status: res.status, reason: res.body?.reason }
}

const scan = async () => {
    const res = await call("post_scan", APP)
    if (res.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(res.body)}`) }
    return res.body.rows[0]
}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await scan()
    uids = new Map((await admin.query(`
        SELECT table_schema || '.' || table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_m'`))
        .rows.map(r => [r.name, r.uid]))

    // ---- Detail: can_edit_meta (write_roles x effective role, or API admin) and primary_kind ----
    const canEdit = async (user: typeof APP | typeof READER_ADMIN, table: string) => {
        const d = await detail(user, table)
        return "can_edit_meta" in d ? d.can_edit_meta : d
    }
    result["01 can_edit_meta"] = {
        "pk: writer": await canEdit(WRITER, "golden_m.pk"),
        "pk: role inheriting writer": await canEdit(MEMBER, "golden_m.pk"),
        "pk: reader": await canEdit(READER, "golden_m.pk"),
        "pk: reader but API admin": await canEdit(READER_ADMIN, "golden_m.pk"),
        "pk: invisible role (404 even for admin)": await canEdit(BLIND_ADMIN, "golden_m.pk"),
        "v (VIEW): writer": await canEdit(WRITER, "golden_m.v"),
        "pub (PUBLIC in write_roles): reader": await canEdit(READER, "golden_m.pub"),
        "pk: kazamap_app (neither owner nor in write_roles)": await canEdit(APP, "golden_m.pk"),
    }
    result["02 primary_kind"] = {
        pk: (await detail(APP, "golden_m.pk")).primary_kind,
        uq: (await detail(APP, "golden_m.uq")).primary_kind,
        nopk: (await detail(APP, "golden_m.nopk")).primary_kind,
        v: (await detail(APP, "golden_m.v")).primary_kind,
    }

    // ---- Edit privileges ----
    result["03 edit privileges"] = {
        "reader → 403": await put(READER, "golden_m.pk", { tags: ["x"] }),
        "invisible role -> 404": await put(BLIND, "golden_m.pk", { tags: ["x"] }),
        "admin of invisible role -> 404": await put(BLIND_ADMIN, "golden_m.pk", { tags: ["x"] }),
        "writer → 200": await put(WRITER, "golden_m.pk", { tags: ["sightseeing", "POI"] }),
        "role inheriting writer -> 200": await put(MEMBER, "golden_m.pk", { is_hidden: true }),
        "reader but admin -> 200": await put(READER_ADMIN, "golden_m.pk", { is_hidden: false }),
        "writable by PUBLIC -> 200 even for reader": await put(READER, "golden_m.pub", { tags: ["pub"] }),
    }

    // ---- Body validation ----
    result["04 body validation"] = {
        "body is an array": (await call("put_index", WRITER, [uidOf("golden_m.pk")], [])).body.reason,
        "base_updated_at missing": (await call("put_index", WRITER, [uidOf("golden_m.pk")], { tags: [] })).body.reason,
        "base_updated_at is not a datetime": await put(WRITER, "golden_m.pk", { tags: [] }, "yesterday"),
        "nothing to change": await put(WRITER, "golden_m.pk", {}),
        "unknown field": await put(WRITER, "golden_m.pk", { tags: [], properties: { a: 1 } }),
        "is_hidden is a string": await put(WRITER, "golden_m.pk", { is_hidden: "true" }),
        "tags is a string": await put(WRITER, "golden_m.pk", { tags: "a" }),
        "tags has an empty string": await put(WRITER, "golden_m.pk", { tags: ["a", "  "] }),
        "tags has 65 characters": await put(WRITER, "golden_m.pk", { tags: ["x".repeat(65)] }),
        "tags has 33 items": await put(WRITER, "golden_m.pk", { tags: Array.from({ length: 33 }, (_v, i) => `t${i}`) }),
        "tags are trimmed and deduplicated": await put(WRITER, "golden_m.pk", { tags: [" a ", "a", "b"] }),
        "empty tags become null": await put(WRITER, "golden_m.pk", { tags: [] }),
    }

    // ---- key_columns (VIEWs only; only columns that exist in columns) ----
    result["05 key_columns"] = {
        "cannot be set on a table": await put(WRITER, "golden_m.pk", { key_columns: ["id"] }),
        "null cannot be set on a table either": await put(WRITER, "golden_m.pk", { key_columns: null }),
        "nonexistent column": await put(WRITER, "golden_m.v", { key_columns: ["nope"] }),
        "duplicate": await put(WRITER, "golden_m.v", { key_columns: ["id", "id"] }),
        "empty array": await put(WRITER, "golden_m.v", { key_columns: [] }),
        "string": await put(WRITER, "golden_m.v", { key_columns: "id" }),
        "17 columns": await put(WRITER, "golden_m.v", { key_columns: Array.from({ length: 17 }, () => "id") }),
    }

    // ---- After an edit the key kind of the rows API changes (other keys of properties remain) ----
    await admin.query(`
        CREATE TEMP TABLE golden_props AS SELECT * FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE uid = $$${uidOf("golden_m.v")}$$;
        UPDATE golden_props SET properties = '{"memo": "keep"}'::json, created_at = clock_timestamp();
        INSERT INTO ${SYSTEM_SCHEMA}.tables_info (uid, structure_hash, created_at, properties, tags, type, table_type, table_schema,
            table_name, table_oid, columns, primary_columns, geom_columns, is_writable, has_live, is_hidden, read_roles, write_roles, status)
        SELECT uid, structure_hash, created_at, properties, tags, type, table_type, table_schema,
            table_name, table_oid, columns, primary_columns, geom_columns, is_writable, has_live, is_hidden, read_roles, write_roles, status
        FROM golden_props;
        DROP TABLE golden_props;
    `)
    const before = await keyKind("golden_m.v")
    const set = await put(WRITER, "golden_m.v", { key_columns: ["id"] })
    const afterSet = await keyKind("golden_m.v")
    const cleared = await put(WRITER, "golden_m.v", { key_columns: null })
    result["06 key_columns and the rows API key"] = {
        "before setting": before,
        "key_columns = [id]": set,
        "after setting": afterSet,
        "cleared with null (memo remains)": cleared,
        "after clearing": await keyKind("golden_m.v"),
    }

    // ---- Log (append-only): one row is added on change, none without change. No UPDATE ----
    const n0 = await logCount("golden_m.uq")
    await put(WRITER, "golden_m.uq", { tags: ["a"] })
    const n1 = await logCount("golden_m.uq")
    await put(WRITER, "golden_m.uq", { tags: ["a"], is_hidden: false })
    const n2 = await logCount("golden_m.uq")
    await put(WRITER, "golden_m.uq", { is_hidden: true, tags: ["a", "b"] })
    const n3 = await logCount("golden_m.uq")
    const latest = (await admin.query(`
        SELECT created_user_uid, tags, is_hidden, structure_hash = (SELECT structure_hash FROM ${SYSTEM_SCHEMA}.tables_info WHERE uid = $1 ORDER BY created_at LIMIT 1) AS same_structure
        FROM ${SYSTEM_SCHEMA}.tables_info WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [uidOf("golden_m.uq")])).rows[0]
    const liveRows = Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE uid = $1`, [uidOf("golden_m.uq")])).rows[0].count)
    result["07 log"] = {
        "initial (scan)": n0,
        "change tags -> +1": n1 - n0,
        "same value -> +0": n2 - n1,
        "change 2 fields -> +1": n3 - n2,
        "latest row": { ...latest, created_user_uid: latest.created_user_uid?.trim() === TEST_USER_UID ? "<test user>" : latest.created_user_uid },
        "live is 1 row": liveRows,
    }

    // ---- Optimistic locking and locks ----
    const stale = new Date((await detail(APP, "golden_m.pk")).updated_at).toISOString()
    await put(WRITER, "golden_m.pk", { tags: ["new"] })
    const lock = new pg.Client({ connectionString: SUPERUSER_URL })
    await lock.connect()
    let busy: unknown
    try {
        await lock.query("SELECT pg_advisory_lock($1, 1)", [LOCK_CLASS])
        busy = await put(WRITER, "golden_m.pk", { tags: ["busy"] })
        await lock.query("SELECT pg_advisory_unlock($1, 1)", [LOCK_CLASS])
    } finally {
        await lock.end()
    }
    result["08 conflicts"] = {
        "stale base_updated_at -> 409": await put(WRITER, "golden_m.pk", { tags: ["late"] }, stale),
        "stale base -> 409 even with the same value": await put(WRITER, "golden_m.pk", { tags: ["new"] }, stale),
        "a scan (or another edit) holds the lock -> 409 busy": busy,
        "passes once the lock is released": await put(WRITER, "golden_m.pk", { tags: ["after"] }),
        "final tags": (await detail(APP, "golden_m.pk")).tags,
    }

    // ---- A scan keeps the edited values. A row whose structure changed shows structure_changed in the history ----
    await admin.query("ALTER TABLE golden_m.alter_me ADD COLUMN extra int")
    await put(WRITER, "golden_m.alter_me", { tags: ["before-alter"] })
    const scanResult = await scan()
    await put(WRITER, "golden_m.alter_me", { is_hidden: true })
    const alterDetail = await detail(APP, "golden_m.alter_me")
    result["09 scan and edit"] = {
        // added / unchanged also depend on schemas left by other golden tests, so look only at updated.
        "scan updated (alter_me)": scanResult.updated,
        "tags remain after the scan": alterDetail.tags,
        is_hidden: alterDetail.is_hidden,
    }

    // ---- Update history (newest first) ----
    const history = await call("get_index", READER, [uidOf("golden_m.alter_me"), "history"])
    result["10 update history"] = {
        status: history.status,
        rows: (history.body.rows as any[]).map(h => ({
            first: h.first,
            deleted: h.deleted,
            structure_changed: h.structure_changed,
            tags: h.tags,
            is_hidden: h.is_hidden,
            user: h.created_user_uid?.trim() === TEST_USER_UID ? "<test user>" : h.created_user_uid,
            has_created_at: typeof h.created_at === "string" || h.created_at instanceof Date,
            name: `${h.table_schema}.${h.table_name}`,
        })),
        "invisible role -> 404": (await call("get_index", BLIND, [uidOf("golden_m.alter_me"), "history"])).status,
        "unknown subpath -> 404": (await call("get_index", APP, [uidOf("golden_m.alter_me"), "nope"])).status,
        "PUT subpath -> 404": (await call("put_index", WRITER, [uidOf("golden_m.alter_me"), "x"], { tags: [] })).status,
    }
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
