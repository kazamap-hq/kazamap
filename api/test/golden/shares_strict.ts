// Golden test for deciding whether a shared layer may be handed over with the other party's current role (strict mode only; manager/share_check.ts).
//   READ ONLY EXPLAIN on the other party's login connection: table privileges, per-column GRANT, schema USAGE, privileges through a VIEW
//   Tables with RLS (through a VIEW, partitioned parents) are not handed over
//   Failures fall to "cannot see" (syntax error, missing table, a statement that is not SELECT); role_required when there is no role
//   A layer that is not handed over: in the map response layer_uid is hidden and replaced by a ~position marker (only the reason and name); removed from lists; GET /layers/:uid and PUT are 403 blocked_for_role
//   An editor's PUT keeps the row if the marker is returned as is; adding a layer that cannot be handed over is 400; duplicating does not copy what cannot be handed over
//   No decision for the owner and admin, or in simple mode; changing the role changes the result
//
// pg_roles for verification: golden_sh_own (owner), golden_sh_full (can read everything), golden_sh_part (partial column GRANT), golden_sh_none (no schema USAGE either).
// Each login connection is <name>_login (roles in db.yaml). The result is compared with shares_strict.golden.json.
//
//   cd api && npx tsx test/golden/shares_strict.ts

import "ansuko/plugins/prototype"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "shares_strict.golden.json")
const PASSWORD = "golden_sh_login_pw"
const VIEWER_UID = "GOLD-SH-VIEWER-0001"
const EDITOR_UID = "GOLD-SH-EDITOR-0001"
const ADMIN_UID = "GOLD-SH-ADMIN-00001"
const NOROLE_UID = "GOLD-SH-NOROLE-0001"

const ROLES = ["golden_sh_own", "golden_sh_full", "golden_sh_part", "golden_sh_none"]

setupConfig({ tile_server_endpoint: "/tiles", role_check_cache_sec: 0 }, {
    roles: Object.fromEntries(ROLES.map(r => [r, { user: `${r}_login`, password: PASSWORD }])),
})

// The tile-server is a stub that returns empty (layers are not created; rows are inserted directly)
const stub = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ result: true, rows: [] }))
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { ClearShareCheckCache } = await import("@src/manager/share_check")

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_sh CASCADE;
DO $$
DECLARE r text;
BEGIN
    FOREACH r IN ARRAY ARRAY[${ROLES.map(r => `'${r}'`).join(",")}] LOOP
        IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                   WHERE g.rolname = r AND u.rolname = 'kazamap_app') THEN
            EXECUTE format('REVOKE %I FROM kazamap_app', r);
        END IF;
        EXECUTE format('DROP ROLE IF EXISTS %I', r || '_login');
    END LOOP;
END $$;
`

const SETUP_SQL = `
${ROLES.map(r => `CREATE ROLE ${r}_login LOGIN PASSWORD '${PASSWORD}' IN ROLE ${r};`).join("\n")}
CREATE SCHEMA golden_sh;
-- golden_sh_none does not get schema USAGE either
GRANT USAGE ON SCHEMA golden_sh TO kazamap_app, golden_sh_own, golden_sh_full, golden_sh_part;

CREATE TABLE golden_sh.open_t (id int, name text, geom geometry(Point, 4326));
CREATE TABLE golden_sh.col_t (id int, a text, secret text, geom geometry(Point, 4326));
CREATE TABLE golden_sh.closed_t (id int, geom geometry(Point, 4326));
-- RLS: the table itself, through a VIEW, and only a partitioned parent
CREATE TABLE golden_sh.rls_t (id int, geom geometry(Point, 4326));
ALTER TABLE golden_sh.rls_t ENABLE ROW LEVEL SECURITY;
CREATE POLICY all_rows ON golden_sh.rls_t USING (true);
CREATE VIEW golden_sh.rls_v AS SELECT id, geom FROM golden_sh.rls_t;
CREATE TABLE golden_sh.part_p (id int, geom geometry(Point, 4326)) PARTITION BY RANGE (id);
CREATE TABLE golden_sh.part_p1 PARTITION OF golden_sh.part_p FOR VALUES FROM (0) TO (100);
ALTER TABLE golden_sh.part_p ENABLE ROW LEVEL SECURITY;
CREATE POLICY all_rows ON golden_sh.part_p USING (true);
-- the VIEW is granted to full only (part can read the underlying table but not the VIEW)
CREATE VIEW golden_sh.open_v AS SELECT id, geom FROM golden_sh.open_t;

GRANT SELECT ON golden_sh.open_t, golden_sh.col_t, golden_sh.closed_t, golden_sh.rls_t, golden_sh.rls_v, golden_sh.part_p, golden_sh.part_p1, golden_sh.open_v
    TO kazamap_app, golden_sh_own, golden_sh_full;
-- part: can read all of open_t and the RLS table; col_t except the secret column; cannot read closed_t or the VIEW
REVOKE ALL ON golden_sh.col_t FROM golden_sh_part;
GRANT SELECT ON golden_sh.open_t, golden_sh.rls_t TO golden_sh_part;
GRANT SELECT (id, a, geom) ON golden_sh.col_t TO golden_sh_part;
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
`

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const dbConfig = GetConfig("db") as Record<string, any>
const result: Record<string, unknown> = {}

type Who = { uid: string, role: string, pgRole: string | null }
const OWNER: Who = { uid: TEST_USER_UID, role: "user", pgRole: "golden_sh_own" }
const viewer = (pgRole: string | null): Who => ({ uid: VIEWER_UID, role: "user", pgRole })
const editor = (pgRole: string | null): Who => ({ uid: EDITOR_UID, role: "user", pgRole })
const ADMIN: Who = { uid: ADMIN_UID, role: "admin", pgRole: null }

const callAs = async (who: Who, service: string, method: string, routePath: string[], data?: Record<string, unknown>) => {
    const res = await RunService((Services as any)[service][method], { path: routePath, queryString: {}, data }, { userInfo: { user: { ...who } } })
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null, ...(body?.detail ? { detail: body.detail } : {}) }
        : { status: 200, ...(Array.isArray(body?.rows) ? (body.rows.length !== 1 ? { rows: body.rows } : body.rows[0]) : { value: body }) }
}
const listLayers = async (who: Who): Promise<any[]> =>
    ((await RunService((Services as any).layers.get_index, { path: [], queryString: {} }, { userInfo: { user: { ...who } } })).body as any)?.rows ?? []

// Layers: name -> (uid, origin). query is the saved SQL; table is the uid in tables_info (inserted after the scan)
const luid = (n: number) => `GSH-LAYER-${String(n).padStart(9, "0")}`
const QUERY_LAYERS: { name: string, sql: string, searchPath?: string[] }[] = [
    { name: "q_open", sql: "SELECT id, geom FROM golden_sh.open_t" },
    { name: "q_open_path", sql: "SELECT id, geom FROM open_t", searchPath: ["golden_sh"] },
    { name: "q_col_all", sql: "SELECT id, a, secret, geom FROM golden_sh.col_t" },
    { name: "q_col_ok", sql: "SELECT id, a, geom FROM golden_sh.col_t" },
    { name: "q_closed", sql: "SELECT id, geom FROM golden_sh.closed_t" },
    { name: "q_view", sql: "SELECT id, geom FROM golden_sh.open_v" },
    { name: "q_rls", sql: "SELECT id, geom FROM golden_sh.rls_t" },
    { name: "q_rls_view", sql: "SELECT id, geom FROM golden_sh.rls_v" },
    { name: "q_rls_part", sql: "SELECT id, geom FROM golden_sh.part_p" },
    { name: "q_join", sql: "SELECT o.id, o.geom FROM golden_sh.open_t o JOIN golden_sh.rls_t r ON r.id = o.id" },
    { name: "q_syntax_error", sql: "SELEC 1" },
    { name: "q_no_table", sql: "SELECT id, geom FROM golden_sh.no_such_table" },
    { name: "q_delete", sql: "DELETE FROM golden_sh.open_t" },
]
const TABLE_LAYERS = ["open_t", "col_t", "closed_t", "rls_t"]
const NAMES = [...QUERY_LAYERS.map(l => l.name), ...TABLE_LAYERS.map(t => `t_${t}`)]
const uidOfName = (name: string) => luid(NAMES.indexOf(name) + 1)
const nameOfUid = (uid: string) => NAMES[Number(uid.slice(-9)) - 1] ?? uid

/** Whether it appears in the list, whether it can be opened individually, and the reason (GET /layers/:uid). */
const openAs = async (who: Who, name: string) => {
    const r = await callAs(who, "layers", "get_index", [uidOfName(name)]) as any
    return r.status === 200 ? "ok" : `${r.status} ${r.reason ?? ""}${r.detail ? `:${r.detail}` : ""}`.trim()
}
const matrix = async (who: Who, names = NAMES) => {
    const out: Record<string, string> = {}
    for (const n of names) { out[n] = await openAs(who, n) }
    return out
}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares, ${SYSTEM_SCHEMA}.tables_info`)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [[TEST_USER_UID, VIEWER_UID, EDITOR_UID, ADMIN_UID, NOROLE_UID]])
    // Default roles (the notice when sharing = share/check decides with the other party's default role): Viewer sees only some columns, Editor reads everything, Admin has no role
    for (const [uid, name, role, pgRole] of [[TEST_USER_UID, "Owner", "user", null], [VIEWER_UID, "Viewer", "user", "golden_sh_part"], [EDITOR_UID, "Editor", "user", "golden_sh_full"], [ADMIN_UID, "Admin", "admin", null], [NOROLE_UID, "NoRole", "user", null]]) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role, pg_role, pg_roles) VALUES ($1, 'password', $2, $3, $4, $5, $6, $7)`,
            [uid, `${name}@example.com`, `${name}@example.com`, name, role, pgRole, pgRole ? [pgRole] : null])
    }

    // For table layers, scan and register tables (read_roles come from GRANT). Still in simple mode, with kazamap_app
    const scan = await callAs({ uid: TEST_USER_UID, role: "user", pgRole: null }, "tables", "post_scan", [])
    if (scan.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan)}`) }
    const tableUids = new Map((await admin.query(`SELECT table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_sh'`)).rows.map(r => [r.name, r.uid]))

    for (const l of QUERY_LAYERS) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, search_path, geom_column, pg_role)
            VALUES ($1, $2, $3, 'query', $4, $5, '{"geom_column":"geom"}', 'golden_sh_own')`, [uidOfName(l.name), TEST_USER_UID, l.name, l.sql, l.searchPath ?? null])
    }
    for (const t of TABLE_LAYERS) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, table_uid, geom_column, properties, pg_role)
            VALUES ($1, $2, $3, 'table', $4, '{"geom_column":"geom"}', $5, 'golden_sh_own')`,
        [uidOfName(`t_${t}`), TEST_USER_UID, `t_${t}`, tableUids.get(t), JSON.stringify({ table: { schema: "golden_sh", name: t } })])
    }
    // Share all layers with everyone for viewing (only the other party's role decision is examined)
    for (const n of NAMES) {
        const r = await callAs(OWNER, "layers", "put_index", [uidOfName(n), "share"], { all: "view" })
        if (r.status !== 200) { throw new Error(`share failed ${n}: ${JSON.stringify(r)}`) }
    }

    // ---- 1. simple mode: no decision ----
    dbConfig.sql_mode = "simple"
    ClearShareCheckCache()
    result["01 simple mode does not check"] = {
        "opens everything even for a party with no role or a role without privileges": [await matrix(viewer(null), ["q_closed", "q_rls", "q_syntax_error", "t_closed_t"]), await matrix(viewer("golden_sh_none"), ["q_closed", "t_closed_t"])],
    }

    dbConfig.sql_mode = "strict"
    ClearShareCheckCache()

    // ---- 2. a party who can read everything: only RLS is not handed over ----
    result["02 role that can read everything (golden_sh_full)"] = await matrix(viewer("golden_sh_full"))

    // ---- 3. a party with partial column GRANT ----
    result["03 role with partial column GRANT (golden_sh_part)"] = await matrix(viewer("golden_sh_part"))

    // ---- 4. a party without schema USAGE ----
    result["04 role that can read nothing (golden_sh_none)"] = await matrix(viewer("golden_sh_none"))

    // ---- 5. a party without a role ----
    result["05 party without a role (strict mode)"] = await matrix(viewer(null), ["q_open", "t_open_t"])

    // ---- 6. no decision for the owner and admin ----
    result["06 owner and admin"] = {
        "owner (opens even if the own role cannot read)": await matrix(OWNER, ["q_open", "q_rls", "q_syntax_error", "t_closed_t"]),
        "admin (no role)": await matrix(ADMIN, ["q_open", "q_rls", "q_syntax_error", "t_closed_t"]),
    }

    // ---- 7. changing the role changes it; GRANT changes take effect once the remembered result is dropped ----
    const before = await openAs(viewer("golden_sh_part"), "q_open")
    await admin.query("REVOKE SELECT ON golden_sh.open_t FROM golden_sh_part")
    ClearShareCheckCache()
    const revoked = await openAs(viewer("golden_sh_part"), "q_open")
    await admin.query("GRANT SELECT ON golden_sh.open_t TO golden_sh_part")
    ClearShareCheckCache()
    result["07 changing the role and privileges"] = {
        "the same person switches full -> part -> none": [await openAs(viewer("golden_sh_full"), "q_closed"), await openAs(viewer("golden_sh_part"), "q_closed"), await openAs(viewer("golden_sh_none"), "q_closed")],
        "before revoking SELECT from part": before,
        "after revoking": revoked,
        "after granting again": await openAs(viewer("golden_sh_part"), "q_open"),
    }

    // ---- 8. list: layers that cannot be handed over are not shown ----
    const names = async (who: Who) => (await listLayers(who)).map(l => l.name).sort()
    result["08 GET /layers list"] = {
        "full": await names(viewer("golden_sh_full")),
        "part": await names(viewer("golden_sh_part")),
        "none": await names(viewer("golden_sh_none")),
        "owner (all)": (await names(OWNER)).length,
    }

    // ---- 9. map ----
    const mapLayers = ["q_open", "t_col_t", "q_closed", "q_rls", "q_col_ok"].map(n => ({ layer_uid: uidOfName(n), visible: true, opacity: 1, style: undefined }))
    const created = await callAs(OWNER, "maps", "post_index", [], { name: "Shared map", layers: mapLayers.map(({ style: _s, ...l }) => l) }) as any
    if (created.status !== 200) { throw new Error(`map failed: ${JSON.stringify(created)}`) }
    const mapUid: string = created.uid
    const mapShare = await callAs(OWNER, "maps", "put_index", [mapUid, "share"], { users: [{ user_uid: VIEWER_UID, access: "view" }, { user_uid: EDITOR_UID, access: "edit" }] })
    const summarize = (doc: any) => (doc.layers ?? []).map((l: any) => ({
        layer_uid: l.layer_uid.startsWith("~") ? l.layer_uid : nameOfUid(l.layer_uid),
        missing: l.missing, ...(l.blocked ? { blocked: l.blocked } : {}), ...(l.name ? { name: l.name } : {}), ...(l.style ? { style_leaked: true } : {}),
    }))
    const mapDoc = async (who: Who) => callAs(who, "maps", "get_index", [mapUid]) as any
    const viaMapOwner = await mapDoc(OWNER)
    const viaMapFull = await mapDoc(viewer("golden_sh_full"))
    const viaMapPart = await mapDoc(viewer("golden_sh_part"))
    const viaMapNone = await mapDoc(viewer("golden_sh_none"))
    const viaMapNoRole = await mapDoc(viewer(null))
    result["09 map response"] = {
        "share": { status: mapShare.status },
        "owner": summarize(viaMapOwner),
        "full (only RLS is marked)": summarize(viaMapFull),
        "part": summarize(viaMapPart),
        "none (all marked)": summarize(viaMapNone),
        "party without a role (all marked)": summarize(viaMapNoRole),
        "whether the part response contains the uids of layers not handed over (q_closed, t_col_t, q_rls)": ["q_closed", "t_col_t", "q_rls"].map(n => JSON.stringify(viaMapPart).includes(uidOfName(n))),
    }

    // ---- 10. editor's PUT ----
    const editorPart = editor("golden_sh_part")
    const doc0 = await mapDoc(editorPart)
    const baseOf = (d: any) => d.updated_at as string
    // Return it in reverse order (marker rows stay markers)
    const reversed = [...doc0.layers].reverse().map(({ missing: _m, blocked: _b, name: _n, ...l }: any) => l)
    const put = await callAs(editorPart, "maps", "put_index", [mapUid], { base_created_at: baseOf(doc0), layers: reversed }) as any
    const adminView = await mapDoc(ADMIN)
    // Saving with the marker dropped removes that row (the editor's right). The owner's role (golden_sh_own) can read it, so the owner still sees the rest
    const dropped = (await callAs(editorPart, "maps", "put_index", [mapUid], { base_created_at: baseOf(put), layers: put.layers.filter((l: any) => !l.missing).map(({ missing: _m, blocked: _b, name: _n, ...l }: any) => l) })) as any
    const afterDrop = await mapDoc(OWNER)
    result["10 editor save"] = {
        "part editor saves in reverse order (marker rows are returned as markers)": { status: put.status, layers: summarize(put) },
        "seen from the owner all rows remain and only the order changes": summarize(adminView),
        "save with the markers dropped": { status: dropped.status, layers: summarize(dropped) },
        "seen from the owner they are removed": summarize(afterDrop),
    }

    // Restore (the owner reorders)
    const restore = await callAs(OWNER, "maps", "put_index", [mapUid], { base_created_at: (await mapDoc(OWNER)).updated_at, layers: mapLayers.map(({ style: _s, ...l }) => l) }) as any

    // ---- 11. a layer that cannot be handed over cannot be newly added; position-less marker; duplicate ----
    const docNow = await mapDoc(editorPart)
    const addClosed = await callAs(editorPart, "maps", "put_index", [mapUid], {
        base_created_at: baseOf(docNow),
        layers: [...docNow.layers.map(({ missing: _m, blocked: _b, name: _n, ...l }: any) => l), { layer_uid: uidOfName("q_view"), visible: true, opacity: 1 }],
    }) as any
    const badRef = await callAs(editorPart, "maps", "put_index", [mapUid], {
        base_created_at: baseOf(docNow),
        layers: [{ layer_uid: "~99", visible: true, opacity: 1 }],
    }) as any
    const realUidOfHidden = await callAs(editorPart, "maps", "put_index", [mapUid], {
        base_created_at: baseOf(docNow),
        layers: [{ layer_uid: uidOfName("q_closed"), visible: true, opacity: 1 }],
    }) as any
    const dup = await callAs(viewer("golden_sh_part"), "maps", "post_index", [mapUid, "duplicate"], {}) as any
    result["11 handling of layers that cannot be handed over"] = {
        "newly adding a layer that cannot be handed over (q_view) -> 400": { status: addClosed.status, reason: addClosed.reason, detail: (addClosed.detail ?? []).map(nameOfUid) },
        "marker without a position -> 400": { status: badRef.status, reason: badRef.reason },
        "putting the uid of a layer that cannot be handed over directly -> 400": { status: realUidOfHidden.status, reason: realUidOfHidden.reason, detail: (realUidOfHidden.detail ?? []).map(nameOfUid) },
        "duplicate does not copy layers that cannot be handed over (part)": { status: dup.status, layers: (dup.layers ?? []).map((l: any) => nameOfUid(l.layer_uid)) },
        "restore": restore.status,
    }

    // ---- 12. individual layers: GET, PUT, duplicate ----
    const layerEdit = await callAs(OWNER, "layers", "put_index", [uidOfName("q_closed"), "share"], { users: [{ user_uid: EDITOR_UID, access: "edit" }] }) as any
    const cur = await callAs(OWNER, "layers", "get_index", [uidOfName("q_closed")]) as any
    result["12 individual layers"] = {
        "share (edit)": { status: layerEdit.status },
        "part editor opens -> 403 blocked_for_role": await callAs(editorPart, "layers", "get_index", [uidOfName("q_closed")]),
        "part editor renames -> 403 blocked_for_role": await callAs(editorPart, "layers", "put_index", [uidOfName("q_closed")], { base_created_at: cur.updated_at, name: "x" }),
        "full editor can edit": (await callAs(editor("golden_sh_full"), "layers", "put_index", [uidOfName("q_closed")], { base_created_at: cur.updated_at, name: "q_closed" }) as any).status,
        "endpoints that read data are 404 for shared users": (await callAs(editor("golden_sh_full"), "layers", "get_index", [uidOfName("q_closed"), "columns"]) as any).status,
    }

    // ---- 13. notice when sharing (GET .../share/check): the number of people who cannot be handed it with their default role ----
    const checkOf = async (who: Who, kind: "layers" | "maps", uid: string) => {
        const r = await callAs(who, kind, "get_index", [uid, "share", "check"]) as any
        return r.status === 200 ? { blocked: r.blocked_users, role_required: r.role_required_users, no_role: r.no_role_users } : `${r.status} ${r.reason ?? ""}`.trim()
    }
    const both = { users: [{ user_uid: VIEWER_UID, access: "view" }, { user_uid: EDITOR_UID, access: "edit" }, { user_uid: NOROLE_UID, access: "view" }] }
    await callAs(OWNER, "layers", "put_index", [uidOfName("q_open"), "share"], both)
    await callAs(OWNER, "layers", "put_index", [uidOfName("q_closed"), "share"], both)
    await callAs(OWNER, "layers", "put_index", [uidOfName("q_rls"), "share"], both)
    const checkMap = await callAs(OWNER, "maps", "post_index", [], { name: "Notice map", layers: ["q_open", "q_closed"].map(n => ({ layer_uid: uidOfName(n), visible: true, opacity: 1 })) }) as any
    await callAs(OWNER, "maps", "put_index", [checkMap.uid, "share"], both)
    const openOnlyMap = await callAs(OWNER, "maps", "post_index", [], { name: "Readable-only map", layers: [{ layer_uid: uidOfName("q_open"), visible: true, opacity: 1 }] }) as any
    await callAs(OWNER, "maps", "put_index", [openOnlyMap.uid, "share"], both)
    ClearShareCheckCache()
    const strictCounts = {
        "q_open (readable by both part and full)": await checkOf(OWNER, "layers", uidOfName("q_open")),
        "q_closed (part cannot read)": await checkOf(OWNER, "layers", uidOfName("q_closed")),
        "q_rls (RLS cannot be handed over to either)": await checkOf(OWNER, "layers", uidOfName("q_rls")),
        "map (q_open and q_closed)": await checkOf(OWNER, "maps", checkMap.uid),
        "map (q_open only)": await checkOf(OWNER, "maps", openOnlyMap.uid),
        "admin can open (even if not the owner)": await checkOf(ADMIN, "layers", uidOfName("q_closed")),
        "a shared user gets 403 not_owner": [await checkOf(viewer("golden_sh_part"), "layers", uidOfName("q_closed")), await checkOf(viewer("golden_sh_part"), "maps", checkMap.uid)],
        "a nonexistent layer is 404": await checkOf(OWNER, "layers", "GSH-NOPE-0000000001"),
    }
    dbConfig.sql_mode = "simple"
    ClearShareCheckCache()
    const simpleZero = await checkOf(OWNER, "layers", uidOfName("q_closed"))
    // Even in simple mode, a party whose set has 2 roles, no default and no choice yet counts as role_required, because depending on the role chosen a table layer
    // becomes "cannot be shown on the map" (when there are other people's table layers; query layers are read with the owner's role, so they are not counted)
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.users SET pg_roles = ARRAY['golden_sh_part', 'golden_sh_full'], pg_role = NULL WHERE uid = $1`, [NOROLE_UID])
    await callAs(OWNER, "layers", "put_index", [uidOfName("t_open_t"), "share"], { users: [{ user_uid: NOROLE_UID, access: "view" }] })
    await callAs(OWNER, "layers", "put_index", [uidOfName("q_closed"), "share"], { users: [{ user_uid: NOROLE_UID, access: "view" }] })
    const unchosen = {
        "table layer (visible from kazamap_app)": await checkOf(OWNER, "layers", uidOfName("t_open_t")),
        "query layers are not counted": await checkOf(OWNER, "layers", uidOfName("q_closed")),
    }
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.users SET pg_roles = NULL WHERE uid = $1`, [NOROLE_UID])
    result["13 notice when sharing"] = { "strict mode": strictCounts, "simple mode is 0": simpleZero, "simple mode: party with 2 roles, no default, not chosen yet": unchosen }
} finally {
    dbConfig.sql_mode = "simple"
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares, ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [[TEST_USER_UID, VIEWER_UID, EDITOR_UID, ADMIN_UID, NOROLE_UID]]).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
