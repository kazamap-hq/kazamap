// Golden test for style.json / style.json5 (GET /layers/:uid/..., /maps/:uid/..., /public/:token/...).
//   style.json equals the MapLibre output of the web UI's export (same inputs as the export dialog), except metadata
//   style.json5 read back and converted equals style.json, and a name cannot break out of a comment
//   who can read: the same people as GET /layers/:uid and /maps/:uid; without sign-in only by the token of a public link (never by uid), with CORS open
//   basemap: the map's one is fetched once (cache), failures are remembered, a broken style does not stop the map from opening, private addresses are blocked, a pack's style is read from the pack
//
// Uses the verification DB (kazamap_golden). Nothing is fetched from the outside: the transport is replaced.
// The result is compared with style_json.golden.json.
//
//   cd api && npx tsx test/golden/style_json.ts     (no region packs needed: it brings a small one)

import "ansuko/plugins/prototype"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import _ from "ansuko"
import pg from "pg"
import { APP_PASSWORD, SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OTHER_USER_UID = "GOLD-OTHER-USER-001"
const ROLES = ["golden_sj_own", "golden_sj_public"]
const ORIGIN = "https://maps.example.com"

setupConfig({
    tile_server_endpoint: "/tiles", role_check_cache_sec: 0, public_url: ORIGIN,
    map: {
        basemaps: [
            { id: "outside", label: { en_US: "Outside" }, type: "style", url: "https://basemap.example.com/style.json?key=secret" },
            { id: "broken", label: { en_US: "Broken" }, type: "style", url: "https://basemap.example.com/broken.json" },
            { id: "nulls", label: { en_US: "Nulls" }, type: "style", url: "https://basemap.example.com/nulls.json" },
            { id: "sky", label: { en_US: "Sky" }, type: "style", url: "https://basemap.example.com/sky.json" },
            { id: "inside", label: { en_US: "Inside" }, type: "style", url: "http://169.254.169.254/style.json" },
            { id: "photo", label: { en_US: "Photo" }, type: "raster", tiles: ["https://photo.example.com/{z}/{x}/{y}.jpg"], attribution: "Photo <script>x</script>" },
            { id: "packed", label: { en_US: "Packed" }, type: "style", url: "/basemaps/zd/plain.json" },
            { id: "escape", label: { en_US: "Escape" }, type: "style", url: "/basemaps/zd/../../pack.json" },
        ],
        default_basemap: "photo", default_dark_basemap: "photo",
    },
}, { roles: Object.fromEntries(ROLES.map(r => [r, { user: `${r}_login`, password: APP_PASSWORD }])) })
delete process.env.API_BASE_URL

const stub = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ result: true, rows: [] }))
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { SetFetchTransport } = await import("kazamap-shared/helpers/safe_fetch")
const { ToMaplibreLayers, validateStyleMin } = await import("kazamap-shared/style")
const { BuildMaplibreStyle, ToExportLayer, ToKazamapJson5 } = await import("kazamap-shared/style/export")
const { DefaultFontFor, ServedFonts } = await import("kazamap-shared/types/map")
const { ClearBasemapStyleCache } = await import("@src/manager/style_json")
const { ClearShareCheckCache } = await import("@src/manager/share_check")

// The export dialog uses the theme's colors; read from the web UI so that a change there is noticed (light comes first in the file)
const theme = readFileSync(path.join(HERE, "../../../webui/src/manager/theme.ts"), "utf-8")
const PRIMARY = /primary:\s*\{[^}]*?main:\s*'(#[0-9a-f]{6})'/i.exec(theme)![1]
const BACKGROUND = /background:\s*\{\s*default:\s*'(#[0-9a-f]{6})'/i.exec(theme)![1]

// A small region pack with a style of its own (data/styles) and a blank basemap
const packDir = path.join(mkdtempSync(path.join(tmpdir(), "kazamap-golden-sj-")), "zd")
for (const d of ["styles", "basemaps", "masters"]) { mkdirSync(path.join(packDir, "data", d), { recursive: true }) }
writeFileSync(path.join(packDir, "pack.json"), "{}")
writeFileSync(path.join(packDir, "data/masters/zd.jsonl"), "")
writeFileSync(path.join(packDir, "data/styles/plain.json"), JSON.stringify({
    version: 8, sources: { packed: { type: "vector", tiles: ["https://tiles.example.com/{z}/{x}/{y}.pbf"] } },
    layers: [{ id: "packed", type: "line", source: "packed", "source-layer": "road" }],
}))
writeFileSync(path.join(packDir, "data/basemaps/zd_blank.json"), JSON.stringify({
    version: 8, sources: { kazamap: { type: "vector" } }, layers: [{ id: "area", type: "line", source: "kazamap", "source-layer": "area" }],
}))
const text = (v: string) => ({ en_US: v })
const registry = await import("kazamap-shared/plugin/registry")
const loaded = registry.UsePluginModules([{
    manifest: { id: "zd", apiVersion: 1, version: "0.0.1", name: text("zd"), license: "Apache-2.0", recommended: { locale: "en_US" } }, dir: packDir,
    pack: {
        masters: [{ id: "zd.area", label: text("area"), levels: [{ id: "state", label: text("state") }], file: "data/masters/zd.jsonl", source: { name: text("zd"), license: "CC0", attribution: "zd", asOf: "2020-01-01" } }],
        generatedBasemaps: [{
            id: "zd_blank", label: text("Blank"), attribution: "zd", tone: "light", uses: ["view"], style: "data/basemaps/zd_blank.json",
            layers: [{ id: "area", master: "zd.area", level: "state", kind: "polygon" }],
        }],
    },
}] as never)
if (loaded.failures.length) { throw new Error(JSON.stringify(loaded.failures)) }
registry.UseActiveRegions(() => null)

const OUTSIDE = {
    version: 8, glyphs: "fonts/{fontstack}/{range}.pbf",
    sources: { base: { type: "vector", tiles: ["https://basemap.example.com/{z}/{x}/{y}.pbf"] } },
    layers: [{ id: "land", type: "fill", source: "base", "source-layer": "land", paint: { "fill-color": "#eee" } }],
}
const STYLES: Record<string, unknown> = {
    "/style.json": OUTSIDE,
    // Has sources and layers, but they cannot be used
    "/nulls.json": { version: 8, sources: { base: null }, layers: [null] },
    // A layer type that kazamap format does not have
    "/sky.json": { ...OUTSIDE, layers: [...OUTSIDE.layers, { id: "sky\n}, evil: 1, //", type: "sky" }] },
}
const fetched: string[] = []
SetFetchTransport(async url => {
    fetched.push(url.pathname)
    const style = STYLES[url.pathname]
    return style ? new Response(JSON.stringify(style)) : new Response("no", { status: 500 })
})

type Who = { uid: string, role: string, pgRole: string | null } | null
const ME: Who = { uid: TEST_USER_UID, role: "user", pgRole: "golden_sj_own" }
const OTHER: Who = { uid: OTHER_USER_UID, role: "user", pgRole: "golden_sj_public" }
const call = async (who: Who, service: string, method: string, routePath: string[], data?: unknown) =>
    RunService((Services as any)[service][method], { path: routePath, queryString: {}, data }, who ? { userInfo: { user: { ...who } } } : {})
const get = (who: Who, service: string, ...p: string[]) => call(who, service, "get_index", p)
const rowOf = async (who: Who, service: string, method: string, p: string[], data?: unknown) => (await call(who, service, method, p, data)).body?.rows?.[0]
const headerOf = (res: { headers?: Record<string, string> }, name: string) =>
    Object.entries(res.headers ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] ?? null
/** The body as text, however the service answered (a value, or written to the response) */
const textOf = (res: { text?: string, body?: any }): string => typeof res.body === "string" ? res.body : res.text ?? ""
const failure = (res: any) => ({ status: res.statusCode, reason: res.body?.reason ?? null, detail: res.body?.message ?? undefined, cors: headerOf(res, "Access-Control-Allow-Origin") })
const styleOf = (res: any) => JSON.parse(textOf(res))
const readBack = (text: string) => {
    const doc = _.parseJSON(text) as any
    // Layers of one source keep their own source and source-layer, so they are converted one by one
    return { ...doc, layers: doc.layers.map((l: any) => ToMaplibreLayers([l], { sourceId: l.source, sourceLayer: l.sourceLayer })[0]) }
}
const withoutMeta = (style: any) => _.omit(style, ["metadata"])

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const dbConfig = GetConfig("db") as Record<string, any>
const appConfig = GetConfig("app") as Record<string, any>
const result: Record<string, unknown> = {}

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_sj CASCADE;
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
${ROLES.map(r => `CREATE ROLE ${r}_login LOGIN PASSWORD '${APP_PASSWORD}' IN ROLE ${r};`).join("\n")}
CREATE SCHEMA golden_sj;
GRANT USAGE ON SCHEMA golden_sj TO kazamap_app, golden_sj_own, golden_sj_public;
CREATE TABLE golden_sj.open_t (id int, name text, geom geometry(Polygon, 4326));
CREATE TABLE golden_sj.closed_t (id int, geom geometry(Point, 4326));
GRANT SELECT ON golden_sj.open_t, golden_sj.closed_t TO kazamap_app, golden_sj_own;
GRANT SELECT ON golden_sj.open_t TO golden_sj_public;
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
`
const [LOPEN, LCLOSED] = ["GSJ-LAYER-000000001", "HSJ-LAYER-000000002"]
const NASTY = "Parks\n}, evil: { a: 1 }, //\u2028still"
const STYLE = {
    type: "kazamap", style: { version: 1, layers: [
        { id: "fill", type: "fill", color: ["match", ["get", "name"], "a", "#ff0000", "#00ff00"], opacity: 0.5 },
        { id: "label", type: "symbol", minzoom: 10, textField: ["get", "name"], textSize: 12 },
    ] },
}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares, ${SYSTEM_SCHEMA}.users`)
    for (const [uid, role] of [[TEST_USER_UID, ME!.pgRole], [OTHER_USER_UID, OTHER!.pgRole]]) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role, pg_role, pg_roles) VALUES ($1, 'password', $2, $2, $2, 'user', $3, ARRAY[$3])`,
            [uid, `${uid}@example.com`, role])
    }
    for (const [uid, name, sql, style] of [
        [LOPEN, NASTY, "SELECT id, name, geom FROM golden_sj.open_t", STYLE],
        [LCLOSED, "Closed", "SELECT id, geom FROM golden_sj.closed_t", null],
    ] as const) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column, pg_role, style)
            VALUES ($1, $2, $3, 'query', $4, '{"geom_column":"geom"}', 'golden_sj_own', $5)`, [uid, TEST_USER_UID, name, sql, style ? JSON.stringify(style) : null])
    }
    dbConfig.sql_mode = "simple"
    const item = (layer_uid: string, more = {}) => ({ layer_uid, visible: true, opacity: 1, ...more })
    const newMap = async (name: string, basemap: string | null, layers = [item(LOPEN, { opacity: 0.5 }), item(LCLOSED)]) =>
        (await rowOf(ME, "maps", "post_index", [], { name, basemap, layers, view: { center: [139.7, 35.6], zoom: 9, bearing: 0, pitch: 0 } })).uid as string
    const MAP = await newMap("City map", "outside")

    // ---- 1. same as the export on screen ----
    // What the export dialog passes: rows of GET /layers and /maps, and the settings of GET /system/map
    const settings = await rowOf(ME, "system", "get_map", [])
    const options = {
        origin: ORIGIN, glyphs: settings.glyphs, fonts: { served: ServedFonts(settings), fallback: DefaultFontFor(settings, "en_US") },
        platform: "web" as const, overview: true, meta: { version: null, exported_at: "2026-01-01T00:00:00.000Z" },
    }
    const exported = await Promise.all([LOPEN, LCLOSED].map(async uid => ToExportLayer(await rowOf(ME, "layers", "get_index", [uid]), { fallbackColor: PRIMARY, drawable: true })))
    const mapDoc = await rowOf(ME, "maps", "get_index", [MAP])
    const screenMap = BuildMaplibreStyle({
        kind: "map", uid: MAP, name: mapDoc.name, view: mapDoc.view, layers: exported,
        items: mapDoc.layers.map((l: any) => ({ uid: l.layer_uid, visible: l.visible, opacity: l.opacity })),
    }, { ...options, basemap: { definition: settings.basemaps.find((b: any) => b.id === "outside"), style: OUTSIDE as any, background: BACKGROUND } })
    const screenLayer = BuildMaplibreStyle({ kind: "layer", layer: exported[0] }, options)

    const mapRes = await get(ME, "maps", MAP, "style.json")
    const layerRes = await get(ME, "layers", LOPEN, "style.json")
    const mapStyle = styleOf(mapRes)
    result["01 style.json"] = {
        "map: equals the export (except metadata)": _.isEqual(withoutMeta(mapStyle), withoutMeta(JSON.parse(JSON.stringify(screenMap.output)))),
        "layer: equals the export (except metadata), no basemap": _.isEqual(withoutMeta(styleOf(layerRes)), withoutMeta(JSON.parse(JSON.stringify(screenLayer.output)))),
        "passes the spec's validation": [mapStyle, styleOf(layerRes)].map(s => validateStyleMin(s).map(e => e.message)),
        "map metadata (issues included)": JSON.parse(JSON.stringify(mapStyle.metadata).split(MAP).join("<map>")),
        "layer ids in drawing order": mapStyle.layers.map((l: any) => l.id),
        "headers": Object.fromEntries(["Content-Type", "Cache-Control", "Access-Control-Allow-Origin"].map(h => [h, headerOf(mapRes, h)])),
        "same twice": textOf(await get(ME, "maps", MAP, "style.json")) === textOf(mapRes),
    }

    // ---- 2. style.json5 ----
    const json5Res = await get(ME, "maps", MAP, "style.json5")
    const text = textOf(json5Res)
    const back = readBack(text)
    result["02 style.json5"] = {
        "text": text.split(MAP).join("<map>").split("\n"),
        "read back: equals style.json (except metadata)": _.isEqual(withoutMeta(back), withoutMeta(mapStyle)),
        "a name does not add keys": Object.keys(back),
        "content type": headerOf(json5Res, "Content-Type"),
        "__proto__ and line separators survive": (() => {
            const meta = JSON.parse('{"__proto__":{"a":1},"a-b":"x\\u2028y"}')
            const read = (_.parseJSON(ToKazamapJson5({ version: 8, sources: {}, layers: [], metadata: meta } as any)) as any).metadata
            return { keys: Object.keys(read), value: read["a-b"] === "x\u2028y", polluted: (read as any).a ?? null }
        })(),
    }

    // ---- 3. who can read ----
    const hidden = await call(ME, "layers", "put_index", [LOPEN, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "view", hide_sql: true }] })
    result["03 signed in"] = {
        "someone it is not shared with -> 404": [failure(await get(OTHER, "maps", MAP, "style.json")), failure(await get(OTHER, "layers", LCLOSED, "style.json"))],
        "shared with the SQL hidden -> 403": { shared: hidden.statusCode ?? 200, ...failure(await get(OTHER, "layers", LOPEN, "style.json")) },
        "other file names -> 404": [failure(await get(ME, "layers", LOPEN, "style.js")), failure(await get(ME, "layers", LOPEN, "style.json", "x")), failure(await get(ME, "maps", MAP, "style.json", "x"))],
        "sign-in is required by uid (allowGuest)": ["layers", "maps"].map(s => ((Services as any)[s].get_index[1]).allowGuest ?? false),
    }

    // ---- 4. public link ----
    const link = async (kind: "maps" | "layers", uid: string, op: string) => (await rowOf(ME, kind, "put_index", [uid, "share", "public"], { op })).token as string
    const t1 = await link("maps", MAP, "enable")
    const open = await get(null, "public", t1, "style.json")
    const openText = textOf(open)
    result["04 public link"] = {
        "headers": Object.fromEntries(["Content-Type", "Cache-Control", "Access-Control-Allow-Origin"].map(h => [h, headerOf(open, h)])),
        "same style as signed in (except metadata)": _.isEqual(withoutMeta(JSON.parse(openText)), withoutMeta(mapStyle)),
        "metadata": JSON.parse(openText).metadata,
        "does not include the map uid, owner, SQL or table": [MAP, TEST_USER_UID, "example.com\"", "SELECT", "golden_sj"].filter(s => openText.includes(s)),
        "style.json5 reads back the same": _.isEqual(withoutMeta(readBack(textOf(await get(null, "public", t1, "style.json5")))), withoutMeta(JSON.parse(openText))),
        "a layer's link": (() => null)(),
        "the uid is not a token -> 404": [failure(await get(null, "public", MAP, "style.json")), failure(await get(null, "public", LOPEN, "style.json"))],
        "the page's own view has no CORS header": headerOf(await get(null, "public", t1), "Access-Control-Allow-Origin"),
    }
    const tl = await link("layers", LOPEN, "enable")
    ;(result["04 public link"] as any)["a layer's link"] = JSON.parse(textOf(await get(null, "public", tl, "style.json"))).metadata
    const t2 = await link("maps", MAP, "regenerate")
    result["05 link changes"] = {
        "regenerated: old 404, new 200": [failure(await get(null, "public", t1, "style.json")), (await get(null, "public", t2, "style.json")).statusCode],
        "stopped -> 404": (await link("maps", MAP, "disable"), failure(await get(null, "public", t2, "style.json"))),
        "public links turned off -> 404": await (async () => {
            appConfig.public_link = false
            try { return failure(await get(null, "public", tl, "style.json5")) } finally { delete appConfig.public_link }
        })(),
    }

    // ---- 5. basemap ----
    const issuesOf = async (basemap: string | null) => {
        const s = styleOf(await get(ME, "maps", await newMap(`Map ${basemap}`, basemap, [item(LOPEN)]), "style.json"))
        return { sources: Object.keys(s.sources), attribution: s.sources["kazamap:basemap"]?.attribution, first: s.layers[0].id, issues: (s.metadata["kazamap:export"].issues ?? []).map((i: any) => i.code) }
    }
    const before = { ...{ count: fetched.length } }
    result["06 basemap"] = {
        "the outside style was fetched once for every read so far": before.count,
        "fails -> background only, with a warning": await issuesOf("broken"),
        "the failure is remembered": await (async () => { await issuesOf("broken"); return fetched.filter(f => f === "/broken.json").length })(),
        "a metadata address is blocked before any request": { ...await issuesOf("inside"), requests: fetched.length },
        "no basemap on the map -> the default (raster, attribution cleaned)": await issuesOf(null),
        "a pack's style is read from the pack": await (async () => { const r = await issuesOf("packed"); return { sources: r.sources, issues: r.issues, requests: fetched.length } })(),
        "a path out of the pack's directory is not read": { ...await issuesOf("escape"), requests: fetched.length },
        "a broken style -> background only with a warning, also by a public link": await (async () => {
            const map = await newMap("Nulls", "nulls", [item(LOPEN)])
            const token = await link("maps", map, "enable")
            const res = await Promise.all(["style.json", "style.json5"].map(f => get(null, "public", token, f)))
            const back = readBack(textOf(res[1]))
            return { ...await issuesOf("nulls"), public: res.map(r => r.statusCode ?? 200), "json5 layers": back.layers.map((l: any) => l.id) }
        })(),
        "a layer kazamap format does not have -> left out of style.json5 only, with a warning": await (async () => {
            const map = await newMap("Sky", "sky", [item(LOPEN)])
            const json = styleOf(await get(ME, "maps", map, "style.json"))
            const text = textOf(await get(ME, "maps", map, "style.json5"))
            const back = readBack(text)
            return {
                "style.json": json.layers.map((l: any) => l.type), "style.json5": back.layers.map((l: any) => l.type),
                issues: back.metadata["kazamap:export"].issues.filter((i: any) => i.code === "layer_invalid"), keys: Object.keys(back),
            }
        })(),
        "simultaneous first reads fetch once": await (async () => {
            ClearBasemapStyleCache()
            const n = fetched.length
            await Promise.all(Array.from({ length: 5 }, () => get(ME, "maps", MAP, "style.json")))
            return fetched.length - n
        })(),
    }

    // ---- 6. address unknown ----
    appConfig.public_url = undefined
    result["07 no public_url -> 409"] = [failure(await get(ME, "layers", LOPEN, "style.json")), failure(await get(null, "public", tl, "style.json"))]
    appConfig.public_url = ORIGIN

    // ---- 7. strict mode ----
    dbConfig.sql_mode = "strict"
    ClearShareCheckCache()
    await call(ME, "maps", "put_index", [MAP, "share"], { users: [{ user_uid: OTHER_USER_UID, access: "view" }] })
    const layerSources = (s: any) => Object.keys(s.sources).filter(k => k !== "base")
    result["08 strict"] = {
        "the role cannot read a layer of a shared map -> left out with a warning, no uid": await (async () => {
            const s = styleOf(await get(OTHER, "maps", MAP, "style.json"))
            return { sources: layerSources(s), issues: s.metadata["kazamap:export"].issues, leaked: JSON.stringify(s).includes(LCLOSED) }
        })(),
        "no public link role -> 404": failure(await get(null, "public", tl, "style.json")),
        "a blank basemap that needs sign-in is left out for guests": await (async () => {
            await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.generated_basemaps`)
            await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.generated_basemaps (basemap_id, tile_url, built_with) VALUES ('zd_blank', '/tiles/zd_blank.pmtiles', '{}')`)
            appConfig.public_link_role = "golden_sj_public"
            ClearShareCheckCache()
            const token = await link("maps", await newMap("Blank", "zd_blank", [item(LOPEN)]), "enable")
            const sources = async () => Object.keys(JSON.parse(textOf(await get(null, "public", token, "style.json"))).sources)
            const allowed = await sources()
            appConfig.map.basemap_style_guest = false
            try { return { allowed, sign_in_required: await sources() } } finally {
                delete appConfig.map.basemap_style_guest
                await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.generated_basemaps`)
            }
        })(),
        "with the role: only layers it can read": await (async () => {
            appConfig.public_link_role = "golden_sj_public"
            ClearShareCheckCache()
            const token = await link("maps", MAP, "enable")
            const closed = await link("layers", LCLOSED, "enable")
            const s = JSON.parse(textOf(await get(null, "public", token, "style.json")))
            return { sources: layerSources(s), metadata: s.metadata, closed: failure(await get(null, "public", closed, "style.json")) }
        })(),
    }
} finally {
    SetFetchTransport(null)
    await admin.query(CLEANUP_SQL).catch(e => console.error("cleanup:", e.message))
    await admin.end()
    await Close()
    stub.close()
}

compareGolden(path.join(HERE, "style_json.golden.json"), result)
process.exit(process.exitCode ?? 0)
