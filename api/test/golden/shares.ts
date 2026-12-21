// Golden test for sharing maps and layers.
//   PUT/GET /maps/:uid/share and /layers/:uid/share (everyone, chosen users, view and edit, removing, the same value adds no version, disabled users, validation)
//   GET /maps and /layers (shared items, owner name, ?owner=, admin's list shows only shared ones)
//   View cannot edit or delete; edit can edit but cannot delete or change the share; author of the editor's versions; editing a layer does not touch data
//   Sharing through a map goes only one level (only layers the owner placed)
//   GET /shares/users (candidates for the other party)
//
// Uses the verification DB (kazamap_golden, migrated with npm run golden:bootstrap). Users and layers are inserted directly. The tile-server is a stub that returns empty.
// The result is compared with shares.golden.json.
//
//   cd api && npm run test:golden

import "ansuko/plugins/prototype"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "shares.golden.json")
const OTHER_USER_UID = "GOLD-OTHER-USER-001"
const THIRD_USER_UID = "GOLD-THIRD-USER-001"
const OFF_USER_UID = "GOLD-OFF-USER-0001"
const ADMIN_USER_UID = "GOLD-ADMIN-USER-01"

setupConfig({ tile_server_endpoint: "/tiles", role_check_cache_sec: 0 })

const stub = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ result: true, rows: [] }))
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")

type Body = Record<string, unknown>
const ME = { uid: TEST_USER_UID, role: "user" }
const OTHER = { uid: OTHER_USER_UID, role: "user" }
const THIRD = { uid: THIRD_USER_UID, role: "user" }
const ADMIN = { uid: ADMIN_USER_UID, role: "admin" }
type Who = typeof ME

const callAs = async (who: Who, service: string, method: string, routePath: string[], data?: Body, queryString: Body = {}) => {
    const res = await RunService((Services as any)[service][method], { path: routePath, queryString, data }, { userInfo: { user: { uid: who.uid, role: who.role, pgRole: null } } })
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null, ...(body?.detail ? { detail: body.detail } : {}) }
        : { status: 200, ...(Array.isArray(body?.rows) ? (body.rows.length !== 1 ? { rows: body.rows } : body.rows[0]) : { value: body }) }
}
// Array responses (lists, candidates). Returned as an array even for one item
const rowsOf = async (who: Who, service: string, method: string, queryString: Body = {}): Promise<any[]> => {
    const res = await RunService((Services as any)[service][method], { path: [], queryString }, { userInfo: { user: { uid: who.uid, role: who.role, pgRole: null } } })
    return (res.body as any)?.rows ?? []
}
const list = (who: Who, service: string, queryString: Body = {}) => rowsOf(who, service, "get_index", queryString)
const maps = (who: Who, method: string, routePath: string[], data?: Body) => callAs(who, "maps", method, routePath, data)
const layers = (who: Who, method: string, routePath: string[], data?: Body) => callAs(who, "layers", method, routePath, data)

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

const mapUids: string[] = []
const mask = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null, (_k, x) => {
    if (typeof x !== "string") { return x }
    let s = x
    mapUids.forEach((u, i) => { s = s.split(u).join(`<map${i + 1}>`) })
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { return "<time>" }
    return s.replace(TEST_USER_UID, "<me>").replace(OTHER_USER_UID, "<other>").replace(THIRD_USER_UID, "<third>").replace(OFF_USER_UID, "<off>").replace(ADMIN_USER_UID, "<admin>")
}))
const remember = (r: any) => {
    if (r.status === 200 && typeof r.uid === "string" && !mapUids.includes(r.uid)) { mapUids.push(r.uid) }
    return r
}
const count = async (sql: string, values: unknown[] = []) => Number((await admin.query(sql, values)).rows[0].count)

const USERS = [
    { uid: TEST_USER_UID, name: "Me Tester", email: "me@example.com", role: "user" },
    { uid: OTHER_USER_UID, name: "Other Person", email: "other@example.com", role: "user" },
    { uid: THIRD_USER_UID, name: "Third 100%", email: "third@example.com", role: "user" },
    { uid: OFF_USER_UID, name: "Other Stopped", email: "off@example.com", role: "user", disabled: true },
    { uid: ADMIN_USER_UID, name: "Admin Boss", email: "admin@example.com", role: "admin" },
]
const LAYERS = [
    { uid: "LY-ME-0000000000001", owner: TEST_USER_UID, name: "Mine 1" },
    { uid: "LY-ME-0000000000002", owner: TEST_USER_UID, name: "Mine 2" },
    { uid: "LY-OTHER-0000000001", owner: OTHER_USER_UID, name: "Someone else's" },
]
const [L1, L2, LO] = LAYERS.map(l => l.uid)
const item = (layer_uid: string, visible = true, opacity = 1) => ({ layer_uid, visible, opacity })

try {
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares, ${SYSTEM_SCHEMA}.users`)
    for (const u of USERS) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role, disabled_at)
            VALUES ($1, 'password', $2, $3, $4, $5, $6)`, [u.uid, u.email, u.email, u.name, u.role, u.disabled ? new Date() : null])
    }
    // local-admin is not shown as a candidate
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role)
        VALUES ('GOLD-LOCAL-ADMIN-01', 'local-admin', 'local', 'local@example.com', 'Other Local', 'admin')`)
    for (const l of LAYERS) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column)
            VALUES ($1, $2, $3, 'query', 'SELECT 1', '{"geom_column":"geom"}')`, [l.uid, l.owner, l.name])
    }
    const mine = remember(await maps(ME, "post_index", [], { name: "My map", layers: [item(L1), item(L2, false)] }))
    const unshared = remember(await maps(ME, "post_index", [], { name: "Unshared map", layers: [item(L1)] }))

    // ---- 1. no sharing ----
    result["01 no sharing"] = {
        "OTHER cannot open": await maps(OTHER, "get_index", [mine.uid]),
        "OTHER list is empty": (await list(OTHER, "maps")).length,
        "OTHER cannot open the layer either": await layers(OTHER, "get_index", [L1]),
        "OTHER layer list does not show others layers": mask((await list(OTHER, "layers")).map((l: any) => ({ uid: l.uid, access: l.access }))),
        "admin list does not show others unshared maps either": mask((await list(ADMIN, "maps")).length),
        "admin can open by uid (access owner)": mask((await maps(ADMIN, "get_index", [mine.uid]) as any).access),
        "current share": mask(await maps(ME, "get_index", [mine.uid, "share"])),
    }

    // ---- 2. share with chosen users ----
    const share1 = await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "view" }] })
    const otherView = await maps(OTHER, "get_index", [mine.uid])
    result["02 chosen users (view)"] = {
        "response": mask(share1),
        "OTHER can open (access, owner name)": mask({ status: otherView.status, access: otherView.access, owner_name: otherView.owner_name, created_user_uid: otherView.created_user_uid }),
        "owner layers placed on the map are visible (no missing)": mask(otherView.layers?.map((l: any) => [l.layer_uid, l.missing])),
        "OTHER list": mask((await list(OTHER, "maps")).map((m: any) => ({ name: m.name, access: m.access, owner_uid: m.owner_uid, owner_name: m.owner_name }))),
        "?owner=me only mine": (await list(OTHER, "maps", { owner: "me" })).length,
        "?owner=<owner>": (await list(OTHER, "maps", { owner: TEST_USER_UID })).length,
        "not visible to THIRD": await maps(THIRD, "get_index", [mine.uid]),
        "layer opens as view through the map (access view)": mask(await layers(OTHER, "get_index", [L1]).then((r: any) => ({ status: r.status, access: r.access, owner_name: r.owner_name }))),
        "layers reached through a map are not in the list": mask((await list(OTHER, "layers")).map((l: any) => l.uid)),
        "unshared map is not visible to OTHER": await maps(OTHER, "get_index", [unshared.uid]),
        "sending the same value adds no version": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares`),
    }
    await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "view" }] })
    result["02 chosen users (view)"] = { ...(result["02 chosen users (view)"] as object), "sending again keeps one version": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares`) }

    // ---- 3. what a viewer cannot do ----
    const base = (m: any) => m.updated_at as string
    result["03 view-only user"] = {
        "cannot edit -> 403 not_editable": await maps(OTHER, "put_index", [mine.uid], { base_created_at: base(otherView), name: "x" }),
        "cannot delete -> 403 not_owner": await maps(OTHER, "delete_index", [mine.uid]),
        "cannot see the share -> 403 not_owner": await maps(OTHER, "get_index", [mine.uid, "share"]),
        "cannot change the share -> 403 not_owner": await maps(OTHER, "put_index", [mine.uid, "share"], { all: "edit" }),
        "can duplicate (the duplicator is the owner)": mask(await (async () => {
            const copy: any = remember(await maps(OTHER, "post_index", [mine.uid, "duplicate"], { name: "Copy" }))
            return { status: copy.status, access: copy.access, owner_name: copy.owner_name, layers: copy.layers?.map((l: any) => [l.layer_uid, l.missing]) }
        })()),
    }

    // ---- 4. sharing for editing ----
    await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "edit" }, { user_uid: THIRD_USER_UID, access: "view" }] })
    const otherEdit = await maps(OTHER, "get_index", [mine.uid])
    const renamed = await maps(OTHER, "put_index", [mine.uid], { base_created_at: base(otherEdit), name: "Edited by other" })
    const addedOwn = await maps(OTHER, "put_index", [mine.uid], { base_created_at: base(renamed), layers: [item(L1), item(L2, false), item(LO)] })
    result["04 share for editing"] = {
        "access": otherEdit.access,
        "can edit": mask({ status: renamed.status, name: renamed.name }),
        "stale base_created_at -> 409": await maps(OTHER, "put_index", [mine.uid], { base_created_at: base(otherEdit), name: "x" }),
        "can add own layer": mask({ status: addedOwn.status, layers: addedOwn.layers?.map((l: any) => [l.layer_uid, l.missing]) }),
        "cannot delete -> 403 not_owner": await maps(OTHER, "delete_index", [mine.uid]),
        "cannot change the share -> 403 not_owner": await maps(OTHER, "put_index", [mine.uid, "share"], { all: "edit" }),
        "version writer (latest is OTHER; owner stays ME from the first version)": mask((await admin.query(`
            SELECT (SELECT created_user_uid FROM ${SYSTEM_SCHEMA}.maps WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) AS latest_writer,
                   created_user_uid AS owner, updated_user_uid FROM ${SYSTEM_SCHEMA}.maps_live WHERE uid = $1`, [mine.uid])).rows.map(r => ({
            latest_writer: r.latest_writer?.trim(), owner: r.owner?.trim(), updated_user_uid: r.updated_user_uid?.trim(),
        }))),
        "one level only: THIRD (view) cannot see the OTHER layer that OTHER placed": mask((await maps(THIRD, "get_index", [mine.uid]) as any).layers.map((l: any) => [l.layer_uid, l.missing])),
        "THIRD cannot open the OTHER layer directly": await layers(THIRD, "get_index", [LO]),
        "THIRD can open the owner layer through the map": mask(await layers(THIRD, "get_index", [L2]).then((r: any) => ({ status: r.status, access: r.access }))),
    }

    // ---- 5. everyone: the stronger one wins ----
    await maps(ME, "put_index", [mine.uid, "share"], { all: "edit", users: [{ user_uid: OTHER_USER_UID, access: "view" }] })
    result["05 everyone and individuals (the stronger wins)"] = {
        "current share": mask(await maps(ME, "get_index", [mine.uid, "share"])),
        "OTHER: individual view, everyone edit -> edit": (await maps(OTHER, "get_index", [mine.uid]) as any).access,
        "THIRD: individual entry gone, everyone edit": (await maps(THIRD, "get_index", [mine.uid]) as any).access,
        "admin list shows shared maps": mask((await list(ADMIN, "maps")).map((m: any) => ({ name: m.name, access: m.access }))),
        "admin opens a shared map the same as the owner": (await maps(ADMIN, "get_index", [mine.uid]) as any).access,
        "remove everyone": mask((await maps(ADMIN, "put_index", [mine.uid, "share"], { all: null }) as any).all),
        "after removal THIRD cannot open": await maps(THIRD, "get_index", [mine.uid]),
        "individual shares remain": mask((await maps(ME, "get_index", [mine.uid, "share"]) as any).users),
    }

    // ---- 6. validation ----
    result["06 share validation"] = {
        "no body": await maps(ME, "put_index", [mine.uid, "share"], {}),
        "all is not view or edit": await maps(ME, "put_index", [mine.uid, "share"], { all: "owner" }),
        "wrong access": await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "owner" }] }),
        "users is not an array": await maps(ME, "put_index", [mine.uid, "share"], { users: "x" }),
        "nonexistent user (uid in detail)": mask(await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: "GOLD-NOBODY-0000001", access: "view" }] })),
        "cannot share with a disabled user": mask(await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: OFF_USER_UID, access: "view" }] })),
        "cannot share with local-admin": await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: "GOLD-LOCAL-ADMIN-01", access: "view" }] }),
        "the owner cannot be the other party": mask(await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: TEST_USER_UID, access: "view" }] })),
        "no such map -> 404": await maps(ME, "put_index", ["NOPE-NOPE-NOPE-NOPE", "share"], { all: "view" }),
        "unknown subpath -> 404": await maps(ME, "put_index", [mine.uid, "nope"], { all: "view" }),
        "share is unchanged when validation fails": mask((await maps(ME, "get_index", [mine.uid, "share"]) as any).users),
    }

    // ---- 7. disabled users ----
    await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "view" }] })
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role, disabled_at)
        SELECT uid, provider, subject, email, display_name, role, clock_timestamp() FROM (VALUES ($1::char(19), 'password', 'other@example.com', 'other@example.com', 'Other Person', 'user')) v(uid, provider, subject, email, display_name, role)`, [OTHER_USER_UID])
    const stopped = await maps(ME, "get_index", [mine.uid, "share"]) as any
    result["07 disabled user"] = {
        "share remains, marked as disabled": mask(stopped.users),
        "adding another share keeps the disabled user share": mask((await maps(ME, "put_index", [mine.uid, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "view" }, { user_uid: THIRD_USER_UID, access: "view" }] }) as any).users.map((u: any) => [u.user_uid, u.disabled])),
    }

    // ---- 8. versions (immutable log) ----
    result["08 shares versions"] = {
        "version count": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares`),
        "live count (removed ones excluded)": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares_live`),
        "removed versions (deleted_at set)": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares WHERE deleted_at IS NOT NULL`),
    }

    // ---- 9. sharing a layer ----
    const layerShare = await layers(ME, "put_index", [L1, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "view" }, { user_uid: THIRD_USER_UID, access: "edit" }] })
    result["09 layer share"] = {
        "OTHER is disabled so cannot be added": mask(layerShare),
    }
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role)
        SELECT uid, provider, subject, email, display_name, role FROM (VALUES ($1::char(19), 'password', 'other@example.com', 'other@example.com', 'Other Person', 'user')) v(uid, provider, subject, email, display_name, role)`, [OTHER_USER_UID])
    const ok = await layers(ME, "put_index", [L1, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "view" }, { user_uid: THIRD_USER_UID, access: "edit" }] })
    const thirdL1: any = await layers(THIRD, "get_index", [L1])
    const baseL = (r: any) => r.updated_at as string
    const renamedLayer: any = await layers(THIRD, "put_index", [L1], { base_created_at: baseL(thirdL1), name: "Edited by THIRD", tags: ["shared"] })
    result["09 layer share"] = {
        ...(result["09 layer share"] as object),
        "add": mask(ok),
        "THIRD (edit) can open": mask({ status: thirdL1.status, access: thirdL1.access, owner_name: thirdL1.owner_name }),
        "appears in THIRD list (as someone else's)": mask((await list(THIRD, "layers")).map((l: any) => ({ uid: l.uid, access: l.access, owner_name: l.owner_name }))),
        "?owner=me only own layers": (await list(THIRD, "layers", { owner: "me" })).length,
        "can edit name and tags": mask({ status: renamedLayer.status, name: renamedLayer.name, tags: renamedLayer.tags }),
        "data (source) cannot be changed -> 403 not_editable": await layers(THIRD, "put_index", [L1], { base_created_at: baseL(renamedLayer), source: { kind: "query", sql: "SELECT 2", geom_column: "geom" } }),
        "simplify, auto seed and re-saving the role are also 403": [
            (await layers(THIRD, "put_index", [L1], { base_created_at: baseL(renamedLayer), simplify: "coverage" }) as any).status,
            (await layers(THIRD, "put_index", [L1], { base_created_at: baseL(renamedLayer), auto_seed_max_zoom: 5 }) as any).status,
            (await layers(THIRD, "put_index", [L1], { base_created_at: baseL(renamedLayer), resave_role: true }) as any).status,
        ],
        "cannot delete -> 403 not_owner": await layers(THIRD, "delete_index", [L1]),
        "cannot change the share -> 403 not_owner": await layers(THIRD, "put_index", [L1, "share"], { all: "edit" }),
        "version writer (latest is THIRD; owner stays ME)": mask((await admin.query(`
            SELECT (SELECT created_user_uid FROM ${SYSTEM_SCHEMA}.map_layers WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) AS latest_writer,
                   created_user_uid AS owner FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [L1])).rows.map(r => ({ latest_writer: r.latest_writer?.trim(), owner: r.owner?.trim() }))),
        "OTHER (view) cannot edit -> 403 not_editable": await layers(OTHER, "put_index", [L1], { base_created_at: baseL(renamedLayer), name: "x" }),
        // Building the data (tile-server, SQL) is checked by the layers golden. Here only that the shared person is not stopped at the entrance
        "duplicate by OTHER (view) is not stopped at the entrance (404 for a user with no share)": [
            (await layers(OTHER, "post_index", [L1, "duplicate"], { name: "Copy" }) as any).status !== 404,
            (await layers({ uid: "GOLD-NOBODY-0000001", role: "user" }, "post_index", [L1, "duplicate"], { name: "Copy" }) as any).status,
        ],
        "endpoints that read data (columns, extent) are closed to shared users (404)": await layers(OTHER, "get_index", [L1, "columns"]),
        "/maps for a non-owner is 403 not_owner": await layers(OTHER, "get_index", [L1, "maps"]),
        "the owner can see the share": mask((await layers(ME, "get_index", [L1, "share"]) as any).users.map((u: any) => [u.user_uid, u.access])),
        "OTHER cannot see the share -> 403": await layers(OTHER, "get_index", [L1, "share"]),
        "remove the layer share": mask((await layers(ADMIN, "put_index", [L1, "share"], { users: [] }) as any).users),
        "after removal THIRD cannot open directly (THIRD views the map, so the ME layer is visible through it)": mask(await layers(THIRD, "get_index", [L1]).then((r: any) => ({ status: r.status, access: r.access }))),
    }

    // ---- 10. disappearing ----
    await maps(ME, "delete_index", [unshared.uid])
    await layers(ME, "delete_index", [L2])
    result["10 after deletion"] = {
        "a deleted map is invisible to share recipients too": await maps(ME, "get_index", [unshared.uid]),
        "a deleted layer cannot be opened": await layers(THIRD, "get_index", [L2]),
        "the owner map list excludes deleted ones": mask((await list(ME, "maps")).map((m: any) => m.name)),
    }

    // ---- 12. SQL is not shown. A layer placed on no map, so it is not mixed up with sharing through a map (which shows the SQL) ----
    const LH = "LY-ME-0000000000009"
    const NOBODY = { uid: "GOLD-NOBODY-0000001", role: "user" }
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column)
        VALUES ($1, $2, 'Hidden', 'query', 'SELECT 1 AS secret', '{"geom_column":"geom"}')`, [LH, TEST_USER_UID])
    const sqlOf = async (who: Who) => { const r = await layers(who, "get_index", [LH]) as any; return r.status === 200 ? r.source.sql : r.status }
    const hideShare = await layers(ME, "put_index", [LH, "share"], { users: [{ user_uid: THIRD_USER_UID, access: "view", hide_sql: true }, { user_uid: OTHER_USER_UID, access: "view" }] })
    result["12 hide SQL"] = {
        "add": mask(hideShare),
        "shown by default (OTHER)": await sqlOf(OTHER),
        "null for the recipient chosen not to show (THIRD)": await sqlOf(THIRD),
        "the owner and admin always get the text": [await sqlOf(ME), await sqlOf(ADMIN)],
        "a recipient who cannot see SQL cannot duplicate -> 403 sql_hidden": await layers(THIRD, "post_index", [LH, "duplicate"], { name: "Copy" }),
        "duplicate by a recipient who can see SQL is not stopped at the entrance": (await layers(OTHER, "post_index", [LH, "duplicate"], { name: "Copy" }) as any).status !== 403,
        "version count so far (2 recipients)": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares WHERE target_uid = $1`, [LH]),
        "hide from everyone": mask(await layers(ME, "put_index", [LH, "share"], { all: "view", all_hide_sql: true })),
        "even if the everyone entry hides it, a user chosen to see it (OTHER) sees it": await sqlOf(OTHER),
        "null for a user with only the everyone entry": await sqlOf(NOBODY),
        "all_hide_sql alone changes the everyone setting (access unchanged)": mask(await layers(ME, "put_index", [LH, "share"], { all_hide_sql: false })),
        "after the change, a user with only the everyone entry also gets the text": await sqlOf(NOBODY),
        "remove the individual hide_sql": mask(await layers(ME, "put_index", [LH, "share"], { users: [{ user_uid: THIRD_USER_UID, access: "view" }, { user_uid: OTHER_USER_UID, access: "view" }] })),
        "after removal THIRD also gets the text": await sqlOf(THIRD),
        "cannot be set on a map share -> 400 hide_sql_not_allowed": await maps(ME, "put_index", [(mapUids[0]), "share"], { all: "view", all_hide_sql: true }),
        "hide_sql is not a boolean -> 400": await layers(ME, "put_index", [LH, "share"], { users: [{ user_uid: THIRD_USER_UID, access: "view", hide_sql: "yes" }] }),
        "all_hide_sql is not a boolean -> 400": await layers(ME, "put_index", [LH, "share"], { all_hide_sql: 1 }),
    }
    // ---- 11. candidates ----
    const find = async (who: Who, q: unknown) => mask(await rowsOf(who, "shares", "get_users", { q }))
    result["11 candidates for the other party"] = {
        "one character is empty": await find(ME, "O"),
        "no q": await find(ME, undefined),
        "part of a name (disabled users, local-admin and self are not shown)": await find(ME, "Other"),
        "part of an email address": await find(ME, "admin@"),
        "case-insensitive": await find(ME, "THIRD"),
        "% is a literal character (only Third 100%)": await find(ME, "100%"),
        "_ is a literal character too (does not match everyone)": await find(ME, "__"),
        "self is not shown": await find(ME, "Me Tester"),
    }
} finally {
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares, ${SYSTEM_SCHEMA}.users`).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
