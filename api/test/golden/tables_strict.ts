// Golden test for how strict-mode users' tables are handled.
//   GET  /tables/:uid/rows       functions inside a VIEW
//   POST /tables/:uid/rows       UPDATE triggers
//   POST /tables/:uid/geometry   adding geometry (UPDATE triggers over all rows)
//   GET  /tables/:uid/sample     functions inside a VIEW
//   POST /layers/:uid/stats      functions inside a VIEW (unique values)
//   WriteImport                  import writes (INSERT triggers on re-import, owner of a new table,
//                                re-importing an exported file = upsert / add versions by the file's kz_uid)
//   GET / PUT /layers            marks layers with no role record in strict mode (a self layer made earlier by a user without a role) and re-saves them with the current role
//   POST /tables/:uid/refresh    functions in an MVIEW definition (REFRESH is a security-restricted operation, so SET ROLE is impossible)
//   GET  /tables/:uid/rows/:key/versions, /changes, POST /tables/:uid/rows/:key/revert
//                                history and revert of an append table's _live (read and written over the login connection; names and records go through kazamap_app)
//
// User code (golden_s.escape(): returns with set_config('role', 'none', true), then reads golden_s.secret, which only kazamap_app can read) is planted in
// VIEWs and triggers to see how far back the role can return. Simple mode can return to kazamap_app (pg_role is not a boundary; by design),
// strict mode only to the login role (golden_s_login), so secret cannot be read.
// The login connection of pg_role golden_s_user is golden_s_login (a member of golden_s_user). golden_s_blind is a pg_role without connection info.
// golden_s_ins (login connection golden_s_ins_login) is a role that is not the owner and was granted only SELECT and INSERT (used when re-importing an exported file).
// Results are compared with tables_strict.golden.json.
//
//   cd api && npx tsx test/golden/tables_strict.ts

import "ansuko/plugins/prototype"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, captureAuditLogs, compareGolden, resetSql, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tables_strict.golden.json")
const LOGIN_PASSWORD = "golden_s_login_pw"
const INS_PASSWORD = "golden_s_ins_login_pw"

setupConfig({ tile_server_endpoint: "/tiles" }, {
    roles: {
        golden_s_user: { user: "golden_s_login", password: LOGIN_PASSWORD },
        golden_s_ins: { user: "golden_s_ins_login", password: INS_PASSWORD },
    },
})

// ---- tile-server stub (enough to create layers for stats; role_login is ignored) ----
// GET /layers?ids= returns the created rows. A layer_id of roleRequired gets role_required (a self layer that cannot be served in strict mode)
// and is cleared by a PATCH that sends pg_role (the real tile-server decides from map_configs.pg_role). The PATCH body is recorded in patched.
const tileRows = new Map<string, Record<string, unknown>>()
const roleRequired = new Set<string>()
// A layer_id of roleNotConfigured gets role_not_configured (a layer of a user without a role in a setup where the tile-server's DB user is separate: pg_role is the api's connection user).
const roleNotConfigured = new Set<string>()
const patched: { layer_id: string, pg_role: unknown, role_login: unknown }[] = []
const stub = http.createServer((req, res) => {
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
        const send = (status: number, data: unknown) => {
            res.writeHead(status, { "Content-Type": "application/json" })
            res.end(JSON.stringify(data))
        }
        const url = new URL(req.url ?? "/", "http://stub")
        const row = (id: string) => ({ ...tileRows.get(id), role_required: roleRequired.has(id), role_not_configured: roleNotConfigured.has(id) })
        if (req.method === "POST" && url.pathname === "/layers") {
            const data = JSON.parse(body)
            tileRows.set(data.layer_id, { layer_id: data.layer_id, cache_buster: "0", srid: 4326, tile_url_template: `/tiles/${data.layer_id}/{z}/{x}/{y}.pbf` })
            return send(201, { result: true, rows: [row(data.layer_id)] })
        }
        if (req.method === "GET" && url.pathname === "/layers") {
            const ids = (url.searchParams.get("ids") ?? "").split(",").filter(id => tileRows.has(id))
            return send(200, { result: true, rows: ids.map(row) })
        }
        const m = url.pathname.match(/^\/layers\/([^/]+)$/)
        if (req.method === "PATCH" && m && tileRows.has(decodeURIComponent(m[1]))) {
            const id = decodeURIComponent(m[1])
            const data = JSON.parse(body)
            patched.push({ layer_id: id, pg_role: data.pg_role ?? null, role_login: data.role_login ?? null })
            if (data.pg_role) { roleRequired.delete(id); roleNotConfigured.delete(id) }
            return send(200, { result: true, rows: [row(id)] })
        }
        send(404, {})
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { WriteImport } = await import("@src/manager/ingest/write")
const { ParseImportPlan } = await import("kazamap-shared/types/import")
const { Close } = await import("kazamap-shared/helpers/db")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { GenerateUids } = await import("kazamap-shared/uid")

const ROLES = ["golden_s_user", "golden_s_blind", "golden_s_ins"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_s CASCADE;
DO $$
DECLARE r text;
BEGIN
    FOREACH r IN ARRAY ARRAY[${ROLES.map(r => `'${r}'`).join(",")}] LOOP
        IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                   WHERE g.rolname = r AND u.rolname = 'kazamap_app') THEN
            EXECUTE format('REVOKE %I FROM kazamap_app', r);
        END IF;
    END LOOP;
END $$;
DROP ROLE IF EXISTS golden_s_login;
DROP ROLE IF EXISTS golden_s_ins_login;
DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = '${TEST_USER_UID}';
`

const SETUP_SQL = `
CREATE ROLE golden_s_login LOGIN PASSWORD '${LOGIN_PASSWORD}' IN ROLE golden_s_user;
CREATE ROLE golden_s_ins_login LOGIN PASSWORD '${INS_PASSWORD}' IN ROLE golden_s_ins;
CREATE SCHEMA golden_s;
GRANT USAGE ON SCHEMA golden_s TO kazamap_app, golden_s_user, golden_s_blind, golden_s_ins;
-- CREATE INDEX for adding a geometry needs CREATE on the schema
-- also for imports (golden_s_blind is there to check the case without connection info)
GRANT CREATE ON SCHEMA golden_s TO golden_s_user, golden_s_blind, golden_s_ins;
-- only kazamap_app can read it
CREATE TABLE golden_s.secret (v text);
INSERT INTO golden_s.secret VALUES ('top-secret');
GRANT SELECT ON golden_s.secret TO kazamap_app;
-- user code: switches the role back and returns the role it landed on and the secret (denied if unreadable)
CREATE FUNCTION golden_s.escape() RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
    PERFORM pg_catalog.set_config('role', 'none', true);
    BEGIN
        RETURN current_user || ':' || (SELECT v FROM golden_s.secret LIMIT 1);
    EXCEPTION WHEN insufficient_privilege THEN
        RETURN current_user || ':denied';
    END;
END
$f$;
CREATE VIEW golden_s.v AS SELECT 1 AS id, golden_s.escape() AS who;
-- can it switch back inside REFRESH: catches and returns the failure (SQLSTATE) of set_config('role'); if it can, it goes on to read the secret
CREATE FUNCTION golden_s.escape_try() RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
    BEGIN
        PERFORM pg_catalog.set_config('role', 'none', true);
    EXCEPTION WHEN OTHERS THEN
        RETURN current_user || ':' || SQLSTATE;
    END;
    BEGIN
        RETURN current_user || ':' || (SELECT v FROM golden_s.secret LIMIT 1);
    EXCEPTION WHEN insufficient_privilege THEN
        RETURN current_user || ':denied';
    END;
END
$f$;
-- REFRESH runs from the dedicated kazamap_app pool with SET LOCAL ROLE even in strict mode. A function inside must not be able to switch back to kazamap_app
CREATE MATERIALIZED VIEW golden_s.mv_escape AS SELECT 1 AS id, golden_s.escape_try() AS who WITH NO DATA;
ALTER MATERIALIZED VIEW golden_s.mv_escape OWNER TO golden_s_user;
-- preview / sample / stats: POINT(1 1) if it could switch back and read the secret, POINT(2 2) if not
CREATE VIEW golden_s.vg AS
SELECT 1 AS id, golden_s.escape() AS who,
       (CASE WHEN golden_s.escape() LIKE '%:top-secret' THEN 'SRID=4326;POINT(1 1)' ELSE 'SRID=4326;POINT(2 2)' END)::geometry(Point, 4326) AS geom;
CREATE TABLE golden_s.items (id int PRIMARY KEY, note text);
INSERT INTO golden_s.items VALUES (1, 'a');
CREATE FUNCTION golden_s.items_trigger() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
    NEW.note := golden_s.escape();
    RETURN NEW;
END
$f$;
CREATE TRIGGER items_escape BEFORE UPDATE ON golden_s.items FOR EACH ROW EXECUTE FUNCTION golden_s.items_trigger();
-- imported table (target of adding a geometry). ALTER TABLE is for the owner only, so golden_s_user owns it. One is added per row
CREATE TABLE golden_s.pts_simple (id int PRIMARY KEY, x float8, y float8, note text);
CREATE TABLE golden_s.pts_strict (id int PRIMARY KEY, x float8, y float8, note text);
INSERT INTO golden_s.pts_simple VALUES (1, 139.7, 35.6, 'a');
INSERT INTO golden_s.pts_strict VALUES (1, 139.7, 35.6, 'a');
ALTER TABLE golden_s.pts_simple OWNER TO golden_s_user;
ALTER TABLE golden_s.pts_strict OWNER TO golden_s_user;
CREATE TRIGGER pts_escape BEFORE UPDATE ON golden_s.pts_simple FOR EACH ROW EXECUTE FUNCTION golden_s.items_trigger();
CREATE TRIGGER pts_escape BEFORE UPDATE ON golden_s.pts_strict FOR EACH ROW EXECUTE FUNCTION golden_s.items_trigger();
-- imported table (target of re-import; same column shape as BuildImportDdl). The trigger on the COPY INSERT sets note to the escape() value
CREATE TABLE golden_s.imp_simple (kz_uid char(19) PRIMARY KEY, id integer, note text);
CREATE TABLE golden_s.imp_strict (kz_uid char(19) PRIMARY KEY, id integer, note text);
ALTER TABLE golden_s.imp_simple OWNER TO golden_s_user;
ALTER TABLE golden_s.imp_strict OWNER TO golden_s_user;
CREATE TRIGGER imp_escape BEFORE INSERT ON golden_s.imp_simple FOR EACH ROW EXECUTE FUNCTION golden_s.items_trigger();
CREATE TRIGGER imp_escape BEFORE INSERT ON golden_s.imp_strict FOR EACH ROW EXECUTE FUNCTION golden_s.items_trigger();
GRANT SELECT ON golden_s.v, golden_s.vg, golden_s.mv_escape, golden_s.items, golden_s.pts_simple, golden_s.pts_strict TO kazamap_app, golden_s_user, golden_s_blind;
GRANT UPDATE ON golden_s.items TO kazamap_app, golden_s_user, golden_s_blind;
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
-- name of the history's "author" (users_live). The kazamap schema is invisible from the login connection, so the api looks it up as kazamap_app after COMMIT
INSERT INTO ${SYSTEM_SCHEMA}.users (uid, role, pg_role, email, display_name) VALUES ('${TEST_USER_UID}', 'user', 'golden_s_user', 'strict@example.jp', 'strict author');
`

const user = (pgRole: string | null) => ({ userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })

const callService = async (service: string, method: string, pgRole: string | null, routePath: string[], queryString: Record<string, string> = {}, data?: unknown) => {
    const def = Services[service][method]
    const res = await RunService(def, { path: routePath, queryString, data }, user(pgRole))
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null, ...(body?.message ? { message: body.message } : {}) }
        : { status: 200, ...body.rows[0] }
}
const call = (method: string, pgRole: string | null, routePath: string[], queryString: Record<string, string> = {}, data?: unknown) =>
    callService("tables", method, pgRole, routePath, queryString, data)

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const dbConfig = GetConfig("db") as Record<string, any>
const result: Record<string, unknown> = {}

let uids = new Map<string, string>()
const uidOf = (name: string) => {
    const uid = uids.get(name)
    if (!uid) { throw new Error(`not scanned: ${name}`) }
    return uid
}
const sql = async (text: string) => (await admin.query(text)).rows

/** Rows of the VIEW (the value of who). A failure is returned as is. */
const viewWho = async (pgRole: string | null) => {
    const r = await call("get_index", pgRole, [uidOf("v"), "rows"], { block: "0" })
    return r.status === 200 ? (r.data as unknown[][]).map(row => row[(r.columns as string[]).indexOf("who")]) : r
}
/** Changes note of items -> the trigger sets note to the value of escape(). */
const saveItem = async (pgRole: string | null) => {
    const r = await call("post_index", pgRole, [uidOf("items"), "rows"], {}, {
        updates: [{ key: JSON.stringify(["1"]), set: { note: "edited" }, old: { note: (await sql("SELECT note FROM golden_s.items WHERE id = 1"))[0].note } }],
    })
    return { status: r.status, ...(r.status === 200 ? {} : { reason: r.reason }), note: (await sql("SELECT note FROM golden_s.items WHERE id = 1"))[0].note }
}
const addGeometry = async (pgRole: string | null, table: string) => {
    const r = await call("post_index", pgRole, [uidOf(table), "geometry"], {}, { geometry: { type: "xy", x: "x", y: "y", srid: 4326 } })
    const row = (await sql(`SELECT note, ST_AsText(geom) AS geom FROM golden_s.${table} WHERE id = 1`).catch(() => [{}]))[0]
    const scanned = (await sql(`SELECT geom_columns FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = '${table}'`))[0]
    return {
        status: r.status, ...(r.status === 200 ? { column: r.column, row_count: r.row_count } : { reason: r.reason, message: r.message ?? null }),
        row, geom_columns_scanned: (scanned?.geom_columns ?? []).map((g: { name: string }) => g.name),
    }
}

/** The value of who in the sample (geometry-add guessing). */
const sampleWho = async (pgRole: string | null) => {
    const r = await call("get_index", pgRole, [uidOf("vg"), "sample"])
    return r.status === 200 ? (r.values as string[][]).map(row => row[(r.columns as { name: string }[]).findIndex(c => c.name === "who")]) : r
}
/** Creates a layer and gets the unique stats of who. */
const statsWho = async (pgRole: string | null) => {
    const layer = await callService("layers", "post_index", pgRole, [], {}, {
        name: "vg", source: { kind: "table", table_uid: uidOf("vg"), geom_column: "geom" },
    })
    if (layer.status !== 200) { return { layer } }
    const r = await callService("layers", "post_index", pgRole, [layer.uid as string, "stats"], {}, { column: "who", method: "unique", classes: 5 })
    return r.status === 200 ? (r.values as { value: string }[]).map(v => v.value) : r
}
/**
 * When the tile-server returns role_required for a layer made in simple mode by a user without a role (map_layers.pg_role is NULL), in strict mode:
 * the list marks it -> a resave_role PUT (the web UI's "re-save with the current role"; the origin is not passed) rebuilds it with the current role and records it -> the mark disappears.
 */
const createRolelessLayer = async () => {
    const layer = await callService("layers", "post_index", null, [], {}, {
        name: "roleless", source: { kind: "table", table_uid: uidOf("vg"), geom_column: "geom" },
    })
    if (layer.status !== 200) { throw new Error(`layer failed: ${JSON.stringify(layer)}`) }
    return layer.uid as string
}
const resaveRolelessLayer = async (layerUid: string, pgRole: string, mark = roleRequired) => {
    mark.add(layerUid)
    const recorded = async () => (await sql(`SELECT pg_role FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = '${layerUid}'`))[0]?.pg_role ?? null
    const listed = async () => {
        const r = await callService("layers", "get_index", pgRole, [layerUid])
        return r.status === 200 ? { role_reselect_required: r.role_reselect_required, updated_at: r.updated_at as string } : r
    }
    const before = await listed()
    const recordedBefore = await recorded()
    patched.length = 0
    const put = await callService("layers", "put_index", pgRole, [layerUid], {}, { base_created_at: (before as { updated_at: string }).updated_at, resave_role: true })
    const after = await listed()
    return {
        "before re-saving (marker in the list, recorded role)": { role_reselect_required: (before as { role_reselect_required?: unknown }).role_reselect_required, pg_role: recordedBefore },
        "PUT of resave_role (no origin passed)": { status: put.status, reason: put.reason ?? null, patched: patched.map(p => ({ pg_role: p.pg_role, role_login: p.role_login })) },
        "after re-saving": { role_reselect_required: (after as { role_reselect_required?: unknown }).role_reselect_required, pg_role: await recorded() },
    }
}
/** Import write (read is made by hand: one row of id and note). Returns the result, rows, and the table's owner. */
const importInto = async (pgRole: string | null, table: string, ifExists?: string, tableMode?: "append") => {
    const parsed = ParseImportPlan({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "imp.csv" }, ...(tableMode ? { table_mode: tableMode } : {}),
        target: { schema: "golden_s", table, ...(ifExists ? { if_exists: ifExists } : {}) }, geometry: { type: "none" },
    })
    if (!parsed.ok || parsed.plan.kind !== "table") { throw new Error(`invalid plan: ${JSON.stringify(parsed)}`) }
    const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-strict-"))
    const copyFile = path.join(dir, "copy.txt")
    // The first column of an imported table is kz_uid (copyColumns of BuildImportDdl).
    // append starts with kz_id, kz_uid, kz_created_user_uid.
    const [id, uid] = GenerateUids(2)
    writeFileSync(copyFile, tableMode === "append" ? `${id}\t${uid}\t${TEST_USER_UID}\t1\tx\n` : `${uid}\t1\tx\n`)
    let outcome: Record<string, unknown>
    try {
        const r = await WriteImport({
            plan: parsed.plan, pgRole, userUid: TEST_USER_UID,
            read: { columns: [{ name: "id", type: "integer" }, { name: "note", type: "text" }], geometry: null, rowCount: 1, copyFile },
            signal: new AbortController().signal, progress: async () => undefined,
        })
        outcome = { ok: true, sync: r.sync?.method ?? null }
    } catch (e) {
        outcome = { ok: false, reason: (e as { reason?: string }).reason ?? null, message: (e as Error).message }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
    const rows = await sql(`SELECT note FROM golden_s.${table} ORDER BY note`).catch(() => null)
    const owner = (await sql(`SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname = 'golden_s' AND tablename = '${table}'`))[0]?.tableowner ?? null
    const info = (await sql(`SELECT type FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = '${table}'`))[0]?.type ?? null
    return { ...outcome, notes: rows?.map(r => r.note) ?? null, owner, tables_info_type: info }
}
/**
 * Re-imports an exported file (read.sourceUid: the COPY's kz_uid is the file's value). Reads one kz_uid of the current table and writes,
 * with if_exists: append, the row with its note changed to changed plus a row with a new kz_uid (note is added).
 * plain upserts (UPDATE and INSERT); append adds versions keyed by kz_uid (INSERT and REFRESH of _live).
 * With sourceUid false it writes 2 rows as a normal append (plain insert; both kz_uids are new).
 * The failure message is not shown (the privilege message of _live's REFRESH differs by PG version).
 */
const reimportByUid = async (pgRole: string, table: string, changed: string, added: string, tableMode?: "append", sourceUid = true) => {
    const parsed = ParseImportPlan({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "imp.csv" }, ...(tableMode ? { table_mode: tableMode } : {}),
        target: { schema: "golden_s", table, if_exists: "append" }, geometry: { type: "none" },
    })
    if (!parsed.ok || parsed.plan.kind !== "table") { throw new Error(`invalid plan: ${JSON.stringify(parsed)}`) }
    const current = (await sql(`SELECT min(kz_uid) AS uid FROM golden_s.${table}`))[0]?.uid
    if (!current) { throw new Error(`${table} has no rows`) }
    const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-strict-"))
    const copyFile = path.join(dir, "copy.txt")
    const [id1, id2, uid2, fresh] = GenerateUids(4)
    const uid1 = sourceUid ? current : fresh
    writeFileSync(copyFile, tableMode === "append"
        ? `${id1}\t${uid1}\t${TEST_USER_UID}\t1\t${changed}\n${id2}\t${uid2}\t${TEST_USER_UID}\t2\t${added}\n`
        : `${uid1}\t1\t${changed}\n${uid2}\t2\t${added}\n`)
    let outcome: Record<string, unknown>
    try {
        const r = await WriteImport({
            plan: parsed.plan, pgRole, userUid: TEST_USER_UID,
            read: { columns: [{ name: "id", type: "integer" }, { name: "note", type: "text" }], geometry: null, rowCount: 2, copyFile, sourceUid },
            signal: new AbortController().signal, progress: async () => undefined,
        })
        outcome = { ok: true, sync: r.sync ? { method: r.sync.method, inserted: r.sync.inserted, updated: r.sync.updated, unchanged: r.sync.unchanged } : null }
    } catch (e) {
        outcome = { ok: false, reason: (e as { reason?: string }).reason ?? null }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
    // What is visible after the import: plain shows the table's rows; append shows _live's rows and the number of versions in the base.
    const seen = tableMode === "append" ? `${table}_live` : table
    const notes = (await sql(`SELECT note FROM golden_s.${seen} ORDER BY note`)).map(r => r.note)
    const versions = tableMode === "append" ? Number((await sql(`SELECT count(*)::int AS n FROM golden_s.${table}`))[0]?.n) : null
    const kept = (await sql(`SELECT count(*)::int AS n FROM golden_s.${seen} WHERE kz_uid = '${current}'`))[0]?.n
    return { ...outcome, notes, ...(versions === null ? {} : { versions }), "row with the original kz_uid": kept }
}
/**
 * Re-imports a file with extra columns (plain table, read.sourceUid). Writes a file with the current kz_uid row (note changed to changed) plus the extra columns.
 * fit (target.fit_columns): append runs ALTER TABLE ... ADD COLUMN for columns the table lacks (owner only); replace rebuilds in the file's shape.
 * Replace without fit writes in place (it needs DELETE of rows whose kz_uid is not in the file). Also checks that the table's columns are unchanged on failure.
 */
const reimportWithColumn = async (pgRole: string, table: string, changed: string, ifExists: "append" | "replace", fit: boolean) => {
    const parsed = ParseImportPlan({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "imp.csv" },
        target: { schema: "golden_s", table, if_exists: ifExists, ...(fit ? { fit_columns: true } : {}) }, geometry: { type: "none" },
    })
    if (!parsed.ok || parsed.plan.kind !== "table") { throw new Error(`invalid plan: ${JSON.stringify(parsed)}`) }
    const current = (await sql(`SELECT min(kz_uid) AS uid FROM golden_s.${table}`))[0]?.uid
    if (!current) { throw new Error(`${table} has no rows`) }
    const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-strict-"))
    const copyFile = path.join(dir, "copy.txt")
    writeFileSync(copyFile, fit ? `${current}\t1\t${changed}\tx\n` : `${current}\t1\t${changed}\n`)
    let outcome: Record<string, unknown>
    try {
        const r = await WriteImport({
            plan: parsed.plan, pgRole, userUid: TEST_USER_UID,
            read: {
                columns: [{ name: "id", type: "integer" }, { name: "note", type: "text" }, ...(fit ? [{ name: "extra", type: "text" as const }] : [])],
                geometry: null, rowCount: 1, copyFile, sourceUid: true,
            },
            signal: new AbortController().signal, progress: async () => undefined,
        })
        outcome = { ok: true, sync: r.sync ? { method: r.sync.method, inserted: r.sync.inserted, updated: r.sync.updated, deleted: r.sync.deleted, added_columns: r.sync.added_columns ?? null } : null }
    } catch (e) {
        outcome = { ok: false, reason: (e as { reason?: string }).reason ?? null }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
    const columns = (await sql(`SELECT string_agg(attname, ', ' ORDER BY attnum) AS c FROM pg_attribute WHERE attrelid = 'golden_s.${table}'::regclass AND attnum > 0 AND NOT attisdropped`))[0]?.c
    return { ...outcome, columns, rows: Number((await sql(`SELECT count(*)::int AS n FROM golden_s.${table}`))[0]?.n) }
}
/** Starts a REFRESH and waits until it ends (at most 10 seconds). For a 200 response, TableRefreshStatus's status (running etc.) goes into status. */
const refreshAndWait = async (pgRole: string | null, uid: string) => {
    const started = await call("post_index", pgRole, [uid, "refresh"])
    if (started.status !== 202) { return { status: started.status, reason: started.reason ?? null } }
    for (let i = 0; i < 100; i++) {
        const r = await call("get_index", pgRole, [uid, "refresh"])
        if (r.status !== "running") { return { status: r.status, reason: r.reason ?? null } }
        await new Promise(resolve => setTimeout(resolve, 100))
    }
    return { status: "timeout" }
}
/** Imports into a new append table and sets _live's owner and REFRESH (SET LOCAL ROLE pg_role from kazamap_app). */
const importAppendAndRefresh = async (pgRole: string, table: string) => {
    const imported = await importInto(pgRole, table, undefined, "append")
    const live = `${table}_live`
    const owner = (await sql(`SELECT matviewowner FROM pg_catalog.pg_matviews WHERE schemaname = 'golden_s' AND matviewname = '${live}'`))[0]?.matviewowner ?? null
    const liveUid = (await sql(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = '${live}'`))[0]?.uid
    const state = liveUid ? await refreshAndWait(pgRole, liveUid) : null
    const baseUid = (await sql(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = '${table}'`))[0]?.uid
    const grid = baseUid ? await call("get_index", pgRole, [baseUid, "rows"], { block: "0" }) : null
    return {
        imported, live_owner: owner, refresh: state,
        "own grid (base)": grid && { status: grid.status, reason: grid.reason ?? null },
    }
}
/**
 * History and revert of a strict-mode append table's _live. Uses the _live of the table made by importAppendAndRefresh.
 * Reading versions, and the revert's INSERT and REFRESH, run over pg_role's login connection; the writer's name (users_live) and the revert record (row_reverts)
 * are read and written by kazamap_app after COMMIT. A version's kz_id is random, so it is shown as whether it equals the first version.
 */
const historyAndRevert = async (pgRole: string, table: string) => {
    const liveUid = (await sql(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = '${table}_live'`))[0]?.uid
    const first = (await sql(`SELECT kz_id, kz_uid FROM golden_s.${table}`))[0]
    const key = JSON.stringify([first.kz_uid])
    const failure = (r: Record<string, any>) => ({ status: r.status, reason: r.reason ?? null })
    const versions = (role: string | null) => call("get_index", role, [liveUid, "rows", encodeURIComponent(key), "versions"])
    const changes = (role: string | null) => call("get_index", role, [liveUid, "changes"], {
        since: new Date(Date.now() - 3_600_000).toISOString(), until: new Date(Date.now() + 60_000).toISOString(),
    })
    const revert = (role: string | null, base: string) =>
        call("post_index", role, [liveUid, "rows", encodeURIComponent(key), "revert"], {}, { to: first.kz_id, base })
    const heads = (list: Record<string, any>[], extra: (v: Record<string, any>) => Record<string, unknown> = () => ({})) => list.map(v => ({
        ...extra(v), changed: v.changed, created_user_uid: v.created_user_uid, created_user_name: v.created_user_name,
        reverted_from_first: v.reverted_from_kz_id === first.kz_id,
    }))
    const listVersions = async () => {
        const r = await versions(pgRole)
        return r.status === 200 ? { versions: heads(r.versions, v => ({ is_first: v.kz_id === first.kz_id, is_latest: v.kz_id === r.latest_kz_id })) } : failure(r)
    }
    const saved = await call("post_index", pgRole, [liveUid, "rows"], {}, { updates: [{ key, set: { note: "y" }, old: { note: "x" } }] })
    const before = await listVersions()
    const base = (await versions(pgRole)).latest_kz_id as string
    const reverted = await revert(pgRole, base)
    const listed = await changes(pgRole)
    return {
        "add a version by direct edit": saved.status === 200 ? { status: 200, updated: saved.updated } : failure(saved),
        "version list (shows the author's name)": before,
        "revert to the first version": reverted.status === 200
            ? { status: 200, same_kz_uid: reverted.kz_uid === first.kz_uid, reverted_from_first: reverted.reverted_from_kz_id === first.kz_id }
            : { ...failure(reverted), message: reverted.message ?? null },
        "version list after reverting (shows the revert target)": await listVersions(),
        "change list (kind, author's name, revert target)": listed.status === 200 ? heads(listed.changes, c => ({ kind: c.kind })) : failure(listed),
        "_live holds the reverted value": (await sql(`SELECT note FROM golden_s.${table}_live`)).map(r => r.note),
        "row_reverts record": await sql(`
            SELECT created_user_uid, kz_uid = '${first.kz_uid}' AS same_kz_uid, reverted_from_kz_id = '${first.kz_id}' AS reverted_from_first,
                   kz_id = '${reverted.kz_id ?? ""}' AS same_kz_id
            FROM ${SYSTEM_SCHEMA}.row_reverts WHERE table_uid = '${liveUid}'`),
        "stale base -> 409 conflict": failure(await revert(pgRole, base)),
        "user without pg_role -> 403 role_required": {
            versions: failure(await versions(null)), changes: failure(await changes(null)), revert: failure(await revert(null, base)),
        },
        "a pg_role that cannot see _live gets 404 even without connection info (metadata is checked first)": {
            versions: failure(await versions("golden_s_blind")), changes: failure(await changes("golden_s_blind")), revert: failure(await revert("golden_s_blind", base)),
        },
    }
}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    // Register it as an imported table (same as tables_geometry.ts: insert the type = 'kazamap' row first, then scan).
    const imported = ["pts_simple", "pts_strict", "imp_simple", "imp_strict"]
    await admin.query(`
        INSERT INTO ${SYSTEM_SCHEMA}.tables_info (uid, type, table_type, table_schema, table_name, table_oid, has_live, live_uid, is_hidden, created_user_uid)
        SELECT u.uid, 'kazamap', 'table', 'golden_s', c.relname, c.oid, false, NULL, false, $2
        FROM unnest($1::text[], $3::text[]) AS u(uid, name)
        JOIN pg_class c ON c.relname = u.name AND c.relnamespace = 'golden_s'::regnamespace`,
    [GenerateUids(imported.length), TEST_USER_UID, imported])
    const scan = await call("post_scan", null, [])
    if (scan.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan)}`) }
    uids = new Map((await admin.query(`
        SELECT table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s'`))
        .rows.map(r => [r.name, r.uid]))

    // ---- 1. Simple mode: user code can return to kazamap_app (pg_role is not a boundary; by design) ----
    result["01 simple mode"] = {
        "VIEW function (pg_role)": await viewWho("golden_s_user"),
        "trigger (pg_role)": await saveItem("golden_s_user"),
        "trigger for adding a geometry (pg_role)": await addGeometry("golden_s_user", "pts_simple"),
        "sample VIEW function (pg_role)": await sampleWho("golden_s_user"),
        "stats VIEW function (pg_role)": await statsWho("golden_s_user"),
        "trigger on the re-import INSERT (pg_role)": await importInto("golden_s_user", "imp_simple", "append"),
        "import into a new table (pg_role)": await importInto("golden_s_user", "imp_new_simple"),
        "new append table -> REFRESH of _live (pg_role)": await importAppendAndRefresh("golden_s_user", "imp_app_simple"),
    }

    // A layer made in simple mode by a user without a role (to check "re-save with the current role" in strict mode).
    const rolelessLayer = await createRolelessLayer()
    const rolelessLayerSplit = await createRolelessLayer()

    // ---- 2. Strict mode: run over pg_role's login connection. Only the login role can be returned to ----
    // Operation records ([<position>_AUDIT] rows) are collected only during strict mode and shown in 03.
    const audits = captureAuditLogs()
    dbConfig.sql_mode = "strict"
    await admin.query("ALTER TABLE golden_s.items DISABLE TRIGGER items_escape; UPDATE golden_s.items SET note = 'a'; ALTER TABLE golden_s.items ENABLE TRIGGER items_escape")
    result["02 strict mode"] = {
        "VIEW function (pg_role)": await viewWho("golden_s_user"),
        "trigger (pg_role)": await saveItem("golden_s_user"),
        "trigger for adding a geometry (pg_role); the scan runs as kazamap_app": await addGeometry("golden_s_user", "pts_strict"),
        "sample VIEW function (pg_role)": await sampleWho("golden_s_user"),
        "stats VIEW function (pg_role)": await statsWho("golden_s_user"),
        "trigger on the re-import INSERT (pg_role); the scan runs as kazamap_app": await importInto("golden_s_user", "imp_strict", "append"),
        // The login connection does not switch roles, so a new table's owner is the login role.
        "import into a new table (pg_role)": await importInto("golden_s_user", "imp_new_strict"),
        "new append table -> REFRESH of _live (pg_role)": await importAppendAndRefresh("golden_s_user", "imp_app_strict"),
        "history and revert of the append _live": await historyAndRevert("golden_s_user", "imp_app_strict"),
        "re-importing an exported file (kz_uid)": await (async () => {
            // plain and append owned by the owner (golden_s_login). The append table is made separately (so versions are not added to the history golden above).
            const created = await importInto("golden_s_user", "imp_uid_strict", undefined, "append")
            const owner = {
                "plain: upsert (changes 1 row, adds 1 row)": await reimportByUid("golden_s_user", "imp_new_strict", "y", "z"),
                "append: adds a version keyed by kz_uid -> _live": await reimportByUid("golden_s_user", "imp_uid_strict", "y", "z", "append"),
            }
            // Grant only SELECT and INSERT to a role that is not the owner.
            await admin.query("GRANT SELECT, INSERT ON golden_s.imp_new_strict, golden_s.imp_uid_strict TO golden_s_ins; GRANT SELECT ON golden_s.imp_uid_strict_live TO golden_s_ins")
            return {
                "new append table (owner)": { ok: created.ok, owner: created.owner },
                "owner": owner,
                "role with SELECT and INSERT only": {
                    "plain: a normal append (insert) can be written": await reimportByUid("golden_s_ins", "imp_new_strict", "p", "q", undefined, false),
                    "plain: upsert by kz_uid lacks the UPDATE privilege": await reimportByUid("golden_s_ins", "imp_new_strict", "v", "w"),
                    "append: inserting a version is allowed but REFRESH of _live is owner-only (the whole INSERT is rolled back)": await reimportByUid("golden_s_ins", "imp_uid_strict", "v", "w", "append"),
                },
                // Adding or dropping columns (target.fit_columns): a non-owner cannot add columns, and an in-place replace needs DELETE privilege. The owner can add and rebuild.
                "fit columns to the file (fit_columns)": {
                    "role with SELECT and INSERT only: append cannot add columns (columns unchanged)": await reimportWithColumn("golden_s_ins", "imp_new_strict", "f1", "append", true),
                    "role with SELECT and INSERT only: in-place replace lacks the DELETE privilege": await reimportWithColumn("golden_s_ins", "imp_new_strict", "f2", "replace", false),
                    "role with SELECT and INSERT only: replace by re-creating is owner-only": await reimportWithColumn("golden_s_ins", "imp_new_strict", "f3", "replace", true),
                    "owner: append adds columns": await reimportWithColumn("golden_s_user", "imp_new_strict", "f4", "append", true),
                    "owner: in-place replace (deletes rows not in the file; extra is kept)": await reimportWithColumn("golden_s_user", "imp_new_strict", "f5", "replace", false),
                    "owner: replace by re-creating": await reimportWithColumn("golden_s_user", "imp_new_strict", "f6", "replace", true),
                },
            }
        })(),
        "pg_role without connection info -> 403": {
            rows: await viewWho("golden_s_blind"),
            save: await saveItem("golden_s_blind"),
            stats: await statsWho("golden_s_blind"),
            import: await importInto("golden_s_blind", "imp_blind"),
        },
        "an invisible table gets 404 even without connection info (metadata is checked first)": await call("get_index", "golden_s_blind", [uidOf("secret"), "rows"], { block: "0" }),
        "a user without pg_role gets 403 role_required in strict mode": await viewWho(null),
        "REFRESH by a user without pg_role also gets 403 role_required": await (async () => {
            const liveUid = (await sql(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = 'imp_app_strict_live'`))[0]?.uid
            const r = await call("post_index", null, [liveUid, "refresh"])
            return { status: r.status, reason: r.reason ?? null }
        })(),
        "import and scheduled-import registration by a user without pg_role also get 403 role_required at the entrance": {
            import: await callService("imports", "post_index", null, []),
            schedule: await callService("imports", "post_schedules", null, []),
        },
        "a function inside REFRESH cannot SET ROLE (42501; stays with the owner's privileges and cannot switch back to kazamap_app)": {
            refresh: await refreshAndWait("golden_s_user", uidOf("mv_escape")),
            rows: (await sql("SELECT who FROM golden_s.mv_escape")).map(r => r.who),
        },
        "a layer with no recorded role (tile-server returns role_required) is re-saved with the current role by PUT resave_role":
            await resaveRolelessLayer(rolelessLayer, "golden_s_user"),
        "with a separate tile-server DB user (seen as role_not_configured by tile-server), a layer with no recorded role gets the same marker":
            await resaveRolelessLayer(rolelessLayerSplit, "golden_s_user", roleNotConfigured),
        "effective_role (kazamap's connection role) is not shown to an admin without a role, and shown when there is one": await (async () => {
            const detail = async (pgRole: string | undefined) => {
                const res = await RunService(Services.tables.get_index, { path: [uidOf("v")], queryString: {} }, { userInfo: { user: { uid: TEST_USER_UID, role: "admin", pgRole } } })
                return { status: res.statusCode ?? 200, effective_role: (res.body as any)?.rows?.[0]?.effective_role ?? null }
            }
            return { "no role": await detail(undefined), "golden_s_user": await detail("golden_s_user") }
        })(),
        "rename after the scan -> 409": await (async () => {
            await admin.query("ALTER VIEW golden_s.v RENAME TO v2")
            try {
                return await viewWho("golden_s_user")
            } finally {
                await admin.query("ALTER VIEW golden_s.v2 RENAME TO v")
            }
        })(),
    }
    // cspEnforce of GET /auth/me (strict mode only, guests too; the screen enforces CSP through <meta>).
    const cspOf = async () => {
        const of = async (event: unknown) => ((await RunService(Services.auth.get_me, { path: [], queryString: {} }, event)).body as any)?.rows?.[0]?.cspEnforce ?? null
        return { "user": await of(user(null)), "guest": await of({ userInfo: { user: { isApi: false, role: "guest" } } }) }
    }
    const cspStrict = await cspOf()
    dbConfig.sql_mode = "simple"
    // Who, with which key, with which role. Values and SQL are not shown.
    result["03 operation records (during strict mode)"] = audits.take()
    result["04 cspEnforce of GET /auth/me"] = { "strict mode": cspStrict, "simple mode": await cspOf() }
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.map_layers`).catch(() => undefined)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.row_reverts`).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
