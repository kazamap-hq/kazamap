// Golden test for the columns carried in the tiles of a saved layer (Layer.tile_columns).
//   POST /layers (accepts tile_columns; a name not in the data result gives 400; a malformed shape gives 400); duplicate copies it
//   PUT  /layers/:uid (a settings-only PATCH sends columns and the point columns of area labels; a name not in the result gives 400; null means all columns; the same value adds no version;
//        sharing for editing gives 403 not_editable; if source table columns are renamed and rebuilt, vanished columns are dropped silently; when changing the SQL, a sent name that does not exist gives 400)
//   columns sent to tile-server: the table layer key (__kazamap_key) is always added; not for query layers; null stays null
//   the point columns of area labels (label_columns) exist only inside tile_columns
//   tile_columns (columns anyone can read) of GET and PUT /layers/:uid/share/public and /maps/:uid/share/public
//
// Creates and scans schema golden_ltc in the verification DB (kazamap_golden). tile-server is a stub (the same shape as the layers.ts golden, plus copying columns and label_columns
// to the row). Results are compared with layer_tile_columns.golden.json.
//
//   cd api && npx tsx test/golden/layer_tile_columns.ts

import "ansuko/plugins/prototype"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "layer_tile_columns.golden.json")
const EDITOR_USER_UID = "GOLD-LTC-EDITOR-01"

setupConfig({ tile_server_endpoint: "/tiles", sql_access: "user", role_check_cache_sec: 0 })

// ---- tile-server stub ----
type Sent = { method: string, path: string, body: Record<string, any> | null }
const sent: Sent[] = []
const tiles = new Map<string, Record<string, any>>()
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
        if (req.method === "GET" && url.pathname === "/destinations") { return send(200, { result: true, rows: [] }) }
        sent.push({ method: req.method!, path: url.pathname, body: data })
        const m = url.pathname.match(/^\/layers\/([^/]+)$/)
        // Copy the sent columns and label_columns to the row (a settings-only PATCH that changes them raises cache_buster, same as tile-server)
        const copy = (row: Record<string, any>) => {
            let changed = false
            for (const k of ["columns", "label_columns"]) {
                if (!(k in (data ?? {}))) { continue }
                changed ||= JSON.stringify(row[k] ?? null) !== JSON.stringify(data[k] ?? null)
                row[k] = data[k] ?? null
            }
            if (changed && req.method === "PATCH" && !("sql" in data)) { row.cache_buster = String(Number(row.cache_buster) + 1) }
            return row
        }
        if (req.method === "POST" && url.pathname === "/layers") {
            if (tiles.has(data.layer_id)) { return send(409, { result: false, reason: "layer_id_already_exists", detail: tiles.get(data.layer_id) }) }
            const row = copy({ layer_id: data.layer_id, cache_buster: "0", srid: 4326, tile_url_template: `/tiles/${data.layer_id}/{z}/{x}/{y}.pbf` })
            tiles.set(data.layer_id, row)
            return send(201, { result: true, rows: [row] })
        }
        if (req.method === "PATCH" && m) {
            const row = tiles.get(decodeURIComponent(m[1]))
            if (!row) { return send(404, { result: false, reason: "not_found" }) }
            if (data.bump_cache_buster) { row.cache_buster = String(Number(row.cache_buster) + 1) }
            return send(200, { result: true, rows: [copy(row)] })
        }
        if (req.method === "DELETE" && m) {
            tiles.delete(decodeURIComponent(m[1]))
            return send(200, { result: true, rows: [] })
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

const ROLES = ["golden_ltc_owner"]

const CLEANUP_SQL = `DROP SCHEMA IF EXISTS golden_ltc CASCADE;`

const SETUP_SQL = `
CREATE SCHEMA golden_ltc AUTHORIZATION golden_ltc_owner;
GRANT USAGE ON SCHEMA golden_ltc TO kazamap_app;
SET ROLE golden_ltc_owner;
CREATE TABLE golden_ltc.parcels (id int PRIMARY KEY, name text, owner text, area real, geom geometry(Polygon, 4326));
INSERT INTO golden_ltc.parcels VALUES (1, 'a', 'o1', 1.5, 'SRID=4326;POLYGON((139 35,139.01 35,139.01 35.01,139 35))');
-- rename a column after a scan (a column that vanished is dropped on rebuild)
CREATE TABLE golden_ltc.moving (id int PRIMARY KEY, name text, owner text, geom geometry(Polygon, 4326));
GRANT SELECT ON ALL TABLES IN SCHEMA golden_ltc TO kazamap_app;
RESET ROLE;
TRUNCATE ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.shares, ${SYSTEM_SCHEMA}.users;
`

type Body = Record<string, unknown>
type Who = { uid: string, pgRole: string | null, role: string }
const ME: Who = { uid: TEST_USER_UID, pgRole: null, role: "user" }
const EDITOR: Who = { uid: EDITOR_USER_UID, pgRole: null, role: "user" }

/** A save resends the raster style in the background (WatchRasterOverview). Waits for it so that the PATCH is recorded with the operation that caused it */
const settle = async () => {
    const end = Date.now() + 5_000
    while (WatchingRasterOverviews() > 0) {
        if (Date.now() > end) { throw new Error("the raster style resend did not finish") }
        await new Promise(res => setTimeout(res, 5))
    }
}

const callAs = async (who: Who, service: string, method: string, routePath: string[], data?: Body) => {
    const res = await RunService(Services[service][method], { path: routePath, queryString: {}, data }, { userInfo: { user: who } })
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

let tableUids = new Map<string, string>()
const scan = async () => {
    const r = await callAs(ME, "tables", "post_scan", [])
    if (r.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(r)}`) }
    tableUids = new Map((await admin.query(`
        SELECT table_name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_ltc'`)).rows.map(r => [r.table_name, r.uid]))
}
const tableUid = (name: string) => tableUids.get(name)!

// Hide values that change per run
const ids: string[] = []
const mask = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null, (_k, x) => {
    if (typeof x !== "string") { return x }
    let s = x
    ids.forEach((u, i) => { s = s.split(u).join(`<id${i + 1}>`) })
    for (const [name, uid] of tableUids) { s = s.split(uid).join(`<${name}>`) }
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { return "<time>" }
    return s.replace(TEST_USER_UID, "<me>").replace(EDITOR_USER_UID, "<editor>")
}))
const remember = (r: any) => {
    if (r.status === 200 && typeof r.uid === "string" && !ids.includes(r.uid)) { ids.push(r.uid) }
    return r
}
/** What this golden looks at of what was sent (columns, label_columns, and whether it is a rebuild or settings only) */
const sentSince = (n: number) => mask(sent.slice(n).map(s => ({
    method: s.method, path: s.path, rebuild: !!s.body && "sql" in s.body,
    ...(s.body && "columns" in s.body ? { columns: s.body.columns } : {}),
    ...(s.body && "label_columns" in s.body ? { label_columns: s.body.label_columns } : {}),
})))
/** What this golden looks at of the Layer response */
const pick = (r: any) => r.status === 200
    ? { status: 200, tile_columns: r.tile_columns, label_columns: r.label_columns, tile_url: mask(r.tile_url), key_property: r.key_property }
    : r
const versions = async (uid: string) => Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.map_layers WHERE uid = $1`, [uid])).rows[0].count)
const stored = async (uid: string) => (await admin.query(`SELECT properties->'tile_columns' AS c FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [uid])).rows[0]?.c ?? null
const fresh = async (uid: string) => layers(ME, "get_index", [uid]) as Promise<any>

// Area labels (symbols that do not follow a line) become the point columns of area labels (label_columns)
const LABEL_STYLE = {
    type: "kazamap",
    style: {
        version: 1,
        layers: [
            { id: "fill", type: "fill", "fill-color": "#3366ff" },
            { id: "label", type: "symbol", "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"] },
        ],
    },
}
const TABLE_SRC = (name: string) => ({ kind: "table", table_uid: tableUid(name), geom_column: "geom" })

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    for (const [uid, name] of [[TEST_USER_UID, "Me Tester"], [EDITOR_USER_UID, "Editor"]]) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role) VALUES ($1, 'password', $2, $3, $4, 'user')`,
            [uid, `${uid}@example.com`, `${uid}@example.com`, name])
    }
    await scan()

    // ---- 00. create ----
    let n = sent.length
    const all = remember(await layers(ME, "post_index", [], { name: "All columns", source: TABLE_SRC("parcels"), style: LABEL_STYLE }))
    const allSent = sentSince(n)
    n = sent.length
    const narrow = remember(await layers(ME, "post_index", [], {
        name: "Narrow", source: TABLE_SRC("parcels"), style: LABEL_STYLE, tile_columns: ["owner", "name", "owner"],
    }))
    const narrowSent = sentSince(n)
    n = sent.length
    const nolabel = remember(await layers(ME, "post_index", [], { name: "Drop label column", source: TABLE_SRC("parcels"), style: LABEL_STYLE, tile_columns: ["area"] }))
    const nolabelSent = sentSince(n)
    n = sent.length
    const empty = remember(await layers(ME, "post_index", [], { name: "No attributes", source: TABLE_SRC("parcels"), tile_columns: [] }))
    const emptySent = sentSince(n)
    n = sent.length
    const query = remember(await layers(ME, "post_index", [], {
        name: "Query", source: { kind: "query", sql: "SELECT id, name, owner, geom FROM golden_ltc.parcels", geom_column: 3 }, tile_columns: ["name"],
    }))
    const querySent = sentSince(n)
    n = sent.length
    result["00 create"] = {
        "omitted (all columns; columns is null)": { layer: pick(all), sent: allSent },
        "narrow (order normalized, duplicates removed; the key is added when sent; the label point is name)": { layer: pick(narrow), sent: narrowSent },
        "drop the label column (name) (the label point column is null)": { layer: pick(nolabel), sent: nolabelSent },
        "empty array (no attributes; only the key is sent)": { layer: pick(empty), sent: emptySent },
        "query layer (the key is not added)": { layer: pick(query), sent: querySent },
        "name not in the result -> 400": await layers(ME, "post_index", [], { name: "x", source: TABLE_SRC("parcels"), tile_columns: ["name", "nope"] }),
        "name of a geometry column -> 400 (geometry columns are not written)": await layers(ME, "post_index", [], { name: "x", source: TABLE_SRC("parcels"), tile_columns: ["geom"] }),
        "name of the key -> 400 (the key is not written)": await layers(ME, "post_index", [], { name: "x", source: TABLE_SRC("parcels"), tile_columns: ["__kazamap_key"] }),
        "wrong shape (not a string) -> 400": await layers(ME, "post_index", [], { name: "x", source: TABLE_SRC("parcels"), tile_columns: ["name", 1] }),
        "wrong shape (empty name) -> 400": await layers(ME, "post_index", [], { name: "x", source: TABLE_SRC("parcels"), tile_columns: [""] }),
        "wrong shape (not an array) -> 400": await layers(ME, "post_index", [], { name: "x", source: TABLE_SRC("parcels"), tile_columns: "name" }),
        "nothing is sent to tile-server on a 400": sentSince(n),
        "map_layers properties.tile_columns": {
            "All columns": await stored(all.uid), "Narrow": await stored(narrow.uid), "No attributes": await stored(empty.uid),
        },
    }

    // ---- 01. settings-only PATCH ----
    let cur = await fresh(all.uid)
    let v = await versions(all.uid)
    n = sent.length
    const toNarrow = await layers(ME, "put_index", [all.uid], { base_created_at: cur.updated_at, tile_columns: ["name", "id"] })
    const toNarrowSent = sentSince(n)
    cur = await fresh(all.uid)
    n = sent.length
    const same = await layers(ME, "put_index", [all.uid], { base_created_at: cur.updated_at, tile_columns: ["id", "name"] })
    const sameSent = sentSince(n)
    n = sent.length
    const unknown = await layers(ME, "put_index", [all.uid], { base_created_at: cur.updated_at, tile_columns: ["id", "nope"] })
    const bad = await layers(ME, "put_index", [all.uid], { base_created_at: cur.updated_at, tile_columns: [1] })
    const badSent = sentSince(n)
    n = sent.length
    const dropLabel = await layers(ME, "put_index", [all.uid], { base_created_at: cur.updated_at, tile_columns: ["id"] })
    const dropLabelSent = sentSince(n)
    cur = await fresh(all.uid)
    n = sent.length
    const back = await layers(ME, "put_index", [all.uid], { base_created_at: cur.updated_at, tile_columns: null })
    const backSent = sentSince(n)
    result["01 settings-only PATCH"] = {
        "all columns -> id, name (no rebuild; columns, the label point column and style are sent; cache_buster goes up)": { layer: pick(toNarrow), sent: toNarrowSent },
        "same value (only the order differs) -> no version added, nothing sent": { layer: pick(same), sent: sameSent },
        "name not in the result -> 400": unknown,
        "wrong shape -> 400": bad,
        "nothing is sent on a 400": badSent,
        "drop the label column (name) (the label point column is null)": { layer: pick(dropLabel), sent: dropLabelSent },
        "back to all columns with null": { layer: pick(back), sent: backSent },
        "version count (changed 3 times)": (await versions(all.uid)) - v,
    }

    // ---- 02. sharing for editing cannot change it ----
    await layers(ME, "put_index", [narrow.uid, "share"], { users: [{ user_uid: EDITOR_USER_UID, access: "edit" }] })
    cur = await fresh(narrow.uid)
    result["02 edit sharing"] = {
        "tile_columns -> 403 not_editable": await layers(EDITOR, "put_index", [narrow.uid], { base_created_at: cur.updated_at, tile_columns: null }),
        "the name can be fixed (tile_columns unchanged)": pick(await layers(EDITOR, "put_index", [narrow.uid], { base_created_at: cur.updated_at, name: "narrow (fixed)" })),
    }

    // ---- 03. replacing the data ----
    const moving = remember(await layers(ME, "post_index", [], { name: "column rename", source: TABLE_SRC("moving"), tile_columns: ["owner", "name"] }))
    await admin.query(`ALTER TABLE golden_ltc.moving RENAME COLUMN owner TO holder`)
    await scan()
    cur = await fresh(moving.uid)
    const statusBefore = cur.table?.status
    n = sent.length
    const renamed = await layers(ME, "put_index", [moving.uid], { base_created_at: cur.updated_at, name: "column renamed" })
    const renamedSent = sentSince(n)
    cur = await fresh(query.uid)
    n = sent.length
    const sqlBad = await layers(ME, "put_index", [query.uid], {
        base_created_at: cur.updated_at, source: { kind: "query", sql: "SELECT id, owner, geom FROM golden_ltc.parcels", geom_column: 2 }, tile_columns: ["name"],
    })
    const sqlBadSent = sentSince(n)
    n = sent.length
    const sqlDrop = await layers(ME, "put_index", [query.uid], {
        base_created_at: cur.updated_at, source: { kind: "query", sql: "SELECT id, owner, geom FROM golden_ltc.parcels", geom_column: 2 },
    })
    const sqlDropSent = sentSince(n)
    result["03 data swap"] = {
        "the source table's column is renamed and the layer is rebuilt (owner silently drops out)": { "table.status (before)": statusBefore, layer: pick(renamed), sent: renamedSent },
        "a name sent with a SQL change is not in the result -> 400, nothing sent": { res: sqlBad, sent: sqlBadSent },
        "a SQL change removes a recorded column (name) -> silently dropped (empty array)": { layer: pick(sqlDrop), sent: sqlDropSent },
    }

    // ---- 04. duplicate copies it ----
    n = sent.length
    const dup = remember(await layers(ME, "post_index", [narrow.uid, "duplicate"], {}))
    result["04 duplicate"] = { layer: pick(dup), sent: sentSince(n) }

    // ---- 05. state of the public link (columns anyone can read) ----
    const mapRes = remember(await callAs(ME, "maps", "post_index", [], {
        name: "Public map", layers: [narrow.uid, all.uid, query.uid].map(layer_uid => ({ layer_uid, visible: true, opacity: 1 })),
    }))
    const layerState = await layers(ME, "get_index", [all.uid, "share", "public"]) as any
    const layerPut = await layers(ME, "put_index", [narrow.uid, "share", "public"], { op: "enable" }) as any
    const mapState = await callAs(ME, "maps", "get_index", [mapRes.uid, "share", "public"]) as any
    const mapPut = await callAs(ME, "maps", "put_index", [mapRes.uid, "share", "public"], { op: "disable" }) as any
    result["05 state of the public link"] = {
        "layer, no link (all columns are checked with the owner's privileges)": mask(layerState.tile_columns),
        "layer, create (narrowed columns)": { token: !!layerPut.token, tile_columns: mask(layerPut.tile_columns) },
        "map (in the placed order)": mask(mapState.tile_columns),
        "map, stop": mask(mapPut.tile_columns),
    }
} finally {
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.shares`).catch(() => undefined)
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.users`).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
