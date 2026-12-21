// Golden test for issuing tile tokens for private layers in strict mode, and for switching between public and private.
// POST /tile_tokens: a saved layer (and its overlay level) gets a token only if it passes the share check (owner, admin, share, EXPLAIN as the other role).
// An auto layer (AUTO_LAYER_TAG) gets one only if the layer's pg_role is the user's own role. Simple mode and no key return required: false. A bad body returns 400.
// An issued token passes the same verification as tile-server (VerifyTileToken). Everyone gets the same string within a bucket, and exp is the same for all.
// PUT /layers/:uid/visibility: only the owner and admin (a view share returns 403 not_owner; if it is not visible, 404). It is also sent to overlay levels. An unknown value returns 400.
// Public links: creating one makes public only the layers that pass the public link check (the role for public access). A layer placed later when saving a map with a link is also public.
// Stopping the link keeps the default public. make_private returns it to private (layers of other live public links are not returned).
//
// tile-server is a stub (it remembers only GET /layers?ids=&pg_role= and the visibility of PATCH /layers/:id, and answers). Keys are made on the spot.
// Not checked: the 503 when TILE_SIGN_KEY cannot be read (the key is read once per process, so another process is needed), and the end-to-end flow with a real tile-server (tile_access covers the tile-server side).
//
//   cd api && npx tsx test/golden/tile_tokens.ts

import "ansuko/plugins/prototype"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { GenerateTileTokenKeyPair, ParseTileVerifyKeys, VerifyTileToken } from "kazamap-shared/helpers/tile_token"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tile_tokens.golden.json")
const PASSWORD = "golden_tt_login_pw"
const ROLES = ["golden_tt_own", "golden_tt_full", "golden_tt_none"]
const VIEWER_UID = "GOLD-TT-VIEWER-0001"
const BLIND_UID = "GOLD-TT-BLIND-00001"
const STRANGER_UID = "GOLD-TT-STRANGER-01"
const ADMIN_UID = "GOLD-TT-ADMIN-00001"

setupConfig({ tile_server_endpoint: "/tiles", role_check_cache_sec: 0, public_link_role: "golden_tt_full" }, {
    roles: Object.fromEntries(ROLES.map(r => [r, { user: `${r}_login`, password: PASSWORD }])),
})

const pair = GenerateTileTokenKeyPair()
process.env.TILE_SIGN_KEY = pair.signKey
process.env.TILE_TOKEN_BUCKET_SECONDS = "600"
const verifyKeys = ParseTileVerifyKeys(pair.verifyKey)

// ---- tile-server stub ----
// Remembers the auto layers (AUTO_LAYER_TAG and pg_role) and the visibility that was PATCHed. A saved layer "exists" only if it was PATCHed (otherwise 404).
const AUTO_LAYERS: Record<string, { pg_role: string, tags: string[] }> = {
    "golden-tt-auto-full": { pg_role: "golden_tt_full", tags: ["kazamap:auto", "kazamap:table:x"] },
    "golden-tt-auto-own": { pg_role: "golden_tt_own", tags: ["kazamap:auto", "kazamap:table:x"] },
    "golden-tt-notag-full": { pg_role: "golden_tt_full", tags: [] },
}
const visibility = new Map<string, string>()
const patched: string[] = []
const known = (id: string) => !!AUTO_LAYERS[id] || /^GTT-LAYER-\d{9}$/.test(id)
const stub = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub")
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
        const send = (status: number, data: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)) }
        if (req.method === "GET" && url.pathname === "/layers") {
            const role = url.searchParams.get("pg_role")
            const rows = (url.searchParams.get("ids") ?? "").split(",").filter(known).map(id => ({
                layer_id: id, cache_buster: "1", tile_url_template: `/tiles/${id}/{z}/{x}/{y}.pbf`, tags: AUTO_LAYERS[id]?.tags ?? [],
                visibility: visibility.get(id) ?? "private",
                ...(role === null ? {} : { pg_role_matches: AUTO_LAYERS[id]?.pg_role === role }),
            }))
            send(200, { result: true, rows })
            return
        }
        const m = /^\/layers\/([^/]+)$/.exec(url.pathname)
        if (req.method === "PATCH" && m) {
            const id = decodeURIComponent(m[1])
            // Overlay levels (-ov<n>) were not created, so 404 (the API skips them).
            if (!known(id)) { send(404, { result: false, reason: "not_found" }); return }
            patched.push(id)
            visibility.set(id, JSON.parse(body || "{}").visibility)
            send(200, { result: true, rows: [{ layer_id: id, visibility: visibility.get(id) }] })
            return
        }
        send(200, { result: true, rows: [] })
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key-0123456789abcdef0123"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { ClearShareCheckCache } = await import("@src/manager/share_check")

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_tt CASCADE;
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
CREATE SCHEMA golden_tt;
GRANT USAGE ON SCHEMA golden_tt TO kazamap_app, golden_tt_own, golden_tt_full;
CREATE TABLE golden_tt.open_t (id int, geom geometry(Point, 4326));
CREATE TABLE golden_tt.closed_t (id int, geom geometry(Point, 4326));
GRANT SELECT ON golden_tt.open_t, golden_tt.closed_t TO kazamap_app, golden_tt_own;
-- full (viewers, public): can read only open_t. none can read nothing
GRANT SELECT ON golden_tt.open_t TO golden_tt_full;
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
`
const luid = (n: number) => `GTT-LAYER-${String(n).padStart(9, "0")}`
const LAYERS = [
    { name: "shared_open", sql: "SELECT id, geom FROM golden_tt.open_t" },
    { name: "shared_closed", sql: "SELECT id, geom FROM golden_tt.closed_t" },
    { name: "alone", sql: "SELECT id, geom FROM golden_tt.open_t" },
    { name: "later", sql: "SELECT id, geom FROM golden_tt.open_t" },
]
const L = Object.fromEntries(LAYERS.map((l, i) => [l.name, luid(i + 1)])) as Record<string, string>
const nameOf = (id: string) => {
    const saved = LAYERS.findIndex((_l, i) => id.startsWith(luid(i + 1)))
    return saved < 0 ? id : `${LAYERS[saved].name}${id.slice(luid(saved + 1).length)}`
}

type Who = { uid: string, role: string, pgRole: string | null }
const OWNER: Who = { uid: TEST_USER_UID, role: "user", pgRole: "golden_tt_own" }
const VIEWER: Who = { uid: VIEWER_UID, role: "user", pgRole: "golden_tt_full" }
const BLIND: Who = { uid: BLIND_UID, role: "user", pgRole: "golden_tt_none" }
const STRANGER: Who = { uid: STRANGER_UID, role: "user", pgRole: "golden_tt_full" }
const ADMIN: Who = { uid: ADMIN_UID, role: "admin", pgRole: null }

const call = async (who: Who, service: string, method: string, routePath: string[], data?: unknown) => {
    const res = await RunService((Services as any)[service][method], { path: routePath, queryString: {}, data }, { userInfo: { user: { ...who } } })
    const body = res.body as any
    return { status: res.statusCode ?? 200, body, cache: res.headers?.["Cache-Control"] ?? null }
}

// The requested layer_ids: a saved layer, its overlay levels, an auto layer, and unknown ones.
const ASK = [L.shared_open, `${L.shared_open}-ov0`, L.shared_closed, L.alone, "golden-tt-auto-full", "golden-tt-auto-own", "golden-tt-notag-full", "golden-tt-unknown"]

/** The issued tokens (the layer_id name, whether it passes the same verification as tile-server, and whether exp is the same). */
const tokensAs = async (who: Who, ids = ASK) => {
    const r = await call(who, "tile_tokens", "post_index", [], { layer_ids: ids })
    if (r.status !== 200) { return { status: r.status, reason: r.body?.reason ?? null } }
    const v = r.body.rows[0]
    const entries = Object.entries(v.tokens as Record<string, string>)
    return {
        required: v.required,
        "issued": entries.map(([id]) => nameOf(id)),
        "all pass verification": entries.every(([id, t]) => { const x = VerifyTileToken(t, { layerId: id, tenant: null, keys: verifyKeys }); return x.ok && x.exp === v.exp }),
        "exp": v.exp === null ? null : "(number)",
        cache: r.cache,
    }
}

const visibilities = () => Object.fromEntries([...visibility.entries()].sort().map(([k, v]) => [nameOf(k), v]))
const item = (layer_uid: string) => ({ layer_uid, visible: true, opacity: 1 })

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const dbConfig = GetConfig("db") as Record<string, any>
const result: Record<string, unknown> = {}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares`)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [[TEST_USER_UID, VIEWER_UID, BLIND_UID, STRANGER_UID, ADMIN_UID]])
    for (const [uid, name, role] of [[TEST_USER_UID, "Owner", "user"], [VIEWER_UID, "Viewer", "user"], [BLIND_UID, "Blind", "user"], [STRANGER_UID, "Stranger", "user"], [ADMIN_UID, "Admin", "admin"]]) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role) VALUES ($1, 'password', $2, $3, $4, $5)`,
            [uid, `${name}@example.com`, `${name}@example.com`, name, role])
    }
    for (const [i, l] of LAYERS.entries()) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column, pg_role)
            VALUES ($1, $2, $3, 'query', $4, '{"geom_column":"geom"}', 'golden_tt_own')`, [luid(i + 1), TEST_USER_UID, l.name, l.sql])
    }
    // Share shared_open and shared_closed with Viewer and Blind as view (alone and later are not shared).
    for (const n of ["shared_open", "shared_closed"]) {
        const r = await call(OWNER, "layers", "put_index", [L[n], "share"], { users: [{ user_uid: VIEWER_UID, access: "view" }, { user_uid: BLIND_UID, access: "view" }] })
        if (r.status !== 200) { throw new Error(`share failed ${n}: ${JSON.stringify(r.body)}`) }
    }

    // ---- 1. Simple mode: no token is issued ----
    dbConfig.sql_mode = "simple"
    result["01 simple mode (required: false, tokens empty)"] = await tokensAs(VIEWER)

    dbConfig.sql_mode = "strict"
    ClearShareCheckCache()

    // ---- 2. Strict mode: who gets what ----
    result["02 strict mode tokens"] = {
        "owner (own layers and tiers, auto layers of own role)": await tokensAs(OWNER),
        "view share, role that can read only open_t (closed is not handed out)": await tokensAs(VIEWER),
        "view share, role that can read nothing": await tokensAs(BLIND),
        "person without a share (same role as Viewer)": await tokensAs(STRANGER),
        "admin (no role: all saved layers, no auto layers)": await tokensAs(ADMIN),
        "person without a role": await tokensAs({ uid: STRANGER_UID, role: "user", pgRole: null }),
    }

    // ---- 3. The same string within a bucket ----
    const once = await call(OWNER, "tile_tokens", "post_index", [], { layer_ids: [L.shared_open] })
    const again = await call(VIEWER, "tile_tokens", "post_index", [], { layer_ids: [L.shared_open] })
    result["03 same layer and same bucket give the same token to everyone"] = once.body.rows[0].tokens[L.shared_open] === again.body.rows[0].tokens[L.shared_open]

    // ---- 4. Errors in the body ----
    const bad = async (data: unknown) => { const r = await call(OWNER, "tile_tokens", "post_index", [], data); return { status: r.status, reason: r.body?.reason ?? null } }
    result["04 body errors"] = {
        "no layer_ids": await bad({}),
        "empty": await bad({ layer_ids: [] }),
        "201 items": await bad({ layer_ids: Array.from({ length: 201 }, (_v, i) => `x${i}`) }),
        "id with a wrong shape": await bad({ layer_ids: ["a/b"] }),
        "not a string": await bad({ layer_ids: [1] }),
    }

    // ---- 5. PUT /layers/:uid/visibility ----
    const put = async (who: Who, uid: string, data: unknown) => {
        const r = await call(who, "layers", "put_index", [uid, "visibility"], data)
        return r.status === 200 ? { status: 200, visibility: r.body.rows[0].visibility } : { status: r.status, reason: r.body?.reason ?? null }
    }
    patched.length = 0
    result["05 endpoint that changes public/private"] = {
        "owner sets public": await put(OWNER, L.alone, { visibility: "public" }),
        "forwarded targets (tiers too; this stub has no tiers, so 404 is skipped)": patched.map(nameOf),
        "person with a view share": await put(VIEWER, L.shared_open, { visibility: "public" }),
        "person who cannot see it": await put(STRANGER, L.alone, { visibility: "private" }),
        "unknown value": await put(OWNER, L.alone, { visibility: "open" }),
        "admin sets private again": await put(ADMIN, L.alone, { visibility: "private" }),
    }

    // ---- 6. Public links ----
    visibility.clear()
    const map = (await call(OWNER, "maps", "post_index", [], { name: "Public map", layers: [item(L.shared_open), item(L.shared_closed)] })).body.rows[0]
    const link = async (who: Who, kind: "maps" | "layers", uid: string, data: unknown) => (await call(who, kind, "put_index", [uid, "share", "public"], data)).status
    const steps: Record<string, unknown> = {}
    steps["create the map's public link"] = await link(OWNER, "maps", map.uid, { op: "enable" })
    steps["after creation (closed, which the public role cannot read, stays private)"] = visibilities()
    const saved = await call(OWNER, "maps", "put_index", [map.uid], { base_created_at: map.updated_at, layers: [item(L.shared_open), item(L.shared_closed), item(L.later)] })
    steps["place later and save"] = saved.status
    steps["after saving (later is also public)"] = visibilities()
    steps["create a public link for the alone layer"] = await link(OWNER, "layers", L.alone, { op: "enable" })
    // Put alone on a map too (even if the map's link is stopped, alone's link is alive, so it is not returned).
    const current = (await call(OWNER, "maps", "get_index", [map.uid])).body.rows[0]
    await call(OWNER, "maps", "put_index", [map.uid], { base_created_at: current.updated_at, layers: [item(L.shared_open), item(L.shared_closed), item(L.later), item(L.alone)] })
    steps["disable the map's link (default = do not revert)"] = await link(OWNER, "maps", map.uid, { op: "disable" })
    steps["after disabling (stays public)"] = visibilities()
    steps["recreate the map's link and disable with make_private"] = [await link(OWNER, "maps", map.uid, { op: "enable" }), await link(OWNER, "maps", map.uid, { op: "disable", make_private: true })]
    steps["after make_private (alone stays public because its own link is alive)"] = visibilities()
    steps["a person with a view share cannot create a public link"] = await link(VIEWER, "layers", L.shared_open, { op: "enable" })
    result["06 layers with public links"] = steps
} finally {
    await admin.query(CLEANUP_SQL).catch(() => undefined)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares`).catch(() => undefined)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [[VIEWER_UID, BLIND_UID, STRANGER_UID, ADMIN_UID]]).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
