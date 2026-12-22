// Golden test for saved layers.
//   GET    /layers, /layers/:uid
//   POST   /layers (table / query), /layers/:uid/duplicate
//   PUT    /layers/:uid (style only, name only, replacing the data, rebuilding after the table structure changed, optimistic lock, zoom of auto seed,
//          PMTiles auto re-export, how to simplify, zoom simplification display)
//   DELETE /layers/:uid
//
// Creates and scans schema golden_ly in the verification DB (kazamap_golden). tile-server is a stub:
// it receives POST / PATCH / DELETE / GET /layers?ids=, records the body, and counts cache_buster (raised by bump_cache_buster of PATCH).
// When auto_seed_max_zoom is received, auto_seed_effective_max_zoom is that value if it is a number, otherwise null (assume there is no env default).
// When auto_pmtiles is received it is copied to the row as is. When simplify is received it is copied to the row and simplify_effective becomes "coverage" or "default" (assume GEOS is new).
// A PATCH without sql (settings only) raises cache_buster when simplify changes (same as tile-server). GET /destinations returns DESTINATIONS (not recorded).
// The estimated row count (row_count_estimate) is 60,000 if the SQL has "-- big" (the automatic zoom simplification display is on), otherwise absent. A cache layer is made active
// (stage ready). POST with the same layer_id gives 409 (rebuild a stage with PATCH).
// The recorded SQL is run as is as superuser to check that all columns are included. Results are compared with layers.golden.json.
//
//   cd api && npm run test:golden

import "ansuko/plugins/prototype"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "layers.golden.json")
const OTHER_USER_UID = "GOLD-OTHER-USER-001"
const ADMIN_USER_UID = "GOLD-ADMIN-USER-01"

// role_check_cache_sec: 0 ... re-reads the owner's role / pg_role (LoadUserRole) every time (the owner is deleted afterwards)
setupConfig({ tile_server_endpoint: "/tiles", sql_access: "user", role_check_cache_sec: 0 })

// ---- tile-server stub ----
type Sent = { method: string, path: string, body: Record<string, any> | null }
const sent: Sent[] = []
const tiles = new Map<string, Record<string, any>>()
let failNext: number | null = null
// export.access defaults to admin, so ME (user) cannot attach automatic export and ADMIN can. locked is usable by nobody.
const DESTINATIONS = [
    { name: "pub_dir", type: "dir", access: "admin", usages: ["seed", "pmtiles"] },
    { name: "dl", type: "download", access: "admin", usages: ["pmtiles"] },
    { name: "locked", type: "s3", access: "none", usages: ["seed", "pmtiles"] },
]
const stub = http.createServer((req, res) => {
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
        const send = (status: number, data: unknown) => {
            res.writeHead(status, { "Content-Type": "application/json" })
            res.end(JSON.stringify(data))
        }
        if (req.headers.authorization !== "Bearer golden-tile-key") { return send(401, { result: false, reason: "unauthorized" }) }
        const url = new URL(req.url ?? "/", "http://stub")
        const data = body ? JSON.parse(body) : null
        if (req.method === "GET" && url.pathname === "/layers") {
            const ids = (url.searchParams.get("ids") ?? "").split(",")
            return send(200, { result: true, rows: ids.flatMap(id => tiles.get(id) ?? []) })
        }
        if (req.method === "GET" && url.pathname === "/destinations") { return send(200, { result: true, rows: DESTINATIONS }) }
        sent.push({ method: req.method!, path: url.pathname, body: data })
        if (failNext) {
            const status = failNext
            failNext = null
            return send(status, { result: false, rows: [], reason: "system_error" })
        }
        const m = url.pathname.match(/^\/layers\/([^/]+)$/)
        const autoSeed = (row: Record<string, any>) => {
            if ("auto_seed_max_zoom" in (data ?? {})) {
                row.auto_seed_effective_max_zoom = typeof data.auto_seed_max_zoom === "number" ? data.auto_seed_max_zoom : null
            }
            if ("auto_pmtiles" in (data ?? {})) { row.auto_pmtiles = data.auto_pmtiles }
            if ("simplify" in (data ?? {})) {
                if (req.method === "PATCH" && !("sql" in data) && (row.simplify ?? null) !== (data.simplify ?? null)) {
                    row.cache_buster = String(Number(row.cache_buster) + 1)
                }
                row.simplify = data.simplify ?? null
                row.simplify_effective = data.simplify === "coverage" ? "coverage" : "default"
            }
            return row
        }
        if (req.method === "POST" && url.pathname === "/layers") {
            if (tiles.has(data.layer_id)) { return send(409, { result: false, reason: "layer_id_already_exists", detail: tiles.get(data.layer_id) }) }
            const row = autoSeed({
                layer_id: data.layer_id, cache_buster: "0", srid: 4326, tile_url_template: `/tiles/${data.layer_id}/{z}/{x}/{y}.pbf`,
                ...(String(data.sql ?? "").includes("-- big") ? { row_count_estimate: 60000 } : {}),
                ...(data.cache_mode === "cache" ? { status: "active" } : {}),
            })
            tiles.set(data.layer_id, row)
            return send(201, { result: true, rows: [row] })
        }
        if (req.method === "PATCH" && m) {
            const row = tiles.get(decodeURIComponent(m[1]))
            if (!row) { return send(404, { result: false, reason: "not_found" }) }
            if (data.bump_cache_buster) { row.cache_buster = String(Number(row.cache_buster) + 1) }
            return send(200, { result: true, rows: [autoSeed(row)] })
        }
        if (req.method === "DELETE" && m) {
            const id = decodeURIComponent(m[1])
            if (!tiles.delete(id)) { return send(404, { result: false, reason: "not_found" }) }
            return send(200, { result: true, rows: [{ layer_id: id, deleted_at: "x" }] })
        }
        send(404, {})
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { WatchingRasterOverviews } = await import("@src/manager/raster_style")
const { Close } = await import("kazamap-shared/helpers/db")

const ROLES = ["golden_reader", "golden_owner"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_ly CASCADE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
               WHERE g.rolname = 'golden_reader' AND u.rolname = 'kazamap_app') THEN
        REVOKE golden_reader FROM kazamap_app;
    END IF;
END $$;
`

const SETUP_SQL = `
CREATE SCHEMA golden_ly AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_ly TO kazamap_app, golden_reader;
SET ROLE golden_owner;
-- many columns (two geometry columns, a column named like the key, jsonb)
CREATE TABLE golden_ly.trees (
    id int PRIMARY KEY, name text, height real, doc jsonb, __kazamap_key text, geom geometry(Point, 4326), geom_m geometry(Point, 3857)
);
INSERT INTO golden_ly.trees SELECT g, 't' || g, g * 1.5, jsonb_build_object('k', g), 'dup', ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326),
    ST_Transform(ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326), 3857) FROM generate_series(1, 20) g;
-- column-level GRANT (golden_reader cannot read secret)
CREATE TABLE golden_ly.colgrant (id int PRIMARY KEY, pub text, secret text, geom geometry(Point, 4326));
INSERT INTO golden_ly.colgrant VALUES (1, 'p', 's', 'SRID=4326;POINT(1 1)');
-- tables whose columns are added, renamed or dropped after a scan
CREATE TABLE golden_ly.grow (id int PRIMARY KEY, geom geometry(Point, 4326));
INSERT INTO golden_ly.grow VALUES (1, 'SRID=4326;POINT(1 1)');
CREATE TABLE golden_ly.moving (id int PRIMARY KEY, geom geometry(Point, 4326));
CREATE TABLE golden_ly.doomed (id int PRIMARY KEY, geom geometry(Point, 4326));
GRANT SELECT ON ALL TABLES IN SCHEMA golden_ly TO kazamap_app;
GRANT SELECT ON golden_ly.colgrant TO golden_reader;
RESET ROLE;
GRANT golden_reader TO kazamap_app WITH INHERIT FALSE, SET TRUE;
TRUNCATE ${SYSTEM_SCHEMA}.map_layers;
`

type Body = Record<string, unknown>
const userOf = (uid: string, pgRole: string | null, role: string) => ({ userInfo: { user: { uid, role, pgRole } } })
const ME = { uid: TEST_USER_UID, pgRole: null as string | null, role: "user" }
const OTHER = { uid: OTHER_USER_UID, pgRole: null as string | null, role: "user" }
const ADMIN = { uid: ADMIN_USER_UID, pgRole: null as string | null, role: "admin" }
type Who = typeof ME

/** A save resends the raster style in the background (WatchRasterOverview). Waits for it so that the PATCH is recorded with the operation that caused it */
const settle = async () => {
    const end = Date.now() + 5_000
    while (WatchingRasterOverviews() > 0) {
        if (Date.now() > end) { throw new Error("the raster style resend did not finish") }
        await new Promise(res => setTimeout(res, 5))
    }
}

const callAs = async (who: Who, service: string, method: string, routePath: string[], data?: Body) => {
    const def = Services[service][method]
    const res = await RunService(def, { path: routePath, queryString: {}, data }, userOf(who.uid, who.pgRole, who.role))
    await settle()
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null, ...(body?.detail ? { detail: body.detail } : {}) }
        : { status: 200, ...(Array.isArray(body.rows) && body.rows.length !== 1 ? { rows: body.rows } : body.rows[0]) }
}
const layers = (who: Who, method: string, routePath: string[], data?: Body) => callAs(who, "layers", method, routePath, data)

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

let uids = new Map<string, string>()
const uidOf = (name: string) => uids.get(name)!
const scan = async () => {
    const r = await callAs(ME, "tables", "post_scan", [])
    if (r.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(r)}`) }
    uids = new Map((await admin.query(`
        SELECT table_schema || '.' || table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_ly'`))
        .rows.map(r => [r.name, r.uid]))
}

// Hide values that change per run
const layerUids: string[] = []
const mask = (v: unknown): unknown => {
    let json = JSON.stringify(v ?? null, (_k, x) => {
        if (typeof x !== "string") { return x }
        let s = x
        layerUids.forEach((u, i) => { s = s.split(u).join(`<layer${i + 1}>`) })
        for (const [name, uid] of uids) { s = s.split(uid).join(`<${name}>`) }
        if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { return "<time>" }
        return s.replace(TEST_USER_UID, "<me>").replace(OTHER_USER_UID, "<other>").replace(ADMIN_USER_UID, "<admin>")
    })
    // The id of the source and layer of a raster style is the first 4 characters of the uid (`kz-XXXX`; shared/style/export/maplibre.ts). It is also in the keys of sources, so it is hidden after stringifying.
    layerUids.forEach((u, i) => { json = json.split(`kz-${u.slice(0, 4)}`).join(`kz-<layer${i + 1}>`) })
    return JSON.parse(json)
}
const remember = (r: any) => {
    if (r.status === 200 && typeof r.uid === "string" && !layerUids.includes(r.uid)) { layerUids.push(r.uid) }
    return r
}
const sentSince = (n: number) => mask(sent.slice(n).map(s => ({ ...s, body: s.body && { ...s.body, sql: s.body.sql } })))
const versions = async (uid: string) => Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.map_layers WHERE uid = $1`, [uid])).rows[0].count)
/** Runs the sent SQL as superuser and looks at the columns and row count */
const runSql = async (s: Sent | undefined) => {
    if (!s?.body?.sql) { return null }
    const r = await admin.query({ text: `SELECT * FROM (${s.body.sql}) s`, values: s.body.values ?? [] })
    return { columns: r.fields.map(f => f.name), rows: r.rowCount }
}

const STYLE = {
    type: "kazamap",
    style: {
        version: 1,
        layers: [
            // Even if passed in MapLibre format, it is saved in kazamap format
            { id: "pt", type: "circle", paint: { "circle-color": ["match", ["get", "name"], "t1", "#ff0000", "#00ff00"], "circle-radius": 4 } },
        ],
    },
}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    // Delete users with the same uid left by other golden tests (user_scenarios, etc.) so the owner name owner_name does not change with run order
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = '${TEST_USER_UID}'`)
    await admin.query(SETUP_SQL)
    await scan()
    // After the scan switch to per-column GRANT (read_roles stays as at scan time -> visible, but secret cannot be read)
    await admin.query(`REVOKE SELECT ON golden_ly.colgrant FROM golden_reader; GRANT SELECT (id, pub, geom) ON golden_ly.colgrant TO golden_reader`)

    // ---- 1. create ----
    let n = sent.length
    const trees = remember(await layers(ME, "post_index", [], {
        name: "Trees", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" }, style: STYLE,
    }))
    result["01 create a table layer"] = {
        "response": mask(trees),
        "sent to tile-server": sentSince(n),
        "result of the SQL sent (other geometry columns and the __kazamap_key column are dropped)": await runSql(sent[n]),
        "map_layers": mask((await admin.query(`
            SELECT name, source_kind, table_structure_hash IS NOT NULL AS has_hash, query, geom_column, color, properties, created_user_uid, updated_user_uid
            FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [trees.uid])).rows),
    }

    n = sent.length
    const filtered = remember(await layers(ME, "post_index", [], {
        name: "Tall trees", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom_m", filter: [{ column: "height", op: "ge", value: "15" }] },
    }))
    const colgrant = remember(await layers({ ...ME, pgRole: "golden_reader" }, "post_index", [], {
        name: "Column GRANT", source: { kind: "table", table_uid: uidOf("golden_ly.colgrant"), geom_column: "geom" },
    }))
    const query = remember(await layers(ME, "post_index", [], {
        name: "Query", source: { kind: "query", sql: "SELECT id, name, geom, geom_m FROM golden_ly.trees WHERE id <= 5", geom_column: 2, table_uid: uidOf("golden_ly.trees") },
    }))
    result["02 other ways to create"] = {
        "filter and second geometry column (no style)": { response: mask(filtered), sent: mask(sent[n]), ran: await runSql(sent[n]) },
        "column-level GRANT (unreadable columns are dropped)": { response: { status: colgrant.status, source: mask(colgrant.source) }, ran: await runSql(sent[n + 1]) },
        "query layer": { response: mask(query), sent: mask(sent[n + 2]), ran: await runSql(sent[n + 2]) },
    }

    n = sent.length
    result["03 cannot create"] = {
        "no name": await layers(ME, "post_index", [], { name: " ", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" } }),
        "wrong source shape": await layers(ME, "post_index", [], { name: "x", source: { kind: "raster" } }),
        "not a geometry column": await layers(ME, "post_index", [], { name: "x", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "name" } }),
        "invisible table": await layers(ME, "post_index", [], { name: "x", source: { kind: "table", table_uid: "NOPE-NOPE-NOPE-NOPE", geom_column: "geom" } }),
        "wrong style shape": await layers(ME, "post_index", [], { name: "x", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" }, style: { layers: [] } }),
        "style fails validation (with position)": await layers(ME, "post_index", [], {
            name: "x", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" },
            style: { type: "kazamap", style: { version: 1, layers: [{ id: "a", type: "line", color: 3 }, { id: "a", type: "fill" }, { type: "nope" }] } },
        }),
        "wrong origin": await layers(ME, "post_index", [], { name: "x", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" }, origin: "nope" }),
        "wrong geometry column of the query": await layers(ME, "post_index", [], { name: "x", source: { kind: "query", sql: "SELECT id FROM golden_ly.trees", geom_column: 0 } }),
        "nothing sent to tile-server": sentSince(n),
    }

    // ---- 2. read ----
    const list = await layers(ME, "get_index", [])
    result["04 list and single get"] = {
        "own list (newest first)": (list.rows as any[]).map(l => mask({ name: l.name, kind: l.source.kind, color: l.color, tile_url: l.tile_url, table: l.table })),
        "one item": mask(await layers(ME, "get_index", [trees.uid])),
        "404 for another user": await layers(OTHER, "get_index", [trees.uid]),
        "not in another user's list": ((await layers(OTHER, "get_index", [])).rows ?? []).length,
        "admin can see one item": (await layers(ADMIN, "get_index", [trees.uid])).name,
        "admin's list has only its own": ((await layers(ADMIN, "get_index", [])).rows ?? []).length,
        "old path GET /queries/layers (QueryLayer shape)": mask((await callAs(ME, "queries", "get_layers", [])).rows),
    }

    // ---- 3. update ----
    const base = (l: any) => l.updated_at as string
    n = sent.length
    const v0 = await versions(trees.uid)
    const styled = await layers(ME, "put_index", [trees.uid], {
        base_created_at: base(trees),
        style: { type: "kazamap", style: { version: 1, layers: [{ id: "pt", type: "circle", color: "#123456", radius: 6 }] } },
    })
    const renamed = await layers(ME, "put_index", [trees.uid], { base_created_at: base(styled), name: "Trees (renamed)" })
    const same = await layers(ME, "put_index", [trees.uid], { base_created_at: base(renamed), name: "Trees (renamed)" })
    result["05 style and name-only updates (tile-server is not called)"] = {
        "style": mask({ status: styled.status, style: styled.style, color: styled.color, tile_url: styled.tile_url }),
        "name": mask({ status: renamed.status, name: renamed.name, tile_url: renamed.tile_url }),
        "nothing changes (no version added)": { status: same.status, updated_at_same: same.updated_at === renamed.updated_at },
        "version count": (await versions(trees.uid)) - v0,
        "sent to tile-server": sentSince(n),
        "stale base_created_at -> 409": await layers(ME, "put_index", [trees.uid], { base_created_at: base(trees), name: "x" }),
        "no base_created_at -> 400": await layers(ME, "put_index", [trees.uid], { name: "x" }),
        "another user -> 404": await layers(OTHER, "put_index", [trees.uid], { base_created_at: base(renamed), name: "x" }),
        "style fails validation -> 400": await layers(ME, "put_index", [trees.uid], { base_created_at: base(renamed), style: { type: "kazamap", style: { version: 1, layers: [{ id: "a", type: "circle", radius: "big" }] } } }),
    }

    n = sent.length
    const before = renamed.tile_url as string
    const swapped = await layers(ME, "put_index", [trees.uid], {
        base_created_at: base(renamed),
        source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom", filter: [{ column: "id", op: "le", value: "3" }] },
    })
    const toQuery = await layers(ME, "put_index", [trees.uid], {
        base_created_at: base(swapped),
        source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees", geom_column: 1 },
    })
    result["06 data swap (the URL stays, only ?v= changes)"] = {
        "add a filter": mask({ status: swapped.status, source: swapped.source, style: swapped.style, tile_url: swapped.tile_url }),
        "switch to a query": mask({ status: toQuery.status, source: toQuery.source, key_property: toQuery.key_property, tile_url: toQuery.tile_url }),
        "same before ?v= in the URL": [swapped.tile_url, toQuery.tile_url].map(u => String(u).split("?")[0] === before.split("?")[0]),
        "?v=": [before, swapped.tile_url, toQuery.tile_url].map(u => String(u).split("?v=")[1] ?? null),
        "sent to tile-server (PATCH and bump_cache_buster)": sentSince(n),
        // Settings-only PATCHes (raster style, point columns of area labels; no SQL) come in between, so only those that sent SQL
        "result of the swapped SQL": await Promise.all(sent.slice(n).filter(s => s.body?.sql).slice(0, 2).map(runSql)),
    }

    // If tile-server fails, no version is added
    const v1 = await versions(trees.uid)
    failNext = 500
    result["07 tile-server fails -> 502, no version added"] = {
        "response": await layers(ME, "put_index", [trees.uid], { base_created_at: base(toQuery), source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees WHERE id = 1", geom_column: 1 } }),
        "version count difference": (await versions(trees.uid)) - v1,
    }

    // Even if admin edits it, the owner does not change
    const byAdmin = await layers(ADMIN, "put_index", [trees.uid], { base_created_at: base(toQuery), name: "fixed by admin" })
    result["08 update by admin"] = {
        "created_user_uid in the response (the owner)": mask(byAdmin.created_user_uid),
        "live": mask((await admin.query(`SELECT created_user_uid, updated_user_uid FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [trees.uid])).rows),
        "stays in the owner's list": ((await layers(ME, "get_index", [])).rows as any[]).some(l => l.uid === trees.uid),
    }

    // Even if admin replaces another user's layer data, it is built with the owner's effective role.
    // admin has no pg_role (can read secret with the connection role); the owner is golden_reader (cannot read secret)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = '${TEST_USER_UID}'`)
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, role, pg_role, email, display_name) VALUES ('${TEST_USER_UID}', 'user', 'golden_reader', 'me@example.jp', 'me')`)
    n = sent.length
    const cgBase = (await layers(ME, "get_index", [colgrant.uid])).updated_at
    const byAdminData = await layers(ADMIN, "put_index", [colgrant.uid], {
        base_created_at: cgBase, source: { kind: "table", table_uid: uidOf("golden_ly.colgrant"), geom_column: "geom", filter: [{ column: "id", op: "ge", value: "1" }] },
    })
    const adminColumns = await layers(ADMIN, "get_index", [colgrant.uid, "columns"])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = '${TEST_USER_UID}'`)
    const gone = await layers(ADMIN, "put_index", [colgrant.uid], {
        base_created_at: byAdminData.updated_at, source: { kind: "table", table_uid: uidOf("golden_ly.colgrant"), geom_column: "geom" },
    })
    result["09 data swap by admin runs with the owner's privileges"] = {
        "response": byAdminData.status,
        "pg_role at tile-server (the owner's)": sent[n]?.body?.pg_role ?? null,
        "columns of the swapped SQL (no secret)": await runSql(sent[n]),
        "column list admin sees (owner's privileges; no secret)": ((adminColumns.rows as any[] | undefined) ?? []).map(c => c.name),
        "409 if the owner is gone": gone,
        "a name-only change works even without the owner": (await layers(ADMIN, "put_index", [colgrant.uid], { base_created_at: byAdminData.updated_at, name: "Column GRANT (admin)" })).status,
    }

    // Initial display extent (GET /layers/:uid/extent; looked up only when opening). The owner deleted earlier is restored.
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, role, pg_role, email, display_name) VALUES ('${TEST_USER_UID}', 'user', NULL, 'me@example.jp', 'me')`)
    const srid0 = remember(await layers(ME, "post_index", [], { name: "SRID 0", source: { kind: "query", sql: "SELECT 1 AS id, ST_MakePoint(1, 1) AS geom", geom_column: 1 } }))
    const round = (r: any) => r.status === 200 && Array.isArray(r.extent) ? { ...r, extent: r.extent.map((b: number[]) => b.map(x => Math.round(x * 1000) / 1000)) } : r
    result["10 initial view extent"] = {
        "table (3857 column)": round(await layers(ME, "get_index", [filtered.uid, "extent"])),
        "Query": round(await layers(ME, "get_index", [query.uid, "extent"])),
        "query (SRID 0 only -> null)": round(await layers(ME, "get_index", [srid0.uid, "extent"])),
        "admin (owner's privileges)": round(await layers(ADMIN, "get_index", [query.uid, "extent"])),
        "404 for others": await layers(OTHER, "get_index", [query.uid, "extent"]),
        "unknown uid -> 404": await layers(ME, "get_index", ["NOPE-NOPE-NOPE-NOPE", "extent"]),
    }

    // Tags (list filtering). Tags alone do not call tile-server; duplicate copies them.
    n = sent.length
    const t0 = await layers(ME, "get_index", [query.uid])
    const tagged = await layers(ME, "put_index", [query.uid], { base_created_at: t0.updated_at, tags: [" Trees ", "Parks", "Trees"] })
    const v2 = await versions(query.uid)
    const sameTags = await layers(ME, "put_index", [query.uid], { base_created_at: tagged.updated_at, tags: ["Trees", "Parks"] })
    const tagCopy = remember(await layers(ME, "post_index", [query.uid, "duplicate"], {}))
    result["11 tags"] = {
        "set (trim whitespace, drop duplicates)": tagged.tags,
        "same tags add no version": (await versions(query.uid)) - v2,
        "response for the same tags": sameTags.tags,
        "a copy carries it over": tagCopy.tags,
        "sent to tile-server (only the POST for the copy)": sentSince(n).map((x: any) => x.method),
        "not a string -> 400": await layers(ME, "put_index", [query.uid], { base_created_at: tagged.updated_at, tags: [1] }),
        "empty -> 400": await layers(ME, "put_index", [query.uid], { base_created_at: tagged.updated_at, tags: [" "] }),
        "too long -> 400": await layers(ME, "put_index", [query.uid], { base_created_at: tagged.updated_at, tags: ["x".repeat(65)] }),
        "clear with an empty array": (await layers(ME, "put_index", [query.uid], { base_created_at: tagged.updated_at, tags: [] })).tags,
    }

    // ---- 4. after the table changed ----
    const grow = remember(await layers(ME, "post_index", [], { name: "grow", source: { kind: "table", table_uid: uidOf("golden_ly.grow"), geom_column: "geom" } }))
    const moving = remember(await layers(ME, "post_index", [], { name: "moving", source: { kind: "table", table_uid: uidOf("golden_ly.moving"), geom_column: "geom" } }))
    const doomed = remember(await layers(ME, "post_index", [], { name: "doomed", source: { kind: "table", table_uid: uidOf("golden_ly.doomed"), geom_column: "geom" } }))
    await admin.query(`ALTER TABLE golden_ly.grow ADD COLUMN kind text DEFAULT 'oak'`)
    await admin.query(`ALTER TABLE golden_ly.moving RENAME TO moved`)
    const beforeRescan = await layers(ME, "get_index", [moving.uid])
    await admin.query(`DROP TABLE golden_ly.doomed`)
    await scan()
    const grown = await layers(ME, "get_index", [grow.uid])
    n = sent.length
    const rebuilt = await layers(ME, "put_index", [grow.uid], { base_created_at: base(grown), name: "grow" })
    const movedLayer = await layers(ME, "get_index", [moving.uid])
    result["09 state of the source table"] = {
        "renamed, before rescan -> untracked": beforeRescan.table?.status,
        "column added -> changed": grown.table?.status,
        "rebuild with PUT (same name)": mask({ status: rebuilt.status, table: rebuilt.table, tile_url: rebuilt.tile_url }),
        "sent by the rebuild": sentSince(n),
        "result of the rebuilt SQL (kind is added)": await runSql(sent[n]),
        "renamed, after rescan -> changed (different name)": mask(movedLayer.table),
        "dropped -> deleted": (await layers(ME, "get_index", [doomed.uid])).table?.status,
        "style can be saved even for a dropped table": (await layers(ME, "put_index", [doomed.uid], { base_created_at: (await layers(ME, "get_index", [doomed.uid])).updated_at, name: "doomed2" })).status,
        "creating from a dropped table -> 410": await layers(ME, "post_index", [], { name: "x", source: { kind: "table", table_uid: uidOf("golden_ly.doomed") ?? doomed.source.table_uid, geom_column: "geom" } }),
    }

    // ---- 5. duplicate and delete ----
    n = sent.length
    const dup = remember(await layers(ME, "post_index", [filtered.uid, "duplicate"], {}))
    const dupQuery = remember(await layers(ME, "post_index", [query.uid, "duplicate"], { name: "Query copy" }))
    result["10 duplicate"] = {
        "table layer (name gets a copy suffix)": mask({ status: dup.status, name: dup.name, origin: dup.origin, source: dup.source, new_uid: dup.uid !== filtered.uid }),
        "query layer (the geometry column is looked up by its saved name)": mask({ status: dupQuery.status, name: dupQuery.name, source: dupQuery.source }),
        "sent to tile-server (POST with the new uid)": sentSince(n),
        "another user -> 404": await layers(OTHER, "post_index", [filtered.uid, "duplicate"], {}),
        "unknown subpath -> 404": await layers(ME, "post_index", [filtered.uid, "nope"], {}),
    }

    n = sent.length
    const del = await layers(ME, "delete_index", [dup.uid])
    result["11 delete"] = {
        "response": mask(del),
        "sent to tile-server": sentSince(n),
        "no longer visible": await layers(ME, "get_index", [dup.uid]),
        "not in the list either": ((await layers(ME, "get_index", [])).rows as any[]).some(l => l.uid === dup.uid),
        "again -> 404": await layers(ME, "delete_index", [dup.uid]),
        "another user -> 404": await layers(OTHER, "delete_index", [filtered.uid]),
        "versions remain (soft delete)": await versions(dup.uid),
    }

    // ---- 7. search_path ----
    n = sent.length
    const spLayer = remember(await layers(ME, "post_index", [], {
        name: "search_path", source: { kind: "query", sql: "SELECT id, name, geom FROM trees WHERE id <= 3", geom_column: 2, search_path: ["golden_ly"] },
    }))
    const spSent = sentSince(n)
    const spColumns = await layers(ME, "get_index", [spLayer.uid, "columns"])
    const spExtent = await layers(ME, "get_index", [spLayer.uid, "extent"])
    n = sent.length
    const spRenamed = await layers(ME, "put_index", [spLayer.uid], { base_created_at: spLayer.updated_at, name: "search_path (name only)" })
    const spDup = remember(await layers(ME, "post_index", [spLayer.uid, "duplicate"], {}))
    const spDupSent = sentSince(n)
    n = sent.length
    const spDefault = await layers(ME, "put_index", [spLayer.uid], {
        base_created_at: spRenamed.updated_at, source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees WHERE id <= 2", geom_column: 1 },
    })
    const spToTable = await layers(ME, "put_index", [spLayer.uid], {
        base_created_at: spDefault.updated_at, source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" },
    })
    const spPutSent = sentSince(n)
    // A layer made before search_path was saved (null): reads with the connection's default, and duplicate saves the resolved default
    const legacy = remember(await layers(ME, "post_index", [], { name: "Legacy layer", source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees", geom_column: 1 } }))
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.map_layers SET search_path = NULL WHERE uid = $1`, [legacy.uid])
    const legacyDup = remember(await layers(ME, "post_index", [legacy.uid, "duplicate"], {}))
    result["13 search_path"] = {
        "create with the chosen path (unqualified names)": mask({ status: spLayer.status, source: spLayer.source }),
        "sent to tile-server": spSent,
        "the column list is also read with the saved path": { status: spColumns.status, names: (spColumns.rows as any[] | undefined)?.map(c => c.name) },
        "the initial view extent too": { status: spExtent.status, has_extent: !!spExtent.extent },
        "a name-only update keeps the search path": spRenamed.source?.search_path,
        "a copy carries the search path over": { status: spDup.status, search_path: spDup.source?.search_path },
        "search_path sent to tile-server for the copy": (spDupSent as any[]).map(x => x.body?.search_path),
        "SQL swap without a path -> resolved default": spDefault.source?.search_path,
        "switch to a table layer -> absent from the response source": mask(spToTable.source),
        "search_path sent to tile-server on swap (query -> table is an empty path = pg_catalog only)": (spPutSent as any[]).filter(x => x.body?.sql).map(x => x.body?.search_path),
        "layer from before saving (null)": (await layers(ME, "get_index", [legacy.uid])).source?.search_path,
        "its column list (read with the connection default)": (await layers(ME, "get_index", [legacy.uid, "columns"])).status,
        "its copy saves the resolved default": legacyDup.source?.search_path,
        "wrong shape -> 400 invalid_source": await layers(ME, "post_index", [], { name: "x", source: { kind: "query", sql: "SELECT geom FROM golden_ly.trees", geom_column: 0, search_path: ["pg_temp"] } }),
    }

    // ---- 8. zoom of auto seed ----
    n = sent.length
    const auto = remember(await layers(ME, "post_index", [], {
        name: "Auto seed", source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees", geom_column: 1 }, auto_seed_max_zoom: 12,
    }))
    const autoSent = sentSince(n)
    const autoProps = async () => (await admin.query(
        `SELECT properties->'auto_seed_max_zoom' AS v FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [auto.uid])).rows[0]?.v ?? null
    const savedOnCreate = await autoProps()
    const av = await versions(auto.uid)
    n = sent.length
    const lowered = await layers(ME, "put_index", [auto.uid], { base_created_at: auto.updated_at, auto_seed_max_zoom: 8 })
    const loweredSent = sentSince(n)
    const loweredVersions = (await versions(auto.uid)) - av
    n = sent.length
    const sameZoom = await layers(ME, "put_index", [auto.uid], { base_created_at: lowered.updated_at, auto_seed_max_zoom: 8 })
    const sameSent = sentSince(n)
    const renamedKeeps = await layers(ME, "put_index", [auto.uid], { base_created_at: sameZoom.updated_at, name: "Auto seed (name only)" })
    n = sent.length
    const off = await layers(ME, "put_index", [auto.uid], { base_created_at: renamedKeeps.updated_at, auto_seed_max_zoom: false })
    const savedOff = await autoProps()
    const autoDup = remember(await layers(ME, "post_index", [auto.uid, "duplicate"], {}))
    const reset = await layers(ME, "put_index", [auto.uid], { base_created_at: off.updated_at, auto_seed_max_zoom: null })
    const savedReset = await autoProps()
    const offResetSent = sentSince(n)
    const withSql = await layers(ME, "put_index", [auto.uid], { base_created_at: reset.updated_at, auto_seed_max_zoom: 10 })
    n = sent.length
    const swappedSql = await layers(ME, "put_index", [auto.uid], {
        base_created_at: withSql.updated_at, source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees WHERE id <= 5", geom_column: 1 },
    })
    const swappedSqlSent = sentSince(n).map((x: any) => ({ method: x.method, auto_seed_max_zoom: x.body?.auto_seed_max_zoom, bump_cache_buster: x.body?.bump_cache_buster }))
    n = sent.length
    const toTable = await layers(ME, "put_index", [auto.uid], {
        base_created_at: swappedSql.updated_at, source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" },
    })
    const toTableSent = sentSince(n).map((x: any) => ({ method: x.method, auto_seed_max_zoom: x.body?.auto_seed_max_zoom }))
    result["14 auto seed zoom"] = {
        "create with it on a query layer": mask({ status: auto.status, auto_seed: auto.auto_seed }),
        "auto_seed_max_zoom sent to tile-server": (autoSent as any[]).map(x => x.body?.auto_seed_max_zoom),
        "saved in properties": savedOnCreate,
        "default for a table layer is null": trees.auto_seed ?? null,
        "change only the zoom": mask({ status: lowered.status, auto_seed: lowered.auto_seed, tile_url: lowered.tile_url }),
        "settings-only PATCH (no rebuild, no bump)": loweredSent,
        "adds a version": loweredVersions,
        "same value sends nothing": { status: sameZoom.status, sent: sameSent },
        "a name-only update keeps the value": renamedKeeps.auto_seed?.max_zoom,
        "false (off)": { response: off.auto_seed?.max_zoom, saved: savedOff },
        "a copy carries it over": autoDup.auto_seed?.max_zoom,
        "null (default) is removed from properties": { response: reset.auto_seed?.max_zoom, saved: savedReset },
        "sent for false and null": offResetSent,
        "a SQL swap also sends the saved value (with bump)": { max_zoom: swappedSql.auto_seed?.max_zoom, sent: swappedSqlSent },
        "switching to a table clears it": { auto_seed: toTable.auto_seed, sent: toTableSent, saved: await autoProps() },
        "setting it on a table layer -> 400": await layers(ME, "put_index", [auto.uid], { base_created_at: toTable.updated_at, auto_seed_max_zoom: 5 }),
        "null on a table layer is accepted (no change)": (await layers(ME, "put_index", [auto.uid], { base_created_at: toTable.updated_at, auto_seed_max_zoom: null })).status,
        "creating a table layer with it -> 400": await layers(ME, "post_index", [], {
            name: "x", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" }, auto_seed_max_zoom: 3,
        }),
        "out of range (25) -> 400": await layers(ME, "post_index", [], {
            name: "x", source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees", geom_column: 1 }, auto_seed_max_zoom: 25,
        }),
        "not an integer -> 400": await layers(ME, "put_index", [autoDup.uid], { base_created_at: autoDup.updated_at, auto_seed_max_zoom: 1.5 }),
        "true -> 400": await layers(ME, "put_index", [autoDup.uid], { base_created_at: autoDup.updated_at, auto_seed_max_zoom: true }),
    }

    // ---- 9. PMTiles auto re-export ----
    const autoPm = remember(await layers(ME, "post_index", [], {
        name: "Auto export", source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees", geom_column: 1 },
    }))
    const pmProps = async (uid = autoPm.uid) => (await admin.query(
        `SELECT properties->'auto_pmtiles' AS v FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [uid])).rows[0]?.v ?? null
    const pmSent = (from: number) => sentSince(from).map((x: any) => ({ method: x.method, body: x.body && Object.keys(x.body).length <= 2 ? x.body : {
        auto_pmtiles: x.body.auto_pmtiles, bump_cache_buster: x.body.bump_cache_buster,
    } }))
    n = sent.length
    const userCreate = await layers(ME, "post_index", [], {
        name: "x", source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees", geom_column: 1 }, auto_pmtiles: { max_zoom: 10 },
    })
    const userCreateSent = pmSent(n)
    const userSet = await layers(ME, "put_index", [autoPm.uid], { base_created_at: autoPm.updated_at, auto_pmtiles: { max_zoom: 10 } })
    n = sent.length
    const adminSet = await layers(ADMIN, "put_index", [autoPm.uid], { base_created_at: autoPm.updated_at, auto_pmtiles: { max_zoom: 10 } })
    const adminSetSent = pmSent(n)
    const savedAdminSet = await pmProps()
    n = sent.length
    const pmSame = await layers(ADMIN, "put_index", [autoPm.uid], { base_created_at: adminSet.updated_at, auto_pmtiles: { max_zoom: 10, destination: null } })
    const pmSameSent = pmSent(n)
    const at = () => ({ base_created_at: pmLatest.updated_at })
    let pmLatest: any = pmSame
    const dests = {
        "download -> 400": await layers(ADMIN, "put_index", [autoPm.uid], { ...at(), auto_pmtiles: { max_zoom: 10, destination: "dl" } }),
        "not registered -> 400": await layers(ADMIN, "put_index", [autoPm.uid], { ...at(), auto_pmtiles: { max_zoom: 10, destination: "nope" } }),
        "not allowed by access -> 403": await layers(ADMIN, "put_index", [autoPm.uid], { ...at(), auto_pmtiles: { max_zoom: 10, destination: "locked" } }),
    }
    n = sent.length
    pmLatest = await layers(ADMIN, "put_index", [autoPm.uid], { ...at(), auto_pmtiles: { max_zoom: 12, destination: "pub_dir" } })
    const toDirSent = pmSent(n)
    const toDir = pmLatest
    n = sent.length
    pmLatest = await layers(ME, "put_index", [autoPm.uid], { ...at(), name: "Auto export (name only)" })
    const renamedPm = pmLatest
    const renamedPmSent = pmSent(n)
    n = sent.length
    pmLatest = await layers(ADMIN, "put_index", [autoPm.uid], {
        ...at(), source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees WHERE id <= 5", geom_column: 1 },
    })
    const pmSwapSent = pmSent(n)
    // With auto export still attached, an owner without the export privilege replaces the SQL -> 403 (nothing is sent). It can be saved together with turning it off (after "turning it off ..." below).
    n = sent.length
    const userSwap = await layers(ME, "put_index", [autoPm.uid], {
        ...at(), source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees WHERE id <= 4", geom_column: 1 },
    })
    const userSwapSent = pmSent(n)
    const userResave = await layers(ME, "put_index", [autoPm.uid], { ...at(), resave_role: true })
    const emptyDest = await layers(ADMIN, "put_index", [autoPm.uid], { ...at(), auto_pmtiles: { max_zoom: 3, destination: "" } })
    n = sent.length
    pmLatest = await layers(ME, "put_index", [autoPm.uid], {
        ...at(), auto_pmtiles: null, source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees WHERE id <= 4", geom_column: 1 },
    })
    const userSwapOff = { status: pmLatest.status, setting: pmLatest.auto_pmtiles?.setting ?? null, sent: pmSent(n) }
    pmLatest = await layers(ADMIN, "put_index", [autoPm.uid], { ...at(), auto_pmtiles: { max_zoom: 12, destination: "pub_dir" } })
    const pmDup = remember(await layers(ME, "post_index", [autoPm.uid, "duplicate"], {}))
    n = sent.length
    pmLatest = await layers(ME, "put_index", [autoPm.uid], { ...at(), auto_pmtiles: null })
    const userOff = pmLatest
    const userOffSent = pmSent(n)
    const savedPmOff = await pmProps()
    pmLatest = await layers(ADMIN, "put_index", [autoPm.uid], { ...at(), auto_pmtiles: { max_zoom: 6 } })
    n = sent.length
    pmLatest = await layers(ME, "put_index", [autoPm.uid], { ...at(), source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" } })
    const pmToTable = pmLatest
    const pmToTableSent = pmSent(n)
    result["15 automatic PMTiles re-export"] = {
        "right after creation (off)": mask({ status: autoPm.status, auto_pmtiles: autoPm.auto_pmtiles }),
        "table layer is null": trees.auto_pmtiles ?? null,
        "a user without export permission creates with it -> 403 (nothing sent)": { response: userCreate, sent: userCreateSent },
        "a user without export permission sets it -> 403": userSet,
        "admin sets it": { response: mask({ status: adminSet.status, auto_pmtiles: adminSet.auto_pmtiles }), sent: adminSetSent, saved: savedAdminSet },
        "same value sends nothing": { status: pmSame.status, sent: pmSameSent },
        "destination": dests,
        "change the destination (dir)": { auto_pmtiles: toDir.auto_pmtiles?.setting, sent: toDirSent },
        "a name-only update by an owner without permission keeps the value (not checked)": { status: renamedPm.status, setting: renamedPm.auto_pmtiles?.setting, sent: renamedPmSent },
        "a SQL swap also sends the saved value (with bump)": pmSwapSent,
        "still set, an owner without permission swaps the SQL -> 403 (nothing sent)": { response: userSwap, sent: userSwapSent },
        "still set, an owner without permission re-records the role -> 403": userResave,
        "the SQL can be swapped together with turning it off": userSwapOff,
        "empty destination string -> 400": emptyDest,
        "a copy does not carry it over": pmDup.auto_pmtiles?.setting ?? null,
        "turning it off needs no permission": { status: userOff.status, setting: userOff.auto_pmtiles?.setting ?? null, sent: userOffSent, saved: savedPmOff },
        "switching to a table clears it": { auto_pmtiles: pmToTable.auto_pmtiles ?? null, sent: pmToTableSent, saved: await pmProps() },
        "setting it on a table layer -> 400": await layers(ADMIN, "put_index", [autoPm.uid], { ...at(), auto_pmtiles: { max_zoom: 3 } }),
        "out of range (25) -> 400": await layers(ADMIN, "put_index", [pmDup.uid], { base_created_at: pmDup.updated_at, auto_pmtiles: { max_zoom: 25 } }),
        "unknown key -> 400": await layers(ADMIN, "put_index", [pmDup.uid], { base_created_at: pmDup.updated_at, auto_pmtiles: { max_zoom: 3, min_zoom: 1 } }),
        "destination is not a string -> 400": await layers(ADMIN, "put_index", [pmDup.uid], { base_created_at: pmDup.updated_at, auto_pmtiles: { max_zoom: 3, destination: 1 } }),
        "a bare number -> 400": await layers(ADMIN, "put_index", [pmDup.uid], { base_created_at: pmDup.updated_at, auto_pmtiles: 3 }),
    }

    // ---- 10. how to simplify (keep collapsed shapes, include margins in the filter: case A) ----
    const simplifyProps = async (uid: string) => (await admin.query(
        `SELECT properties->'simplify' AS v FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [uid])).rows[0]?.v ?? null
    const simplifySent = (from: number) => sentSince(from).map((x: any) => ({
        method: x.method, simplify: x.body?.simplify, sql: x.body && "sql" in x.body, bump_cache_buster: x.body?.bump_cache_buster,
    }))
    n = sent.length
    const cov = remember(await layers(ME, "post_index", [], {
        name: "Tiling", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" }, simplify: "coverage",
    }))
    const covCreateSent = simplifySent(n)
    const covSaved = await simplifyProps(cov.uid)
    n = sent.length
    const covSame = await layers(ME, "put_index", [cov.uid], { base_created_at: cov.updated_at, simplify: "coverage" })
    const covSameSent = simplifySent(n)
    n = sent.length
    const covRenamed = await layers(ME, "put_index", [cov.uid], { base_created_at: cov.updated_at, name: "Tiling (name only)" })
    const covRenamedSent = simplifySent(n)
    const covDup = remember(await layers(ME, "post_index", [cov.uid, "duplicate"], {}))
    n = sent.length
    const covOff = await layers(ME, "put_index", [cov.uid], { base_created_at: covRenamed.updated_at, simplify: null })
    const covOffSent = simplifySent(n)
    const covOffSaved = await simplifyProps(cov.uid)
    n = sent.length
    const covOn = await layers(ME, "put_index", [cov.uid], { base_created_at: covOff.updated_at, simplify: "coverage" })
    const covOnSent = simplifySent(n)
    n = sent.length
    const covToQuery = await layers(ME, "put_index", [cov.uid], {
        base_created_at: covOn.updated_at, source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees", geom_column: 1 },
    })
    const covToQuerySent = simplifySent(n)
    const plain = remember(await layers(ME, "post_index", [], {
        name: "Default", source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees", geom_column: 1 },
    }))
    result["16 simplification mode"] = {
        "create with coverage (table layer)": { status: cov.status, simplify: cov.simplify, tile_url: mask(cov.tile_url), sent: covCreateSent, saved: covSaved },
        "create with the default": plain.simplify,
        "same value sends nothing": { status: covSame.status, sent: covSameSent },
        "a name-only update keeps the value (nothing sent)": { simplify: covRenamed.simplify, sent: covRenamedSent },
        "a copy carries it over": covDup.simplify,
        "back to the default (settings only sent; cache_buster goes up)": { simplify: covOff.simplify, tile_url: mask(covOff.tile_url), sent: covOffSent, saved: covOffSaved },
        "back to coverage": { simplify: covOn.simplify, tile_url: mask(covOn.tile_url), sent: covOnSent },
        "kept when switching to a query (sent along with the data swap)": { simplify: covToQuery.simplify, sent: covToQuerySent, saved: await simplifyProps(cov.uid) },
        "unknown value -> 400": await layers(ME, "put_index", [cov.uid], { base_created_at: covToQuery.updated_at, simplify: "nope" }),
        "unknown value on create -> 400": await layers(ME, "post_index", [], {
            name: "x", source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees", geom_column: 1 }, simplify: true,
        }),
    }

    // ---- 11. zoom simplification display ----
    const overviewSent = (from: number) => sent.slice(from).map((x: any) => mask({
        method: x.method, path: x.path, layer_id: x.body?.layer_id, cache_mode: x.body?.cache_mode, mode: x.body?.mode, tags: x.body?.tags,
        bump_cache_buster: x.body?.bump_cache_buster, overview: x.body?.overview,
    }))
    /** Runs the SQL of a stage (the -ov row of the POST / PATCH sent) as superuser and looks at the columns and row count */
    const runOverview = async (from: number) => Promise.all(sent.slice(from).filter(x => x.body?.sql && /-ov\d$/.test(x.path + (x.body?.layer_id ?? ""))).map(runSql))
    const ovState = (l: any) => ({ status: l.status, overview: mask(l.overview) })
    n = sent.length
    const ovOn = remember(await layers(ME, "post_index", [], {
        name: "Tier on (table, with filter)", overview: "on",
        source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom", filter: [{ column: "id", op: "le", value: "10" }] },
    }))
    const ovOnSent = overviewSent(n)
    const ovOnRun = await runOverview(n)
    n = sent.length
    const ovQuery = remember(await layers(ME, "post_index", [], {
        name: "Tier auto (query, many rows)", source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees -- big", geom_column: 1 },
    }))
    const ovQuerySent = overviewSent(n)
    const ovQueryRun = await runOverview(n)
    n = sent.length
    const ovAutoSmall = remember(await layers(ME, "post_index", [], {
        name: "Tier auto (few rows)", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" },
    }))
    const ovAutoSmallSent = overviewSent(n)
    n = sent.length
    const ovSwap = await layers(ME, "put_index", [ovOn.uid], {
        base_created_at: ovOn.updated_at, source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom", filter: [{ column: "id", op: "le", value: "5" }] },
    })
    const ovSwapSent = overviewSent(n)
    n = sent.length
    const ovOff = await layers(ME, "put_index", [ovOn.uid], { base_created_at: ovSwap.updated_at, overview: "off" })
    const ovOffSent = overviewSent(n)
    const ovOffSaved = (await admin.query(`SELECT properties->'overview' AS v FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [ovOn.uid])).rows[0]?.v ?? null
    n = sent.length
    const ovBackOn = await layers(ME, "put_index", [ovOn.uid], { base_created_at: ovOff.updated_at, overview: "on" })
    const ovBackOnSent = overviewSent(n)
    n = sent.length
    const ovAuto = await layers(ME, "put_index", [ovAutoSmall.uid], { base_created_at: ovAutoSmall.updated_at, overview: null })
    const ovAutoSent = overviewSent(n)
    n = sent.length
    const ovDup = remember(await layers(ME, "post_index", [ovOn.uid, "duplicate"], {}))
    const ovDupSent = overviewSent(n)
    n = sent.length
    const ovDeleted = await layers(ME, "delete_index", [ovDup.uid])
    const ovDeletedSent = overviewSent(n)
    // At startup, create the stages of layers that need one but have none. Call it after removing the stage from the stub.
    const { BackfillSavedLayerOverviews } = await import("@src/service/layers")
    const ovBack = remember(await layers(ME, "post_index", [], {
        name: "Tier built at startup (query, estimated 60k rows)", source: { kind: "query", sql: "SELECT id, geom FROM golden_ly.trees WHERE id <= 8 -- big", geom_column: 1 },
    }))
    for (const id of [`${ovBack.uid}-ov0`, `${ovBack.uid}-ov1`, `${ovOn.uid}-ov0`, `${ovOn.uid}-ov1`]) { tiles.delete(id) }
    n = sent.length
    await BackfillSavedLayerOverviews()
    await settle()
    const backfillSent = overviewSent(n)
    n = sent.length
    await BackfillSavedLayerOverviews()
    await settle()
    const backfillAgainSent = overviewSent(n)
    const backfilled = (await layers(ME, "get_index", [ovBack.uid])).overview
    result["17 zoom simplification tiers"] = {
        "build at startup (two layers that need a tier but have none: an auto query estimated at 60k rows, and an on table)": { sent: backfillSent, overview: mask(backfilled) },
        "build at startup, second time (already exist, nothing sent)": backfillAgainSent,
        "create with on (table, with filter)": { ...ovState(ovOn), sent: ovOnSent, sql: ovOnRun },
        "create with auto (query, estimated 60k rows)": { ...ovState(ovQuery), sent: ovQuerySent, sql: ovQueryRun },
        "create with auto (few rows = no tier, nothing sent)": { ...ovState(ovAutoSmall), sent: ovAutoSmallSent },
        "swap the data (tier is rebuilt too)": { ...ovState(ovSwap), sent: ovSwapSent },
        "turn off (tier is removed)": { ...ovState(ovOff), sent: ovOffSent, saved: ovOffSaved },
        "back on (built from the saved source)": { ...ovState(ovBackOn), sent: ovBackOnSent },
        "back to auto (no tier, nothing sent)": { ...ovState(ovAuto), sent: ovAutoSent },
        "a copy carries it over": { ...ovState(ovDup), sent: ovDupSent },
        "deleting also removes the tier": { status: ovDeleted.status ?? 200, sent: ovDeletedSent },
        "unknown value -> 400": await layers(ME, "put_index", [ovOn.uid], { base_created_at: ovBackOn.updated_at, overview: "auto" }),
        "unknown value on create -> 400": await layers(ME, "post_index", [], {
            name: "x", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" }, overview: true,
        }),
    }

    // ---- 6. no tile-server settings ----
    const url = process.env.TILE_SERVER_INTERNAL_URL
    delete process.env.TILE_SERVER_INTERNAL_URL
    result["12 no tile-server"] = {
        "create -> 503": await layers(ME, "post_index", [], { name: "x", source: { kind: "table", table_uid: uidOf("golden_ly.trees"), geom_column: "geom" } }),
        "read -> URL without ?v=": mask((await layers(ME, "get_index", [filtered.uid])).tile_url),
    }
    process.env.TILE_SERVER_INTERNAL_URL = url

    // ---- 18. ranges across the antimeridian (created last so earlier layer numbers do not change) ----
    // A point across the antimeridian (Aleutian-like) -> 2 boxes. Points near both longitude 0 and +-180 -> shifting does not narrow it, so one original box.
    const crossing = remember(await layers(ME, "post_index", [], { name: "Crossing", source: { kind: "query", geom_column: 1,
        sql: "SELECT g AS id, ST_SetSRID(ST_MakePoint(CASE WHEN g % 2 = 0 THEN 172 + g ELSE -179 + g END, 52 + g * 0.1), 4326) AS geom FROM generate_series(1, 6) g" } }))
    const world = remember(await layers(ME, "post_index", [], { name: "Whole world", source: { kind: "query", geom_column: 1,
        sql: "SELECT g AS id, ST_SetSRID(ST_MakePoint((ARRAY[-179, -90, -1, 1, 90, 179])[g], 0), 4326) AS geom FROM generate_series(1, 6) g" } }))
    result["18 initial view extent crossing the antimeridian"] = {
        "query (crossing the antimeridian -> 2 boxes)": round(await layers(ME, "get_index", [crossing.uid, "extent"])),
        "query (near both longitude 0 and +-180 -> 1 box)": round(await layers(ME, "get_index", [world.uid, "extent"])),
    }

    // ---- 19. from the map drawer (created last so earlier layer numbers do not change) ----
    const BLUE = { type: "kazamap", style: { version: 1, layers: [{ id: "pt", type: "circle", color: "#0000ff", radius: 3 }] } }
    const styledDup = remember(await layers(ME, "post_index", [crossing.uid, "duplicate"], { name: "With a fixed style", style: BLUE }))
    // Maps go directly into maps (counted for anyone's maps; deleted maps are not counted)
    const mapRow = (uid: string, owner: string, layerUids: string[], deleted = false) => admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.maps (uid, created_user_uid, deleted_at, name, layers) VALUES ($1, $2, ${deleted ? "clock_timestamp()" : "NULL"}, $4, $3)`,
        [uid, owner, JSON.stringify(layerUids.map(layer_uid => ({ layer_uid, visible: true, opacity: 1 }))), uid])
    await mapRow("MAP-USED-000000001", TEST_USER_UID, [crossing.uid, world.uid])
    await mapRow("MAP-USED-000000002", OTHER_USER_UID, [crossing.uid])
    await mapRow("MAP-USED-000000003", TEST_USER_UID, [crossing.uid])
    await mapRow("MAP-USED-000000003", TEST_USER_UID, [crossing.uid], true)
    result["19 from the map drawer"] = {
        "duplicate with a style passed": mask({ status: styledDup.status, name: styledDup.name, style: styledDup.style, color: styledDup.color }),
        "duplicate with a style that fails validation -> 400": await layers(ME, "post_index", [crossing.uid, "duplicate"], { style: { type: "kazamap", style: { version: 1, layers: [{ id: "a", type: "circle", radius: "big" }] } } }),
        "used_in_maps (counts other users' maps too; deleted maps are not counted)": (await layers(ME, "get_index", [crossing.uid])).used_in_maps,
        "used_in_maps (one)": (await layers(ME, "get_index", [world.uid])).used_in_maps,
        "used_in_maps (none)": (await layers(ME, "get_index", [styledDup.uid])).used_in_maps,
        "not in the list": ((await layers(ME, "get_index", [])).rows as any[]).some(l => "used_in_maps" in l),
    }

    // ---- 20. maps that hold this layer (added to the maps of case 19) ----
    const styledMap = (uid: string, owner: string, name: string, layerUid: string, style: unknown) => admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.maps (uid, created_user_uid, name, layers) VALUES ($1, $2, $3, $4)`,
        [uid, owner, name, JSON.stringify([{ layer_uid: layerUid, visible: true, opacity: 1, style }])])
    const crossingStyle = (await layers(ME, "get_index", [crossing.uid])).style
    await styledMap("MAP-USED-000000004", TEST_USER_UID, "Own map (this map's style)", crossing.uid, BLUE)
    await styledMap("MAP-USED-000000005", TEST_USER_UID, "Own map (same value as the layer)", crossing.uid, crossingStyle)
    await styledMap("MAP-USED-000000006", OTHER_USER_UID, "Other's map (this map's style)", crossing.uid, BLUE)
    await styledMap("MAP-USED-000000007", TEST_USER_UID, "Own map (style is null)", crossing.uid, null)
    result["20 maps that contain this layer"] = {
        "owner (own maps by name, most recently updated first; other users' maps as a count only; deleted maps not counted)": await layers(ME, "get_index", [crossing.uid, "maps"]),
        "one item": await layers(ME, "get_index", [world.uid, "maps"]),
        "none": await layers(ME, "get_index", [styledDup.uid, "maps"]),
        "admin (no own maps; everything is a count of other users' maps)": await layers(ADMIN, "get_index", [crossing.uid, "maps"]),
        "not the owner -> 403 not_owner": await layers(OTHER, "get_index", [crossing.uid, "maps"]),
        "no such layer -> 404": await layers(ME, "get_index", ["NO-SUCH-LAYER-00001", "maps"]),
        "extra path segments -> 404": await layers(ME, "get_index", [crossing.uid, "maps", "x"]),
        "matches the used_in_maps count": (await layers(ME, "get_index", [crossing.uid])).used_in_maps,
    }
} finally {
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps`).catch(() => undefined)
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info, ${SYSTEM_SCHEMA}.map_layers`).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
