// Golden test for maps.
//   GET    /maps, /maps/:uid (missing for layers that cannot be seen)
//   POST   /maps, /maps/:uid/duplicate
//   PUT    /maps/:uid (order, visibility, name, extent, optimistic lock, concurrent saves, no version added when nothing changes)
//   DELETE /maps/:uid
//   style of an item (the map-specific style)
//   list marker (symbols: a summary of the legend symbols of up to 3 visible layers at the front)
//
// Uses the verification DB (kazamap_golden). Layers placed on a map go directly into map_layers (tile-server is not used).
// Results are compared with maps.golden.json.
//
//   cd api && npm run test:golden

import "ansuko/plugins/prototype"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig, RunService } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "maps.golden.json")
const OTHER_USER_UID = "GOLD-OTHER-USER-001"
const ADMIN_USER_UID = "GOLD-ADMIN-USER-01"

setupConfig({})

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")

type Body = Record<string, unknown>
const ME = { uid: TEST_USER_UID, role: "user" }
const OTHER = { uid: OTHER_USER_UID, role: "user" }
const ADMIN = { uid: ADMIN_USER_UID, role: "admin" }
type Who = typeof ME

const callAs = async (who: Who, method: string, routePath: string[], data?: Body) => {
    // get_index and post_index are endpoints that handle the response themselves (relay of seed and download of a map), so they are called with RunService
    const res = await RunService(Services.maps[method], { path: routePath, queryString: {}, data }, { userInfo: { user: { uid: who.uid, role: who.role, pgRole: null } } })
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null, ...(body?.detail ? { detail: body.detail } : {}) }
        : { status: 200, ...(Array.isArray(body.rows) && body.rows.length !== 1 ? { rows: body.rows } : body.rows[0]) }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

// Hide values that change per run
const mapUids: string[] = []
const mask = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null, (_k, x) => {
    if (typeof x !== "string") { return x }
    let s = x
    mapUids.forEach((u, i) => { s = s.split(u).join(`<map${i + 1}>`) })
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { return "<time>" }
    return s.replace(TEST_USER_UID, "<me>").replace(OTHER_USER_UID, "<other>").replace(ADMIN_USER_UID, "<admin>")
}))
const remember = (r: any) => {
    if (r.status === 200 && typeof r.uid === "string" && !mapUids.includes(r.uid)) { mapUids.push(r.uid) }
    return r
}
const versions = async (uid: string) => Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.maps WHERE uid = $1`, [uid])).rows[0].count)

// Layers placed on a map (uids are fixed; LY-ME-1 to 3 are the user's own, LY-OTHER is someone else's)
const LAYERS = [
    { uid: "LY-ME-0000000000001", owner: TEST_USER_UID, name: "Mine 1" },
    { uid: "LY-ME-0000000000002", owner: TEST_USER_UID, name: "Mine 2" },
    { uid: "LY-ME-0000000000003", owner: TEST_USER_UID, name: "Mine 3" },
    { uid: "LY-OTHER-0000000001", owner: OTHER_USER_UID, name: "Other" },
]
const [L1, L2, L3, LO] = LAYERS.map(l => l.uid)
const item = (layer_uid: string, visible = true, opacity = 1) => ({ layer_uid, visible, opacity })
const VIEW = { center: [139.7, 35.68], zoom: 11.5, bearing: 0, pitch: 0 }

try {
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.users`)
    for (const l of LAYERS) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column)
            VALUES ($1, $2, $3, 'query', 'SELECT 1', '{"geom_column":"geom"}')`, [l.uid, l.owner, l.name])
    }

    // ---- 1. create ----
    const first = remember(await callAs(ME, "post_index", [], { name: " Three stacked ", layers: [item(L1), item(L2, false), item(L3, true, 0.5)], basemap: "osm", view: VIEW }))
    result["01 create"] = {
        "response": mask(first),
        "maps_live": mask((await admin.query(`
            SELECT name, layers, basemap, view, created_user_uid, updated_user_uid FROM ${SYSTEM_SCHEMA}.maps_live WHERE uid = $1`, [first.uid])).rows),
        "basemap and view omitted (null)": mask(remember(await callAs(ME, "post_index", [], { name: "Empty map", layers: [] }))),
    }

    result["02 cannot create"] = {
        "no name": await callAs(ME, "post_index", [], { name: " ", layers: [] }),
        "no layers": await callAs(ME, "post_index", [], { name: "x" }),
        "wrong layers shape (no visible)": await callAs(ME, "post_index", [], { name: "x", layers: [{ layer_uid: L1, opacity: 1 }] }),
        "opacity is not within 0-1": await callAs(ME, "post_index", [], { name: "x", layers: [item(L1, true, 1.5)] }),
        "the same layer twice": await callAs(ME, "post_index", [], { name: "x", layers: [item(L1), item(L1, false)] }),
        "too many (101)": await callAs(ME, "post_index", [], { name: "x", layers: Array.from({ length: 101 }, (_v, i) => item(`L${i}`)) }),
        "another user's layer (uid in detail)": await callAs(ME, "post_index", [], { name: "x", layers: [item(L1), item(LO)] }),
        "no such layer": await callAs(ME, "post_index", [], { name: "x", layers: [item("NOPE-NOPE-NOPE-NOPE")] }),
        "wrong basemap shape": await callAs(ME, "post_index", [], { name: "x", layers: [], basemap: 3 }),
        "view out of range (latitude)": await callAs(ME, "post_index", [], { name: "x", layers: [], view: { ...VIEW, center: [139, 95] } }),
        "view is incomplete": await callAs(ME, "post_index", [], { name: "x", layers: [], view: { center: [139, 35] } }),
        "nothing written": Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.maps`)).rows[0].count),
    }

    // admin can place other users' layers too. When the owner (ME) opens it, the other user's layer is missing.
    const byAdmin = remember(await callAs(ADMIN, "post_index", [], { name: "Admin map", layers: [item(LO), item(L1)] }))
    result["03 admin's map (can contain other users' layers)"] = {
        "response (no missing from admin's view)": mask(byAdmin.layers),
    }

    // ---- 2. read ----
    const list = await callAs(ME, "get_index", [])
    result["04 list and single get"] = {
        "own list (newest first, layer_count)": mask(list.rows),
        "one item": mask(await callAs(ME, "get_index", [first.uid])),
        "404 for another user": await callAs(OTHER, "get_index", [first.uid]),
        "not in another user's list": ((await callAs(OTHER, "get_index", [])).rows ?? []).length,
        "admin can see one item": (await callAs(ADMIN, "get_index", [first.uid])).name,
        "admin's list has only its own": mask(((await callAs(ADMIN, "get_index", [])) as any).name),
        "unknown subpath -> 404": await callAs(ME, "get_index", [first.uid, "nope"]),
    }

    // ---- 3. update ----
    const base = (m: any) => m.updated_at as string
    const v0 = await versions(first.uid)
    const reordered = await callAs(ME, "put_index", [first.uid], { base_created_at: base(first), layers: [item(L3, true, 0.5), item(L1, false), item(L2)], view: { ...VIEW, zoom: 13 } })
    const same = await callAs(ME, "put_index", [first.uid], { base_created_at: base(reordered), layers: [item(L3, true, 0.5), item(L1, false), item(L2)], view: { ...VIEW, zoom: 13 } })
    const renamed = await callAs(ME, "put_index", [first.uid], { base_created_at: base(reordered), name: "Reordered" })
    const basemapNull = await callAs(ME, "put_index", [first.uid], { base_created_at: base(renamed), basemap: null })
    result["05 update"] = {
        "order, visibility, extent": mask({ status: reordered.status, layers: reordered.layers, view: reordered.view }),
        "nothing changes (no version added)": { status: same.status, updated_at_same: same.updated_at === reordered.updated_at },
        "name only (layers unchanged)": mask({ name: renamed.name, layers: renamed.layers.map((l: any) => l.layer_uid) }),
        "basemap back to the default": basemapNull.basemap,
        "version count": (await versions(first.uid)) - v0,
        "stale base_created_at -> 409": await callAs(ME, "put_index", [first.uid], { base_created_at: base(first), name: "x" }),
        "no base_created_at -> 400": await callAs(ME, "put_index", [first.uid], { name: "x" }),
        "another user -> 404": await callAs(OTHER, "put_index", [first.uid], { base_created_at: base(basemapNull), name: "x" }),
        "adding another user's layer -> 400": await callAs(ME, "put_index", [first.uid], { base_created_at: base(basemapNull), layers: [item(LO)] }),
        "the owner stays the same when admin edits": mask((await callAs(ADMIN, "put_index", [first.uid], { base_created_at: base(basemapNull), name: "Fixed by admin" })).created_user_uid),
    }

    // Saving the same map concurrently -> 409 busy (hold the advisory lock with the same key as GuardTransaction on another connection)
    const current = await callAs(ME, "get_index", [first.uid])
    const holder = new pg.Client({ connectionString: SUPERUSER_URL })
    await holder.connect()
    await holder.query("BEGIN")
    await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [`kazamap:${SYSTEM_SCHEMA}:`, `map:${first.uid}`])
    result["06 concurrent saves"] = {
        "PUT -> 409 busy": await callAs(ME, "put_index", [first.uid], { base_created_at: base(current), name: "busy" }),
        "DELETE -> 409 busy": await callAs(ME, "delete_index", [first.uid]),
    }
    await holder.query("ROLLBACK")
    await holder.end()

    // ---- 4. a placed layer was deleted ----
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, deleted_at, name, source_kind, query, geom_column)
        SELECT uid, created_user_uid, clock_timestamp(), name, source_kind, query, geom_column FROM ${SYSTEM_SCHEMA}.map_layers WHERE uid = $1`, [L2])
    const afterDelete = await callAs(ME, "get_index", [first.uid])
    const keep = await callAs(ME, "put_index", [first.uid], { base_created_at: base(afterDelete), name: "fix only the name" })
    result["07 a placed layer was deleted"] = {
        "reads as missing (the row is kept)": mask(afterDelete.layers),
        "layer_count in the list still counts it": ((await callAs(ME, "get_index", [])).rows as any[]).find(m => m.uid === first.uid)?.layer_count,
        "kept by a name-only update (not dropped on its own)": mask(keep.layers),
        // A missing row is returned with layer_uid hidden and a ~position marker. Returning it with the marker keeps the saved row (a layer the editor cannot read is not dropped).
        "saving with the uid of a deleted layer inserted directly -> 400": await callAs(ME, "put_index", [first.uid], { base_created_at: base(keep), layers: keep.layers.map(({ missing: _m, ...l }: any) => l.layer_uid.startsWith("~") ? { ...l, layer_uid: L2 } : l) }),
        "saving it back as marked -> the row is kept": mask((await callAs(ME, "put_index", [first.uid], { base_created_at: base(keep), name: "as marked", layers: keep.layers.map(({ missing: _m, ...l }: any) => l) })).layers),
        "remove and save": mask((await callAs(ME, "put_index", [first.uid], { base_created_at: base(await callAs(ME, "get_index", [first.uid])), layers: keep.layers.filter((l: any) => !l.missing).map(({ missing: _m, ...l }: any) => l) })).layers),
    }

    // ---- 5. duplicate and delete ----
    const adminMap = await callAs(ADMIN, "get_index", [byAdmin.uid])
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.maps SET created_user_uid = $1 WHERE uid = $2`, [TEST_USER_UID, byAdmin.uid])
    const moved = await callAs(ME, "get_index", [byAdmin.uid])
    const dup = remember(await callAs(ME, "post_index", [byAdmin.uid, "duplicate"], {}))
    const dupNamed = remember(await callAs(ME, "post_index", [first.uid, "duplicate"], { name: "Another name" }))
    result["08 duplicate"] = {
        "duplicate after moving admin's map to an owner (other users' invisible layers are not copied; the name gets a copy suffix)": mask({ status: dup.status, name: dup.name, layers: dup.layers, new_uid: dup.uid !== byAdmin.uid }),
        "open after moving the owner (other users' layers are missing)": mask(moved.layers.map((l: any) => [l.layer_uid, l.missing])),
        "how it looked to admin before the move": mask(adminMap.layers.map((l: any) => [l.layer_uid, l.missing])),
        "duplicate with a name": mask({ name: dupNamed.name, basemap: dupNamed.basemap, view: dupNamed.view, layers: dupNamed.layers.map((l: any) => l.layer_uid) }),
        "name too long -> 400": await callAs(ME, "post_index", [first.uid, "duplicate"], { name: "x".repeat(300) }),
        "another user -> 404": await callAs(OTHER, "post_index", [first.uid, "duplicate"], {}),
        "unknown subpath -> 404": await callAs(ME, "post_index", [first.uid, "nope"], {}),
    }

    const del = await callAs(ME, "delete_index", [dup.uid])
    result["09 delete"] = {
        "response": mask(del),
        "no longer visible": await callAs(ME, "get_index", [dup.uid]),
        "not in the list either": ((await callAs(ME, "get_index", [])).rows as any[]).some(m => m.uid === dup.uid),
        "again -> 404": await callAs(ME, "delete_index", [dup.uid]),
        "another user -> 404": await callAs(OTHER, "delete_index", [first.uid]),
        "versions remain (soft delete)": await versions(dup.uid),
        "placed layers are not deleted": Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = ANY($1)`, [[L1, L3]])).rows[0].count),
    }

    // ---- 6. map-specific style ----
    const mapStyle = (layers: unknown[]) => ({ type: "kazamap", style: { version: 1, layers } })
    const RED = mapStyle([{ id: "pt", type: "circle", color: "#ff0000", radius: 4 }])
    const styled = remember(await callAs(ME, "post_index", [], {
        name: "Only this map", layers: [{ ...item(L1), style: RED }, { ...item(L3), style: null }],
    }))
    // Make a saved value invalid later (write a value that fails validation directly, in place of a font that is not distributed)
    const BROKEN = mapStyle([{ id: "pt", type: "circle", radius: "big" }])
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.maps SET layers = $1 WHERE uid = $2`, [JSON.stringify([{ ...item(L1), style: BROKEN }, item(L3)]), styled.uid])
    await admin.query(`REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.maps_live`)
    const broken = await callAs(ME, "get_index", [styled.uid])
    const keepBroken = await callAs(ME, "put_index", [styled.uid], { base_created_at: base(broken), name: "left mismatched", layers: [{ ...item(L1, false), style: BROKEN }, item(L3)] })
    result["10 map-specific style"] = {
        "create (null means no override)": mask({ status: styled.status, layers: styled.layers }),
        "fails validation -> 400 invalid_style (layer_uid and issues in detail)": await callAs(ME, "post_index", [], { name: "x", layers: [{ ...item(L1), style: BROKEN }] }),
        "wrong shape -> 400 invalid_layers": await callAs(ME, "post_index", [], { name: "x", layers: [{ ...item(L1), style: { type: "maplibre" } }] }),
        "not validated on read (mismatched ones are returned as they are)": mask(broken.layers),
        "accepted when equal to the stored value (other changes can be saved)": mask({ status: keepBroken.status, name: keepBroken.name, layers: keepBroken.layers }),
        "a copy carries the style over too": mask((remember(await callAs(ME, "post_index", [styled.uid, "duplicate"], { name: "Copy" })) as any).layers),
        "validated when changed -> 400": await callAs(ME, "put_index", [styled.uid], {
            base_created_at: base(keepBroken), layers: [{ ...item(L1), style: mapStyle([{ id: "pt", type: "circle", radius: "huge" }]) }],
        }),
        "remove (back to the layer's style)": mask((await callAs(ME, "put_index", [styled.uid], { base_created_at: base(keepBroken), layers: [item(L1), item(L3)] })).layers),
    }
    // ---- 7. list marker (symbols) ----
    // Add a version with a style (area, dashed line, point category, point). Also attach it to another user's layer (LO) (only the summary appears).
    const kaza = (layers: unknown[]) => JSON.stringify(mapStyle(layers))
    const SYM = [
        { uid: "LY-SYM-000000000001", geom: "MultiPolygon", style: kaza([{ id: "fill", type: "fill", color: "#1976d2", opacity: 0.25 }, { id: "outline", type: "line", color: "#0d47a1", width: 1.25 }]) },
        { uid: "LY-SYM-000000000002", geom: "LineString", style: kaza([{ id: "line", type: "line", color: "#e65100", width: 3, dasharray: [2, 1] }]) },
        { uid: "LY-SYM-000000000003", geom: "Point", style: kaza([{ id: "circle", type: "circle", color: ["match", ["get", "k"], "a", "#e41a1c", "b", "#377eb8", "c", "#4daf4a", "d", "#984ea3", "#999"], strokeColor: "#fff" }]) },
        { uid: "LY-SYM-000000000004", geom: "Point", style: kaza([{ id: "circle", type: "circle", color: "#2e7d32" }]) },
        { uid: "LY-SYM-000000000005", geom: "Point", style: kaza([{ id: "circle", type: "circle", color: "#000000" }]) },
    ]
    for (const l of SYM) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column, style)
            VALUES ($1, $2, $5, 'query', 'SELECT 1', $3, $4)`, [l.uid, TEST_USER_UID, JSON.stringify({ geom_column: "geom", geom_type: l.geom }), l.style, l.uid])
    }
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column, style)
        SELECT uid, created_user_uid, name, source_kind, query, geom_column, $2 FROM ${SYSTEM_SCHEMA}.map_layers WHERE uid = $1`,
        [LO, kaza([{ id: "fill", type: "fill", color: "#6a1b9a", opacity: 0.5 }])])
    await admin.query(`REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.map_layers_live`)
    const [S1, S2, S3, S4, S5] = SYM.map(l => l.uid)
    const symbolMap = remember(await callAs(ME, "post_index", [], {
        name: "Marker check",
        layers: [item(S1, false), item(S2, true, 0.5), item(L1), { ...item(S3), style: mapStyle([{ id: "circle", type: "circle", color: "#ff00ff" }]) }, item(S4), item(S5)],
    }))
    const listed = ((await callAs(ME, "get_index", [])).rows as any[])
    const symbolsOf = (uid: string) => listed.find(m => m.uid === uid)?.symbols
    result["11 markers in the list"] = {
        // Hidden S1 and L1 without a style are skipped. S2 multiplies the item's opacity. S3 uses the map-specific style. The 4th (S5) is not shown.
        "created": symbolMap.status,
        "up to 3 from the front": symbolsOf(symbolMap.uid),
        "another user's layers show only the symbol summary": symbolsOf(byAdmin.uid),
        "a map without layers is empty": symbolsOf(listed.find(m => m.name === "Empty map")?.uid),
    }
} finally {
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers`).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
