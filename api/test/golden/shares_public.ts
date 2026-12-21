// Golden test for public links.
//   GET and PUT /maps/:uid/share/public and /layers/:uid/share/public (create; the same operation adds no version; recreate; stop; owner and admin only)
//   GET /public/:token (no sign-in. The map or layer is decided by the token. An old token, a malformed token and a deleted map are 404. Owner and SQL are not included)
//   public_link: false in app.yaml (cannot create or open); strict mode decides by public_link_role (without it, cannot create or open; layers that cannot be handed over are removed row by row)
//
// Uses the verification DB (kazamap_golden, migrated with npm run golden:bootstrap). Users and layers are inserted directly. The tile-server is a stub that returns empty.
// The result is compared with shares_public.golden.json.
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
const GOLDEN_PATH = path.join(HERE, "shares_public.golden.json")
const OTHER_USER_UID = "GOLD-OTHER-USER-001"
const ADMIN_USER_UID = "GOLD-ADMIN-USER-01"
const PASSWORD = "golden_sp_login_pw"
const ROLES = ["golden_sp_own", "golden_sp_full", "golden_sp_none"]

setupConfig({ tile_server_endpoint: "/tiles", role_check_cache_sec: 0 }, {
    roles: Object.fromEntries(ROLES.map(r => [r, { user: `${r}_login`, password: PASSWORD }])),
})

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

type Body = Record<string, unknown>
type Who = { uid: string, role: string, pgRole: string | null }
const ME: Who = { uid: TEST_USER_UID, role: "user", pgRole: "golden_sp_own" }
const OTHER: Who = { uid: OTHER_USER_UID, role: "user", pgRole: null }
const ADMIN: Who = { uid: ADMIN_USER_UID, role: "admin", pgRole: null }

const shape = (res: { statusCode?: number, body?: any }) => {
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null }
        : { status: 200, ...(Array.isArray(body?.rows) ? (body.rows.length !== 1 ? { rows: body.rows } : body.rows[0]) : { value: body }) }
}
const callAs = async (who: Who, service: string, method: string, routePath: string[], data?: Body) =>
    shape(await RunService((Services as any)[service][method], { path: routePath, queryString: {}, data }, { userInfo: { user: { ...who } } }))
// Not signed in (no userInfo. The router only lets endpoints with allowGuest through)
const publicOpen = async (_kind: "map" | "layer", token: string) => {
    const res = await RunService((Services as any).public.get_index, { path: [token], queryString: {} }, {})
    return { ...shape(res), cache: res.headers?.["Cache-Control"] ?? null }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const dbConfig = GetConfig("db") as Record<string, any>
const appConfig = GetConfig("app") as Record<string, any>
const result: Record<string, unknown> = {}

const tokens: string[] = []
const uids: string[] = []
const mask = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null, (_k, x) => {
    if (typeof x !== "string") { return x }
    let s = x
    tokens.forEach((t, i) => { s = s.split(t).join(`<token${i + 1}>`) })
    uids.forEach((u, i) => { s = s.split(u).join(`<uid${i + 1}>`) })
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { return "<time>" }
    return s.replace(TEST_USER_UID, "<me>").replace(OTHER_USER_UID, "<other>").replace(ADMIN_USER_UID, "<admin>")
}))
const remember = (t: string | null | undefined) => { if (t && !tokens.includes(t)) { tokens.push(t) } return t }
const count = async (sql: string) => Number((await admin.query(sql)).rows[0].count)
const item = (layer_uid: string, visible = true, opacity = 1) => ({ layer_uid, visible, opacity })

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_sp CASCADE;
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
CREATE SCHEMA golden_sp;
GRANT USAGE ON SCHEMA golden_sp TO kazamap_app, golden_sp_own, golden_sp_full;
CREATE TABLE golden_sp.open_t (id int, geom geometry(Point, 4326));
CREATE TABLE golden_sp.closed_t (id int, geom geometry(Point, 4326));
CREATE TABLE golden_sp.rls_t (id int, geom geometry(Point, 4326));
ALTER TABLE golden_sp.rls_t ENABLE ROW LEVEL SECURITY;
CREATE POLICY all_rows ON golden_sp.rls_t USING (true);
GRANT SELECT ON golden_sp.open_t, golden_sp.closed_t, golden_sp.rls_t TO kazamap_app, golden_sp_own;
-- full (for public links): can read open_t and the RLS table, cannot read closed_t
GRANT SELECT ON golden_sp.open_t, golden_sp.rls_t TO golden_sp_full;
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
`
const LAYERS = [
    { uid: "GSP-LAYER-000000001", name: "Public open", sql: "SELECT id, geom FROM golden_sp.open_t" },
    { uid: "GSP-LAYER-000000002", name: "Public closed", sql: "SELECT id, geom FROM golden_sp.closed_t" },
    { uid: "GSP-LAYER-000000003", name: "Public rls", sql: "SELECT id, geom FROM golden_sp.rls_t" },
]
const [LOPEN, LCLOSED, LRLS] = LAYERS.map(l => l.uid)

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares, ${SYSTEM_SCHEMA}.users`)
    for (const [uid, name, role] of [[TEST_USER_UID, "Me Tester", "user"], [OTHER_USER_UID, "Other Person", "user"], [ADMIN_USER_UID, "Admin Boss", "admin"]]) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role) VALUES ($1, 'password', $2, $3, $4, $5)`,
            [uid, `${uid}@example.com`, `${uid}@example.com`, name, role])
    }
    // Align the role of the owner's row with ME of callAs (when admin views, the layer's role is decided from the owner's row = the column the public link is attached to)
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.users SET pg_role = $2, pg_roles = ARRAY[$2] WHERE uid = $1`, [TEST_USER_UID, ME.pgRole])
    for (const l of LAYERS) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column, pg_role, style)
            VALUES ($1, $2, $3, 'query', $4, '{"geom_column":"geom"}', 'golden_sp_own', NULL)`, [l.uid, TEST_USER_UID, l.name, l.sql])
    }
    const made = await callAs(ME, "maps", "post_index", [], { name: "Map to publish", layers: [item(LOPEN), item(LCLOSED, false, 0.5), item(LRLS)], basemap: null })
    const MAP = (made as any).uid as string
    uids.push(MAP)
    const unshared = (await callAs(ME, "maps", "post_index", [], { name: "Another map", layers: [item(LOPEN)] }) as any).uid as string

    dbConfig.sql_mode = "simple"

    // ---- 1. at first: no link ----
    result["01 initial"] = {
        "owner state": await callAs(ME, "maps", "get_index", [MAP, "share", "public"]),
        "a user without a share is not told it exists -> 404": await callAs(OTHER, "maps", "get_index", [MAP, "share", "public"]),
        "nonexistent token -> 404": await publicOpen("map", "x".repeat(32)),
    }

    // ---- 2. create ----
    const created = await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "enable" }) as any
    const t1 = remember(created.token)!
    const open1 = await publicOpen("map", t1)
    const dump = JSON.stringify(open1)
    result["02 create"] = {
        "response": mask(created),
        "token format (32 base64url characters)": /^[A-Za-z0-9_-]{32}$/.test(t1),
        "opens without sign-in": mask({ status: open1.status, kind: open1.kind, name: open1.name, cache: open1.cache, items: open1.items, layer_names: open1.layers?.map((l: any) => l.name), basemap: open1.basemap, view: open1.view }),
        "layer fields (only what is needed to draw)": Object.keys(open1.layers?.[0] ?? {}).sort(),
        "response keys": Object.keys(open1).sort(),
        "does not include the owner uid, email, SQL or table name": [TEST_USER_UID, "example.com", "SELECT id", "open_t", "golden_sp", "Me Tester", "golden_sp_own"].filter(s => dump.includes(s)),
        "has basemap settings": Array.isArray((open1 as any).settings?.basemaps),
        "the same operation adds no version (enable again)": await (async () => {
            const before = await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares`)
            const again = await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "enable" }) as any
            return { same_token: again.token === t1, versions_added: await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares`) - before }
        })(),
        "not mixed into the map share (users, everyone) response": mask(await callAs(ME, "maps", "get_index", [MAP, "share"])),
        "is not the token of another map": await publicOpen("map", "y".repeat(32)),
        "malformed token (short, symbols) -> 404": [await publicOpen("map", "short"), await publicOpen("map", "../../etc/passwd"), await publicOpen("map", `${t1}!`)],
    }

    // ---- 3. permissions: owner and admin only ----
    await callAs(ME, "maps", "put_index", [MAP, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "edit" }] })
    result["03 permissions"] = {
        "a user with an edit share cannot view -> 403 not_owner": await callAs(OTHER, "maps", "get_index", [MAP, "share", "public"]),
        "a user with an edit share cannot create, recreate or stop": [
            await callAs(OTHER, "maps", "put_index", [MAP, "share", "public"], { op: "regenerate" }),
            await callAs(OTHER, "maps", "put_index", [MAP, "share", "public"], { op: "disable" }),
        ],
        "the token is unchanged": (await publicOpen("map", t1)).status,
        "admin can view (token)": mask(await callAs(ADMIN, "maps", "get_index", [MAP, "share", "public"])),
        "another map (no share) is 404 for OTHER": await callAs(OTHER, "maps", "put_index", [unshared, "share", "public"], { op: "enable" }),
        "invalid op -> 400": await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "open" }),
        "no body -> 400": await callAs(ME, "maps", "put_index", [MAP, "share", "public"], {}),
    }

    // ---- 4. recreate, stop ----
    const regen = await callAs(ADMIN, "maps", "put_index", [MAP, "share", "public"], { op: "regenerate" }) as any
    const t2 = remember(regen.token)!
    result["04 recreate"] = {
        "the token changes": t1 !== t2,
        "the previous token cannot be opened -> 404": await publicOpen("map", t1),
        "the new token opens": (await publicOpen("map", t2)).status,
        "still one link (a version is added to the same row)": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares_live WHERE scope = 'public' AND target_uid = '${MAP}'`),
        "the share history is kept as versions": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.shares WHERE scope = 'public' AND target_uid = '${MAP}'`),
    }
    const off = await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "disable" }) as any
    result["05 stop"] = {
        "response (token is null)": mask(off),
        "a stopped token cannot be opened -> 404": await publicOpen("map", t2),
        "stop again (no-op)": mask(await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "disable" })),
        "regenerate alone creates one if none exists": await (async () => {
            const r = await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "regenerate" }) as any
            const t3 = remember(r.token)!
            const differs = t3 !== t1 && t3 !== t2
            await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "disable" })
            return { created: !!t3, new_token: differs }
        })(),
    }

    // ---- 6. stop with app.yaml ----
    const t4 = remember(((await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "enable" })) as any).token)!
    appConfig.public_link = false
    result["06 public links not allowed (public_link: false)"] = {
        "an already created link cannot be opened either -> 404": await publicOpen("map", t4),
        "state is allowed: false (the token is returned, so it can be copied again)": mask(await callAs(ME, "maps", "get_index", [MAP, "share", "public"])),
        "cannot create -> 403 public_link_disabled": await callAs(ME, "maps", "put_index", [unshared, "share", "public"], { op: "enable" }),
        "cannot recreate -> 403": await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "regenerate" }),
        "stopping is possible": mask(await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "disable" })),
    }
    delete appConfig.public_link
    const t5 = remember(((await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "enable" })) as any).token)!
    result["07 allowed again"] = { "opens": (await publicOpen("map", t5)).status }

    // ---- 8. public link of a layer ----
    const lcreated = await callAs(ME, "layers", "put_index", [LOPEN, "share", "public"], { op: "enable" }) as any
    const tl = remember(lcreated.token)!
    const lopen = await publicOpen("layer", tl)
    result["08 public link of a layer"] = {
        "can create": mask(lcreated),
        "opens without sign-in": mask({ status: lopen.status, kind: lopen.kind, name: lopen.name, items: lopen.items, layers: lopen.layers?.map((l: any) => l.uid), basemap: lopen.basemap }),
        "does not include SQL or the owner": [TEST_USER_UID, "SELECT id", "open_t", "Me Tester"].filter(s => JSON.stringify(lopen).includes(s)),
        "the kind is decided by the token (kind in the response is layer)": (await publicOpen("map", tl) as any).kind,
        "only the owner can create (a user with a view share cannot)": await (async () => {
            await callAs(ME, "layers", "put_index", [LOPEN, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "view" }] })
            return await callAs(OTHER, "layers", "put_index", [LOPEN, "share", "public"], { op: "enable" })
        })(),
    }

    // ---- 9. deleted map or layer ----
    await callAs(ME, "layers", "delete_index", [LOPEN])
    result["09 after deletion"] = {
        "link of a deleted layer -> 404": await publicOpen("layer", tl),
        "the map remains (only the row of the deleted layer is dropped)": mask((await publicOpen("map", t5) as any).items?.map((i: any) => i.layer_uid)),
    }
    await callAs(ME, "maps", "delete_index", [MAP])
    result["09 after deletion"] = { ...(result["09 after deletion"] as object), "link of a deleted map -> 404": await publicOpen("map", t5) }

    // ---- 10. strict mode: decided by public_link_role ----
    // Re-insert the deleted layer directly (a new version with the same uid)
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column, pg_role)
        SELECT '${LOPEN}', '${TEST_USER_UID}', 'Public open', 'query', 'SELECT id, geom FROM golden_sp.open_t', '{"geom_column":"geom"}', 'golden_sp_own'`)
    const made2 = await callAs(ME, "maps", "post_index", [], { name: "Strict map", layers: [item(LOPEN), item(LCLOSED), item(LRLS)] }) as any
    if (made2.status !== 200) { throw new Error(`map create failed: ${JSON.stringify(made2)}`) }
    uids.push(made2.uid)
    const M2 = made2.uid as string
    const tm = remember(((await callAs(ME, "maps", "put_index", [M2, "share", "public"], { op: "enable" })) as any).token)!
    const tl2 = remember(((await callAs(ME, "layers", "put_index", [LRLS, "share", "public"], { op: "enable" })) as any).token)!
    dbConfig.sql_mode = "strict"
    ClearShareCheckCache()
    const itemsOf = async (token: string) => mask(((await publicOpen("map", token)) as any).items?.map((i: any) => i.layer_uid) ?? null)
    result["10 strict mode"] = {
        "no role for public links: state is role_required": mask(await callAs(ME, "maps", "get_index", [M2, "share", "public"])),
        "no role for public links: cannot open -> 404": await publicOpen("map", tm),
        "no role for public links: cannot create -> 400 public_role_required": await callAs(ME, "maps", "put_index", [unshared, "share", "public"], { op: "enable" }),
        "no role for public links: stopping is possible": await (async () => {
            const r = await callAs(ME, "layers", "put_index", [LCLOSED, "share", "public"], { op: "disable" })
            return mask(r)
        })(),
    }
    appConfig.public_link_role = "golden_sp_full"
    ClearShareCheckCache()
    result["10 strict mode"] = {
        ...(result["10 strict mode"] as object),
        "golden_sp_full: only readable layers (layers with RLS or without privilege are removed row by row)": await itemsOf(tm),
        "golden_sp_full: the link of an RLS layer cannot be opened -> 404": await publicOpen("layer", tl2),
        "golden_sp_full: can create": (await callAs(ME, "layers", "put_index", [LCLOSED, "share", "public"], { op: "enable" }) as any).status,
        "golden_sp_full: the link of a layer without privilege cannot be opened -> 404": await publicOpen("layer", remember(((await callAs(ME, "layers", "get_index", [LCLOSED, "share", "public"])) as any).token)!),
    }
    appConfig.public_link_role = "golden_sp_none"
    ClearShareCheckCache()
    result["10 strict mode"] = {
        ...(result["10 strict mode"] as object),
        "golden_sp_none: nothing is readable (the map opens but its item list is empty)": await itemsOf(tm),
    }
    appConfig.public_link_role = "golden_sp_missing"
    ClearShareCheckCache()
    result["10 strict mode"] = {
        ...(result["10 strict mode"] as object),
        "role not in roles of db.yaml: cannot decide, so nothing is handed over": await itemsOf(tm),
    }
    delete appConfig.public_link_role
    dbConfig.sql_mode = "simple"
    ClearShareCheckCache()
    result["11 simple mode does not check"] = { "hands over everything even without a role": await itemsOf(tm) }
} finally {
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares, ${SYSTEM_SCHEMA}.users`).catch(() => undefined)
    await admin.query(CLEANUP_SQL).catch(() => undefined)
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(GOLDEN_PATH, result)
